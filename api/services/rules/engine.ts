/**
 * 回复思路规则引擎
 *
 * 设计目标：策略决策（进攻/退/观察）必须确定性、可解释、可回归。
 * 规则外置于 api/data/rules.yaml，支持热更新（RULES_HOT_RELOAD=true 时逐请求重读）。
 */
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import type { Strategy } from '../analysis/types.js';

export interface RuleCondition {
  fact: string;
  op: 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq' | 'in';
  value: number | string | Array<number | string>;
}

export interface RuleThen {
  strategy: Strategy;
  tactics: string[];
  action: string;
  requireCitation?: boolean;
}

export interface Rule {
  id: string;
  priority: number;
  description?: string;
  when: { all?: RuleCondition[] };
  then: RuleThen;
}

export interface RuleFacts {
  netScore: number;
  ioiScore: number;
  iodScore: number;
  iodStreak: number;
  stage: string;
  defenseLevel: string;
}

export interface RuleEvaluation {
  matched: boolean;
  ruleId?: string;
  reason?: string[];
  then?: RuleThen;
}

const RULES_FILE = path.join(process.cwd(), 'api', 'data', 'rules.yaml');
const HOT_RELOAD = process.env.RULES_HOT_RELOAD === 'true';

/** 兜底规则：rules.yaml 缺失/解析失败时使用 */
const FALLBACK_RULES: Rule[] = [
  {
    id: 'fallback-hold',
    priority: 0,
    description: '规则文件不可用时兜底',
    when: {},
    then: {
      strategy: 'hold',
      tactics: ['故事植入'],
      action: '延续话题，做价值展示',
    },
  },
];

let cachedRules: Rule[] | null = null;
let cachedMtime = 0;

function loadRules(): Rule[] {
  try {
    if (!HOT_RELOAD && cachedRules) {
      return cachedRules;
    }
    if (!fs.existsSync(RULES_FILE)) {
      console.warn('rules.yaml not found, using fallback rules');
      return FALLBACK_RULES;
    }
    const mtime = fs.statSync(RULES_FILE).mtimeMs;
    if (!HOT_RELOAD && cachedRules && mtime === cachedMtime) {
      return cachedRules;
    }
    const parsed = yaml.load(fs.readFileSync(RULES_FILE, 'utf-8')) as { rules?: Rule[] };
    const rules = (parsed?.rules || []).filter(r => r && r.id && r.then);
    if (rules.length === 0) {
      return FALLBACK_RULES;
    }
    rules.sort((a, b) => (b.priority || 0) - (a.priority || 0));
    cachedRules = rules;
    cachedMtime = mtime;
    console.log(`Loaded ${rules.length} rules from rules.yaml`);
    return rules;
  } catch (error) {
    console.error('Failed to load rules.yaml, using fallback:', error);
    return cachedRules || FALLBACK_RULES;
  }
}

function compare(op: RuleCondition['op'], actual: number | string, expected: RuleCondition['value']): boolean {
  switch (op) {
    case 'gt': return Number(actual) > Number(expected);
    case 'gte': return Number(actual) >= Number(expected);
    case 'lt': return Number(actual) < Number(expected);
    case 'lte': return Number(actual) <= Number(expected);
    case 'eq': return actual === expected;
    case 'neq': return actual !== expected;
    case 'in': return Array.isArray(expected) && expected.includes(actual);
    default: return false;
  }
}

function matchConditions(conditions: RuleCondition[] | undefined, facts: RuleFacts): string[] | null {
  if (!conditions || conditions.length === 0) {
    return [];
  }
  const reasons: string[] = [];
  for (const c of conditions) {
    const actual = (facts as unknown as Record<string, number | string>)[c.fact];
    if (actual === undefined || !compare(c.op, actual, c.value)) {
      return null;
    }
    reasons.push(`${c.fact}(${String(actual)}) ${c.op} ${JSON.stringify(c.value)}`);
  }
  return reasons;
}

/** 单条条件的逐项判定结果（用于规则调试台的可视化） */
export interface ConditionTrace {
  fact: string;
  op: RuleCondition['op'];
  expected: RuleCondition['value'];
  actual: number | string | null;
  passed: boolean;
}

/** 单条规则在某组事实下的评估轨迹 */
export interface RuleTrace {
  id: string;
  priority: number;
  description?: string;
  /** 该规则是否全部条件通过 */
  passed: boolean;
  /** 空 when（默认规则）恒通过 */
  isDefault: boolean;
  conditions: ConditionTrace[];
  /** 首个未通过的条件（passed=false 时有值），用于快速定位"差在哪" */
  failedAt?: string;
}

/**
 * 全量评估：按优先级顺序返回每条规则的通过与否。
 *
 * 与 evaluate() 的差异：evaluate 命中即返回（生产热路径），
 * 本函数跑完全部规则，用于调试台展示"哪些规则差一点命中"。
 */
export function evaluateAll(facts: RuleFacts): { traces: RuleTrace[]; firstMatchId: string | null } {
  const rules = loadRules();
  const traces: RuleTrace[] = [];
  let firstMatchId: string | null = null;

  for (const rule of rules) {
    const conditions = rule.when?.all ?? [];
    const isDefault = conditions.length === 0;
    const conditionTraces: ConditionTrace[] = conditions.map(c => {
      const actual = (facts as unknown as Record<string, number | string>)[c.fact];
      const passed = actual !== undefined && compare(c.op, actual, c.value);
      return {
        fact: c.fact,
        op: c.op,
        expected: c.value,
        actual: actual === undefined ? null : actual,
        passed,
      };
    });
    const failed = conditionTraces.find(c => !c.passed);
    const passed = isDefault || !failed;
    if (passed && firstMatchId === null) {
      firstMatchId = rule.id;
    }
    traces.push({
      id: rule.id,
      priority: rule.priority || 0,
      description: rule.description,
      passed,
      isDefault,
      conditions: conditionTraces,
      failedAt: failed ? `${failed.fact} 实际 ${String(failed.actual)}，要求 ${failed.op} ${JSON.stringify(failed.expected)}` : undefined,
    });
  }

  return { traces, firstMatchId };
}

/**
 * 按优先级降序评估，返回首个全部条件满足的规则。
 */
export function evaluate(facts: RuleFacts): RuleEvaluation {
  const rules = loadRules();
  for (const rule of rules) {
    const reasons = matchConditions(rule.when?.all, facts);
    if (reasons !== null) {
      return {
        matched: true,
        ruleId: rule.id,
        reason: reasons,
        then: rule.then,
      };
    }
  }
  return { matched: false };
}

export function listRules(): Rule[] {
  return loadRules();
}

/**
 * 规则覆盖体检：枚举事实空间，找出落到默认规则（priority=0）的"盲区"组合。
 *
 * 用途：调参时最有价值的不是"某条命中了吗"，而是"哪些真实场景其实没人管"。
 * 默认规则本身也会被计入——如果大量可行组合都由默认规则接管，说明规则库有缺口。
 */
export interface CoverageGap {
  sample: RuleFacts;
  ruleId: string;
}

export interface CoverageReport {
  /** 枚举的样本总数 */
  total: number;
  /** 由非默认规则（priority > 0）接管的样本数 */
  covered: number;
  /** 只能落到默认规则的样本 */
  gaps: CoverageGap[];
  /**
   * 真实缺口：落入默认规则、但信号已不中性（净评分 ≠ 0 或已有连续 IOD）的样本。
   * 这些场景本应有针对性策略，却只有兜底，属于真正需要补规则的地方。
   */
  realGaps: CoverageGap[];
  /** 真实缺口的总数（realGaps 数组受 limit 截断，此字段才是准确值） */
  realGapCount: number;
  /** 合理兜底：净评分为 0 且无连续 IOD，即双方都没给信号，观察蓄能本就是正确决策 */
  benignFallback: number;
  /** 每条规则的接管样本数 */
  byRule: Array<{ ruleId: string; priority: number; hits: number }>;
  /** 各策略大类接管占比（用于发现"某类策略垄断"） */
  byStrategy: Array<{ strategy: string; hits: number }>;
}

const STAGES = ['陌生', '破冰', '熟悉', '升温', '暧昧', '确立'];
const DEFENSE_LEVELS = ['low', 'medium', 'high'];

/**
 * 事实采样空间（贴近真实对话分布，而非均匀铺满）。
 *
 * 关键修正：IOI 与 IOD 是**同时存在**的，净评分为负不代表 ioiScore=0
 * （真实场景里"她冷了但有几句还挺热络"很常见）。早期实现用
 * `iodScore = max(0, -net)` 反推，导致负分区间 ioiScore 恒为 0，
 * 进攻规则在该区间永不触发，覆盖率统计因此失真。
 *
 * 现在改为枚举 (ioiScore, iodScore) 的二维组合，净评分由其差值算出。
 */
const SCORE_PAIRS: Array<[number, number]> = [
  // 中性：双方都无明显信号
  [0, 0],
  // 纯正向：对方明显有信号
  [1, 0], [2, 0], [3, 0], [5, 0],
  // 正负并存：有拉有扯，关系仍有底子
  [2, 1], [3, 1], [3, 2], [4, 2],
  // 小幅负分，但 IOI 有积累（升温/暧昧期的正常波动）
  [2, 3], [2, 4], [3, 5],
  // 偏负：对方冷淡，我方仍有投入
  [1, 1], [1, 2], [1, 3],
  // 纯负向：对面基本不接
  [0, 1], [0, 2], [0, 3], [0, 5],
];

/** 连续 IOD 采样点：跨越冷冻阈值 3 */
const STREAK_SAMPLES = [0, 1, 2, 3, 5];

export function analyzeCoverage(limitGaps = 50): CoverageReport {
  const rules = loadRules();
  const priorityById = new Map(rules.map(r => [r.id, r.priority || 0]));
  const hits = new Map<string, number>();
  const strategyHits = new Map<string, number>();
  const gaps: CoverageGap[] = [];
  const realGaps: CoverageGap[] = [];
  let realGapCount = 0;
  let benignFallback = 0;
  let total = 0;
  let covered = 0;

  for (const stage of STAGES) {
    for (const defenseLevel of DEFENSE_LEVELS) {
      for (const [ioiScore, iodScore] of SCORE_PAIRS) {
        for (const iodStreak of STREAK_SAMPLES) {
          const netScore = ioiScore - iodScore;
          const facts: RuleFacts = {
            netScore,
            ioiScore,
            iodScore,
            iodStreak,
            stage,
            defenseLevel,
          };
          total++;
          const ev = evaluate(facts);
          const ruleId = ev.matched && ev.ruleId ? ev.ruleId : 'engine-default';
          hits.set(ruleId, (hits.get(ruleId) || 0) + 1);

          const strategy = ev.matched && ev.then ? ev.then.strategy : 'hold';
          strategyHits.set(strategy, (strategyHits.get(strategy) || 0) + 1);

          const priority = priorityById.get(ruleId) ?? 0;
          if (priority > 0) {
            covered++;
          } else {
            // 落入默认规则：区分"信号中性、兜底合理"与"有信号却无人处理"。
            // 中性判定：双方均无累计信号，且最多 1 轮零散 IOD（单轮偶发冷淡不足以构成趋势）。
            const isNeutral = ioiScore === 0 && iodScore === 0 && iodStreak <= 1;
            if (isNeutral) {
              benignFallback++;
            } else {
              realGapCount++;
              if (realGaps.length < limitGaps) {
                realGaps.push({ sample: facts, ruleId });
              }
            }
            if (gaps.length < limitGaps) {
              gaps.push({ sample: facts, ruleId });
            }
          }
        }
      }
    }
  }

  const byRule = Array.from(hits.entries())
    .map(([ruleId, count]) => ({
      ruleId,
      priority: priorityById.get(ruleId) ?? 0,
      hits: count,
    }))
    .sort((a, b) => b.priority - a.priority);

  const byStrategy = Array.from(strategyHits.entries())
    .map(([strategy, count]) => ({ strategy, hits: count }))
    .sort((a, b) => b.hits - a.hits);

  return {
    total,
    covered,
    gaps,
    realGaps,
    realGapCount,
    benignFallback,
    byRule,
    byStrategy,
  };
}
