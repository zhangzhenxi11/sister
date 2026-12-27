/**
 * 错误处理工具
 *
 * 替代散落各处的 `catch (error: any)`：
 * 不用 any 也能安全读取错误信息，避免 any 掩盖真实错误类型。
 */

/**
 * 敏感词脱敏：把错误信息里可能出现的 API Key / 令牌抹掉。
 * 上游 SDK 或中转站偶尔会在报错里回显 Authorization 头，绝不能透传给前端/落日志。
 */
export function redactSecrets(input: string): string {
  if (!input) return input;
  return input
    // OpenAI 风格 sk-... / sk-proj-...
    .replace(/\bsk-[A-Za-z0-9_-]{10,}/g, 'sk-***')
    // Bearer <token>
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{10,}/gi, 'Bearer ***')
    // 常见 x-api-key / api_key 赋值
    .replace(/(api[_-]?key\s*[=:]\s*)[^\s"',;]+/gi, '$1***')
    .replace(/("?(?:apiKey|api_key|authorization|x-llm-key)"?\s*:\s*")[^"]+(")/gi, '$1***$2');
}

/** 从未知错误中安全提取可展示的错误消息（已脱敏敏感 Key） */
export function errorMessage(error: unknown, fallback = '未知错误'): string {
  let raw = '';
  if (error instanceof Error && error.message) {
    raw = error.message;
  } else if (typeof error === 'string' && error) {
    raw = error;
  }
  return raw ? redactSecrets(raw) : fallback;
}

/** 读取错误对象上的额外字段（如 code / status），避免使用 any */
export function errorField(error: unknown, key: string): unknown {
  if (error && typeof error === 'object' && key in error) {
    return (error as Record<string, unknown>)[key];
  }
  return undefined;
}

/**
 * 把上游大模型服务的错误，翻译成用户可执行的中文提示（P1-3）。
 *
 * 背景：此前把第三方 API 的原始报错直接透出，比如
 *   `HTTP 402: {"error":{"message":"Insufficient Balance"}}`
 * 用户看到这串东西完全不知道该怎么办。
 *
 * 覆盖场景：
 *   401            Key 无效/过期
 *   402 / 余额不足  → 提示更换 Key（真实案例：中转站欠费）
 *   403            无权限
 *   429 / 限流      → 提示稍后重试
 *   5xx            上游故障
 *   超时/网络       → 提示检查网络
 *   上下文超长      → 提示精简输入
 *
 * @returns 友好的中文提示；无法识别时返回 null（由调用方走 fallback）
 */
export function friendlyUpstreamError(error: unknown): string | null {
  const status = Number(errorField(error, 'status') ?? errorField(error, 'statusCode'));
  // 错误码统一大写比较（各运行时/语言大小写不一致）
  const code = String(errorField(error, 'code') ?? '').toUpperCase();
  const cause = errorField(error, 'cause');
  const causeCode = cause && typeof cause === 'object'
    ? String(errorField(cause, 'code') ?? '').toUpperCase()
    : '';
  // 原始消息用于关键词匹配（各厂商措辞不一，状态码未必可靠）
  const raw = errorMessage(error, '').toLowerCase();

  // ── 额度/余额类（最高优先级：状态码可能是 402 也可能是 400，措辞各异）──
  if (
    status === 402 ||
    /insufficient (balance|quota|credit)|quota exceeded|exceeded your current quota|billing|欠费|余额不足|额度不足|no available credit/.test(raw)
  ) {
    return 'AI 服务额度不足或已欠费。请在「设置」中更换 API Key，或联系服务提供方充值。';
  }

  // ── 鉴权类 ──
  if (status === 401 || /invalid[_ ]api[_ ]key|incorrect api key|api key.*(invalid|expired|not found)|unauthorized/.test(raw)) {
    return 'API Key 无效或已过期。请在「设置」中检查并重新填写。';
  }
  if (status === 403 || /permission denied|no permission|forbidden|not authorized/.test(raw)) {
    return 'API Key 没有该模型的访问权限。请确认 Key 已开通对应模型。';
  }

  // ── 限流类 ──
  if (status === 429 || /rate ?limit|too many requests|requests per|tpm|rpm/.test(raw)) {
    return '调用过于频繁，已触发限流。请稍等片刻再试。';
  }

  // ── 上下文/输入类 ──
  if (/context length|maximum context|too long|token.*exceed|reduce the length/.test(raw)) {
    return '内容过长，超出模型处理上限。请精简上传的截图或文字后重试。';
  }

  // ── 上游故障 ──
  if (status >= 500 && status < 600) {
    return 'AI 服务暂时不可用（上游故障）。请稍后重试。';
  }
  if (status === 404 || /model.*(not found|does not exist)|unknown model/.test(raw)) {
    return '模型名称不存在。请在「设置」中检查模型名是否正确。';
  }

  // ── 网络/超时 ──
  // 注意：错误码可能出现在顶层 code，也可能被包在 cause.code 里
  // （Node 的 fetch 失败常把底层原因放在 cause）。
  // 常见的连接类错误码都需覆盖，不能只匹配 ETIMEDOUT——
  // 否则 ECONNREFUSED 等会被漏掉，退回笼统提示。
  const NETWORK_CODES = [
    'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNREFUSED', 'ECONNRESET',
    'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
  ];
  if (
    NETWORK_CODES.includes(code) || NETWORK_CODES.includes(causeCode) ||
    /timeout|timed out|etimedout|econnreset|econnrefused|enotfound|fetch failed|socket hang up|getaddrinfo/.test(raw)
  ) {
    return '无法连接 AI 服务，可能是网络问题或服务地址错误。请检查网络与 Base URL 设置。';
  }

  return null;
}
