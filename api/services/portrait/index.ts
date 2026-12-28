/**
 * 人物面貌刻画（TA 的画像）
 *
 * 从聊天导出文件中提取【对方】的发言，按五个维度采样送 LLM 推断：
 *   思维逻辑 / 心理特征 / 三观情感观 / 性格 / 处世态度
 *
 * 硬性机制（产品边界 #2 #3）：
 *  1. 每条推断必须附 1-3 条原句证据，无证据不出结论；
 *  2. 候选一律 pending，用户逐条确认后才写入聊天上下文；
 *  3. 画像只用于"理解与沟通"，不生成操控/打压对方的策略。
 *
 * 对方消息识别（按格式可靠性分级）：
 *  - HTML：is_send 双值可信时直接用；全同值（如用户真实案例全 0）降级昵称匹配
 *  - XLSX/CSV：发送人列 + 人物名/文件名匹配
 *  - DOCX：消息表双格布局（内容右格=对方）
 *  - TXT/MD：MemoTrace 双行条目 + 昵称匹配
 */
import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { isSelfMessage, parseMemoTraceHtml } from '../parsers/chatImport.js';
import { chatJSON, getModel } from '../analysis/llm.js';

/* ==================== 类型 ==================== */

export type PortraitDimension = '思维逻辑' | '心理特征' | '三观情感观' | '性格' | '处世态度';

export interface PortraitItem {
  id: string;
  dimension: PortraitDimension;
  /** 推断内容（一句话结论 + 简短展开） */
  content: string;
  /** 原句证据（1-3 条） */
  evidence: string[];
  confidence: 'high' | 'medium' | 'low';
  status: 'pending' | 'confirmed' | 'rejected';
  createdAt: Date;
}

export interface PortraitDoc {
  personId: string;
  userId: string;
  items: PortraitItem[];
  updatedAt: Date;
}

/* ==================== 持久化（data/portraits.json） ==================== */

const dataDir = path.join(process.cwd(), 'data');
const portraitsFile = path.join(dataDir, 'portraits.json');
let cache: PortraitDoc[] | null = null;

function loadAll(): PortraitDoc[] {
  if (cache === null) {
    try {
      cache = fs.existsSync(portraitsFile)
        ? (JSON.parse(fs.readFileSync(portraitsFile, 'utf-8')) as PortraitDoc[])
        : [];
    } catch {
      cache = [];
    }
  }
  return cache;
}

function saveAll(): void {
  try {
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(portraitsFile, JSON.stringify(cache, null, 2));
  } catch (error) {
    console.error('Failed to save portraits:', error);
  }
}

export function getPortrait(personId: string): PortraitDoc | null {
  return loadAll().find(p => p.personId === personId) ?? null;
}

function upsertPortrait(doc: PortraitDoc): void {
  const all = loadAll();
  const idx = all.findIndex(p => p.personId === doc.personId);
  if (idx >= 0) all[idx] = doc;
  else all.push(doc);
  saveAll();
}

/** 已确认画像 → 聊天上下文文本（buildPersonContext 注入用） */
export function getConfirmedPortraitText(personId: string): string {
  const doc = getPortrait(personId);
  if (!doc) return '';
  const confirmed = doc.items.filter(i => i.status === 'confirmed');
  if (confirmed.length === 0) return '';
  const byDim = new Map<string, string[]>();
  for (const item of confirmed) {
    const list = byDim.get(item.dimension) ?? [];
    list.push(item.content);
    byDim.set(item.dimension, list);
  }
  const lines = ['深度画像（用户已确认）：'];
  for (const [dim, contents] of byDim) {
    lines.push(`【${dim}】${contents.join('；')}`);
  }
  return lines.join('\n');
}

/* ==================== 对方消息提取 ==================== */

interface RivalTurn {
  time: string;
  text: string;
}

function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** 从候选人名中确定"对方"：人物名匹配 > 文件名（=对方备注）匹配 > 双说话人排除 */
function pickRivalName(speakers: string[], rivalName: string, filenameStem: string): string | null {
  if (rivalName.trim()) {
    const hit = speakers.find(s => sameName(s, rivalName) || s.includes(rivalName) || rivalName.includes(s));
    if (hit) return hit;
  }
  const stem = filenameStem.trim();
  if (stem) {
    const hit = speakers.find(s => sameName(s, stem) || s.includes(stem) || stem.includes(s));
    if (hit) return hit;
  }
  if (speakers.length === 2) {
    const notMe = speakers.filter(s => !/^(我|自己|本人)$/.test(s));
    if (notMe.length === 1) return notMe[0];
  }
  return null;
}

/** 非文本内容占位符不计入画像语料 */
function isContentText(t: string): boolean {
  const s = t.trim();
  if (!s) return false;
  return !/^\[(图片|语音|视频|表情|动画表情|文件|位置|名片|转账|链接\/文件|系统消息|类型\d+)\]/.test(s);
}

function formatTs(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return '';
  const d = new Date(ts * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** HTML：is_send 可信时直接取；不可信（全同值）降级昵称匹配 */
function rivalFromHtml(filePath: string, rivalName: string, stem: string): RivalTurn[] | null {
  const messages = parseMemoTraceHtml(filePath);
  if (!messages) return null;
  const textMsgs = messages.filter(m => String(m.type ?? '1') === '1' && (m.text || '').trim());

  const flags = textMsgs.map(isSelfMessage);
  const reliable = flags.some(Boolean) && flags.some(f => !f);

  if (reliable) {
    return textMsgs
      .filter(m => !isSelfMessage(m))
      .map(m => ({ time: formatTs(m.timestamp), text: (m.text || '').trim() }));
  }

  const speakers = Array.from(new Set(textMsgs.map(m => (m.display_name || '').trim()).filter(Boolean)));
  const rival = pickRivalName(speakers, rivalName, stem);
  if (!rival) return [];
  return textMsgs
    .filter(m => sameName((m.display_name || '').trim(), rival))
    .map(m => ({ time: formatTs(m.timestamp), text: (m.text || '').trim() }));
}

/** XLSX：发送人列 + 人物名/文件名匹配 */
async function rivalFromXlsx(filePath: string, rivalName: string, stem: string): Promise<RivalTurn[]> {
  const mod: any = await import('xlsx');
  const XLSX = mod.default ?? mod;
  const wb = XLSX.readFile(filePath);
  const sheet = wb.Sheets['聊天记录'] ?? wb.Sheets[wb.SheetNames[0]];
  const rows: unknown[][] = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  if (rows.length < 2) return [];
  const header = rows[0].map(String);
  const colSender = header.indexOf('发送人');
  const colContent = header.indexOf('内容');
  const colTime = header.indexOf('时间');
  const colType = header.indexOf('类型');
  if (colSender === -1 || colContent === -1) return [];

  const records: { sender: string; time: string; text: string }[] = [];
  for (const row of rows.slice(1)) {
    const sender = String(row[colSender] ?? '').trim();
    const text = String(row[colContent] ?? '').trim();
    const typeName = colType !== -1 ? String(row[colType] ?? '').trim() : '';
    if (!sender || !text) continue;
    if (typeName && typeName !== '文本' && typeName !== '文本消息') continue;
    if (!isContentText(text)) continue;
    records.push({ sender, time: colTime !== -1 ? String(row[colTime] ?? '').trim() : '', text });
  }
  const rival = pickRivalName(Array.from(new Set(records.map(r => r.sender))), rivalName, stem);
  if (!rival) return [];
  return records.filter(r => sameName(r.sender, rival)).map(r => ({ time: r.time, text: r.text }));
}

/** DOCX：消息表双格布局——内容在右格 = 对方 */
async function rivalFromDocx(filePath: string): Promise<RivalTurn[]> {
  const mammoth = await import('mammoth');
  const { value: html } = await mammoth.convertToHtml({ path: filePath });
  const turns: RivalTurn[] = [];
  const tableRe = /<table[\s\S]*?<\/table>/g;
  const rowRe = /<tr[\s\S]*?<\/tr>/g;
  const cellRe = /<td[^>]*>([\s\S]*?)<\/td>/g;
  const strip = (h: string) =>
    h.replace(/<img[^>]*>/g, ' ').replace(/<[^>]*>/g, '')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();

  for (const table of html.match(tableRe) ?? []) {
    for (const row of table.match(rowRe) ?? []) {
      const cells: string[] = [];
      cellRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = cellRe.exec(row)) !== null) cells.push(m[1]);
      if (cells.length !== 2) continue;
      const left = strip(cells[0]);
      const right = strip(cells[1]);
      // 对方：内容在右格（左格是头像/空）
      if (right && !/<img/.test(cells[1]) && (/<img/.test(cells[0]) || !left)) {
        if (isContentText(right)) turns.push({ time: '', text: right });
      }
    }
  }
  return turns;
}

/** TXT/MD：MemoTrace 双行条目（时间 昵称\n内容） */
function rivalFromTxt(content: string, rivalName: string, stem: string): RivalTurn[] {
  const entries = content.split(/\n{2,}/).map(e => e.trim()).filter(Boolean);
  const headerRe = /^(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?)\s+(.+)$/;
  const records: { sender: string; time: string; text: string }[] = [];
  for (const entry of entries) {
    const lines = entry.split('\n');
    const hm = lines[0].match(headerRe);
    if (!hm) continue;
    const sender = hm[2].trim();
    const text = lines.slice(1).join('\n').trim();
    if (!sender || !text || !isContentText(text)) continue;
    records.push({ sender, time: hm[1], text });
  }
  const rival = pickRivalName(Array.from(new Set(records.map(r => r.sender))), rivalName, stem);
  if (!rival) return [];
  return records.filter(r => sameName(r.sender, rival)).map(r => ({ time: r.time, text: r.text }));
}

/** 统一入口：按扩展名提取对方消息 */
export async function extractRivalTurns(
  filePath: string,
  originalName: string,
  rivalName: string,
): Promise<RivalTurn[]> {
  const ext = path.extname(originalName).toLowerCase();
  const stem = path.basename(originalName, path.extname(originalName));
  switch (ext) {
    case '.html':
    case '.htm': {
      const r = rivalFromHtml(filePath, rivalName, stem);
      return r ?? [];
    }
    case '.xlsx':
    case '.xls':
      return rivalFromXlsx(filePath, rivalName, stem);
    case '.docx':
      return rivalFromDocx(filePath);
    default:
      return rivalFromTxt(fs.readFileSync(filePath, 'utf-8'), rivalName, stem);
  }
}

/* ==================== 五维度采样 ==================== */

const DIMENSION_KEYWORDS: Record<PortraitDimension, string[]> = {
  思维逻辑: ['因为', '所以', '然后', '计划', '打算', '觉得', '认为', '逻辑', '道理', '分析'],
  心理特征: ['没事', '随便', '算了', '担心', '害怕', '焦虑', '不安', '压力', '安全感', '想多'],
  三观情感观: ['应该', '值得', '钱', '家庭', '结婚', '未来', '孩子', '父母', '异地', '感情'],
  性格: ['哈哈', '烦', '累', '忙', '开心', '生气', '无聊', '尴尬', '笑死', '难受'],
  处世态度: ['冲突', '道歉', '拒绝', '帮忙', '借', '面子', '边界', '朋友', '同事', '领导'],
};

const DIMENSIONS = Object.keys(DIMENSION_KEYWORDS) as PortraitDimension[];

/** 每维度采样：关键词窗口（前后各 1 条）+ 无命中时取均匀抽样，每维 ≤ 24 条 */
function sampleByDimension(turns: RivalTurn[]): Map<PortraitDimension, RivalTurn[]> {
  const result = new Map<PortraitDimension, RivalTurn[]>();
  for (const dim of DIMENSIONS) {
    const keywords = DIMENSION_KEYWORDS[dim];
    const hits = new Set<number>();
    turns.forEach((t, i) => {
      if (keywords.some(k => t.text.includes(k))) {
        hits.add(i);
        if (i > 0) hits.add(i - 1);
        if (i < turns.length - 1) hits.add(i + 1);
      }
    });
    let picked = Array.from(hits).sort((a, b) => a - b);
    // 超量则均匀抽取
    if (picked.length > 24) {
      const step = picked.length / 24;
      picked = Array.from({ length: 24 }, (_, i) => picked[Math.floor(i * step)]);
    }
    // 无命中兜底：均匀抽 12 条
    if (picked.length === 0 && turns.length > 0) {
      const step = Math.max(1, Math.floor(turns.length / 12));
      picked = Array.from({ length: Math.min(12, turns.length) }, (_, i) => i * step);
    }
    result.set(dim, picked.map(i => turns[i]));
  }
  return result;
}

/* ==================== LLM 生成 ==================== */

const PORTRAIT_SYSTEM = `你是一位严谨的人物分析顾问。根据对方在聊天中的发言采样，刻画其人物面貌。

硬性要求：
1. 只输出 JSON；
2. 每条推断必须附 1-3 条原句证据（从采样原文中摘录，禁止编造）；
3. 证据不足的维度返回空数组，禁止硬凑；
4. 只描述"TA 是什么样的人"，不涉及任何操控或打压对方的建议；
5. confidence 标注：high=多条证据一致，medium=有证据但有限，low=仅初步线索。

输出 JSON 结构：
{
  "items": [
    {
      "dimension": "思维逻辑|心理特征|三观情感观|性格|处世态度",
      "content": "推断结论（1-2 句）",
      "evidence": ["原句1", "原句2"],
      "confidence": "high|medium|low"
    }
  ]
}`;

interface PortraitLLMItem {
  dimension: string;
  content: string;
  evidence: string[];
  confidence: string;
}

const PORTRAIT_MOCK: { items: PortraitLLMItem[] } = {
  items: [
    { dimension: '性格', content: '表达简短直接，情绪外露度低，偏内向克制。', evidence: ['嗯', '好呀，老地方见'], confidence: 'medium' },
    { dimension: '思维逻辑', content: '安排事情先给结论再给方案，目标导向。', evidence: ['带上这个装备清单，早上八点老地方见'], confidence: 'medium' },
  ],
};

export interface GenerateResult {
  doc: PortraitDoc;
  rivalTurnCount: number;
  mock: boolean;
}

export async function generatePortrait(
  personId: string,
  userId: string,
  personName: string,
  filePath: string,
  originalName: string,
): Promise<GenerateResult> {
  const turns = await extractRivalTurns(filePath, originalName, personName);
  return generatePortraitCore(personId, userId, personName, turns);
}

/**
 * 基于「已解析出的对方发言」生成画像（复盘联动用）。
 *
 * 复盘流水线已经解析过整份聊天记录（turns 里含全部发言），
 * 这里直接按「对方」筛出发言再走同一套五维度采样 + LLM 推断，
 * **不重复解析文件**（也避免复盘后原始文件已被删掉的问题）。
 *
 * @param turns 复盘解析出的全部发言（含双方）；内部按 speaker 过滤出对方
 * @param rivalName 对方名字（来自人物档案；用于从 speaker 里挑）
 */
export async function generatePortraitFromTurns(
  personId: string,
  userId: string,
  personName: string,
  turns: Array<{ speaker: string; text: string; time?: string }>,
): Promise<GenerateResult> {
  const rival = pickRivalTurns(turns, personName);
  if (rival.length < 5) {
    throw new Error(`提取到对方的有效发言过少（${rival.length} 条）。请确认这份记录是与「${personName}」的对话。`);
  }
  return generatePortraitCore(personId, userId, personName, rival);
}

/** 从复盘 turns 里挑出「对方」的发言（复用 pickRivalName 的判定：先按名字匹配，否则双人排除） */
function pickRivalTurns(
  turns: Array<{ speaker: string; text: string; time?: string }>,
  personName: string,
): RivalTurn[] {
  const textTurns = turns
    .map(t => ({ speaker: String(t.speaker || '').trim(), text: String(t.text || '').trim(), time: t.time || '' }))
    .filter(t => t.text && isContentText(t.text));
  if (textTurns.length === 0) return [];
  const speakers = Array.from(new Set(textTurns.map(t => t.speaker).filter(Boolean)));
  const rival = pickRivalName(speakers, personName, '');
  if (!rival) return [];
  return textTurns
    .filter(t => sameName(t.speaker, rival))
    .map(t => ({ time: t.time, text: t.text }));
}

/** 五维度采样 + LLM 推断 + 写入 portraits.json（generatePortrait 与复盘联动共用） */
async function generatePortraitCore(
  personId: string,
  userId: string,
  personName: string,
  turns: RivalTurn[],
): Promise<GenerateResult> {
  if (turns.length < 5) {
    throw new Error(`提取到对方的有效发言过少（${turns.length} 条）。请确认文件是与「${personName}」的对话，且文件名或人物名与对方昵称一致。`);
  }

  const sampled = sampleByDimension(turns);
  const sections: string[] = [];
  for (const dim of DIMENSIONS) {
    const list = sampled.get(dim) ?? [];
    if (list.length === 0) continue;
    sections.push(`【${dim}相关发言采样】\n${list.map(t => t.time ? `[${t.time}] ${t.text}` : t.text).join('\n')}`);
  }
  const userPrompt = `对方昵称：${personName}\n有效发言总数：${turns.length} 条\n\n${sections.join('\n\n')}`;

  const llmResult = await chatJSON<{ items: PortraitLLMItem[] }>({
    label: 'portrait-generate',
    system: PORTRAIT_SYSTEM,
    user: userPrompt,
    temperature: 0.3,
    maxTokens: 3000,
    mock: PORTRAIT_MOCK,
  });

  const now = new Date();
  const newItems: PortraitItem[] = (llmResult.data.items || [])
    .filter(i => DIMENSIONS.includes(i.dimension as PortraitDimension) && i.content && Array.isArray(i.evidence) && i.evidence.length > 0)
    .map(i => ({
      id: uuidv4(),
      dimension: i.dimension as PortraitDimension,
      content: String(i.content).trim(),
      evidence: i.evidence.map(e => String(e).trim()).filter(Boolean).slice(0, 3),
      confidence: (['high', 'medium', 'low'].includes(i.confidence) ? i.confidence : 'low') as PortraitItem['confidence'],
      status: 'pending' as const,
      createdAt: now,
    }));

  // 保留已确认/已拒绝条目，替换 pending 候选
  const existing = getPortrait(personId);
  const kept = existing ? existing.items.filter(i => i.status !== 'pending') : [];
  const doc: PortraitDoc = {
    personId,
    userId,
    items: [...kept, ...newItems],
    updatedAt: now,
  };
  upsertPortrait(doc);
  console.log(`[portrait] person=${personId} rivalTurns=${turns.length} candidates=${newItems.length} mock=${llmResult.mock}`);

  return { doc, rivalTurnCount: turns.length, mock: llmResult.mock };
}

/** 确认/拒绝候选 */
export function resolvePortraitItems(
  personId: string,
  ids: string[],
  action: 'confirm' | 'reject',
): PortraitDoc | null {
  const doc = getPortrait(personId);
  if (!doc) return null;
  const idSet = new Set(ids);
  for (const item of doc.items) {
    if (idSet.has(item.id) && item.status === 'pending') {
      item.status = action === 'confirm' ? 'confirmed' : 'rejected';
    }
  }
  doc.updatedAt = new Date();
  upsertPortrait(doc);
  return doc;
}

export { getModel };
