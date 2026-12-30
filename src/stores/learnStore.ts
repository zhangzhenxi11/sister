import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { authFetch } from '@/stores/authStore';

export interface LearningMaterial {
  id: string;
  title: string;
  description: string;
  type: 'video' | 'audio' | 'image' | 'text' | 'pdf';
  status: 'pending' | 'processing' | 'completed' | 'failed';
  summary?: string;
  /** 识别/提取出的正文（诊断「无用内容」用；不一定持久化到本地存储） */
  content?: string;
  /** 失败原因（status === 'failed' 时有值） */
  error?: string;
  /** 语义分块数（已建立向量/chunk 索引） */
  chunkCount?: number;
  createdAt: Date;
}

export interface Persona {
  id: string;
  name: string;
  description: string;
  style: string;
  isActive: boolean;
  materialIds: string[];
  /** 是否共享人格（userId 为空，所有人可见）——后端 /learn/personas 已返回 */
  shared?: boolean;
  /** 该原件已推送共享（对应共享副本的 id）——后端去重时标注，用于渲染共享徽章 */
  sharedId?: string;
}

interface LearnState {
  materials: LearningMaterial[];
  personas: Persona[];
  activePersonaId: string | null;
  
  /** 用后端列表整体替换本地（清理已被删除/已失效的本地缓存条目） */
  setMaterials: (materials: LearningMaterial[]) => void;
  addMaterial: (material: LearningMaterial) => void;
  updateMaterial: (id: string, updates: Partial<LearningMaterial>) => void;
  removeMaterial: (id: string) => void;
  
  /** 从后端拉取人格列表（以后端为准） */
  loadPersonas: () => Promise<void>;
  addPersona: (persona: Persona) => void;
  updatePersona: (id: string, updates: Partial<Persona>) => void;
  removePersona: (id: string) => void;
  setActivePersona: (id: string | null) => void;
}

export const useLearnStore = create<LearnState>()(
  persist(
    (set) => ({
      materials: [],
      personas: [],
      activePersonaId: null,

      setMaterials: (materials) => set({ materials }),

      addMaterial: (material) =>
        set((state) => ({
          // 按 id 去重：同一条目重复加入时只保留一份（避免界面出现两个同名资料）
          ...(state.materials.some((m) => m.id === material.id)
            ? { materials: state.materials.map((m) => (m.id === material.id ? material : m)) }
            : { materials: [...state.materials, material] }),
        })),

      updateMaterial: (id, updates) =>
        set((state) => ({
          materials: state.materials.map((m) =>
            m.id === id ? { ...m, ...updates } : m
          ),
        })),

      removeMaterial: (id) =>
        set((state) => ({
          materials: state.materials.filter((m) => m.id !== id),
        })),

      loadPersonas: async () => {
        try {
          const res = await authFetch('/api/learn/personas');
          const data = await res.json();
          if (data?.success && Array.isArray(data.data)) {
            set({
              personas: (data.data as Array<Record<string, unknown>>).map(p => ({
                id: String(p.id ?? ''),
                name: String(p.name ?? 'AI人格'),
                description: String(p.description ?? ''),
                style: String(p.style ?? 'custom'),
                isActive: Boolean(p.isActive),
                materialIds: Array.isArray(p.materialIds) ? (p.materialIds as string[]) : [],
                // 共享人格 = userId 为空（所有人可见）
                shared: !p.userId,
                // 原件已推送共享（后端去重时标注的副本 id）
                sharedId: (p.sharedId as string | undefined) ?? undefined,
              })),
            });
          }
        } catch (e) {
          console.error('loadPersonas failed', e);
        }
      },

      addPersona: (persona) =>
        set((state) => ({
          personas: [...state.personas, persona],
        })),

      updatePersona: (id, updates) =>
        set((state) => ({
          personas: state.personas.map((p) =>
            p.id === id ? { ...p, ...updates } : p
          ),
        })),

      removePersona: (id) =>
        set((state) => ({
          personas: state.personas.filter((p) => p.id !== id),
          activePersonaId: state.activePersonaId === id ? null : state.activePersonaId,
        })),

      setActivePersona: (id) =>
        set((state) => ({
          personas: state.personas.map((p) => ({
            ...p,
            isActive: p.id === id,
          })),
          activePersonaId: id,
        })),
    }),
    {
      name: 'emotion-ai-learn',
      // 人格与资料按用户隔离（服务端按 uid 过滤），不带 userId 的本地缓存会串账号：
      // 只持久化「非用户隔离」的偏好类字段，personas/materials 每次进页从服务端拉。
      partialize: (state) => ({
        activePersonaId: state.activePersonaId,
      }),
      // 旧版本缓存里可能残留别人账号的 personas/materials：启动时清掉这两个字段
      onRehydrateStorage: () => (state) => {
        try {
          const raw = localStorage.getItem('emotion-ai-learn');
          if (raw) {
            const obj = JSON.parse(raw) as { state?: Record<string, unknown> };
            if (obj?.state) {
              delete obj.state.personas;
              delete obj.state.materials;
              localStorage.setItem('emotion-ai-learn', JSON.stringify(obj));
            }
          }
        } catch { /* 忽略 */ }
        void state;
      },
    }
  )
);
