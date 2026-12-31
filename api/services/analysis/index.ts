/**
 * 分析引擎编排器：八步流水线
 *
 * 1 识图解析 → 2 人格侧写 → 3 阶段判定 → 4 IOI/IOD 识别 → 5 策略决策 → 6 九术匹配 → 7 话术生成
 *                                                                                    ↓
 *                                                                      8 内核校验（P0-4b）
 *
 * 感知（1-4、7 的生成部分）由 LLM 完成；
 * 决策（5）与评分（4 的打分）为确定性逻辑，保证可解释、可回归；
 * 内核校验（8）为确定性检测 + 必要时 LLM 改写（硬约束拦截）。
 *
 * 主命题（docs/自我模型设计.md §3.4）：L1/L2 是 L4/L3 的表现形式。
 * 第 8 步的存在，是为了让建议**不脱离内核**——否则就是"教小男孩更熟练地讨好"。
 */
import { v4 as uuidv4 } from 'uuid';
import { parseScreenshots } from './parser.js';
import { profileRival } from './profiler.js';
import { assessStage } from './stage.js';
import { detectSignals } from './signals.js';
import { decideStrategy, decideStrategyByPersona } from './strategy.js';
import { generateReplies } from './reply.js';
import { getModel, takeDegradeReason } from './llm.js';
import { checkSelfState, applySelfGate } from './selfState.js';
import { NEUTRAL_SELF_BASELINE, type SelfValue } from '../selfTypes.js';
import type { AnalysisResult, StrategyDecision } from './types.js';

export * from './types.js';

/** 流水线步骤（与 SSE 进度事件对应） */
export const PIPELINE_STEPS = [
  '识图解析',
  '人格侧写',
  '阶段判定',
  'IOI·IOD 识别',
  '策略决策',
  '九术匹配',
  '话术生成',
  '内核校验',
] as const;

export type StepStatus = 'running' | 'done';
/**
 * 步骤回调
 * @param step 步骤序号 1-7
 * @param name 步骤名
 * @param status running | done
 * @param detail 该步的中间结果摘要（done 时附带），用于前端展示"思考过程"
 */
export type OnStep = (step: number, name: string, status: StepStatus, detail?: string) => void;

/** 内核校验的输入（P0-4b）：我的价值体系 */
export interface SelfGateInput {
  /** 我的价值体系；为空时使用中性基线 */
  values?: SelfValue[];
  /** 是否启用内核校验（默认启用） */
  enabled?: boolean;
}

/** 分析入参 */
export interface AnalyzeOptions {
  /** 内核校验配置（P0-4b） */
  selfGate?: SelfGateInput;
  /** 用户补充的前提/想法（P1-1「添加思路」） */
  extraThought?: string;
  /**
   * 人格视角（2026-12-31 用户定稿）：选中人格时，感知与决策步骤（3/4/5/6/7）
   * 以该人格的知识体系为分析依据——九术匹配被人格知识匹配替代。
   * 内核校验（第 8 步）不受影响（安全网与人格无关）。
   */
  persona?: { name: string; context: string };
}

export async function analyzeScreenshots(
  images: string[],
  onStep?: OnStep,
  options?: AnalyzeOptions,
): Promise<AnalysisResult> {
  const start = Date.now();
  let usedMock = false;
  const degradedSteps: string[] = [];
  const step = (n: number, status: StepStatus, detail?: string) => {
    let name: string = PIPELINE_STEPS[n - 1] || `步骤 ${n}`;
    // 人格模式（2026-12-31）：第 6 步的依据源是人格知识而非九术
    if (n === 6 && options?.persona) name = '人格知识匹配';
    onStep?.(n, name, status, detail);
  };
  const markMock = (n: number, m: boolean) => {
    if (m) degradedSteps.push(PIPELINE_STEPS[n - 1] || `步骤 ${n}`);
  };

  // 1. 识图解析（支持多图合并）
  step(1, 'running');
  const parsed = await parseScreenshots(images);
  usedMock = usedMock || parsed.mock;
  markMock(1, parsed.mock);
  step(
    1,
    'done',
    `从 ${images.length} 张截图中识别出 ${parsed.dialog.turns.length} 条消息` +
    `（我方 ${parsed.dialog.userAlias} × 对方 ${parsed.dialog.rivalAlias}）`,
  );
  console.log(`[analysis] dialog parsed: ${parsed.dialog.turns.length} turns from ${images.length} image(s) (mock=${parsed.mock})`);

  // 2. 人格侧写
  step(2, 'running');
  const profiled = await profileRival(parsed.dialog);
  usedMock = usedMock || profiled.mock;
  markMock(2, profiled.mock);
  step(
    2,
    'done',
    `特质：${profiled.profile.traits.slice(0, 4).join('、') || '信息不足'}` +
    `；防御等级 ${profiled.profile.defenseLevel}`,
  );
  console.log(`[analysis] profile: defense=${profiled.profile.defenseLevel} (mock=${profiled.mock})`);

  // 3. 阶段判定
  step(3, 'running');
  const staged = await assessStage(parsed.dialog, profiled.profile, options?.persona);
  usedMock = usedMock || staged.mock;
  markMock(3, staged.mock);
  step(3, 'done', `判定为「${staged.stage}」${staged.stageReason ? `—— ${staged.stageReason}` : ''}${options?.persona ? `（${options.persona.name}视角）` : ''}`);
  console.log(`[analysis] stage: ${staged.stage} (mock=${staged.mock})`);

  // 4. IOI/IOD 识别（LLM 打标签，评分确定性计算）
  step(4, 'running');
  const signaled = await detectSignals(parsed.dialog, options?.persona);
  usedMock = usedMock || signaled.mock;
  markMock(4, signaled.mock);
  step(
    4,
    'done',
    `IOI ${signaled.summary.ioi.length} 条 / IOD ${signaled.summary.iod.length} 条` +
    `，净评分 ${signaled.summary.netScore >= 0 ? '+' : ''}${signaled.summary.netScore}` +
    `，连续冷淡 ${signaled.summary.iodStreak} 轮`,
  );
  console.log(`[analysis] signals: net=${signaled.summary.netScore} streak=${signaled.summary.iodStreak} (mock=${signaled.mock})`);

  // 5. 策略决策
  //    · 默认路线：九术规则引擎（确定性）
  //    · 人格模式（2026-12-31 修）：策略由「所选人格」裁定，规则结论仅作参考基线；
  //      此前人格模式仍直接采用规则策略，导致"策略"卡片与话术 prompt 被九术锚死、偏保守。
  step(5, 'running');
  const ruleDecision = decideStrategy({
    stage: staged.stage,
    profile: profiled.profile,
    summary: signaled.summary,
  });
  let decision: StrategyDecision = ruleDecision;
  if (options?.persona) {
    const dialogText = parsed.dialog.turns
      .slice(-12)
      .map(t => `[${t.speaker === 'user' ? '我方' : '对方'}] ${t.text}`)
      .join('\n');
    const pd = await decideStrategyByPersona({
      persona: options.persona,
      baseline: ruleDecision,
      stage: staged.stage,
      stageReason: staged.stageReason,
      profile: profiled.profile,
      summary: signaled.summary,
      dialogText,
      extraThought: options.extraThought,
    });
    decision = pd.decision;
    if (pd.mock) markMock(5, true);
    step(5, 'done', pd.mock
      ? `按「${options.persona.name}」判定 → ${decision.strategyLabel}（模型不可用，沿用规则基线）`
      : `按「${options.persona.name}」立场判定 → ${decision.strategyLabel}`);
  } else {
    step(5, 'done', `命中规则 ${decision.ruleId} → ${decision.strategyLabel}`);
  }
  console.log(`[analysis] decision: ${decision.strategyLabel} via ${decision.ruleId}${options?.persona ? ' (persona mode)' : ''}`);

  // 6-7. 知识匹配 + 话术生成（人格模式：人格知识替代九术检索）
  step(6, 'running');
  const replies = await generateReplies({
    dialog: parsed.dialog,
    profile: profiled.profile,
    stage: staged.stage,
    stageReason: staged.stageReason,
    summary: signaled.summary,
    decision,
    // P1-1「添加思路」：用户补充的前提透传到话术生成
    extraThought: options?.extraThought,
    persona: options?.persona,
  });
  usedMock = usedMock || replies.mock;
  markMock(6, replies.mock);
  markMock(7, replies.mock);
  step(6, 'done', options?.persona
    ? `按「${options.persona.name}」匹配到 ${replies.tactics.length} 条知识依据`
    : `匹配到 ${replies.tactics.length} 条九术依据`);
  step(7, 'running');
  step(7, 'done', `生成 ${replies.suggestions.length} 条候选话术`);

  /* ---------- 8. 内核校验（P0-4b）：让建议不脱离内核 ---------- */
  let finalSuggestions = replies.suggestions;
  let stateCheck: AnalysisResult['stateCheck'];
  let blocked = false;

  if (options?.selfGate?.enabled !== false) {
    step(8, 'running');

    // 8.1 状态觉察（LLM 主判：参照全部六关 L4 内核，数 facts 仅作辅助）
    stateCheck = await checkSelfState(parsed.dialog, signaled.summary);

    // 8.2 硬约束拦截：小男孩模式下改写话术
    const values = options?.selfGate?.values && options.selfGate.values.length > 0
      ? options.selfGate.values
      : NEUTRAL_SELF_BASELINE.values.map((v, i) => ({
          id: `baseline-${i}`,
          category: v.category,
          content: v.content,
          weight: v.weight,
          source: 'manual' as const,
          status: 'confirmed' as const,
          createdAt: new Date(),
          updatedAt: new Date(),
        }));

    if (stateCheck.mode === 'boy') {
      const result = await applySelfGate(replies.suggestions, stateCheck, values);
      if (result.revised) {
        finalSuggestions = result.suggestions;
        blocked = true;
        markMock(8, false);
        step(8, 'done', `检出「小男孩模式」，已改写 ${result.suggestions.length} 条话术`);
      } else {
        // 改写失败：不给原话术（可能违反内核），清空并由前端提示
        finalSuggestions = [];
        blocked = true;
        step(8, 'done', '检出「小男孩模式」，改写未完成，本次暂不给话术');
      }
    } else {
      step(8, 'done', stateCheck.mode === 'man' ? '状态稳定，话术通过内核校验' : '略有波动，话术通过内核校验');
    }
    console.log(`[analysis] self-state: mode=${stateCheck.mode} symptoms=${stateCheck.symptoms.join(',') || 'none'} blocked=${blocked}`);
  }

  return {
    id: uuidv4(),
    createdAt: new Date(),
    dialog: parsed.dialog,
    profile: profiled.profile,
    stage: staged.stage,
    stageReason: staged.stageReason,
    signals: signaled.summary,
    decision,
    tactics: replies.tactics,
    suggestions: finalSuggestions,
    stateCheck,
    blocked: blocked || undefined,
    metadata: {
      model: getModel(),
      mock: usedMock,
      degradedSteps: degradedSteps.length > 0 ? degradedSteps : undefined,
      // 降级根因（2026-12-31）：供前端弹窗提示「为什么在用兜底」
      degradeReason: usedMock ? (takeDegradeReason() ?? 'unknown') : undefined,
      durationMs: Date.now() - start,
    },
  };
}
