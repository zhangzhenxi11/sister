/**
 * 版本信息生成器（2026-12-30 版本化管理）
 *
 * 数据源：
 *   - changelog.json（仓库根目录，人工维护的「用户视角」更新记录）
 *   - git（提交短 hash 与日期，取不到则降级）
 * 产物：
 *   - public/version.json → vite build 时随 public/ 一起进 dist，
 *     前端 fetch('/version.json') 直接读（无需 API）。
 *
 * 版本号规则：v<发布日期>-<提交短hash>（如 v2026.12.30-e17b4b4）
 *   日期随每次生成立即变化，天然递增，无需人工维护 package.json 版本号。
 *
 * 调用时机：发布流程（release.mjs / deploy-go.mjs）自动执行；
 *   也可手动 npm run version:gen（改了 changelog.json 后）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const changelogPath = path.join(root, 'changelog.json');
const outPath = path.join(root, 'public', 'version.json');

function git(cmd) {
  try {
    return execSync(cmd, { cwd: root, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch {
    return '';
  }
}

const commit = git('git rev-parse --short HEAD') || 'unknown';
const commitDate = git('git log -1 --format=%cs') || '';

const now = new Date();
const pad = n => String(n).padStart(2, '0');
const today = `${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(now.getDate())}`;
const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;

let entries = [];
try {
  const parsed = JSON.parse(fs.readFileSync(changelogPath, 'utf-8'));
  if (Array.isArray(parsed)) entries = parsed;
} catch {
  console.warn('[version] changelog.json 缺失或格式错误，将生成空更新记录');
}

const data = {
  version: `v${today}-${commit}`,
  commit,
  commitDate,
  builtAt: `${today} ${time}`,
  entries,
};

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(data, null, 2) + '\n');
console.log(`[version] ${data.version} → public/version.json（${entries.length} 条更新记录）`);
