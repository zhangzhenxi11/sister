/**
 * 请求级 LLM 配置覆盖
 *
 * 前端在「设置」页配置自己的大模型 Key/BaseURL/模型，通过请求头
 * (x-llm-key / x-llm-base-url / x-llm-model) 传入；中间件将其挂到
 * AsyncLocalStorage，本请求链路内所有 OpenAI 客户端创建点自动生效。
 * 未传则回退到服务器 .env 默认值。Key 不落盘、不持久化。
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface LlmOverride {
  apiKey?: string;
  baseURL?: string;
  model?: string;
  /**
   * 归属用户 id（鉴权中间件写入，请求链内可直接取用）。
   * 用途：让下游服务（如九术用户语料检索）无需再穿透 req 即可按 uid 隔离数据。
   */
  userId?: string;
}

const als = new AsyncLocalStorage<LlmOverride>();

/** 中间件调用：包裹后续整个请求处理链 */
export function withLlmOverride<T>(override: LlmOverride, fn: () => T): T {
  return als.run(override, fn);
}

/** 各 OpenAI 客户端创建点调用：取本请求的用户覆盖配置 */
export function getLlmOverride(): LlmOverride {
  return als.getStore() || {};
}

/**
 * 登录用户的账号级 LLM 配置合入（鉴权中间件调用）。
 * 仅填充未被请求头设置的字段：请求头 > 账号配置 > 环境默认。
 */
export function mergeLlmOverride(partial: LlmOverride): void {
  const current = als.getStore() || {};
  const merged: LlmOverride = { ...current };
  if (!merged.apiKey && partial.apiKey) merged.apiKey = partial.apiKey;
  if (!merged.baseURL && partial.baseURL) merged.baseURL = partial.baseURL;
  if (!merged.model && partial.model) merged.model = partial.model;
  als.enterWith(merged);
}
