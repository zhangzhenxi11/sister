/**
 * 人物档案 · 数据层
 *
 * 产品模型：以"人"为中心。每个人一个档案，聊天和画像都挂在档案下。
 * 图片不入库，只在发送时临时上传。
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { authFetch } from '@/stores/authStore';
import type { RivalProfile, RelationshipStage, SignalSummary } from '../../api/services/analysis/types';

export interface Person {
  id: string;
  name: string;
  note?: string;
  /** 怎么认识的（P1-6） */
  source?: string;
  /** 见过几次面（P1-6）；0 = 仅线上 */
  meetCount?: number;
  /** 当前目标（P1-6） */
  goal?: string;
  avatarText: string;
  colorIndex: number;
  profile: RivalProfile | null;
  stage: RelationshipStage;
  stageReason: string;
  signals: SignalSummary | null;
  lastStrategyLabel?: string;
  messageCount: number;
  lastActiveAt: string;
  createdAt: string;
  updatedAt: string;
}

interface PersonState {
  persons: Person[];
  activePersonId: string | null;
  loading: boolean;
  error: string;

  load: () => Promise<void>;
  create: (input: { name: string; note?: string; source?: string; meetCount?: number; goal?: string }) => Promise<Person | null>;
  update: (id: string, patch: { name?: string; note?: string; source?: string; meetCount?: number; goal?: string }) => Promise<void>;
  remove: (id: string) => Promise<void>;
  setActive: (id: string | null) => void;
  /** 局部刷新某人的画像（分析回写后调用） */
  refreshOne: (id: string) => Promise<void>;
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

export const usePersonStore = create<PersonState>()(
  persist(
    (set, get) => ({
      persons: [],
      activePersonId: null,
      loading: false,
      error: '',

      load: async () => {
        set({ loading: true });
        try {
          const res = await authFetch('/api/chat/persons');
          const persons = await unwrap<Person[]>(res);
          const { activePersonId } = get();
          // 优先保留上次选中的那个人；它被删了才回落到第一个
          const stillExists = persons.some(p => p.id === activePersonId);
          set({
            persons,
            activePersonId: stillExists ? activePersonId : (persons[0]?.id ?? null),
          });
        } catch (e) {
          set({ error: e instanceof Error ? e.message : '加载人物失败' });
        } finally {
          set({ loading: false });
        }
      },

      create: async ({ name, note, source, meetCount, goal }) => {
        try {
          const res = await authFetch('/api/chat/persons', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, note, source, meetCount, goal }),
          });
          const person = await unwrap<Person>(res);
          set(s => ({ persons: [person, ...s.persons], activePersonId: person.id }));
          return person;
        } catch (e) {
          set({ error: e instanceof Error ? e.message : '创建失败' });
          return null;
        }
      },

      update: async (id, patch) => {
        try {
          const res = await authFetch(`/api/chat/persons/${id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch),
          });
          const person = await unwrap<Person>(res);
          set(s => ({ persons: s.persons.map(p => (p.id === id ? person : p)) }));
        } catch (e) {
          set({ error: e instanceof Error ? e.message : '更新失败' });
        }
      },

      remove: async (id) => {
        try {
          const res = await authFetch(`/api/chat/persons/${id}`, { method: 'DELETE' });
          await unwrap<unknown>(res);
          set(s => {
            const persons = s.persons.filter(p => p.id !== id);
            return {
              persons,
              activePersonId: s.activePersonId === id ? (persons[0]?.id ?? null) : s.activePersonId,
            };
          });
        } catch (e) {
          set({ error: e instanceof Error ? e.message : '删除失败' });
        }
      },

      setActive: (id) => set({ activePersonId: id }),

      refreshOne: async (id) => {
        try {
          const res = await authFetch(`/api/chat/persons/${id}`);
          const person = await unwrap<Person>(res);
          set(s => ({ persons: s.persons.map(p => (p.id === id ? person : p)) }));
        } catch {
          /* 静默 */
        }
      },

      clearError: () => set({ error: '' }),
    }),
    {
      name: 'guanlan-active-person',
      // 只记住"上次看的是谁"，人物数据本身始终以后端为准
      partialize: (state) => ({ activePersonId: state.activePersonId }),
    },
  ),
);

/** 头像配色（与后端 colorIndex 对应） */
export const AVATAR_COLORS = [
  'from-indigo-500 to-indigo-600',
  'from-rose-500 to-pink-600',
  'from-emerald-500 to-teal-600',
  'from-amber-500 to-orange-600',
  'from-sky-500 to-blue-600',
  'from-violet-500 to-purple-600',
  'from-lime-500 to-green-600',
  'from-fuchsia-500 to-pink-600',
];

export function avatarClass(colorIndex: number): string {
  return AVATAR_COLORS[colorIndex % AVATAR_COLORS.length];
}

/** 阶段进度：0-5，用于进度条 */
export const STAGE_ORDER: RelationshipStage[] = ['陌生', '破冰', '熟悉', '升温', '暧昧', '确立'];

export function stageProgress(stage: RelationshipStage): number {
  const i = STAGE_ORDER.indexOf(stage);
  return i < 0 ? 0 : i;
}
