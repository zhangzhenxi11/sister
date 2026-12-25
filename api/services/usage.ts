/**
 * LLM 用量护栏（防单点刷量）
 *
 * 发布场景下服务器默认 Key 全员共用，必须防止个别用户刷爆额度。
 * 按「用户（或匿名 IP）+ 自然日」计数，超过 DAILY_LLM_LIMIT 即拒绝。
 * 计数维度为"请求次数"（一次分析/复盘/画像/聊天各记 1 次），
 * 不精确到内部 LLM 调用次数——简单、可解释、对守规矩的用户无感。
 */
import fs from 'fs';
import path from 'path';
import type { Request, Response, NextFunction } from 'express';

const dataDir = path.join(process.cwd(), 'data');
const usageFile = path.join(dataDir, 'usage.json');

type UsageDoc = Record<string, Record<string, number>>;

let cache: UsageDoc | null = null;
let cacheDate = '';

function todayKey(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function load(): UsageDoc {
  const today = todayKey();
  // 跨天自动丢弃旧数据（用量只关心"今天"）
  if (cache !== null && cacheDate === today) return cache;
  try {
    cache = fs.existsSync(usageFile)
      ? (JSON.parse(fs.readFileSync(usageFile, 'utf-8')) as UsageDoc)
      : {};
  } catch {
    cache = {};
  }
  cacheDate = today;
  // 清理非今日数据，防止文件膨胀
  for (const uid of Object.keys(cache)) {
    const days = cache[uid];
    for (const day of Object.keys(days)) {
      if (day !== today) delete days[day];
    }
    if (Object.keys(days).length === 0) delete cache[uid];
  }
  return cache;
}

function save(): void {
  try {
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(usageFile, JSON.stringify(cache, null, 2));
  } catch (error) {
    console.error('Failed to save usage:', error);
  }
}

export function dailyLimit(): number {
  const n = Number(process.env.DAILY_LLM_LIMIT || 50);
  return Number.isFinite(n) && n > 0 ? n : 50;
}

/** 身份标识：登录用户按 uid；匿名按 IP（共享配额） */
function identityOf(req: Request): string {
  const uid = (req as { user?: { uid: string } }).user?.uid;
  if (uid) return `u:${uid}`;
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  return `ip:${ip}`;
}

export interface QuotaResult {
  allowed: boolean;
  used: number;
  limit: number;
}

/** 检查并消耗一次配额 */
export function consume(req: Request, cost = 1): QuotaResult {
  const id = identityOf(req);
  const day = todayKey();
  const doc = load();
  const limit = dailyLimit();
  const used = (doc[id]?.[day] ?? 0);
  if (used + cost > limit) {
    return { allowed: false, used, limit };
  }
  doc[id] = doc[id] ?? {};
  doc[id][day] = used + cost;
  save();
  return { allowed: true, used: used + cost, limit };
}

/** Express 中间件：超限返回 429 */
export function llmQuota(cost = 1) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const r = consume(req, cost);
    if (!r.allowed) {
      res.status(429).json({
        success: false,
        error: `今日 AI 使用次数已达上限（${r.limit} 次/天），明天 0 点重置。为控制服务器成本，感谢理解。`,
        quota: { used: r.used, limit: r.limit },
      });
      return;
    }
    next();
  };
}

/** 查询当前身份用量（供前端展示剩余次数） */
export function usageOf(req: Request): QuotaResult {
  const id = identityOf(req);
  const doc = load();
  const used = doc[id]?.[todayKey()] ?? 0;
  return { allowed: used < dailyLimit(), used, limit: dailyLimit() };
}
