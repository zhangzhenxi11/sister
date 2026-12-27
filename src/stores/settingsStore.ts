import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface UserPreference {
  relationshipStatus: string;
  interests: string[];
  aiStyle: 'gentle' | 'rational' | 'humorous';
}

interface SettingsState {
  /**
   * 用户自配的大模型 Key。
   * ⚠️ 不持久化到 localStorage（persist partialize 里排除）——
   * 仅当前页面内存持有，刷新即清；服务端存储为加密密文。
   */
  apiKey: string;
  llmBaseUrl: string;
  llmModel: string;
  preferences: UserPreference;
  theme: 'light' | 'dark';

  setApiKey: (key: string) => void;
  setLlmConfig: (cfg: { apiKey: string; baseUrl: string; model: string }) => void;
  setPreferences: (prefs: Partial<UserPreference>) => void;
  setTheme: (theme: 'light' | 'dark') => void;
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      apiKey: '',
      llmBaseUrl: '',
      llmModel: '',
      preferences: {
        relationshipStatus: 'single',
        interests: [],
        aiStyle: 'gentle',
      },
      theme: 'light',

      setApiKey: (key) => set({ apiKey: key }),

      setLlmConfig: (cfg) =>
        set({
          apiKey: cfg.apiKey.trim(),
          llmBaseUrl: cfg.baseUrl.trim(),
          llmModel: cfg.model.trim(),
        }),

      setPreferences: (prefs) =>
        set((state) => ({
          preferences: { ...state.preferences, ...prefs },
        })),

      setTheme: (theme) => set({ theme }),
    }),
    {
      name: 'emotion-ai-settings',
      // 只持久化偏好与模型名/地址；apiKey 绝不落盘到浏览器 localStorage
      partialize: (state) => ({
        llmBaseUrl: state.llmBaseUrl,
        llmModel: state.llmModel,
        preferences: state.preferences,
        theme: state.theme,
      }),
      // 旧版本可能已把 apiKey 写进 localStorage：启动时清理掉
      onRehydrateStorage: () => (state) => {
        if (state && state.apiKey) state.setApiKey('');
        try {
          const raw = localStorage.getItem('emotion-ai-settings');
          if (raw && raw.includes('"apiKey"')) {
            const obj = JSON.parse(raw) as { state?: Record<string, unknown> };
            if (obj?.state && 'apiKey' in obj.state) {
              delete obj.state.apiKey;
              localStorage.setItem('emotion-ai-settings', JSON.stringify(obj));
            }
          }
        } catch { /* 忽略 */ }
      },
      // 每次写盘前再兜底剔除一次
      storage: {
        getItem: (name) => {
          const raw = localStorage.getItem(name);
          return raw ? JSON.parse(raw) : null;
        },
        setItem: (name, value) => {
          const v = value as { state?: Record<string, unknown> } | null;
          if (v?.state && 'apiKey' in v.state) delete v.state.apiKey;
          localStorage.setItem(name, JSON.stringify(v));
        },
        removeItem: (name) => localStorage.removeItem(name),
      },
    }
  )
);
