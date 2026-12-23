/**
 * 复盘统计：转写文本 → 结构化消息 → 全量确定性统计。
 * 全部本地计算，零 LLM 调用，几万条消息也是毫秒级。
 */
import type { ReviewStats, ReviewTurn } from './types.js';

/** 多种时间格式的宽松解析 */
function parseDate(raw: string): Date | null {
  const s = raw.trim();
  // 2024-01-01 08:00 / 2024-01-01 10:00:00 / 2024/1/1 8:00
  const m = s.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) {
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
  }
  return null;
}

/**
 * 转写文本 → 消息数组。支持三种来源：
 *  1. 本系统转写：`[2024-01-01 08:00] 张三: 内容`
 *  2. MemoTrace TXT：`2024-01-01 10:00:00 张三\n内容`（条目间空行分隔；自己的消息无名字）
 *  3. 兜底：非空行按行视为消息（speaker=未知）
 */
export function parseTranscript(text: string): ReviewTurn[] {
  const turns: ReviewTurn[] = [];

  // 格式 1：[time] speaker: text
  const bracketRe = /^\[(.+?)\]\s+([^:：]{1,30}):\s?(.*)$/;
  for (const line of text.split('\n')) {
    const m = line.match(bracketRe);
    if (m) {
      turns.push({ time: m[1], date: parseDate(m[1]), speaker: m[2].trim(), text: m[3].trim() });
    } else if (line.trim() && turns.length > 0 && turns[turns.length - 1].text.length < 500) {
      // 续行并入上一条（多行消息）
      turns[turns.length - 1].text += '\n' + line.trim();
    }
  }
  if (turns.length >= 3) return turns;

  // 格式 2：MemoTrace TXT（空行分隔条目，首行 time [name]，其余为内容）
  const entries = text.split(/\n{2,}/).map(e => e.trim()).filter(Boolean);
  const headerRe = /^(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?)\s*(.*)$/;
  const txtTurns: ReviewTurn[] = [];
  for (const entry of entries) {
    const lines = entry.split('\n');
    const hm = lines[0].match(headerRe);
    if (!hm) continue;
    const speaker = (hm[2] || '我').trim();
    const body = lines.slice(1).join('\n').trim();
    if (!body) continue;
    txtTurns.push({ time: hm[1], date: parseDate(hm[1]), speaker, text: body });
  }
  if (txtTurns.length >= 3) return txtTurns;

  // 格式 3：兜底逐行
  return text
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0)
    .map(l => ({ time: '', date: null, speaker: '未知', text: l }));
}

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/** 全量统计 */
export function computeStats(turns: ReviewTurn[]): ReviewStats {
  const bySpeaker = new Map<string, { count: number; totalLen: number }>();
  const dates: Date[] = [];
  const hourCount = new Map<number, number>();
  const dayFirst = new Map<string, string>(); // dayKey -> 当日首条发言人
  const activeDays = new Set<string>();

  for (const t of turns) {
    const s = bySpeaker.get(t.speaker) ?? { count: 0, totalLen: 0 };
    s.count++;
    s.totalLen += t.text.length;
    bySpeaker.set(t.speaker, s);

    if (t.date) {
      dates.push(t.date);
      hourCount.set(t.date.getHours(), (hourCount.get(t.date.getHours()) ?? 0) + 1);
      const key = dayKey(t.date);
      activeDays.add(key);
      if (!dayFirst.has(key)) dayFirst.set(key, t.speaker);
    }
  }

  const speakers = Array.from(bySpeaker.entries())
    .map(([name, v]) => ({ name, count: v.count, ratio: turns.length ? v.count / turns.length : 0 }))
    .sort((a, b) => b.count - a.count);

  const avgLength = Array.from(bySpeaker.entries())
    .map(([name, v]) => ({ name, avg: v.count ? Math.round(v.totalLen / v.count) : 0 }))
    .sort((a, b) => b.avg - a.avg);

  dates.sort((a, b) => a.getTime() - b.getTime());
  const start = dates[0] ?? null;
  const end = dates[dates.length - 1] ?? null;
  const days = start && end ? Math.max(1, Math.round((end.getTime() - start.getTime()) / 86400000) + 1) : null;

  let topHour: number | null = null;
  let topHourCount = 0;
  for (const [h, c] of hourCount) {
    if (c > topHourCount) {
      topHour = h;
      topHourCount = c;
    }
  }

  // 最长沉默：相邻活跃日的最大间隔
  let longestSilenceDays: number | null = null;
  if (activeDays.size > 1) {
    const sortedDays = Array.from(activeDays)
      .map(k => {
        const [y, m, d] = k.split('-').map(Number);
        return new Date(y, m - 1, d).getTime();
      })
      .sort((a, b) => a - b);
    let maxGap = 0;
    for (let i = 1; i < sortedDays.length; i++) {
      maxGap = Math.max(maxGap, Math.round((sortedDays[i] - sortedDays[i - 1]) / 86400000) - 1);
    }
    longestSilenceDays = maxGap;
  }

  const initiatorCount = new Map<string, number>();
  for (const name of dayFirst.values()) {
    initiatorCount.set(name, (initiatorCount.get(name) ?? 0) + 1);
  }
  const initiators = Array.from(initiatorCount.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);

  const fmt = (d: Date | null): string | null =>
    d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : null;

  return {
    totalMessages: turns.length,
    speakers,
    timeStart: fmt(start),
    timeEnd: fmt(end),
    days,
    avgPerDay: days ? Math.round((turns.length / days) * 10) / 10 : null,
    topHour,
    longestSilenceDays,
    initiators,
    avgLength,
  };
}
