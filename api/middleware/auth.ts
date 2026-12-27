/**
 * 鉴权中间件
 *
 * optionalAuth：有合法 Bearer token 则挂载 req.user，无则匿名放行；
 * requireAuth： 无合法 token 返回 401。
 */
import type { Request, Response, NextFunction } from 'express';
import { verifyToken, type TokenPayload } from '../services/auth/token.js';
import { findUserById } from '../data/store.js';
import { mergeLlmOverride } from '../services/llmContext.js';

/**
 * 从请求里取用户 token。
 *
 * ⚠️ 沙箱/网关（WorkBuddy 发布）会给每个请求注入它自己的
 *   `Authorization: Bearer sit_L...`
 * 并覆盖掉客户端真实发的 Authorization —— 线上用 Authorization 传我们的 token 永远 401。
 * 所以约定：**用户 token 统一走自定义头 `x-auth-token`**（网关原样透传）。
 * 为兼容本地 curl / 其它部署，仍接受 Authorization（但过滤掉平台注入的 sit_ 开头 token）。
 */
export function extractToken(req: Request): string | null {
  const custom = req.headers['x-auth-token'];
  if (typeof custom === 'string' && custom.trim()) {
    const v = custom.trim();
    return v.startsWith('Bearer ') ? v.slice(7).trim() : v;
  }
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    const t = header.slice(7).trim();
    // 平台网关注入的 token（sit_ 开头，形如 sit_L...）不是我们的，忽略
    if (!t.startsWith('sit_')) return t;
  }
  return null;
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: TokenPayload;
  }
}

/** 将登录用户账号中保存的大模型配置合入请求链（用户一次配置，所有设备免配） */
function applyUserLlmConfig(payload: TokenPayload): void {
  const user = findUserById(payload.uid);
  const cfg = user?.llmConfig;
  // 无论是否配置大模型 Key，都需把归属 uid 写入请求链：
  // 下游（如九术用户语料检索）据此按用户隔离数据，无需再穿透 req。
  mergeLlmOverride({
    userId: payload.uid,
    ...(cfg && (cfg.apiKey || cfg.baseUrl || cfg.model)
      ? { apiKey: cfg.apiKey, baseURL: cfg.baseUrl, model: cfg.model }
      : {}),
  });
}

/**
 * 账号是否被管理员禁用。
 * 每次请求都查 users（内存缓存）——禁用后已签发 token 立即失效，无需等过期。
 */
function isDisabled(uid: string): boolean {
  return findUserById(uid)?.status === 'disabled';
}

/**
 * 管理员 token（role=admin）不能当用户 token 用：
 * 它签发给的是"后台"，不是某个使用者账号；若放行，后台会被当成一个不存在的用户 uid 走匿名逻辑。
 */
function isAdminToken(payload: TokenPayload): boolean {
  return (payload as { role?: string }).role === 'admin';
}

export function optionalAuth(req: Request, _res: Response, next: NextFunction): void {
  const token = extractToken(req);
  if (token) {
    const payload = verifyToken(token);
    if (payload && !isAdminToken(payload) && !isDisabled(payload.uid)) {
      req.user = payload;
      applyUserLlmConfig(payload);
    }
  }
  next();
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractToken(req);
  const payload = token ? verifyToken(token) : null;
  if (!payload || isAdminToken(payload)) {
    res.status(401).json({ success: false, error: '未登录或登录已过期' });
    return;
  }
  if (isDisabled(payload.uid)) {
    res.status(403).json({ success: false, error: '账号已被禁用，请联系管理员' });
    return;
  }
  req.user = payload;
  applyUserLlmConfig(payload);
  next();
}
