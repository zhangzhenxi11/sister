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
import { readFileSync, readdirSync } from 'node:fs';

/**
 * 端口：优先 process.env.PORT；
 * 未设时 —— Linux（发布沙箱）默认 **3000**（平台探测的端口），Windows 本地默认 3001。
 *
 * ⚠️ 2026-12-30 实测踩坑：沙箱**没有给 PORT 环境变量**（detail 里 `PORT=3001`），
 *    start.mjs 落到 3001 → 平台等 3000 → 60s 超时「port 3000 NOT listening」。
 *    根因就是这里。沙箱必须用 3000。
 */
const PORT = Number(process.env.PORT) || (process.platform === 'win32' ? 3001 : 3000);
// 把选定的端口注入环境变量，供子进程（server.ts）使用（server.ts 也是 process.env.PORT 优先）
if (!process.env.PORT) process.env.PORT = String(PORT);
// 启动横幅（stderr）：发布失败时 detail 里能看到「到底有没有走到 start.mjs」
console.error(
  `[start] === 启动 ${new Date().toISOString()} | PORT=${PORT} | cwd=${process.cwd()} | node=${process.version} | SKIP_WEB_BUILD=${process.env.SKIP_WEB_BUILD || '(未设)'} ===`,
);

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

/**
 * 同步执行一条 shell 命令。
 *
 * @param command 完整命令串（直接交给 sh 执行，不要再加引号包裹）
 * @param fatal   true = 失败即抛出（中断启动）
 *
 * 为什么用完整字符串而非 (cmd, args)：
 *   历史上用 (cmd, args) 时，数组插值会变成逗号（npm run,build），
 *   再包一层引号又变成 ""/path/tsc" ..." —— 两次踩坑。
 *   直接给完整命令串，语义最清晰，不再有拼接歧义。
 *
 * fatal 使用约定：
 *   前端构建用 fatal=true —— 静默失败会直接上线旧版前端（2026-12-28 踩坑），
 *   宁可发布失败暴露问题，也不要"看起来成功但内容是旧的"。
 *   数据初始化类用 fatal=false（服务能起、功能降级优于宕机）。
 */
/**
 * 带时间戳的启动日志（2026-12-30 加）：发布超时 60s 时能看出卡在哪一步。
 * ⚠️ 必须走 **stderr**（console.error）：发布工具失败时只回传 app stderr，
 *    console.log（stdout）在 detail 里看不到（2026-12-30 实测）。
 */
const T0 = Date.now();
function ts() { return `+${((Date.now() - T0) / 1000).toFixed(1)}s`; }
const slog = (m) => console.error(`[start ${ts()}] ${m}`);

function runStep(label, command, fatal = false) {
  slog(`${label} ...`);
  try {
    // 捕获输出而非 inherit：沙箱里 inherit 的输出会丢，失败时看不到真实报错。
    const r = execSync(command, {
      timeout: 300_000,
      env: process.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = String(r || '').trim();
    if (out) console.log(out);
    slog(`${label} 完成`);
  } catch (e) {
    const msg = e?.message || String(e);
    const detail = [e?.stdout, e?.stderr]
      .map((b) => (b ? b.toString() : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
    console.error(`[start] ${label} 失败：${msg}`);
    if (detail) {
      console.error(`[start] ===== ${label} 真实错误输出 =====`);
      console.error(detail.slice(-6000));
      console.error(`[start] ===== 输出结束 =====`);
    } else {
      console.error('[start] （子进程无任何输出，可能是可执行文件不存在）');
    }
    if (fatal) throw new Error(`${label} 失败，中止启动：${msg}`);
    console.warn(`[start] ${label} 失败（不阻断启动）`);
  }
}

if (process.platform !== 'win32') {
  if (!(await portFree(PORT))) {
    slog(`端口 ${PORT} 被占用，清理旧 dev 进程...`);
    freePort(PORT);
    const ok = await waitFree(PORT, 15000);
    if (!ok) console.warn(`[start] 端口 ${PORT} 仍未释放，继续尝试启动（可能 EADDRINUSE）`);
  }
}

// ---- 前端构建产物 ----
// 发布沙箱上传源码时已排除 dist/（构建产物），server.ts 又依赖 dist/ 托管前端。
//
// ⚠️ 为什么**必须无条件构建**，而不是"dist 不存在才构建"：
//   沙箱会复用上次的 sandbox，旧 dist/ 仍在其中 —— 用 existsSync 判断会误判为
//   "已存在"而跳过，导致线上前端停留在旧版（2026-12-28 实际踩坑：改了守卫与
//   审核逻辑，线上 JS 仍是旧文件名、无新代码）。
//   代价：每次发布多约 20-30 秒构建时间，但能确保线上前端与源码一致。
if (process.env.SKIP_WEB_BUILD !== 'true') {
  slog('构建前端产物（tsc + vite build）...');
  // 不经过 npm 包装层，直接执行本地 node_modules 里的可执行文件 ——
  // 避免 "npm run" 在某些环境下解析奇怪（历史上遇到过 npm 命令拼接/路径问题）。
  // fatal=true：构建失败必须暴露，否则会静默上线旧版前端。
  const binDir = path.join(process.cwd(), 'node_modules', '.bin');
  const isWin = process.platform === 'win32';
  const tsc = path.join(binDir, isWin ? 'tsc.cmd' : 'tsc');
  const vite = path.join(binDir, isWin ? 'vite.cmd' : 'vite');
  // 两步分开执行，便于定位是哪一步失败（合成一条 && 时只看得到"命令失败"）。
  // ⚠️ 用 `tsc --noEmit` 而不是 `tsc -b`：
  //   本项目 tsconfig 是 noEmit:true 且没有 composite，`tsc -b` 依赖 .tsbuildinfo
  //   增量缓存，在发布沙箱这种干净环境里会报错导致整个启动中断（2026-12-28 实测）。
  // ⚠️ 类型检查 fatal=false（2026-12-29 踩坑改定）：
  //   发布沙箱是**覆盖式同步**——本地已删除的文件（如 Settings.tsx）会残留在沙箱，
  //   残留文件引用已删除的类型 → tsc 全项目检查报错；但 vite 只打包被引用的文件，
  //   残留文件不影响产物。生产启动不应被这个开发闸门卡死（服务能起优于宕机，
  //   与本文件"数据初始化类 fatal=false"的既有约定一致）。
  //   真正的构建门是下面的 vite build（fatal=true）。
  runStep('类型检查', `"${tsc}" --noEmit`, false);
  runStep('前端构建', `"${vite}" build`, true);
} else {
  slog('SKIP_WEB_BUILD=true，跳过前端构建');
}

// ---- 构建后自检：打印 dist 实际内容，便于确认线上用的是哪一版 ----
try {
  const distDir = path.join(process.cwd(), 'dist');
  const html = readFileSync(path.join(distDir, 'index.html'), 'utf-8');
  const assets = readdirSync(path.join(distDir, 'assets')).filter((f) => f.startsWith('index-'));
  const entry = (html.match(/assets\/index-[A-Za-z0-9_-]+\.js/) || ['(未找到)'])[0];
  slog(`dist 自检：入口 ${entry}；assets=[${assets.join(', ')}]`);
} catch (e) {
  console.warn('[start] dist 自检失败：', e?.message || e);
}

// ---- 初始化数据（幂等，可重复执行）----
runStep('知识库种子导入', `"${process.execPath}" --import tsx scripts/seed-knowledge.mjs`);
runStep('业务数据迁移', `"${process.execPath}" scripts/migrate-business.mjs`);

const child = spawn(process.execPath, ['--import', 'tsx', 'api/server.ts'], {
  stdio: 'inherit',
  env: process.env,
});
child.on('exit', (code) => process.exit(code ?? 0));
