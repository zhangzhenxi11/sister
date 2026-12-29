/**
 * 发布安全助手：确保发布不覆盖线上数据
 *
 * ## 为什么需要它（2026-12-28 三次实验确证）
 * 发布工具是「同步」式：
 *   本地有 data/ → 上传覆盖线上 → 群友账号/聊天记录/人物画像**全部丢失**
 *   本地无 data/ → 线上保留     → 安全
 *
 * 实测：
 *   A. 本地 data/ 为空       → 线上数据被清空
 *   B. 本地 data/ 有标记数据 → 线上被该数据覆盖
 *   C. 本地无 data/ 目录     → 线上数据完整保留 ✔
 *
 * ## 用法
 *   npm run deploy:stash     # 移走 data/（必要时自动停掉本地服务）
 *   npm run deploy:restore   # 发布后恢复 data/
 *   npm run deploy:status    # 查看当前状态
 *
 * ## 为什么需要"停服务"
 * Windows 下服务运行时占用 data/ 内文件，rename 会报 EPERM。
 * 本脚本会先尝试停掉占用 3001 端口的 node 进程。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { checkDeployTarget } from './deploy-guard.mjs';

const root = process.cwd();
const dataDir = path.join(root, 'data');
const stashDir = path.join(root, '.data-stash');
const flagFile = path.join(root, '.data-stash-active');

function log(msg) { console.log(`[deploy] ${msg}`); }

/** 恢复 data/（幂等：若未移走则跳过） */
function restore() {
  if (!fs.existsSync(stashDir)) {
    if (fs.existsSync(dataDir)) log('data/ 已在原位，无需恢复');
    else log('⚠️ data/ 与 .data-stash 都不存在！请检查是否有备份');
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

/**
 * 尝试停掉所有 node 进程（Windows）。
 *
 * 为什么是"所有"而不是只 3001：
 * Vite（前端）和 nodemon（后端）都是 node 进程，都会持有 data/ 下的文件句柄。
 * 实测只停 3001 仍会 EPERM（Vite/nodemon 子进程仍在）。
 *
 * 注意：发布本身不需要本地服务运行（发布是上传源码），
 * 所以停服务是安全的、可恢复的（发布后用 npm run dev 重启即可）。
 */
function stopLocalServer() {
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq node.exe" /FO CSV /NH', {
      encoding: 'utf-8',
      shell: 'cmd.exe',
    });
    const pids = out
      .split('\n')
      .map(l => l.split(',')[1]?.replace(/"/g, '').trim())
      .filter(p => p && /^\d+$/.test(p))
      // ⚠️ 必须排除自身：本脚本就是 node 进程
      .filter(p => p !== String(process.pid));
    if (pids.length === 0) {
      log('未发现运行中的 node 进程');
      return true;
    }
    for (const pid of pids) {
      try { execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore', shell: 'cmd.exe' }); } catch { /* ignore */ }
    }
    log(`✓ 已停止 ${pids.length} 个 node 进程（PID: ${pids.join(', ')}）`);
    return true;
  } catch {
    return false;
  }
}

/** 移走 data/（幂等；被占用时自动尝试停服务） */
function stash(autoStop = true) {
  if (!fs.existsSync(dataDir)) {
    log('data/ 不存在，无需移走');
    return true;
  }
  if (fs.existsSync(stashDir)) {
    log('⚠️ .data-stash 已存在，请先运行 npm run deploy:restore');
    return false;
  }

  const tryRename = () => {
    fs.renameSync(dataDir, stashDir);
    fs.writeFileSync(flagFile, new Date().toISOString());
  };

  try {
    tryRename();
  } catch (e) {
    if ((e.code === 'EPERM' || e.code === 'EBUSY') && autoStop) {
      log('data/ 被占用（本地服务在运行），尝试停止服务…');
      const stopped = stopLocalServer();
      if (!stopped) {
        log('❌ 无法自动停止服务。请手动停止 npm run dev 后重试。');
        return false;
      }
      const deadline = Date.now() + 8000;
      let ok = false;
      while (Date.now() < deadline) {
        try { tryRename(); ok = true; break; } catch {
          try { execSync('ping -n 1 -w 500 127.0.0.1 > nul', { shell: 'cmd.exe' }); } catch { /* ignore */ }
        }
      }
      if (!ok) {
        log('❌ 移动失败：data/ 仍被占用，请手动停止所有 node 进程后重试');
        return false;
      }
    } else {
      log(`❌ 移动失败：${e.code || e.message}`);
      return false;
    }
  }
  log('✓ 已移走 data/ → .data-stash（现在可安全发布）');
  log('  发布完成后执行：npm run deploy:restore');
  return true;
}

const args = process.argv.slice(2);

if (args.includes('--restore')) { restore(); process.exit(0); }
if (args.includes('--stash')) {
  // 发布目标护栏（2026-12-29）：非生产目录的发布直接拦截，不进入 stash 流程
  const target = checkDeployTarget({ allowAnyApp: args.includes('--allow-any-app') });
  log(target.message);
  if (!target.ok) {
    log('❌ 发布目标护栏拦截：此目录不是生产发布目录，已阻止');
    process.exit(1);
  }
  process.exit(stash(true) ? 0 : 1);
}

// 默认：状态
const hasData = fs.existsSync(dataDir);
const stashed = fs.existsSync(stashDir);
const target = checkDeployTarget({ allowAnyApp: true });

log('发布安全助手 — 当前状态：');
log(`  发布目标      ${target.bound ? `${target.bound.appName}（${target.bound.appId}）` : '无绑定（发布会新建应用！）'}`);
log(`  data/          ${hasData ? '存在（发布会覆盖线上数据！）' : '不存在'}`);
log(`  .data-stash    ${stashed ? '存在（data 已移走，可安全发布）' : '不存在'}`);
log('');
log('标准流程：');
log('  1) npm run deploy:stash     # 移走 data（会自动停掉本地服务）');
log('  2) 【执行发布】');
log('  3) npm run deploy:restore   # 恢复 data');
log('');
log('⚠️ 若跳过本流程，发布会用本地 data 覆盖线上（群友账号/人格/聊天将丢失）');
