/**
 * 发布前安全检查：防止「本地 data/ 覆盖线上」导致用户数据丢失。
 *
 * ## 背景（2026-12-28 三次实验确证）
 * 发布工具是「同步」式：
 *   本地有 data/  → 上传覆盖线上 → 群友账号/聊天/画像**全丢**
 *   本地无 data/  → 线上保留     → 安全
 *
 * 因此发布前必须执行 `npm run deploy:stash` 把 data/ 移走。
 * 本脚本在 `npm start`（生产启动）和 `npm run build` 前置检查中提醒，
 * 避免"忘了移走就发布"。
 *
 * ## 用法
 *   node scripts/check-data-safety.mjs           # 检查（默认）
 *   node scripts/check-data-safety.mjs --strict  # 严格模式：有 data 就退出码 1
 *
 * ## 何时安全？
 *   - 本地无 data/ 目录（已 stash）→ 安全
 *   - 有 .data-stash 标记        → 已 stash，安全
 *   - 有 data/ 但内容为空        → 仍不安全（空也会覆盖线上为空）
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const dataDir = path.join(root, 'data');
const stashDir = path.join(root, '.data-stash');
const strict = process.argv.includes('--strict');

const hasData = fs.existsSync(dataDir);
const hasStash = fs.existsSync(stashDir);

/** 统计 data/ 里的业务数据量（判断是否"真的为空"） */
function countBusinessFiles() {
  if (!hasData) return { total: 0, nonEmpty: 0 };
  let total = 0;
  let nonEmpty = 0;
  try {
    for (const name of fs.readdirSync(dataDir)) {
      // 只算会承载用户数据的文件类型
      if (!/\.(json|db)$/.test(name)) continue;
      if (name === '.gitkeep') continue;
      total += 1;
      const p = path.join(dataDir, name);
      if (fs.statSync(p).size > 4) nonEmpty += 1; // 2 字节的 [] 视为空
    }
  } catch {
    /* ignore */
  }
  return { total, nonEmpty };
}

const { total, nonEmpty } = countBusinessFiles();

console.log('');
console.log('════════════════════════════════════════════');
console.log('  发布前数据安全检查');
console.log('════════════════════════════════════════════');
console.log(`  data/ 目录      ${hasData ? '存在' : '不存在'}`);
console.log(`  .data-stash     ${hasStash ? '存在（已 stash）' : '不存在'}`);
console.log(`  业务数据文件    ${total} 个（其中非空 ${nonEmpty} 个）`);
console.log('');

if (hasData && !hasStash) {
  console.log('  ❌ 不安全：本地 data/ 存在，发布会覆盖线上数据！');
  console.log('');
  console.log('  请先执行：');
  console.log('    npm run deploy:stash');
  console.log('');
  console.log('  然后发布，发布后执行：');
  console.log('    npm run deploy:restore');
  console.log('════════════════════════════════════════════');
  console.log('');
  if (strict) process.exit(1);
} else if (hasStash && !hasData) {
  console.log('  ✅ 安全：data/ 已移走（.data-stash 存在），可放心发布');
  console.log('');
  console.log('  发布完成后记得恢复：');
  console.log('    npm run deploy:restore');
  console.log('════════════════════════════════════════════');
  console.log('');
} else if (!hasData && !hasStash) {
  console.log('  ✅ 安全：本地无 data/ 目录');
  console.log('════════════════════════════════════════════');
  console.log('');
} else {
  // 两者都存在：异常状态
  console.log('  ⚠️ 异常：data/ 与 .data-stash 同时存在');
  console.log('  可能上次 stash 后未恢复，或恢复失败。请人工确认后处理。');
  console.log('════════════════════════════════════════════');
  console.log('');
  if (strict) process.exit(1);
}
