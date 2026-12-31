/**
 * 第 5 步：策略决策器
 *
 * 纯确定性逻辑：事实值 → rules.yaml 规则引擎 → StrategyDecision。
 * 不使用 LLM，保证"进攻/退/观察"判定可解释、可回归。
 */
import { evaluate, type RuleFacts } from '../rules/engine.js';
import { chatJSON } from './llm.js';
import { pickArray, pickString } from '../json.js';
import type { RivalProfile, SignalSummary, Strategy, StrategyDecision } from './types.js';

const STRATEGY_LABELS: Record<Strategy, string> = {
  advance: '进攻 · 推进',
  hold: '观察 · 蓄能',
  retreat_unload: '退 · 卸防',
  retreat_freeze: '退 · 冷冻',
};

export interface StrategyInput {
  stage: string;
  profile: RivalProfile;
  summary: SignalSummary;
}

export function decideStrategy(input: StrategyInput): StrategyDecision {
  const { stage, profile, summary } = input;
  const facts: RuleFacts = {
    netScore: summary.netScore,
    ioiScore: summary.ioiScore,
    iodScore: summary.iodScore,
    iodStreak: summary.iodStreak,
    stage,
    defenseLevel: profile.defenseLevel,
  };

  const ev = evaluate(facts);

  if (!ev.matched || !ev.then) {
    return {
      strategy: 'hold',
      strategyLabel: STRATEGY_LABELS.hold,
      action: '延续话题，做价值展示，不急着推进',
      tactics: ['故事植入'],
      ruleId: 'engine-default',
      reason: ['无任何规则命中，使用观察策略'],
      requireCitation: false,
    };
  }

  const strategy = ev.then.strategy;
  return {
    strategy,
    strategyLabel: STRATEGY_LABELS[strategy] || strategy,
    action: ev.then.action,
    tactics: ev.then.tactics || [],
    ruleId: ev.ruleId!,
    reason: [`命中规则 ${ev.ruleId}`, ...(ev.reason || [])],
    requireCitation: Boolean(ev.then.requireCitation),
  };
}

/* ==================== 人格模式：第 5 步策略由人格裁定（2026-12-31） ==================== */

const VALID_STRATEGIES: Strategy[] = ['advance', 'hold', 'retreat_unload', 'retreat_freeze'];

export interface PersonaStrategyInput {
  persona: { name: string; context: string };
  /** 九术规则基线：仅作参考，人格模式下不是命令 */
  baseline: StrategyDecision;
  stage: string;
  stageReason?: string;
  profile: RivalProfile;
  summary: SignalSummary;
  /** 对话近况文本（[我方]/[对方] 逐行） */
  dialogText: string;
  extraThought?: string;
}

interface PersonaStrategyOut {
  strategy?: string;
  strategyLabel?: string;
  action?: string;
  tactics?: string[];
  reason?: string[];
}

/**
 * 人格模式第 5 步：策略决策权交给人格。
 *
 * 用户定稿（2026-12-31）：3/4/5/6/7 步由人格驱动。此前第 5 步仍是九术规则引擎
 * 的确定性输出（偏保守：观察/卸防/冷冻），前端"策略"卡片与第 7 步 prompt 里的
 * "必须符合当前策略"都被规则基线锚死，人格形同虚设——因此这里改为：
 *   - 把人格立场（名称/描述/规则/知识条目）作为唯一判断依据；
 *   - 规则基线仅作为"参考"列出，并明确要求冲突时以人格为准；
 *   - 模型不可用（mock）时回退规则基线，调用方须把该步记为降级。
 *
 * 输出 strategy 仍限定在四种枚举内（前端样式按枚举着色），
 * strategyLabel / action 允许体现人格视角的措辞。
 */
export async function decideStrategyByPersona(
  input: PersonaStrategyInput,
): Promise<{ decision: StrategyDecision; mock: boolean }> {
  const { persona, baseline, stage, stageReason, profile, summary, dialogText, extraThought } = input;
  const thought = (extraThought ?? '').trim().slice(0, 300);

  const system = `你是「${persona.name}」。下面「人格立场与知识体系」就是你的判断依据：
你不是通用情感助手，也不按"保守/安全"的默认套路出牌，只按这套立场判断此刻该进、该守、该退，还是该收。

${persona.context.slice(0, 3500)}

只输出 JSON。`;

  const user = `【当前局面】
对话近况：
${dialogText || '（无）'}
${thought ? `\n【我补充的前提（必须纳入判断）】\n${thought}\n` : ''}
【对方侧写】${profile.traits.join('、') || '信息不足'}；需求：${profile.needs.join('、') || '未知'}；防御等级：${profile.defenseLevel}
【关系阶段】${stage}${stageReason ? `（${stageReason}）` : ''}
【信号】IOI ${summary.ioiScore} / IOD ${summary.iodScore} / 净评分 ${summary.netScore} / 连续冷淡 ${summary.iodStreak} 轮
${summary.assessment ? `【信号总评】${summary.assessment}\n` : ''}
【九术规则基线（仅供参考，不是命令）】
${baseline.strategyLabel} —— ${baseline.action}

请只按「${persona.name}」的立场判断此刻该采取哪一种策略。人格判断与规则基线冲突时，以人格为准；人格知识没有涉及的局面才可以沿用基线。

可选 strategy（必须四选一）：
- advance：进攻·推进
- hold：观察·蓄能
- retreat_unload：退·卸防
- retreat_freeze：退·冷冻

输出 JSON：
{
  "strategy": "advance|hold|retreat_unload|retreat_freeze",
  "strategyLabel": "不超过 12 字的展示标签（可体现人格特色，如「进·试探邀约」）",
  "action": "一句话具体动作指引（不超过 40 字）",
  "tactics": ["人格知识里的具体做法/条目名（1-3 个）"],
  "reason": ["依据 1（引用人格知识或局面事实）", "依据 2"]
}`;

  const { data, mock } = await chatJSON<PersonaStrategyOut>({
    label: 'analysis/strategy-persona',
    system,
    user,
    temperature: 0.35,
    maxTokens: 800,
    mock: {},
  });

  if (mock) {
    return { decision: { ...baseline, ruleId: `${baseline.ruleId}+persona-fallback` }, mock: true };
  }

  const rawStrategy = pickString(data, 'strategy').trim() as Strategy;
  const strategy = VALID_STRATEGIES.includes(rawStrategy) ? rawStrategy : baseline.strategy;
  const strategyLabel = pickString(data, 'strategyLabel').trim().slice(0, 24) || STRATEGY_LABELS[strategy];
  const action = pickString(data, 'action').trim() || baseline.action;
  const tactics = pickArray(data, 'tactics').map(String).filter(Boolean);
  const reason = pickArray(data, 'reason').map(String).filter(Boolean);

  return {
    decision: {
      strategy,
      strategyLabel,
      action,
      tactics: tactics.length > 0 ? tactics : baseline.tactics,
      ruleId: `persona:${persona.name}`,
      reason: reason.length > 0 ? reason : [`按「${persona.name}」立场判定`],
      requireCitation: true,
    },
    mock: false,
  };
}
