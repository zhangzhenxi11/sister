/**
 * 错误处理工具
 *
 * 替代散落各处的 `catch (error: any)`：
 * 不用 any 也能安全读取错误信息，避免 any 掩盖真实错误类型。
 */

/** 从未知错误中安全提取可展示的错误消息 */
export function errorMessage(error: unknown, fallback = '未知错误'): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error) {
    return error;
  }
  return fallback;
}

/** 读取错误对象上的额外字段（如 code / status），避免使用 any */
export function errorField(error: unknown, key: string): unknown {
  if (error && typeof error === 'object' && key in error) {
    return (error as Record<string, unknown>)[key];
  }
  return undefined;
}
