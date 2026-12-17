/**
 * 轻量文本检索：无分词器依赖的中文/英文混合打分。
 *
 * 用于向量检索不可用时的降级路径（替代原先按单字匹配的 simpleSearch）。
 * 打分组成：bigram 命中 + 英文/数字整词命中 + 标题/摘要加权，再按查询长度归一化。
 */

/** 从查询中提取检索词：英文数字整词 + 中文 bigram（另加整体词） */
export function extractTerms(query: string): { terms: string[]; weights: Map<string, number> } {
  const q = query.toLowerCase().replace(/\s+/g, ' ').trim();
  const weights = new Map<string, number>();
  const terms: string[] = [];

  const bump = (term: string, w: number) => {
    if (!term) return;
    if (!weights.has(term)) terms.push(term);
    weights.set(term, (weights.get(term) ?? 0) + w);
  };

  // 英文/数字整词（长度 >= 2）
  for (const m of q.matchAll(/[a-z0-9_]{2,}/g)) bump(m[0], 3);

  // 中文序列：取 bigram，单字查询保留单字
  for (const run of q.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) {
      bump(run, 1);
      continue;
    }
    for (let i = 0; i < run.length - 1; i++) bump(run.slice(i, i + 2), 2);
  }

  // 完整查询本身（如果较短）权重最高
  if (q.length >= 2 && q.length <= 20) bump(q, 4);

  return { terms, weights };
}

export interface SearchDoc {
  id: string;
  content: string;
  score: number;
}

/**
 * 按相关度返回 top-k 文档。
 * @param docs 候选文档（content 为待匹配文本）
 * @param query 查询
 * @param limit 返回条数
 * @param fieldBoost 额外加权字段（如标题、摘要），命中一次加固定分
 */
export function lexicalSearch(
  docs: Array<{ id: string; content: string; boostText?: string; quizBoost?: number }>,
  query: string,
  limit: number,
  fieldBoost = 0.5
): SearchDoc[] {
  const { terms, weights } = extractTerms(query);
  if (terms.length === 0) {
    return docs.slice(0, limit).map(d => ({ id: d.id, content: d.content, score: 0 }));
  }

  let totalWeight = 0;
  for (const t of terms) totalWeight += weights.get(t) ?? 0;

  const scored = docs.map((doc) => {
    const content = (doc.content || '').toLowerCase();
    const boostText = (doc.boostText || '').toLowerCase();
    let raw = 0;
    for (const t of terms) {
      const w = weights.get(t) ?? 0;
      let hit = 0;
      // 统计命中次数，但用 min 防止长文档刷分
      let pos = 0;
      let count = 0;
      while ((pos = content.indexOf(t, pos)) !== -1 && count < 5) {
        count += 1;
        pos += t.length;
      }
      hit += count * w;
      if (boostText && boostText.includes(t)) hit += w * fieldBoost;
      raw += hit;
    }
    // P3-5：学习自检的权重继续叠加 —— 命中的 chunk 若答错过（quizBoost>0）优先命中；已掌握则略降
    if (raw > 0 && typeof doc.quizBoost === 'number') {
      raw += totalWeight > 0 ? doc.quizBoost * totalWeight : 0;
    }
    const score = totalWeight > 0 ? raw / totalWeight : 0;
    return { id: doc.id, content: doc.content, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.filter(s => s.score > 0).slice(0, limit);
}
