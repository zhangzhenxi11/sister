/**
 * 分析引擎 LLM 调用封装
 *
 * - 统一 JSON Schema 输出约定（正则提取 + 解析，失败降级 mock 数据并告警）；
 * - MOCK_LLM=true 时不发起真实调用，便于离线开发与冒烟测试。
 */
import { default as OpenAI } from 'openai';
import { getLlmOverride } from '../llmContext.js';
import { errorMessage } from '../errors.js';
import { nextKey, markKeyFailed, markKeyOk, isKeyRelatedError, poolSize } from '../keyPool.js';
import { createOpenAI } from '../llmClient.js';

export const MOCK_MODE = process.env.MOCK_LLM === 'true';

/**
 * 单次 LLM 请求超时（毫秒）。
 *
 * 不设超时时，模型服务偶发挂起会让整个分析流程无限等待：
 * 前端 SSE 连接一直挂着，用户看到的就是"卡在分析图片"。
 * 分析是长链路（识图 → 侧写 → 阶段 → 信号 → 话术），单步 90s 足够。
 */
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS) || 90_000;

/**
 * 构造 OpenAI 客户端。
 *
 * Key 来源（保持原有优先级）：
 *   1. 用户自带（override.apiKey）—— 完全不走 key 池
 *   2. 服务器默认 key 池 —— 支持多 key 轮换（见 keyPool.ts）
 *
 * @param explicitKey 显式指定 key（key 池重试时传入"下一把"）
 */
function getOpenAI(explicitKey?: string): OpenAI {
  // 统一走 llmClient：key 优先级（显式 > 用户自带 > key 池 > env）与超时/BaseURL 集中管理
  return createOpenAI(explicitKey, LLM_TIMEOUT_MS);
}

/** 当前请求是否在"用户自带 key"模式下（此时不该动 key 池） */
function usingOwnKey(): boolean {
  return Boolean(getLlmOverride().apiKey);
}

/**
 * 当前生效的模型名。
 *
 * 来源顺序：设置页配置（请求头 x-llm-model → getLlmOverride().model）
 *        → 服务端环境变量 OPENAI_MODEL。
 * 两者都没配时**不再写死兜底模型**（硬编码 'gpt-4o-mini' 会掩盖「配置缺失」，
 * 让请求打到用户服务里不存在的模型、只报一个看不懂的 404）——
 * 直接抛出可读的配置错误，让上层把「去设置页配模型」这句话带给用户。
 */
export function getModel(): string {
  const model = getLlmOverride().model || process.env.OPENAI_MODEL;
  if (!model) {
    throw new Error('未配置 LLM 模型：请在「设置」页填写模型名，或设置环境变量 OPENAI_MODEL');
  }
  return model;
}

/**
 * 是否为推理模型（思考过程会占用输出 token 预算）。
 *
 * 这类模型的 content 常常为空、JSON 只在 reasoning 里，或思考耗光
 * max_tokens 导致 content 被截断。此时不能按普通模型的小预算试探，
 * 必须起手就给足，否则会在 1500 → 3000 → 6000 → 8000 反复截断重试，
 * 每次都白等一轮（实测一次识图因此要 2-3 分钟）。
 *
 * 判断依据有两层：
 *  1) 模型名关键词（覆盖已知的推理模型）
 *  2) 运行时观测：一旦某次响应带 reasoning_content，就记住它并按推理模型对待
 *     —— 很多新版模型（如 MiniMax-M2.7）不在关键词表里，但同样是推理模型。
 */
const reasoningModelCache = new Set<string>();

function isReasoningModel(model: string): boolean {
  if (reasoningModelCache.has(model)) return true;
  return /deepseek-r1|deepseek-reasoner|o1|o3|reasoner|thinking|-r1\b|minimax-m2/i.test(model);
}

/** 记录：本次响应带 reasoning_content，说明该模型是推理模型 */
function markReasoningModel(model: string): void {
  if (reasoningModelCache.has(model)) return;
  reasoningModelCache.add(model);
  console.log(`[llm] 检测到推理模型「${model}」，后续请求将直接给足 maxTokens`);
}

/** 普通模型与推理模型的起始 maxTokens */
const DEFAULT_MAX_TOKENS = 1500;
const REASONING_MAX_TOKENS = 8000;

/**
 * 起始 maxTokens：推理模型直接给足，普通模型用小预算试探
 * （小预算对普通模型够用，能省 token）。
 */
function initialMaxTokens(model: string, requested: number | undefined): number {
  if (isReasoningModel(model)) {
    return Math.max(requested ?? 0, REASONING_MAX_TOKENS);
  }
  return requested ?? DEFAULT_MAX_TOKENS;
}

/** 截断重试的上限：推理模型可再放大一档，普通模型按原上限 */
function maxTokenCeiling(model: string): number {
  return isReasoningModel(model) ? 16000 : 8000;
}

function extractJson(text: string): unknown | null {
  // 优先把「整段」当 JSON 解析（顶层数组 [ {...} ] 也能过）
  const trimmed = text.trim();
  try {
    const whole = JSON.parse(trimmed);
    if (whole && typeof whole === 'object') return whole;
  } catch { /* 不是整段 JSON，退回到片段提取 */ }

  // 片段提取：先试「顶层数组」（[{...}]），再试花括号对象
  const arrMatch = trimmed.match(/\[[\s\S]*\]/);
  if (arrMatch) {
    try { return JSON.parse(arrMatch[0]); } catch { /* ignore */ }
  }
  const match = trimmed.match(/\{[\s\S]*\}/);
  if (match) {
    try { return JSON.parse(match[0]); } catch { /* ignore */ }
  }
  return null;
}

export interface JSONCallOptions<T> {
  /** 日志标识 */
  label: string;
  system: string;
  user: string;
  temperature?: number;
  maxTokens?: number;
  /** MOCK / LLM 失败时的兜底数据 */
  mock: T;
}

/**
 * 降级原因分类（2026-12-31：给用户明确提示「为什么在用兜底」）。
 * 由 chatJSON 失败路径写入 llm.ts 模块级收集器，分析流程结束时取走。
 */
export type DegradeReason = 'rate_limit' | 'gateway' | 'timeout' | 'auth' | 'config' | 'unknown';

/** 本次进程/请求内的降级原因收集（chatJSON 失败时调用 recordDegradeReason） */
let degradeReason: DegradeReason | null = null;

/** 读取并清空当前降级原因 */
export function takeDegradeReason(): DegradeReason | null {
  const r = degradeReason;
  degradeReason = null;
  return r;
}

/** 分类一次 LLM 失败的根因（供 UI 提示与运维排查） */
export function classifyDegradeReason(err: unknown): DegradeReason {
  const msg = errorMessage(err, String(err)).toLowerCase();
  const status = (err as { status?: number } | null)?.status;
  if (status === 429 || msg.includes('rate limit') || msg.includes('too many requests') || msg.includes('quota') || msg.includes('exceeded') || msg.includes('限流')) {
    return 'rate_limit';
  }
  if (status === 401 || status === 403 || msg.includes('api key') || msg.includes('unauthorized') || msg.includes('signature')) {
    return 'auth';
  }
  if (status === 502 || status === 503 || status === 504 || msg.includes('bad gateway') || msg.includes('gateway') || msg.includes('service unavailable') || msg.includes('econnreset') || msg.includes('fetch failed') || msg.includes('socket hang up')) {
    return 'gateway';
  }
  if (msg.includes('timeout') || msg.includes('timed out') || msg.includes('abort')) {
    return 'timeout';
  }
  if (msg.includes('未配置 llm 模型') || msg.includes('model') && msg.includes('not found')) {
    return 'config';
  }
  return 'unknown';
}

export interface JSONCallResult<T> {
  data: T;
  mock: boolean;
}

export async function chatJSON<T>(opts: JSONCallOptions<T>): Promise<JSONCallResult<T>> {
  if (MOCK_MODE) {
    console.log(`[mock-llm] ${opts.label}: skipped`);
    return { data: opts.mock, mock: true };
  }

  /**
   * Key 池重试：仅在「使用服务器默认 key」且池里有多把时启用。
   * 遇到 401/429/quota 类错误 → 标记该 key 冷却 → 换下一把重试。
   * 最多尝试池大小次，避免无限循环。
   */
  const maxAttempts = usingOwnKey() ? 1 : Math.max(1, poolSize());

  let lastError: unknown = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // 每次尝试重新选 key（第一次走轮询，后续走"切下一把"）
    const key = usingOwnKey() ? undefined : (attempt === 0 ? nextKey() : nextKey());
    try {
      const result = await chatOnce(opts, key ?? undefined);
      if (key) markKeyOk(key);
      return result;
    } catch (error) {
      lastError = error;
      // 用户自带 key：不切换（换也没用，用户只有一把）
      if (usingOwnKey() || !key) break;
      // 非 key 相关错误（400/404/超时）：换 key 也没用，直接降级
      if (!isKeyRelatedError(error)) break;
      // key 相关错误：标记冷却，尝试下一把
      markKeyFailed(key, error);
      if (attempt + 1 < maxAttempts) {
        console.warn(`[${opts.label}] key 失败，切换到池中下一把（第 ${attempt + 2}/${maxAttempts} 次尝试）`);
      }
    }
  }

  console.error(`[${opts.label}] LLM 调用失败，降级为 mock 数据:`, errorMessage(lastError, String(lastError)));
  // 2026-12-31：记录降级根因（取第一次失败的含义——后续步骤多为连带失败）
  if (!degradeReason) degradeReason = classifyDegradeReason(lastError);
  return { data: opts.mock, mock: true };
}

/**
 * 单次 LLM 调用（不含 key 切换）。
 *
 * @param explicitKey 指定使用的 key；为空则用 override 或 env 默认
 */
async function chatOnce<T>(opts: JSONCallOptions<T>, explicitKey?: string): Promise<JSONCallResult<T>> {
  const model = getModel();
  const openai = getOpenAI(explicitKey);
  const maxTokens = initialMaxTokens(model, opts.maxTokens);
  const response = await openai.chat.completions.create({
    model,
    messages: [
      { role: 'system', content: opts.system },
      { role: 'user', content: opts.user },
    ],
    temperature: opts.temperature ?? 0.3,
    max_tokens: maxTokens,
  });
  const msg = response.choices[0]?.message as unknown as Record<string, unknown> | undefined;
  const content = typeof msg?.content === 'string' ? msg.content : '';
  // 推理模型（DeepSeek-R1 等）可能只在 reasoning_content 中输出
  const reasoning = typeof msg?.reasoning_content === 'string' ? msg.reasoning_content : '';
  if (reasoning) markReasoningModel(model);
  const parsed = extractJson(content) ?? (reasoning ? extractJson(reasoning) : null);
  if (parsed === null) {
    const finishReason = response.choices[0]?.finish_reason;
    // 输出被截断（推理模型思考耗光预算）：加倍 maxTokens 重试（上限见 maxTokenCeiling）
    if (finishReason === 'length') {
      const ceiling = maxTokenCeiling(getModel());
      if (maxTokens < ceiling) {
        const bumped = Math.min(maxTokens * 2, ceiling);
        console.warn(`[${opts.label}] 输出截断（finish_reason=length），加倍重试 maxTokens ${maxTokens} -> ${bumped}`);
        return chatOnce({ ...opts, maxTokens: bumped }, explicitKey);
      }
    }
    console.error(
      `[${opts.label}] LLM 未返回合法 JSON（finish_reason=${finishReason}）:`,
      `content="${content.slice(0, 300)}" reasoning="${reasoning.slice(0, 200)}"`,
    );
    throw new Error('LLM 未返回合法 JSON');
  }
  return { data: parsed as T, mock: false };
}

export interface VisionJSONOptions<T> extends JSONCallOptions<T> {
  imageBase64: string;
  detail?: 'low' | 'high';
}

export async function visionJSON<T>(opts: VisionJSONOptions<T>): Promise<JSONCallResult<T>> {
  const url = opts.imageBase64.startsWith('data:')
    ? opts.imageBase64
    : `data:image/jpeg;base64,${opts.imageBase64}`;

  if (MOCK_MODE) {
    console.log(`[mock-llm] ${opts.label}: skipped (vision)`);
    return { data: opts.mock, mock: true };
  }
  try {
    const model = getModel();
    const openai = getOpenAI();
    const maxTokens = initialMaxTokens(model, opts.maxTokens);
    const response = await openai.chat.completions.create({
      model,
      messages: [
        { role: 'system', content: opts.system },
        {
          role: 'user',
          content: [
            { type: 'text', text: opts.user },
            { type: 'image_url', image_url: { url, detail: opts.detail || 'high' } },
          ],
        },
      ],
      temperature: opts.temperature ?? 0.2,
      max_tokens: maxTokens,
    });
    const msg = response.choices[0]?.message as unknown as Record<string, unknown> | undefined;
    const content = typeof msg?.content === 'string' ? msg.content : '';
    // 推理模型（DeepSeek-R1 等）可能只在 reasoning_content 中输出
    const reasoning = typeof msg?.reasoning_content === 'string' ? msg.reasoning_content : '';
    if (reasoning) markReasoningModel(model);
    const parsed = extractJson(content) ?? (reasoning ? extractJson(reasoning) : null);
    if (parsed === null) {
      const finishReason = response.choices[0]?.finish_reason;
      // 与 chatJSON 一致：输出被截断时加倍 maxTokens 重试，避免直接降级到 OCR
      if (finishReason === 'length') {
        const ceiling = maxTokenCeiling(getModel());
        if (maxTokens < ceiling) {
          const bumped = Math.min(maxTokens * 2, ceiling);
          console.warn(`[${opts.label}] 输出截断（finish_reason=length），加倍重试 maxTokens ${maxTokens} -> ${bumped}`);
          return visionJSON({ ...opts, maxTokens: bumped });
        }
      }
      console.error(
        `[${opts.label}] 视觉调用未返回合法 JSON（finish_reason=${finishReason}）:`,
        `content="${content.slice(0, 300)}" reasoning="${reasoning.slice(0, 200)}"`,
      );
      throw new Error('LLM 未返回合法 JSON');
    }
    return { data: parsed as T, mock: false };
  } catch (error) {
    console.error(`[${opts.label}] 视觉调用失败，降级为 mock 数据:`, errorMessage(error, String(error)));
    return { data: opts.mock, mock: true };
  }
}
