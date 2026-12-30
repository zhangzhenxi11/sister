/**
 * 情感顾问 Agent —— 数据层
 *
 * 对话与分析合一：发文字就是聊天，发图（可多张）就自动分析。
 * 图片不入库：仅当轮上传，服务端用完即弃。
 */
import { create } from 'zustand';
import { authFetch } from '@/stores/authStore';
import type { AnalysisResult } from '../../api/services/analysis/types';

export interface AgentMessage {
  role: 'user' | 'assistant';
  content: string;
  createdAt?: string;
  /** 前端临时 id */
  localId?: string;
  /** 仅本地展示：本轮发送的图片预览（不持久化） */
  localImages?: string[];
  /** 服务端持久化的截图 URL（/uploads/chatimg-xxx.png）；历史回看时渲染（2026-12-30） */
  images?: string[];
  /** 本轮分析的结构化结果（渲染成卡片） */
  analysis?: AnalysisResult;
  /** 本轮分析走过的步骤（用于回看"思考过程"） */
  steps?: StepProgress[];
  /** 本轮是否使用了人格（名称）；缺省 = 默认九术流水线 */
  personaName?: string;
}

export interface AgentConversation {
  id: string;
  title: string;
  personId?: string;
  messageCount?: number;
  preview?: string;
  updatedAt?: string;
  messages: AgentMessage[];
}

export interface SendInput {
  text: string;
  /** 多张图片的 data URI */
  images?: string[];
  personId?: string;
  /**
   * 「思路」——合并后的统一选择（2026-12-29）。
   * 可以是内置思路 id（jiushu/gentle/rational/humorous/direct）或人格 id。
   * 不传 = 默认（九术流水线）。
   */
  thoughtId?: string;
  /**
   * 用户补充的前提/想法（P1-1「添加思路」）。
   *
   * 产品价值：把 AI 从"替你做决定"变成"按你的约束推演"，
   * 提高建议相关性，也降低对结果的抵触。
   */
  extraThought?: string;
}

/** 分析流水线的单步进度 */
export interface StepProgress {
  step: number;
  name: string;
  status: 'running' | 'done';
  /** 该步的中间结果摘要 */
  detail?: string;
}

interface AgentState {
  list: Array<Omit<AgentConversation, 'messages'>>;
  current: AgentConversation | null;
  listLoading: boolean;
  sending: boolean;
  /** 当前正在进行的分析步骤（用于展示"思考过程"） */
  steps: StepProgress[];
  error: string;

  loadList: (personId?: string) => Promise<void>;
  open: (id: string) => Promise<void>;
  startNew: () => void;
  remove: (id: string) => Promise<void>;
  send: (input: SendInput) => Promise<void>;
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

/**
 * 把底层错误转成用户看得懂的话。
 *
 * iOS Safari 在连接被中断时抛 "Load failed"，Chrome 抛
 * "Failed to fetch"，直接透传会让用户一头雾水。
 */
function friendlyError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e ?? '');
  if (/load failed|failed to fetch|networkerror/i.test(raw)) {
    return '连接中断了，请重试（若在手机上，请确认与服务端仍在同一网络）';
  }
  if (/timed? ?out|timeout/i.test(raw)) {
    return '分析超时，请重试';
  }
  /**
   * P1-3 兜底：屏蔽"原始技术报错"。
   *
   * 后端已做友好化（services/errors.ts 的 friendlyUpstreamError），
   * 但万一某条链路漏了，不要把这类东西直接给用户看：
   *   `HTTP 402: {"error":{"message":"Insufficient Balance"}}`
   * 宁可给一句笼统但可执行的提示。
   */
  if (/\b(4\d{2}|5\d{2})\b/.test(raw) && /[{[]/.test(raw)) {
    return 'AI 服务返回异常，请稍后重试；若持续出现，请检查「设置」中的 API Key 与额度。';
  }
  if (/insufficient|quota|balance/i.test(raw)) {
    return 'AI 服务额度不足，请在「设置」中更换 API Key。';
  }
  return raw || '发送失败';
}

/**
 * 消费 SSE 流，返回 done 事件的数据。
 * onEvent 用于逐步回调（分析进度）。
 *
 * idleTimeoutMs：多久没收到任何字节就判定卡死。
 * 后端每 15 秒推送一行 SSE 心跳注释保活，因此 60 秒仍无数据即视为断线。
 * 这个值必须小于 iOS Safari 的连接空闲超时，否则浏览器会先掐断连接，
 * 前端只能拿到笼统的 "Load failed" 而不是明确的超时提示。
 */
/**
 * 流被外部掐断（≠ 服务端报错）：手机切后台、网络闪断、空闲超时。
 * 这类情况服务端分析仍在进行并落库——客户端应走「后台恢复」而非报错放弃。
 */
class StreamInterruptError extends Error {}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

async function consumeStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (evt: { event: string; data: unknown }) => void,
  idleTimeoutMs = 60_000,
): Promise<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let done: unknown = null;
  let failed: string | null = null;

  while (true) {
    // 读下一块数据；超过 idleTimeoutMs 没有任何事件即判卡死，并清理定时器
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new StreamInterruptError('分析超时')), idleTimeoutMs);
    });
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await Promise.race([reader.read(), timeout]);
    } catch (e) {
      // 读流失败 = 连接被掐（iOS 后台挂起/网络断）→ 交给后台恢复，不是服务端的错
      throw e instanceof StreamInterruptError
        ? e
        : new StreamInterruptError('连接中断');
    } finally {
      if (timer) clearTimeout(timer);
    }
    const { value, done: finished } = chunk;
    if (finished) break;
    buffer += decoder.decode(value, { stream: true });

    const parts = buffer.split('\n\n');
    buffer = parts.pop() ?? '';
    for (const part of parts) {
      const eventName = part.match(/^event: (.+)$/m)?.[1]?.trim();
      const dataLine = part.match(/^data: (.+)$/m)?.[1];
      if (!eventName || !dataLine) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(dataLine);
      } catch {
        continue;
      }
      const evt = { event: eventName, data: parsed };

      if (eventName === 'done') {
        done = parsed;
      } else if (eventName === 'error') {
        failed = (parsed as { message?: string })?.message || '处理失败';
      } else {
        onEvent(evt);
      }
    }
  }

  if (failed) throw new Error(failed);
  if (!done) throw new StreamInterruptError('连接中断');
  return done;
}

/**
 * 后台恢复（2026-12-31）：手机切后台掐断 SSE 后，服务端仍在分析并落库。
 * 轮询该人物最近会话：一旦出现比基线新的 assistant 回复，即接管为当前对话。
 * 返回 null = 超时未恢复（分析可能仍未完成，引导用户稍后从「历史」查看）。
 */
async function recoverReplyAfterInterrupt(
  personId: string | undefined,
  baselineUpdatedAt: number,
  attempts = 25,
  intervalMs = 4_000,
): Promise<AgentConversation | null> {
  for (let i = 0; i < attempts; i++) {
    await sleep(intervalMs);
    try {
      const qs = personId ? `?personId=${encodeURIComponent(personId)}` : '';
      const list = await unwrap<Array<Omit<AgentConversation, 'messages'>>>(
        await authFetch(`/api/chat/agent/conversations${qs}`),
      );
      if (list.length === 0) continue;
      const latest = list[0];
      // 无新动静（用户消息都还没落库）→ 继续等
      if (new Date(latest.updatedAt ?? 0).getTime() <= baselineUpdatedAt) continue;
      const conv = await unwrap<AgentConversation>(
        await authFetch(`/api/chat/agent/conversations/${latest.id}`),
      );
      const last = (conv.messages ?? []).at(-1);
      if (last?.role === 'assistant') {
        return conv; // 回复已落库，恢复完成
      }
      // 最后一条还是用户消息 → 分析仍在进行，继续轮询
    } catch { /* 轮询请求失败（网络仍断）→ 继续 */ }
  }
  return null;
}

export const useAgentStore = create<AgentState>()((set, get) => ({
  list: [],
  current: null,
  listLoading: false,
  sending: false,
  steps: [],
  error: '',

  loadList: async (personId) => {
    set({ listLoading: true });
    try {
      const qs = personId ? `?personId=${encodeURIComponent(personId)}` : '';
      const res = await authFetch(`/api/chat/agent/conversations${qs}`);
      const data = await unwrap<Array<Omit<AgentConversation, 'messages'>>>(res);
      set({ list: data });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : '加载会话失败' });
    } finally {
      set({ listLoading: false });
    }
  },

  open: async (id) => {
    set({ error: '' });
    try {
      const res = await authFetch(`/api/chat/agent/conversations/${id}`);
      const data = await unwrap<AgentConversation>(res);
      set({ current: { ...data, messages: data.messages ?? [] } });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : '打开会话失败' });
    }
  },

  startNew: () => set({ current: null, error: '' }),

  remove: async (id) => {
    try {
      const res = await authFetch(`/api/chat/agent/conversations/${id}`, { method: 'DELETE' });
      await unwrap<unknown>(res);
      const { current } = get();
      set({
        list: get().list.filter(c => c.id !== id),
        current: current?.id === id ? null : current,
      });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : '删除失败' });
    }
  },

  send: async ({ text, images, personId, thoughtId, extraThought }) => {
    if (get().sending) return;
    const content = text.trim();
    const hasImages = Boolean(images && images.length > 0);
    if (!content && !hasImages) return;

    set({ sending: true, steps: [], error: '' });

    // 乐观更新
    const localId = `local-${Date.now()}`;
    const optimistic: AgentMessage = {
      role: 'user',
      content: content || (images && images.length > 1 ? `[发送了 ${images.length} 张截图]` : '[发送了一张截图]'),
      localImages: images,
      createdAt: new Date().toISOString(),
      localId,
    };
    const { current } = get();
    set({
      current: current
        ? { ...current, messages: [...current.messages, optimistic] }
        : { id: '', title: '新对话', personId, messages: [optimistic] },
    });

    /**
     * 后台恢复基线（2026-12-31）：发送前记下该人物最近会话的更新时间。
     * 断连恢复轮询时，只有 updatedAt 超过基线才说明本轮消息已落库。
     */
    let baselineUpdatedAt = 0;
    try {
      const qs = personId ? `?personId=${encodeURIComponent(personId)}` : '';
      const list = await unwrap<Array<Omit<AgentConversation, 'messages'>>>(
        await authFetch(`/api/chat/agent/conversations${qs}`),
      );
      if (list.length > 0) {
        baselineUpdatedAt = new Date(list[0].updatedAt ?? 0).getTime() || 0;
      }
    } catch { /* 基线获取失败不阻断发送（按 0 处理） */ }

    try {
      const res = await authFetch('/api/chat/agent/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          personId,
          conversationId: current?.id || undefined,
          // ★新对话声明（2026-12-31）：current 无 id（开启新对话后）时告知服务端
          // 新建线程，不再续接该人物最近会话——否则「新开对话」永远并进旧线程，
          // 历史列表只剩一条合并记录。旧版服务端/客户端无此字段时行为不变。
          newConversation: !current?.id,
          message: content,
          images,
          // 统一思路：内置 id 或 人格 id 都走 personaId 字段，后端 resolveThought 识别
          personaId: thoughtId,
          extraThought: extraThought?.trim() || undefined,
        }),
      });

      if (!res.ok) {
        let msg = `请求失败（${res.status}）`;
        try {
          const j = await res.json();
          if (j?.error) msg = j.error;
        } catch { /* 忽略 */ }
        throw new Error(msg);
      }
      if (!res.body) throw new Error('当前环境不支持流式读取');

      // 消费 SSE
      const finalData = await consumeStream(res.body, (evt) => {
        if (evt.event === 'step') {
          const p = evt.data as StepProgress;
          set(s => {
            const next = s.steps.filter(x => x.step !== p.step);
            next.push(p);
            return { steps: next.sort((a, b) => a.step - b.step) };
          });
        }
      });

      const data = finalData as {
        conversationId: string;
        personId?: string;
        title: string;
        message: { role: 'user'; content: string; createdAt?: string; images?: string[] };
        reply: string;
        analysis?: AnalysisResult;
        personaName?: string;
      };

      const prev = get().current;
      const base = (prev?.messages ?? []).filter(m => m.localId !== localId);

      set({
        current: {
          id: data.conversationId,
          personId: data.personId,
          title: data.title,
          messages: [
            ...base,
            { ...data.message, role: 'user', localImages: optimistic.localImages },
            {
              role: 'assistant',
              content: data.reply,
              createdAt: new Date().toISOString(),
              analysis: data.analysis,
              personaName: data.personaName,
              /** 把这次的分析步骤存进消息，历史里也能回看 */
              steps: get().steps.length > 0 ? [...get().steps] : undefined,
            },
          ],
        },
        steps: [],
      });

      void get().loadList(personId);
    } catch (e) {
      // ---- 真错误（服务端明确报错）：直接提示，保留乐观消息 ----
      // 服务端在分析前就已持久化用户消息，删乐观消息反而与服务器状态不一致。
      if (!(e instanceof StreamInterruptError)) {
        set({ error: friendlyError(e), steps: [] });
        return;
      }

      // ---- 断连（手机切后台/网络闪断/空闲超时）：服务端仍在分析并落库 ----
      // 不报错、不删消息，进入后台恢复：轮询最近会话直至回复出现。
      set({
        error: '',
        steps: [{
          step: 9,
          name: '后台恢复',
          status: 'running',
          detail: '切后台导致连接中断，服务端仍在分析，正在等待结果…',
        }],
      });
      const recovered = await recoverReplyAfterInterrupt(personId, baselineUpdatedAt);
      if (recovered) {
        // 恢复成功：用服务器真实记录接管（含用户消息、图片与分析结果）
        set({
          current: { ...recovered, messages: recovered.messages ?? [] },
          error: '',
          steps: [],
        });
        void get().loadList(personId);
      } else {
        // 轮询窗口内未出现回复：分析可能仍未完成——保留乐观消息并引导
        set({
          error: '连接中断，但分析可能仍在后台进行：稍后点「历史」打开这个对话即可看到结果',
          steps: [],
        });
      }
    } finally {
      set({ sending: false });
    }
  },

  clearError: () => set({ error: '' }),
}));
