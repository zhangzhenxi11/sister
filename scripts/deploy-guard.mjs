/**
 * 发布目标护栏（2026-12-29 · 双机域名分叉事故后立）
 *
 * ## 背景（当天事故链）
 *   发布工具按「发起机器的项目目录」解析目标应用——
 *     公司 D:\MyCode\sisterPrj → guanlan-app（生产，群友数据所在）
 *     家里 E:\MyCodeprj\sister → guanlan-57818（空沙箱）
 *   家里那次发布落到了 57818，误以为在更新生产 → 一整天的域名分叉排查。
 *
 * ## 本护栏做什么
 *   任何发布入口（release / deploy:stash / deploy:go）在动作前先解析
 *   当前目录绑定的应用（读 .wbapp_*.genie 的 localDir 与 cwd 精确匹配）：
 *     - 绑定 = 生产 app → 放行，并明示落点
 *     - 绑定 = 非生产 app → 拦截（除非 --allow-any-app）
 *     - 无绑定 → 拦截（从这里发布会【新建应用】，造成分叉）
 *
 * ## 用法
 *   node scripts/deploy-guard.mjs              # 只检查（exit 0/1）
 *   npm run deploy:guard                       # 同上
 *   各发布脚本内部调用 checkDeployTarget()
 *
 * ## 治理三层的另外两层（本脚本只是其中一层）
 *   ① 路径统一：两台机器都用 D:\MyCode\sisterPrj（根除分叉）
 *   ③ 环境收敛：面板删除 57818 空应用（见 MEMORY.md）
 */
import fs from 'node:fs';
import path from 'node:path';

/** 生产环境 app（群友数据所在）——只有更新它才叫"真发布" */
export const PRODUCTION_APP_ID = 'wbapp_rg6JAIT4WgjlNWU0EbbTTX';
/** 生产环境地址（2026-12-30 用户定：判定以「地址」为准，不看机器/目录/名字） */
export const PRODUCTION_URL = 'https://guanlan-app.app.workbuddy.host/?sharecode=PC6JWP7PZM';
/** 生产发布的固定目录（护栏提示用；允许家里 E 盘以生产 app 的 genie 放行） */
export const PRODUCTION_DIR = 'D:\\MyCode\\sisterPrj';

/** 路径归一化：统一分隔符、合并连续分隔符、大小写（Windows 不区分）、去尾斜杠 */
function normPath(p) {
  return String(p || '').replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase();
}

/**
 * 解析当前目录绑定的应用（读项目根的 .wbapp_*.genie 标记）。
 *
 * 匹配规则（2026-12-30 放宽，用户定「机器不同、目录不同，但只要 app 名字一样就行」）：
 *   - ① 精确匹配：genie 的 `localDir` === 当前目录（原有规则）
 *   - ② 放宽匹配：目录下**存在** genie、且 appId 是**生产 app**（rg6J）→ 视为绑定生产。
 *     因为 genie 随 git 同步，两台机器路径不同（公司 D:\MyCode\sisterPrj / 家里 E:\MyCodeprj\sister）
 *     但 app 是同一个；只要它指向的是生产 app，就认。
 *   - 非生产 app 的 genie 仍要求 localDir 精确匹配（防止旧 57818 标记在别的目录里滥认）。
 */
export function resolveBoundApp(root = process.cwd()) {
  const cwd = normPath(root);
  const exact = [];
  const prodLoose = [];
  try {
    for (const name of fs.readdirSync(root)) {
      if (!/^\.wbapp_.+\.genie$/.test(name)) continue;
      const text = fs.readFileSync(path.join(root, name), 'utf8');
      const pick = (k) => (text.match(new RegExp(`^${k}:\\s*(.+)$`, 'm')) || [])[1]?.trim() || '';
      const appId = pick('appId');
      const appName = pick('name');
      const localDir = pick('localDir');
      if (!appId) continue;
      const hit = { appId, appName, localDir, genieFile: name };
      if (localDir && normPath(localDir) === cwd) exact.push(hit);
      // 放宽：生产 app 的 genie 不看 localDir（机器/目录不同但 app 同一个）
      else if (appId === PRODUCTION_APP_ID) prodLoose.push(hit);
    }
  } catch { /* ignore */ }
  // 精确匹配优先；没有精确匹配时，生产 app 的宽松匹配也算绑定
  // 但若存在「非生产且精确匹配」的 genie（旧分叉标记），以它为准（不放过误绑非生产的情况）
  if (exact.length) return exact;
  return prodLoose;
}

/**
 * 检查发布目标。
 * @returns {{ ok: boolean, blocked: boolean, bound: object | null, message: string }}
 *   ok=false 时调用方必须停止发布流程。
 */
export function checkDeployTarget({ allowAnyApp = false } = {}) {
  const matches = resolveBoundApp();

  if (matches.length === 0) {
    return {
      ok: allowAnyApp,
      blocked: !allowAnyApp,
      bound: null,
      message:
        '当前目录没有绑定任何已发布应用——从这里发布会【新建一个应用】（新链接），造成应用分叉。' +
        `生产发布固定目录：${PRODUCTION_DIR}` +
        (allowAnyApp ? '（--allow-any-app 已指定，强制继续）' : ''),
    };
  }

  const bound = matches[0];
  if (bound.appId === PRODUCTION_APP_ID) {
    return {
      ok: true,
      blocked: false,
      bound,
      message:
        `本次发布将更新「${bound.appName}」＝ guanlan-app（生产环境 · 群友数据所在）` +
        `\n       目标地址：${PRODUCTION_URL}`,
    };
  }

  return {
    ok: allowAnyApp,
    blocked: !allowAnyApp,
    bound,
    message:
      `此目录发布将更新「${bound.appName}」（${bound.appId}）——不是生产环境！` +
      `\n       生产地址：${PRODUCTION_URL}` +
      (allowAnyApp ? '（--allow-any-app 已指定，强制继续，自担风险）' : ''),
  };
}

/* ---- CLI 模式 ---- */
if (process.argv[1] && path.resolve(process.argv[1]).endsWith('deploy-guard.mjs')) {
  const allowAny = process.argv.includes('--allow-any-app');
  const r = checkDeployTarget({ allowAnyApp: allowAny });
  console.log(`[guard] ${r.bound ? `当前目录绑定：${r.bound.appName}（${r.bound.appId}）` : '当前目录无绑定应用'}`);
  console.log(`[guard] ${r.blocked ? '❌ ' : '✓ '}${r.message}`);
  process.exit(r.ok ? 0 : 1);
}
