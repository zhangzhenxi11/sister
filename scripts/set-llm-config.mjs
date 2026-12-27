/**
 * 写入默认大模型配置（开发者本机执行）
 *
 * 用途：把群友共用的默认 Key 加密写入 data/secrets.json（AES-256-GCM），
 * 不在 .env 里留明文、不在代码里写死；线上只认密文文件 + DATA_ENCRYPTION_KEY。
 *
 * 用法：
 *   node scripts/set-llm-config.mjs --key sk-xxx --base-url https://... --model deepseek-v4.1-flash-1017
 *   node scripts/set-llm-config.mjs --show          # 只查看脱敏状态（sk-…xxxx）
 *   node scripts/set-llm-config.mjs --clear-key     # 清除已存的默认 Key
 *
 * 密钥来源：DATA_ENCRYPTION_KEY（优先）或 AUTH_SECRET（.env 中读取）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? String(args[i + 1] ?? '') : undefined;
};

const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.resolve(process.cwd(), "data");
const files = {
  secrets: path.join(dataDir, 'secrets.json'),
  users: path.join(dataDir, 'users.json'),
};

const PREFIX = 'enc:v1:';

function deriveKey() {
  const raw = process.env.DATA_ENCRYPTION_KEY || process.env.AUTH_SECRET || '';
  if (!raw || raw === 'dev-insecure-secret-change-me') return null;
  return crypto.createHash('sha256').update(raw).digest();
}

function encrypt(plain) {
  if (!plain) return plain;
  if (plain.startsWith(PREFIX)) return plain;
  const key = deriveKey();
  if (!key) throw new Error('未配置 DATA_ENCRYPTION_KEY / AUTH_SECRET，拒绝明文写入');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf-8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, enc, cipher.getAuthTag()]).toString('base64');
}

function decrypt(value) {
  if (!value || !value.startsWith(PREFIX)) return value || '';
  const key = deriveKey();
  if (!key) return '';
  try {
    const buf = Buffer.from(value.slice(PREFIX.length), 'base64');
    const iv = buf.subarray(0, 12);
    const data = buf.subarray(12, buf.length - 16);
    const tag = buf.subarray(buf.length - 16);
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf-8');
  } catch {
    return '';
  }
}

const mask = (k) => (!k ? '' : k.length <= 8 ? '****' : `${k.slice(0, 3)}…${k.slice(-4)}`);
const readJson = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf-8')) : {});
const writeJson = (f, v) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(v, null, 2), { mode: 0o600 });
};

const doc = readJson(files.secrets);

if (flag('--show')) {
  const llm = doc.llm || {};
  const key = llm.apiKey ? decrypt(llm.apiKey) : '';
  console.log(`默认大模型配置（data/secrets.json）`);
  console.log(`  Key      : ${key ? mask(key) : '(未设置)'}  加密=${llm.apiKey ? llm.apiKey.startsWith(PREFIX) : false}`);
  console.log(`  Base URL : ${llm.baseUrl || '(未设置)'}`);
  console.log(`  Model    : ${llm.model || '(未设置)'}`);
  console.log(`  更新时间 : ${llm.updatedAt || '-'}`);
  process.exit(0);
}

const llm = { ...(doc.llm || {}) };
let changed = false;

const keyOpt = opt('--key');
if (flag('--clear-key')) {
  delete llm.apiKey;
  changed = true;
} else if (keyOpt !== undefined) {
  if (!keyOpt.trim()) throw new Error('--key 不能为空');
  llm.apiKey = encrypt(keyOpt.trim());
  changed = true;
}
const baseOpt = opt('--base-url');
if (baseOpt !== undefined) { llm.baseUrl = baseOpt.trim(); changed = true; }
const modelOpt = opt('--model');
if (modelOpt !== undefined) { llm.model = modelOpt.trim(); changed = true; }

if (!changed) {
  console.error('用法：node scripts/set-llm-config.mjs --key sk-xxx [--base-url URL] [--model NAME]  |  --show  |  --clear-key');
  process.exit(1);
}
llm.updatedAt = new Date().toISOString();
doc.llm = llm;
writeJson(files.secrets, doc);
console.log(`已写入 data/secrets.json（Key 为 AES-256-GCM 密文）：`);
console.log(`  Key      : ${llm.apiKey ? mask(decrypt(llm.apiKey)) : '(未设置)'}`);
console.log(`  Base URL : ${llm.baseUrl || '(未设置)'}`);
console.log(`  Model    : ${llm.model || '(未设置)'}`);
