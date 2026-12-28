/**
 * 复盘页全局状态（内存级，同 analyzeStore 的设计）
 * 路由切换不丢进度；复盘进行中离开页面，流式结果照常写入。
 */
import { create } from 'zustand';
import type { ReviewResult, ReviewPortraitLink } from '../../api/services/review/types';
import { reviewWithStream, type ReviewStepEvent } from '@/lib/reviewStream';

const ACCEPTED_EXTS = ['html', 'htm', 'docx', 'xlsx', 'xls', 'txt', 'md', 'markdown'];
export const REVIEW_ACCEPT = '.html,.htm,.docx,.xlsx,.xls,.txt,.md,.markdown';

function extOf(name: string): string {
  return name.toLowerCase().split('.').pop() || '';
}

interface ReviewState {
  file: File | null;
  steps: ReviewStepEvent[];
  running: boolean;
  result: ReviewResult | null;
  /** 复盘完成后画像联动结果（仅当归档到人物时有值） */
  portraitLink: ReviewPortraitLink | null;
  error: string;

  setFile: (f: File | null) => void;
  clearFile: () => void;
  runReview: (personId?: string, personaId?: string | null) => Promise<void>;
  setResult: (r: ReviewResult | null) => void;
}

export const useReviewStore = create<ReviewState>()((set, get) => ({
  file: null,
  steps: [],
  running: false,
  result: null,
  portraitLink: null,
  error: '',

  setFile: (f) => {
    if (!f) {
      set({ file: null, error: '' });
      return;
    }
    if (!ACCEPTED_EXTS.includes(extOf(f.name))) {
      set({ error: `不支持的格式（支持：${ACCEPTED_EXTS.join('/')}）` });
      return;
    }
    if (f.size > 50 * 1024 * 1024) {
      set({ error: '文件过大（上限 50MB）' });
      return;
    }
    set({ file: f, error: '', result: null });
  },

  clearFile: () => set({ file: null }),

  runReview: async (personId?: string, personaId?: string | null) => {
    const { file, running } = get();
    if (!file || running) return;
    set({ running: true, steps: [], error: '' });
    try {
      const data = await reviewWithStream(file, e => {
        set(s => {
          const next = s.steps.filter(x => x.step !== e.step);
          next.push(e);
          return { steps: next.sort((a, b) => a.step - b.step) };
        });
      }, personId, personaId);
      // 完成后清空文件（结果已含全部信息），保留结果
      set({ result: data, portraitLink: data.portrait ?? null, file: null });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : '网络异常，请稍后重试' });
    } finally {
      set({ running: false });
    }
  },

  setResult: (r) => set({ result: r, portraitLink: null }),
}));
