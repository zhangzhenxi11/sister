/**
 * 知识库（九术）SQLite 持久层
 *
 * 定位（与其余 JSON 存储的分工）：
 *   - 本模块**只承载九术知识库**这一层：真九术体系（system_knowledge）、
 *     用户补充语料（user_knowledge）、操作词→真术的归属映射（tactic_alias）。
 *   - materials / users / self-* 等其余数据仍走 `api/data/store.ts` 的 JSON 方案，
 *     不在本次改造范围内（见 docs 决策记录）。
 *
 * 体系层级（关键，勿混淆）：
 *
 *   真九术（docs/L4/九术操作版.xmind 的一级分支，**主体**）
 *     第一术 女性解码 … 第九术 心性融合
 *         ↑ 上传（归属映射 tactic_alias.parentTactic）
 *   具体细节操作（api/data/rules.yaml 里的战术名，**附属**）
 *     冷冻 / 冷读 / 升级术 / 卸防 / 反筛选 / 推拉 / 故事植入 / 框架控制 / 稀缺展示
 *
 *   即：rules.yaml 的 9 个术名**不是**与真九术平行的体系，
 *   而是挂在真术之下的"手法"。第 6 步检索时，
 *   应先用操作名定位所属真术，再取该真术的完整条目做溯源。
 *
 * 存储：data/knowledge.db（落在既有的 app-data volume 内，Docker 无需改动）
 */
import path from 'path';
import fs from 'fs';
import Database from 'better-sqlite3';
import type { Database as Db } from 'better-sqlite3';

const dataDir = path.join(process.cwd(), 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const dbFile = path.join(dataDir, 'knowledge.db');

/** 知识条目所属层级：L4 内核（道） / 真九术体系 / 操作细节 */
export type KnowledgeLevel = 'L4' | 'JIUSHU' | 'TACTIC';

/** 条目在所属术内的语义分层（对应 xmind 的 道/术/注意点 结构） */
export type KnowledgeLayer = '道' | '术' | '注意' | '总览';

export interface SystemKnowledgeRow {
  id: string;
  /** 查询键：真术用术序（如 'jiu-1'）；操作细节用操作名（如 '推拉'） */
  tacticKey: string;
  /** 归属的真术 key；真术自身为 NULL，操作细节指向其所属真术 */
  parentKey: string | null;
  /** 所属真术的中文名（冗余存储，便于直接展示与溯源） */
  tacticName: string;
  title: string;
  layer: KnowledgeLayer;
  level: KnowledgeLevel;
  /** 纯文本正文（保留 xmind 的层级缩进，供检索与引用） */
  content: string;
  /** 出处（源文件相对路径） */
  source: string;
  /** 内容哈希，用于种子幂等判定（内容未变则跳过更新） */
  hash: string;
  /** 系统库恒为 1；预留给后续可能的扩展 */
  isSystem: number;
  updatedAt: string;
}

export interface UserKnowledgeRow {
  id: string;
  userId: string;
  title: string;
  content: string;
  source: string;
  hash: string;
  createdAt: string;
}

export interface TacticAliasRow {
  /** 操作词（rules.yaml 的术名），主键 */
  alias: string;
  /** 所属真术 key（system_knowledge.tacticKey，JIUSHU 级） */
  parentTactic: string;
  /** 归属依据（人工确认/推测，便于回溯审计） */
  basis: string;
}

/**
 * L4 章节（六道关卡的结构化落库形态）。
 *
 * L4 资料（docs/L4/01-泡妞的本质.md）共六章，README 已将其映射为
 * SelfGrowthTheme 的六个值。本表把「章 → 关卡主题 → 关键句」固化下来，
 * 使流水线可直接取用理论依据，而不是把内容留在文档里。
 *
 * 消费方：第 8 步状态觉察（LLM 参照全六关判断"我是否偏离"）。
 */
export interface L4ChapterRow {
  id: string;
  /** 章序号 1-6 */
  seq: number;
  /** 标题（如「小男孩进入关系，是为了被爱；男人进入关系，是为了选择」） */
  title: string;
  /** 对应 SelfGrowthTheme：approval/disconnect/self_proof/rhythm/loss/definition */
  theme: string;
  /** 第一人称句式：从「频繁模式」到「成熟模式」的转化表述 */
  transformation: string;
  /** 关键句（原文摘录，供 prompt 注入与展示） */
  keyPoints: string;
  source: string;
  updatedAt: string;
}

let db: Db | null = null;

/** 打开（并初始化）知识库；重复调用返回同一连接 */
export function getDb(): Db {
  if (db) return db;

  db = new Database(dbFile);
  // WAL：提升并发读性能；容器重启后可由 SQLite 自动恢复
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    /* 系统库：真九术体系 + 操作细节，共享只读，仅开发者通过种子脚本维护 */
    CREATE TABLE IF NOT EXISTS system_knowledge (
      id          TEXT PRIMARY KEY,
      tacticKey   TEXT NOT NULL,
      parentKey   TEXT,
      tacticName  TEXT NOT NULL,
      title       TEXT NOT NULL,
      layer       TEXT NOT NULL,
      level       TEXT NOT NULL,
      content     TEXT NOT NULL,
      source      TEXT NOT NULL,
      hash        TEXT NOT NULL,
      isSystem    INTEGER NOT NULL DEFAULT 1,
      updatedAt   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sys_tactickey ON system_knowledge(tacticKey);
    CREATE INDEX IF NOT EXISTS idx_sys_parent    ON system_knowledge(parentKey);
    CREATE INDEX IF NOT EXISTS idx_sys_level     ON system_knowledge(level);

    /* 用户库：按 userId 隔离的补充语料，可增删 */
    CREATE TABLE IF NOT EXISTS user_knowledge (
      id        TEXT PRIMARY KEY,
      userId    TEXT NOT NULL,
      title     TEXT NOT NULL,
      content   TEXT NOT NULL,
      source    TEXT NOT NULL,
      hash      TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_usr_userid ON user_knowledge(userId);

    /* 归属映射：操作词 → 所属真术 */
    CREATE TABLE IF NOT EXISTS tactic_alias (
      alias        TEXT PRIMARY KEY,
      parentTactic TEXT NOT NULL,
      basis        TEXT NOT NULL
    );

    /* L4 章节（六道关卡）：把 L4 资料结构化为流水线可直接取用的理论依据 */
    CREATE TABLE IF NOT EXISTS l4_chapter (
      id             TEXT PRIMARY KEY,
      seq            INTEGER NOT NULL,
      title          TEXT NOT NULL,
      theme          TEXT NOT NULL,
      transformation TEXT NOT NULL,
      keyPoints      TEXT NOT NULL,
      source         TEXT NOT NULL,
      updatedAt      TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_l4_seq ON l4_chapter(seq);
    CREATE INDEX IF NOT EXISTS idx_l4_theme ON l4_chapter(theme);
  `);

  return db;
}

/** 关闭连接（测试与进程退出时使用） */
export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}

/** 数据库文件路径（供脚本与日志使用） */
export function getDbPath(): string {
  return dbFile;
}

/* ------------------------------------------------------------------ */
/* 查询：系统库                                                        */
/* ------------------------------------------------------------------ */

/** 按 tacticKey 取系统库条目（含操作细节与真术本体） */
export function getSystemByKey(tacticKey: string): SystemKnowledgeRow[] {
  return getDb()
    .prepare('SELECT * FROM system_knowledge WHERE tacticKey = ? ORDER BY layer')
    .all(tacticKey) as SystemKnowledgeRow[];
}

/** 按主键取单条 */
export function getSystemById(id: string): SystemKnowledgeRow | undefined {
  return getDb().prepare('SELECT * FROM system_knowledge WHERE id = ?').get(id) as
    | SystemKnowledgeRow
    | undefined;
}

/** 取全部真术（JIUSHU 级），按术序排序 */
export function listRealTactics(): SystemKnowledgeRow[] {
  return getDb()
    .prepare("SELECT * FROM system_knowledge WHERE level = 'JIUSHU' ORDER BY tacticKey")
    .all() as SystemKnowledgeRow[];
}

/** 关键字检索系统库（简单 LIKE；后续可接向量） */
export function searchSystem(keyword: string, limit = 5): SystemKnowledgeRow[] {
  const kw = `%${keyword}%`;
  return getDb()
    .prepare(
      `SELECT * FROM system_knowledge
       WHERE tacticKey LIKE ? OR tacticName LIKE ? OR title LIKE ? OR content LIKE ?
       ORDER BY level, layer
       LIMIT ?`,
    )
    .all(kw, kw, kw, kw, limit) as SystemKnowledgeRow[];
}

/** 系统库统计：按 level 分组计数 */
export function systemStats(): Array<{ level: string; count: number }> {
  return getDb()
    .prepare('SELECT level, COUNT(*) AS count FROM system_knowledge GROUP BY level')
    .all() as Array<{ level: string; count: number }>;
}

/* ------------------------------------------------------------------ */
/* 查询：归属映射                                                      */
/* ------------------------------------------------------------------ */

/** 操作词 → 所属真术（未登记则返回 undefined） */
export function resolveAlias(alias: string): TacticAliasRow | undefined {
  return getDb().prepare('SELECT * FROM tactic_alias WHERE alias = ?').get(alias) as
    | TacticAliasRow
    | undefined;
}

export function listAliases(): TacticAliasRow[] {
  return getDb().prepare('SELECT * FROM tactic_alias ORDER BY parentTactic, alias').all() as TacticAliasRow[];
}

/* ------------------------------------------------------------------ */
/* 查询：L4 章节（六道关卡）                                            */
/* ------------------------------------------------------------------ */

/** 全部 L4 章节，按章序 */
export function listL4Chapters(): L4ChapterRow[] {
  return getDb().prepare('SELECT * FROM l4_chapter ORDER BY seq').all() as L4ChapterRow[];
}

/** 按关卡主题取章节（approval/disconnect/self_proof/rhythm/loss/definition） */
export function getL4ByTheme(theme: string): L4ChapterRow | undefined {
  return getDb().prepare('SELECT * FROM l4_chapter WHERE theme = ?').get(theme) as
    | L4ChapterRow
    | undefined;
}

/** 按章序取章节 */
export function getL4BySeq(seq: number): L4ChapterRow | undefined {
  return getDb().prepare('SELECT * FROM l4_chapter WHERE seq = ?').get(seq) as
    | L4ChapterRow
    | undefined;
}

/* ------------------------------------------------------------------ */
/* 查询：用户库                                                        */
/* ------------------------------------------------------------------ */

export function getUserKnowledge(userId: string, limit = 20): UserKnowledgeRow[] {
  return getDb()
    .prepare('SELECT * FROM user_knowledge WHERE userId = ? ORDER BY createdAt DESC LIMIT ?')
    .all(userId, limit) as UserKnowledgeRow[];
}

export function searchUserKnowledge(userId: string, keyword: string, limit = 5): UserKnowledgeRow[] {
  const kw = `%${keyword}%`;
  return getDb()
    .prepare(
      `SELECT * FROM user_knowledge WHERE userId = ?
       AND (title LIKE ? OR content LIKE ?)
       ORDER BY createdAt DESC LIMIT ?`,
    )
    .all(userId, kw, kw, limit) as UserKnowledgeRow[];
}

/** 写入/覆盖一条用户语料（按 hash 去重，同 userId+hash 已存在则跳过） */
export function upsertUserKnowledge(row: UserKnowledgeRow): boolean {
  const existing = getDb()
    .prepare('SELECT id FROM user_knowledge WHERE userId = ? AND hash = ?')
    .get(row.userId, row.hash);
  if (existing) return false;
  getDb()
    .prepare(
      `INSERT INTO user_knowledge (id, userId, title, content, source, hash, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(row.id, row.userId, row.title, row.content, row.source, row.hash, row.createdAt);
  return true;
}

export function deleteUserKnowledge(userId: string, id: string): boolean {
  const res = getDb()
    .prepare('DELETE FROM user_knowledge WHERE userId = ? AND id = ?')
    .run(userId, id);
  return res.changes > 0;
}
