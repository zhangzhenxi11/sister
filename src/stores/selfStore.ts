/**
 * 自我档案（Self）· 前端数据层
 *
 * 与后端 /api/self 对应。产品模型的核心前提：TA 是变量，「我」是常量。
 *
 * 注意与 personStore 的区别：
 *   personStore —— 管理"对方"（可多个）
 *   selfStore   —— 管理"我自己"（只有一份）
 */
import { create } from 'zustand';
import { authFetch } from '@/stores/authStore';

/* ---------------- 类型（与后端 selfTypes.ts 对齐） ---------------- */

export type CorpusSource = 'screenshot' | 'chat' | 'manual';

export interface SelfStyleCard {
  summary: string;
  sentencePattern: string[];
  catchphrases: string[];
  punctuationHabits: string[];
  tone: string;
  sampleCount: number;
  updatedAt: string;
}

export type SelfValueCategory =
  | 'appearance' | 'career' | 'ability' | 'character' | 'life' | 'boundary' | 'ideal';

export interface SelfValue {
  id: string;
  category: SelfValueCategory;
  content: string;
  weight: number;
  source?: 'manual' | 'inferred' | 'learned';
  status?: 'confirmed' | 'pending';
  createdAt: string;
  updatedAt: string;
}

export interface SelfProfile {
  userId: string;
  displayName?: string;
  positioning?: string;
  /** MBTI 人格类型（如 "INFJ"） */
  mbti?: string;
  /** 来源：手填（可信）/ 系统推断（需确认） */
  mbtiSource?: 'manual' | 'inferred';
  styleCard: SelfStyleCard | null;
  values: SelfValue[];
  portrait?: {
    appearance?: string;
    career?: string;
    ability?: string;
    character?: string;
    life?: string;
  };
  corpusSamples: number;
  pendingCorpus: number;
  createdAt: string;
  updatedAt: string;
}

/** 未建档时后端下发的中性基线 */
export interface NeutralBaseline {
  positioning: string;
  values: Array<{ category: SelfValueCategory; content: string; weight: number }>;
}

export interface SelfGrowthLog {
  id: string;
  personId?: string;
  theme?: 'approval' | 'disconnect' | 'self_proof' | 'rhythm' | 'loss' | 'definition';
  insight: string;
  valueConflict?: string;
  adjustment?: string;
  createdAt: string;
}

/* ---------------- 分类元信息（供 UI 渲染） ---------------- */

export const VALUE_CATEGORIES: Array<{
  key: SelfValueCategory;
  label: string;
  hint: string;
}> = [
  { key: 'appearance', label: '外形', hint: '身高、身材、干净、穿搭' },
  { key: 'career', label: '事业', hint: '做什么、收入稳不稳、有没有上进心' },
  { key: 'ability', label: '能力', hint: '能扛事、会协调、会带人' },
  { key: 'character', label: '性格', hint: '情绪稳、有分寸、不轻易炸' },
  { key: 'life', label: '生活', hint: '做饭、看书、旅行、审美、养宠物' },
  { key: 'boundary', label: '底线', hint: '不可违背的原则（生成时会硬约束）' },
  { key: 'ideal', label: '我想成为', hint: '你想成为的样子（描述方向）' },
];

export function categoryLabel(key: SelfValueCategory): string {
  return VALUE_CATEGORIES.find(c => c.key === key)?.label ?? key;
}

/* ---------------- MBTI ---------------- */

/** 16 型人格（用于下拉选择） */
export const MBTI_TYPES = [
  'INTJ', 'INTP', 'ENTJ', 'ENTP',
  'INFJ', 'INFP', 'ENFJ', 'ENFP',
  'ISTJ', 'ISFJ', 'ESTJ', 'ESFJ',
  'ISTP', 'ISFP', 'ESTP', 'ESFP',
] as const;

export type MbtiType = (typeof MBTI_TYPES)[number];

/** MBTI 四维含义（供 UI 展示提示） */
export const MBTI_DIMENSIONS: Array<{ key: string; label: string; desc: string }> = [
  { key: 'E/I', label: '能量方向', desc: '外向 E / 内向 I —— 精力从哪里来' },
  { key: 'S/N', label: '信息获取', desc: '实感 S / 直觉 N —— 更信事实还是直觉' },
  { key: 'T/F', label: '决策方式', desc: '思考 T / 情感 F —— 讲逻辑还是讲感受' },
  { key: 'J/P', label: '生活方式', desc: '判断 J / 感知 P —— 喜欢计划还是随性' },
];

/**
 * 口头禅有效性（前端侧兜底过滤）。
 *
 * 后端同样有校验（见 api/services/self/styleExtract.ts），
 * 这里再过滤一次是为了兼容**存量数据**——旧版本可能已把单字虚词写入卡片。
 */
const STOPWORD_CATCHPHRASES = new Set([
  '我', '你', '他', '她', '它', '的', '了', '吗', '呢', '吧', '啊', '呀',
  '还', '都', '就', '也', '很', '是', '在', '有', '不', '没', '和', '与',
  '这个', '那个', '这样', '那样', '什么', '怎么', '因为', '所以', '但是',
]);

export function filterCatchphrases(list: string[]): string[] {
  return list.filter(t => {
    const s = t.trim();
    if (s.length < 2 || s.length > 12) return false;
    if (STOPWORD_CATCHPHRASES.has(s)) return false;
    if (!/[\u4e00-\u9fa5a-zA-Z0-9]/.test(s)) return false;
    // 句式碎片（含省略号）归入"句式特征"，不算口头禅
    if (/\.{2,}|。{2,}|…/.test(s)) return false;
    return true;
  });
}

/* ---------------- Store ---------------- */

interface SelfState {
  profile: SelfProfile | null;
  /** 是否已建档（有风格卡或有自建价值） */
  established: boolean;
  /** 未建档时后端下发的中性基线 */
  baseline: NeutralBaseline | null;
  growthLogs: SelfGrowthLog[];
  loading: boolean;
  saving: boolean;
  /** 风格提取中（耗时较长，单独标记） */
  extracting: boolean;
  error: string;

  load: () => Promise<void>;
  update: (patch: Partial<Pick<SelfProfile, 'displayName' | 'positioning' | 'mbti' | 'portrait'>>) => Promise<void>;
  addValue: (input: { category: SelfValueCategory; content: string; weight?: number }) => Promise<boolean>;
  updateValue: (id: string, patch: { content?: string; weight?: number; status?: 'confirmed' | 'pending' }) => Promise<void>;
  removeValue: (id: string) => Promise<void>;
  extractStyle: (texts: string[]) => Promise<{ ok: boolean; sampleCount?: number }>;
  /**
   * 标记"正在处理语料"（导入文件 / 识别截图时由页面调用）。
   *
   * 与 extractStyle 内置的 extracting 状态共用同一个标志位——
   * 这三种入口对用户而言是同类操作，UI 上应表现一致（都禁用、都转圈）。
   */
  setExtracting: (v: boolean) => void;
  clearStyle: () => Promise<void>;
  loadGrowth: () => Promise<void>;
  clearError: () => void;
}

async function unwrap<T>(res: Response): Promise<T> {
  let json: { success?: boolean; error?: string; data?: T } | null = null;
  try {
    json = await res.json();
  } catch {
    throw new Error(`响应解析失败（${res.status}）`);
  }
  if (!json?.success) throw new Error(json?.error || `请求失败（${res.status}）`);
  return json.data as T;
}

export const useSelfStore = create<SelfState>()((set, get) => ({
  profile: null,
  established: false,
  baseline: null,
  growthLogs: [],
  loading: false,
  saving: false,
  extracting: false,
  error: '',

  load: async () => {
    set({ loading: true, error: '' });
    try {
      const res = await authFetch('/api/self');
      const data = await unwrap<{
        profile: SelfProfile;
        established: boolean;
        baseline: NeutralBaseline | null;
      }>(res);
      set({
        profile: data.profile,
        established: data.established,
        baseline: data.baseline,
      });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : '加载自我档案失败' });
    } finally {
      set({ loading: false });
    }
  },

  update: async patch => {
    set({ saving: true, error: '' });
    try {
      const res = await authFetch('/api/self', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const profile = await unwrap<SelfProfile>(res);
      set({ profile });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : '保存失败' });
    } finally {
      set({ saving: false });
    }
  },

  addValue: async input => {
    set({ saving: true, error: '' });
    try {
      const res = await authFetch('/api/self/values', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      const value = await unwrap<SelfValue>(res);
      const { profile } = get();
      if (profile) {
        set({ profile: { ...profile, values: [...profile.values, value] }, established: true });
      }
      return true;
    } catch (e) {
      set({ error: e instanceof Error ? e.message : '添加失败' });
      return false;
    } finally {
      set({ saving: false });
    }
  },

  updateValue: async (id, patch) => {
    try {
      const res = await authFetch(`/api/self/values/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const value = await unwrap<SelfValue>(res);
      const { profile } = get();
      if (profile) {
        set({ profile: { ...profile, values: profile.values.map(v => (v.id === id ? value : v)) } });
      }
    } catch (e) {
      set({ error: e instanceof Error ? e.message : '更新失败' });
    }
  },

  removeValue: async id => {
    try {
      const res = await authFetch(`/api/self/values/${id}`, { method: 'DELETE' });
      await unwrap<unknown>(res);
      const { profile } = get();
      if (profile) {
        set({ profile: { ...profile, values: profile.values.filter(v => v.id !== id) } });
      }
    } catch (e) {
      set({ error: e instanceof Error ? e.message : '删除失败' });
    }
  },

  extractStyle: async texts => {
    set({ extracting: true, error: '' });
    try {
      const res = await authFetch('/api/self/style/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ texts }),
      });
      const data = await unwrap<{ card: SelfStyleCard; sampleCount: number; degraded: boolean }>(res);
      const { profile } = get();
      if (profile) {
        set({
          profile: { ...profile, styleCard: data.card, corpusSamples: data.sampleCount },
          established: true,
        });
      }
      return { ok: true, sampleCount: data.sampleCount };
    } catch (e) {
      set({ error: e instanceof Error ? e.message : '提取风格失败' });
      return { ok: false };
    } finally {
      set({ extracting: false });
    }
  },

  setExtracting: v => set({ extracting: v }),

  clearStyle: async () => {    try {
      const res = await authFetch('/api/self/style', { method: 'DELETE' });
      await unwrap<unknown>(res);
      const { profile } = get();
      if (profile) {
        set({ profile: { ...profile, styleCard: null, corpusSamples: 0, pendingCorpus: 0 } });
      }
    } catch (e) {
      set({ error: e instanceof Error ? e.message : '清空失败' });
    }
  },

  loadGrowth: async () => {
    try {
      const res = await authFetch('/api/self/growth?limit=50');
      const logs = await unwrap<SelfGrowthLog[]>(res);
      set({ growthLogs: logs });
    } catch {
      /* 成长记录非关键路径，静默 */
    }
  },

  clearError: () => set({ error: '' }),
}));
