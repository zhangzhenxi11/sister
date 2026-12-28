/**
 * OpenAI 客户端统一工厂（**所有 LLM 调用点的唯一入口**）
 *
 * 为什么需要它：
 *   改造前 chat.ts / multimodal.ts / personaAgent.ts / llm.ts 各自复制了一份
 *   getOpenAI()，都直接读 process.env.OPENAI_API_KEY —— 结果是
 *   **key 池只覆盖了分析流水线，聊天/识图/人格蒸馏完全不走池**，
 *   一把 key 被限流时这些功能仍然全挂。
 *
 * 本模块集中三件事：
 *   1. Key 来源优先级：用户自带（override）> 服务器 key 池 > env 单 key
 *   2. BaseURL / timeout / maxRetries 的统一默认
 *   3. 提供 keyPool 相关状态查询，供后台展示
 */
import { default as OpenAI } from 'openai';
import { getLlmOverride } from './llmContext.js';
import { nextKey, poolSize } from './keyPool.js';

/** 单次请求默认超时（毫秒）；可用 LLM_TIMEOUT_MS 覆盖 */
export function llmTimeoutMs(): number {
  return Number(process.env.LLM_TIMEOUT_MS) || 90_000;
}

/** BaseURL 解析（用户配置 > 环境变量 > OpenAI 官方） */
export function llmBaseUrl(): string {
  const override = getLlmOverride();
  return override.baseURL || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
}

/** 当前请求是否使用用户自带 key（此时不应消耗/轮换服务器 key 池） */
export function usingOwnKey(): boolean {
  return Boolean(getLlmOverride().apiKey);
}

/**
 * 创建 OpenAI 客户端。
 *
 * @param explicitKey 显式指定 key（key 池失败切换时传入"下一把"）
 * @param timeoutMs   自定义超时（不传则用 llmTimeoutMs）
 */
export function createOpenAI(explicitKey?: string, timeoutMs?: number): OpenAI {
  const override = getLlmOverride();
  // 优先级：显式 > 用户自带 > key 池轮询 > env 单 key
  const apiKey = explicitKey || override.apiKey || nextKey() || process.env.OPENAI_API_KEY;
  return new OpenAI({
    apiKey,
    baseURL: llmBaseUrl(),
    timeout: timeoutMs ?? llmTimeoutMs(),
    maxRetries: 1,
  });
}

/** 与 createOpenAI 配套：取出本次使用的 key（供失败时标记冷却） */
export function currentKeyForPool(): string | null {
  // 用户自带 key 时返回 null（不该动池）
  if (usingOwnKey()) return null;
  return nextKey();
}

/** 池规模（0 = 未配置多 key，退化为单 key） */
export function poolCount(): number {
  return poolSize();
}
