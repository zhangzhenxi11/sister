/**
 * P3-6 资料冲突检测
 *
 * 多份学习资料可能对同一问题给出相反建议（如「应该主动」vs「应该冷冻」）。
 * 创建人格前先检测，让用户决定是否以某份为准；避免把矛盾观点一起喂给人格。
 *
 * 方案：
 * 1. 先做低成本召回：按关键词重叠挑出「可能相关」的资料对（数量少时直接全对）；
 * 2. 调 LLM 判断每对资料是否存在「直接矛盾 / 相反建议」，输出可读的冲突说明。
 * LLM 失败时降级为空（不阻断创建人格）。
 */
import { chatJSON } from './analysis/llm.js';
import { pickArray, pickString } from './json.js';
import { lexicalSearch } from './vectorSearch.js';

export interface Conflict {
  /** 涉及的两份资料 */
  materialA: { id: string; title: string };
  materialB: { id: string; title: string };
  /** 冲突主题（一句话） */
  topic: string;
  /** A 的观点 */
  viewA: string;
  /** B 的观点 */
  viewB: string;
  /** 建议（取哪份 / 保留哪份） */
  recommendation: string;
  /** 置信度 0~1 */
  confidence: number;
}

export interface ConflictResult {
  conflicts: Conflict[];
  mock: boolean;
}

interface MaterialLike {
  id: string;
  title: string;
  summary?: string;
  content?: string;
}

/** 选出最可能冲突的候选资料对（关键词重叠高的优先） */
export function pickCandidatePairs(materials: MaterialLike[], maxPairs = 8): Array<[MaterialLike, MaterialLike]> {
  const pairs: Array<[MaterialLike, MaterialLike]> = [];
  if (materials.length <= 1) return pairs;

  const docs = materials.map(m => ({ id: m.id, content: `${m.title}\n${m.summary || ''}\n${(m.content || '').slice(0, 800)}` }));
  const overlapScore = new Map<string, number>();

  for (const a of materials) {
    const hits = lexicalSearch(docs.filter(d => d.id !== a.id), a.summary || a.title, 3);
    for (const h of hits) {
      if (h.score <= 0) continue;
      const key = [a.id, h.id].sort().join('|');
      overlapScore.set(key, Math.max(overlapScore.get(key) ?? 0, h.score));
      const b = materials.find(m => m.id === h.id);
      if (b) pairs.push([a, b]);
    }
  }

  // 去重 + 按重叠分排序，取 Top N
  const seen = new Set<string>();
  const unique: Array<{ pair: [MaterialLike, MaterialLike]; score: number }> = [];
  for (const [a, b] of pairs) {
    const key = [a.id, b.id].sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ pair: [a, b], score: overlapScore.get(key) ?? 0 });
  }
  unique.sort((x, y) => y.score - x.score);
  return unique.slice(0, maxPairs).map(u => u.pair);
}

/** 检测资料集中是否存在观点冲突 */
export async function detectConflicts(materials: MaterialLike[]): Promise<ConflictResult> {
  const pairs = pickCandidatePairs(materials);
  if (pairs.length === 0) return { conflicts: [], mock: false };

  const pairsText = pairs
    .map(([a, b], i) => `## 资料对 ${i}
A（id=${a.id}）：${a.title}
摘要：${(a.summary || a.content || '').slice(0, 400)}

B（id=${b.id}）：${b.title}
摘要：${(b.summary || b.content || '').slice(0, 400)}`)
    .join('\n\n');

  const { data, mock } = await chatJSON<{
    conflicts: Array<{ pairIndex: number; topic: string; viewA: string; viewB: string; recommendation: string; confidence: number }>;
  }>({
    label: 'learn/conflicts',
    system: '你是一位严谨的资料审校员，只判断「是否存在直接矛盾的建议」，没有矛盾就返回空数组。只输出 JSON。',
    user: `请检查以下资料对中，是否存在对同一问题给出相反/矛盾建议的情况。

${pairsText}

输出 JSON：
{ "conflicts": [ { "pairIndex": 0, "topic": "冲突主题", "viewA": "A的观点", "viewB": "B的观点", "recommendation": "建议保留哪份/如何取舍", "confidence": 0.8 } ] }

要求：
1. 只有「同一问题、相反建议」才算冲突；主题不同不算；
2. 没有冲突时返回 { "conflicts": [] }；
3. pairIndex 对应上面的资料对编号；confidence 取 0~1；
4. 只输出 JSON。`,
    temperature: 0.2,
    maxTokens: 1500,
    mock: { conflicts: [] },
  });

  const conflicts: Conflict[] = [];
  for (const raw of pickArray(data, 'conflicts')) {
    const idx = Number((raw as { pairIndex?: unknown }).pairIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= pairs.length) continue;
    const [a, b] = pairs[idx];
    const topic = pickString(raw, 'topic').trim();
    if (!topic) continue;
    conflicts.push({
      materialA: { id: a.id, title: a.title },
      materialB: { id: b.id, title: b.title },
      topic,
      viewA: pickString(raw, 'viewA'),
      viewB: pickString(raw, 'viewB'),
      recommendation: pickString(raw, 'recommendation'),
      confidence: Math.min(1, Math.max(0, Number((raw as { confidence?: unknown }).confidence) || 0)),
    });
  }

  return { conflicts, mock };
}
