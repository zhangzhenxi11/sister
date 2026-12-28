/**
 * 发布助手：安全发布（不破坏线上数据）
 *
 * ## 背景（2026-12-28 实测结论）
 * 发布工具是「同步」式的：本地有 `data/` 就上传覆盖线上；本地没有则保留线上。
 * 实测三次：
 *   A. 本地 data/ 为空        → 线上数据被清空
 *   B. 本地 data/ 有标记数据  → 线上被该数据覆盖
 *   C. 本地无 data/ 目录      → 线上数据完整保留 ✔
 *
 * 因此本脚本在发布期间把 `data/` 临时移走，发布结束后恢复。
 *
 * ## 用法
 *   node scripts/deploy-publish.mjs          # 移走 data → 提示手动发布 → 结束后恢复
 *   node scripts/deploy-publish.mjs --restore # 仅恢复（发布中断后补救）
 *
 * 注意：本脚本**不直接调用发布工具**（发布由 WorkBuddy 的部署能力执行）。
 * 它只负责「发布前的准备」与「发布后的恢复」，把危险动作变成显式两步。
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const dataDir = path.join(root, 'data');
const stashDir = path.join(root, '.data-stash');
const flagFile = path.join(root, '.data-stash-active');

function log(msg) { console.log(`[deploy] ${msg}`); }

/** 恢复 data/（幂等：若未移走则跳过） */
function restore() {
  if (!fs.existsSync(stashDir)) {
    log('未发现 .data-stash，无需恢复');
    return;
  }
  if (fs.existsSync(dataDir)) {
    log('⚠️ data/ 已存在（可能已恢复），跳过，避免覆盖');
    return;
  }
  fs.renameSync(stashDir, dataDir);
  if (fs.existsSync(flagFile)) fs.unlinkSync(flagFile);
  log('✓ 已恢复 data/');
}

/** 移走 data/（幂等：若已移走则跳过） */
function stash() {
  if (!fs.existsSync(dataDir)) {
    log('data/ 不存在，无需移走');
    return;
  }
  if (fs.existsSync(stashDir)) {
    log('⚠️ .data-stash 已存在，请先 --restore');
    process.exit(1);
  }
  fs.renameSync(dataDir, stashDir);
  fs.writeFileSync(flagFile, new Date().toISOString());
  log('✓ 已移走 data/ → .data-stash（现在可安全发布）');
}

const args = process.argv.slice(2);

if (args.includes('--restore')) {
  restore();
  process.exit(0);
}

if (args.includes('--stash')) {
  stash();
  process.exit(0);
}

// 默认：检查状态并给出指引
const stashed = fs.existsSync(stashDir);
const hasData = fs.existsSync(dataDir);

log('发布安全助手 — 当前状态：');
log(`  data/          ${hasData ? '存在（发布会覆盖线上数据！）' : '不存在'}`);
log(`  .data-stash    ${stashed ? '存在（data 已移走，可安全发布）' : '不存在'}`);
log('');
log('推荐流程：');
log('  1) node scripts/deploy-publish.mjs --stash     # 移走 data（发布前必做）');
log('  2) 【执行发布】（由 WorkBuddy 部署工具完成）');
log('  3) node scripts/deploy-publish.mjs --restore   # 恢复 data');
log('');
log('⚠️ 若跳过本流程，发布会用本地 data 覆盖线上（群友账号/人格将丢失）');
