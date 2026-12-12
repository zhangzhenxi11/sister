/**
 * 规则实验室：数据类型与接口封装
 *
 * 与后端 /api/analyze/rules* 一一对应，供规则调试台使用。
 */
import { authFetch } from '@/stores/authStore';
import type { StrategyDecision } from '../../api/services/analysis/types';

export const STAGE_OPTIONS = ['陌生', '破冰', '熟悉', '升温', '暧昧', '确立'] as const;
export type StageOption = (typeof STAGE_OPTIONS)[number];

export const DEFENSE_OPTIONS = [
  { value: 'low', label: '低（放松）' },
  { value: 'medium', label: '中（一般）' },
  { value: 'high', label: '高（防备）' },
] as const;

/** 规则事实输入（与后端 RuleFacts 对齐） */
export interface RuleFacts {
  netScore: number;
  ioiScore: number;
  iodScore: number;
  iodStreak: number;
  stage: string;
  defenseLevel: string;
}

export interface ConditionTrace {
  fact: string;
  op: string;
  expected: unknown;
  actual: number | string | null;
  passed: boolean;
}

export interface RuleTrace {
  id: string;
  priority: number;
  description?: string;
  passed: boolean;
  isDefault: boolean;
  conditions: ConditionTrace[];
  failedAt?: string;
}

export interface SimulateResult {
  facts: RuleFacts;
  decision: StrategyDecision;
  traces: RuleTrace[];
  firstMatchId: string | null;
}

export interface CoverageReport {
  total: number;
  covered: number;
  gaps: Array<{ sample: RuleFacts; ruleId: string }>;
  realGaps: Array<{ sample: RuleFacts; ruleId: string }>;
  realGapCount: number;
  benignFallback: number;
  byRule: Array<{ ruleId: string; priority: number; hits: number }>;
  byStrategy: Array<{ strategy: string; hits: number }>;
}

async function unwrap<T>(res: Response): Promise<T> {
  let json: { success?: boolean; error?: string; data?: T } | null = null;
  try {
    json = await res.json();
  } catch {
    throw new Error(`响应解析失败（${res.status}）`);
  }
  if (!json?.success) {
    throw new Error(json?.error || `请求失败（${res.status}）`);
  }
  return json.data as T;
}

/** 用一组事实值试跑规则引擎，返回决策与逐条规则评估轨迹 */
export async function simulateRules(facts: RuleFacts): Promise<SimulateResult> {
  const res = await authFetch('/api/analyze/rules/simulate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(facts),
  });
  return unwrap<SimulateResult>(res);
}

/** 规则覆盖率体检：找出只能落到默认规则的盲区 */
export async function fetchCoverage(): Promise<CoverageReport> {
  const res = await authFetch('/api/analyze/rules/coverage');
  return unwrap<CoverageReport>(res);
}
