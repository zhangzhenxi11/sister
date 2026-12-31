/**
 * 复盘流水线（四步）：
 *   1. 文件解析（复用 chatImport：HTML/XLSX/DOCX/TXT/MD → 转写文本）
 *   2. 全量统计（确定性：消息数/双方占比/跨度/活跃度/沉默/发起人）
 *   3. 智能采样 + LLM 复盘（头尾 + 关键词窗口 → 总结/走向/关键节点/建议）
 *   4. 策略决策（复用 rules.yaml 规则引擎，零 LLM）
 */
import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { detectImportExt, importChatFile } from '../parsers/chatImport.js';
import { chatJSON, getModel } from '../analysis/llm.js';
import { decideStrategy, decideStrategyByPersona } from '../analysis/strategy.js';
import { normalizeText } from '../chunking.js';
import { parseTranscript, computeStats } from './stats.js';
import { sampleTurns, sampleToText } from './sampler.js';
import { buildTacticGuide, buildPersonaGuide, locateProblemsByPersona, personaThoughtBlock, type PersonaLike } from './tacticGuide.js';
import type { ReviewInsight, ReviewResult, ReviewTurn } from './types.js';

export * from './types.js';

export const REVIEW_STEPS = ['文件解析', '全量统计', 'AI 复盘', '策略决策'] as const;

export type StepStatus = 'running' | 'done';
export type OnStep = (step: number, name: string, status: StepStatus, detail?: string) => void;

const REVIEW_SYSTEM = `你是一位冷静、专业的恋爱关系复盘顾问。用户会给你一段聊天记录的采样（开头、结尾和高信号片段，标注了省略位置）以及全量统计数据。
你的任务是对"这段时间"的关系做复盘，而不是回复某一条消息。

要求：
1. 只输出 JSON，不要输出任何其他文字；
2. 基于证据说话，引用采样中的具体表现作为依据；
3. 不道德说教，不空泛鼓励，建议要具体可执行；
4. 阶段判定必须从给定枚举中选择。

输出 JSON 结构：
{
  "summary": "整体复盘（3-5 句，概括这段时间两人的互动质量）",
  "trajectory": "关系走向（升温/平稳/降温/僵持，附依据）",
  "keyMoments": ["关键节点1（时间+事件+影响）", "..."],
  "stage": "陌生|破冰|熟悉|升温|暧昧|确立",
  "rivalAttitude": "对方态度评估（2-3 句，基于回复速度/字数/主动性/情绪）",
  "ioiScore": 0-5的整数（对方兴趣指标强度）,
  "iodScore": 0-5的整数（对方无兴趣指标强度）,
  "advice": ["具体建议1", "具体建议2", "具体建议3"]
}`;

const REVIEW_MOCK: ReviewInsight = {
  summary: '这段时间双方互动频率较高，话题以日常分享为主，对方回应积极但深度话题较少，整体处于平稳推进的状态。',
  trajectory: '平稳偏升温：消息量稳定，对方主动开启话题的比例上升，但尚未出现明确的关系升级信号。',
  keyMoments: ['对方主动分享日常并询问你的安排', '出现深夜长聊，话题从日常转向个人经历'],
  stage: '熟悉',
  rivalAttitude: '对方回复速度较快、字数适中，愿意延续话题，情绪正向，但主动升级关系的动作不明显。',
  ioiScore: 3,
  iodScore: 1,
  advice: ['保持当前节奏，在对方主动时给予高质量回应', '尝试将话题从日常引向兴趣和价值观', '寻找合适时机发起一次线下邀约'],
};

/** txt/md 直接读取为纯文本（html/xlsx/docx 走 chatImport 专用解析） */
function readPlainText(filePath: string, originalName: string): { text: string; format: string } {
  const ext = path.extname(originalName).toLowerCase();
  const raw = fs.readFileSync(filePath, 'utf-8');
  return { text: normalizeText(raw.replace(/<[^>]*>/g, ' ')), format: ext.replace('.', '') || 'txt' };
}

function statsToText(stats: ReturnType<typeof computeStats>): string {
  const lines = [
    `总消息数：${stats.totalMessages}`,
    `发言人：${stats.speakers.map(s => `${s.name} ${s.count} 条（${Math.round(s.ratio * 100)}%）`).join('；')}`,
  ];
  if (stats.timeStart) lines.push(`时间跨度：${stats.timeStart} ~ ${stats.timeEnd}（${stats.days} 天，日均 ${stats.avgPerDay} 条）`);
  if (stats.topHour !== null) lines.push(`最活跃时段：${stats.topHour} 点前后`);
  if (stats.longestSilenceDays !== null && stats.longestSilenceDays > 0) lines.push(`最长沉默：${stats.longestSilenceDays} 天`);
  if (stats.initiators.length > 0) lines.push(`每日主动发起：${stats.initiators.map(i => `${i.name} ${i.count} 天`).join('；')}`);
  if (stats.avgLength.length > 0) lines.push(`平均消息长度：${stats.avgLength.map(a => `${a.name} ${a.avg} 字`).join('；')}`);
  return lines.join('\n');
}

/**
 * runReview 的返回值：复盘结果 + 本次解析出的全部发言（turns）。
 * turns 只在内存里给调用方用（复盘联动刻画画像），**不写入 ReviewResult**，
 * 避免把聊天原文冗余存进 reviews.json。
 */
export interface RunReviewOutput {
  result: ReviewResult;
  /** 本次解析出的全部发言（含双方），仅内存使用 */
  turns: ReviewTurn[];
}

export interface RunReviewOptions {
  /** 所选人格（思路来源）：传了就按它定位问题点；不传 = 默认九术 */
  persona?: PersonaLike | null;
}

export async function runReview(
  filePath: string,
  originalName: string,
  onStep?: OnStep,
  options: RunReviewOptions = {},
): Promise<RunReviewOutput> {
  const start = Date.now();
  const degradedSteps: string[] = [];
  let usedMock = false;
  const step = (n: number, status: StepStatus, detail?: string) =>
    onStep?.(n, REVIEW_STEPS[n - 1] || `步骤 ${n}`, status, detail);

  // 1. 文件解析
  step(1, 'running');
  let transcript: string;
  let format: string;
  const importExt = detectImportExt(originalName);
  if (importExt) {
    const result = await importChatFile(filePath, importExt);
    transcript = normalizeText(result.text);
    format = result.source;
  } else {
    const parsed = readPlainText(filePath, originalName);
    transcript = parsed.text;
    format = parsed.format;
  }
  const turns: ReviewTurn[] = parseTranscript(transcript);
  if (turns.length === 0) {
    throw new Error('未能从文件中解析出聊天记录（支持 MemoTrace 导出的 HTML/XLSX/DOCX/TXT/MD）');
  }
  step(1, 'done', `解析出 ${turns.length} 条消息`);
  console.log(`[review] parsed: ${turns.length} turns from ${originalName} (${format})`);

  // 2. 全量统计（确定性）
  step(2, 'running');
  const stats = computeStats(turns);
  step(2, 'done', `${stats.days ?? '-'} 天跨度`);
  console.log(`[review] stats: ${stats.totalMessages} msgs, days=${stats.days}, speakers=${stats.speakers.length}`);

  // 3. 智能采样 + LLM 复盘
  step(3, 'running');
  const sampled = sampleTurns(turns);
  const sampledText = sampleToText(turns, sampled);
  const userPrompt = `【全量统计】\n${statsToText(stats)}\n\n【聊天记录采样（共 ${turns.length} 条，采样 ${sampled.length} 条）】\n${sampledText}`;
  const insightResult = await chatJSON<ReviewInsight>({
    label: 'review-insight',
    system: REVIEW_SYSTEM,
    user: userPrompt,
    temperature: 0.4,
    maxTokens: 2500,
    mock: REVIEW_MOCK,
  });
  if (insightResult.mock) {
    usedMock = true;
    degradedSteps.push(REVIEW_STEPS[2]);
  }
  const insight = insightResult.data;
  step(3, 'done', insightResult.mock ? '降级数据' : '完成');
  console.log(`[review] insight: stage=${insight.stage} ioi=${insight.ioiScore} iod=${insight.iodScore} (mock=${insightResult.mock})`);

  // 4. 策略决策
  //    · 默认路线：九术规则引擎（确定性）
  //    · 选了人格（2026-12-31 修）：策略由人格裁定，规则结论仅作参考基线
  step(4, 'running');
  const reviewProfile = {
    traits: [],
    needs: [],
    defenseLevel: 'medium' as const,
    communicationStyle: insight.rivalAttitude,
    confidence: 0.6,
  };
  const reviewSummary = {
    ioi: [],
    iod: [],
    ioiScore: insight.ioiScore,
    iodScore: insight.iodScore,
    netScore: insight.ioiScore - insight.iodScore,
    iodStreak: 0,
    assessment: insight.rivalAttitude,
  };
  const ruleDecision = decideStrategy({
    stage: insight.stage,
    profile: reviewProfile,
    summary: reviewSummary,
  });
  let decision = ruleDecision;
  if (options.persona) {
    const pd = await decideStrategyByPersona({
      persona: {
        name: options.persona.name || '未命名人格',
        context: personaThoughtBlock(options.persona),
      },
      baseline: ruleDecision,
      stage: insight.stage,
      profile: reviewProfile,
      summary: reviewSummary,
      dialogText: `（聊天记录采样 · 共 ${turns.length} 条）\n${sampledText.slice(0, 3000)}`,
    });
    decision = pd.decision;
    if (pd.mock) {
      usedMock = true;
      degradedSteps.push(REVIEW_STEPS[3]);
    }
    step(4, 'done', pd.mock
      ? `按「${options.persona.name}」判定 → ${decision.strategyLabel}（模型不可用，沿用规则基线）`
      : `按「${options.persona.name}」立场判定 → ${decision.strategyLabel}`);
  } else {
    step(4, 'done', decision.strategyLabel);
  }
  console.log(`[review] decision: ${decision.strategyLabel} via ${decision.ruleId}${options.persona ? ' (persona mode)' : ''}`);

  // 4b. 按「所选人格」的思路定位问题点（传了人格时；默认九术走 strategy 的 tacticGuide）
  let tacticGuide = buildTacticGuide({
    strategy: decision.strategy,
    tactics: decision.tactics,
    stage: insight.stage,
  }) ?? undefined;
  if (options.persona) {
    const problems = await locateProblemsByPersona(options.persona, sampledText, statsToText(stats));
    const personaGuide = buildPersonaGuide(options.persona, problems);
    if (personaGuide) tacticGuide = personaGuide;
  }

  const result: ReviewResult = {
    id: uuidv4(),
    createdAt: new Date(),
    source: {
      fileName: originalName,
      format,
      messageCount: turns.length,
      sampledCount: sampled.length,
    },
    stats,
    insight,
    decision: {
      strategy: decision.strategy,
      strategyLabel: decision.strategyLabel,
      action: decision.action,
      ruleId: decision.ruleId,
      reason: decision.reason,
      // 思路指引：默认九术层级；传了人格则是该人格版（含问题点定位）
      tacticGuide,
    },
    metadata: {
      model: getModel(),
      mock: usedMock,
      degradedSteps,
      durationMs: Date.now() - start,
    },
  };
  return { result, turns };
}
