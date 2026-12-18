/**
 * 第 1 步：识图解析器 v2（多图）
 *
 * 方案：本地 tesseract OCR（免费、离线）逐图识别文字 →
 *       多图 OCR 文本合并（交由 LLM 去重衔接处重叠消息）→
 *       LLM 结构化为对话 JSON（纯文本模型即可，不依赖视觉能力）→
 *       LLM 失败时降级启发式（逐行 unknown，保住原始文字）。
 */
import Tesseract from 'tesseract.js';
import { reconstructOcrText } from '../multimodal.js';
import { chatJSON, visionJSON, MOCK_MODE } from './llm.js';
import { errorMessage } from '../errors.js';
import { pick, pickString } from '../json.js';
import type { ChatTurn, ParsedDialog } from './types.js';

const MOCK_DIALOG: ParsedDialog = {
  userAlias: '我',
  rivalAlias: '她',
  rawText: '[mock] 对方连续敷衍，未接邀约',
  sourceImageCount: 1,
  turns: [
    { speaker: 'user', text: '周末一起去那家新开的展吗？', timeHint: '周六 14:02' },
    { speaker: 'rival', text: '哈哈最近有点忙，看情况吧', timeHint: '周六 20:41' },
    { speaker: 'user', text: '没事，你先忙，忙完喊我' },
    { speaker: 'rival', text: '嗯', timeHint: '周六 20:42' },
    { speaker: 'user', text: '对了，你上次说的那家咖啡店我去了，拉花确实不错' },
    { speaker: 'rival', text: '哦哦', timeHint: '周日 11:05' },
  ],
};

function normalizeTurn(t: unknown): ChatTurn {
  const speakerRaw = pickString(t, 'speaker');
  const speaker = speakerRaw === 'user' || speakerRaw === 'rival' ? speakerRaw : 'unknown';
  const timeHint = pickString(t, 'timeHint');
  return {
    speaker,
    text: pickString(t, 'text').trim(),
    timeHint: timeHint || undefined,
    isMedia: Boolean(pick(t, 'isMedia')),
  };
}

function toDataUrl(base64: string): string {
  if (base64.startsWith('data:')) return base64;
  const mime = base64.startsWith('iVBOR') ? 'image/png' : 'image/jpeg';
  return `data:${mime};base64,${base64}`;
}

/** 本地 OCR 单张截图（tesseract 支持 data URL 直读）；坐标重建保留对话行序、滤除状态栏噪声 */
async function ocrImage(base64: string): Promise<string> {
  const result = await Tesseract.recognize(toDataUrl(base64), 'chi_sim+eng', {
    logger: () => {},
  });
  return reconstructOcrText(result.data);
}

/** 启发式降级：OCR 文本逐行转为 unknown 轮次，保住原始内容 */
function heuristicDialog(ocrBlocks: string[]): ParsedDialog {
  const turns: ChatTurn[] = [];
  ocrBlocks.forEach((text) => {
    text.split('\n')
      .map(l => l.trim())
      .filter(l => l.length > 0 && !/^[\d:：\-—·\s]+$/.test(l)) // 去掉纯时间/分隔行
      .forEach(line => turns.push({ speaker: 'unknown', text: line }));
  });
  return {
    userAlias: '我方',
    rivalAlias: '对方',
    rawText: ocrBlocks.join('\n---\n'),
    sourceImageCount: ocrBlocks.length,
    turns,
  };
}

/**
 * 视觉直读：把截图直接交给多模态模型识别成结构化对话。
 *
 * 相比本地 tesseract，视觉模型能理解聊天气泡布局、深色模式、头像与昵称，
 * 对 12-14px 的中文小字识别质量高得多。这是首选的识图路径。
 */
async function visionParse(
  imagesBase64: string[],
): Promise<{ dialog: ParsedDialog; mock: boolean } | null> {
  // visionJSON 一次只带一张图，多图时逐张识别后合并，避免超出上下文
  const perImage: string[] = [];
  /** 视觉识别失败、已用 OCR 补上的张数 */
  let ocrFallbackCount = 0;

  for (let i = 0; i < imagesBase64.length; i++) {
    const { data, mock } = await visionJSON<Record<string, unknown>>({
      label: `analysis/vision ${i + 1}/${imagesBase64.length}`,
      system: '你是聊天截图识别器。你会看到一张聊天界面截图，请把其中的每条消息准确转录出来。只输出 JSON。',
      user: `这是第 ${i + 1} 张（共 ${imagesBase64.length} 张，按时间顺序）聊天截图。请逐条转录，严格输出 JSON：
{
  "userAlias": "我方（右侧气泡）的昵称/备注名，看不到则填 我方",
  "rivalAlias": "对方（左侧气泡）的昵称/备注名，看不到则填 对方",
  "turns": [
    { "speaker": "user|rival|unknown", "text": "消息原文（不要改写、不要润色）", "timeHint": "该消息附近可见的时间，无则空字符串", "isMedia": false }
  ]
}
要求：
1. 严格按截图中从上到下的顺序转录，不要遗漏、不要编造；
2. 右侧气泡是我方（user），左侧气泡是对方（rival），系统提示/居中文字用 unknown；
3. 图片、表情包、语音用 isMedia=true，text 写简短说明（如 "[表情包]"、"[语音]"）；
4. 输入框、电量、状态栏、导航栏等界面元素不要转录；
5. 文字按截图原样保留，即使有错别字也不要纠正；
6. 只输出 JSON。`,
      imageBase64: imagesBase64[i],
      temperature: 0.1,
      maxTokens: 3000,
      mock: null,
    });

    // 某一张失败（内容审核拦截 / 截断 / 超时等）：单独用 OCR 补这一张，
    // 不再让整批都放弃视觉结果回落到 OCR。
    if (mock || !data) {
      ocrFallbackCount++;
      let text = '';
      try {
        text = await ocrImage(imagesBase64[i]);
      } catch (error) {
        console.error(`[analysis] vision image ${i + 1} 失败且 OCR 兜底也失败:`, errorMessage(error));
      }
      perImage.push(`【截图 ${i + 1}】OCR 识别结果：\n${text || '（未能识别该截图）'}`);
      console.warn(`[analysis] vision image ${i + 1}/${imagesBase64.length}: 视觉失败，已用 OCR 补位（${text.length} 字）`);
      continue;
    }

    const turns = Array.isArray(data.turns)
      ? data.turns.map(normalizeTurn).filter(t => t.text)
      : [];
    perImage.push(
      `【截图 ${i + 1}】我方=${String(data.userAlias ?? '我方')} 对方=${String(data.rivalAlias ?? '对方')}\n` +
      turns.map(t => `[${t.speaker}] ${t.text}${t.timeHint ? ` (${t.timeHint})` : ''}`).join('\n'),
    );
    console.log(`[analysis] vision image ${i + 1}/${imagesBase64.length}: ${turns.length} turns`);
  }

  // 全部都是 OCR 补位的：不必再让 LLM 合并，直接交给外层 OCR 结构化
  if (ocrFallbackCount >= imagesBase64.length) {
    console.warn('[analysis] 所有截图视觉识别均失败，整体回落到 OCR 结构化');
    return null;
  }

  const combined = perImage.join('\n\n');

  // 多图时再做一次合并去重（衔接处常有重复消息）
  const { data, mock } = await chatJSON<Record<string, unknown>>({
    label: 'analysis/vision-merge',
    system: '你是对话合并器。输入是多张按时间顺序排列的聊天截图转录结果，可能有重复消息。只输出 JSON。',
    user: `以下是 ${imagesBase64.length} 张截图的转录（按时间顺序）：
${combined}

请合并为一份完整对话，严格输出 JSON：
{
  "userAlias": "我方备注名",
  "rivalAlias": "对方备注名",
  "turns": [ { "speaker": "user|rival|unknown", "text": "消息原文", "timeHint": "", "isMedia": false } ]
}
要求：
1. 按时间顺序合并；相邻截图衔接处的重复消息只保留一次；
2. 不要改写任何消息文字；
3. 只输出 JSON。`,
    temperature: 0.1,
    maxTokens: 3000,
    mock: null,
  });

  if (mock || !data) return null;

  const turns = Array.isArray(data.turns) ? data.turns.map(normalizeTurn).filter(t => t.text) : [];
  if (turns.length === 0) return null;

  return {
    dialog: {
      userAlias: String(data.userAlias ?? '我方'),
      rivalAlias: String(data.rivalAlias ?? '对方'),
      rawText: combined,
      sourceImageCount: imagesBase64.length,
      turns,
    },
    mock: false,
  };
}

export async function parseScreenshots(
  imagesBase64: string[],
): Promise<{ dialog: ParsedDialog; mock: boolean }> {
  if (imagesBase64.length === 0) {
    throw new Error('请至少上传一张截图');
  }

  if (MOCK_MODE) {
    console.log(`[mock-llm] analysis/parser: skipped (OCR+vision), ${imagesBase64.length} image(s)`);
    return { dialog: { ...MOCK_DIALOG, sourceImageCount: imagesBase64.length }, mock: true };
  }

  // ── 首选：多模态模型直接读图 ──
  // 配置了视觉模型时质量远高于本地 OCR；失败则无缝回落到 OCR，不影响可用性。
  try {
    const vision = await visionParse(imagesBase64);
    if (vision) {
      console.log('[analysis] 识图路径：视觉模型');
      return vision;
    }
    console.warn('[analysis] 视觉识图不可用，回落到本地 OCR');
  } catch (error) {
    console.error('[analysis] 视觉识图异常，回落到本地 OCR:', errorMessage(error));
  }

  // ── 兜底：逐图本地 OCR ──
  const ocrBlocks: string[] = [];
  for (let i = 0; i < imagesBase64.length; i++) {
    try {
      const text = await ocrImage(imagesBase64[i]);
      ocrBlocks.push(text);
      console.log(`[analysis] OCR image ${i + 1}/${imagesBase64.length}: ${text.length} chars`);
    } catch (error) {
      console.error(`[analysis] OCR image ${i + 1} failed:`, errorMessage(error));
      ocrBlocks.push('');
    }
  }

  const combined = ocrBlocks
    .map((t, i) => `【截图 ${i + 1}】\n${t}`)
    .join('\n\n')
    .trim();

  if (!combined.replace(/【截图 \d+】/g, '').trim()) {
    throw new Error('未能从截图中识别到文字，请换更清晰的截图');
  }

  // 2. LLM 结构化（多图合并 + 去重衔接处重叠消息）
  const { data, mock } = await chatJSON<Record<string, unknown>>({
    label: 'analysis/parser',
    system: '你是聊天截图解析器。输入是多张截图的 OCR 文本（可能有错字、噪声、时间戳行）。只输出 JSON。',
    user: `以下是 ${imagesBase64.length} 张聊天截图的 OCR 文本（按时间顺序排列）：
${combined}

请还原为完整对话，严格按以下 JSON 输出：
{
  "userAlias": "我方（右侧气泡）的备注名，OCR 中通常靠右或带昵称",
  "rivalAlias": "对方（左侧气泡）的备注名",
  "turns": [ { "speaker": "user|rival|unknown", "text": "消息文本", "timeHint": "可见时间提示，无则空字符串", "isMedia": false } ]
}
要求：
1. 按时间顺序合并所有截图的消息；相邻截图衔接处如有重复消息（同一句话出现两次），只保留一次；
2. 每条消息一条；图片/表情包用 isMedia=true 且 text 简述（如 "[表情包]"）；
3. OCR 噪声行（电量、时间栏、输入法候选词）请剔除；
4. 无法判定说话人的用 unknown；
5. 只输出 JSON。`,
    temperature: 0.1,
    maxTokens: 2500,
    mock: null,
  });

  if (mock || !data) {
    // LLM 不可用：启发式降级
    console.warn('[analysis] LLM 结构化失败，使用启发式降级');
    return { dialog: heuristicDialog(ocrBlocks), mock: true };
  }

  const turns = Array.isArray(data?.turns) ? data.turns.map(normalizeTurn).filter(t => t.text) : [];
  if (turns.length === 0) {
    return { dialog: heuristicDialog(ocrBlocks), mock: true };
  }

  const dialog: ParsedDialog = {
    userAlias: String(data?.userAlias ?? '我方'),
    rivalAlias: String(data?.rivalAlias ?? '对方'),
    rawText: combined,
    sourceImageCount: imagesBase64.length,
    turns,
  };
  return { dialog, mock: false };
}
