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

export function optionalAuth(req: Request, _res: Response, next: NextFunction): void {
  const token = extractToken(req);
  if (token) {
    const payload = verifyToken(token);
    if (payload) {
      req.user = payload;
      applyUserLlmConfig(payload);
    }
  }
  next();
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractToken(req);
  const payload = token ? verifyToken(token) : null;
  if (!payload) {
    res.status(401).json({ success: false, error: '未登录或登录已过期' });
    return;
  }
  req.user = payload;
  applyUserLlmConfig(payload);
  next();
}
