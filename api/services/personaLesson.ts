/**
 * 复盘教训沉淀（2027-01-02 P2）——反馈回路第二段。
 *
 * 复盘产出 problemPoints = 「这次聊天哪里做错了 / 依据 / 该怎么回」。
 * 把它沉淀为人格的 lessons[]（教训），下次聊天时按场景命中注入
 * → 形成「复盘 → 教训 → 下次不再犯」的闭环。
 *
 * 关键：教训来自**真实复盘**（有原话证据），不是凭空写的原则。
 * 纯函数（不碰盘），便于单测；落盘/去重在路由层。
 */
import type { PersonaLesson } from '../data/store.js';

export interface ProblemPoint {
  point: string;
  basis?: string;
  fix?: string;
}

/** 归一化文本（去空白/标点，用于去重比较） */
function normText(s: string): string {
  return (s || '').replace(/[\s，,。.；;：:、"'“”‘’（）()【】\[\]]/g, '').toLowerCase();
}

/**
 * 从复盘的 problemPoints 提炼 lesson 列表。
 *
 * - point 必填（空跳过）；basis/fix 可选
 * - 去重：同一条 point（归一化后相同或互相包含）视为同一条
 * - scene：从 point/fix 里提取「对方/她/他」等场景词（无则「通用」）
 * - hitCount：初次 1；已存在的教训再命中则 +1（由路由层合并时处理，这里只产出新 lesson）
 */
export function extractLessonsFromProblems(
  points: Array<ProblemPoint> | undefined,
  opts?: { from?: string; now?: string },
): PersonaLesson[] {
  if (!Array.isArray(points) || points.length === 0) return [];
  const now = opts?.now || new Date().toISOString();
  const out: PersonaLesson[] = [];
  const seen: string[] = [];
  for (const p of points) {
    const point = (p?.point || '').trim();
    if (!point) continue;
    const key = normText(point);
    if (!key) continue;
    // 同一条（完全相同 或 互相包含 ≥ 8 字）→ 去重
    const dup = seen.some(k => k === key || (k.length >= 8 && key.length >= 8 && (k.includes(key) || key.includes(k))));
    if (dup) continue;
    seen.push(key);

    const fix = (p?.fix || '').trim();
    const basis = (p?.basis || '').trim();
    const scene = guessScene(point + ' ' + fix);

    out.push({
      point,
      ...(basis ? { basis } : {}),
      ...(fix ? { fix } : {}),
      ...(scene ? { scene } : {}),
      ...(opts?.from ? { from: opts.from } : {}),
      hitCount: 1,
      at: now,
      weight: 1,
    });
  }
  return out;
}

/** 从文本里猜场景标签（用于检索命中） */
function guessScene(text: string): string | undefined {
  const t = (text || '').trim();
  if (!t) return undefined;
  const rules: Array<[RegExp, string]> = [
    [/冷淡|不回|已读|没回|冷回/, '冷回消息'],
    [/邀约|约|见面|出来/, '邀约'],
    [/表白|喜欢|在一起|关系/, '关系定位'],
    [/吵架|生气|情绪/, '情绪安抚'],
    [/开销|花钱|礼物|红包/, '投入'],
    [/敷衍|嗯|哦|随便/, '敷衍回应'],
  ];
  for (const [re, label] of rules) if (re.test(t)) return label;
  return undefined;
}

/**
 * 合并教训：新 lessons 并入已有（同 point 归一化重复 → hitCount+1 / 更新 fix）
 * 返回新数组（不改入参）。最多保留 maxLessons 条（按 hitCount+weight 排序截断）。
 */
export function mergeLessons(existing: PersonaLesson[] | undefined, incoming: PersonaLesson[], maxLessons = 60): PersonaLesson[] {
  const base = Array.isArray(existing) ? existing.map(l => ({ ...l })) : [];
  const keyOf = (s: string) => normText(s);
  for (const inc of incoming) {
    const k = keyOf(inc.point);
    if (!k) continue;
    // 同一问题的判定（2027-01-02 实测：两次复盘 LLM 措辞差异很大，文本/ bigram 重合度 < 0.25）：
    //   ① 归一化后相同 / 互相包含；② 中文关键词交集 ≥ 3（如「周末/安排/提前说/想约」）
    const idx = base.findIndex(l => {
      const lk = keyOf(l.point);
      if (lk === k) return true;
      if (lk.length >= 8 && k.length >= 8 && (lk.includes(k) || k.includes(lk))) return true;
      const inter = keywordOverlap(l.point, inc.point);
      return inter >= 3;
    });
    if (idx >= 0) {
      const cur = base[idx];
      const hit = (cur.hitCount || 0) + 1;
      base[idx] = {
        ...cur,
        hitCount: hit,
        weight: Math.min(5, (cur.weight || 1) * 1.2),
        fix: inc.fix || cur.fix,
        basis: inc.basis || cur.basis,
        at: inc.at || cur.at,
      };
    } else {
      base.push({ ...inc });
    }
  }
  if (base.length > maxLessons) {
    base.sort((a, b) => (b.hitCount || 1) * (b.weight || 1) - (a.hitCount || 1) * (a.weight || 1));
    return base.slice(0, maxLessons);
  }
  return base;
}

/** 停用词（判断同一问题时排除泛词） */
const LESSON_STOP = new Set(['对方', '自己', '没有', '不是', '这个', '那个', '什么', '怎么', '时候', '一条', '建议', '问题', '一个']);

/** 抽中文 2~3 字关键词（过滤停用词） */
function keywords(s: string): Set<string> {
  const out = new Set<string>();
  for (const run of s.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let i = 0; i < run.length; i++) {
      for (const L of [2, 3]) {
        if (i + L > run.length) continue;
        const w = run.slice(i, i + L);
        if (LESSON_STOP.has(w)) continue;
        out.add(w);
      }
    }
  }
  return out;
}

function keywordOverlap(a: string, b: string): number {
  const A = keywords(a);
  const B = keywords(b);
  let n = 0;
  for (const x of A) if (B.has(x)) n++;
  return n;
}
