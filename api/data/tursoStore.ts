/**
 * 云数据库（Turso / libSQL）存储层
 *
 * ## 为什么这样设计（关键）
 * `store.ts` 的 36 个函数是**同步**的（`getUsers(): User[]`），
 * 而 libSQL / Turso 的 API 是**异步**的。直接打通需要把 36 个函数和
 * 69 处调用全改成 async —— 风险极高。
 *
 * 因此采用「**内存镜像 + 异步回写**」：
 *
 *   启动   : 从云库全量拉取 → 填入内存缓存（之后同步读，零延迟）
 *   读取   : 走内存（同步，与原逻辑完全一致）
 *   写入   : 先改内存（立即生效）→ 异步推送到云库（不阻塞请求）
 *   崩溃   : 下次启动从云库重新拉 → 数据不丢
 *
 * 这与 `store.ts` 现有模式（内存缓存 + 写 JSON 文件）**结构完全一致**，
 * 只是把「写本地文件」换成「写云端」。
 *
 * ## 表结构（极简，无需为每个实体建列）
 *   collection  TEXT   集合名（users / conversations / …）
 *   data        TEXT   该集合的完整 JSON 数组
 *   updated_at  TEXT   最后更新时间
 * 主键：collection
 *
 * 为什么整份存 JSON：与现有 JSON 文件形态一致，迁移零成本；
 * 数据量小（几千条），整读整写完全够用。若将来单表超 10 万行再拆列。
 */
import { createClient, type Client } from '@libsql/client';
import fs from 'node:fs';
import path from 'node:path';

export interface TursoConfig {
  url: string;
  authToken?: string;
}

/** 从环境变量读取 Turso 配置；未配置返回 null */
export function readTursoConfig(): TursoConfig | null {
  const url = (process.env.DATABASE_URL || '').trim();
  if (!url) return null;
  if (!url.startsWith('libsql://') && !url.startsWith('https://') && !url.startsWith('http://')) {
    return null;
  }
  return {
    url,
    authToken: (process.env.DATABASE_AUTH_TOKEN || '').trim() || undefined,
  };
}

/** 是否启用云库 */
export function isCloudEnabled(): boolean {
  return readTursoConfig() !== null;
}

/** 云库摘要（供日志，不含敏感信息） */
export function cloudSummary(): { enabled: boolean; backend: 'local' | 'turso'; host?: string } {
  const cfg = readTursoConfig();
  if (!cfg) return { enabled: false, backend: 'local' };
  let host = '(无法解析)';
  try {
    host = new URL(cfg.url.replace(/^libsql:\/\//, 'https://')).host;
  } catch { /* ignore */ }
  return { enabled: true, backend: 'turso', host };
}

/* ------------------------------------------------------------------ */
/* 客户端单例                                                          */
/* ------------------------------------------------------------------ */

let client: Client | null = null;

export function getCloudClient(): Client {
  if (client) return client;
  const cfg = readTursoConfig();
  if (!cfg) throw new Error('未配置 DATABASE_URL，无法连接云库');
  client = createClient({ url: cfg.url, authToken: cfg.authToken });
  return client;
}

/** 建表（幂等） */
export async function ensureCloudSchema(): Promise<void> {
  const db = getCloudClient();
  await db.execute(`
    CREATE TABLE IF NOT EXISTS kv_collection (
      collection  TEXT PRIMARY KEY,
      data        TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    )
  `);
}

/* ------------------------------------------------------------------ */
/* 集合读写                                                            */
/* ------------------------------------------------------------------ */

/** 读取一个集合的全部数据；不存在返回 null */
export async function cloudLoad(name: string): Promise<unknown[] | null> {
  const db = getCloudClient();
  const rs = await db.execute({
    sql: 'SELECT data FROM kv_collection WHERE collection = ?',
    args: [name],
  });
  const row = rs.rows[0];
  if (!row) return null;
  try {
    const parsed = JSON.parse(String(row.data));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 写入一个集合（覆盖） */
export async function cloudSave(name: string, rows: unknown[]): Promise<void> {
  const db = getCloudClient();
  await db.execute({
    sql: `INSERT INTO kv_collection (collection, data, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(collection) DO UPDATE SET
            data = excluded.data,
            updated_at = excluded.updated_at`,
    args: [name, JSON.stringify(rows), new Date().toISOString()],
  });
}

/** 列出云端已有的所有集合 */
export async function cloudListCollections(): Promise<string[]> {
  const db = getCloudClient();
  const rs = await db.execute('SELECT collection FROM kv_collection ORDER BY collection');
  return rs.rows.map((r) => String(r.collection));
}

/* ------------------------------------------------------------------ */
/* 本地 → 云 的首次迁移                                                */
/* ------------------------------------------------------------------ */

/**
 * 把本地 data/*.json 全量推到云端（仅当云端该集合为空时）。
 *
 * 用途：首次接入云库时，把现有本地数据搬上去，避免"上云后数据消失"。
 */
export async function migrateLocalToCloud(dataDir: string): Promise<{ migrated: string[]; skipped: string[] }> {
  await ensureCloudSchema();
  const migrated: string[] = [];
  const skipped: string[] = [];

  if (!fs.existsSync(dataDir)) return { migrated, skipped };

  for (const name of fs.readdirSync(dataDir)) {
    if (!name.endsWith('.json')) continue;
    const base = name.replace(/\.json$/, '');
    // 只迁移业务集合（排除机器状态）
    if (base === 'usage' || base === 'trial-first-seen') {
      skipped.push(base);
      continue;
    }
    const existing = await cloudLoad(base);
    if (existing !== null && existing.length > 0) {
      skipped.push(`${base}（云端已有数据）`);
      continue;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf-8'));
      if (!Array.isArray(raw)) {
        skipped.push(`${base}（非数组）`);
        continue;
      }
      if (raw.length === 0) {
        skipped.push(`${base}（本地为空）`);
        continue;
      }
      await cloudSave(base, raw);
      migrated.push(`${base}（${raw.length} 条）`);
    } catch (e) {
      skipped.push(`${base}（读取失败：${(e as Error).message}）`);
    }
  }
  return { migrated, skipped };
}

/** 连通性自检（供启动日志） */
export async function pingCloud(): Promise<{ ok: boolean; message: string }> {
  try {
    await ensureCloudSchema();
    const db = getCloudClient();
    await db.execute('SELECT 1');
    const cols = await cloudListCollections();
    return { ok: true, message: `连接成功，云端已有 ${cols.length} 个集合` };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}
