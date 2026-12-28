/**
 * 生产启动入口（发布沙箱 / 单端口部署）
 *
 * 背景：沙箱部署器可能残留上一次的 dev 进程（vite/nodemon 占着端口），
 * 直接 `tsx api/server.ts` 会 EADDRINUSE。这里先清掉占端口者、等端口释放，
 * 再拉起 Express（托管 dist + API，监听 PORT）。
 *
 * 启动链（与 Dockerfile 保持一致，均幂等）：
 *   1) seed-knowledge   从 docs/L4 导入九术/L4 知识到 knowledge.db
 *   2) migrate-business 把 data/*.json 导入 business.db（首次为空则建表）
 *   3) server           起服务
 *
 * 为什么必须先跑 1、2：
 *   沙箱首次部署 data/ 是空的新盘，不 seed 则知识库为空 →
 *   第 6 步九术匹配全部"无条目"、第 8 步拿不到 L4 六关卡。
 *   两个脚本都按 hash/主键幂等，重复启动只做增量，不会重复写。
 */
import { spawn, execSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { existsSync } from 'node:fs';

const PORT = Number(process.env.PORT) || 3001;

function freePort(port) {
  // 只杀「占着该端口的旧进程」和「旧 dev 启动器」，不要把自己的进程组连带杀掉
  try { execSync(`fuser -k ${port}/tcp 2>/dev/null || true`, { timeout: 5000 }); } catch { /* ignore */ }
  for (const pat of ['nodemon', 'concurrently', 'vite']) {
    try { execSync(`pkill -f "${pat}" 2>/dev/null || true`, { timeout: 5000 }); } catch { /* ignore */ }
  }
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '0.0.0.0');
  });
}

async function waitFree(port, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await portFree(port)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/** 同步执行一个初始化脚本；失败只告警不阻断（宁可服务起来、功能降级） */
function runInit(label, cmd, args, cwd) {
  console.log(`[start] ${label} ...`);
  try {
    execSync(`"${cmd}" ${args}`, { stdio: 'inherit', timeout: 300_000, env: process.env, cwd: cwd || process.cwd() });
    console.log(`[start] ${label} 完成`);
  } catch (e) {
    console.warn(`[start] ${label} 失败（不阻断启动）：`, e?.message || e);
  }
}

if (process.platform !== 'win32') {
  if (!(await portFree(PORT))) {
    console.log(`[start] 端口 ${PORT} 被占用，清理旧 dev 进程...`);
    freePort(PORT);
    const ok = await waitFree(PORT, 15000);
    if (!ok) console.warn(`[start] 端口 ${PORT} 仍未释放，继续尝试启动（可能 EADDRINUSE）`);
  }
}

// ---- 前端构建产物 ----
// 发布沙箱上传源码时已排除 dist/（构建产物），server.ts 又依赖 dist/ 托管前端，
// 因此这里必须确保 dist 存在，否则线上前端会缺失或停留在旧版。
// 判定：dist/index.html 不存在 → 执行 npm run build（一次约 20-30 秒）。
if (!existsSync(path.join(process.cwd(), 'dist', 'index.html'))) {
  console.log('[start] 前端产物 dist/ 不存在，开始构建（npm run build）...');
  runInit('前端构建', process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build']);
} else {
  console.log('[start] 前端产物 dist/ 已存在，跳过构建');
}

// ---- 初始化数据（幂等，可重复执行）----
runInit('知识库种子导入', process.execPath, ['--import', 'tsx', 'scripts/seed-knowledge.mjs']);
runInit('业务数据迁移', process.execPath, ['scripts/migrate-business.mjs']);

const child = spawn(process.execPath, ['--import', 'tsx', 'api/server.ts'], {
  stdio: 'inherit',
  env: process.env,
});
child.on('exit', (code) => process.exit(code ?? 0));
