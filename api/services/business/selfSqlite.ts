/**
 * 自我档案 / 成长轨迹 / 语料池 —— SQLite 实现
 *
 * 与 FileSelfRepository **行为等价**（同一 SelfRepository 接口），
 * 区别只在存储介质。切换方式：在 selfRepo.ts 末尾替换实例化那一行。
 *
 * 数据落点（业务域库 data/business.db）：
 *   self_profile  —— 档案主表（styleCard / portrait 存 JSON）
 *   self_value    —— 价值条目（拆表，可按 category 查询）
 *   self_corpus   —— 语料池（拆表，可按时间查询）
 *   self_growth   —— 成长轨迹（★ 关联 user ↔ person ↔ analysis）
 *
 * 隐私边界不变：语料只用于提取语言形式，不含原图。
 */
import { v4 as uuidv4 } from 'uuid';
import { getBusinessDb } from '../business/schema.js';
import type {
  CorpusSource,
  SelfCorpusItem,
  SelfGrowthLog,
  SelfProfile,
  SelfStyleCard,
  SelfValue,
  SelfValueCategory,
  UpdateSelfInput,
} from '../selfTypes.js';
import { MAX_CORPUS_ITEMS, CORPUS_FUSION_THRESHOLD } from '../selfTypes.js';
import type { SelfRepository } from '../selfRepo.js';

/* ---------------- 日期往返 ---------------- */

const toIso = (d: Date): string => d.toISOString();
const toDate = (v: unknown, fallback = new Date()): Date => {
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? fallback : d;
};

/* ---------------- 骨架与还原 ---------------- */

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

interface ProfileRow {
  user_id: string;
  display_name: string | null;
  positioning: string | null;
  mbti: string | null;
  mbti_source: string | null;
  style_card: string | null;
  portrait: string | null;
  corpus_samples: number;
  pending_corpus: number;
  last_fusion_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ValueRow {
  id: string;
  category: string;
  content: string;
  weight: number;
  source: string | null;
  status: string | null;
  created_at: string;
  updated_at: string;
}

function reviveProfile(row: ProfileRow, values: SelfValue[]): SelfProfile {
  const profile: SelfProfile = {
    userId: row.user_id,
    values,
    corpusSamples: row.corpus_samples,
    pendingCorpus: row.pending_corpus,
    styleCard: row.style_card ? (JSON.parse(row.style_card) as SelfStyleCard) : null,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
  if (row.display_name) profile.displayName = row.display_name;
  if (row.positioning) profile.positioning = row.positioning;
  if (row.mbti) profile.mbti = row.mbti;
  if (row.mbti_source) profile.mbtiSource = row.mbti_source as 'manual' | 'inferred';
  if (row.portrait) profile.portrait = JSON.parse(row.portrait) as SelfProfile['portrait'];
  if (row.last_fusion_at) profile.lastFusionAt = toDate(row.last_fusion_at);
  return profile;
}

function reviveValue(row: ValueRow): SelfValue {
  return {
    id: row.id,
    category: row.category as SelfValueCategory,
    content: row.content,
    weight: row.weight,
    source: (row.source ?? undefined) as SelfValue['source'],
    status: (row.status ?? undefined) as SelfValue['status'],
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

class SqliteSelfRepository implements SelfRepository {
  /** 确保档案主表存在（不存在则插入骨架），返回是否本已存在 */
  private ensureProfile(userId: string): boolean {
    const db = getBusinessDb();
    const exists = db.prepare('SELECT user_id FROM self_profile WHERE user_id = ?').get(userId);
    if (exists) return true;
    const now = toIso(new Date());
    db.prepare(
      `INSERT INTO self_profile (user_id, style_card, corpus_samples, pending_corpus, created_at, updated_at)
       VALUES (?, NULL, 0, 0, ?, ?)`,
    ).run(userId, now, now);
    return false;
  }

  private readProfile(userId: string): SelfProfile | null {
    const db = getBusinessDb();
    const row = db.prepare('SELECT * FROM self_profile WHERE user_id = ?').get(userId) as ProfileRow | undefined;
    if (!row) return null;
    const valueRows = db
      .prepare('SELECT * FROM self_value WHERE user_id = ? ORDER BY created_at')
      .all(userId) as ValueRow[];
    return reviveProfile(row, valueRows.map(reviveValue));
  }

  private touch(userId: string): void {
    getBusinessDb()
      .prepare('UPDATE self_profile SET updated_at = ? WHERE user_id = ?')
      .run(toIso(new Date()), userId);
  }

  async get(userId: string): Promise<SelfProfile | null> {
    return this.readProfile(userId);
  }

  async getOrEmpty(userId: string): Promise<SelfProfile> {
    return this.readProfile(userId) ?? emptyProfile(userId);
  }

  async isEstablished(userId: string): Promise<boolean> {
    const profile = this.readProfile(userId);
    if (!profile) return false;
    if (profile.styleCard) return true;
    return profile.values.length > 0;
  }

  async update(userId: string, patch: UpdateSelfInput): Promise<SelfProfile> {
    this.ensureProfile(userId);
    const db = getBusinessDb();

    if (patch.displayName !== undefined) {
      const v = patch.displayName.trim().slice(0, 20) || null;
      db.prepare('UPDATE self_profile SET display_name = ? WHERE user_id = ?').run(v, userId);
    }
    if (patch.positioning !== undefined) {
      const v = patch.positioning.trim().slice(0, 200) || null;
      db.prepare('UPDATE self_profile SET positioning = ? WHERE user_id = ?').run(v, userId);
    }
    if (patch.mbti !== undefined) {
      const m = patch.mbti.trim().toUpperCase();
      const valid = /^(I|E)(N|S)(T|F)(J|P)$/.test(m);
      db.prepare('UPDATE self_profile SET mbti = ?, mbti_source = ? WHERE user_id = ?')
        .run(valid ? m : null, valid ? 'manual' : null, userId);
    }
    if (patch.portrait !== undefined) {
      const cur = this.readProfile(userId)!;
      const merged = { ...(cur.portrait || {}), ...patch.portrait };
      db.prepare('UPDATE self_profile SET portrait = ? WHERE user_id = ?')
        .run(JSON.stringify(merged), userId);
    }

    this.touch(userId);
    return this.readProfile(userId)!;
  }

  async addValue(
    userId: string,
    input: { category: SelfValueCategory; content: string; weight?: number; source?: SelfValue['source'] },
  ): Promise<SelfValue> {
    this.ensureProfile(userId);
    const db = getBusinessDb();
    const now = new Date();
    const value: SelfValue = {
      id: uuidv4(),
      category: input.category,
      content: input.content.trim().slice(0, 200),
      weight: typeof input.weight === 'number' ? Math.min(1, Math.max(0, input.weight)) : 0.5,
      source: input.source ?? 'manual',
      status: (input.source ?? 'manual') === 'manual' ? 'confirmed' : 'pending',
      createdAt: now,
      updatedAt: now,
    };
    db.prepare(
      `INSERT INTO self_value (id, user_id, category, content, weight, source, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(value.id, userId, value.category, value.content, value.weight,
      value.source ?? null, value.status ?? null, toIso(value.createdAt), toIso(value.updatedAt));
    this.touch(userId);
    return value;
  }

  async updateValue(
    userId: string,
    valueId: string,
    patch: Partial<Pick<SelfValue, 'content' | 'weight' | 'status'>>,
  ): Promise<SelfValue | null> {
    const db = getBusinessDb();
    const row = db.prepare('SELECT * FROM self_value WHERE id = ? AND user_id = ?').get(valueId, userId) as ValueRow | undefined;
    if (!row) return null;

    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.content !== undefined) { sets.push('content = ?'); params.push(patch.content.trim().slice(0, 200)); }
    if (patch.weight !== undefined) { sets.push('weight = ?'); params.push(Math.min(1, Math.max(0, patch.weight))); }
    if (patch.status !== undefined) { sets.push('status = ?'); params.push(patch.status); }
    sets.push('updated_at = ?'); params.push(toIso(new Date()));
    params.push(valueId, userId);

    db.prepare(`UPDATE self_value SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`).run(...params);
    this.touch(userId);
    const updated = db.prepare('SELECT * FROM self_value WHERE id = ?').get(valueId) as ValueRow;
    return reviveValue(updated);
  }

  async removeValue(userId: string, valueId: string): Promise<boolean> {
    const res = getBusinessDb()
      .prepare('DELETE FROM self_value WHERE id = ? AND user_id = ?')
      .run(valueId, userId);
    if (res.changes > 0) this.touch(userId);
    return res.changes > 0;
  }

  async setStyleCard(userId: string, card: SelfStyleCard): Promise<void> {
    this.ensureProfile(userId);
    const cur = this.readProfile(userId)!;
    const maxSamples = Math.max(cur.corpusSamples, card.sampleCount);
    getBusinessDb()
      .prepare('UPDATE self_profile SET style_card = ?, corpus_samples = ?, updated_at = ? WHERE user_id = ?')
      .run(JSON.stringify(card), maxSamples, toIso(new Date()), userId);
  }

  async clearStyleAndCorpus(userId: string): Promise<void> {
    const db = getBusinessDb();
    this.ensureProfile(userId);
    db.prepare(
      'UPDATE self_profile SET style_card = NULL, corpus_samples = 0, pending_corpus = 0, updated_at = ? WHERE user_id = ?',
    ).run(toIso(new Date()), userId);
    db.prepare('DELETE FROM self_corpus WHERE user_id = ?').run(userId);
  }

  /* ---------------- 语料池 ---------------- */

  async appendCorpus(
    userId: string,
    input: { source: CorpusSource; texts: string[]; personId?: string },
  ): Promise<{ pendingCorpus: number; total: number }> {
    const texts = input.texts
      .map(t => t.trim())
      .filter(t => t.length > 0)
      .map(t => t.slice(0, 500));

    if (texts.length === 0) return { pendingCorpus: 0, total: 0 };

    const db = getBusinessDb();
    this.ensureProfile(userId);
    const now = new Date();
    const insert = db.prepare(
      'INSERT INTO self_corpus (id, user_id, text, source, person_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const tx = db.transaction(() => {
      for (const text of texts) {
        insert.run(uuidv4(), userId, text, input.source, input.personId ?? null, toIso(now));
      }
      // 超出上限：丢弃最旧的（保留最近 MAX_CORPUS_ITEMS 条）
      const total = (db.prepare('SELECT COUNT(*) AS c FROM self_corpus WHERE user_id = ?').get(userId) as { c: number }).c;
      if (total > MAX_CORPUS_ITEMS) {
        db.prepare(
          `DELETE FROM self_corpus WHERE user_id = ? AND id IN (
             SELECT id FROM self_corpus WHERE user_id = ? ORDER BY created_at ASC LIMIT ?
           )`,
        ).run(userId, userId, total - MAX_CORPUS_ITEMS);
      }
      // 同步 pendingCorpus 与 corpusSamples
      const row = db.prepare('SELECT pending_corpus, corpus_samples FROM self_profile WHERE user_id = ?')
        .get(userId) as { pending_corpus: number; corpus_samples: number };
      const nextPending = row.pending_corpus + texts.length;
      const nextSamples = row.corpus_samples + texts.length;
      db.prepare('UPDATE self_profile SET pending_corpus = ?, corpus_samples = ?, updated_at = ? WHERE user_id = ?')
        .run(nextPending, nextSamples, toIso(new Date()), userId);
      return { pendingCorpus: nextPending, total: nextSamples };
    });
    return tx();
  }

  async listCorpus(userId: string, limit?: number): Promise<SelfCorpusItem[]> {
    const db = getBusinessDb();
    const rows = (typeof limit === 'number' && limit > 0)
      ? db.prepare('SELECT * FROM self_corpus WHERE user_id = ? ORDER BY created_at DESC LIMIT ?').all(userId, limit)
      : db.prepare('SELECT * FROM self_corpus WHERE user_id = ? ORDER BY created_at DESC').all(userId);
    return (rows as Array<{ id: string; text: string; source: string; person_id: string | null; created_at: string }>).map(r => {
      const item: SelfCorpusItem = {
        id: r.id,
        text: r.text,
        source: r.source as CorpusSource,
        createdAt: toDate(r.created_at),
      };
      if (r.person_id) item.personId = r.person_id;
      return item;
    });
  }

  async corpusCount(userId: string): Promise<number> {
    return (getBusinessDb().prepare('SELECT COUNT(*) AS c FROM self_corpus WHERE user_id = ?').get(userId) as { c: number }).c;
  }

  async needsFusion(userId: string): Promise<boolean> {
    const profile = this.readProfile(userId);
    return !!profile && profile.pendingCorpus >= CORPUS_FUSION_THRESHOLD;
  }

  async markFused(userId: string): Promise<void> {
    this.ensureProfile(userId);
    getBusinessDb()
      .prepare('UPDATE self_profile SET pending_corpus = 0, last_fusion_at = ?, updated_at = ? WHERE user_id = ?')
      .run(toIso(new Date()), toIso(new Date()), userId);
  }

  /* ---------------- 成长轨迹 ---------------- */

  async addGrowthLog(
    userId: string,
    input: Omit<SelfGrowthLog, 'id' | 'userId' | 'createdAt'>,
  ): Promise<SelfGrowthLog> {
    const db = getBusinessDb();
    const log: SelfGrowthLog = { id: uuidv4(), userId, ...input, createdAt: new Date() };
    db.prepare(
      `INSERT INTO self_growth (id, user_id, person_id, analysis_id, theme, insight, value_conflict, adjustment, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      log.id, userId,
      (input as { personId?: string }).personId ?? null,
      (input as { analysisId?: string }).analysisId ?? null,
      log.theme ?? null,
      log.insight,
      log.valueConflict ?? null,
      log.adjustment ?? null,
      toIso(log.createdAt),
    );
    return log;
  }

  async listGrowthLogs(userId: string, limit?: number): Promise<SelfGrowthLog[]> {
    const db = getBusinessDb();
    const rows = (typeof limit === 'number' && limit > 0)
      ? db.prepare('SELECT * FROM self_growth WHERE user_id = ? ORDER BY created_at DESC LIMIT ?').all(userId, limit)
      : db.prepare('SELECT * FROM self_growth WHERE user_id = ? ORDER BY created_at DESC').all(userId);
    return (rows as Array<Record<string, unknown>>).map(r => {
      const log: SelfGrowthLog = {
        id: r.id as string,
        userId: r.user_id as string,
        insight: r.insight as string,
        createdAt: toDate(r.created_at),
      };
      if (r.person_id) log.personId = r.person_id as string;
      if (r.theme) log.theme = r.theme as SelfGrowthLog['theme'];
      if (r.value_conflict) log.valueConflict = r.value_conflict as string;
      if (r.adjustment) log.adjustment = r.adjustment as string;
      return log;
    });
  }
}

export const sqliteSelfRepository = new SqliteSelfRepository();
