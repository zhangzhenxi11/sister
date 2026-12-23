/**
 * 聊天导出文件解析器（人设导入）
 *
 * 支持 MemoTrace（留痕）导出的三种格式：
 *  - HTML：内嵌 `const chatMessages = [...]` 消息 JSON，括号匹配提取（最完整，含时间/发送人/类型）
 *  - XLSX：消息表头 [消息ID, 类型, 发送人, 时间, 内容, ...]
 *  - DOCX：mammoth 提取正文
 * 通用 HTML 兜底：去 script/style 后剥标签转纯文本。
 *
 * 所有解析器统一产出「对话转写文本」，供分块向量化与人格生成使用。
 */
import fs from 'fs';
import path from 'path';

/** 微信消息类型 → 占位符（与 MemoTrace MessageType 对齐） */
const MSG_TYPE_LABELS: Record<string, string> = {
  '1': '', // 文本（直接用 text 字段）
  '3': '[图片]',
  '34': '[语音]',
  '42': '[名片]',
  '43': '[视频]',
  '47': '[表情包]',
  '48': '[位置]',
  '49': '[链接/文件]',
  '57': '[引用]',
  '64': '[转账]',
  '10000': '[系统消息]',
};

export interface MemoMessage {
  type?: string;
  /** Python 导出为 int 0/1；兼容 bool/字符串 */
  is_send?: number | boolean | string;
  timestamp?: number;
  display_name?: string;
  text?: string;
  xml_dict?: Record<string, unknown>;
}

/** is_send 兼容判定：1 / true / "1" / "true" 都视为我方 */
export function isSelfMessage(m: MemoMessage): boolean {
  const v = m.is_send;
  return v === 1 || v === true || v === '1' || v === 'true';
}

function formatTime(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return '';
  const d = new Date(ts * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 从 startIndex 处的 '[' 开始做括号匹配，返回完整 JSON 数组文本（字符串安全） */
function extractJsonArray(src: string, startIndex: number): string | null {
  if (src[startIndex] !== '[') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIndex; i < src.length; i++) {
    const ch = src[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return src.slice(startIndex, i + 1);
    }
  }
  return null;
}

/** MemoTrace 消息 JSON → 单行转写 */
function memoMessageToLine(m: MemoMessage): string | null {
  const time = formatTime(m.timestamp);
  const sender = isSelfMessage(m) ? '我' : (m.display_name || '对方');
  const type = String(m.type ?? '1');

  let body: string;
  if (type === '1') {
    body = (m.text || '').trim();
  } else if (type === '49') {
    // appmsg：尝试取标题，退化为占位符
    const appmsg = (m.xml_dict as any)?.appmsg;
    const title = typeof appmsg?.title === 'string' ? appmsg.title : '';
    body = title ? `[链接/文件] ${title}` : '[链接/文件]';
  } else {
    body = MSG_TYPE_LABELS[type] ?? `[类型${type}]`;
  }
  if (!body) return null;
  return time ? `[${time}] ${sender}: ${body}` : `${sender}: ${body}`;
}

/** 提取 MemoTrace HTML 内嵌消息 JSON；非 MemoTrace 返回 null */
function extractMemoTraceMessages(html: string): MemoMessage[] | null {
  const marker = 'chatMessages';
  const idx = html.indexOf(marker);
  if (idx === -1) return null;
  const bracketIdx = html.indexOf('[', idx + marker.length);
  if (bracketIdx === -1) return null;
  const jsonText = extractJsonArray(html, bracketIdx);
  if (!jsonText) return null;
  try {
    const arr = JSON.parse(jsonText);
    if (Array.isArray(arr) && arr.length > 0 && typeof arr[0] === 'object' && 'is_send' in arr[0]) {
      return arr as MemoMessage[];
    }
  } catch {
    /* 落入兜底 */
  }
  return null;
}

/** 结构化提取 MemoTrace HTML 消息（供人设语料等需要说话人归属的场景） */
export function parseMemoTraceHtml(filePath: string): MemoMessage[] | null {
  let html: string;
  try {
    html = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
  return extractMemoTraceMessages(html);
}

/** 通用 HTML → 纯文本（非 MemoTrace 时的兜底） */
function htmlToPlainText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface ChatImportResult {
  /** 转写后的对话/正文文本 */
  text: string;
  /** 解析来源标记（写入 metadata 便于排查） */
  source: 'memotrace-html' | 'html-fallback' | 'xlsx' | 'docx';
  /** 消息条数（仅对话类来源有） */
  messageCount?: number;
}

/** HTML 导入：MemoTrace 优先，通用剥标签兜底 */
export function importHtml(filePath: string): ChatImportResult {
  const html = fs.readFileSync(filePath, 'utf-8');
  const messages = extractMemoTraceMessages(html);
  if (messages) {
    const lines = messages.map(memoMessageToLine).filter((l): l is string => !!l);
    if (lines.length > 0) {
      return { text: lines.join('\n'), source: 'memotrace-html', messageCount: lines.length };
    }
  }
  return { text: htmlToPlainText(html), source: 'html-fallback' };
}

/** XLSX 导入：识别 MemoTrace 消息表头，逐行转写；否则整表转文本 */
export async function importXlsx(filePath: string): Promise<ChatImportResult> {
  // xlsx 为 CJS 包：ESM 动态导入时实体在 default 上
  const mod: any = await import('xlsx');
  const XLSX = mod.default ?? mod;
  const wb = XLSX.readFile(filePath);
  const sections: string[] = [];
  let messageCount = 0;

  for (const sheetName of wb.SheetNames) {
    const rows: unknown[][] = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, defval: '' });
    if (rows.length === 0) continue;
    const header = rows[0].map(String);
    const colTime = header.indexOf('时间');
    const colSender = header.indexOf('发送人');
    const colContent = header.indexOf('内容');
    const colType = header.indexOf('类型');
    const isMemoSheet = colTime !== -1 && colSender !== -1 && colContent !== -1;

    const lines: string[] = [];
    for (const row of rows.slice(1)) {
      const cells = row.map(c => String(c ?? '').trim());
      if (cells.every(c => !c)) continue;
      if (isMemoSheet) {
        const content = cells[colContent];
        const typeName = colType !== -1 ? cells[colType] : '';
        const body = content || (typeName && typeName !== '文本' ? `[${typeName}]` : '');
        if (!body) continue;
        lines.push(`[${cells[colTime]}] ${cells[colSender]}: ${body}`);
        messageCount++;
      } else {
        lines.push(cells.filter(Boolean).join(' | '));
      }
    }
    if (lines.length > 0) {
      sections.push(wb.SheetNames.length > 1 ? `【${sheetName}】\n${lines.join('\n')}` : lines.join('\n'));
    }
  }
  return { text: sections.join('\n\n'), source: 'xlsx', messageCount: messageCount || undefined };
}

/** DOCX 导入：mammoth 提取正文 */
export async function importDocx(filePath: string): Promise<ChatImportResult> {
  const mammoth = await import('mammoth');
  const result = await mammoth.extractRawText({ path: filePath });
  return { text: result.value.trim(), source: 'docx' };
}

export type ChatImportExt = 'html' | 'xlsx' | 'docx';

export function detectImportExt(filePath: string): ChatImportExt | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.xlsx' || ext === '.xls') return 'xlsx';
  if (ext === '.docx') return 'docx';
  return null;
}

export async function importChatFile(filePath: string, kind: ChatImportExt): Promise<ChatImportResult> {
  switch (kind) {
    case 'html':
      return importHtml(filePath);
    case 'xlsx':
      return importXlsx(filePath);
    case 'docx':
      return importDocx(filePath);
  }
}
