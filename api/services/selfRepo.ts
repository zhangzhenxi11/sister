/**
 * 自我档案仓储（Repository）
 *
 * 与 personRepo / chatRepo 相同的设计：隔离存储实现，后续换数据库只改文件底部一行。
 *
 * 存储布局（每个用户一个文件，避免写放大与串号）：
 *   data/self-{userId}.json        SelfProfile（含风格卡、价值体系、画像）
 *   data/self-corpus-{userId}.json 语料池（SelfCorpusItem[]，单独文件避免主文件膨胀）
 *
 * 语料池单独存放的原因：
 *   语料是高频追加的（每次对话/分析都可能新增），
 *   而 SelfProfile 是低频更新的。
 *   分开后，追加语料不必重写整个 SelfProfile。
 */
import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { sqliteSelfRepository } from './business/selfSqlite.js';
import {
  CORPUS_FUSION_THRESHOLD,
  MAX_CORPUS_ITEMS,
  type SelfCorpusItem,
  type SelfGrowthLog,
  type SelfProfile,
  type SelfStyleCard,
  type SelfValue,
  type SelfValueCategory,
  type UpdateSelfInput,
  type CorpusSource,
} from './selfTypes.js';

export interface SelfRepository {
  /** 取用户的自我档案；不存在时返回 null（不落盘） */
  get(userId: string): Promise<SelfProfile | null>;

  /** 取档案；不存在时返回一份空骨架（不落盘，供路由层直接使用） */
  getOrEmpty(userId: string): Promise<SelfProfile>;

  /** 空骨架是否算"已建档"（有风格卡或有非基线价值） */
  isEstablished(userId: string): Promise<boolean>;

  /** 更新基础字段（自称/定位/画像） */
  update(userId: string, patch: UpdateSelfInput): Promise<SelfProfile>;

  /** 追加一条价值（结构化录入） */
  addValue(
    userId: string,
    input: { category: SelfValueCategory; content: string; weight?: number; source?: SelfValue['source'] },
  ): Promise<SelfValue>;

  /** 更新一条价值（内容/权重/确认状态） */
  updateValue(
    userId: string,
    valueId: string,
    patch: Partial<Pick<SelfValue, 'content' | 'weight' | 'status'>>,
  ): Promise<SelfValue | null>;

  /** 删除一条价值 */
  removeValue(userId: string, valueId: string): Promise<boolean>;

  /** 写入风格卡（融合结果） */
  setStyleCard(userId: string, card: SelfStyleCard): Promise<void>;

  /** 清空风格卡与语料池（隐私要求：一键清空） */
  clearStyleAndCorpus(userId: string): Promise<void>;

  // ── 语料池 ──
  /** 追加语料；返回追加后的 pendingCorpus（供调用方判断是否触发融合） */
  appendCorpus(
    userId: string,
    input: { source: CorpusSource; texts: string[]; personId?: string },
  ): Promise<{ pendingCorpus: number; total: number }>;

  /** 读取语料（用于风格提取）；limit 为最近 N 条 */
  listCorpus(userId: string, limit?: number): Promise<SelfCorpusItem[]>;

  /** 语料条数 */
  corpusCount(userId: string): Promise<number>;

  /** 是否需要触发风格融合（pendingCorpus >= 阈值） */
  needsFusion(userId: string): Promise<boolean>;

  /**
   * 标记"已完成一次融合尝试"（清零 pendingCorpus）。
   *
   * 语义说明：**无论融合成功还是降级，都应调用**。
   * 原因：pendingCorpus 是"距上次尝试"的计数器，不是"待处理"队列。
   *   - 若降级时不清零，LLM 持续不可用（如 API 欠费）时，
   *     每新增一条语料都会重复触发一次注定失败的融合，造成无谓等待。
   *   - 清零后需再累积满阈值才会重试，天然形成退避。
   */
  markFused(userId: string): Promise<void>;

  // ── 成长轨迹 ──
  addGrowthLog(
    userId: string,
    input: Omit<SelfGrowthLog, 'id' | 'userId' | 'createdAt'>,
  ): Promise<SelfGrowthLog>;
  listGrowthLogs(userId: string, limit?: number): Promise<SelfGrowthLog[]>;
}

const dataDir = path.join(process.cwd(), 'data');

function reviveDate(v: unknown, fallback = new Date()): Date {
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? fallback : d;
}

/** userId 做文件名需过滤非法字符 */
function safeId(userId: string): string {
  return userId.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** 生成一份空档案骨架（不落盘） */
function emptyProfile(userId: string): SelfProfile {
  const now = new Date();
  return {
    userId,
    styleCard: null,
    values: [],
    corpusSamples: 0,
    pendingCorpus: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function reviveProfile(raw: Record<string, unknown>, userId: string): SelfProfile {
  const base = emptyProfile(userId);
  const p = raw as unknown as Partial<SelfProfile>;
  return {
    ...base,
    ...p,
    userId,
    values: Array.isArray(p.values)
      ? p.values.map(v => ({
          ...v,
          createdAt: reviveDate((v as unknown as Record<string, unknown>).createdAt),
          updatedAt: reviveDate((v as unknown as Record<string, unknown>).updatedAt),
        }))
      : [],
    styleCard: p.styleCard
      ? {
          ...p.styleCard,
          updatedAt: reviveDate((p.styleCard as unknown as Record<string, unknown>).updatedAt),
        }
      : null,
    createdAt: reviveDate(raw.createdAt),
    updatedAt: reviveDate(raw.updatedAt),
  };
}

function reviveCorpusItem(raw: Record<string, unknown>): SelfCorpusItem {
  return {
    ...(raw as unknown as SelfCorpusItem),
    createdAt: reviveDate(raw.createdAt),
  };
}

function reviveGrowthLog(raw: Record<string, unknown>): SelfGrowthLog {
  return {
    ...(raw as unknown as SelfGrowthLog),
    createdAt: reviveDate(raw.createdAt),
  };
}

/** 读 JSON 数组（容错：文件不存在/损坏/非数组均返回空） */
function readArray(file: string): Record<string, unknown>[] {
  if (!fs.existsSync(file)) return [];
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is Record<string, unknown> => typeof x === 'object' && x !== null,
    );
  } catch {
    console.error(`[self] 读取失败，视为空: ${file}`);
    return [];
  }
}

function writeJson(file: string, data: unknown): void {
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

class FileSelfRepository implements SelfRepository {
  private profileFile(userId: string): string {
    return path.join(dataDir, `self-${safeId(userId)}.json`);
  }

  private corpusFile(userId: string): string {
    return path.join(dataDir, `self-corpus-${safeId(userId)}.json`);
  }

  private growthFile(userId: string): string {
    return path.join(dataDir, `self-growth-${safeId(userId)}.json`);
  }

  /** 读档案（返回 null 表示未建档） */
  private readProfile(userId: string): SelfProfile | null {
    const file = this.profileFile(userId);
    if (!fs.existsSync(file)) return null;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (typeof parsed !== 'object' || parsed === null) return null;
      return reviveProfile(parsed as Record<string, unknown>, userId);
    } catch {
      console.error(`[self] 档案解析失败，视为未建档: ${file}`);
      return null;
    }
  }

  private writeProfile(profile: SelfProfile): void {
    profile.updatedAt = new Date();
    writeJson(this.profileFile(profile.userId), profile);
  }

  async get(userId: string): Promise<SelfProfile | null> {
    return this.readProfile(userId);
  }

  async getOrEmpty(userId: string): Promise<SelfProfile> {
    return this.readProfile(userId) ?? emptyProfile(userId);
  }

  /**
   * 是否算"已建档"。
   *
   * 判定标准（任一成立）：
   *   - 有风格卡
   *   - 有任一非基线来源的价值（source 为 manual/inferred/learned）
   *
   * 注意：NEUTRAL_SELF_BASELINE 不落盘，所以"有 values 长度 > 0"即为用户自建。
   */
  async isEstablished(userId: string): Promise<boolean> {
    const profile = this.readProfile(userId);
    if (!profile) return false;
    if (profile.styleCard) return true;
    return profile.values.length > 0;
  }

  async update(userId: string, patch: UpdateSelfInput): Promise<SelfProfile> {
    const profile = this.readProfile(userId) ?? emptyProfile(userId);
    if (patch.displayName !== undefined) {
      profile.displayName = patch.displayName.trim().slice(0, 20) || undefined;
    }
    if (patch.positioning !== undefined) {
      profile.positioning = patch.positioning.trim().slice(0, 200) || undefined;
    }
    if (patch.mbti !== undefined) {
      // 校验 16 型；非法值视为清除（避免脏数据进入生成链路）
      const m = patch.mbti.trim().toUpperCase();
      const valid = /^(I|E)(N|S)(T|F)(J|P)$/.test(m);
      profile.mbti = valid ? m : undefined;
      // 手填一律标记为 manual（推断入口后续单独提供）
      profile.mbtiSource = valid ? 'manual' : undefined;
    }
    if (patch.portrait !== undefined) {
      profile.portrait = { ...(profile.portrait || {}), ...patch.portrait };
    }
    this.writeProfile(profile);
    return profile;
  }

  async addValue(
    userId: string,
    input: {
      category: SelfValueCategory;
      content: string;
      weight?: number;
      source?: SelfValue['source'];
    },
  ): Promise<SelfValue> {
    const profile = this.readProfile(userId) ?? emptyProfile(userId);
    const now = new Date();
    const value: SelfValue = {
      id: uuidv4(),
      category: input.category,
      content: input.content.trim().slice(0, 200),
      weight: typeof input.weight === 'number' ? Math.min(1, Math.max(0, input.weight)) : 0.5,
      source: input.source ?? 'manual',
      // 手填默认已确认；推断类需用户确认
      status: (input.source ?? 'manual') === 'manual' ? 'confirmed' : 'pending',
      createdAt: now,
      updatedAt: now,
    };
    profile.values.push(value);
    this.writeProfile(profile);
    return value;
  }

  async updateValue(
    userId: string,
    valueId: string,
    patch: Partial<Pick<SelfValue, 'content' | 'weight' | 'status'>>,
  ): Promise<SelfValue | null> {
    const profile = this.readProfile(userId);
    if (!profile) return null;
    const value = profile.values.find(v => v.id === valueId);
    if (!value) return null;
    if (patch.content !== undefined) value.content = patch.content.trim().slice(0, 200);
    if (patch.weight !== undefined) value.weight = Math.min(1, Math.max(0, patch.weight));
    if (patch.status !== undefined) value.status = patch.status;
    value.updatedAt = new Date();
    this.writeProfile(profile);
    return value;
  }

  async removeValue(userId: string, valueId: string): Promise<boolean> {
    const profile = this.readProfile(userId);
    if (!profile) return false;
    const next = profile.values.filter(v => v.id !== valueId);
    if (next.length === profile.values.length) return false;
    profile.values = next;
    this.writeProfile(profile);
    return true;
  }

  async setStyleCard(userId: string, card: SelfStyleCard): Promise<void> {
    const profile = this.readProfile(userId) ?? emptyProfile(userId);
    profile.styleCard = card;
    profile.corpusSamples = Math.max(profile.corpusSamples, card.sampleCount);
    this.writeProfile(profile);
  }

  async clearStyleAndCorpus(userId: string): Promise<void> {
    // 清风格卡
    const profile = this.readProfile(userId);
    if (profile) {
      profile.styleCard = null;
      profile.corpusSamples = 0;
      profile.pendingCorpus = 0;
      this.writeProfile(profile);
    }
    // 清语料池
    const corpusFile = this.corpusFile(userId);
    if (fs.existsSync(corpusFile)) fs.unlinkSync(corpusFile);
  }

  /* ---------------- 语料池 ---------------- */

  async appendCorpus(
    userId: string,
    input: { source: CorpusSource; texts: string[]; personId?: string },
  ): Promise<{ pendingCorpus: number; total: number }> {
    const texts = input.texts
      .map(t => t.trim())
      .filter(t => t.length > 0)
      // 单条语料上限 500 字，超长截断（避免异常输入撑爆文件）
      .map(t => t.slice(0, 500));

    if (texts.length === 0) {
      return { pendingCorpus: 0, total: 0 };
    }

    const file = this.corpusFile(userId);
    let items = readArray(file).map(reviveCorpusItem);
    const now = new Date();

    for (const text of texts) {
      items.push({
        id: uuidv4(),
        text,
        source: input.source,
        personId: input.personId,
        createdAt: now,
      });
    }

    // 超出上限时丢弃最旧的（保留最近 MAX_CORPUS_ITEMS 条）
    if (items.length > MAX_CORPUS_ITEMS) {
      items = items.slice(-MAX_CORPUS_ITEMS);
    }

    writeJson(file, items);

    // 同步到档案的计数（pendingCorpus 用于阈值判定）
    const profile = this.readProfile(userId) ?? emptyProfile(userId);
    profile.corpusSamples = items.length;
    profile.pendingCorpus += texts.length;
    this.writeProfile(profile);

    return { pendingCorpus: profile.pendingCorpus, total: items.length };
  }

  async listCorpus(userId: string, limit?: number): Promise<SelfCorpusItem[]> {
    const items = readArray(this.corpusFile(userId)).map(reviveCorpusItem);
    if (typeof limit === 'number' && limit > 0) {
      return items.slice(-limit);
    }
    return items;
  }

  async corpusCount(userId: string): Promise<number> {
    return readArray(this.corpusFile(userId)).length;
  }

  async needsFusion(userId: string): Promise<boolean> {
    const profile = this.readProfile(userId);
    return Boolean(profile && profile.pendingCorpus >= CORPUS_FUSION_THRESHOLD);
  }

  async markFused(userId: string): Promise<void> {
    const profile = this.readProfile(userId);
    if (!profile) return;
    profile.pendingCorpus = 0;
    profile.lastFusionAt = new Date();
    this.writeProfile(profile);
  }

  /* ---------------- 成长轨迹 ---------------- */

  async addGrowthLog(
    userId: string,
    input: Omit<SelfGrowthLog, 'id' | 'userId' | 'createdAt'>,
  ): Promise<SelfGrowthLog> {
    const file = this.growthFile(userId);
    const logs = readArray(file).map(reviveGrowthLog);
    const log: SelfGrowthLog = {
      id: uuidv4(),
      userId,
      ...input,
      createdAt: new Date(),
    };
    logs.unshift(log);
    writeJson(file, logs);
    return log;
  }

  async listGrowthLogs(userId: string, limit?: number): Promise<SelfGrowthLog[]> {
    const logs = readArray(this.growthFile(userId))
      .map(reviveGrowthLog)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    if (typeof limit === 'number' && limit > 0) return logs.slice(0, limit);
    return logs;
  }
}

/**
 * 当前实现。
 *
 * 存储介质切换（2026-12-25 业务数据入库）：
 *   - 默认：SQLite（data/business.db），见 services/business/selfSqlite.ts
 *   - 回滚：设 SELF_STORE=json 即退回文件实现（应急与对照验证）
 *
 * 两者行为等价（同一 SelfRepository 接口），仅存储介质不同。
 */
function createSelfRepo(): SelfRepository {
  if (process.env.SELF_STORE === 'json') {
    console.warn('[self] 使用 JSON 文件实现（SELF_STORE=json）');
    return new FileSelfRepository();
  }
  return sqliteSelfRepository;
}

export const selfRepo: SelfRepository = createSelfRepo();
