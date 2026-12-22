/**
 * Self 语料被动采集（P0-3b · 通道 B）
 *
 * 核心洞察（见 docs/SELF-MODEL.md §4.3）：
 *   analysis 流水线**早已**产出 `dialog.turns[]` 并标注 `speaker='user'|'rival'`，
 *   但此前 `chat.ts` 只回写对方画像（applyProfile），**我方发言被丢弃**。
 *   本模块补上这个出口——用户正常使用 App，人设就自动生长。
 *
 * 设计要点：
 *   1. **异步、不阻塞**：采集失败不应影响主流程（分析/对话照常返回）；
 *   2. **阈值触发融合**：累积到 CORPUS_FUSION_THRESHOLD 才调 LLM，
 *      避免每次分析都烧一次 token；
 *   3. **静默失败**：采集是"顺带"的事，出错只记日志，不打扰用户。
 */
import { errorMessage } from '../errors.js';
import { selfRepo } from '../selfRepo.js';
import { extractStyleCard } from './styleExtract.js';
import { CORPUS_FUSION_THRESHOLD } from '../selfTypes.js';
import type { ParsedDialog } from '../analysis/types.js';

/**
 * 从解析出的对话中提取「我方」发言。
 *
 * 只取 speaker === 'user' 的轮次（截图中靠右 = 我方）。
 * 'unknown' 不采——归属不明的内容不应污染用户画像。
 */
export function extractUserTurns(dialog: ParsedDialog): string[] {
  return dialog.turns
    .filter(t => t.speaker === 'user')
    .map(t => t.text.trim())
    .filter(t => t.length > 0);
}

export interface CollectInput {
  userId: string;
  /** 来源：截图分析 / 日常对话 */
  source: 'screenshot' | 'chat';
  texts: string[];
  personId?: string;
}

export interface CollectResult {
  /** 新增的语料条数 */
  added: number;
  /** 是否触发了风格融合 */
  fused: boolean;
}

/**
 * 采集我方语料，必要时自动触发风格融合。
 *
 * 调用方**不应** await 它的失败——建议用 `.catch()` 包裹（见 chat.ts 的用法）。
 */
export async function collectSelfCorpus(input: CollectInput): Promise<CollectResult> {
  const texts = input.texts.map(t => t.trim()).filter(t => t.length > 0);
  if (texts.length === 0) {
    return { added: 0, fused: false };
  }

  const { pendingCorpus } = await selfRepo.appendCorpus(input.userId, {
    source: input.source,
    texts,
    personId: input.personId,
  });

  console.log(
    `[self-collect] +${texts.length} 条（${input.source}），pending=${pendingCorpus}/${CORPUS_FUSION_THRESHOLD}`,
  );

  // 未达阈值：仅入库，不调 LLM
  if (pendingCorpus < CORPUS_FUSION_THRESHOLD) {
    return { added: texts.length, fused: false };
  }

  // 达到阈值：触发一次增量融合
  await fuseStyle(input.userId);
  return { added: texts.length, fused: true };
}

/**
 * 触发风格融合（增量）。
 *
 * 用全量语料 + 旧卡做融合，保证"越贴越像"。
 * 失败时不抛错（保持旧卡），只记日志。
 *
 * 关键：**无论成功还是降级，都调用 markFused 清零 pending**。
 * 原因见 selfRepo.markFused 注释——否则 LLM 长期不可用时，
 * 每新增一条语料都会重复触发一次注定失败的融合。
 *
 * @returns 是否真正完成了融合（degraded 时返回 false）
 */
export async function fuseStyle(userId: string): Promise<boolean> {
  try {
    const corpus = await selfRepo.listCorpus(userId);
    if (corpus.length === 0) return false;

    const profile = await selfRepo.getOrEmpty(userId);
    const { card, degraded } = await extractStyleCard(
      corpus.map(c => c.text),
      profile.styleCard,
      corpus.length,
    );

    if (degraded) {
      // 降级：保留旧卡不动，但仍清零 pending 以形成退避
      await selfRepo.markFused(userId);
      console.warn('[self-collect] 融合降级（保留旧卡），pending 已清零以退避重试');
      return false;
    }

    await selfRepo.setStyleCard(userId, card);
    await selfRepo.markFused(userId);
    console.log(`[self-collect] 风格融合完成，语料 ${corpus.length} 条`);
    return true;
  } catch (error) {
    // 异常路径同样清零，避免卡在阈值上反复失败
    await selfRepo.markFused(userId).catch(() => {});
    console.error('[self-collect] 风格融合失败（保留旧卡）:', errorMessage(error));
    return false;
  }
}

/**
 * 便捷函数：从一次截图分析的结果中采集我方语料。
 * 供 chat.ts 两个接口复用。
 */
export async function collectFromAnalysis(
  userId: string,
  dialog: ParsedDialog,
  personId?: string,
): Promise<CollectResult> {
  const texts = extractUserTurns(dialog);
  return collectSelfCorpus({ userId, source: 'screenshot', texts, personId });
}
