/**
 * 生产启动入口（发布沙箱 / 单端口部署）
 *
 * 背景：沙箱部署器可能残留上一次的 dev 进程（vite/nodemon 占着端口），
 * 直接 `tsx api/server.ts` 会 EADDRINUSE。这里先清掉占端口者、等端口释放，
 * 再拉起 Express（托管 dist + API，监听 PORT）。
 */
import { spawn, execSync } from 'node:child_process';
import net from 'node:net';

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

if (process.platform !== 'win32') {
  if (!(await portFree(PORT))) {
    console.log(`[start] 端口 ${PORT} 被占用，清理旧 dev 进程...`);
    freePort(PORT);
    const ok = await waitFree(PORT, 15000);
    if (!ok) console.warn(`[start] 端口 ${PORT} 仍未释放，继续尝试启动（可能 EADDRINUSE）`);
  }
}

const child = spawn(process.execPath, ['--import', 'tsx', 'api/server.ts'], {
  stdio: 'inherit',
  env: process.env,
});
child.on('exit', (code) => process.exit(code ?? 0));
