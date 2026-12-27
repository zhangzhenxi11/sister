/**
 * 管理员（运营端）鉴权
 *
 * 设计原则（与 MEMORY.md「运营端架构」一致）：
 *   - 后台鉴权与用户端完全分离：用户 token 是「手机号/口令登录」签发的，
 *     这里用的是另一套「管理员凭证」，两者不能互用。
 *   - 单超管模式：ADMIN_PASSCODE 一码进入后台（内测期够用，不做多角色）。
 *     以后要账号体系时，只需把 verifyAdmin 换成查 admins 表 + 角色即可，
 *     路由层不用动。
 *   - 后台接口一律挂 requireAdmin；任何未通过都 403，不暴露路径存在与否。
 *
 * 环境变量：
 *   ADMIN_PASSCODE —— 管理后台口令（未设置 = 后台关闭，接口全部 403）
 *   ADMIN_TOKEN_TTL_HOURS —— 后台登录态有效期（默认 12 小时）
 *
 * 登录态：与用户端一样用 HMAC 签名 token（token.ts 的那套），
 *   但 payload 带 `role: 'admin'`，与用户 token 不同：
 *   校验时要求 role=admin 且 exp 未过期；用户 token 没有 role 会被拒。
 */
import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

// 惰性读取 env：保证 .env 在模块加载之后注入时也能拿到值
function adminPasscode(): string {
  return process.env.ADMIN_PASSCODE || '';
}
function secret(): string {
  return process.env.AUTH_SECRET || 'dev-insecure-secret-change-me';
}
function ttlSec(): number {
  return Math.max(1, Number(process.env.ADMIN_TOKEN_TTL_HOURS) || 12) * 3600;
}

/** 后台是否启用（ADMIN_PASSCODE 非空） */
export function adminEnabled(): boolean {
  return Boolean(adminPasscode());
}

/** 管理员登录：口令正确则签发 admin token；口令为空/错误返回 null */
export function adminLogin(passcode: string): string | null {
  const expected = adminPasscode();
  if (!expected) return null;
  const a = Buffer.from(String(passcode || ''));
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const payload = { uid: 'admin', role: 'admin', exp: Date.now() + ttlSec() * 1000 };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export interface AdminTokenPayload {
  uid: string;
  role: 'admin';
  exp: number;
}

/** 校验 admin token（与用户 token 不通用） */
export function verifyAdminToken(token: string | undefined | null): AdminTokenPayload | null {
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf-8')) as AdminTokenPayload;
    if (payload.role !== 'admin' || !payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

/** Express 中间件：要求后台登录态（Authorization: Bearer <adminToken>） */
export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!adminEnabled()) {
    res.status(403).json({ success: false, error: '管理后台未开启（未配置 ADMIN_PASSCODE）' });
    return;
  }
  // 与用户端一致：token 走自定义头 x-auth-token（网关注入的 Authorization 会覆盖掉它）
  const custom = req.headers['x-auth-token'];
  let token = '';
  if (typeof custom === 'string' && custom.trim()) {
    const v = custom.trim();
    token = v.startsWith('Bearer ') ? v.slice(7).trim() : v;
  } else {
    const header = req.headers.authorization || '';
    const t = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (t && !t.startsWith('sit_')) token = t;
  }
  const payload = verifyAdminToken(token);
  if (!payload) {
    res.status(403).json({ success: false, error: '需要管理员登录' });
    return;
  }
  next();
}

export function adminTokenTtlSec(): number {
  return ttlSec();
}
