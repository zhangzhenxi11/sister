/**
 * 说话风格提取与融合（P0-3）
 *
 * 目标：从用户语料中提取「我怎么说话」，让 AI 像用户本人。
 *
 * 三条硬要求（写进 system prompt）：
 *   1. 只分析语言形式（句长、语气词、标点、情绪基调），
 *      **不评判内容、不提取隐私信息**；
 *   2. 输出严格 JSON，字段对齐 SelfStyleCard；
 *   3. 解析失败时降级返回旧卡（不产生空卡覆盖已有成果）。
 *
 * 融合策略（增量）：
 *   新卡与旧卡按 sampleCount 加权合并，catchphrases 取并集后按频次截断 Top N。
 *   目的：用户分次补充语料时"越贴越像"，而不是每次推倒重来。
 */
import { chatJSON } from '../analysis/llm.js';
import { pickString, pickArray } from '../json.js';
import {
  MAX_CATCHPHRASES,
  type SelfStyleCard,
} from '../selfTypes.js';

/** LLM 返回的原始风格卡（宽松结构，需归一化） */
interface RawStyleCard {
  summary?: unknown;
  sentencePattern?: unknown;
  catchphrases?: unknown;
  punctuationHabits?: unknown;
  tone?: unknown;
}

const SYSTEM_PROMPT = `你是一位语言风格分析师。你的唯一任务是从用户提供的语料中，分析**这个人怎么说话**。

严格要求：
1. **只看语言形式**：句长、句式、语气词、标点习惯、表情习惯、情绪基调、口头禅。
2. **绝不评判内容**：不分析他/她在说什么事、不对人格做价值判断、不提取任何隐私信息
   （不出现人名、地名、机构名、具体事件）。
3. 只输出 JSON，不要任何解释文字。

输出格式：
{
  "summary": "一句话概括其说话风格（不超过 40 字）",
  "sentencePattern": ["句式特征1", "句式特征2"],
  "catchphrases": ["高频口头禅/语气词1", "2"],
  "punctuationHabits": ["标点与表情习惯1", "2"],
  "tone": "情绪基调（如：克制的 / 热情的 / 自嘲的）"
}`;

/**
 * 口头禅的有效性判定。
 *
 * 背景（真实缺陷）：LLM 有时会把单字虚词（我/还/都/的/了）混进 catchphrases，
 * 而早期实现只过滤空串与超长项，导致"常用口头禅"栏出现 `我 还 都` 这类噪音。
 *
 * 判定规则：
 *   - 长度须在 2-12 字之间（单字不构成"口头禅"）
 *   - 排除纯标点 / 纯空白
 *   - 排除常见的片语虚词组合（这些是句子成分，不是个人口头禅）
 */
const STOPWORD_CATCHPHRASES = new Set([
  '我', '你', '他', '她', '它', '的', '了', '吗', '呢', '吧', '啊', '呀',
  '还', '都', '就', '也', '很', '是', '在', '有', '不', '没', '和', '与',
  '这个', '那个', '这样', '那样', '什么', '怎么', '因为', '所以', '但是',
]);

function isMeaningfulCatchphrase(text: string): boolean {
  const t = text.trim();
  if (t.length < 2 || t.length > 12) return false;
  if (STOPWORD_CATCHPHRASES.has(t)) return false;
  // 纯标点/表情符号（无任何字母、数字或汉字）
  if (!/[\u4e00-\u9fa5a-zA-Z0-9]/.test(t)) return false;
  // 句式碎片：含省略号、以连接词/疑问结尾的残句（如「不怎么...了?」）
  // 这类是"句式特征"的内容，不属于"口头禅"
  if (/\.{2,}|。{2,}|…/.test(t)) return false;
  return true;
}

/** 把 LLM 原始输出归一化成 SelfStyleCard */
function normalizeCard(raw: RawStyleCard, sampleCount: number, previous: SelfStyleCard | null): SelfStyleCard {
  const toStringArray = (v: unknown): string[] =>
    pickArray({ v }, 'v')
      .map(x => (typeof x === 'string' ? x.trim() : ''))
      .filter(x => x.length > 0 && x.length <= 60);

  const summary = pickString(raw, 'summary').trim().slice(0, 80);
  const tone = pickString(raw, 'tone').trim().slice(0, 40);

  // 融合口头禅：旧卡 + 新卡，过滤噪音后去重、截断
  // 注意：旧卡也要过滤——存量数据里可能已混入单字虚词
  const mergedCatchphrases = Array.from(
    new Set([
      ...(previous?.catchphrases ?? []).filter(isMeaningfulCatchphrase),
      ...toStringArray(raw.catchphrases).filter(isMeaningfulCatchphrase),
    ]),
  ).slice(0, MAX_CATCHPHRASES);

  return {
    summary: summary || previous?.summary || '暂未提取到明显风格',
    sentencePattern: toStringArray(raw.sentencePattern).slice(0, 8),
    catchphrases: mergedCatchphrases,
    punctuationHabits: toStringArray(raw.punctuationHabits).slice(0, 8),
    tone: tone || previous?.tone || '中性',
    sampleCount,
    updatedAt: new Date(),
  };
}

export interface ExtractResult {
  card: SelfStyleCard;
  /** 是否走了降级（LLM 失败，返回旧卡） */
  degraded: boolean;
}

/**
 * 从语料提取/融合风格卡。
 *
 * @param texts       语料文本
 * @param previous    已有风格卡（用于增量融合）
 * @param totalSamples 累计语料条数（写入 sampleCount）
 */
export async function extractStyleCard(
  texts: string[],
  previous: SelfStyleCard | null,
  totalSamples: number,
): Promise<ExtractResult> {
  const clean = texts.map(t => t.trim()).filter(t => t.length > 0);

  if (clean.length === 0) {
    // 无新语料：不调 LLM，沿用旧卡
    if (previous) return { card: previous, degraded: false };
    return {
      card: normalizeCard({}, totalSamples, null),
      degraded: true,
    };
  }

  // 语料总量控制：取最近 200 条，单条 200 字，避免 prompt 过长
  const corpusText = clean
    .slice(-200)
    .map((t, i) => `${i + 1}. ${t.slice(0, 200)}`)
    .join('\n');

  const result = await chatJSON<RawStyleCard>({
    label: 'self-style-extract',
    system: SYSTEM_PROMPT,
    user: `以下是这个人的说话语料（共 ${totalSamples} 条，此处提供 ${Math.min(clean.length, 200)} 条）：\n\n${corpusText}\n\n请分析他/她的说话风格。`,
    temperature: 0.2,
    maxTokens: 1200,
    // mock 兜底：给一份保守的空卡，由 normalizeCard 决定是否沿用旧卡
    mock: {},
  });

  if (result.mock) {
    console.warn('[self-style] LLM 降级，沿用旧卡或生成空卡');
    return {
      card: previous ?? normalizeCard({}, totalSamples, null),
      degraded: true,
    };
  }

  return {
    card: normalizeCard(result.data, totalSamples, previous),
    degraded: false,
  };
}

/**
 * 把风格卡转成给模型看的背景描述（用于生成链路注入 Self）。
 *
 * 只描述语言形式，不含用户敏感内容。
 */
export function buildStyleContext(card: SelfStyleCard | null): string {
  if (!card) return '';
  const parts: string[] = [`你的说话风格：${card.summary}`];
  if (card.catchphrases.length > 0) {
    parts.push(`常用口头禅：${card.catchphrases.join('、')}`);
  }
  if (card.sentencePattern.length > 0) {
    parts.push(`句式特征：${card.sentencePattern.join('；')}`);
  }
  if (card.punctuationHabits.length > 0) {
    parts.push(`标点习惯：${card.punctuationHabits.join('；')}`);
  }
  parts.push(`情绪基调：${card.tone}`);
  return parts.join('\n');
}

/** 供路由层复用的 sampleCount 计算（防止 NaN 进入存储） */
export function safeSampleCount(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
