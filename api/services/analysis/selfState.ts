/**
 * 第 8 步：内核校验层（P0-4b · ★架构级改造）
 *
 * 设计依据：docs/自我模型设计.md §3.4。
 *
 * 主命题：L1/L2 是 L4/L3 的表现形式。
 *   脱离内核谈技巧 = 教会小男孩更熟练地讨好。
 *
 * 职责：
 *   1. 检测我方在本次互动中的状态（小男孩 / 男人 / 过渡期）；
 *   2. mode === 'boy' 时**否决**原话术并改写为符合内核的版本（硬约束拦截）；
 *   3. 无论是否拦截，都产出 SelfStateCheck 供前端展示"我此刻的状态"。
 *
 * 边界（必须遵守）：
 *   - 只陈述事实观察，不给用户贴负面标签；
 *   - 不鼓励操控或打压对方，只解释"保护自己的节奏"。
 *   原则：镜子的作用是照见，不是审判。
 */
import { chatJSON } from './llm.js';
import { pickArray, pickString } from '../json.js';
import { buildTheoryBlock, THEME_LABEL, getChapterTheory, listAllChapters } from '../knowledge/l4.js';
import type {
  ParsedDialog,
  ReplySuggestion,
  SignalSummary,
} from './types.js';
import type { SelfMode, SelfStateCheck, SelfSymptom, SelfValue } from '../selfTypes.js';

/* ==================== 第 8 步 · 状态觉察 ==================== */

/**
 * 设计原则（2026-12-25 重构）：
 *
 *   **「我此刻是不是小男孩模式」是判断问题，不是匹配问题。**
 *
 *   因此职责严格分层：
 *     - 确定性层：只产出**可计数的客观事实**（我方连发条数、平均长度、
 *       对方连续冷淡轮数）——这些是"事实"，不是"识别"。
 *       典型事实：连发 4 条 = 事实；"这 4 条是在求批准" = 判断。
 *     - LLM 层：参照 `docs/L4` 的全六关内核，判断"我是否偏离、偏离在哪一关"。
 *
 *   为什么不用句式正则：
 *     小男孩的表达有无限种说法，正则只能匹配"预先想到的句式"，
 *     且无法理解语境（"在吗"在催促时是症状、在分享时不是）。
 *     用正则去模拟 LLM 本就擅长的语义判断，是能力错配。
 *
 *   边界（必须遵守）：
 *     - 只陈述事实观察，不给用户贴负面标签；
 *     - 不鼓励操控或打压对方，只解释"保护自己的节奏"。
 *     原则：镜子的作用是照见，不是审判。
 */

/** 可计数的客观事实（零 LLM；不涉及语义识别） */
interface ObjectiveFacts {
  /** 我方消息条数 */
  userCount: number;
  /** 对方消息条数 */
  rivalCount: number;
  /** 我方平均字数 */
  userAvgLen: number;
  /** 对方平均字数（用于对比"篇幅悬殊"） */
  rivalAvgLen: number;
  /** 对方连续冷淡轮数（来自信号层，非本层计算） */
  iodStreak: number;
  /** 我方连发（对方未回应期间我方的最大连续消息数） */
  maxUserStreak: number;
}

/** 提取客观事实（纯计数，不做任何句式匹配） */
function extractFacts(dialog: ParsedDialog, summary: SignalSummary): ObjectiveFacts {
  const turns = dialog.turns;
  const userTurns = turns.filter(t => t.speaker === 'user');
  const rivalTurns = turns.filter(t => t.speaker === 'rival');

  const sumLen = (arr: typeof turns) => arr.reduce((s, t) => s + t.text.length, 0);

  // 我方最大连发段：连续 speaker='user' 的最长长度
  let maxUserStreak = 0;
  let current = 0;
  for (const t of turns) {
    if (t.speaker === 'user') { current++; maxUserStreak = Math.max(maxUserStreak, current); }
    else current = 0;
  }

  return {
    userCount: userTurns.length,
    rivalCount: rivalTurns.length,
    userAvgLen: userTurns.length > 0 ? sumLen(userTurns) / userTurns.length : 0,
    rivalAvgLen: rivalTurns.length > 0 ? sumLen(rivalTurns) / rivalTurns.length : 0,
    iodStreak: summary.iodStreak,
    maxUserStreak,
  };
}

/**
 * 把客观事实整理成"信号摘要"，供 LLM 参考。
 *
 * 注意用语：只陈述**可观测的数值与现象**，不做"这说明你在讨好"之类的判断——
 * 判断权交给 LLM（它更懂语境）。措辞保持中性，避免给用户贴标签。
 */
function factsBrief(facts: ObjectiveFacts): string {
  const lines: string[] = [];
  lines.push(`我方发言 ${facts.userCount} 条 / 对方 ${facts.rivalCount} 条`);
  if (facts.maxUserStreak >= 3) {
    lines.push(`我方出现过连续 ${facts.maxUserStreak} 条未被回应的情况`);
  }
  if (facts.userAvgLen > 0 && facts.rivalAvgLen > 0 && facts.userAvgLen >= facts.rivalAvgLen * 2) {
    lines.push(`我方平均字数明显高于对方（${Math.round(facts.userAvgLen)} vs ${Math.round(facts.rivalAvgLen)}）`);
  }
  if (facts.iodStreak >= 3) {
    lines.push(`对方连续 ${facts.iodStreak} 轮回应偏冷`);
  }
  return lines.join('；');
}

/* ==================== 状态觉察（LLM 主判） ==================== */

/** 症状 → 一句话提醒（兜底；优先从 L4 章节原文取，见 reminderForSymptom） */
const SYMPTOM_REMINDER_FALLBACK: Record<SelfSymptom, string> = {
  seeking_approval: '主导的第一步，是把重心从「求被选」拉回「我来判断」',
  fear_of_disconnect: '她不给窗口，我就收——她冷下来，我先看事实，不脑补',
  over_explaining: '被误解时不必立刻跪下解释，你的定义权可以留在自己手里',
};

/**
 * 症状 → 提醒语（兜底路径用）。
 *
 * 优先从 L4 章节（SQLite）取该症状对应关卡的首条关键句（原文），
 * L4 库不可用时退回内置文案。
 */
function reminderForSymptom(symptom: SelfSymptom): string {
  const theme = SYMPTOM_TO_THEME[symptom];
  const chapter = theme ? getChapterTheory(theme) : null;
  if (chapter?.keyPoints) {
    const first = chapter.keyPoints.split('\n')[0].trim();
    if (first) return first;
  }
  return SYMPTOM_REMINDER_FALLBACK[symptom];
}

/** 有效的症状枚举（LLM 输出须落在此集合内） */
const VALID_SYMPTOMS: SelfSymptom[] = ['seeking_approval', 'fear_of_disconnect', 'over_explaining'];

/** 症状 → 关卡主题（LLM 未给出 theme 时按症状兜底映射） */
const SYMPTOM_TO_THEME: Record<SelfSymptom, string> = {
  seeking_approval: 'approval',
  fear_of_disconnect: 'disconnect',
  over_explaining: 'self_proof',
};

/** 由命中症状数推导总体状态 */
function deriveMode(symptoms: SelfSymptom[]): SelfMode {
  if (symptoms.length === 0) return 'man';
  if (symptoms.length === 1) return 'transition';
  return 'boy';
}

/** 全部六关卡的参考文本（LLM 判断的"参考系"） */
function buildAllChaptersReference(): string {
  const chapters = listAllChapters();
  if (chapters.length === 0) return '';
  return chapters
    .map(c => {
      const label = THEME_LABEL[c.theme] || c.transformation;
      return `【第${c.seq}关 · ${label}】\n${c.keyPoints || c.title}`;
    })
    .join('\n\n');
}

/**
 * LLM 输出 → SelfStateCheck 归一化（流水线版 / Chat 自述版共用）。
 *
 * 防脏数据：mode 落在枚举内、symptoms 过滤合法值、theme 优先 LLM 结论
 * 否则按主症状兜底映射；observation/reminder 缺省时有各自的退路。
 */
function normalizeSelfCheck(
  data: {
    mode?: string;
    symptoms?: string[];
    theme?: string;
    observation?: string;
    reminder?: string;
  },
  factsBriefText: string,
): SelfStateCheck {
  const modeRaw = (data.mode || '').trim();
  const mode: SelfMode = modeRaw === 'boy' || modeRaw === 'transition' || modeRaw === 'man'
    ? modeRaw
    : 'man';

  const symptoms: SelfSymptom[] = Array.isArray(data.symptoms)
    ? data.symptoms.filter((s): s is SelfSymptom => VALID_SYMPTOMS.includes(s as SelfSymptom))
    : [];

  // theme：优先取 LLM 给出的合法关卡；否则按主症状兜底映射
  const themeRaw = (data.theme || '').trim();
  const theme: SelfStateCheck['theme'] =
    themeRaw && THEME_LABEL[themeRaw]
      ? (themeRaw as SelfStateCheck['theme'])
      : symptoms.length > 0
        ? (SYMPTOM_TO_THEME[symptoms[0]] as SelfStateCheck['theme'])
        : undefined;

  const observation = (data.observation || '').trim() ||
    (mode === 'man'
      ? '你在这段对话里保持了稳定的节奏，没有被对方的反应带跑'
      : factsBriefText);

  const reminder = (data.reminder || '').trim() ||
    (theme ? (getChapterTheory(theme)?.keyPoints.split('\n')[0] ?? '') : '') ||
    '继续按自己的节奏走：该推进时推进，该停时停';

  const result: SelfStateCheck = { mode, symptoms, observation, reminder };
  if (theme) result.theme = theme;
  return result;
}

/**
 * 状态觉察（LLM 主判 · 内化核心）。
 *
 * 职责分层（与旧版确定性检测的根本区别）：
 *   - 确定性层只提供**客观事实**（连发条数/长度对比/连续冷淡轮数）；
 *   - LLM 参照 `docs/L4` 的**全部六关内核**，判断：
 *       · 我此刻是否偏离自己的内核（mode）
 *       · 偏离在哪一关（theme）
 *       · 具体表现是什么（observation，只陈述事实）
 *
 * 为何如此：小男孩的表达有无限种说法，正则只能匹配预想句式、且读不懂语境。
 * "这句话是否体现求批准心态"是**语义判断**，天然属于 LLM；事实计数才属于确定性。
 *
 * 降级策略：LLM 不可用（mock）时退回**事实驱动**的保守判断——
 * 只在客观事实明显异常（如对方连续冷淡且我方连发）时给出 transition/boy，
 * 避免无依据地判定用户"是小男孩模式"（镜子的作用是照见，不是审判）。
 */
export async function checkSelfState(
  dialog: ParsedDialog,
  summary: SignalSummary,
): Promise<SelfStateCheck> {
  const facts = extractFacts(dialog, summary);
  const brief = factsBrief(facts);
  const reference = buildAllChaptersReference();

  const tail = dialog.turns
    .slice(-12)
    .map(t => `[${t.speaker === 'user' ? '我方' : '对方'}] ${t.text}`)
    .join('\n');

  const { data, mock } = await chatJSON<{
    mode?: string;
    symptoms?: string[];
    theme?: string;
    observation?: string;
    reminder?: string;
  }>({
    label: 'analysis/self-state',
    system:
      '你是「内核觉察器」。你的职责不是评判用户，而是像一面镜子，' +
      '参照给定的 L4 内核标准，照见用户此刻在互动中的状态。只输出 JSON。\n' +
      '判断原则：\n' +
      '1. 只依据对话中可观察到的表达与节奏，不臆测、不脑补；\n' +
      '2. 不贴负面标签，观察用中性陈述（如「你多次确认对方态度」而非「你很卑微」）；\n' +
      '3. 若没有明显偏离内核的证据，mode 应为 man（宁可放过，不可错判）；\n' +
      '4. theme 从给定的六关中选择最贴近的一关；无明显偏离时 theme 留空。',
    user:
      `【客观事实（已计数，供你参考，不代表判断）】\n${brief || '（无异常计数）'}\n\n` +
      `【对话近况】\n${tail}\n\n` +
      (reference
        ? `【我的 L4 内核参考（据此判断我是否偏离）】\n${reference}\n\n`
        : '') +
      `请判断我此刻的状态，输出 JSON：\n` +
      `{\n` +
      `  "mode": "boy | transition | man",\n` +
      `  "symptoms": ["seeking_approval" | "fear_of_disconnect" | "over_explaining"],\n` +
      `  "theme": "approval | disconnect | self_proof | rhythm | loss | definition | \"\"",\n` +
      `  "observation": "中性事实观察（1-2 句，只说看到了什么）",\n` +
      `  "reminder": "一句贴合对应关卡内核的提醒"\n` +
      `}\n` +
      `mode 判定：无偏离=man；轻度偏离=transition；明显偏离=boy。symptoms 可为空数组。只输出 JSON。`,
    temperature: 0.3,
    mock: { mode: '', symptoms: [], theme: '', observation: '', reminder: '' },
  });

  // ---- LLM 降级：退回事实驱动的保守判断（不臆断用户状态）----
  if (mock) {
    console.warn('[self-state] LLM 不可用，退回事实驱动的保守判断');
    return fallbackFromFacts(facts, summary);
  }

  return normalizeSelfCheck(data, brief);
}

/**
 * 事实驱动的兜底判断（LLM 不可用时使用）。
 *
 * 保守原则：只在**客观事实明显异常**时判定偏离，避免无依据地给用户贴标签。
 * 判定依据全部为计数事实：
 *   - 对方连续冷淡 ≥ 3 且我方连发 ≥ 3 → fear_of_disconnect
 *   - 对方连续冷淡 ≥ 3 且对话明显由我方单向支撑 → seeking_approval（弱判）
 */
function fallbackFromFacts(facts: ObjectiveFacts, summary: SignalSummary): SelfStateCheck {
  const symptoms: SelfSymptom[] = [];

  if (facts.iodStreak >= 3 && facts.maxUserStreak >= 3) {
    symptoms.push('fear_of_disconnect');
    if (facts.userCount >= 4) symptoms.push('seeking_approval');
  }

  const mode = deriveMode(symptoms);

  if (symptoms.length === 0) {
    return {
      mode,
      symptoms,
      observation: summary.iodStreak >= 3
        ? '对方连续几轮回应偏冷，你这边仍在保持发言'
        : '你在这段对话里保持了稳定的节奏，没有被对方的反应带跑',
      reminder: '继续按自己的节奏走：该推进时推进，该停时停',
    };
  }

  const primary = symptoms[0];
  return {
    mode,
    symptoms,
    observation: factsBrief(facts),
    reminder: reminderForSymptom(primary),
    theme: SYMPTOM_TO_THEME[primary] as SelfStateCheck['theme'],
  };
}

/* ==================== Chat 链路 · 自述版状态觉察 ==================== */

/**
 * 状态觉察 · Chat 自述版（2026-12-29 · 第 8 步延伸到 Chat 链路）。
 *
 * 背景：主命题「脱离 L4 谈 L1/L2 = 教会小男孩更熟练地讨好」。
 * Chat 里导师拿九术帮回复，若不先照见使用者状态，正好落进这个陷阱——
 * 所以文本对话轮在生成回复前先过本函数（截图轮走流水线第 8 步，不经这里）。
 *
 * 与 checkSelfState（流水线版）的区别：
 *   - 流水线版输入是**双方对话**（截图识别的 我方↔对方 轮次），
 *     事实层可计数（我方连发/长度对比/对方连续冷淡）；
 *   - Chat 版输入是**用户对导师的自述**（含对双方互动的转述），
 *     没有对方原始消息——事实层只保留「自述条数」这一诚实计数，
 *     **不伪造连发/冷淡计数**（否则会把"对导师多说话"误判成"对对方连发"）。
 *
 * 判断原则不变：LLM 参照 L4 六关；宁可放过，不可错判；只中性陈述。
 * 降级：LLM 不可用时保守返回 man（Chat 每轮都经过这里，不可用不能阻塞对话，
 * 也绝不无依据地给用户判偏离）。
 */
export async function checkSelfStateFromSelfReport(selfTexts: string[]): Promise<SelfStateCheck> {
  const texts = selfTexts
    .map(t => String(t || '').trim())
    .filter(Boolean);

  if (texts.length === 0) {
    return { mode: 'man', symptoms: [], observation: '', reminder: '' };
  }

  const brief = `用户近期向导师发出 ${texts.length} 条自述`;
  const tail = texts
    .slice(-12)
    .map(t => `[自述] ${t}`)
    .join('\n');
  const reference = buildAllChaptersReference();

  const { data, mock } = await chatJSON<{
    mode?: string;
    symptoms?: string[];
    theme?: string;
    observation?: string;
    reminder?: string;
  }>({
    label: 'chat/self-state',
    system:
      '你是「内核觉察器」。你的职责不是评判用户，而是像一面镜子，' +
      '参照给定的 L4 内核标准，照见用户此刻在互动中的状态。只输出 JSON。\n' +
      '判断原则：\n' +
      '1. 只依据用户自述中可观察到的表达与节奏，不臆测、不脑补；\n' +
      '2. 不贴负面标签，观察用中性陈述（如「你多次确认对方态度」而非「你很卑微」）；\n' +
      '3. 若自述中没有明显偏离内核的证据，mode 应为 man（宁可放过，不可错判）；\n' +
      '4. theme 从给定的六关中选择最贴近的一关；无明显偏离时 theme 留空。',
    user:
      `【材料说明】以下是用户对导师的自述（含其对与对方互动的转述），不是双方对话原文；\n` +
      `其中转述的真实性无法核实，仅作判断参考。\n\n` +
      `【客观事实（已计数，供你参考，不代表判断）】\n${brief}\n\n` +
      `【用户近况自述】\n${tail}\n\n` +
      (reference
        ? `【我的 L4 内核参考（据此判断我是否偏离）】\n${reference}\n\n`
        : '') +
      `请判断用户此刻在与对方关系中的状态，输出 JSON：\n` +
      `{\n` +
      `  "mode": "boy | transition | man",\n` +
      `  "symptoms": ["seeking_approval" | "fear_of_disconnect" | "over_explaining"],\n` +
      `  "theme": "approval | disconnect | self_proof | rhythm | loss | definition | \"\"",\n` +
      `  "observation": "中性事实观察（1-2 句，只说看到了什么）",\n` +
      `  "reminder": "一句贴合对应关卡内核的提醒"\n` +
      `}\n` +
      `mode 判定：无偏离=man；轻度偏离=transition；明显偏离=boy。symptoms 可为空数组。只输出 JSON。`,
    temperature: 0.3,
    mock: { mode: '', symptoms: [], theme: '', observation: '', reminder: '' },
  });

  if (mock) {
    console.warn('[self-state] Chat 自述版：LLM 不可用，保守跳过本轮判断');
    return {
      mode: 'man',
      symptoms: [],
      observation: '本轮未做内核判断',
      reminder: '继续按自己的节奏走：该推进时推进，该停时停',
    };
  }

  return normalizeSelfCheck(data, brief);
}

/* ==================== 硬约束改写 ==================== */

/** 把 SelfValue 底线项转成改写的约束文本 */
function boundariesOf(values: SelfValue[]): string[] {
  return values
    .filter(v => v.category === 'boundary' && (v.status ?? 'confirmed') === 'confirmed')
    .map(v => v.content);
}

interface ReviseResult {
  suggestions: ReplySuggestion[];
  /** 是否实际发生了改写 */
  revised: boolean;
}

/**
 * 按内核改写话术（硬约束拦截）。
 *
 * 触发条件：mode === 'boy'。
 * 目标：把"讨好的、自证的、逼问的"话术，改写为"有节奏、有边界"的版本。
 *
 * 失败兜底：LLM 不可用时，**不返回原话术**（那可能违反内核），
 * 而是返回空数组 + 由调用方提示"暂不给话术"。
 */
export async function reviseWithSelf(
  suggestions: ReplySuggestion[],
  state: SelfStateCheck,
  boundaries: string[],
): Promise<ReviseResult> {
  if (suggestions.length === 0) {
    return { suggestions, revised: false };
  }

  const symptomLabels: Record<SelfSymptom, string> = {
    seeking_approval: '求批准（反复确认对方态度）',
    fear_of_disconnect: '怕断联（对方冷淡时仍持续追发）',
    over_explaining: '过解释（急着自证清白）',
  };

  /**
   * L4 理论依据块（内化核心）。
   *
   * 从 docs/L4 抽取的关卡原文关键句，注入改写 prompt——
   * 使改写**有内核依据**，而不是只有抽象原则（改造前的缺口）。
   * 库不可用时为空串，prompt 自动省略该段。
   */
  const theoryBlock = buildTheoryBlock(state.symptoms);
  const themes = state.symptoms
    .map(s => SYMPTOM_TO_THEME[s])
    .filter((t, i, arr) => t && arr.indexOf(t) === i)
    .map(t => THEME_LABEL[t] || t);

  const { data, mock } = await chatJSON<{ suggestions: Array<{ text: string; risk: string; tactics?: string[] }> }>({
    label: 'analysis/self-revise',
    system:
      '你是话术改写器。任务：把带「小男孩模式」色彩的话术，改写为保持自己节奏与边界的版本。只输出 JSON。\n' +
      '改写原则：\n' +
      '1. 不讨好、不求确认、不逼对方表态；\n' +
      '2. 不自证清白、不解释过多；\n' +
      '3. 保留原话术的推进意图（若原本是退，则保持退）；\n' +
      '4. 语气平静、有分寸，不冷嘲热讽，不操控对方；\n' +
      '5. 篇幅不比原文更长；\n' +
      '6. 改写必须体现下方「L4 内核依据」的方向，而不是换一种讨好的说法。',
    user: `【我方当前状态】${state.observation}
【需要纠正的模式】${state.symptoms.map(s => symptomLabels[s]).join('；')}
${themes.length > 0 ? `【正在跨越的关卡】${themes.join('；')}` : ''}
${theoryBlock ? `\n【L4 内核依据（改写须符合此方向）】\n${theoryBlock}\n` : ''}${boundaries.length > 0 ? `\n【我的底线（不可违背）】${boundaries.join('；')}` : ''}

【原始话术（含小男孩模式色彩）】
${suggestions.map((s, i) => `${i + 1}. ${s.text}${s.risk ? `（风险：${s.risk}）` : ''}`).join('\n')}

请改写为符合上述原则的版本，输出 JSON：
{ "suggestions": [ { "text": "改写后话术", "risk": "风险说明", "tactics": [] } ] }
数量与原话术一致，每条 text 不超过 60 字。只输出 JSON。`,
    temperature: 0.6,
    mock: { suggestions: [] },
  });

  // LLM 降级：不返回原话术（可能违反内核），交给调用方提示"暂不给话术"
  if (mock) {
    console.warn('[self-state] 改写降级，不返回原话术（避免违反内核）');
    return { suggestions: [], revised: false };
  }

  const revised = pickArray(data, 'suggestions')
    .slice(0, 3)
    .map(s => {
      const text = pickString(s, 'text').trim();
      if (!text) return null;
      return {
        text,
        risk: pickString(s, 'risk').trim(),
        tactics: pickArray(s, 'tactics').map(String),
      };
    })
    .filter((s): s is ReplySuggestion => s !== null);

  return { suggestions: revised, revised: revised.length > 0 };
}

/** 便捷入口：给定 SelfProfile 的价值与状态，执行改写 */
export async function applySelfGate(
  suggestions: ReplySuggestion[],
  state: SelfStateCheck,
  values: SelfValue[],
): Promise<ReviseResult> {
  if (state.mode !== 'boy') {
    return { suggestions, revised: false };
  }
  return reviseWithSelf(suggestions, state, boundariesOf(values));
}
