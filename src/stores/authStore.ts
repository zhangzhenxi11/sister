import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { useSettingsStore } from './settingsStore';

export interface UserPreferences {
  relationshipStatus?: string;
  interests?: string[];
  /** aiStyle 已删除（2026-12-29）：死配置，全链路无消费，人格已涵盖 */
  theme?: 'light' | 'dark';
}

export interface LlmConfigMasked {
  hasKey: boolean;
  keyTail: string;
  baseUrl: string;
  model: string;
}

export interface AuthUser {
  id: string;
  phone: string;
  nickname: string;
  createdAt: string;
  lastLoginAt: string;
  preferences: UserPreferences | null;
  llmConfig: LlmConfigMasked | null;
  /** 角色（2026-12-30）：owner = 本尊超管（绝对权限） */
  role?: 'owner' | 'user';
}

interface AuthState {
  token: string | null;
  user: AuthUser | null;
  setAuth: (token: string, user: AuthUser) => void;
  setUser: (user: AuthUser) => void;
  clearAuth: () => void;
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set) => ({
      token: null,
      user: null,
      setAuth: (token, user) => {
        set({ token, user });
        applyServerPreferences(user.preferences);
      },
      setUser: (user) => set({ user }),
      clearAuth: () => set({ token: null, user: null }),
    }),
    { name: 'emotion-ai-auth' }
  )
);

const ANONYMOUS_ID_KEY = 'guanlan-anonymous-id';

/** 每个浏览器独立的匿名身份；登录后优先使用账号 token。 */
function getAnonymousId(): string {
  const existing = localStorage.getItem(ANONYMOUS_ID_KEY);
  if (existing && /^[a-zA-Z0-9_-]{16,80}$/.test(existing)) return existing;
  // randomUUID 在非 HTTPS 局域网调试时可能不可用，退回 getRandomValues。
  const id = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  localStorage.setItem(ANONYMOUS_ID_KEY, id);
  return id;
}
/** 带访问身份 + LLM 覆盖头的 fetch：登录态与自定义大模型凭据自动携带 */
export async function authFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const token = useAuthStore.getState().token;
  const { apiKey, llmBaseUrl, llmModel } = useSettingsStore.getState();
  const headers = new Headers(options.headers);
  if (token) {
    // ⚠️ 不用 Authorization：发布沙箱的网关会给每个请求注入它自己的
    //   Authorization（Bearer sit_...）并覆盖客户端值，导致线上鉴权永远 401。
    // 改用自定义头 x-auth-token，网关原样透传。
    headers.set('x-auth-token', `Bearer ${token}`);
  } else {
    headers.set('x-anonymous-id', getAnonymousId());
  }
  // 设置页配置的大模型凭据：仅当填写 Key 时启用覆盖（BaseURL/模型可选，缺省用服务端默认）
  // 登录后 Key 走服务端账号级存储（加密），请求头只带本机临时输入的 Key
  if (apiKey) {
    headers.set('x-llm-key', apiKey);
    if (llmBaseUrl) headers.set('x-llm-base-url', llmBaseUrl);
    if (llmModel) headers.set('x-llm-model', llmModel);
  }
  return fetch(url, { ...options, headers });
}

interface SendCodeResult {
  ttlSec: number;
  resent: boolean;
  devCode?: string;
}

export async function sendSmsCode(phone: string): Promise<SendCodeResult> {
  const res = await fetch('/api/auth/sms/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone }),
  });
  const json = await res.json();
  if (!json.success) {
    throw new Error(json.error || '发送失败');
  }
  return json.data as SendCodeResult;
}

export async function verifySmsCode(phone: string, code: string): Promise<{ token: string; user: AuthUser; isNewUser: boolean }> {
  const res = await fetch('/api/auth/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, code }),
  });
  const json = await res.json();
  if (!json.success) {
    throw new Error(json.error || '验证失败');
  }
  return json.data as { token: string; user: AuthUser; isNewUser: boolean };
}

/** 开发者一键登录（仅测试环境，生产返回 403） */
export async function devLogin(): Promise<{ token: string; user: AuthUser; isNewUser: boolean }> {
  // 开发者登录需要开发者凭证（DEV_KEY）；放在请求头里，不落 localStorage 之外的任何地方
  const devKey = localStorage.getItem('guanlan-dev-key') || '';
  const res = await fetch('/api/auth/dev-login', {
    method: 'POST',
    headers: { 'x-dev-key': devKey },
  });
  const json = await res.json();
  if (!json.success) {
    throw new Error(json.error || '开发者登录不可用');
  }
  return json.data as { token: string; user: AuthUser; isNewUser: boolean };
}

/** 应用账号偏好到本地设置（登录/启动时调用，服务端为权威来源） */
function applyServerPreferences(prefs: UserPreferences | null): void {
  if (!prefs) return;
  const s = useSettingsStore.getState();
  const patch: Record<string, unknown> = {};
  if (prefs.relationshipStatus) patch.relationshipStatus = prefs.relationshipStatus;
  if (prefs.interests) patch.interests = prefs.interests;
  if (Object.keys(patch).length > 0) s.setPreferences(patch);
  if (prefs.theme && prefs.theme !== s.theme) s.setTheme(prefs.theme);
}

/** 拉取最新账号资料（含账号级偏好与大模型配置），登录态恢复时调用 */
export async function hydrateMe(): Promise<void> {
  if (!useAuthStore.getState().token) return;
  try {
    const res = await authFetch('/api/auth/me');
    const json = await res.json();
    if (json.success) {
      useAuthStore.getState().setUser(json.data as AuthUser);
      applyServerPreferences((json.data as AuthUser).preferences);
    }
  } catch { /* 离线容忍 */ }
}

/**
 * 更新账号资料并同步服务端（昵称 / 偏好设置 / 大模型配置）。
 * llmConfig.apiKey 传空串表示清除服务器已存 Key；不传则保持不变。
 */
export async function updateMe(patch: {
  nickname?: string;
  preferences?: UserPreferences;
  llmConfig?: { apiKey?: string; baseUrl?: string; model?: string };
}): Promise<AuthUser> {
  const res = await authFetch('/api/auth/me', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const json = await res.json();
  if (!json.success) {
    throw new Error(json.error || '保存失败');
  }
  const user = json.data as AuthUser;
  useAuthStore.getState().setUser(user);
  return user;
}
