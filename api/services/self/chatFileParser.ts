/**
 * 聊天记录文件解析（P0-3c）
 *
 * 目标：把用户**自己导出的**聊天记录文件，解析成"我方发言"语料，
 * 用于提取说话风格。
 *
 * ⚠️ 合规边界（硬性）：
 *   本模块**只做纯文本/结构化文本的解析**——不读取任何聊天软件的
 *   数据库、不处理加密备份包、不涉及逆向工程。
 *   用户必须自行导出文件（如 QQ 消息管理器官方导出、微信"合并转发"复制粘贴）。
 *   原因：2026-01 腾讯针对"读取本地聊天数据库"类项目发起 DMCA 投诉，
 *   产品内置该能力有下架风险。
 *
 * 支持范围（先做最基础的三种）：
 *   1. 微信"合并转发"复制出来的纯文本（格式最不规范，但零门槛）
 *   2. 微信留痕（MemoTrace/WeChatMsg）导出的 CSV（带 is_sender 字段）
 *   3. 通用 TXT（每行「昵称: 内容」或「[时间] 昵称: 内容」）
 *
 * 明确不支持：PDF / HTML / Word / 加密的 .bak 备份包
 *   （排版类文件无结构化说话人字段，无法可靠区分我方/对方）
 */
import type { ChatTurn } from '../analysis/types.js';

/** 解析结果 */
export interface ParsedChatFile {
  /** 我方发言（用于风格提取） */
  userTurns: string[];
  /** 对方发言条数（仅统计，不采集——保护他人隐私） */
  rivalCount: number;
  /** 无法判定归属的条数 */
  unknownCount: number;
  /** 识别到的格式 */
  format: string;
  /** 总条数 */
  totalCount: number;
}

/** 嗅探到的文件格式 */
export type ChatFileFormat =
  | 'wechat-csv'      // 微信留痕 CSV
  | 'wechat-forward'  // 微信合并转发文本
  | 'generic-txt'     // 通用「昵称: 内容」
  | 'timestamped-txt' // 带时间戳的文本
  | 'unknown';

/**
 * 嗅探文件格式。
 *
 * 策略：先看扩展名与表头（CSV），再按行内容特征判断（文本）。
 */
export function sniffFormat(filename: string, content: string): ChatFileFormat {
  const ext = filename.toLowerCase().split('.').pop() || '';
  const head = content.slice(0, 2000);

  // CSV：表头必须含关键列
  if (ext === 'csv' || head.includes(',') && /is_sender|IsSender|type_name|CreateTime/.test(head)) {
    const firstLine = content.split(/\r?\n/)[0] || '';
    if (/is_sender|IsSender|sender|nick|CreateTime|type_name/i.test(firstLine)) {
      return 'wechat-csv';
    }
  }

  // 微信合并转发：典型特征行
  if (/^-{2,}\s*\d{4}年\d{1,2}月\d{1,2}日/.test(head) ||
      /^\d{4}年\d{1,2}月\d{1,2}日\s/.test(head) ||
      /^[^\n]{1,20}\s+\d{4}年\d{1,2}月\d{1,2}日/.test(head)) {
    return 'wechat-forward';
  }

  // 带时间戳：[2024-01-01 12:00] 昵称: 内容
  if (/^\[?\d{2,4}[-/]\d{1,2}[-/]\d{1,2}[\s\d:]*\]?\s*[^\n:：]{1,20}[:：]/.test(head)) {
    return 'timestamped-txt';
  }

  // 通用「昵称: 内容」
  if (/^[^\n:：]{1,20}[:：]\s*\S/.test(head)) {
    return 'generic-txt';
  }

  return 'unknown';
}

/** 解析 CSV 一行（处理引号包裹与转义） */
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map(s => s.trim());
}

/** 微信留痕 CSV 解析 */
function parseWechatCsv(content: string): ParsedChatFile {
  const lines = content.split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) {
    return { userTurns: [], rivalCount: 0, unknownCount: 0, format: 'wechat-csv', totalCount: 0 };
  }

  const header = parseCsvLine(lines[0]).map(h => h.toLowerCase());
  // 字段名兜底：不同版本命名略有差异
  const idxIsSender = header.findIndex(h => h === 'is_sender' || h === 'issender');
  const idxMsg = header.findIndex(h => h === 'msg' || h === 'content' || h === 'message' || h === 'text');
  const idxType = header.findIndex(h => h === 'type_name' || h === 'type');

  const userTurns: string[] = [];
  let rivalCount = 0;
  let unknownCount = 0;

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const raw = idxMsg >= 0 ? cols[idxMsg] : '';
    if (!raw) continue;

    // 过滤非文本类型（图片/语音/表情等）——它们不代表说话风格
    // 注意：中文导出器常用「文本消息」「文字消息」，英文用 text/message，
    // 因此用黑名单（排除明确非文本的）+ 内容兜底，而非白名单匹配
    if (idxType >= 0) {
      const typeName = (cols[idxType] || '').trim().toLowerCase();
      if (typeName && /image|img|pic|voice|audio|video|emoji|sticker|file|location|card|transfer|图片|语音|音频|视频|表情|文件|位置|名片|转账|系统|system/.test(typeName)) {
        continue;
      }
    }

    const text = raw.replace(/\s+/g, ' ').trim();
    // 过滤系统消息与占位符
    if (!text || /^\[(图片|语音|视频|表情|动画表情|文件|位置|名片|转账)\]$/.test(text)) continue;

    const senderFlag = idxIsSender >= 0 ? (cols[idxIsSender] || '').trim() : '';
    if (senderFlag === '1' || senderFlag.toLowerCase() === 'true') {
      userTurns.push(text);
    } else if (senderFlag === '0' || senderFlag.toLowerCase() === 'false') {
      rivalCount++;
    } else {
      unknownCount++;
    }
  }

  return {
    userTurns,
    rivalCount,
    unknownCount,
    format: 'wechat-csv',
    totalCount: userTurns.length + rivalCount + unknownCount,
  };
}

/**
 * 从文本行中提取「昵称」与「内容」。
 *
 * 兼容多种前缀形态：
 *   [2024-01-01 12:00] 小雨: 内容
 *   2024年1月1日 12:00 小雨: 内容
 *   小雨: 内容
 *   小雨：内容
 */
function splitSpeaker(line: string): { speaker: string; text: string } | null {
  // 去掉行首的时间戳
  let rest = line
    .replace(/^\[?\d{2,4}[-/年]\d{1,2}[-/月]\d{1,2}日?[\s\d:：]*\]?\s*/, '')
    .replace(/^-{2,}\s*/, '')
    .trim();

  const m = rest.match(/^([^\n:：]{1,24})[:：]\s*(.+)$/);
  if (!m) return null;
  return { speaker: m[1].trim(), text: m[2].trim() };
}

/**
 * 解析纯文本（微信合并转发 / 通用 TXT）。
 *
 * 说话人判定策略：
 *   1. 若文件里能统计出"出现次数最多的昵称"，视为本人
 *      （合并转发里本人通常发言密度最高；且第一人称视角下"我"出现多）
 *   2. 次选：昵称含「我」「自己」等词
 *   3. 无法判定时，全部计入 unknown（不猜，避免污染画像）
 *
 * @param selfNickname 用户可选指定的本人昵称（最可靠）
 */
function parseTextLike(
  content: string,
  format: ChatFileFormat,
  selfNickname?: string,
): ParsedChatFile {
  const lines = content.split(/\r?\n/);
  const records: Array<{ speaker: string; text: string }> = [];

  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    // 跳过纯时间戳行 / 系统提示行
    if (/^-{2,}.*-{2,}$/.test(t)) continue;
    if (/^(以上是打招呼的内容|消息已发出|对方开启了朋友验证)/.test(t)) continue;

    const rec = splitSpeaker(t);
    if (rec && rec.text) records.push(rec);
  }

  // 统计昵称频次
  const freq = new Map<string, number>();
  for (const r of records) {
    freq.set(r.speaker, (freq.get(r.speaker) ?? 0) + 1);
  }

  // 确定本人昵称
  let self = selfNickname?.trim() || '';
  if (!self) {
    // 优先找含「我」的昵称
    const mine = [...freq.keys()].find(k => /^(我|自己|本人)$/.test(k));
    if (mine) {
      self = mine;
    } else if (freq.size === 2) {
      // 只有两人对话：取发言更多的那个（本人通常更主动记录）
      self = [...freq.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }
  }

  const userTurns: string[] = [];
  let rivalCount = 0;
  let unknownCount = 0;

  for (const r of records) {
    if (!self) {
      unknownCount++;
      continue;
    }
    if (r.speaker === self) {
      userTurns.push(r.text);
    } else {
      rivalCount++;
    }
  }

  return {
    userTurns,
    rivalCount,
    unknownCount,
    format,
    totalCount: records.length,
  };
}

/**
 * 统一入口：解析聊天记录文件。
 *
 * @param filename    文件名（用于嗅探）
 * @param content     文件文本内容
 * @param selfNickname 用户指定的本人昵称（可选，但强烈建议提供以提高准确率）
 */
export function parseChatFile(
  filename: string,
  content: string,
  selfNickname?: string,
): ParsedChatFile {
  const format = sniffFormat(filename, content);

  if (format === 'wechat-csv') {
    return parseWechatCsv(content);
  }
  if (format === 'wechat-forward' || format === 'generic-txt' || format === 'timestamped-txt') {
    return parseTextLike(content, format, selfNickname);
  }
  // 未知格式：按通用文本尽力解析（不报错，尽量给用户可用结果）
  return parseTextLike(content, 'unknown', selfNickname);
}

/** 供产物对齐：把解析结果转成 ChatTurn[]（保持与截图链路一致的类型） */
export function toChatTurns(parsed: ParsedChatFile): ChatTurn[] {
  return [
    ...parsed.userTurns.map(text => ({ speaker: 'user' as const, text })),
  ];
}
