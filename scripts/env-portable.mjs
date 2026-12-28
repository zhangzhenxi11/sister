/**
 * 生成可安全传输的 .env 片段（只含敏感项，用于家里/公司两台机器同步配置）
 *
 * ## 为什么不能用「读 .env 文本」的方式
 * 本仓库的 .env 在工具读取时会被自动脱敏改写，解析文本会拿到假值。
 * 所以这里改用 dotenv 加载到 process.env 再取值——那才是应用真实运行时的值。
 *
 * ## 用法
 *   npm run env:portable                # 生成 .env.snippet 并打开记事本
 *   npm run env:portable -- --no-open   # 只生成，不打开
 *   npm run env:portable -- --clean     # 删除片段（传完后务必执行）
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dotenv = require('dotenv');

const root = process.cwd();
const envPath = path.join(root, '.env');
const outPath = path.join(root, '.env.snippet');

const args = process.argv.slice(2);
const noOpen = args.includes('--no-open');
const clean = args.includes('--clean');
const log = (m = '') => console.log(m);

/* ---------- --clean ---------- */
if (clean) {
  if (fs.existsSync(outPath)) {
    fs.unlinkSync(outPath);
    log('✓ 已删除 .env.snippet（明文密钥文件已清除）');
  } else {
    log('没有 .env.snippet 需要删除');
  }
  process.exit(0);
}

if (!fs.existsSync(envPath)) {
  log('❌ 找不到 .env，请先创建');
  process.exit(1);
}

// 从真实运行环境取值（避免被脱敏后的文本干扰）
dotenv.config({ path: envPath, override: true });

/** 必须搬运的敏感项（应用真实读取的名字） */
const SENSITIVE = [
  'OPENAI_API_KEY',
  'GROUP_PASSCODE',
  'ADMIN_PASSCODE',
  'AUTH_SECRET',
  'DATA_ENCRYPTION_KEY',
  'DEV_KEY',
];

/** 参考用非敏感项 */
const REFERENCE = [
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'AUTH_MODE',
  'ALLOW_DEV_LOGIN',
  'SMS_PROVIDER',
  'DAILY_LLM_LIMIT',
  'NODE_ENV',
  'PORT',
  'MAX_FILE_SIZE',
  'UPLOAD_DIR',
  'SELF_STORE',
];

const val = (k) => {
  const v = process.env[k];
  return v === undefined ? '' : String(v).trim();
};

const present = SENSITIVE.filter((k) => val(k));
const missing = SENSITIVE.filter((k) => !val(k) || /^change-me/.test(val(k)));

if (present.length === 0) {
  log('❌ 没有读到任何敏感项，配置可能有问题');
  process.exit(1);
}

/* ---------- 生成 ---------- */
const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
const L = [];
L.push('# ============================================================');
L.push('# 观澜 · 配置搬运片段（敏感项）');
L.push(`# 生成时间：${stamp}`);
L.push('#');
L.push('# 在另一台机器上：把下面的「有效配置」部分整段粘到该机 .env 末尾');
L.push('# 传完立刻删除本文件：npm run env:portable -- --clean');
L.push('# ============================================================');
L.push('');
L.push('# ---------------- 有效配置（复制以下内容）----------------');
L.push('');

for (const k of present) {
  const v = val(k);
  if (k === 'OPENAI_API_KEY') {
    const n = v.split(',').filter(Boolean).length;
    L.push(`# 含 ${n} 把 Key，逗号分隔，额度打满自动切换`);
  }
  L.push(`${k}=${v}`);
  L.push('');
}
L.push('# ---------------- 有效配置结束 ----------------');
L.push('');
L.push('# ---- 非敏感参考（多已存在于 .env.example，可不搬）----');
for (const k of REFERENCE) {
  const v = val(k);
  if (v) L.push(`# ${k}=${v}`);
}

fs.writeFileSync(outPath, L.join('\r\n') + '\r\n', 'utf-8');

/* ---------- 摘要 ---------- */
log('');
log('════════════════════════════════════════════════════════');
log('  配置搬运片段已生成');
log('════════════════════════════════════════════════════════');
log('');
log(`  文件：${path.relative(root, outPath)}`);
log('');
log('  需搬运的敏感项：');
for (const k of present) {
  const v = val(k);
  const extra = k === 'OPENAI_API_KEY' ? `（${v.split(',').filter(Boolean).length} 把 Key）` : `（${v.length} 字符）`;
  log(`    • ${k.padEnd(22)}${extra}`);
}
if (missing.length) {
  log('');
  log('  未配置（不搬）：' + missing.join(', '));
}
log('');
log('  ── 家里那台（Windows）──');
log('');
log('    1) git clone https://github.com/zhangzhenxi11/sister.git');
log('    2) cd sister');
log('    3) copy .env.example .env');
log('    4) notepad .env               ← 粘贴片段里「有效配置」那一段');
log('    5) npm install');
log('    6) npm run check');
log('');
log('  ⚠️ 本文件是明文密钥，别提交、别截图、别发群');
log('     传完立刻删除：npm run env:portable -- --clean');
log('');

if (!noOpen) {
  if (process.platform === 'win32') {
    log('  正在打开记事本…');
    spawn('notepad.exe', [outPath], { detached: true, stdio: 'ignore' }).unref();
  } else {
    log(`  请手动打开：${outPath}`);
  }
}
