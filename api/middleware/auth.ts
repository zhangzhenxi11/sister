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

function extractToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    return header.slice(7).trim();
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
