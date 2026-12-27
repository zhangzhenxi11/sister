/**
 * 敏感字段静态加密（AES-256-GCM）
 *
 * 解决什么问题：
 *   - 默认大模型 Key / 用户自配 Key 落盘到 data/users.json 等文件时，绝不能是明文；
 *   - 即使 data 目录被拷贝、备份外泄，没有密钥也无法还原原文。
 *
 * 密钥来源（按优先级）：
 *   1. process.env.DATA_ENCRYPTION_KEY —— 推荐：sha256(字符串) 得到 32 字节密钥
 *      （发布环境务必单独配置，不要与 AUTH_SECRET 共用同一台机器上的同一串）
 *   2. process.env.AUTH_SECRET —— 兼容旧部署：已有 AUTH_SECRET 时自动派生
 *   3. 都没有：返回 null，调用方决定降级（本地开发允许明文，但会打告警）
 *
 * 密文格式：`enc:v1:<base64(iv[12] + ciphertext + tag[16])>`
 *   - 每条密文随机 96-bit IV（GCM 标准长度）
 *   - 解密失败（密钥换了/数据被篡改）返回原文占位并记录告警，不崩溃
 */
import crypto from 'node:crypto';

const PREFIX = 'enc:v1:';
const ALGO = 'aes-256-gcm';
const IV_LEN = 12;
const TAG_LEN = 16;

function deriveKey(): Buffer | null {
  const raw = process.env.DATA_ENCRYPTION_KEY || process.env.AUTH_SECRET || '';
  if (!raw || raw === 'dev-insecure-secret-change-me') return null;
  // sha256 派生定长 32 字节，允许任意长度字符串作为密钥
  return crypto.createHash('sha256').update(raw).digest();
}

/** 是否具备加密能力（配置了 DATA_ENCRYPTION_KEY 或 AUTH_SECRET） */
export function canEncrypt(): boolean {
  return deriveKey() !== null;
}

export function isEncrypted(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

/** 加密一个敏感字符串；空值原样返回 */
export function encryptSecret(plain: string): string {
  if (!plain) return plain;
  if (isEncrypted(plain)) return plain; // 已加密，避免二次包裹
  const key = deriveKey();
  if (!key) return plain; // 无密钥：本地开发降级明文（调用方可调用 canEncrypt 提示）
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, enc, tag]).toString('base64');
}

/**
 * 解密敏感字符串。
 * - 非密文原样返回（兼容历史明文数据）
 * - 密文但密钥错误/缺失 → 返回空串并告警（视作无效 Key，让用户重新配置，而不是崩溃）
 */
export function decryptSecret(value: string): string {
  if (!value) return value;
  if (!isEncrypted(value)) return value;
  const key = deriveKey();
  if (!key) {
    console.warn('[crypto] 检测到加密数据但未配置 DATA_ENCRYPTION_KEY / AUTH_SECRET，无法解密');
    return '';
  }
  try {
    const buf = Buffer.from(value.slice(PREFIX.length), 'base64');
    const iv = buf.subarray(0, IV_LEN);
    const data = buf.subarray(IV_LEN, buf.length - TAG_LEN);
    const tag = buf.subarray(buf.length - TAG_LEN);
    const decipher = crypto.createDecipheriv(ALGO, key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf-8');
  } catch {
    console.warn('[crypto] 敏感字段解密失败（密钥变更或数据损坏），按空值处理');
    return '';
  }
}

/** 仅返回末尾 4 位用于展示（如 sk-...Ab12），永不返回完整 Key */
export function keyTail(plain: string): string {
  return plain.length >= 4 ? plain.slice(-4) : '';
}
