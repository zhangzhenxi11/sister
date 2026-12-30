/**
 * 上线一键流程（开发完 → 发布上线）
 *
 * ## 一句话
 *   npm run release
 * 把「验证 → 提交 → 备份 → 移走 data → 等你发布 → 恢复 → 校验 → 推送」串成一条命令。
 *
 * ## 为什么必须移走 data/
 * 发布工具是「同步」式的（2026-12-28 三次实验确证）：
 *   本地有 data/  → 上传覆盖线上 → 群友账号/聊天/画像全部丢失
 *   本地无 data/  → 线上完整保留 ✔
 * 所以「发布前移走、发布后拿回」是这个脚本存在的唯一理由。
 *
 * ## 用法
 *   npm run release               # 完整流程（推荐）
 *   npm run release -- --dry-run  # 只体检不动作（第一条命令先跑这个）
 *   npm run release -- --yes      # 不问确认（CI/自动化）
 *   npm run release -- --no-test  # 跳过测试与类型检查（不推荐）
 *   npm run release -- --no-push  # 不自动 git push
 *
 * ## 中断了怎么办
 *   任何一步失败，data/ 都可能停在 .data-stash 里。脚本会打印恢复命令；
 *   也可以直接：npm run deploy:restore
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync, spawnSync } from 'node:child_process';
import readline from 'node:readline';
import { checkDeployTarget } from './deploy-guard.mjs';

/**
 * ★ 发布必须在 D 盘目录（D:\MyCode\sisterPrj）发起 —— 2026-12-30 用户定
 *
 * 发布工具的目标应用按「发起机器上的目录」查表（客户端隔离）：
 *   - 家里 E:\MyCodeprj\sister → 无生产映射（会新建 app / 落到已删的 57818）
 *   - 公司 D:\MyCode\sisterPrj → guanlan-app（生产，群友数据所在）
 * 所以在 E 盘跑 release 时：先 `npm run sync:d` 把改动同步到 D 盘，再 chdir 切过去，
 * 后续所有步骤（护栏 / 提交 / stash / 发布 / 恢复）都在 D 盘执行。
 * 已在 D 盘则什么都不做（零开销）。
 */
const args = process.argv.slice(2);
const hasArg = (f) => args.includes(f);
function isUnderDir(cwd, dir) {
  const a = String(cwd || '').replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase();
  const b = String(dir || '').replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase();
  return a === b || a.startsWith(b + '\\');
}
const D_RELEASE_DIR = process.env.RELEASE_DIR || 'D:\\MyCode\\sisterPrj';
// --dry-run（体检）不动任何东西 → 不触发同步
if (!hasArg('--dry-run') && !hasArg('--no-sync-d') && !isUnderDir(process.cwd(), D_RELEASE_DIR)) {
  if (fs.existsSync(D_RELEASE_DIR)) {
    console.log('[release] 当前目录不是 D 盘发布目录 → 先同步（sync:d）…');
    const r = spawnSync(process.execPath, [path.join(process.cwd(), 'scripts', 'sync-to-d.mjs')], {
      stdio: 'inherit',
    });
    if (r.status === 0) {
      process.chdir(D_RELEASE_DIR);
      console.log(`[release] ✓ 已同步并切换到发布目录：${D_RELEASE_DIR}`);
    } else {
      console.error('[release] ❌ 同步到 D 盘失败，中止（未改动任何东西）');
      process.exit(1);
    }
  } else {
    console.error(`[release] ❌ 找不到发布目录 ${D_RELEASE_DIR}（先跑一次脚本或手动建好后重试）`);
    process.exit(1);
  }
} else if (hasArg('--no-sync-d')) {
  console.log('[release] --no-sync-d：跳过同步，在当前目录继续');
} else if (hasArg('--dry-run') && !isUnderDir(process.cwd(), D_RELEASE_DIR)) {
  console.log('[release] --dry-run：体检模式不触发同步（仍在当前目录检查）');
}

const root = process.cwd();
const dataDir = path.join(root, 'data');
const stashDir = path.join(root, '.data-stash');
const has = hasArg;
const DRY = has('--dry-run');
const YES = has('--yes');
const SKIP_TEST = has('--no-test');
const SKIP_PUSH = has('--no-push');

/* ---------------- 输出 ---------------- */
const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m',
};
const log = (m = '') => console.log(m);
const step = (n, t) => log(`\n${C.cyan}${C.bold}[${n}/8] ${t}${C.reset}`);
const ok = (m) => log(`  ${C.green}✓${C.reset} ${m}`);
const warn = (m) => log(`  ${C.yellow}⚠${C.reset} ${m}`);
const bad = (m) => log(`  ${C.red}✗${C.reset} ${m}`);
const dim = (m) => log(`  ${C.dim}${m}${C.reset}`);
const hr = () => log(C.dim + '─'.repeat(58) + C.reset);

/** 是否处于交互式终端（管道/重定向时 readline 会秒回空，导致流程静默跳步） */
function isTTY() {
  return Boolean(process.stdin.isTTY);
}

/**
 * 提问。可留空时返回 ''。
 * 关键：非交互环境（管道、重定向、CI）且不允许留空时直接报错退出，
 * 绝不让 readline 拿到 EOF 后静默继续——否则会跳步执行后续危险操作。
 */
function ask(q, { allowEmpty = true } = {}) {
  if (!isTTY() && !allowEmpty) {
    die('当前非交互式终端，无法确认。请在真实终端里运行，或显式加 --yes', false);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((r) => rl.question(q, (a) => { rl.close(); r(a.trim()); }));
}

/**
 * 带超时的提问。超时返回 null。
 *
 * ## 为什么需要
 * 实测事故：用户在 [5/8] 等待提示处没按回车就去干别的了，
 * 脚本一直挂着，data/ 长时间停在 .data-stash 里（数据虽在但不在原位，服务会读不到）。
 * 超时后由调用方自动恢复数据，避免这种悬空状态。
 */
function askWithTimeout(q, timeoutMs) {
  if (!isTTY()) die('当前非交互式终端，无法确认发布状态。请在真实终端里运行', false);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      rl.close();
      resolve(null);
    }, timeoutMs);
    rl.question(q, (a) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      rl.close();
      resolve(a.trim());
    });
  });
}

/** 致命错误：打印恢复指引后退出 */
function die(msg, withRestoreHint = true) {
  log('');
  bad(msg);
  if (withRestoreHint) {
    warn('如果 data/ 已不在原位，执行：npm run deploy:restore');
    warn('查看备份：npm run backup:data -- --list');
  }
  process.exit(1);
}

function run(cmd, opts = {}) {
  const r = spawnSync(cmd, { stdio: 'inherit', shell: true, ...opts });
  return r.status === 0;
}

/**
 * 直接调用 node_modules/.bin 下的可执行文件，**不经 npm**。
 *
 * ## 为什么不写 npm run xxx
 * 本脚本本身就是 `npm run release` 启动的，再调 `npm run build` 就是
 * npm → node → npm → node 三层套娃：慢、错误码被 npm 的 "npm ERR!" 包装、
 * 中断时留下孤儿进程。直接 spawn 二进制最干净。
 *
 * ## Windows 的坑（实测 EINVAL）
 * Node 18+ 出于安全考虑禁止 spawnSync 直接执行 `.cmd`/`.bat`（CVE-2024-27980），
 * 会抛 EINVAL。必须显式用 cmd.exe /c 包一层。
 */
const BIN = path.join(root, 'node_modules', '.bin');

function binPath(name) {
  return process.platform === 'win32' ? path.join(BIN, `${name}.cmd`) : path.join(BIN, name);
}

/** 直接跑本地二进制；失败返回 false */
function runBin(name, binArgs = [], opts = {}) {
  const exe = binPath(name);
  if (!fs.existsSync(exe)) {
    bad(`找不到 ${name}（${path.relative(root, exe)}）—— 先执行 npm install`);
    return false;
  }
  let r;
  if (process.platform === 'win32') {
    // .cmd 必须经 cmd.exe 执行。
    // ⚠️ 实测：把「exe + 参数」拼成一整串传给 /c 会让 cmd 的引号解析出错，
    //    无端返回 1（tsc 明明 0 错误）。必须把 exe 和每个参数分开传。
    r = spawnSync('cmd.exe', ['/d', '/s', '/c', exe, ...binArgs], { stdio: 'inherit', ...opts });
  } else {
    r = spawnSync(exe, binArgs, { stdio: 'inherit', ...opts });
  }
  if (r.error) {
    bad(`无法启动 ${name}：${r.error.code || r.error.message}`);
    return false;
  }
  return r.status === 0;
}

/** 直接跑 node 脚本（不经 npm，也不经 .cmd） */
function runNode(scriptRelPath, scriptArgs = [], opts = {}) {
  const r = spawnSync(process.execPath, [path.join(root, scriptRelPath), ...scriptArgs], {
    stdio: 'inherit',
    ...opts,
  });
  if (r.error) {
    bad(`无法启动 ${scriptRelPath}：${r.error.code || r.error.message}`);
    return false;
  }
  return r.status === 0;
}

function capture(cmd) {
  try {
    return execSync(cmd, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

/** data/ 下数据文件指纹（用于恢复后比对） */
function fingerprint(dir) {
  if (!fs.existsSync(dir)) return { count: 0, hash: '-', bytes: 0 };
  const files = fs.readdirSync(dir)
    .filter((n) => /\.(json|db)$/.test(n))
    .filter((n) => fs.statSync(path.join(dir, n)).isFile());
  const h = crypto.createHash('md5');
  let bytes = 0;
  for (const n of files.sort()) {
    const p = path.join(dir, n);
    h.update(n);
    h.update(fs.readFileSync(p));
    bytes += fs.statSync(p).size;
  }
  return { count: files.length, hash: h.digest('hex').slice(0, 12), bytes };
}

/** 统计 data/ 里「有内容」的业务数据（判断本机是不是空库） */
function businessDataSummary() {
  if (!fs.existsSync(dataDir)) return { files: [], users: 0, convs: 0 };
  const files = fs.readdirSync(dataDir).filter((n) => /\.(json|db)$/.test(n));
  const readArr = (name) => {
    const p = path.join(dataDir, name);
    if (!fs.existsSync(p)) return [];
    try {
      const v = JSON.parse(fs.readFileSync(p, 'utf-8'));
      return Array.isArray(v) ? v : [];
    } catch { return []; }
  };
  return {
    files,
    users: readArr('users.json').length,
    convs: readArr('conversations.json').length,
  };
}

function stopAllNode() {
  if (process.platform !== 'win32') {
    try { execSync('pkill -f "node .*nodemon|vite"', { stdio: 'ignore' }); } catch { /* ignore */ }
    return 0;
  }
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq node.exe" /FO CSV /NH', {
      encoding: 'utf-8', shell: 'cmd.exe',
    });
    const self = String(process.pid);
    const pids = out.split('\n')
      .map((l) => l.split(',')[1]?.replace(/"/g, '').trim())
      .filter((p) => p && /^\d+$/.test(p) && p !== self);
    for (const pid of pids) {
      try { execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore', shell: 'cmd.exe' }); } catch { /* ignore */ }
    }
    return pids.length;
  } catch { return 0; }
}

/* ================================================================
 * 主流程
 * ================================================================ */
async function main() {
  log('');
  log(C.bold + '═'.repeat(58) + C.reset);
  log(C.bold + '  观澜 · 上线一键流程' + C.reset + (DRY ? C.yellow + '   （体检模式，不会改动任何东西）' + C.reset : ''));
  log(C.bold + '═'.repeat(58) + C.reset);

  /* ---------- 0. 前置体检 ---------- */
  step(0, '环境体检');

  if (!fs.existsSync(path.join(root, 'package.json'))) {
    die('当前目录不是项目根目录（找不到 package.json）', false);
  }

  // ---- 发布目标护栏（2026-12-29 双机域名分叉后立）----
  // 部署工具按「发起目录」解析目标应用：非生产目录发布会落到空沙箱或新建应用。
  // 护栏强制确认落点；要更新非生产应用需显式 --allow-any-app。
  {
    const target = checkDeployTarget({ allowAnyApp: has('--allow-any-app') });
    if (target.ok) ok(target.message);
    else {
      bad(target.message);
      bad('已阻止本次上线（发布目标不是生产环境）');
      process.exit(1);
    }
  }

  // ---- 版本信息生成（2026-12-30 版本化管理）----
  // 每次发布自动刷新 public/version.json（版本号 = 发布日期+提交hash），
  // 非致命：生成失败仅缺版本号，不阻断发布。
  try {
    execSync('node scripts/gen-version.mjs', { cwd: root, stdio: 'inherit' });
  } catch { /* 版本生成失败不阻断发布 */ }

  // ---- 并发锁 ----
  // 实测教训：两个 release 同时跑时，两个 tsc 抢同一个 node_modules/.tmp 缓存，
  // 会互相破坏导致「明明 0 错误却返回非 0」的假失败。必须禁止并发。
  const lockFile = path.join(root, '.release.lock');
  if (fs.existsSync(lockFile)) {
    let info = '';
    try { info = fs.readFileSync(lockFile, 'utf-8').trim(); } catch { /* ignore */ }
    const pid = Number(info.split(/\s+/)[0]);
    let alive = false;
    if (pid) {
      try { process.kill(pid, 0); alive = true; } catch { alive = false; }
    }
    if (alive) {
      die(`已有另一个上线流程在运行（PID ${pid}），请等它结束或手动关闭`, false);
    }
    warn('发现上次残留的锁文件（进程已不存在），自动清理');
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
  }
  if (!DRY) {
    fs.writeFileSync(lockFile, `${process.pid} ${new Date().toISOString()}`);
    const release_ = () => { try { fs.unlinkSync(lockFile); } catch { /* ignore */ } };
    process.on('exit', release_);
    process.on('SIGINT', () => { release_(); process.exit(130); });
    process.on('SIGTERM', () => { release_(); process.exit(143); });
  }

  // 上次没恢复完就再跑 → 先把 data 拿回来，否则后面全乱
  if (fs.existsSync(stashDir) && !fs.existsSync(dataDir)) {
    warn('.data-stash 存在但 data/ 不在 → 上次流程没走完');
    if (DRY) { dim('体检模式：将自动恢复 data/'); }
    else {
      fs.renameSync(stashDir, dataDir);
      ok('已自动恢复 data/（上次中断的收尾）');
    }
  }
  if (fs.existsSync(stashDir) && fs.existsSync(dataDir)) {
    die('.data-stash 与 data/ 同时存在，状态异常。请人工检查后再跑', false);
  }

  const gitBranch = capture('git rev-parse --abbrev-ref HEAD') || '(unknown)';
  const dirty = capture('git status --porcelain');
  const ahead = capture('git rev-list --count @{u}..HEAD');
  const behind = capture('git rev-list --count HEAD..@{u}');

  ok(`项目根目录：${root}`);
  ok(`Git 分支：${gitBranch}`);
  if (dirty) warn(`有 ${dirty.split('\n').length} 个文件未提交（第 2 步会提交）`);
  else dim('工作区干净，无未提交改动');

  if (behind && Number(behind) > 0) {
    warn(`落后远程 ${behind} 个提交 —— 建议先 git pull，否则推送会被拒`);
  }
  if (ahead && Number(ahead) > 0) dim(`领先远程 ${ahead} 个提交（第 8 步推送）`);

  // 本机业务数据一览（这是「发布会不会覆盖线上」的关键输入）
  const biz = businessDataSummary();
  log('');
  log('  本机 data/ 现状：');
  dim(`数据文件 ${biz.files.length} 个 · 用户 ${biz.users} 条 · 会话 ${biz.convs} 条`);
  if (biz.users === 0 && biz.convs === 0) {
    dim('本机是空库或仅本地调试数据 → 无论是否移走，都不会冲掉线上群友数据（但流程仍会移走）');
  } else {
    warn('本机有业务数据 → 如果不移走 data/，这些数据会覆盖线上，群友数据全丢！');
  }

  if (DRY) {
    log('');
    hr();
    log(C.green + '体检完成，一切就绪。' + C.reset);
    dim('去掉 --dry-run 即可正式执行：npm run release');
    hr();
    return;
  }

  if (!YES) {
    log('');
    const a = await ask(`  确认开始上线流程？(y/N) `, { allowEmpty: false });
    if (!/^y(es)?$/i.test(a)) { log('\n已取消，未做任何改动。'); return; }
  }
  /* ---------- 1. 本地验证 ---------- */
  step(1, '本地验证（类型检查 + 测试 + 构建）');
  if (SKIP_TEST) {
    warn('已跳过类型检查与测试（--no-test）');
  } else {
    ok('类型检查 tsc --noEmit …');
    if (!runBin('tsc', ['--noEmit'])) die('类型检查未通过，修好再来（数据未动）', false);

    // 测试文件：直接 glob，不经 npm，也不用 shell 展开
    const testDir = path.join(root, 'api', 'tests');
    const testFiles = fs.existsSync(testDir)
      ? fs.readdirSync(testDir).filter((f) => f.endsWith('.test.ts')).map((f) => path.join(testDir, f))
      : [];
    if (testFiles.length === 0) {
      warn('没找到测试文件，跳过测试');
    } else {
      ok(`测试 ${testFiles.length} 个文件 …`);
      if (!runBin('tsx', ['--test', ...testFiles])) die('测试未通过，修好再来（数据未动）', false);
    }
    ok('类型检查 + 测试全过');
  }

  // 构建验证：能构建才可能发布成功
  ok('构建 tsc -b + vite build …');
  if (!runBin('tsc', ['-b'])) die('构建失败（tsc -b），修好再来（数据未动）', false);
  if (!runBin('vite', ['build'])) die('生产构建失败（vite build），修好再来（数据未动）', false);
  ok('构建通过');

  /* ---------- 2. 提交代码 ---------- */
  step(2, '提交代码');
  if (gitBranch !== 'main' && gitBranch !== 'master') {
    warn(`当前在 ${gitBranch} 分支，通常应该在家里的 main 上发布`);
    if (!YES) {
      const a = await ask('  仍要继续？(y/N) ', { allowEmpty: false });
      if (!/^y(es)?$/i.test(a)) { log('\n已取消，数据未动。'); return; }
    }
  }

  let commitMsg = '';
  if (dirty) {
    if (!YES) {
      commitMsg = await ask('  提交说明（留空则自动生成）: ');
    }
    if (!commitMsg) {
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      commitMsg = `chore: 上线 ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }
    // 只提交代码：data/ 里该进 Git 的 JSON 会自动带上（.db 已被 .gitignore 排除）
    if (!run('git add -A')) die('git add 失败', false);
    if (!run(`git commit -m ${JSON.stringify(commitMsg)}`)) die('git commit 失败', false);
    ok(`已提交：${commitMsg}`);
  } else {
    dim('无改动，跳过提交');
  }

  /* ---------- 3. 备份本地数据 ---------- */
  step(3, '备份本地 data/');
  if (!runNode('scripts/backup-data.mjs')) die('备份失败，中止（不冒险发布）');
  ok('本地备份完成（data/backups/）');

  /* ---------- 4. 移走 data/ ---------- */
  step(4, '移走 data/（发布安全的关键一步）');
  const before = fingerprint(dataDir);
  dim(`移走前：${before.count} 个数据文件，校验和 ${before.hash}`);

  // 用已有脚本，它已处理「被占用→自动停服务」的重试逻辑
  if (!runNode('scripts/deploy-publish.mjs', ['--stash'])) {
    die('移走 data/ 失败。请关掉所有 npm run dev / 终端后重试');
  }
  if (fs.existsSync(dataDir)) die('移走后 data/ 仍然存在，中止');
  ok('data/ 已移走 → 现在发布不会覆盖线上任何数据');

  /* ---------- 5. 人工发布 ---------- */
  step(5, '执行发布（这一步必须你来做）');
  log('');
  log(`  ${C.yellow}${C.bold}╔════════════════════════════════════════════════╗${C.reset}`);
  log(`  ${C.yellow}${C.bold}║  脚本已停在这里，正在等你手动发布             ║${C.reset}`);
  log(`  ${C.yellow}${C.bold}║                                                ║${C.reset}`);
  log(`  ${C.yellow}${C.bold}║  1. 打开 WorkBuddy，点「发布到沙箱」           ║${C.reset}`);
  log(`  ${C.yellow}${C.bold}║  2. 等它发布完成                               ║${C.reset}`);
  log(`  ${C.yellow}${C.bold}║  3. 回到这个窗口，按【回车】继续               ║${C.reset}`);
  log(`  ${C.yellow}${C.bold}╚════════════════════════════════════════════════╝${C.reset}`);
  log('');
  log(`  ${C.bold}⚠ 你的 data/ 现在被暂存在 .data-stash，发布不会覆盖线上数据${C.reset}`);
  log(`  ${C.dim}线上入口：https://guanlan-app.app.workbuddy.host/?sharecode=PC6JWP7PZM${C.reset}`);
  log(`  ${C.dim}线上后台：https://guanlan-app.app.workbuddy.host/admin?sharecode=PC6JWP7PZM${C.reset}`);
  hr();

  if (!YES) {
    // 这一问是「发布完成了吗」：静默跳过会导致没发布就恢复数据，必须真人在场
    if (!isTTY()) die('非交互式终端无法确认发布状态，请到真实终端重跑');

    // 超时保护：30 分钟内没操作就自动恢复数据，绝不让 data 长期停在 stash
    const TIMEOUT_MS = 30 * 60 * 1000;
    const a = await askWithTimeout(
      `\n  ${C.bold}发布完成后按【回车】继续${C.reset}（输入 n 中止）: `,
      TIMEOUT_MS
    );
    if (a === null) {
      warn('等待超时（30 分钟未操作）→ 自动恢复 data/');
      runNode('scripts/deploy-publish.mjs', ['--restore']);
      die('已恢复数据。若你之后发布了，请重新跑一次上线流程', false);
    }
    if (/^n(o)?$/i.test(a)) {
      log('');
      warn('已中止。正在自动恢复 data/…');
      runNode('scripts/deploy-publish.mjs', ['--restore']);
      warn('数据已恢复。下次继续时重新跑上线流程即可。');
      process.exit(1);
    }
  } else {
    dim('--yes 模式：跳过发布确认等待');
  }

  /* ---------- 6. 恢复 data/ ---------- */
  step(6, '恢复 data/');
  if (!runNode('scripts/deploy-publish.mjs', ['--restore'])) die('恢复失败！立即执行 npm run backup:data -- --list 查看备份');

  const after = fingerprint(dataDir);
  if (after.count === before.count && after.hash === before.hash) {
    ok(`校验通过：${after.count} 个文件，校验和 ${after.hash}（与移走前一致）`);
  } else {
    bad('校验不一致！');
    dim(`移走前：${before.count} 个，${before.hash}`);
    dim(`恢复后：${after.count} 个，${after.hash}`);
    die('请用 npm run backup:data -- --list 检查备份后人工恢复');
  }

  /* ---------- 7. 线上自检 ---------- */
  step(7, '线上自检');
  dim('给出两条命令，你可在另一个终端验证（本步不阻塞）');
  log('');
  log(`  ${C.dim}curl "${'https://guanlan-app.app.workbuddy.host/api/health?sharecode=PC6JWP7PZM'}"${C.reset}`);
  log(`  ${C.dim}然后浏览器打开线上后台，确认群友还在、待审核列表正常${C.reset}`);
  if (!fs.existsSync(path.join(root, 'data', 'users.json'))) {
    dim('（本机 users.json 不存在是正常的：线上群友数据在他们那里）');
  }

  /* ---------- 8. 推送 ---------- */
  step(8, '推送到远程');
  if (SKIP_PUSH) {
    warn('已跳过（--no-push），记得稍后手动 git push');
  } else {
    const n = Number(capture('git rev-list --count @{u}..HEAD') || 0);
    if (n === 0) {
      dim('没有待推送提交');
    } else if (!run('git push')) {
      warn(`推送失败（网络或远程拒绝），本地提交是完整的`);
      dim(`稍后重试：git push`);
    } else {
      ok(`已推送 ${n} 个提交`);
    }
  }

  /* ---------- 收尾 ---------- */
  log('');
  log(C.bold + '═'.repeat(58) + C.reset);
  log(C.green + C.bold + '  ✅ 上线流程完成' + C.reset);
  log(C.bold + '═'.repeat(58) + C.reset);
  log('');
  dim('接下来：');
  dim('  1. 在群里发地址，让群友用口令注册');
  dim('  2. 后台审核新申请（群口令需你手动批准）');
  dim('  3. 本地继续开发：npm run dev');
  log('');
}

main().catch((e) => {
  console.error('\n[release] 异常：', e.message);
  log(`若 data/ 停在 .data-stash，执行：npm run deploy:restore`);
  process.exit(1);
});
