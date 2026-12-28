/**
 * 运行时可配置参数（运营后台可改，即时生效，无需重启）
 *
 * 解决什么问题：
 *   原先 trialDays / dailyLimit / planningQuota 只读 .env ——
 *   改一次就要改环境变量 + 重启服务，运营时极不方便（试用期到期想临时延长、
 *   群友变多想放宽每日上限、蒸馏成本高想收紧额度，都要停机重启）。
 *
 * 优先级（**关键设计**）：
 *   后台设置值（data/settings.json） > 环境变量（.env） > 代码默认值
 *
 * 为什么这样排：
 *   - 后台优先：运营能即时调整，不用碰服务器文件
 *   - env 兜底：兼容现有部署与"不希望后台乱改"的场景；
 *     后台把某项清空（设为 null）即回退到 env
 *
 * 存储：data/settings.json（与其它 JSON 同源，不进 git）
 * 生效：存内存缓存，写盘后立即刷新 —— 下一次请求即生效
 *
 * ⚠️ 边界（与「数据库存数据不存逻辑」一致）：
 *   这里存的是**运营参数（数值）**，不是业务规则逻辑。
 *   它属于"可调的策略数值"，由人（管理员）设定，不是 AI 判断产物。
 */
import fs from 'fs';
import path from 'path';

const dataDir = path.join(process.cwd(), 'data');
const settingsFile = path.join(dataDir, 'settings.json');

/** 可配置项定义：取值范围与默认值集中在此，避免各处散落魔法数字 */
export interface RuntimeSettings {
  /** 基础 Key 试用天数；0 = 不启用试用期 */
  trialDays: number | null;
  /** 每日 LLM 请求次数上限 */
  dailyLimit: number | null;
  /** 特色功能（截图速析/人格蒸馏）试用总次数上限 */
  planningQuota: number | null;
}

/** 各项的取值范围（后台校验 + 提示用） */
export const SETTING_RANGES: Record<keyof RuntimeSettings, { min: number; max: number; label: string; envKey: string }> = {
  trialDays: { min: 0, max: 365, label: '基础 Key 试用天数', envKey: 'TRIAL_DAYS' },
  dailyLimit: { min: 1, max: 10000, label: '每日 AI 请求上限', envKey: 'DAILY_LLM_LIMIT' },
  planningQuota: { min: 1, max: 10000, label: '特色功能试用次数', envKey: 'PLANNING_TRIAL_QUOTA' },
};

/** 代码默认值（env 与后台都未设置时使用） */
const CODE_DEFAULTS: Record<keyof RuntimeSettings, number> = {
  trialDays: 0,
  dailyLimit: 50,
  planningQuota: 10,
};

let cache: Partial<RuntimeSettings> | null = null;

function load(): Partial<RuntimeSettings> {
  if (cache !== null) return cache;
  try {
    if (!fs.existsSync(settingsFile)) {
      cache = {};
      return cache;
    }
    const parsed: unknown = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      cache = {};
      return cache;
    }
    // 只取已知键；非法值丢弃（视为未设置 → 回退 env）
    const src = parsed as Record<string, unknown>;
    const out: Partial<RuntimeSettings> = {};
    for (const key of Object.keys(SETTING_RANGES) as Array<keyof RuntimeSettings>) {
      const v = src[key];
      if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
    }
    cache = out;
    return cache;
  } catch (error) {
    console.error('[runtimeConfig] 读取 settings.json 失败，按未设置处理:', error);
    cache = {};
    return cache;
  }
}

function save(next: Partial<RuntimeSettings>): void {
  try {
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify(next, null, 2));
    cache = next;
  } catch (error) {
    console.error('[runtimeConfig] 写 settings.json 失败:', error);
  }
}

/** env 里的原始值（用于"回退"与"来源标注"） */
function envValue(key: keyof RuntimeSettings): number | null {
  const raw = process.env[SETTING_RANGES[key].envKey];
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * 取某项的生效值。
 *
 * 顺序：后台值 → env → 代码默认。
 * 若后台值与 env 都非法（如负数），回退默认。
 */
function resolve(key: keyof RuntimeSettings): number {
  const stored = load()[key];
  if (typeof stored === 'number' && Number.isFinite(stored)) {
    const { min, max } = SETTING_RANGES[key];
    if (stored >= min && stored <= max) return stored;
  }
  const env = envValue(key);
  if (env !== null && env >= 0) return env;
  return CODE_DEFAULTS[key];
}

/** 生效值的来源（后台展示"这个值现在来自哪里"） */
export function sourceOf(key: keyof RuntimeSettings): 'admin' | 'env' | 'default' {
  const stored = load()[key];
  if (typeof stored === 'number' && Number.isFinite(stored)) {
    const { min, max } = SETTING_RANGES[key];
    if (stored >= min && stored <= max) return 'admin';
  }
  if (envValue(key) !== null) return 'env';
  return 'default';
}

/** 基础 Key 试用天数（0 = 不启用） */
export function configuredTrialDays(): number {
  return resolve('trialDays');
}

/** 每日 AI 请求上限 */
export function configuredDailyLimit(): number {
  return resolve('dailyLimit');
}

/** 特色功能试用总次数 */
export function configuredPlanningQuota(): number {
  return resolve('planningQuota');
}

export interface SettingsView {
  value: number;
  source: 'admin' | 'env' | 'default';
  range: { min: number; max: number };
  label: string;
}

/** 后台读取：返回三个参数的生效值 + 来源 + 范围 */
export function viewSettings(): Record<keyof RuntimeSettings, SettingsView> {
  const keys = Object.keys(SETTING_RANGES) as Array<keyof RuntimeSettings>;
  const out = {} as Record<keyof RuntimeSettings, SettingsView>;
  for (const k of keys) {
    out[k] = {
      value: resolve(k),
      source: sourceOf(k),
      range: { min: SETTING_RANGES[k].min, max: SETTING_RANGES[k].max },
      label: SETTING_RANGES[k].label,
    };
  }
  return out;
}

export interface UpdateResult {
  ok: boolean;
  error?: string;
}

/**
 * 后台写入：只更新传入的键，其余保持不变。
 *
 * - 传入数字 → 校验范围后写入
 * - 传入 null → 清除该键，回退到 env / 默认
 * - 传入 undefined → 不修改该项
 */
export function updateSettings(patch: Partial<Record<keyof RuntimeSettings, number | null>>): UpdateResult {
  const current: Partial<RuntimeSettings> = { ...load() };
  const keys = Object.keys(SETTING_RANGES) as Array<keyof RuntimeSettings>;

  for (const k of keys) {
    if (!(k in patch)) continue;
    const v = patch[k];
    if (v === null) {
      delete current[k];
      continue;
    }
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      return { ok: false, error: `${SETTING_RANGES[k].label}：必须是数字` };
    }
    const { min, max, label } = SETTING_RANGES[k];
    if (v < min || v > max) {
      return { ok: false, error: `${label}：取值范围 ${min}~${max}` };
    }
    current[k] = v;
  }

  save(current);
  return { ok: true };
}

/** 测试用：清空缓存（外部改了文件后可重读） */
export function invalidateSettingsCache(): void {
  cache = null;
}
