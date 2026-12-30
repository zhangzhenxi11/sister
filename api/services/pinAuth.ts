/**
 * 个人口令（PIN）鉴权（2026-12-30 · 方案 A：成员自设口令）。
 *
 * 背景（用户发现的安全洞）：
 *   原口令登录 = 群口令（全群共用）+ 昵称（彼此可见）。
 *   任何群友输入别人的昵称即可拿到对方账号 token——昵称即钥匙。
 *   个人口令为每个账号加第二重凭证：登录 = 昵称 + 个人口令；
 *   群口令降级为「创建新账号的群准入门槛」，不再承担登录权能。
 *
 * 设计要点：
 *   - 口令不落明文：HMAC-SHA256(pin, AUTH_SECRET) 单向存储（与 admin token 同密钥体系）
 *   - 新账号：注册时即设口令（建号第一天就有，无占坑窗口）
 *   - 存量账号：首次登录自设口令（自设即生效，后台留 pinSetAt 时间戳备争议仲裁）
 *   - 后台「重置口令」= 清除 pinHash → 成员下次登录重设；管理员全程不接触口令明文
 */
import crypto from 'node:crypto';

function pinSecret(): string {
  return process.env.AUTH_SECRET || 'dev-insecure-secret-change-me';
}

/** 口令 → HMAC 哈希（单向，服务端密钥加盐） */
export function hashPin(pin: string): string {
  return crypto.createHmac('sha256', pinSecret()).update(`pin:${pin}`).digest('base64url');
}

/** 校验口令（常量时间比较，防时序侧信道） */
export function verifyPin(pin: string, pinHash: string | undefined): boolean {
  if (!pinHash) return false;
  const a = Buffer.from(hashPin(pin));
  const b = Buffer.from(pinHash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** 口令格式：4-12 位字母或数字（内测强度，够用且好记） */
export function pinFormatOk(pin: string): boolean {
  return /^[0-9A-Za-z]{4,12}$/.test(pin);
}

/** 口令格式不合规时的提示文案（接口与前端共用口径） */
export const PIN_FORMAT_HINT = '个人口令需为 4-12 位字母或数字';
