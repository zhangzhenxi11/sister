/**
 * 默认大模型 Key 池（多 key 轮换 + 失败自动切换）
 *
 * 解决什么问题：
 *   内测期服务器只配一把默认 Key，全员共用。一旦这把 Key 被限流/超额，
 *   **所有人、所有功能全部失败**（单点故障）。
 *
 * 本模块把默认 Key 变成"池"：
 *   - .env 里 OPENAI_API_KEY 支持多把（逗号或换行分隔）
 *   - 每次取用按**轮询**推进，避免总压在同一个 key 上
 *   - 某把 key 触发限流/鉴权失败 → 标记**冷却**（暂时跳过），自动切下一把
 *   - 冷却到期后自动恢复参与轮换
 *
 * 与"用户自带 Key"的关系（**保持优先**）：
 *   用户配了自己的 key（请求头/账号配置）→ 直接用用户的，**完全不走 key 池**。
 *   key 池只服务于"没配 key、走服务器默认"的那部分请求。
 *
 * ⚠️ 边界：这里只管"用哪把 key"，不改模型/BaseURL，也不改用量计数逻辑。
 */
import { errorMessage } from './errors.js';

/** 单把 key 的运行时状态 */
interface KeyState {
  key: string;
  /** 冷却到期时间戳（ms）；0 表示可用 */
  cooldownUntil: number;
  /** 累计失败次数（可观测） */
  failures: number;
  /** 最近一次失败原因（便于后台/日志排查） */
  lastError?: string;
}

/**
 * key 冷却时长（毫秒）。
 *
 * 限流一般是分钟级（如 429 配额恢复），30 分钟足够跨过一次限流窗口，
 * 又不至于把一把临时抖动的 key 关太久。
 */
const COOLDOWN_MS = Number(process.env.KEY_POOL_COOLDOWN_MS) || 30 * 60 * 1000;

/** 解析 .env 里的 OPENAI_API_KEY：支持逗号、换行、分号分隔 */
function parseKeys(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,;\n\r]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    // 去重：同一把 key 配两次无意义
    .filter((s, i, arr) => arr.indexOf(s) === i);
}

let states: KeyState[] | null = null;
/** 轮询指针 */
let cursor = 0;

/** 初始化/重载 key 池（env 变更后调用；测试也用它注入） */
export function reloadKeyPool(rawFromEnv?: string): void {
  const raw = rawFromEnv ?? process.env.OPENAI_API_KEY;
  const keys = parseKeys(raw);
  states = keys.map((key) => ({ key, cooldownUntil: 0, failures: 0 }));
  cursor = 0;
}

function ensureLoaded(): KeyState[] {
  if (states === null) reloadKeyPool();
  return states as KeyState[];
}

/** 池中 key 总数（0 表示未配置） */
export function poolSize(): number {
  return ensureLoaded().length;
}

/**
 * 取下一把可用 key。
 *
 * 策略：从当前指针开始轮询，跳过冷却中的 key；
 * 若全部处于冷却，则选"最早恢复"的那把（宁可用可能恢复的，也不要直接失败）。
 *
 * @returns 选中的 key；池为空返回 null
 */
export function nextKey(): string | null {
  const list = ensureLoaded();
  if (list.length === 0) return null;
  if (list.length === 1) return list[0].key;

  const now = Date.now();
  // 从 cursor 开始找一把不在冷却中的
  for (let i = 0; i < list.length; i++) {
    const idx = (cursor + i) % list.length;
    const st = list[idx];
    if (st.cooldownUntil <= now) {
      cursor = (idx + 1) % list.length;
      return st.key;
    }
  }

  // 全部在冷却：选最早恢复的那把
  let earliest = 0;
  for (let i = 1; i < list.length; i++) {
    if (list[i].cooldownUntil < list[earliest].cooldownUntil) earliest = i;
  }
  cursor = (earliest + 1) % list.length;
  return list[earliest].key;
}

/**
 * 判断错误是否属于"这把 key 有问题，该换下一把"。
 *
 * 该换的：
 *   - 401 / 403 / invalid api key：key 失效或无权限
 *   - 429 / rate limit / quota / 余额不足：限流或超额
 * 不该换的：
 *   - 400 参数错误、404 模型不存在、超时、网络抖动
 *     （换 key 也没用，反而会放大问题）
 */
export function isKeyRelatedError(err: unknown): boolean {
  const msg = errorMessage(err, String(err)).toLowerCase();
  const status = (err as { status?: number } | null)?.status;
  if (status === 401 || status === 403 || status === 429) return true;
  return (
    msg.includes('invalid api key') ||
    msg.includes('incorrect api key') ||
    msg.includes('unauthorized') ||
    msg.includes('rate limit') ||
    msg.includes('quota') ||
    msg.includes('insufficient') ||
    msg.includes('余额') ||
    msg.includes('欠费') ||
    msg.includes('exceeded')
  );
}

/**
 * 标记某把 key 失败并进入冷却。
 *
 * @param key 出错的 key
 * @param error 原始错误（记录原因用）
 */
export function markKeyFailed(key: string, error: unknown): void {
  const list = ensureLoaded();
  const st = list.find((s) => s.key === key);
  if (!st) return;
  st.failures += 1;
  // 错误描述：优先 message，其次 status（SDK 常抛 { status } 对象）
  const status = (error as { status?: number } | null)?.status;
  const raw = errorMessage(error, '');
  st.lastError = (raw || (status ? `HTTP ${status}` : '未知错误')).slice(0, 200);
  st.cooldownUntil = Date.now() + COOLDOWN_MS;
  console.warn(
    `[keyPool] key ${maskKey(key)} 失败（第 ${st.failures} 次），冷却 ${Math.round(COOLDOWN_MS / 60000)} 分钟：${st.lastError}`,
  );
}

/** 标记某把 key 成功使用（清除冷却，说明它恢复了） */
export function markKeyOk(key: string): void {
  const list = ensureLoaded();
  const st = list.find((s) => s.key === key);
  if (!st) return;
  // 成功调用说明 key 可用：清冷却（但保留 failures 计数用于观测）
  st.cooldownUntil = 0;
}

/** key 掩码（日志/后台展示，绝不打印原文） */
export function maskKey(key: string): string {
  if (key.length <= 10) return '***';
  return `${key.slice(0, 5)}...${key.slice(-4)}`;
}

export interface KeyPoolStatus {
  size: number;
  available: number;
  cooling: number;
  keys: Array<{ masked: string; cooling: boolean; failures: number; lastError?: string; resumesInMs: number }>;
}

/** 池状态（供后台展示） */
export function keyPoolStatus(): KeyPoolStatus {
  const list = ensureLoaded();
  const now = Date.now();
  const keys = list.map((s) => ({
    masked: maskKey(s.key),
    cooling: s.cooldownUntil > now,
    failures: s.failures,
    lastError: s.lastError,
    resumesInMs: Math.max(0, s.cooldownUntil - now),
  }));
  return {
    size: list.length,
    available: keys.filter((k) => !k.cooling).length,
    cooling: keys.filter((k) => k.cooling).length,
    keys,
  };
}
