/**
 * 人物画像 API 客户端（/api/chat/persons/:id/portrait/*）
 */
import { authFetch } from '@/stores/authStore';

export interface PortraitItem {
  id: string;
  dimension: '思维逻辑' | '心理特征' | '三观情感观' | '性格' | '处世态度';
  content: string;
  evidence: string[];
  confidence: 'high' | 'medium' | 'low';
  status: 'pending' | 'confirmed' | 'rejected';
  createdAt: string;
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

export async function getPortraitItems(personId: string): Promise<PortraitItem[]> {
  const res = await authFetch(`/api/chat/persons/${personId}/portrait`);
  return unwrap<PortraitItem[]>(res);
}

export async function generatePortrait(
  personId: string,
  file: File,
): Promise<{ items: PortraitItem[]; rivalTurnCount: number; mock: boolean }> {
  const fd = new FormData();
  fd.append('file', file);
  const res = await authFetch(`/api/chat/persons/${personId}/portrait/generate`, {
    method: 'POST',
    body: fd,
  });
  return unwrap(res);
}

export async function resolvePortrait(
  personId: string,
  ids: string[],
  action: 'confirm' | 'reject',
): Promise<PortraitItem[]> {
  const res = await authFetch(`/api/chat/persons/${personId}/portrait/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids, action }),
  });
  return unwrap<PortraitItem[]>(res);
}
