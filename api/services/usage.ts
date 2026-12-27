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
import { findUserById } from '../data/store.js';
import { getLlmOverride } from './llmContext.js';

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

/* ---------------- 试用期（默认 Key 免费体验） ---------------- */

/**
 * 试用期时长（天）：从「首次登录（注册）时间」起算。
 * 0 / 不设置 = 不启用试用期（默认 Key 永久可用，靠 DAILY_LLM_LIMIT 限流）。
 */
export function trialDays(): number {
  const n = Number(process.env.TRIAL_DAYS || 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 匿名用户的「首次使用时间」记录（按 IP，写入 data/trial-first-seen.json） */
const firstSeenFile = path.join(dataDir, 'trial-first-seen.json');
let firstSeenCache: Record<string, number> | null = null;

function firstSeen(key: string): number {
  if (firstSeenCache === null) {
    try {
      firstSeenCache = fs.existsSync(firstSeenFile)
        ? (JSON.parse(fs.readFileSync(firstSeenFile, 'utf-8')) as Record<string, number>)
        : {};
    } catch {
      firstSeenCache = {};
    }
  }
  if (!firstSeenCache[key]) {
    firstSeenCache[key] = Date.now();
    try {
      fs.writeFileSync(firstSeenFile, JSON.stringify(firstSeenCache, null, 2));
    } catch { /* ignore */ }
  }
  return firstSeenCache[key];
}

export interface TrialInfo {
  /** 是否启用了试用期 */
  enabled: boolean;
  /** 试用结束时间（ISO）；未启用为 null */
  endsAt: string | null;
  /** 是否已过期 */
  expired: boolean;
  /** 剩余毫秒（已过期 <= 0） */
  remainMs: number;
}

/**
 * 当前请求的试用期状态。
 *
 * 关键点：**用户自己配了 Key（请求头 x-llm-key 或账号级 llmConfig）就不受试用期限制** ——
 * 试用期只约束「用服务端默认 Key」的行为，目的是控制默认 Key 的成本。
 */
export function trialOf(req: Request): TrialInfo {
  const days = trialDays();
  if (days <= 0) return { enabled: false, endsAt: null, expired: false, remainMs: 0 };

  // 用户自带 Key → 不算试用期
  const override = getLlmOverride();
  if (override.apiKey) {
    return { enabled: true, endsAt: null, expired: false, remainMs: Number.POSITIVE_INFINITY };
  }

  // 匿名（未登录）→ 按 IP 记「首次使用时间」（与用户 createdAt 同一套逻辑）
  const uid = req.user?.uid;
  if (!uid) {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const first = firstSeen(ip);
    const endsAt = first + days * 24 * 3600 * 1000;
    const remain = endsAt - Date.now();
    return {
      enabled: true,
      endsAt: new Date(endsAt).toISOString(),
      expired: remain <= 0,
      remainMs: Math.max(0, remain),
    };
  }

  const user = findUserById(uid);
  const created = user?.createdAt ? new Date(user.createdAt).getTime() : NaN;
  if (!Number.isFinite(created)) {
    return { enabled: true, endsAt: null, expired: true, remainMs: 0 };
  }
  const endsAt = created + days * 24 * 3600 * 1000;
  const remain = endsAt - Date.now();
  return {
    enabled: true,
    endsAt: new Date(endsAt).toISOString(),
    expired: remain <= 0,
    remainMs: Math.max(0, remain),
  };
}

/** Express 中间件：试用期已过且未自带 Key → 403 */
export function trialGuard() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const t = trialOf(req);
    if (t.enabled && t.expired) {
      res.status(403).json({
        success: false,
        error: `试用期已结束（默认 Key 体验期 ${trialDays()} 天）。请在「设置」页填写自己的大模型 Key 继续使用。`,
        trial: { enabled: t.enabled, expired: t.expired, endsAt: t.endsAt, days: trialDays() },
      });
      return;
    }
    next();
  };
}

/** Express 中间件：超限返回 429 */
export function llmQuota(cost = 1) {
  return (req: Request, res: Response, next: NextFunction): void => {
    // 先查试用期：过期且没自带 Key → 直接 403（不要消耗配额）
    const t = trialOf(req);
    if (t.enabled && t.expired) {
      res.status(403).json({
        success: false,
        error: `试用期已结束（默认 Key 体验期 ${trialDays()} 天）。请在「设置」页填写自己的大模型 Key 继续使用。`,
        trial: { enabled: t.enabled, expired: t.expired, endsAt: t.endsAt, days: trialDays() },
      });
      return;
    }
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

/** 导出当日用量快照（供管理后台查看；仅包含今天的数据） */
export function usageSnapshot(): UsageDoc {
  const doc = load();
  // 返回浅拷贝，避免后台读取时被别人改写
  return JSON.parse(JSON.stringify(doc)) as UsageDoc;
}

/** 查询当前身份用量（供前端展示剩余次数） */
export function usageOf(req: Request): QuotaResult {
  const id = identityOf(req);
  const doc = load();
  const used = doc[id]?.[todayKey()] ?? 0;
  return { allowed: used < dailyLimit(), used, limit: dailyLimit() };
}
