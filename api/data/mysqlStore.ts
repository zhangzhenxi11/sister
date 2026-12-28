/**
 * 云数据库（MySQL / 腾讯云 / 阿里云）存储层
 *
 * ## 为什么用 MySQL（而不是 Turso）
 * 实测 Turso 数据面延迟 4-5 秒（境外），境内云库毫秒级。
 * 大陆部署必须选国内云库。
 *
 * ## 表结构（极简，无需为每个实体建列）
 * ```sql
 * CREATE TABLE kv_collection (
 *   collection  VARCHAR(64) PRIMARY KEY,
 *   data        LONGTEXT NOT NULL,
 *   updated_at  DATETIME NOT NULL
 * )
 * ```
 * 整份 JSON 存在 `data` 列。为什么：数据是文档型（整份读写），
 * 不需要跨表 JOIN；整存整取最简单，迁移零成本。
 * 若将来单表超 10 万行再拆列。
 *
 * ## 连接配置（环境变量）
 * ```
 * DATABASE_URL=mysql://user:pass@host:3306/dbname
 * ```
 * 或分开配置（更清晰，推荐）：
 * ```
 * MYSQL_HOST=xxx.sql.tencentcdb.com
 * MYSQL_PORT=3306
 * MYSQL_USER=root
 * MYSQL_PASSWORD=xxx
 * MYSQL_DATABASE=guanlan
 * ```
 */
import mysql from 'mysql2/promise';
import type { Pool } from 'mysql2/promise';

export interface MysqlConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

/** 从环境变量读取 MySQL 配置；未配置返回 null */
export function readMysqlConfig(): MysqlConfig | null {
  // 优先用分离配置
  const host = (process.env.MYSQL_HOST || '').trim();
  if (host) {
    return {
      host,
      port: Number(process.env.MYSQL_PORT) || 3306,
      user: (process.env.MYSQL_USER || 'root').trim(),
      password: process.env.MYSQL_PASSWORD || '',
      database: (process.env.MYSQL_DATABASE || 'guanlan').trim(),
    };
  }
  // 兼容 mysql://user:pass@host:port/db 形式
  const url = (process.env.DATABASE_URL || '').trim();
  if (url.startsWith('mysql://')) {
    try {
      const u = new URL(url);
      return {
        host: u.hostname,
        port: Number(u.port) || 3306,
        user: decodeURIComponent(u.username) || 'root',
        password: decodeURIComponent(u.password) || '',
        database: u.pathname.replace(/^\//, '') || 'guanlan',
      };
    } catch {
      return null;
    }
  }
  return null;
}

/** 是否启用云库 */
export function isCloudEnabled(): boolean {
  return readMysqlConfig() !== null;
}

/** 云库摘要（供日志，不含密码） */
export function cloudSummary(): { enabled: boolean; backend: 'local' | 'mysql'; host?: string } {
  const cfg = readMysqlConfig();
  if (!cfg) return { enabled: false, backend: 'local' };
  return { enabled: true, backend: 'mysql', host: `${cfg.host}:${cfg.port}/${cfg.database}` };
}

/* ------------------------------------------------------------------ */
/* 连接池单例                                                          */
/* ------------------------------------------------------------------ */

let pool: Pool | null = null;

export function getPool(): Pool {
  if (pool) return pool;
  const cfg = readMysqlConfig();
  if (!cfg) throw new Error('未配置 MySQL 连接信息，无法连接云库');
  pool = mysql.createPool({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    waitForConnections: true,
    connectionLimit: 5,
    queueLimit: 0,
    connectTimeout: 10_000,
    // 云库常要求 SSL，但腾讯云默认不强制；如需可加 ssl: { rejectUnauthorized: false }
  });
  return pool;
}

/** 建库（若不存在）+ 建表（幂等） */
export async function ensureCloudSchema(): Promise<void> {
  const cfg = readMysqlConfig();
  if (!cfg) throw new Error('未配置 MySQL');

  // 先连到服务器（不指定库）确保库存在
  const boot = await mysql.createConnection({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    connectTimeout: 10_000,
  });
  try {
    await boot.query(
      `CREATE DATABASE IF NOT EXISTS \`${cfg.database.replace(/`/g, '')}\` DEFAULT CHARSET utf8mb4`,
    );
  } finally {
    await boot.end();
  }

  // 再在库里建表
  const p = getPool();
  await p.query(`
    CREATE TABLE IF NOT EXISTS kv_collection (
      collection  VARCHAR(64) PRIMARY KEY,
      data        LONGTEXT NOT NULL,
      updated_at  DATETIME NOT NULL
    ) DEFAULT CHARSET utf8mb4
  `);
}

/* ------------------------------------------------------------------ */
/* 集合读写                                                            */
/* ------------------------------------------------------------------ */

/** 读取一个集合的全部数据；不存在返回 null */
export async function cloudLoad(name: string): Promise<unknown[] | null> {
  const p = getPool();
  const [rows] = await p.query(
    'SELECT data FROM kv_collection WHERE collection = ?',
    [name],
  );
  const list = rows as Array<{ data: string }>;
  if (!list.length) return null;
  try {
    const parsed = JSON.parse(list[0].data);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 写入一个集合（覆盖） */
export async function cloudSave(name: string, rows: unknown[]): Promise<void> {
  const p = getPool();
  await p.query(
    `INSERT INTO kv_collection (collection, data, updated_at)
     VALUES (?, ?, NOW())
     ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = NOW()`,
    [name, JSON.stringify(rows)],
  );
}

/** 列出云端已有的所有集合 */
export async function cloudListCollections(): Promise<string[]> {
  const p = getPool();
  const [rows] = await p.query('SELECT collection FROM kv_collection ORDER BY collection');
  return (rows as Array<{ collection: string }>).map((r) => r.collection);
}

/** 连通性自检（供启动日志） */
export async function pingCloud(): Promise<{ ok: boolean; message: string }> {
  const cfg = readMysqlConfig();
  if (!cfg) return { ok: false, message: '未配置 MySQL 连接信息' };
  try {
    await ensureCloudSchema();
    const p = getPool();
    await p.query('SELECT 1');
    const cols = await cloudListCollections();
    return {
      ok: true,
      message: `连接成功（${cfg.host}:${cfg.port}/${cfg.database}），云端已有 ${cols.length} 个集合`,
    };
  } catch (e) {
    const msg = (e as Error).message;
    // 给出常见原因提示
    if (/ECONNREFUSED|ETIMEDOUT|timeout/i.test(msg)) {
      return { ok: false, message: `${msg}（提示：检查外网地址是否正确、白名单是否放行你的 IP）` };
    }
    if (/Access denied/i.test(msg)) {
      return { ok: false, message: `${msg}（提示：用户名或密码错误）` };
    }
    return { ok: false, message: msg };
  }
}

/** 关闭连接池（测试用） */
export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
