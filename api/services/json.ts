/**
 * 通用取值工具
 *
 * 用于处理 LLM 返回的 JSON 等"结构未知"数据：
 * 让归一化函数不必声明 any 参数，也能安全读字段并做类型收窄。
 */

/** 判断是否为可索引的普通对象（排除 null / 数组） */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 安全读取对象字段；非对象返回 undefined */
export function pick(source: unknown, key: string): unknown {
  return isRecord(source) ? source[key] : undefined;
}

/** 读取字符串字段，非字符串时返回 fallback */
export function pickString(source: unknown, key: string, fallback = ''): string {
  const v = pick(source, key);
  return typeof v === 'string' ? v : fallback;
}

/** 读取数值字段，非有限数时返回 fallback */
export function pickNumber(source: unknown, key: string, fallback = 0): number {
  const v = pick(source, key);
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 读取数组字段，非数组时返回空数组 */
export function pickArray(source: unknown, key: string): unknown[] {
  const v = pick(source, key);
  return Array.isArray(v) ? v : [];
}
