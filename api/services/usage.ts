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
import { findUserById, isMembershipActive } from '../data/store.js';
import { getLlmOverride } from './llmContext.js';
import { configuredTrialDays, configuredDailyLimit, configuredPlanningQuota } from './runtimeConfig.js';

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
  // 优先级：后台设置 > env > 默认（见 runtimeConfig）
  const n = configuredDailyLimit();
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

/**
 * 今日用量快照（供运营后台查看每人消耗）。
 *
 * 返回 identity → 今日次数。identity 形如 `u:<uid>` / `ip:<ip>`，
 * 后台按用户 id 匹配时去掉前缀即可。
 */
export function todayUsageSnapshot(): Record<string, number> {
  const day = todayKey();
  const doc = load();
  const out: Record<string, number> = {};
  for (const id of Object.keys(doc)) {
    const used = doc[id]?.[day];
    if (typeof used === 'number' && used > 0) out[id] = used;
  }
  return out;
}

/** 查询某用户今日已用次数（后台展示用；uid 为登录用户 id） */
export function usedTodayByUid(uid: string): number {
  const day = todayKey();
  const doc = load();
  return doc[`u:${uid}`]?.[day] ?? 0;
}

/* ---------------- 特色功能（帮我规划）独立额度 ---------------- */

/**
 * 特色功能的试用额度（**总计**，非每日）。
 *
 * 与 DAILY_LLM_LIMIT 的区别：
 *   - DAILY_LLM_LIMIT：全站「每天」上限，防单点刷量（自然日重置）
 *   - PLANNING_TRIAL_QUOTA：特色功能「整个试用期内」的总次数上限
 *     目的：特色功能最耗 LLM（八步流水线/蒸馏），必须给硬上限控成本。
 *
 * 计数落在 data/planning-usage.json（uid → 累计次数），不随自然日重置，
 * 由运营后台「重置」或开通会员解除。
 */
const planningFile = path.join(dataDir, 'planning-usage.json');

export function planningQuota(): number {
  // 优先级：后台设置 > env > 默认（见 runtimeConfig）
  const n = configuredPlanningQuota();
  return Number.isFinite(n) && n > 0 ? n : 10;
}

type PlanningDoc = Record<string, number>;
let planningCache: PlanningDoc | null = null;

function loadPlanning(): PlanningDoc {
  if (planningCache !== null) return planningCache;
  try {
    planningCache = fs.existsSync(planningFile)
      ? (JSON.parse(fs.readFileSync(planningFile, 'utf-8')) as PlanningDoc)
      : {};
  } catch {
    planningCache = {};
  }
  return planningCache;
}

function savePlanning(): void {
  try {
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(planningFile, JSON.stringify(planningCache, null, 2));
  } catch (error) {
    console.error('Failed to save planning usage:', error);
  }
}

export interface PlanningQuotaResult {
  allowed: boolean;
  used: number;
  limit: number;
  /** 无限（会员）时为 true */
  unlimited: boolean;
}

/** 查询某用户特色功能已用次数 */
export function planningUsed(uid: string): number {
  return loadPlanning()[uid] ?? 0;
}

/**
 * 检查并消耗一次特色功能额度。
 *
 * @param uid 用户 id（匿名不开放特色功能，调用方需先确保已登录）
 * @param unlimited 会员/超会 → 不受限
 */
export function consumePlanning(uid: string, unlimited: boolean): PlanningQuotaResult {
  const doc = loadPlanning();
  const used = doc[uid] ?? 0;
  const limit = planningQuota();
  if (unlimited) {
    doc[uid] = used + 1;
    savePlanning();
    return { allowed: true, used: used + 1, limit, unlimited: true };
  }
  if (used >= limit) {
    return { allowed: false, used, limit, unlimited: false };
  }
  doc[uid] = used + 1;
  savePlanning();
  return { allowed: true, used: used + 1, limit, unlimited: false };
}

/** 重置某用户的特色功能累计次数（后台用） */
export function resetPlanningUsage(uid: string): void {
  const doc = loadPlanning();
  if (uid in doc) {
    delete doc[uid];
    savePlanning();
  }
}

/* ---------------- 试用期（默认 Key 免费体验） ---------------- */

/**
 * 试用期时长（天）：从「首次登录（注册）时间」起算。
 * 0 / 不设置 = 不启用试用期（默认 Key 永久可用，靠 DAILY_LLM_LIMIT 限流）。
 */
export function trialDays(): number {
  // 优先级：后台设置 > env > 默认（见 runtimeConfig）；0 = 不启用试用期
  const n = configuredTrialDays();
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

/**
 * 特色功能（帮我规划）守卫。
 *
 * 与 llmQuota 的分工：
 *   - llmQuota：全站每次 AI 调用都过，防每日刷量（自然日重置）
 *   - planningGuard：仅"特色功能"接口挂，控制"整个试用期总次数"（不重置）
 *
 * 判定顺序（重要）：
 *   1. 必须登录（特色功能不开放匿名，避免无主数据与成本失控）
 *   2. 会员有效 → 放行（不限次）
 *   3. 试用期已过且未自带 Key → 403（与 llmQuota 一致的口径）
 *   4. 累计次数 >= PLANNING_TRIAL_QUOTA → 403，提示开通会员
 *
 * 使用：router.post('/xxx', llmQuota(), planningGuard(), handler)
 */
export function planningGuard() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const uid = req.user?.uid;
    if (!uid) {
      res.status(401).json({ success: false, error: '特色功能需要登录后使用' });
      return;
    }

    const user = findUserById(uid);
    const unlimited = isMembershipActive(user);
    if (unlimited) {
      consumePlanning(uid, true);
      next();
      return;
    }

    // 试用期已过且未自带 Key：与全局口径一致，先拦
    const t = trialOf(req);
    if (t.enabled && t.expired) {
      res.status(403).json({
        success: false,
        error: `试用期已结束（默认 Key 体验期 ${trialDays()} 天）。开通会员可继续使用特色功能，或在「设置」页填写自己的大模型 Key。`,
        trial: { enabled: t.enabled, expired: t.expired, endsAt: t.endsAt, days: trialDays() },
      });
      return;
    }

    const r = consumePlanning(uid, false);
    if (!r.allowed) {
      res.status(403).json({
        success: false,
        error: `特色功能试用次数已用完（${r.limit} 次）。开通会员即可不限次使用「帮我规划」。`,
        planningQuota: { used: r.used, limit: r.limit },
      });
      return;
    }
    next();
  };
}
