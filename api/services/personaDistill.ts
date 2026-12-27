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
内容哪怕是**故事/案例/对话**，也要从中提炼出它想说明的道理或方法（例：一段搭讪故事 → 「先观察目标状态再接近」）。
每条用一句话说清（<= 60 字）。

只输出 JSON：
{ "points": [ { "point": "一句可复述的观点", "theme": "所属主题（2-8字）", "evidence": "原文佐证片段（<=120字，可空）" } ] }

要求：
1. point 要独立可懂（脱离原文也能理解），不要写\"本文说了\"这类元描述；
2. 优先抽取: 判断标准 / 原则 / 方法步骤 / 常见误区 / 案例启示；
3. **尽量抽满 3 条**（只要内容里有多条信息就都抽出来，不要只给 1 条就交差）；
4. theme 用来归类（比如\"开场\"\"推拉\"\"三阶段理论\"），同一主题尽量用同一词；
5. 只输出 JSON。`;
}

/** 把观点集合拼成层级树：root → branch(主题) → leaf(观点) */
function buildTree(
  materialId: string,
  materialTitle: string,
  points: ExtractedPoint[],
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
  const seen: string[] = [];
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
}, options?: DistillOptions): Promise<{ tree: { nodes: KnowledgeNode[]; branches: number; leaves: number }; stats: DistillResult['stats'] }> {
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

  const tree = buildTree(input.id, input.title, allPoints);

  return {
    tree,
    stats: {
      totalChunks,
      processedChunks: processed,
      failedChunks,
      points: allPoints.length,
      branches: tree.branches,
      leaves: tree.leaves,
      durationMs: Date.now() - start,
      ...(rawSamples.length > 0 ? { rawSamples } : {}),
    },
  };
}

/**
 * 多份资料依次蒸馏并合并成一棵森林（每份资料一个 root，共用同一函数）。
 */
export async function distillPersonaMaterials(
  materials: Array<{ id: string; title?: string; content: string }>,
  options?: DistillOptions & { onMaterial?: (idx: number, total: number) => void },
): Promise<DistillResult> {
  const start = Date.now();
  const nodes: KnowledgeNode[] = [];
  const roots: KnowledgeNode[] = [];
  const totals = { totalChunks: 0, processedChunks: 0, failedChunks: 0, points: 0, branches: 0, leaves: 0 };
  const allRawSamples: string[] = [];

  for (let mi = 0; mi < materials.length; mi++) {
    const m = materials[mi];
    options?.onMaterial?.(mi, materials.length);
    const { tree, stats } = await distillPersonaMaterial(
      { id: m.id, title: m.title || '学习资料', content: m.content },
      options,
    );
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

  return {
    nodes,
    roots,
    stats: {
      ...totals,
      durationMs: Date.now() - start,
      ...(allRawSamples.length > 0 ? { rawSamples: allRawSamples.slice(0, 5) } : {}),
    },
  };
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
    weight?: number;
  }>,
  query: string,
  opts?: { maxLeaves?: number; maxBranches?: number },
): string {
  const all = nodes.filter(n => (n.content || '').trim());
  if (all.length === 0) return '';
  const maxLeaves = opts?.maxLeaves ?? 8;
  const maxBranches = opts?.maxBranches ?? 4;

  const roots = all.filter(n => n.type === 'root');
  const branches = all.filter(n => n.type === 'branch');
  const leaves = all.filter(n => n.type !== 'root' && n.type !== 'branch');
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
    // 没有任何有效词 → 退化为「主题目录」（不给具体叶子，避免污染）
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

  // ── 1) 叶子命中（主路径）：content + evidence + 父 branch 名 ──
  const leafScored = leaves
    .map(l => {
      const parent = l.parentId ? byId.get(l.parentId) : undefined;
      const text = `${l.content || ''} ${l.evidence || ''} ${parent?.content || ''}`;
      return { l, score: scoreOf(text), direct: hit(l.content || '') };
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score || (a.direct === b.direct ? 0 : a.direct ? -1 : 1));

  const picked = new Map<string, { id: string; content?: string; type?: string; parentId?: string; evidence?: string }>();
  const addLeaf = (l: any) => {
    if (picked.size >= maxLeaves) return;
    picked.set(l.id, l);
  };

  for (const { l } of leafScored) addLeaf(l);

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
        .map(l => ({ l, score: scoreOf(`${l.content || ''} ${l.evidence || ''}` ) }))
        .sort((x, y) => y.score - x.score);
      for (const { l } of under) {
        if (picked.size >= maxLeaves) break;
        picked.set(l.id, l);
      }
    }
  }

  // ── 3) 输出（层级缩进：■ 主题 → - 观点） ──
  const chosen = [...picked.values()];
  const chosenLeaves = chosen.filter(n => n.type !== 'root' && n.type !== 'branch');
  const byBranch = new Map<string, typeof chosenLeaves>();
  for (const l of chosenLeaves) {
    const key = l.parentId || '__orphan__';
    const list = byBranch.get(key) ?? [];
    list.push(l);
    byBranch.set(key, list);
  }

  const lines: string[] = [];
  for (const b of branches) {
    const ls = byBranch.get(b.id);
    if (!ls || ls.length === 0) continue;
    lines.push(`■ ${b.content}`);
    for (const l of ls) lines.push(`  - ${l.content}${l.evidence ? '（原文：' + l.evidence.slice(0, 80) + '）' : ''}`);
  }
  const orphan = byBranch.get('__orphan__');
  if (orphan && orphan.length > 0) {
    lines.push('■ 相关观点');
    for (const l of orphan) lines.push(`  - ${l.content}`);
  }

  // ── 4) 完全没命中 → 只给主题目录（让模型知道树里有什么，不硬塞具体观点） ──
  if (lines.length === 0) {
    if (branches.length > 0) {
      lines.push('■ 可用主题（未命中具体问题，可参考以下主题）');
      for (const b of branches.slice(0, 12)) lines.push(`  - ${b.content}`);
    } else if (roots.length > 0) {
      lines.push('■ 资料');
      for (const r of roots.slice(0, 6)) lines.push(`  - ${r.content}`);
    }
  }

  return lines.join('\n');
}
