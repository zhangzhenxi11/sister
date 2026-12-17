/**
 * 语义分块：把一份多模态资料提取出的长文本切成可检索的 chunk。
 *
 * 设计要点：
 * - 按段落/句子边界切，不硬切词；优先在最近的一个句子结束符处断开；
 * - 目标长度 ~600 字、重叠 ~80 字，避免上下文的语义断层；
 * - 每个 chunk 带序号与标题信息，供向量 payload 溯源。
 */

export interface TextChunk {
  /** chunk 文本 */
  text: string;
  /** 在资料内的序号（从 0 开始） */
  index: number;
  /** 字符起止位置（便于定位原文） */
  start: number;
  end: number;
}

export interface ChunkOptions {
  /** 单块目标字数上限 */
  maxLength?: number;
  /** 块间重叠字数 */
  overlap?: number;
}

const DEFAULT_MAX = 600;
const DEFAULT_OVERLAP = 80;

/** 句子/段落边界：中文与英文常见结束符、换行 */
const BREAK_RE = /[。！？!?；;\n]|\.(?=\s|$)/;

/** 归一化空白：保留单个换行作为段落分隔，其余空白压成单空格 */
export function normalizeText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .trim();
}

/** 在 [minPos, maxPos] 范围内找最后一个句子/段落边界位置（返回边界之后的下标） */
function findBreak(text: string, start: number, maxEnd: number, minEnd: number): number {
  const window = text.slice(start, maxEnd);
  let last = -1;
  let m: RegExpExecArray | null;
  const re = new RegExp(BREAK_RE.source, 'g');
  while ((m = re.exec(window)) !== null) {
    if (start + m.index + 1 >= minEnd) last = m.index + 1;
  }
  return last === -1 ? -1 : start + last;
}

/**
 * 将文本切分为 chunk。
 * 短文本（<= maxLength）直接返回单块。
 */
export function chunkText(raw: string, options?: ChunkOptions): TextChunk[] {
  const text = normalizeText(raw);
  if (!text) return [];

  const maxLength = options?.maxLength ?? DEFAULT_MAX;
  const overlap = options?.overlap ?? DEFAULT_OVERLAP;

  if (text.length <= maxLength) {
    return [{ text, index: 0, start: 0, end: text.length }];
  }

  const chunks: TextChunk[] = [];
  let cursor = 0;
  let index = 0;

  while (cursor < text.length) {
    const hardEnd = Math.min(cursor + maxLength, text.length);
    let end = hardEnd;

    if (hardEnd < text.length) {
      // 只在后半段找边界，避免切出过短的块
      const minEnd = cursor + Math.floor(maxLength * 0.5);
      const boundary = findBreak(text, cursor, hardEnd, minEnd);
      if (boundary !== -1) end = boundary;
    }

    const piece = text.slice(cursor, end).trim();
    if (piece.length > 0) {
      chunks.push({ text: piece, index, start: cursor, end });
      index += 1;
    }

    if (end >= text.length) break;

    // 下一块起点回退 overlap 个字符，并尽量对齐到空白/换行处，避免从词中间截断
    let next = Math.max(end - overlap, cursor + 1);
    if (overlap > 0 && next < end) {
      const prevBreak = text.lastIndexOf('\n', next);
      if (prevBreak > cursor && end - prevBreak <= overlap * 2) {
        next = prevBreak + 1;
      }
    }
    cursor = next;
  }

  return chunks;
}
