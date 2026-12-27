/**
 * 敏感配置存储（默认大模型 Key 等）—— 数据目录可用 DATA_DIR 指定（测试/容器）
 *
 * 为什么单独一层：
 *   - 默认大模型 Key 不应以明文写死在 .env / 代码里（发布后 .env 只应放"强随机"凭据，
 *     且线上容器里只认环境变量，运维改 Key 不需要重新 build）；
 *   - 本模块把 Key 加密后写到 data/secrets.json（AES-256-GCM，密钥来自
 *     DATA_ENCRYPTION_KEY / AUTH_SECRET），文件中只出现 `enc:v1:...` 密文；
 *   - 读取优先级：data/secrets.json（运维通过 /api/dev/llm-config 写入）
 *       → 环境变量 OPENAI_API_KEY（兼容旧部署）
 *
 * 对外接口：
 *   saveLlmSecrets({ apiKey?, baseUrl?, model? })  写入（apiKey 加密）
 *   getLlmSecrets()                                 读取（解密，仅服务端内部用）
 *   applyToEnv() / initSecrets()                    读取并回填到 process.env，供现有调用点无感使用
 *   describeSecrets()                               脱敏状态（sk-…尾号），永不返回完整 Key
 */
import fs from 'fs';
import path from 'path';
import { encryptSecret, decryptSecret, canEncrypt, isEncrypted } from './crypto.js';

/** 惰性解析路径（不在模块求值期读 env：测试/pytest 可能在 import 之后才设置 DATA_DIR） */
function dataDir(): string {
  return process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(process.cwd(), 'data');
}
function secretsFile(): string {
  return path.join(dataDir(), 'secrets.json');
}

export interface LlmSecrets {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

interface StoredSecrets {
  llm?: {
    apiKey?: string;
    baseUrl?: string;
    model?: string;
    updatedAt?: string;
  };
}

let cache: StoredSecrets | null = null;

function load(): StoredSecrets {
  if (cache !== null) return cache;
  try {
    cache = fs.existsSync(secretsFile())
      ? (JSON.parse(fs.readFileSync(secretsFile(), 'utf-8')) as StoredSecrets)
      : {};
  } catch {
    cache = {};
  }
  return cache;
}

function save(doc: StoredSecrets): void {
  try {
    const dir = dataDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(secretsFile(), JSON.stringify(doc, null, 2), { mode: 0o600 });
  } catch (error) {
    console.error('[secrets] 写入失败:', error);
  }
}

/** 展示用掩码：只保留前 3 位与后 4 位 */
export function maskKey(key: string | undefined | null): string {
  if (!key) return '';
  if (key.length <= 8) return '****';
  return `${key.slice(0, 3)}…${key.slice(-4)}`;
}

/** 写入默认大模型配置（apiKey 加密落盘；未传的字段保持不变） */
export function saveLlmSecrets(patch: LlmSecrets): { ok: boolean; error?: string } {
  const doc = load();
  const next = { ...(doc.llm || {}) };
  if (patch.apiKey !== undefined) {
    if (patch.apiKey) {
      if (!canEncrypt()) return { ok: false, error: '未配置 DATA_ENCRYPTION_KEY / AUTH_SECRET，拒绝以明文存储 Key' };
      next.apiKey = encryptSecret(patch.apiKey);
    } else {
      delete next.apiKey;
    }
  }
  if (patch.baseUrl !== undefined) next.baseUrl = patch.baseUrl;
  if (patch.model !== undefined) next.model = patch.model;
  next.updatedAt = new Date().toISOString();
  doc.llm = next;
  cache = doc;
  save(doc);
  // 同步到当前进程，后续请求立即生效
  applyToEnv(doc);
  return { ok: true };
}

function rawLlm(): StoredSecrets['llm'] {
  return load().llm || {};
}

/** 读取默认大模型配置（apiKey 已解密，仅供服务端内部使用，绝不返回前端） */
export function getLlmSecrets(): LlmSecrets {
  const raw = rawLlm();
  return {
    apiKey: raw.apiKey ? decryptSecret(raw.apiKey) : undefined,
    baseUrl: raw.baseUrl || undefined,
    model: raw.model || undefined,
  };
}

/** 把 data/secrets.json 的值回填到 process.env（文件优先于环境变量） */
export function applyToEnv(doc: StoredSecrets = load()): void {
  const llm = doc.llm || {};
  const key = llm.apiKey ? decryptSecret(llm.apiKey) : '';
  if (key) process.env.OPENAI_API_KEY = key;
  if (llm.baseUrl) process.env.OPENAI_BASE_URL = llm.baseUrl;
  if (llm.model) process.env.OPENAI_MODEL = llm.model;
}

/** 启动时调用一次：加载加密存储的默认 Key 并回填环境变量 */
export function initSecrets(): void {
  try {
    applyToEnv();
  } catch (error) {
    console.warn('[secrets] 初始化失败:', error);
  }
}

/** 仅供开发者查看的脱敏状态（不包含完整 Key） */
export function describeSecrets(): {
  hasKey: boolean;
  keyMask: string;
  keyEncrypted: boolean;
  keySource: 'store' | 'env' | 'none';
  baseUrl: string;
  model: string;
  updatedAt: string | null;
} {
  const raw = rawLlm();
  const storedKey = raw.apiKey ? decryptSecret(raw.apiKey) : '';
  const envKey = process.env.OPENAI_API_KEY || '';
  const key = storedKey || envKey;
  return {
    hasKey: Boolean(key),
    keyMask: maskKey(key),
    keyEncrypted: isEncrypted(raw.apiKey),
    keySource: storedKey ? 'store' : envKey ? 'env' : 'none',
    baseUrl: raw.baseUrl || process.env.OPENAI_BASE_URL || '',
    model: raw.model || process.env.OPENAI_MODEL || '',
    updatedAt: raw.updatedAt || null,
  };
}
