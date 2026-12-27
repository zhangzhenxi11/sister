/**
 * 流式创建人格：POST /api/learn/persona/stream（SSE）
 *
 * 分块全文蒸馏要逐块调 LLM（一本 10 万字书 ≈ 60 块 ≈ 1-3 分钟），
 * 用 SSE 能实时看到「第几块/共几块」与最终耗时，避免"卡住黑屏"。
 */
import { authFetch } from '@/stores/authStore';

export interface PersonaStepEvent {
  step: number;
  name: string;
  status: 'running' | 'done';
  detail?: string;
}

export interface PersonaDistillStats {
  totalChunks: number;
  processedChunks: number;
  failedChunks: number;
  points: number;
  branches: number;
  leaves: number;
  durationMs: number;
}

export interface CreatedPersona {
  id: string;
  name: string;
  description: string;
  style: string;
  isActive: boolean;
  materialIds: string[];
  knowledgeGraph?: Array<{ id: string; type?: string; content?: string; parentId?: string }>;
}

export async function createPersonaWithStream(
  materialIds: string[],
  onStep: (e: PersonaStepEvent) => void,
  name = '',
): Promise<{ persona: CreatedPersona; distill?: PersonaDistillStats }> {
  const res = await authFetch('/api/learn/persona/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, materialIds }),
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

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  return new Promise((resolve, reject) => {
    const pump = async (): Promise<void> => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          reject(new Error('连接中断，请重试'));
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split('\n\n');
        buffer = parts.pop() ?? '';
        for (const part of parts) {
          const event = part.match(/^event: (.+)$/m)?.[1]?.trim();
          const dataLine = part.match(/^data: (.+)$/m)?.[1];
          if (!event || !dataLine) continue;
          let data: unknown;
          try { data = JSON.parse(dataLine); } catch { continue; }
          if (event === 'step') {
            onStep(data as PersonaStepEvent);
          } else if (event === 'done') {
            const d = data as { persona: CreatedPersona; distill?: PersonaDistillStats };
            resolve({ persona: d.persona, distill: d.distill });
            return;
          } else if (event === 'error') {
            reject(new Error((data as { message?: string })?.message || '创建人格失败'));
            return;
          }
        }
      }
    };
    pump().catch(reject);
  });
}
