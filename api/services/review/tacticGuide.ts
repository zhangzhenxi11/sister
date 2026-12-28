/**
 * 九术层级指引：把「复盘决策（该不该推进）」翻译成「按九术走到了哪一步、下一步或回退到哪一步」。
 *
 * 为什么单独一个模块：
 *   - 策略（advance/hold/retreat_*）是「横向」判断：进攻/观察/撤退
 *   - 九术（第一术…第九术）是「纵向」进度：从解码 → 吸引 → 诱饵 → 驯服 → 门槛 → 引诱 → 颠覆 → 协议 → 融合
 *   用户要的回答是后者：复盘完之后「现在我这一步该走哪一步了 / 该退回哪一步」。
 *
 * 依据：
 *   - 当前层级 = 规则命中的 tactics（操作词）→ tactic_alias 归属映射 → 真九术（与第 6 步检索链同源）
 *   - 下一步   = 按策略给：advance → 往下走一层；hold → 留在当前层蓄能；retreat_* → 退回上一层/更前
 *   - 所有映射走「现有知识库」，不在此处硬编码知识（数据库只存数据，不存逻辑）
 */
import { resolveAlias } from '../knowledge/db.js';
import type { ReviewTacticGuide } from './types.js';

/** 九术层级序（与 docs/L4/九术操作版.xmind 一级分支一致；仅作顺序参照，不含知识内容） */
const JIUSHU_ORDER = [
  '第一术 女性解码',
  '第二术 吸引破译',
  '第三术 诱饵呈现',
  '第四术 初始驯服',
  '第五术 门槛设定',
  '第六术 极限引诱',
  '第七术 人格颠覆',
  '第八术 灵魂协议',
  '第九术 心性融合',
] as const;

/** 层级 key（jiu-1…jiu-9）→ 名称/序号 */
function levelOfKey(key: string): { seq: number; name: string } | null {
  const m = /^jiu-(\d+)$/.exec(key);
  if (!m) return null;
  const seq = Number(m[1]);
  if (seq < 1 || seq > JIUSHU_ORDER.length) return null;
  return { seq, name: JIUSHU_ORDER[seq - 1] };
}

/** 操作词 → 九术层级（走 tactic_alias；查不到时返回 null，绝不猜） */
function levelOfTactic(tactic: string): { seq: number; name: string } | null {
  try {
    const alias = resolveAlias(tactic);
    if (alias?.parentTactic) return levelOfKey(alias.parentTactic);
  } catch {
    /* 知识库缺失时降级：不阻断复盘 */
  }
  return null;
}

/** 取一组 tactics 里「最靠后」的层级（推进的落点）；都查不到时用 fallback 的层级 */
function deepestLevel(tactics: string[]): { seq: number; name: string } | null {
  const found = tactics
    .map(levelOfTactic)
    .filter((x): x is { seq: number; name: string } => x !== null);
  if (found.length === 0) return null;
  return found.reduce((a, b) => (b.seq > a.seq ? b : a));
}

export interface TacticGuideInput {
  /** 决策策略：advance | hold | retreat_unload | retreat_freeze */
  strategy: string;
  /** 规则命中的操作词（tactics） */
  tactics: string[];
  /** 对方当前的信号/阶段（用于生成 headline 里的状态） */
  stage: string;
}

/**
 * 生成九术层级指引。
 * @returns 指引；没有任何可映射信息时返回 null（不编造）
 */
export function buildTacticGuide(input: TacticGuideInput): ReviewTacticGuide | null {
  const { strategy, tactics, stage } = input;
  const current = deepestLevel(tactics);
  if (!current) return null;

  const name = current.name;
  const seq = current.seq;
  const prevName = seq > 1 ? JIUSHU_ORDER[seq - 2] : null;
  const nextName = seq < JIUSHU_ORDER.length ? JIUSHU_ORDER[seq] : null;

  if (strategy === 'retreat_freeze') {
    const retreatTo = prevName ?? name;
    return {
      source: 'jiushu',
      sourceName: '默认 · 九术流水线',
      currentLevel: name,
      nextStep: `先停：冷冻期（48-72h）不主动；回退到「${retreatTo}」重新建立吸引`,
      retreatTo,
      retreatHint: `对方连续冷淡，硬推会掉档。退到「${retreatTo}」——把注意力收回自己，等对方回流再谈下一步。`,
      tactics,
      headline: `当前在「${name}」· 建议回退到「${retreatTo}」（冷冻蓄能）`,
    };
  }

  if (strategy === 'retreat_unload') {
    const retreatTo = prevName ?? name;
    return {
      source: 'jiushu',
      sourceName: '默认 · 九术流水线',
      currentLevel: name,
      nextStep: `回退到「${retreatTo}」，卸掉压力后再看能否回来`,
      retreatTo,
      retreatHint: `净评分为负，说明当前这一层没稳住。退回「${retreatTo}」降低推进力度，别升级也别解释。`,
      tactics,
      headline: `当前在「${name}」· 建议回退到「${retreatTo}」（卸防）`,
    };
  }

  if (strategy === 'hold') {
    return {
      source: 'jiushu',
      sourceName: '默认 · 九术流水线',
      currentLevel: name,
      nextStep: nextName
        ? `停在「${name}」蓄能，等对方给到更多信号再进「${nextName}」`
        : `停在「${name}」继续加深`,
      tactics,
      headline: `当前在「${name}」· 先稳住，别急着进下一层`,
    };
  }

  // advance：往下走一层（已是最后一层则加深当前层）
  const step = nextName
    ? `推进到「${nextName}」`
    : `在「${name}」继续加深`;
  return {
    source: 'jiushu',
    sourceName: '默认 · 九术流水线',
    currentLevel: name,
    nextStep: step,
    tactics,
    headline: `当前在「${name}」· 下一步：${step}`,
  };
}

/** 供前端展示的单位：当前层级 / 下一层（不依赖知识库也能显示顺序） */
export function listJiuShuOrder(): string[] {
  return [...JIUSHU_ORDER];
}

/** 仅复用于测试：策略 → 语义标签 */
export const STRATEGY_CN: Record<string, string> = {
  advance: '推进',
  hold: '观察蓄能',
  retreat_unload: '回退卸防',
  retreat_freeze: '回退冷冻',
};

/* ------------------------------------------------------------------ */
/* 按「人行人格」的思路定位问题点（2026-12-28 用户补充口径）                  */
/* ------------------------------------------------------------------ */

/**
 * 用户原话：「按选择的思路中人格来给提示，包括复盘也可根据人格思路定位问题点。当前默认九术」
 *
 * 含义：
 *   - 聊天输入框的联动提示，不是固定的九术，而是**用户当前选的人格**（默认=九术）
 *   - 复盘的「问题点定位」也要按这套思路来（选了人格，就用那个人格的观点树）；
 *     没选人格时 = 默认九术流水线（策略规则 + 九术层级）。
 *
 * 实现：把人格的「观点（knowledgeGraph 叶子）+ 规则（rules）」作为 system 约束，
 * 让 LLM 按这个人的视角来找问题点——**不重新造一套知识**，只引用人格树里的节点。
 */
export interface PersonaLike {
  name?: string;
  description?: string;
  systemPrompt?: string;
  rules?: Array<{ name?: string; action?: string; description?: string }>;
  knowledgeGraph?: Array<{ id: string; type?: string; content?: string; parentId?: string; evidence?: string }>;
}

/** 把人格的规则与观点（截断）转成给 LLM 看的「思路上下文」 */
export function personaThoughtBlock(persona: PersonaLike): string {
  const parts: string[] = [`人格名称：${persona.name || '未命名人格'}`];
  if (persona.description) parts.push(`人格描述：${persona.description}`);
  const rules = (persona.rules || [])
    .map(r => [r.name, r.action || r.description].filter(Boolean).join('：'))
    .filter(Boolean);
  if (rules.length > 0) parts.push(`核心规则：${rules.join('；')}`);

  // 观点树：优先取叶子（具体观点），最多 30 条，避免 prompt 过长
  const nodes = persona.knowledgeGraph || [];
  const branches = nodes.filter(n => n.type === 'branch');
  const leaves = nodes.filter(n => n.type !== 'root' && n.type !== 'branch');
  const branchName = (parentId?: string) => branches.find(b => b.id === parentId)?.content || '';
  const leafLines = leaves
    .slice(0, 30)
    .map(l => {
      const b = branchName(l.parentId);
      return `- ${b ? `【${b}】` : ''}${l.content || ''}${l.evidence ? `（原文：${String(l.evidence).slice(0, 60)}）` : ''}`;
    });
  if (leafLines.length > 0) parts.push(`人格观点（用于对照找问题）：\n${leafLines.join('\n')}`);
  return parts.join('\n');
}

/**
 * 复盘时按「所选人格思路」定位问题点。
 *
 * @param persona 人格（用户的思路来源）；为空/无观点时返回 []
 * @param sampledText 复盘采样出来的聊天片段文本
 * @param stats 全量统计（可选，给 LLM 参考）
 * @returns 问题点列表（每条带思路依据与改法）；LLM 不可用/无结果时返回 []
 */
export async function locateProblemsByPersona(
  persona: PersonaLike,
  sampledText: string,
  statsText: string,
): Promise<Array<{ point: string; basis: string; fix: string }>> {
  if (!persona || !sampledText) return [];
  const thought = personaThoughtBlock(persona);
  // 没有人格观点/规则时，退化为空（交给默认九术路径，不硬凑）
  if (!thought.includes('人格观点') && !thought.includes('核心规则')) return [];

  const system = `你是一位严格按「指定思路」做复盘的问题诊断顾问。
下面会给你一套思路（人格：规则 + 观点树）和一段聊天记录采样。请**只用这套思路的视角**，
找出这段聊天中最关键的 1-3 个问题点，并引用这套思路里的具体观点/规则作为依据。

要求：
1. 只输出 JSON；
2. 每条必须带 basis（引用上面思路里的哪条观点或规则，原文可截断）；
3. 只描述"问题出在哪 + 怎么改"，不要道德说教；
4. 找不出有依据的问题时返回空数组。

输出 JSON 结构：
{ "problems": [ { "point": "问题点（一句话）", "basis": "思路依据", "fix": "怎么改（一句话）" } ] }`;

  const user = `【思路来源】\n${thought}\n\n【全量统计】\n${statsText}\n\n【聊天记录采样】\n${sampledText}`;
  try {
    const { chatJSON } = await import('../analysis/llm.js');
    const res = await chatJSON<{ problems: Array<{ point: string; basis: string; fix: string }> }>({
      label: 'review-persona-problems',
      system,
      user,
      temperature: 0.3,
      maxTokens: 1200,
      mock: { problems: [] },
    });
    return (res.data.problems || [])
      .filter(p => p && p.point)
      .slice(0, 3)
      .map(p => ({
        point: String(p.point).trim(),
        basis: String(p.basis || '').trim(),
        fix: String(p.fix || '').trim(),
      }));
  } catch (e) {
    console.warn('[tacticGuide] 按人格定位问题点失败（不影响复盘）:', e);
    return [];
  }
}

/**
 * 按「所选人格」生成复盘用的思路指引（不使用九术层级）。
 * 用于：复盘选择了人格时，guidance 的来源从九术切换成该人格。
 */
export function buildPersonaGuide(
  persona: PersonaLike,
  problems: Array<{ point: string; basis: string; fix: string }>,
): ReviewTacticGuide | null {
  if (!persona?.name) return null;
  const first = problems[0];
  return {
    source: 'persona',
    sourceName: persona.name,
    nextStep: first?.fix ? `按「${persona.name}」的思路：${first.fix}` : `按「${persona.name}」的思路继续`,
    tactics: [],
    headline: first?.point
      ? `按「${persona.name}」的思路：主要问题——${first.point}`
      : `按「${persona.name}」的思路：未发现明显问题点`,
    problemPoints: problems.length > 0 ? problems : undefined,
  };
}
