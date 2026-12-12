/**
 * 会话仓储层（Repository）
 *
 * 产品模型：会话归属于"人"，人可以有多个会话。
 * 图片不入库，消息只存文本。
 *
 * 后期换 Postgres / MySQL 时，只改文件底部 `conversationRepo` 的实例，
 * 上层代码无需修改。
 */
import { v4 as uuidv4 } from 'uuid';
import type { StoredConversation, StoredMessage } from '../data/store.js';
import { getConversations, persistConversations } from '../data/store.js';

/** 会话摘要（列表用，不返回全部消息） */
export interface ConversationSummary {
  id: string;
  title: string;
  personId?: string;
  messageCount: number;
  updatedAt: Date;
  /** 最后一条消息的文本预览 */
  preview: string;
}

/** 新建会话的参数 */
export interface CreateConversationInput {
  title: string;
  personId?: string;
  personaId?: string;
}

export interface ConversationRepository {
  /** 列出会话摘要；传 personId 则只返回该人物的会话。按更新时间倒序 */
  list(userId: string, personId?: string): Promise<ConversationSummary[]>;
  get(userId: string, id: string): Promise<StoredConversation | null>;
  create(userId: string, input: CreateConversationInput): Promise<StoredConversation>;
  append(userId: string, id: string, message: StoredMessage): Promise<StoredConversation | null>;
  rename(userId: string, id: string, title: string): Promise<boolean>;
  remove(userId: string, id: string): Promise<boolean>;
  /** 删除某人物名下所有会话（人物档案被删除时清理） */
  removeByPerson(userId: string, personId: string): Promise<number>;
}

function previewOf(message: StoredMessage | undefined): string {
  if (!message) return '';
  return message.content.slice(0, 40);
}

class FileConversationRepository implements ConversationRepository {
  private all(): StoredConversation[] {
    return getConversations();
  }

  private owns(conv: StoredConversation, userId: string): boolean {
    return (conv.userId ?? 'anonymous') === userId;
  }

  async list(userId: string, personId?: string): Promise<ConversationSummary[]> {
    return this.all()
      .filter(c => this.owns(c, userId))
      .filter(c => (personId ? c.personId === personId : true))
      .map(c => ({
        id: c.id,
        title: c.title,
        personId: c.personId,
        messageCount: c.messages.length,
        updatedAt: new Date(c.updatedAt),
        preview: previewOf(c.messages[c.messages.length - 1]),
      }))
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  }

  async get(userId: string, id: string): Promise<StoredConversation | null> {
    const conv = this.all().find(c => c.id === id);
    if (!conv || !this.owns(conv, userId)) return null;
    return conv;
  }

  async create(userId: string, input: CreateConversationInput): Promise<StoredConversation> {
    const now = new Date();
    const conv: StoredConversation = {
      id: uuidv4(),
      userId,
      personId: input.personId,
      title: input.title.slice(0, 40) || '新对话',
      messages: [],
      personaId: input.personaId,
      createdAt: now,
      updatedAt: now,
    };
    this.all().unshift(conv);
    persistConversations();
    return conv;
  }

  async append(userId: string, id: string, message: StoredMessage): Promise<StoredConversation | null> {
    const conv = await this.get(userId, id);
    if (!conv) return null;
    conv.messages.push({ ...message, createdAt: message.createdAt ?? new Date().toISOString() });
    conv.updatedAt = new Date();
    persistConversations();
    return conv;
  }

  async rename(userId: string, id: string, title: string): Promise<boolean> {
    const conv = await this.get(userId, id);
    if (!conv) return false;
    conv.title = title.slice(0, 40);
    conv.updatedAt = new Date();
    persistConversations();
    return true;
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const all = this.all();
    const index = all.findIndex(c => c.id === id && this.owns(c, userId));
    if (index === -1) return false;
    all.splice(index, 1);
    persistConversations();
    return true;
  }

  async removeByPerson(userId: string, personId: string): Promise<number> {
    const all = this.all();
    const removed = all.filter(c => c.personId === personId && this.owns(c, userId));
    if (removed.length === 0) return 0;
    const kept = all.filter(c => !(c.personId === personId && this.owns(c, userId)));
    // 原地替换内容，保持 store 持有的数组引用不变
    all.length = 0;
    all.push(...kept);
    persistConversations();
    return removed.length;
  }
}

/** 当前实现；换数据库时替换这一行 */
export const conversationRepo: ConversationRepository = new FileConversationRepository();
