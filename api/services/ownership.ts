/**
 * 归属用户（Owner）
 *
 * 用于需要「明确知道这份数据属于谁」的接口——典型是开发者/抓取类接口：
 * 抓来的资料必须挂到某个用户名下，否则多用户场景下会串号。
 *
 * 与 middleware/auth.ts 的分工：
 *   - requireAuth  —— 通用登录校验（401 拦截）
 *   - requireOwner —— 在登录基础上，进一步要求"必须有归属用户"
 *                     （即匿名用户不允许调用，避免产生无主数据）
 *
 * 历史背景：
 *   本模块此前缺失，导致 api/routes/dev.ts 无法编译、整体 build 失败。
 *   现补齐，并复用现有 JWT 鉴权（req.user.uid），不再引入独立凭据体系。
 */
import type { Request, Response, NextFunction } from 'express';
import { verifyToken } from './auth/token.js';

/** 从请求中解析归属用户；无合法登录态时返回 null */
function resolveOwner(req: Request): string | null {
  // 优先复用上游中间件已挂载的用户（optionalAuth / requireAuth 已解析过）
  if (req.user?.uid) return req.user.uid;

  // 兜底：自行解析一次（用于本路由未挂 optionalAuth 的情况）
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    const payload = verifyToken(header.slice(7).trim());
    if (payload?.uid) return payload.uid;
  }
  return null;
}

/**
 * 要求请求必须有归属用户。
 *
 * 未登录时返回 401。用于"数据必须归属到人"的接口，
 * 防止匿名调用产生无法归属的记录（多用户下会串号）。
 */
export function requireOwner(req: Request, res: Response, next: NextFunction): void {
  const uid = resolveOwner(req);
  if (!uid) {
    res.status(401).json({ success: false, error: '此接口需要登录后使用' });
    return;
  }
  // 挂到 req 上，供后续 currentOwner 直接读取，避免重复解析
  (req as Request & { ownerId?: string }).ownerId = uid;
  next();
}

/**
 * 取当前归属用户 id。
 *
 * 约定：必须在 requireOwner 之后调用（此时必然有值）；
 * 若被误用（未过 requireOwner），返回空串而非抛错，
 * 由调用方通过数据层校验兜底——避免运行时崩溃。
 */
export function currentOwner(req: Request): string {
  return (req as Request & { ownerId?: string }).ownerId || req.user?.uid || '';
}
