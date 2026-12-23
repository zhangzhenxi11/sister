/**
 * 人设语料文件导入（多格式）。
 *
 * 与 learn 模块的 chatImport 目标不同：
 *  - chatImport：产出完整对话转写（双方都在），供复盘/检索
 *  - 本模块：只抽取「我方发言」入语料池，必须可靠判定"哪句是我说的"
 *
 * 各格式的"我方"判定依据：
 *  - MemoTrace HTML  → is_send 字段（确定性，最可靠）
 *  - MemoTrace DOCX  → 消息表格双格布局：内容在左格=我方，右格=对方
 *  - MemoTrace XLSX  → 发送人列 + 文件名（=对方备注名）排除法 / 用户指定昵称
 *  - MemoTrace TXT   → 「时间 昵称\n内容」双行条目 + 同上排除法
 *  - CSV / 其他文本  → chatFileParser（is_sender 列 / 昵称指定）
 */
import fs from 'fs';
import path from 'path';
import { isSelfMessage, parseMemoTraceHtml } from '../parsers/chatImport.js';
import { parseChatFile, type ParsedChatFile } from './chatFileParser.js';

export interface SelfFileImportResult extends ParsedChatFile {
  /** 识别到的本人昵称（is_send 类确定性格式没有名字时为空） */
  selfName?: string;
  /** 无法判定本人时的引导提示 */
  needsNickname?: boolean;
}

/** 昵称归一化比较（去空格、忽略大小写） */
function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * 确定本人昵称：
 *  1. 用户显式指定本人昵称（最可靠）
 *  2. 用户显式指定**对方昵称** → 排除法（TA 不是我，剩下的是我）
 *  3. 文件名 = 对方备注名（MemoTrace 命名惯例）→ 排除法
 *  4. 字面「我/自己/本人」
 */
function resolveSelfName(
  speakers: string[],
  selfNickname: string | undefined,
  filenameStem: string,
  rivalNickname?: string,
): string | null {
  if (selfNickname?.trim()) {
    const target = selfNickname.trim();
    const hit = speakers.find(s => sameName(s, target) || s.includes(target) || target.includes(s));
    return hit ?? target; // 指定了就用，即使文件中未出现（容忍备注差异）
  }
  if (rivalNickname?.trim()) {
    const rival = rivalNickname.trim();
    const notRival = speakers.filter(s => !sameName(s, rival) && !s.includes(rival) && !rival.includes(s));
    if (notRival.length === 1 && speakers.length > notRival.length) {
      return notRival[0];
    }
  }
  const stem = filenameStem.trim();
  const literal = speakers.find(s => /^(我|自己|本人)$/.test(s));
  if (literal) return literal;
  if (stem) {
    const notRival = speakers.filter(s => !sameName(s, stem) && !s.includes(stem) && !stem.includes(s));
    if (notRival.length === 1 && speakers.length - notRival.length >= 1) {
      return notRival[0];
    }
  }
  return null;
}

/** 过滤非文本消息内容（图片/语音等占位不代表说话风格） */
function isStyleText(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return !/^\[(图片|语音|视频|表情|动画表情|文件|位置|名片|转账|链接\/文件|系统消息|类型\d+)\]/.test(t);
}

/* ---------------- MemoTrace HTML（is_send 优先，昵称排除兜底） ---------------- */

function importMemoHtml(
  filePath: string,
  filenameStem: string,
  selfNickname?: string,
  rivalNickname?: string,
): SelfFileImportResult | null {
  const messages = parseMemoTraceHtml(filePath);
  if (!messages) return null;

  const textMsgs = messages.filter(m => {
    if (String(m.type ?? '1') !== '1') return false;
    return !!(m.text || '').trim();
  });

  // is_send 可靠性检测：全同值（全 0 或全 1）说明该字段不可信
  const selfFlags = textMsgs.map(isSelfMessage);
  const hasSelf = selfFlags.some(Boolean);
  const hasRival = selfFlags.some(f => !f);
  const isSendReliable = hasSelf && hasRival;

  const userTurns: string[] = [];
  let rivalCount = 0;
  let unknownCount = 0;

  if (isSendReliable) {
    // 首选：is_send 确定性判定
    for (const m of textMsgs) {
      if (isSelfMessage(m)) {
        userTurns.push((m.text || '').trim());
      } else {
        rivalCount++;
      }
    }
    return { userTurns, rivalCount, unknownCount, totalCount: textMsgs.length, format: 'memotrace-html' };
  }

  // 降级：is_send 不可信 → 按 display_name + 昵称/文件名排除法
  const speakers = Array.from(new Set(textMsgs.map(m => (m.display_name || '').trim()).filter(Boolean)));
  const selfName = resolveSelfName(speakers, selfNickname, filenameStem, rivalNickname);
  console.warn(
    `[self-import] HTML 的 is_send 字段不可信（全 ${hasSelf ? '1' : '0'}），` +
    `降级为昵称排除法：speakers=${speakers.join('/')} self=${selfName ?? '未判定'}`,
  );
  for (const m of textMsgs) {
    const name = (m.display_name || '').trim();
    if (!selfName) {
      unknownCount++;
    } else if (sameName(name, selfName)) {
      userTurns.push((m.text || '').trim());
    } else {
      rivalCount++;
    }
  }
  return {
    userTurns,
    rivalCount,
    unknownCount,
    totalCount: textMsgs.length,
    format: 'memotrace-html',
    selfName: selfName ?? undefined,
    needsNickname: !selfName,
  };
}

/* ---------------- MemoTrace DOCX（表格左右格 = 我方/对方） ---------------- */

function stripHtml(html: string): string {
  return html
    .replace(/<img[^>]*>/g, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

async function importMemoDocx(filePath: string): Promise<SelfFileImportResult> {
  const mammoth = await import('mammoth');
  const { value: html } = await mammoth.convertToHtml({ path: filePath });

  const userTurns: string[] = [];
  let rivalCount = 0;
  let total = 0;

  // 每个消息表：1×2 双格。is_send=1 → 内容在左格；is_send=0 → 内容在右格
  const tableRe = /<table[\s\S]*?<\/table>/g;
  const rowRe = /<tr[\s\S]*?<\/tr>/g;
  const cellRe = /<td[^>]*>([\s\S]*?)<\/td>/g;
  const tables = html.match(tableRe) ?? [];

  for (const table of tables) {
    const rows = table.match(rowRe) ?? [];
    for (const row of rows) {
      const cells: string[] = [];
      cellRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = cellRe.exec(row)) !== null) {
        cells.push(m[1]);
      }
      if (cells.length !== 2) continue;
      const left = stripHtml(cells[0]);
      const right = stripHtml(cells[1]);
      const leftHasImg = /<img/.test(cells[0]);
      const rightHasImg = /<img/.test(cells[1]);

      // 我方：内容在左格（右格是头像/空）；对方：内容在右格（左格是头像/空）
      if (left && !leftHasImg && (rightHasImg || !right)) {
        if (isStyleText(left)) {
          userTurns.push(left);
          total++;
        }
      } else if (right && !rightHasImg && (leftHasImg || !left)) {
        if (isStyleText(right)) {
          rivalCount++;
          total++;
        }
      }
    }
  }

  return {
    userTurns,
    rivalCount,
    unknownCount: 0,
    totalCount: total,
    format: 'memotrace-docx',
  };
}

/* ---------------- 发送人列 + 排除法（XLSX/CSV 共用） ---------------- */

function resolveBySenderColumn(
  records: { sender: string; text: string }[],
  filenameStem: string,
  selfNickname: string | undefined,
  format: string,
  rivalNickname?: string,
): SelfFileImportResult {
  const speakers = Array.from(new Set(records.map(r => r.sender)));
  const selfName = resolveSelfName(speakers, selfNickname, filenameStem, rivalNickname);

  const userTurns: string[] = [];
  let rivalCount = 0;
  let unknownCount = 0;
  for (const r of records) {
    if (!selfName) unknownCount++;
    else if (sameName(r.sender, selfName)) userTurns.push(r.text);
    else rivalCount++;
  }

  return {
    userTurns,
    rivalCount,
    unknownCount,
    totalCount: records.length,
    format,
    selfName: selfName ?? undefined,
    needsNickname: !selfName,
  };
}

/* ---------------- MemoTrace XLSX（发送人列 + 排除法） ---------------- */

async function importMemoXlsx(
  filePath: string,
  filenameStem: string,
  selfNickname?: string,
  rivalNickname?: string,
): Promise<SelfFileImportResult> {
  const mod: any = await import('xlsx');
  const XLSX = mod.default ?? mod;
  const wb = XLSX.readFile(filePath);
  const sheet = wb.Sheets['聊天记录'] ?? wb.Sheets[wb.SheetNames[0]];
  const rows: unknown[][] = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  if (rows.length < 2) {
    return { userTurns: [], rivalCount: 0, unknownCount: 0, totalCount: 0, format: 'memotrace-xlsx' };
  }

  const header = rows[0].map(String);
  const colSender = header.indexOf('发送人');
  const colContent = header.indexOf('内容');
  const colType = header.indexOf('类型');
  if (colSender === -1 || colContent === -1) {
    return { userTurns: [], rivalCount: 0, unknownCount: 0, totalCount: 0, format: 'memotrace-xlsx' };
  }

  const records: { sender: string; text: string }[] = [];
  for (const row of rows.slice(1)) {
    const sender = String(row[colSender] ?? '').trim();
    const text = String(row[colContent] ?? '').trim();
    const typeName = colType !== -1 ? String(row[colType] ?? '').trim() : '';
    if (!sender || !text) continue;
    if (typeName && typeName !== '文本' && typeName !== '文本消息') continue;
    if (!isStyleText(text)) continue;
    records.push({ sender, text });
  }

  return resolveBySenderColumn(records, filenameStem, selfNickname, 'memotrace-xlsx', rivalNickname);
}

/* ---------------- MemoTrace CSV（中文表头，与 XLSX 同构） ---------------- */

function importMemoCsv(
  content: string,
  filenameStem: string,
  selfNickname?: string,
  rivalNickname?: string,
): SelfFileImportResult | null {
  // BOM 兼容（MemoTrace CSV 用 utf-8-sig 写入）
  const text = content.replace(/^﻿/, '');
  const lines = text.split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) return null;
  const header = lines[0].split(',').map(h => h.trim().replace(/^"|"$/g, ''));
  const colSender = header.indexOf('发送人');
  const colContent = header.indexOf('内容');
  const colType = header.indexOf('类型');
  if (colSender === -1 || colContent === -1) return null; // 非 MemoTrace CSV，交旧解析器

  const records: { sender: string; text: string }[] = [];
  for (const line of lines.slice(1)) {
    const cols = line.split(',').map(c => c.trim().replace(/^"|"$/g, ''));
    const sender = (cols[colSender] ?? '').trim();
    const body = (cols[colContent] ?? '').trim();
    const typeName = colType !== -1 ? (cols[colType] ?? '').trim() : '';
    if (!sender || !body) continue;
    if (typeName && typeName !== '文本' && typeName !== '文本消息') continue;
    if (!isStyleText(body)) continue;
    records.push({ sender, text: body });
  }
  if (records.length === 0) return null;

  return resolveBySenderColumn(records, filenameStem, selfNickname, 'memotrace-csv', rivalNickname);
}

/* ---------------- MemoTrace TXT / MD（双行条目 + 排除法） ---------------- */

function importMemoTxt(
  content: string,
  filenameStem: string,
  selfNickname?: string,
  rivalNickname?: string,
): SelfFileImportResult | null {
  // 条目：「时间 昵称\n内容」，空行分隔（MemoTrace TXT 导出格式）
  const entries = content.split(/\n{2,}/).map(e => e.trim()).filter(Boolean);
  const headerRe = /^(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?)\s+(.+)$/;

  const records: { sender: string; text: string }[] = [];
  for (const entry of entries) {
    const lines = entry.split('\n');
    const hm = lines[0].match(headerRe);
    if (!hm) continue;
    const sender = hm[2].trim();
    const text = lines.slice(1).join('\n').trim();
    if (!sender || !text || !isStyleText(text)) continue;
    records.push({ sender, text });
  }
  // 少于 3 条说明不是 MemoTrace TXT 格式，交给其他解析器
  if (records.length < 3) return null;

  const speakers = Array.from(new Set(records.map(r => r.sender)));
  const selfName = resolveSelfName(speakers, selfNickname, filenameStem, rivalNickname);

  const userTurns: string[] = [];
  let rivalCount = 0;
  let unknownCount = 0;
  for (const r of records) {
    if (!selfName) unknownCount++;
    else if (sameName(r.sender, selfName)) userTurns.push(r.text);
    else rivalCount++;
  }

  return {
    userTurns,
    rivalCount,
    unknownCount,
    totalCount: records.length,
    format: 'memotrace-txt',
    selfName: selfName ?? undefined,
    needsNickname: !selfName,
  };
}

/* ---------------- 统一入口 ---------------- */

export async function importSelfChatFile(
  filePath: string,
  originalName: string,
  selfNickname?: string,
  rivalNickname?: string,
): Promise<SelfFileImportResult> {
  const ext = path.extname(originalName).toLowerCase();
  const stem = path.basename(originalName, path.extname(originalName));

  switch (ext) {
    case '.html':
    case '.htm': {
      const memo = importMemoHtml(filePath, stem, selfNickname, rivalNickname);
      if (memo) return memo;
      // 通用 HTML：剥标签后按文本处理（无法保证说话人判定）
      const text = fs.readFileSync(filePath, 'utf-8');
      const parsed = parseChatFile(originalName, text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, '\n'), selfNickname);
      return { ...parsed, needsNickname: parsed.userTurns.length === 0 && parsed.totalCount > 0 };
    }
    case '.docx':
      return importMemoDocx(filePath);
    case '.xlsx':
    case '.xls':
      return importMemoXlsx(filePath, stem, selfNickname, rivalNickname);
    case '.txt':
    case '.md':
    case '.markdown': {
      const content = fs.readFileSync(filePath, 'utf-8');
      const memo = importMemoTxt(content, stem, selfNickname, rivalNickname);
      if (memo) return memo;
      const parsed = parseChatFile(originalName, content, selfNickname);
      return { ...parsed, needsNickname: parsed.userTurns.length === 0 && parsed.totalCount > 0 };
    }
    case '.csv': {
      const content = fs.readFileSync(filePath, 'utf-8');
      const memo = importMemoCsv(content, stem, selfNickname, rivalNickname);
      if (memo) return memo;
      const parsed = parseChatFile(originalName, content, selfNickname);
      return { ...parsed, needsNickname: parsed.userTurns.length === 0 && parsed.totalCount > 0 };
    }
    default: {
      const content = fs.readFileSync(filePath, 'utf-8');
      const parsed = parseChatFile(originalName, content, selfNickname);
      return { ...parsed, needsNickname: parsed.userTurns.length === 0 && parsed.totalCount > 0 };
    }
  }
}
