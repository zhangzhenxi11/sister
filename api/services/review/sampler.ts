/**
 * 智能采样：长聊天记录不可能全量喂 LLM（贵且慢），
 * 取「开头 + 结尾 + 高信号关键词窗口」，控制总条数。
 */
import type { ReviewTurn } from './types.js';

/** 高信号关键词（情感浓度/关系转折点附近的窗口最有复盘价值） */
const SIGNAL_WORDS = [
  '喜欢', '爱', '想你', '晚安', '早安', '宝贝', '亲爱的',
  '见面', '约会', '出来', '吃饭', '电影',
  '生气', '分手', '对不起', '道歉', '哭', '难过', '开心', '哈哈',
  '忙', '累', '烦', '算了', '随便',
  '在一起', '表白', '复合', '拉黑',
];

export interface SampleOptions {
  head?: number;
  tail?: number;
  keywordBudget?: number;
  /** 关键词窗口半径（前后各取几条） */
  windowRadius?: number;
}

/**
 * 采样：头部 head 条 + 尾部 tail 条 + 关键词窗口（去重，不超过 keywordBudget 条）。
 * 返回按原始顺序排列的子集。
 */
export function sampleTurns(turns: ReviewTurn[], opts: SampleOptions = {}): ReviewTurn[] {
  const { head = 50, tail = 80, keywordBudget = 80, windowRadius = 2 } = opts;
  const n = turns.length;
  if (n <= head + tail + keywordBudget) return turns;

  const picked = new Set<number>();
  for (let i = 0; i < Math.min(head, n); i++) picked.add(i);
  for (let i = Math.max(0, n - tail); i < n; i++) picked.add(i);

  // 关键词命中 → 窗口扩张
  const hits: number[] = [];
  for (let i = head; i < n - tail; i++) {
    if (SIGNAL_WORDS.some(w => turns[i].text.includes(w))) {
      hits.push(i);
    }
  }
  // 均匀抽取命中，避免全部集中在某一段
  const step = Math.max(1, Math.ceil(hits.length / Math.max(1, keywordBudget / (windowRadius * 2 + 1))));
  let budget = keywordBudget;
  for (let h = 0; h < hits.length && budget > 0; h += step) {
    const center = hits[h];
    for (let i = Math.max(head, center - windowRadius); i <= Math.min(n - tail - 1, center + windowRadius); i++) {
      if (!picked.has(i) && budget > 0) {
        picked.add(i);
        budget--;
      }
    }
  }

  return Array.from(picked)
    .sort((a, b) => a - b)
    .map(i => turns[i]);
}

/** 采样结果 → LLM 输入文本（标注省略位置） */
export function sampleToText(full: ReviewTurn[], sampled: ReviewTurn[]): string {
  const indexOf = new Map<ReviewTurn, number>();
  full.forEach((t, i) => indexOf.set(t, i));
  const lines: string[] = [];
  let prevIdx = -1;
  for (const t of sampled) {
    const idx = indexOf.get(t)!;
    if (prevIdx !== -1 && idx - prevIdx > 1) {
      lines.push(`……（此处省略 ${idx - prevIdx - 1} 条）……`);
    }
    const time = t.time ? `[${t.time}] ` : '';
    lines.push(`${time}${t.speaker}: ${t.text}`);
    prevIdx = idx;
  }
  return lines.join('\n');
}
