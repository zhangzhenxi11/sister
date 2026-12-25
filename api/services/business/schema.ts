/**
 * 业务域表结构（Business Domain Schema）
 *
 * 设计依据（**关键：表结构从真实数据长出来，不臆测**）：
 *   - 字段名/类型/可空性全部对齐现有 TypeScript 类型定义（数据契约）
 *   - 现有 JSON 存储的实际痛点驱动拆表决策
 *
 * 设计原则（见 .workbuddy/memory/MEMORY.md「数据库定位」）：
 *   数据库存「数据」（名词），不存「逻辑」（动词）。
 *
 * 拆表 vs 存 JSON 的分界：
 *   - **拆表**：有跨表关联价值、需要按字段查询的结构
 *     （用户、关系对象、自我档案、价值条目、成长轨迹、分析、复盘、语料）
 *   - **嵌套存 JSON**：一次性的分析产物、文档型数据，拆了反而失去整体性
 *     （dialog / signals / decision / tactics / suggestions / stats / insight /
 *      messages / styleCard / portrait / preferences / llmConfig）
 *
 * 现有 JSON → 表映射：
 *   users.json                  → users
 *   persons-{uid}.json          → persons          （嵌套画像存 JSON）
 *   self-{uid}.json             → self_profile     （values 拆表；styleCard/portrait 存 JSON）
 *                                 + self_value     （价值条目，拆表）
 *   self-corpus-{uid}.json      → self_corpus
 *   self-growth-{uid}.json      → self_growth      （★ 关联主线：user ↔ person ↔ analysis）
 *   analyses.json               → analyses         （嵌套块存 JSON）
 *   reviews.json                → reviews          （嵌套块存 JSON）
 *   conversations.json          → conversations    （messages 存 JSON）
 *   materials.json              → materials        （chunks 等存 JSON）
 *   feedback.json               → analysis_feedback
 *   personas.json               → personas         （旧人格，保留兼容）
 */
import path from 'path';
import fs from 'fs';
import Database from 'better-sqlite3';
import type { Database as Db } from 'better-sqlite3';

const dataDir = path.join(process.cwd(), 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

/** 业务库文件：与知识库（knowledge.db）分开，职责清晰、可独立备份 */
const dbFile = path.join(dataDir, 'business.db');

let db: Db | null = null;

/** 打开（并初始化）业务库；重复调用返回同一连接 */
export function getBusinessDb(): Db {
  if (db) return db;

  db = new Database(dbFile);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    /* ---------- 用户（根实体） ---------- */
    CREATE TABLE IF NOT EXISTS users (
      id          TEXT PRIMARY KEY,
      phone       TEXT NOT NULL UNIQUE,
      nickname    TEXT NOT NULL,
      preferences TEXT,              -- JSON（低频、无需查询）
      llm_config  TEXT,              -- JSON（含敏感 Key，仅本表存储）
      created_at  TEXT NOT NULL,
      last_login_at TEXT NOT NULL
    );

    /* ---------- 关系对象（对方） ---------- */
    CREATE TABLE IF NOT EXISTS persons (
      id           TEXT PRIMARY KEY,
      user_id      TEXT NOT NULL,
      name         TEXT NOT NULL,
      note         TEXT,
      source       TEXT,
      meet_count   INTEGER,
      goal         TEXT,
      avatar_text  TEXT NOT NULL,
      color_index  INTEGER NOT NULL DEFAULT 0,
      profile      TEXT,             -- JSON（侧写：traits/needs/defenseLevel…）
      stage        TEXT NOT NULL DEFAULT '陌生',
      stage_reason TEXT NOT NULL DEFAULT '',
      signals      TEXT,             -- JSON（信号摘要：ioi/iod/scores）
      last_strategy_label TEXT,
      message_count INTEGER NOT NULL DEFAULT 0,
      last_active_at TEXT NOT NULL,
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_persons_user ON persons(user_id);

    /* ---------- 自我档案（一人一份，"我"是常量） ---------- */
    CREATE TABLE IF NOT EXISTS self_profile (
      user_id        TEXT PRIMARY KEY,
      display_name   TEXT,
      positioning    TEXT,
      mbti           TEXT,
      mbti_source    TEXT,
      style_card     TEXT,           -- JSON（风格卡，整体读取，不拆）
      portrait       TEXT,           -- JSON（硬信息：appearance/career/…）
      corpus_samples INTEGER NOT NULL DEFAULT 0,
      pending_corpus INTEGER NOT NULL DEFAULT 0,
      last_fusion_at TEXT,
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    /* ---------- 价值体系条目（拆表：需按类别查询/权重排序） ---------- */
    CREATE TABLE IF NOT EXISTS self_value (
      id           TEXT PRIMARY KEY,
      user_id      TEXT NOT NULL,
      category     TEXT NOT NULL,    -- appearance/career/ability/character/life/boundary/ideal
      content      TEXT NOT NULL,
      weight       REAL NOT NULL DEFAULT 1,
      source       TEXT,             -- manual / inferred / learned
      status       TEXT,             -- confirmed / pending
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES self_profile(user_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_self_value_user ON self_value(user_id);
    CREATE INDEX IF NOT EXISTS idx_self_value_category ON self_value(user_id, category);

    /* ---------- 语料池（拆表：高频追加、需按人/时间查询） ---------- */
    CREATE TABLE IF NOT EXISTS self_corpus (
      id         TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL,
      text       TEXT NOT NULL,
      source     TEXT NOT NULL,      -- screenshot / chat / manual
      person_id  TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES self_profile(user_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_corpus_user_time ON self_corpus(user_id, created_at DESC);

    /* ---------- 成长轨迹（★ 关联主线：串起 user / person / analysis） ---------- */
    CREATE TABLE IF NOT EXISTS self_growth (
      id             TEXT PRIMARY KEY,
      user_id        TEXT NOT NULL,
      person_id      TEXT,
      analysis_id    TEXT,           -- 关联触发本次沉淀的分析（可空：手工记录）
      theme          TEXT,           -- L4 六关卡：approval/disconnect/self_proof/rhythm/loss/definition
      insight        TEXT NOT NULL,  -- 本次复盘结论（我在这次互动中的模式）
      value_conflict TEXT,           -- 价值冲突提示
      adjustment     TEXT,           -- 建议的自我调整
      created_at     TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES self_profile(user_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_growth_user_time ON self_growth(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_growth_theme ON self_growth(user_id, theme);
    CREATE INDEX IF NOT EXISTS idx_growth_person ON self_growth(person_id);

    /* ---------- 分析结果（截图速析；嵌套块存 JSON） ---------- */
    CREATE TABLE IF NOT EXISTS analyses (
      id           TEXT PRIMARY KEY,
      user_id      TEXT,
      person_id    TEXT,
      created_at   TEXT NOT NULL,
      dialog       TEXT NOT NULL,    -- JSON
      profile      TEXT NOT NULL,    -- JSON
      stage        TEXT NOT NULL,
      stage_reason TEXT NOT NULL,
      signals      TEXT NOT NULL,    -- JSON
      decision     TEXT NOT NULL,    -- JSON
      tactics      TEXT NOT NULL,    -- JSON 数组
      suggestions  TEXT NOT NULL,    -- JSON 数组
      state_check  TEXT,             -- JSON（第 8 步状态觉察）
      blocked      INTEGER NOT NULL DEFAULT 0,
      metadata     TEXT NOT NULL     -- JSON
    );
    CREATE INDEX IF NOT EXISTS idx_analyses_user_time ON analyses(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_analyses_person ON analyses(person_id);

    /* ---------- 复盘结果（长聊天记录；嵌套块存 JSON） ---------- */
    CREATE TABLE IF NOT EXISTS reviews (
      id         TEXT PRIMARY KEY,
      user_id    TEXT,
      person_id  TEXT,
      created_at TEXT NOT NULL,
      source     TEXT NOT NULL,      -- JSON
      stats      TEXT NOT NULL,      -- JSON
      insight    TEXT NOT NULL,      -- JSON
      decision   TEXT NOT NULL,      -- JSON
      metadata   TEXT NOT NULL       -- JSON
    );
    CREATE INDEX IF NOT EXISTS idx_reviews_user_time ON reviews(user_id, created_at DESC);

    /* ---------- 会话（聊天；messages 存 JSON） ---------- */
    CREATE TABLE IF NOT EXISTS conversations (
      id         TEXT PRIMARY KEY,
      user_id    TEXT,
      person_id  TEXT,
      title      TEXT NOT NULL,
      messages   TEXT NOT NULL,      -- JSON 数组
      persona_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conv_user_time ON conversations(user_id, updated_at DESC);

    /* ---------- 学习材料（知识材料；chunks 等存 JSON） ---------- */
    CREATE TABLE IF NOT EXISTS materials (
      id          TEXT PRIMARY KEY,
      user_id     TEXT,
      title       TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      type        TEXT NOT NULL,
      file_path   TEXT NOT NULL,
      status      TEXT NOT NULL,
      summary     TEXT,
      content     TEXT,
      chunks      TEXT,              -- JSON 数组
      group_id    TEXT,
      quiz_weights TEXT,             -- JSON 数组
      hash        TEXT,
      error       TEXT,
      created_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_materials_user ON materials(user_id);
    CREATE INDEX IF NOT EXISTS idx_materials_hash ON materials(hash);

    /* ---------- 分析反馈（回流规则调权） ---------- */
    CREATE TABLE IF NOT EXISTS analysis_feedback (
      id               TEXT PRIMARY KEY,
      analysis_id      TEXT NOT NULL,
      suggestion_index INTEGER NOT NULL,
      outcome          TEXT NOT NULL,   -- adopted / edited / rejected
      edited_text      TEXT,
      comment          TEXT,
      created_at       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_feedback_analysis ON analysis_feedback(analysis_id);

    /* ---------- 人格（旧结构，保留兼容） ---------- */
    CREATE TABLE IF NOT EXISTS personas (
      id             TEXT PRIMARY KEY,
      name           TEXT NOT NULL,
      description    TEXT NOT NULL DEFAULT '',
      style          TEXT NOT NULL DEFAULT '',
      system_prompt  TEXT NOT NULL DEFAULT '',
      knowledge_graph TEXT,           -- JSON 数组
      rules          TEXT,            -- JSON 数组
      is_active      INTEGER NOT NULL DEFAULT 0,
      stats          TEXT,            -- JSON
      material_ids   TEXT,            -- JSON 数组
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL
    );
  `);

  return db;
}

export function closeBusinessDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}

export function getBusinessDbPath(): string {
  return dbFile;
}
