/**
 * 人格「内化」：分块全文吸收 → 观点抽取 → 层级树合并（思维导图式数据结构）
 *
 * 背景（改造前的问题）：
 *   创建人格时 generatePersonaFromMaterials 只喂 summary（常常是 200 字书封），
 *   一份 13 万字的书 = 1 个知识节点（= 前 200 字），且在「对话时」只取前 6 个节点，
 *   等于从未真正内化。本模块负责把「整本资料的全文」变成可检索的观点树。
 *
 * 流程：
 *   1. chunkText 把资料切成 ~600 字的块（不硬切词，按句/段边界）
 *   2. 每块喂 LLM，抽取 1~3 条「可复述的独立观点」+（可选）主题分类
 *   3. 合并去重（相同/高度相似的句子只留一条，保权重高的来源）
 *   4. 用主题分类把叶子挂到 branch 下：root → branch(主题) → concept(观点)
 *      —— 树存在 knowledgeGraph 里（parentId 指向父节点），对话时按问题检索、
 *      顺着层级钻取，而不是平铺扫 279 个 chunk。
 *
 * 产出：
 *   - 节点数 / 分支数 / 覆盖率（已处理块数 / 总块数）/ 耗时（便于「怎么知道做成了」）
 */

import { v4 as uuidv4 } from 'uuid';
import { chunkText, type TextChunk } from './chunking.js';
import { chatJSON } from './analysis/llm.js';
import { errorMessage } from './errors.js';
import type { KnowledgeNode } from './personaAgent.js';

/** 抽取产物：一条独立观点 */
export interface ExtractedPoint {
  /** 可复述的观点（一句话，<= 60 字） */
  point: string;
  /**
   * 跨批去重键（2026-12-31）：批处理时把前面批次已采纳观点的 pointKey 带进来，
   * 命中则跳过——字段名故意与 pointKey 不冲突，避免和 normalizePoints 字段混。
   */
  dupKey?: string;
  /**
   * 适用情境 / 触发条件（2026-12-31 吸收「情境化行动指引」）：
   * 这条观点在什么局面下用、看到什么信号、该怎么做——把知识从「孤立观点」变成
   * 「情境→行动」。<= 40 字，可空（非一切资料都有情境）。
   */
  when?: string;
  /** 主题（用于归到哪个 branch）—— LLM 自由给；归并时按相似度聚 */
  theme?: string;
  /** 原文佐证（原句摘录，<= 120 字，可空） */
  evidence?: string;
}

/** 分块抽取的回调（供 SSE 进度展示） */
export type OnDistillProgress = (info: {
  phase: 'chunking' | 'extracting' | 'merging';
  done: number;
  total: number;
  /** 本块抽到的观点数（extracting 阶段） */
  points?: number;
  /** 已累计抽到的观点数（extracting 阶段）——进度里展示"累计"比"本块"更有意义 */
  totalPoints?: number;
  /** 失败时的原因（不中断整体流程，跳过该块） */
  error?: string;
}) => void;

export interface DistillOptions {
  /** 每块最大字数（默认 600，与检索分块一致） */
  chunkSize?: number;
  /**
   * 最多处理多少块。
   * - 不传 / 0 → **全量**（所有正文块，一次跑完）
   * - 传 N → 均匀采样 N 块（覆盖全书）
   */
  maxChunks?: number;
  /** 进度回调 */
  onProgress?: OnDistillProgress;
  /** 并发数（默认 2，平衡速度与限流） */
  concurrency?: number;
}

export interface DistillResult {
  nodes: KnowledgeNode[];
  /** 树根节点（每份资料一个 root） */
  roots: KnowledgeNode[];
  stats: {
    totalChunks: number;
    processedChunks: number;
    failedChunks: number;
    points: number;
    branches: number;
    leaves: number;
    /** 质量指标（2026-12-31）：带原文依据的叶子数（evidence 非空） */
    leavesWithEvidence?: number;
    /** 质量指标：含对话/案例的叶子数（evidence 里有引号对话或「我方/对方」形态） */
    caseLeaves?: number;
    /** ★总图（2026-12-31）：多份资料合并成的主题章数（chapter 节点数） */
    chapters?: number;
    /** ★总图：总图是否建立成功（false=资料少/LLM 不可用，退回各自森林） */
    mapOk?: boolean;
    durationMs: number;
    /** 诊断：模型返回的原始样本（抽取为空时便于排查，最多 3 条） */
    rawSamples?: string[];
  };
}

/** 从 LLM 返回里取点（容错：字符串/对象、外层包装、字段名变体都接受） */
function normalizePoints(raw: unknown): ExtractedPoint[] {
  // 支持 "{ data: { points: [...] } }" / "{ items: [...] }" 这类外层包装（最多剥 3 层）
  let value: unknown = raw;
  for (let depth = 0; depth < 3 && value && typeof value === 'object' && !Array.isArray(value); depth++) {
    const o = value as Record<string, unknown>;
    const found = ['points', 'items', 'data', 'results', 'list']
      .map(k => o[k])
      .find(v => Array.isArray(v) || (v && typeof v === 'object'));
    if (found === undefined) break;
    value = found;
  }
  // ★ 单个「点对象」的情况（如 {"point":"...","theme":"..."}）也要能识别
  let arr: unknown[];
  if (Array.isArray(value)) {
    arr = value;
  } else if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    const hasPointField = [o.point, o.text, o.content, o.idea, o.title, o['观点'], o['内容'], o['要点'], o['核心观点'], o['一句话']]
      .some(v => typeof v === 'string' && v.trim());
    arr = hasPointField ? [value] : [];
  } else if (typeof value === 'string' && value.trim()) {
    arr = [value];
  } else {
    arr = [];
  }
  const out: ExtractedPoint[] = [];
  for (const item of arr) {
    if (typeof item === 'string') {
      const p = item.trim();
      if (p) out.push({ point: p });
      continue;
    }
    if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      // 字段名变体：英文（point/text/content/idea/title）+ 中文（观点/内容/要点/要点摘要/主题）
      const cand = [o.point, o.text, o.content, o.idea, o.title, o['观点'], o['内容'], o['要点'], o['核心观点'], o['一句话']];
      const p = (cand.find(v => typeof v === 'string' && v.trim()) as string | undefined)?.trim() || '';
      if (!p) continue;
      const pick = (v: unknown): string | undefined =>
        typeof v === 'string' && v.trim() ? v.trim() : undefined;
      out.push({
        point: p,
        theme: pick(o.theme) ?? pick(o['主题']) ?? pick(o.category) ?? pick(o['类别']),
        evidence: pick(o.evidence) ?? pick(o['原文']) ?? pick(o['原文佐证']) ?? pick(o['依据']),
        // 情境（2026-12-31）：when / 适用情境 / 触发条件 三种叫法都收
        when: pick(o.when) ?? pick(o['适用情境']) ?? pick(o['情境']) ?? pick(o['触发条件']) ?? pick(o['条件']),
      });
    }
  }
  return out;
}

/** 观点去重键：去掉空白与标点后比较 */
function pointKey(p: string): string {
  return p.replace(/[\s，。、；：？！,.!?;:]+/g, '').toLowerCase();
}

/** 两段文本相似度（字符 bigram Jaccard，用于判重/归并主题） */
function similarity(a: string, b: string): number {
  const norm = (t: string) => t.replace(/[\s，。、；：？！,.!?;:]+/g, '');
  const grams = (t: string) => {
    const s = norm(t);
    const set = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const A = grams(a);
  const B = grams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

/**
 * 目录/标题类块的判定（启发式，仅用于「跳过不值得抽的块」）。
 *
 * 实测：一本扫描版书的 279 块里，前 60 块有 39 块是目录（「1.1 得到女人的步骤 …… 4」
 * 这种带引导点和页码的行）——模型看到目录只会返回 {"points":[]}，白花一次 LLM 调用。
 * 判据：过半数是「引导点 + 页码」或大段省略号的行。
 */
function isTocLikeChunk(text: string): boolean {
  const lines = text.split(/\n+/).map(s => s.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  // 目录行：带引导点（···/……）的行（有页码更好，没页码也算）
  const dotted = lines.filter(l => /[.·…]{3,}/.test(l) || /[…]{2,}/.test(l)).length;
  const totalLen = text.replace(/\s+/g, '').length || 1;
  const dotLen = (text.match(/[.·…]/g) || []).length;
  // 两种情况算目录：①行数过半是目录行 ②整块 30% 以上是引导点（纯目录行）
  return dotted / lines.length > 0.5 || dotLen / totalLen > 0.3;
}

/** 抽取单块的提示词 */
function buildExtractPrompt(chunk: TextChunk, materialTitle: string, totalChunks: number): string {
  return `下面是一份学习资料《${materialTitle}》的第 ${chunk.index + 1}/${totalChunks} 块。
请从这块内容里抽出「可复述的独立观点」——即这条资料想教人的判断/原则/方法/常见误区/案例启示。
**这块是正文，务必抽取：能抽几条就抽几条，最少 1 条**（只有整块完全是目录/版权/页码这类无信息内容，才返回空数组）。

★ 三条硬规则（2026-12-31 用户实测结论 + 情境化改造）：
① 如果内容是**对话/案例/聊天记录**，**必须保留原话**——在 evidence 里逐字摘录关键对话（含对方的反应/心理活动标注），不要改写成抽象结论；
② 观点（point）照常抽，但**每条观点必须挂上能支撑它的原话/案例片段**（evidence 不许空着糊弄——找不到原文依据的观点宁可不抽）；
③ 每条观点尽量补一个 **when（适用情境/触发条件）**——「什么局面下用、看到什么信号、该怎么做」，把知识写成「情境→行动」而不是孤立道理；资料里没有明确情境时省略该字段，不要凭空编。

每条用一句话说清观点（<= 60 字）。
只输出 JSON：
{ "points": [ { "point": "一句可复述的观点", "when": "适用情境/触发条件（<=40字，如：女生突然不回消息时）", "theme": "所属主题（2-8字）", "evidence": "【原文依据】逐字摘录（<=200字；对话/案例必须原样保留，含心理活动标注）" } ] }

要求：
1. point 要独立可懂（脱离原文也能理解），不要写"本文说了"这类元描述；
2. 优先抽取: 判断标准 / 原则 / 方法步骤 / 常见误区 / 案例启示；
3. **尽量抽满 3 条**（只要内容里有多条信息就都抽出来，不要只给 1 条就交差）；
4. theme 用来归类（比如"开场""推拉""三阶段理论"），同一主题尽量用同一词；
5. evidence 是必填的：优先逐字摘录原文（对话、案例、关键句），不要凭空归纳；
6. when 尽量填（写清楚「在什么情境下」用这条；没有明确情境可省略，不许编造）；
7. 只输出 JSON。`;
}

function buildTree(
  materialId: string,
  materialTitle: string,
  points: ExtractedPoint[],
  crossBatchSeen: string[] = [],
): { nodes: KnowledgeNode[]; branches: number; leaves: number } {
  const now = new Date();
  const nodes: KnowledgeNode[] = [];

  // 1) root
  const rootId = `root-${materialId.slice(0, 8)}`;
  const root: KnowledgeNode = {
    id: rootId,
    type: 'root',
    content: materialTitle,
    sourceMaterialId: materialId,
    weight: 1,
    createdAt: now,
  };
  nodes.push(root);

  // 2) 按 theme 归并到 branch（theme 为空/相近的归到「综合」）
  const branchMap = new Map<string, KnowledgeNode>(); // themeKey → branch node
  let bi = 0;
  const getBranch = (theme?: string): KnowledgeNode => {
    const t = (theme || '').trim();
    // 与已有 branch 主题做相似度归并（>=0.55 视为同一主题）
    let existing: KnowledgeNode | undefined;
    for (const b of branchMap.values()) {
      if (t && similarity(t, b.content) >= 0.55) {
        existing = b;
        break;
      }
    }
    if (existing) return existing;
    const name = t || '综合';
    const key = pointKey(name) || `branch-${bi}`;
    const b: KnowledgeNode = {
      id: `branch-${bi}`,
      type: 'branch',
      content: name,
      parentId: rootId,
      sourceMaterialId: materialId,
      weight: 1,
      createdAt: now,
    };
    bi += 1;
    branchMap.set(key, b);
    nodes.push(b);
    return b;
  };

  // 3) 叶子观点 → 去重 → 挂 branch
  //    跨批去重（2026-12-31）：批处理时把前面批次已采纳观点的 pointKey 带进来
  const seen: string[] = [...crossBatchSeen];
  let li = 0;
  for (const p of points) {
    const key = pointKey(p.point);
    if (!key || key.length < 4) continue;
    // 与已采纳观点高度相似（>=0.8）就跳过（重复观点）
    if (seen.some(s => similarity(s, key) >= 0.8)) continue;
    seen.push(key);
    const branch = getBranch(p.theme);
    nodes.push({
      id: `leaf-${li}`,
      type: 'concept',
      content: p.point,
      parentId: branch.id,
      sourceMaterialId: materialId,
      evidence: p.evidence,
      ...(p.when && p.when.trim() ? { when: p.when.trim() } : {}),
      weight: 1,
      createdAt: now,
    });
    li += 1;
  }

  return { nodes, branches: bi, leaves: li };
}

/**
 * 对一份资料做分块抽取并合并成树（只建树，不写库）。
 *
 * 失败语义：单块失败只跳过该块（计入 failedChunks），不中断整体。
 */
export async function distillPersonaMaterial(input: {
  id: string;
  title: string;
  content: string;
}, options?: DistillOptions & { existingPoints?: string[] }): Promise<{ tree: { nodes: KnowledgeNode[]; branches: number; leaves: number }; stats: DistillResult['stats'] }> {
  const start = Date.now();
  // maxChunks 不传或 <=0 → 全量（不采样，跑完所有正文块）
  const maxChunksRaw = options?.maxChunks ?? 0;
  const maxChunks = maxChunksRaw > 0 ? maxChunksRaw : Number.POSITIVE_INFINITY;
  const concurrency = Math.max(1, Math.min(4, options?.concurrency ?? 2));
  const onProgress = options?.onProgress;

  const chunks = chunkText(input.content, { maxLength: options?.chunkSize ?? 600, overlap: 80 });
  const totalChunks = chunks.length;
  // 过滤目录/标题类块：这类块模型只会返回空（实测前 60 块有 39 块是目录，拖累了产出）
  const contentChunks = chunks.filter(c => !isTocLikeChunk(c.text));
  const skippedToc = totalChunks - contentChunks.length;
  // 均匀采样：当正文块数 > maxChunks 时，等间隔取（覆盖全书各章节）
  // —— 实测只取前 60 块时，前部多为故事叙述（引号对话占 39/60），模型抽不到「观点」；
  //    均匀采样能把方法论/原则类章节也覆盖进来。
  const target = Number.isFinite(maxChunks) && contentChunks.length > maxChunks
    ? Array.from({ length: maxChunks }, (_, i) => contentChunks[Math.floor(i * contentChunks.length / maxChunks)])
    : contentChunks;
  /** 本次实际计划处理的块数（受 maxChunks 限制）——进度用这个，避免变成 1/279 */
  const plannedChunks = target.length;
  if (skippedToc > 0) {
    console.log(`[personaDistill] 跳过 ${skippedToc} 个目录/标题块（共 ${totalChunks} 块，剩 ${contentChunks.length} 块可抽）`);
  }

  onProgress?.({ phase: 'chunking', done: 0, total: plannedChunks });

  const allPoints: ExtractedPoint[] = [];
  let failedChunks = 0;
  let processed = 0;
  /** 连续失败计数：LLM 不可用（无 key/断网）时早停，避免白跑 60 次 */
  let consecutiveFailures = 0;
  const MAX_CONSECUTIVE_FAILURES = 3;
  /** 诊断：保存模型原始返回样本（最多 3 条），用于排查「0 观点」 */
  const rawSamples: string[] = [];
  const pushRawSample = (v: unknown) => {
    if (rawSamples.length >= 3) return;
    try {
      const str = typeof v === 'string' ? v : JSON.stringify(v);
      rawSamples.push((str || '').slice(0, 400));
    } catch { /* ignore */ }
  };

  // 小并发批量抽取
  for (let i = 0; i < target.length; i += concurrency) {
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      console.warn(`[personaDistill] 连续 ${MAX_CONSECUTIVE_FAILURES} 块 LLM 不可用，提前停止（已处理 ${processed}/${plannedChunks} 块）`);
      break;
    }
    const batch = target.slice(i, i + concurrency);
    const results = await Promise.all(
      batch.map(async (chunk) => {
        try {
          const { data, mock } = await chatJSON<{ points?: unknown }>({
            label: `persona/distill#${chunk.index}`,
            system: '你是知识观点抽取器。从给的学习资料片段中抽取独立可复述的观点。只输出 JSON。',
            user: buildExtractPrompt(chunk, input.title, totalChunks),
            temperature: 0.3,
            maxTokens: 800,
            mock: { points: [] },
          });
          if (mock) {
            // LLM 不可用（无 key/超时）：该块无产出
            return { index: chunk.index, points: [] as ExtractedPoint[], failed: true };
          }
          // data 可能是 { points: [...] }，也可能直接是数组/外层包装 —— normalizePoints 都兼容
          const pts = normalizePoints(data?.points ?? data);
          if (pts.length === 0) {
            let rawDump = '';
            try { rawDump = JSON.stringify(data).slice(0, 500); } catch { rawDump = String(data).slice(0, 500); }
            console.warn(`[personaDistill] 块 #${chunk.index} 返回 JSON 但抽不到观点（keys: ${Object.keys(data || {}).join(',')}）raw: ${rawDump}`);
            pushRawSample(data);
          }
          return { index: chunk.index, points: pts, failed: false };
        } catch (e) {
          console.warn(`[personaDistill] 块 #${chunk.index} 抽取失败:`, errorMessage(e, String(e)));
          return { index: chunk.index, points: [] as ExtractedPoint[], failed: true };
        }
      })
    );

    for (const r of results) {
      processed += 1;
      if (r.failed) { failedChunks += 1; consecutiveFailures += 1; } else { consecutiveFailures = 0; }
      allPoints.push(...r.points);
      onProgress?.({ phase: 'extracting', done: processed, total: plannedChunks, points: r.points.length, totalPoints: allPoints.length });
    }
  }

  onProgress?.({ phase: 'merging', done: processed, total: plannedChunks });

  const crossBatchSeen = (options?.existingPoints || [])
    .map(p => pointKey(p))
    .filter(k => k.length >= 4);
  const tree = buildTree(input.id, input.title, allPoints, crossBatchSeen);

  // 质量指标（2026-12-31）：evidence 覆盖率 + 案例保留数
  const leafNodes = tree.nodes.filter(n => n.type !== 'root' && n.type !== 'branch');
  const leavesWithEvidence = leafNodes.filter(n => (n.evidence || '').trim().length > 0).length;
  const caseLeaves = leafNodes.filter(n => {
    const ev = (n.evidence || '');
    return /(?:[：:]|"[^"]{2,}")/.test(ev) || /我方|对方|她说|他说|女生说|男生说/.test(ev);
  }).length;

  return {
    tree,
    stats: {
      totalChunks,
      processedChunks: processed,
      failedChunks,
      points: allPoints.length,
      branches: tree.branches,
      leaves: tree.leaves,
      leavesWithEvidence,
      caseLeaves,
      durationMs: Date.now() - start,
      ...(rawSamples.length > 0 ? { rawSamples } : {}),
    },
  };
}

/* ==================== 总图：多份资料的「章节」归纳（2026-12-31） ==================== */

/**
 * 总图节点类型：'map' 是整棵人格树的总根，'chapter' 是主题章（目录）。
 * ⚠️ 不加进 personaAgent 的 KnowledgeNode.type 联合类型（避免下游 record 全量补键），
 *    这里用节点字符串判断 + 泛型参数传递。
 */
export interface MapNode {
  id: string;
  type: 'map' | 'chapter';
  content: string;
  parentId?: string;
  weight: number;
  createdAt: Date;
}

export interface ChapterPlan {
  name: string;
  /** 该章涵盖的资料下标（0-based） */
  materials: number[];
  /** 该章一句话说明（可选） */
  desc?: string;
}

/**
 * 用一次 LLM 把「若干份资料的 branch 主题列表」归纳成 4~10 个**主题章**（目录）。
 *
 * 调用时机：所有资料各自蒸馏完（拿到每份资料的 branch 名）之后、buildTree 之前。
 * 调用失败/LLM 不可用 → 返回 null（调用方退回「各自一棵树」的旧结构，不报错）。
 *
 * 设计要点：
 * - 输入很小（每份资料只给 branch 名，不是正文），一次调用即可；
 * - 章名用**简短名词短语**（用户原话「字数少、清晰即可」），要求 2~8 字；
 * - 每章必须至少覆盖一份资料，资料下标越界/重复的容错丢弃。
 */
export async function mapChapters(
  materials: Array<{ title: string; branches: string[] }>,
  opts?: { label?: string; totalMaterials?: number },
): Promise<ChapterPlan[] | null> {
  if (materials.length < 2) return null; // 单份资料不需要总图
  const overview = materials
    .map((m, i) => `${i}. 《${m.title}》 — 分支：${m.branches.join('、') || '（无分支）'}`)
    .join('\n');
  const prompt = `下面是一批学习资料的目录（只有资料标题和它内部的主题分支，没有正文）。
请站在「读者怎么学」的角度，把这些资料归纳成主题章（相当于一本书的目录）：
- 章数不超过材料份数（当前 ${materials.length} 份资料 → 输出 4~10 章，最多 ${materials.length} 章）；
- **每份资料都必须归属到某一章**：materials 列出该章包含的资料下标（可以是多个下标，例如一章 3~6 篇）；不要漏掉任何一份资料，不要造出没有资料的章；
- 每章是一个简短的名词短语，2~8 个字，清晰即可（如「问题解析」「开场」「场景应对」「案例分析」），不要写完整句子；
- 只输出 JSON：{"chapters":[{"name":"章名","desc":"一句话说明（<=30字）","materials":[下标...]}]}

资料清单（下标: 标题 — 分支）：
${overview}`;
  try {
    const { data, mock } = await chatJSON<{ chapters?: unknown }>({
      label: opts?.label || 'persona/distill#map',
      system: '你是知识结构整理专家。把资料归成清晰的章节目录。只输出 JSON。',
      user: prompt,
      temperature: 0.2,
      maxTokens: 1200,
      mock: { chapters: [] },
    });
    if (mock) return null;
    const raw = (data && typeof data === 'object' && 'chapters' in data ? (data as { chapters?: unknown }).chapters : data) as unknown;
    let arr: unknown[];
    if (Array.isArray(raw)) arr = raw;
    else if (raw && typeof raw === 'object') {
      const o = raw as Record<string, unknown>;
      const found = [o.chapters, o.list, o.items, o.data].find(Array.isArray);
      arr = (found as unknown[] | undefined) || [];
    } else arr = [];
    const out: ChapterPlan[] = [];
    const seenNames = new Set<string>();
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const o = item as Record<string, unknown>;
      const name = [o.name, o.title, o.chapter, o['章名'], o['名称']]
        .find(v => typeof v === 'string' && v.trim()) as string | undefined;
      if (!name) continue;
      const nm = name.trim().slice(0, 12);
      const key = nm.replace(/\s+/g, '');
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      const ms = Array.isArray(o.materials) ? o.materials : [];
      const idx = Array.from(new Set(ms
        .map(v => (typeof v === 'number' ? v : Number(v)))
        .filter(n => Number.isInteger(n) && n >= 0 && n < materials.length)));
      if (idx.length === 0) continue;
      out.push({
        name: nm,
        desc: typeof o.desc === 'string' ? o.desc.slice(0, 40) : undefined,
        materials: idx,
      });
    }
    if (out.length === 0) return null;
    // ★兜底（2026-12-31）：LLM 没把某份资料归进任何章 → 统一收进「综合」章，
    //   保证总图 100% 覆盖（此前 49 篇只归了 12 章，37 篇 root 未挂章）。
    const covered = new Set<number>();
    for (const c of out) for (const mi of c.materials) covered.add(mi);
    const orphans: number[] = [];
    for (let i = 0; i < materials.length; i++) if (!covered.has(i)) orphans.push(i);
    if (orphans.length > 0) {
      const misc = out.find(c => c.name === '综合');
      if (misc) misc.materials.push(...orphans);
      else out.push({ name: '综合', desc: '未单独归章的其余资料', materials: orphans });
    }
    if (out.length > 12) return out.slice(0, 12);
    return out;
  } catch (e) {
    console.warn('[personaDistill] 总图归纳失败，退回各自森林:', errorMessage(e, String(e)));
    return null;
  }
}

/**
 * 在「每份资料一棵树」之上挂一层总图：
 *   map（总根）→ chapter（主题章）→ 各资料的 root → branch → leaf
 *
 * 返回新节点数组（总图节点在前，原节点 parent 改写为 chapterId；资料 root 的 parentId 由无变有）。
 */
export function attachChapterMap(
  nodes: KnowledgeNode[],
  roots: KnowledgeNode[],
  chapters: ChapterPlan[],
): { nodes: KnowledgeNode[]; chapters: number } {
  const now = new Date();
  const mapId = 'map-root';
  const out: KnowledgeNode[] = [];
  const mapNode: KnowledgeNode = {
    id: mapId, type: 'root', content: '总图', weight: 1, createdAt: now,
  } as unknown as KnowledgeNode;
  // 用字符串 type 标记 'map'，避免改 personaAgent 的联合类型
  (mapNode as unknown as MapNode).type = 'map';
  out.push(mapNode);

  const chapterNodes: Array<KnowledgeNode & { id: string }> = chapters.map((c, i) => {
    const n = {
      id: `chapter-${i}`, type: 'chapter' as unknown as KnowledgeNode['type'], content: c.name,
      parentId: mapId, weight: 1, createdAt: now,
    };
    return n as unknown as KnowledgeNode & { id: string };
  });
  out.push(...chapterNodes);

  // 资料 root → 它所属 chapter（取第一个列出的 chapter；多章共用时以第一个为准，避免一节点多父）
  const rootToChapter = new Map<string, string>();
  chapters.forEach((c, ci) => {
    for (const mi of c.materials) {
      const r = roots[mi];
      if (r && !rootToChapter.has(r.id)) rootToChapter.set(r.id, `chapter-${ci}`);
    }
  });
  const cloned = nodes.map(n => {
    if (n.type === 'root' && rootToChapter.has(n.id)) {
      return { ...n, parentId: rootToChapter.get(n.id) };
    }
    return n;
  });
  out.push(...cloned);
  return { nodes: out, chapters: chapterNodes.length };
}

/**
 * 多份资料依次蒸馏并合并成一棵森林（每份资料一个 root，共用同一函数）。
 *
 * ★总图（2026-12-31）：蒸馏完每份资料的树后，用一次 LLM 把各资料的 branch 主题
 *   归纳成 4~10 个「主题章」，挂到总根 map-root 下（map → chapter → root → branch → leaf）。
 *   资料少于 2 份 或 LLM 不可用 → 不加总图，退回各自一棵树。
 */
export async function distillPersonaMaterials(
  materials: Array<{ id: string; title?: string; content: string }>,
  options?: DistillOptions & {
    onMaterial?: (idx: number, total: number) => void;
    /** 跨批去重（2026-12-31）：前面批次已采纳观点的 pointKey；命中则跳过 */
    existingPoints?: string[];
  },
): Promise<DistillResult> {
  const start = Date.now();
  const nodes: KnowledgeNode[] = [];
  const roots: KnowledgeNode[] = [];
  const totals = { totalChunks: 0, processedChunks: 0, failedChunks: 0, points: 0, branches: 0, leaves: 0 };
  const allRawSamples: string[] = [];
  /** 跨批去重集合：existingPoints + 本批已采纳的叶子 pointKey（点进入即记，跨资料去重） */
  const seenKeys: string[] = (options?.existingPoints || [])
    .map(p => pointKey(p))
    .filter(k => k.length >= 4);

  for (let mi = 0; mi < materials.length; mi++) {
    const m = materials[mi];
    options?.onMaterial?.(mi, materials.length);
    // 把当前 seenKeys 作为「已有观点」传入本份资料的蒸馏（每份资料都重新传入，避免批内重复）
    const { tree, stats } = await distillPersonaMaterial(
      { id: m.id, title: m.title || '学习资料', content: m.content },
      { ...options, existingPoints: seenKeys },
    );
    // 本份资料新采纳的叶子加入跨批去重集合
    for (const n of tree.nodes) {
      if (['concept', 'strategy', 'example', 'rule'].includes(String(n.type))) {
        const k = pointKey(n.content || '');
        if (k.length >= 4) seenKeys.push(k);
      }
    }
    nodes.push(...tree.nodes);
    roots.push(tree.nodes.find(n => n.type === 'root')!);
    totals.totalChunks += stats.totalChunks;
    totals.processedChunks += stats.processedChunks;
    totals.failedChunks += stats.failedChunks;
    totals.points += stats.points;
    totals.branches += stats.branches;
    totals.leaves += stats.leaves;
    if (stats.rawSamples) allRawSamples.push(...stats.rawSamples);
  }

  // ★总图：把所有资料的 branch 主题列表交给一次 LLM，归纳成主题章，挂到总根下
  let mapOk = false;
  let chapters = 0;
  if (materials.length >= 2 && roots.length === materials.length) {
    const branchList = roots.map(r =>
      nodes.filter(n => n.type === 'branch' && n.parentId === r.id).map(n => n.content),
    );
    const plans = await mapChapters(
      materials.map((m, i) => ({ title: m.title || '学习资料', branches: branchList[i] || [] })),
      // 传资料总数：正常每份资料只归一章（overview 已写明，这里再约束）
      { totalMaterials: materials.length },
    );
    if (plans && plans.length > 0) {
      const wrapped = attachChapterMap(nodes, roots, plans);
      nodes.splice(0, nodes.length, ...wrapped.nodes);
      chapters = wrapped.chapters;
      mapOk = true;
    }
  }

  return {
    nodes,
    roots,
    stats: {
      ...totals,
      chapters,
      mapOk,
      durationMs: Date.now() - start,
      ...(allRawSamples.length > 0 ? { rawSamples: allRawSamples.slice(0, 5) } : {}),
    },
  };
}

/**
 * ★总图重建（2026-12-31 批处理收尾用）：对「已有多批合并的知识图谱」重新归纳一次主题章。
 *
 * 场景：内部按 8~10 篇一批蒸馏，每批末尾 `distillPersonaMaterials` 都会按该批资料
 * 生成一次临时总图；全部批跑完后，需要拿**全部资料的 branch 列表**重算一次总图，
 * 否则章节只覆盖最后一批。
 *
 * 做法（幂等）：
 *   1) 拆掉旧的总图节点（type=map / chapter），保留其余节点；
 *   2) 复原资料 root 的 parentId（指向旧 chapter 的改为无父）；
 *   3) 重新 `mapChapters` → `attachChapterMap` 挂回。
 * 资料 < 2 份 或 LLM 不可用时返回原数组（不做破坏）。
 */
export async function rebuildChapterMap(
  nodes: KnowledgeNode[],
  materialsTitles: Array<{ id: string; title: string }>,
): Promise<{ nodes: KnowledgeNode[]; chapters: number; mapOk: boolean; uncovered: number }> {
  const isMap = (n: { type?: string }) => String(n.type) === 'map';
  const isChapter = (n: { type?: string }) => String(n.type) === 'chapter';
  // 1) 拆旧总图；资料 root 的 parentId 若指向旧 chapter，先清掉
  const kept = nodes
    .filter(n => !isMap(n) && !isChapter(n))
    .map(n => (n.type === 'root' && n.parentId && String(n.parentId).startsWith('chapter-')
      ? { ...n, parentId: undefined }
      : n));
  const roots = kept.filter(n => n.type === 'root');
  if (roots.length < 2) return { nodes, chapters: 0, mapOk: false, uncovered: 0 };

  // 2) 按 root 顺序对齐资料标题（root.content = 资料标题；缺失时用 material id）
  const rootTitle = new Map(roots.map(r => [String(r.sourceMaterialId || ''), r.content || '学习资料']));
  const orderedRoots = [...roots].sort((a, b) => {
    // 尽量按传入 materialsTitles 的顺序排（找不到的排后面）
    const ai = materialsTitles.findIndex(m => m.id === a.sourceMaterialId);
    const bi = materialsTitles.findIndex(m => m.id === b.sourceMaterialId);
    return (ai === -1 ? 9999 : ai) - (bi === -1 ? 9999 : bi);
  });
  const branchList = orderedRoots.map(r =>
    kept.filter(n => n.type === 'branch' && n.parentId === r.id).map(n => n.content || ''),
  );
  const plans = await mapChapters(
    orderedRoots.map((r, i) => ({ title: r.content || rootTitle.get(String(r.sourceMaterialId || '')) || '学习资料', branches: branchList[i] || [] })),
    { totalMaterials: orderedRoots.length },
  );
  if (!plans || plans.length === 0) return { nodes: kept, chapters: 0, mapOk: false, uncovered: 0 };

  const wrapped = attachChapterMap(kept, orderedRoots, plans);
  const uncovered = countUncoveredRoots(wrapped.nodes);
  return { nodes: wrapped.nodes, chapters: wrapped.chapters, mapOk: true, uncovered };
}

/**
 * 总图覆盖检测（2026-12-31）：数一下「有总图但没挂到任何 chapter 上的资料 root」数量。
 * 正常应为 0（mapChapters 已兜底把没归章的收进「综合」）；>0 说明需要 rebuildChapterMap。
 */
export function countUncoveredRoots(nodes: Array<{ type?: string; parentId?: string }>): number {
  const chapters = new Set(nodes.filter(n => String(n.type) === 'chapter').map(n => String((n as { id?: string }).id || '')));
  if (chapters.size === 0) return 0;
  return nodes.filter(n => String(n.type) === 'root' && !(n.parentId && chapters.has(String(n.parentId)))).length;
}

/**
 * 摘掉旧总图节点（map / chapter）——增量喂资料（/persona/:id/learn）后重建章之前用。
 *
 * 为什么必须摘：旧章节点会残留指向「已替换/已删资料」的 parentId 关系，
 * 不摘掉重建时会把旧章与新章混在一起（出现重复章、孤儿章）。
 * 仅摘掉总图节点，**不动** 各资料的 root/branch/leaf（它们的 parentId 指向旧 chapter
 * 会在 rebuildChapterMap 里被重置）。
 *
 * 纯函数（不改入参）——方便单测。
 */
export function dropChapterMapNodes<T extends { type?: string }>(nodes: T[]): T[] {
  return nodes.filter(n => {
    const t = String(n.type || '');
    return t !== 'map' && t !== 'chapter';
  });
}


/* ==================== 对话时的树形检索 ==================== */

/**
 * 按用户问题在知识树里检索相关节点（返回用于注入 prompt 的文本）。
 *
 * 树形检索（思维导图式）：
 *   1) 先看 branch（主题）命中哪些 → 命中的主题整支展开（branch + 它的叶子）
 *   2) 再按词面相似度在叶子里找命中（点+evidence+父 branch 名一起打分）
 *   3) 都没命中时：给 root 主题列表（让模型知道有哪些分支可问），而不是硬塞前 6 个
 *
 * 与旧版 buildPersonaContext（取前 6 个节点）的区别：按问题选，不按序号选。
 */
export function retrievePersonaContext(
  nodes: Array<{
    id: string;
    type?: string;
    content?: string;
    parentId?: string;
    evidence?: string;
    when?: string;
    weight?: number;
  }>,
  query: string,
  opts?: { maxLeaves?: number; maxBranches?: number },
): string {
  const all = nodes.filter(n => (n.content || '').trim());
  if (all.length === 0) return '';
  const maxLeaves = opts?.maxLeaves ?? 8;
  const maxBranches = opts?.maxBranches ?? 4;

  /**
   * ★总图（2026-12-31）：识别 map / chapter 节点。
   * 类型用字符串判断（不进 KnowledgeNode.type 联合），老数据没有这两个类型也能走下面的旧路径。
   */
  const isMap = (n: { type?: string }) => String(n.type) === 'map';
  const isChapter = (n: { type?: string }) => String(n.type) === 'chapter';
  const chapterNodes = all.filter(isChapter);
  const hasMap = all.some(isMap);

  // 节点 type 访问：把 unknown 类型收敛到字符串
  const typeOf = (n: { type?: string }) => String(n.type || '');
  const roots = all.filter(n => typeOf(n) === 'root');
  const branches = all.filter(n => typeOf(n) === 'branch');
  const leaves = all.filter(n => {
    const t = typeOf(n);
    return t !== 'root' && t !== 'branch' && t !== 'map' && t !== 'chapter';
  });
  const byId = new Map(all.map(n => [n.id, n]));

  // ── 查询词：只取「有意义」的项，避免虚词把一切刷命中 ──
  // 中文 bigram 先过虚词/疑问词表（我该/怎么/什么/如何/是否...），否则短问句会把整棵树都拉进来
  const STOP = new Set([
    '怎么', '什么', '如何', '是否', '可以', '应该', '我的', '这个', '那个', '一下', '我想', '请问',
    '为什么', '到底', '怎么办', '就是说', '然后', '但是', '所以', '如果', '的话', '一个', '我们',
    '你们', '他们', '自己', '现在', '已经', '还是', '就是', '不是', '有没有', '能不能',
  ]);
  const q = (query || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const terms = new Set<string>();
  for (const m of q.match(/[a-z0-9_]{2,}/g) ?? []) terms.add(m);
  for (const run of q.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) continue; // 单字太泛，弃用
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2);
      if (!STOP.has(bg)) terms.add(bg);
    }
  }
  const termsArr = [...terms];
  if (termsArr.length === 0) {
    // 没有任何有效词 → 退化为「目录」（有总图给章目录，否则给主题目录；不给具体叶子，避免污染）
    if (hasMap && chapterNodes.length > 0) {
      return '■ 可用章节\n' + chapterNodes.slice(0, 12).map(c => `  - ${c.content}`).join('\n');
    }
    return branches.length > 0
      ? '■ 可用主题\n' + branches.slice(0, 12).map(b => `  - ${b.content}`).join('\n')
      : '';
  }

  const scoreOf = (text: string): number => {
    const t = text.toLowerCase();
    let sc = 0;
    for (const term of termsArr) if (t.includes(term)) sc += term.length;
    return sc;
  };

  /** 一条命中：必须至少命中一个「非通用」词（bigram 命中的才算） */
  const hit = (text: string): boolean => scoreOf(text) > 0;

  // ── 1) 叶子命中（主路径）：content + evidence + 父 branch 名（+ 若挂了总图，再加章名） ──
  /** 叶子所属 chapter 名：leaf → branch → root → chapter（有总图时） */
  const chapterOfLeaf = (l: any): string => {
    if (!hasMap) return '';
    let cur = l;
    for (let depth = 0; depth < 6 && cur?.parentId; depth++) {
      cur = byId.get(cur.parentId);
      if (!cur) break;
      if (isChapter(cur)) return cur.content || '';
    }
    return '';
  };
  const leafScored = leaves
    .map(l => {
      const parent = l.parentId ? byId.get(l.parentId) : undefined;
      const chapterName = chapterOfLeaf(l);
      const text = `${l.content || ''} ${l.when || ''} ${l.evidence || ''} ${parent?.content || ''} ${chapterName}`;
      return { l, score: scoreOf(text), direct: hit(l.content || '') };
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score || (a.direct === b.direct ? 0 : a.direct ? -1 : 1));

  const picked = new Map<string, { id: string; content?: string; type?: string; parentId?: string; evidence?: string; when?: string }>();
  const addLeaf = (l: any) => {
    if (picked.size >= maxLeaves) return;
    picked.set(l.id, l);
  };

  for (const { l } of leafScored) addLeaf(l);

  // ── 1.5) 总图章命中：问题里出现章名（或章的 desc 词）→ 优先取该章下的叶子 ──
  if (hasMap && picked.size < maxLeaves) {
    const chapterHits = chapterNodes
      .map(c => ({ c, score: scoreOf(c.content || '') }))
      .filter(x => x.score > 0)
      .sort((x, y) => y.score - x.score)
      .slice(0, maxBranches);
    for (const { c } of chapterHits) {
      if (picked.size >= maxLeaves) break;
      // 章下的叶子：chapter → root(资料) → branch → leaf（深度不限，按 parentId 递归收）
      const childrenOf = new Map<string, any[]>();
      for (const n of all) {
        if (!n.parentId) continue;
        const list = childrenOf.get(n.parentId) ?? [];
        list.push(n);
        childrenOf.set(n.parentId, list);
      }
      const under: any[] = [];
      const walk = (id: string, depth: number) => {
        if (depth > 6) return;
        for (const ch of childrenOf.get(id) ?? []) {
          const t = typeOf(ch);
          if (t === 'concept' || t === 'strategy' || t === 'example' || t === 'rule') under.push(ch);
          else walk(ch.id, depth + 1);
        }
      };
      walk(c.id, 0);
      const ranked = under
        .map(l => ({ l, score: scoreOf(`${l.content || ''} ${l.when || ''} ${l.evidence || ''}`) }))
        .sort((x, y) => y.score - x.score);
      for (const { l } of ranked) {
        if (picked.size >= maxLeaves) break;
        picked.set(l.id, l);
      }
    }
  }

  // ── 2) 分支命中：只展开「该分支下最相关的叶子」，不整支全展开（避免 maxLeaves 失效） ──
  if (picked.size < maxLeaves) {
    const branchScored = branches
      .map(b => ({ b, score: scoreOf(b.content || '') }))
      .filter(x => x.score > 0)
      .sort((x, y) => y.score - x.score)
      .slice(0, maxBranches);
    for (const { b } of branchScored) {
      if (picked.size >= maxLeaves) break;
      // 该分支下的叶子，按对该 query 的相关度排序，补位到上限
      const under = leaves
        .filter(l => l.parentId === b.id)
        .map(l => ({ l, score: scoreOf(`${l.content || ''} ${l.when || ''} ${l.evidence || ''}`) }))
        .sort((x, y) => y.score - x.score);
      for (const { l } of under) {
        if (picked.size >= maxLeaves) break;
        picked.set(l.id, l);
      }
    }
  }

  // ── 3) 输出（层级缩进：■ 主题 → - 观点）；有总图时在主题前加「章」行 ──
  const chosen = [...picked.values()];
  const chosenLeaves = chosen.filter(n => !['root', 'branch', 'map', 'chapter'].includes(String(n.type || '')));
  const byBranch = new Map<string, typeof chosenLeaves>();
  for (const l of chosenLeaves) {
    const key = l.parentId || '__orphan__';
    const list = byBranch.get(key) ?? [];
    list.push(l);
    byBranch.set(key, list);
  }

  const lines: string[] = [];
  /** evidence 超过这个长度就截断（默认 160；让原话在对话时能完整用上，不再 80 字砍半） */
  const evidenceLimit = 160;
  const emittedChapters = new Set<string>();
  for (const b of branches) {
    const ls = byBranch.get(b.id);
    if (!ls || ls.length === 0) continue;
    if (hasMap) {
      const chapterName = (() => {
        // branch → root → chapter
        let cur: any = b;
        for (let depth = 0; depth < 5 && cur?.parentId; depth++) {
          cur = byId.get(cur.parentId);
          if (!cur) break;
          if (isChapter(cur)) return cur.content || '';
        }
        return '';
      })();
      if (chapterName && !emittedChapters.has(chapterName)) {
        emittedChapters.add(chapterName);
        lines.push(`【${chapterName}】`);
      }
    }
    lines.push(`■ ${b.content}`);
    for (const l of ls) {
      // 情境优先（2026-12-31）：先「什么局面下」再观点，再原文依据
      const whenPart = l.when ? `〔情境：${l.when}〕` : '';
      lines.push(`  - ${whenPart}${l.content}${l.evidence ? '（原文：' + l.evidence.slice(0, evidenceLimit) + '）' : ''}`);
    }
  }
  const orphan = byBranch.get('__orphan__');
  if (orphan && orphan.length > 0) {
    lines.push('■ 相关观点');
    for (const l of orphan) lines.push(`  - ${l.content}`);
  }

  // ── 4) 完全没命中 → 只给目录（有总图给「章」目录；否则给主题目录） ──
  if (lines.length === 0) {
    if (hasMap && chapterNodes.length > 0) {
      lines.push('■ 可用章节（未命中具体问题，可参考以下章节）');
      for (const c of chapterNodes.slice(0, 12)) lines.push(`  - ${c.content}`);
    } else if (branches.length > 0) {
      lines.push('■ 可用主题（未命中具体问题，可参考以下主题）');
      for (const b of branches.slice(0, 12)) lines.push(`  - ${b.content}`);
    } else if (roots.length > 0) {
      lines.push('■ 资料');
      for (const r of roots.slice(0, 6)) lines.push(`  - ${r.content}`);
    }
  }

  return lines.join('\n');
}
