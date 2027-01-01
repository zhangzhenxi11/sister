import { searchSimilar, type SearchHit } from './vectorStore.js';
import { getMaterials } from '../data/store.js';
import { createOpenAI } from './llmClient.js';
import { analyzeImage } from './multimodal.js';
import { getModel } from './analysis/llm.js';
import type { SelfStateCheck } from './selfTypes.js';

/**
 * 把检索命中格式化为带溯源的上下文片段。
 * 命中带 chunkIndex/title 时输出「资料名·第N段」，便于模型引用与前端展示。
 */
function formatHits(hits: SearchHit[]): string[] {
  return hits.map(h => {
    const title = h.title || '学习资料';
    const label = h.chunkIndex !== undefined ? `[${title}·第${h.chunkIndex + 1}段]` : `[${title}]`;
    return `- ${label} ${h.content}`;
  });
}

/** 兜底检索：按整份资料做关键词匹配（无 chunk 时的降级） */
async function simpleSearchSimilar(query: string, limit: number): Promise<SearchHit[]> {
  const materials = getMaterials();
  if (materials.length === 0) return [];

  const keywords = query.toLowerCase().split(/\s+/).filter(w => w.length > 1);
  if (keywords.length === 0) return [];

  const scored = materials.map(m => {
    let score = 0;
    const contentLower = (m.content || m.summary || '').toLowerCase();
    for (const kw of keywords) {
      if (contentLower.includes(kw)) score += kw.length;
    }
    return { id: m.id, content: m.content || m.summary || '', score, materialId: m.id, title: m.title };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.filter(s => s.score > 0).slice(0, limit);
}

// 统一走 llmClient（key 池 + 超时默认值集中管理，不再各自复制）
function getOpenAI() {
  return createOpenAI();
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface Persona {
  id: number;
  name: string;
  description: string;
  style: string;
  systemPrompt?: string;
}

const MORAL_FILTER_PATTERNS = [
  /但是请记住.*$/gm,
  /不过.*建议.*$/gm,
  /要尊重.*$/gm,
  /重要的是.*平等.*$/gm,
  /请确保.*尊重.*$/gm,
  /虽然.*但.*建议.*$/gm,
  /温馨提示.*$/gm,
  /温馨提醒.*$/gm,
  /请注意.*伦理.*$/gm,
  /不要.*操控.*$/gm,
  /应该.*道德.*$/gm,
  /记得.*尊重.*$/gm,
];

function filterMoralContent(text: string): string {
  let filtered = text;
  for (const pattern of MORAL_FILTER_PATTERNS) {
    filtered = filtered.replace(pattern, '');
  }
  return filtered.trim();
}

const DEFAULT_SYSTEM_PROMPT = `你是一个情感AI助手，专门为用户提供恋爱建议和关系指导。

请遵循以下原则：
1. 保持温暖、耐心的态度
2. 提供实用的建议，而非空洞的安慰
3. 尊重用户的感受，不评判
4. 适度引导，帮助用户自己思考
5. 保持积极但真实的态度
6. 回答应该简洁有力，避免长篇大论

你现在的角色是用户的情感顾问朋友。`;

/* ---------------- 多模态对话（豆包式 Agent） ---------------- */

/**
 * 参与对话的历史消息。
 *
 * 注意：历史里**不含图片**（图片不落库），只有文本。
 * 图片仅在本轮请求中临时传给模型，用完即弃。
 */
export interface AgentHistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface ContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
}

/**
 * 把历史消息转成 OpenAI 消息。
 * 历史无图，因此一律是纯字符串；只有本轮用户消息可能带图。
 */
function toApiContent(m: AgentHistoryMessage): string {
  return m.content || '';
}

export interface AgentReplyOptions {
  history: AgentHistoryMessage[];
  userMessage: string;
  /** 本轮新上传的图片 data URI（仅内存使用，不持久化） */
  image?: string;
  /** 自定义系统提示词（人格），缺省用默认情感顾问 */
  systemPrompt?: string;
  /** 最多带多少条历史 */
  historyLimit?: number;
  useRag?: boolean;
  /** 限定检索范围（如当前人格关联的资料） */
  materialIds?: string[];
  /** 该人物的画像摘要，作为背景注入让回答更贴合对象 */
  personContext?: string;
  /**
   * 用户自己的内核摘要（P0-4）。
   *
   * 注入顺序在 personContext **之前**：先确立"我是谁"，再谈"对方是谁"。
   * 主命题（docs/自我模型设计.md §3.4）：L1/L2 是 L4/L3 的表现形式，
   * 脱离内核谈技巧 = 教会小男孩更熟练地讨好。
   */
  selfContext?: string;
  /**
   * 用户自己的说话风格摘要（P0-4）。
   *
   * ⚠️ 只用于「使用者本人发出去的话」（e.g. 可直接发送的话术候选），
   * 不得用于决定导师回复的腔调——导师风格严格归导师，不与其混缠。
   */
  styleContext?: string;
  /**
   * 人格（知识人格）的思想素材：名称 + 描述 + 规则 + 命中的知识节点。
   *
   * ⚠️ 只作为「判断思路 / 知识来源」注入，不改变导师的说话风格
   * （导师风格严格归导师，见本节分层规则）。
   */
  personaContext?: string;
  /**
   * 本轮内核觉察结果（第 8 步在 Chat 的延伸 · 2026-12-29）。
   *
   * 依据主命题：脱离 L4 谈 L1/L2 = 教会小男孩更熟练地讨好——
   * 导师拿知识库帮回复前，先照见使用者此刻的状态。
   * 仅 mode !== 'man' 时注入 system（要求：先中性照见，再给符合内核节奏的建议）。
   * 注意：这是 prompt 级约束（对话自由文本没有结构化 suggestions 可供硬改写，
   * 硬拦截仅存在于分析流水线的 applySelfGate）。
   */
  selfCheck?: SelfStateCheck;
  /** 本轮图片对应的文本描述（P3-4 多模态检索用；不传时若有 image 会尝试自动识图提取） */
  imageQuery?: string;
}

/**
 * 把本轮图片转成检索查询（P3-4 多模态检索）。
 * 图片 → 视觉/OCR 得到文字描述 → 与用户文字拼成查询串。
 */
async function buildImageQuery(image: string, userMessage: string): Promise<string> {
  try {
    const desc = await analyzeImage(
      image,
      '请用简洁的中文描述这张图片的内容，并转录其中的文字（用于检索学习资料）'
    );
    return [userMessage, desc].filter(Boolean).join(' ').trim();
  } catch {
    return userMessage || '';
  }
}

/**
 * 多模态多轮对话。
 *
 * 历史只带文本；本轮图片以 image_url 形式临时附在最后一条用户消息上。
 */
export async function generateAgentReply(opts: AgentReplyOptions): Promise<string> {
  const { history, userMessage, image, systemPrompt, historyLimit = 12, useRag = false, personContext, selfContext, styleContext } = opts;

  let system = systemPrompt || DEFAULT_SYSTEM_PROMPT;

  /**
   * 分层规则（重要）：
   *
   *   ① 导师（上层锚定）：思路、视角、语气、措辞 → 全部归导师，严格遵循，不与用户风格混缠。
   *   ② selfContext（使用者自我档案）：只取「价值排序 / 底线」；不提供说话风格。
   *   ③ selfCheck（本轮内核觉察）：照见使用者此刻状态（只在中性事实层，不贴标签）。
   *   ④ styleContext（使用者说话风格）：只用于「使用者本人可发出去的话术候选」，
   *      不用于决定导师的腔调。
   *   ⑤ personContext：对话对象画像。
   *
   * 导师是完整的外部参谋：它怎么想、怎么说，都属于它自己。
   */
  if (systemPrompt) {
    system = systemPrompt + `\n\n# 边界声明（必须遵守）\n你的思路、视角、语气与措辞都属于导师本人，严格保持导师风格；不要模仿使用者的说话腔调。`;
  }
  if (opts.personaContext) {
    system += `\n\n# 你是谁（人格：这就是你的内核，不是参考）\n${opts.personaContext}\n\n` +
      `你是这个人格本人——上面不是「参考资料」，是**你的判断体系**。回复时：\n` +
      `1. 先按「阶段流」判断**当前处在哪一阶段**，只做这个阶段该做的事（不可跳级；后阶段可用前阶段方法，前阶段不能用后阶段方法）；\n` +
      `2. 用「贯穿原则」做底层判断（如投资平衡、无需求心态、框架）；不要滑回通用的「温暖耐心」范本；\n` +
      `3. **对等回复**：对方回几个字 / 一句话，你的回复长度与节奏与之对等（不是靠硬规则，而是阶段逻辑：早期不长篇表白、不抢先投资）；\n` +
      `4. 措辞、视角、语气都按这套体系来，不模仿资料作者原话或使用者口吻；\n` +
      `5. **表达方式（结果层）也要像人**：\n` +
      `   - **短**：像发微信，一句顶多说一件事；不写「三段式长文」「首先/其次/最后」；\n` +
      `   - **接球**：先接住对方那句（回应/调侃），再往前推，不要一上来就给方案或总结；\n` +
      `   - **表情/语气词**：按人格习惯用（魅男导师克制——几乎不用 emoji，不堆「～」「哈哈」）；不要默认堆表情；\n` +
      `   - **字数对等**：对方发几个字，你就回几个字（最多 1.5 倍）；\n` +
      `   - 若上方给了「表达样本」，**学它的节奏、字数、分段和用词**，不是抄它的内容。`;
  }
  if (selfContext) {
    system += `\n\n# 关于「我」（使用者的自我档案）\n${selfContext}\n\n注意：以上是使用者本人的内核与价值排序。给建议时必须与之保持一致——若某条建议会违背其中「底线」项，则不要给出该建议。`;
  }
  if (opts.selfCheck && opts.selfCheck.mode !== 'man') {
    const sc = opts.selfCheck;
    const modeLabel = sc.mode === 'boy' ? '明显偏离内核' : '轻度偏离内核';
    system +=
      `\n\n# 内核觉察（本轮检出，先照见，再建议）\n` +
      `状态：${modeLabel}\n` +
      `事实观察：${sc.observation}\n` +
      `提醒：${sc.reminder}\n\n` +
      `回复要求（必须遵守）：\n` +
      `1. 先用一两句中性陈述照见这个状态（只引用事实观察；不评判、不贴标签、不使用「小男孩」等字眼称呼使用者）；\n` +
      `2. 随后给的建议与「可直接发送的话术候选」必须符合内核节奏——不讨好、不求确认、不自证、不逼问；不要教使用者用更熟练的方式讨好；\n` +
      `3. 若某条建议与此刻状态冲突，先调整该建议再给出。`;
  }
  if (styleContext) {
    system += `\n\n# 「我」的说话风格（仅用于可直接发送的话术）\n${styleContext}\n\n此风格只用于生成「使用者本人要发出去的话术候选」（格式如：可以这样回）；不用于决定你（导师）回复的语气腔调。`;
  }

  // 人物画像作为背景，让回复贴合"跟谁聊"
  if (personContext) {
    system += `\n\n# 对话对象画像\n${personContext}`;
  }

  // 可选：把学习资料作为背景注入（优先向量检索，失败退回关键词检索）
  if (useRag) {
    try {
      // P3-4 多模态检索：带图时先用图描述生成查询词，再检索资料
      let query = userMessage;
      if (image) {
        query = opts.imageQuery || (await buildImageQuery(image, userMessage));
      }
      const hits = query
        ? await searchSimilar(query, 3, { materialIds: opts.materialIds })
        : [];
      const similar = hits.length > 0 ? hits : await simpleSearchSimilar(query || userMessage || '图片', 3);
      if (similar.length > 0) {
        system += `\n\n# 可参考的学习资料（回答时可标注来源）\n${formatHits(similar).join('\n')}`;
      }
    } catch {
      /* RAG 失败不影响主流程 */
    }
  }

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string | ContentPart[] }> = [
    { role: 'system', content: system },
    ...history.slice(-historyLimit).map(h => ({ role: h.role, content: toApiContent(h) })),
  ];

  // 本轮：有图则图文一起发，无图纯文本
  if (image) {
    const parts: ContentPart[] = [];
    if (userMessage.trim()) parts.push({ type: 'text', text: userMessage });
    parts.push({ type: 'image_url', image_url: { url: image } });
    messages.push({ role: 'user', content: parts });
  } else {
    messages.push({ role: 'user', content: userMessage });
  }

  const openai = getOpenAI();
  const response = await openai.chat.completions.create({
    model: getModelName(),
    // SDK 对多模态 content 的联合类型较严格，这里按协议结构传入
    messages: messages as unknown as Parameters<typeof openai.chat.completions.create>[0]['messages'],
    temperature: 0.6,
    max_tokens: 1200,
  });

  const raw = response.choices[0]?.message?.content || '';
  if (!raw) {
    throw new Error('模型未返回内容');
  }
  return filterMoralContent(raw);
}

/** 当前模型名（与各服务保持一致）——来源：设置页配置 → 环境变量；都缺则抛配置错误 */
function getModelName(): string {
  return getModel();
}

export async function generateResponse(
  userMessage: string,
  conversationHistory: ChatMessage[],
  options?: {
    persona?: Persona;
    useRag?: boolean;
    ragLimit?: number;
    /** 限定检索范围（如当前人格关联的资料） */
    materialIds?: string[];
  }
): Promise<string> {
  const { persona, useRag = false, ragLimit = 3 } = options || {};

  let context = '';
  if (useRag) {
    try {
      const hits = await searchSimilar(userMessage, ragLimit, { materialIds: options?.materialIds });
      if (hits.length > 0) {
        context = `\n\n相关学习资料（回答时可标注来源）：\n${formatHits(hits).join('\n')}`;
      }
    } catch {
      console.log('Vector search failed, using simple search');
      const simpleResult = await simpleSearchSimilar(userMessage, ragLimit);
      if (simpleResult.length > 0) {
        context = `\n\n相关学习资料（回答时可标注来源）：\n${formatHits(simpleResult).join('\n')}`;
      }
    }
  }

  let systemPrompt = DEFAULT_SYSTEM_PROMPT;
  if (persona?.systemPrompt) {
    systemPrompt = persona.systemPrompt;
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt },
    ...conversationHistory.slice(-10),
    { role: 'user', content: userMessage + context },
  ];

  const openai = getOpenAI();
  const model = getModel();

  const response = await openai.chat.completions.create({
    model: model,
    messages: messages.map(m => ({ role: m.role, content: m.content })),
    temperature: 0.2,
    max_tokens: 1000,
  });

  const rawResponse = response.choices[0].message.content || '抱歉，我现在无法给出回复。';
  return filterMoralContent(rawResponse);
}

export async function generatePersonaDescription(
  materialContents: string[]
): Promise<string> {
  const openai = getOpenAI();
  const model = getModel();

  const response = await openai.chat.completions.create({
    model: model,
    messages: [
      {
        role: 'system',
        content: '你是一个人格塑造专家，请根据提供的学习资料，描述一个独特的AI人格特征。',
      },
      {
        role: 'user',
        content: `请根据以下学习资料，总结出一个独特的情感AI人格：
        
${materialContents.join('\n\n')}

请描述：
1. 人格名称
2. 性格特点
3. 说话风格
4. 适合的场景
5. 一个简短的系统提示词（用于对话）`,
      },
    ],
    max_tokens: 1500,
  });

  return response.choices[0].message.content || '';
}
