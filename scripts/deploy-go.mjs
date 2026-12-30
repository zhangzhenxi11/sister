/**
 * 一键发布助手：备份 → 移走 data → 等你发布 → 提示恢复
 *
 * ## 为什么不能完全自动化
 * 发布动作由 WorkBuddy 的部署能力执行（外部工具），脚本无法直接调用。
 * 所以本脚本把「发布前」和「发布后」两段自动化，中间留一个明确的停顿点：
 *
 *   npm run deploy:go
 *     ├─ 1. 自动备份 data（防呆：即使后面出错也有备份）
 *     ├─ 2. 移走 data/（自动停 node 进程）
 *     ├─ 3. 打印「现在去发布」的提示，并等待你按回车
 *     ├─ 4. 你发布完按回车 → 自动恢复 data/
 *     └─ 5. 校验恢复结果（文件数 + 校验和）
 *
 * ## 用法
 *   npm run deploy:go      # 交互式（推荐）
 *   npm run deploy:go -- --yes   # 非交互（移走后立即返回，需手动 restore）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync, spawnSync } from 'node:child_process';
import readline from 'node:readline';
import { checkDeployTarget } from './deploy-guard.mjs';

const root = process.cwd();
const dataDir = path.join(root, 'data');
const stashDir = path.join(root, '.data-stash');
const args = process.argv.slice(2);
const yes = args.includes('--yes');

const log = (m) => console.log(`[deploy:go] ${m}`);
const line = () => console.log('─'.repeat(50));

/** 计算 data/ 下所有 db 文件的合并校验和（用于恢复后比对） */
function fingerprint() {
  const dir = fs.existsSync(dataDir) ? dataDir : null;
  if (!dir) return { count: 0, hash: '-' };
  const files = fs.readdirSync(dir).filter(n => /\.(json|db)$/.test(n));
  const h = crypto.createHash('md5');
  for (const n of files.sort()) {
    h.update(n);
    h.update(fs.readFileSync(path.join(dir, n)));
  }
  return { count: files.length, hash: h.digest('hex').slice(0, 16) };
}

function ask(q) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(q, (a) => { rl.close(); resolve(a); }));
}

function stopAllNode() {
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq node.exe" /FO CSV /NH', { encoding: 'utf-8', shell: 'cmd.exe' });
    const self = String(process.pid);
    const pids = out
      .split('\n')
      .map(l => l.split(',')[1]?.replace(/"/g, '').trim())
      .filter(p => p && /^\d+$/.test(p))
      // ⚠️ 必须排除自身：本脚本就是 node 进程，杀掉自己会导致后续逻辑不执行
      .filter(p => p !== self);
    if (!pids.length) return 0;
    for (const pid of pids) {
      try { execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore', shell: 'cmd.exe' }); } catch { /* ignore */ }
    }
    return pids.length;
  } catch { return 0; }
}

async function main() {
  line();
  log('一键发布：备份 → 移走 data → 发布 → 恢复');
  line();

  // ---- 0. 发布目标护栏（2026-12-29 双机域名分叉后立）----
  // 非生产目录（如家里 E 盘）的发布会落到空沙箱——在这里就拦住。
  {
    const target = checkDeployTarget({ allowAnyApp: args.includes('--allow-any-app') });
    log(target.message);
    if (!target.ok) {
      log('❌ 护栏拦截：此目录不是生产发布目录，已退出');
      process.exit(1);
    }
  }

  // ---- 版本信息生成（非致命：失败仅缺版本号，不阻断发布）----
  try {
    execSync('node scripts/gen-version.mjs', { cwd: root, stdio: 'inherit' });
  } catch { /* 版本生成失败不阻断发布 */ }

  // ---- 0. 前置检查 ----
  if (!fs.existsSync(dataDir)) {
    log('⚠️ data/ 不存在。若已经 stash 过，请先 npm run deploy:restore');
    process.exit(1);
  }
  if (fs.existsSync(stashDir)) {
    log('⚠️ .data-stash 已存在，上次可能未恢复。请先 npm run deploy:restore');
    process.exit(1);
  }

  const before = fingerprint();
  log(`当前 data/：${before.count} 个数据文件，校验和 ${before.hash}`);

  // ---- 1. 备份 ----
  log('');
  log('【1/4】备份数据…');
  const bk = spawnSync(process.execPath, ['scripts/backup-data.mjs'], { stdio: 'inherit' });
  if (bk.status !== 0) {
    log('❌ 备份失败，中止（不冒险发布）');
    process.exit(1);
  }

  // ---- 2. 移走 data ----
  log('');
  log('【2/4】移走 data/（需停掉 node 进程）…');
  const killed = stopAllNode();
  if (killed) log(`  已停止 ${killed} 个 node 进程`);
  // 等待文件句柄释放
  for (let i = 0; i < 20; i++) {
    try { fs.renameSync(dataDir, stashDir); break; } catch {
      try { execSync('ping -n 1 -w 400 127.0.0.1 > nul', { shell: 'cmd.exe' }); } catch { /* ignore */ }
    }
  }
  if (fs.existsSync(dataDir)) {
    log('❌ 移走失败：data/ 仍被占用。请手动关闭所有终端里的 npm run dev 后重试');
    process.exit(1);
  }
  log('✓ data/ 已移走，现在可以安全发布');

  // ---- 3. 等待发布 ----
  log('');
  line();
  log('【3/4】现在去执行发布（WorkBuddy 部署工具）');
  log('');
  log('  ⚠️ 发布完成后，回到这里按回车，我会自动恢复数据');
  line();

  if (yes) {
    log('（--yes 模式：跳过等待，请稍后手动执行 npm run deploy:restore）');
    return;
  }

  await ask('发布完成后按回车继续… ');

  // ---- 4. 恢复 ----
  log('');
  log('【4/4】恢复 data/…');
  fs.renameSync(stashDir, dataDir);
  log('✓ data/ 已恢复');

  const after = fingerprint();
  log('');
  line();
  if (after.count === before.count && after.hash === before.hash) {
    log(`✅ 校验通过：${after.count} 个文件，校验和 ${after.hash}（与发布前一致）`);
  } else {
    log('⚠️ 校验不一致，请检查：');
    log(`  发布前：${before.count} 个，${before.hash}`);
    log(`  恢复后：${after.count} 个，${after.hash}`);
    log('  建议：npm run backup:data -- --list 查看备份，必要时恢复');
  }
  line();
  log('完成。可重新启动本地服务：npm run dev');
}

main().catch((e) => {
  console.error('[deploy:go] 出错：', e.message);
  log('若 data/ 已被移走，请执行 npm run deploy:restore 恢复');
  process.exit(1);
});
