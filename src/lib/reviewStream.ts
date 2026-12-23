/**
 * 复盘流式调用：multipart 上传文件 + fetch + ReadableStream 消费 SSE
 * （POST /api/review/stream），逐步回调四步进度，最终 resolve ReviewResult。
 */
import { authFetch } from '@/stores/authStore';
import type { ReviewResult } from '../../api/services/review/types';

export interface ReviewStepEvent {
  step: number;
  name: string;
  status: 'running' | 'done';
  detail?: string;
}

export async function reviewWithStream(
  file: File,
  onStep: (e: ReviewStepEvent) => void,
  personId?: string,
): Promise<ReviewResult> {
  const fd = new FormData();
  fd.append('file', file);
  if (personId) {
    fd.append('personId', personId);
  }

  // authFetch 自动携带登录态与设置页配置的 LLM 覆盖头；
  // multipart 的 Content-Type 边界由浏览器自动设置，不要手动指定
  const res = await authFetch('/api/review/stream', {
    method: 'POST',
    body: fd,
  });
  if (!res.ok) {
    let message = `请求失败（${res.status}）`;
    try {
      const json = await res.json();
      if (json?.error) message = json.error;
    } catch { /* 忽略解析失败 */ }
    throw new Error(message);
  }
  if (!res.body) {
    throw new Error('当前环境不支持流式读取');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  return new Promise<ReviewResult>((resolve, reject) => {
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
          try {
            data = JSON.parse(dataLine);
          } catch {
            continue;
          }
          if (event === 'step') {
            onStep(data as ReviewStepEvent);
          } else if (event === 'done') {
            resolve(data as ReviewResult);
            return;
          } else if (event === 'error') {
            reject(new Error((data as { message?: string })?.message || '复盘失败'));
            return;
          }
        }
      }
    };
    pump().catch(reject);
  });
}
