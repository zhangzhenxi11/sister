/**
 * 业务数据迁移：JSON → SQLite
 *
 * 用法：
 *   node scripts/migrate-business.mjs           # 幂等迁移（已存在则跳过）
 *   node scripts/migrate-business.mjs --force   # 清空业务库后重迁
 *
 * 策略（按用户决策「自动导入 + 保留备份」）：
 *   - 读取 data/ 下现有 JSON（users、persons-、self-、self-corpus-、self-growth-、
 *     analyses、reviews、conversations、materials、feedback、personas）
 *   - 按主键 UPSERT 进业务库；JSON 文件**保留不动**（作为备份，可回滚）
 *   - 旧数据已为空时（本项目现状）等价于"建空库"，无副作用
 *
 * 幂等：以主键（id / user_id）判重，重复执行不产生重复行。
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const DB_FILE = path.join(DATA, 'business.db');

/* ---------------- 工具 ---------------- */

const readJson = (file) => {
  if (!fs.existsSync(file)) return null;
  try {
    const p = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return p;
  } catch { return null; }
};
const arr = (v) => (Array.isArray(v) ? v : []);
const iso = (v, fb = new Date()) => {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? fb.toISOString() : d.toISOString();
};
const jsonStr = (v) => (v === undefined || v === null ? null : JSON.stringify(v));
const num = (v, fb = 0) => (typeof v === 'number' && !Number.isNaN(v) ? v : fb);

/** 列出形如 prefix-{uid}.json 的分片文件 */
const shards = (prefix) =>
  fs.existsSync(DATA)
    ? fs.readdirSync(DATA).filter(f => f.startsWith(prefix) && f.endsWith('.json'))
    : [];

/* ---------------- 主流程 ---------------- */

function main() {
  const force = process.argv.includes('--force');
  if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });
  const db = new Database(DB_FILE);
  db.pragma('journal_mode = WAL');

  // schema 由 schema.ts 负责；此处确保表存在（与 schema.ts 保持一致）
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, phone TEXT NOT NULL UNIQUE, nickname TEXT NOT NULL,
      preferences TEXT, llm_config TEXT, created_at TEXT NOT NULL, last_login_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS persons (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, note TEXT,
      source TEXT, meet_count INTEGER, goal TEXT, avatar_text TEXT NOT NULL, color_index INTEGER NOT NULL DEFAULT 0,
      profile TEXT, stage TEXT NOT NULL DEFAULT '陌生', stage_reason TEXT NOT NULL DEFAULT '', signals TEXT,
      last_strategy_label TEXT, message_count INTEGER NOT NULL DEFAULT 0, last_active_at TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS self_profile (user_id TEXT PRIMARY KEY, display_name TEXT, positioning TEXT, mbti TEXT,
      mbti_source TEXT, style_card TEXT, portrait TEXT, corpus_samples INTEGER NOT NULL DEFAULT 0,
      pending_corpus INTEGER NOT NULL DEFAULT 0, last_fusion_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS self_value (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, category TEXT NOT NULL,
      content TEXT NOT NULL, weight REAL NOT NULL DEFAULT 1, source TEXT, status TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS self_corpus (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, text TEXT NOT NULL,
      source TEXT NOT NULL, person_id TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS self_growth (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, person_id TEXT, analysis_id TEXT,
      theme TEXT, insight TEXT NOT NULL, value_conflict TEXT, adjustment TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS analyses (id TEXT PRIMARY KEY, user_id TEXT, person_id TEXT, created_at TEXT NOT NULL,
      dialog TEXT NOT NULL, profile TEXT NOT NULL, stage TEXT NOT NULL, stage_reason TEXT NOT NULL, signals TEXT NOT NULL,
      decision TEXT NOT NULL, tactics TEXT NOT NULL, suggestions TEXT NOT NULL, state_check TEXT,
      blocked INTEGER NOT NULL DEFAULT 0, metadata TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, user_id TEXT, person_id TEXT, created_at TEXT NOT NULL,
      source TEXT NOT NULL, stats TEXT NOT NULL, insight TEXT NOT NULL, decision TEXT NOT NULL, metadata TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, user_id TEXT, person_id TEXT, title TEXT NOT NULL,
      messages TEXT NOT NULL, persona_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS materials (id TEXT PRIMARY KEY, user_id TEXT, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL, file_path TEXT NOT NULL, status TEXT NOT NULL, summary TEXT, content TEXT, chunks TEXT,
      group_id TEXT, quiz_weights TEXT, hash TEXT, error TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS analysis_feedback (id TEXT PRIMARY KEY, analysis_id TEXT NOT NULL, suggestion_index INTEGER NOT NULL,
      outcome TEXT NOT NULL, edited_text TEXT, comment TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS personas (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      style TEXT NOT NULL DEFAULT '', system_prompt TEXT NOT NULL DEFAULT '', knowledge_graph TEXT, rules TEXT,
      is_active INTEGER NOT NULL DEFAULT 0, stats TEXT, material_ids TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  `);

  const stats = {};
  const bump = (k, n = 1) => { stats[k] = (stats[k] || 0) + n; };

  if (force) {
    for (const t of ['users','persons','self_profile','self_value','self_corpus','self_growth',
      'analyses','reviews','conversations','materials','analysis_feedback','personas']) {
      db.prepare(`DELETE FROM ${t}`).run();
    }
    console.log('[migrate] --force：已清空业务库');
  }

  /* ---- users ---- */
  const users = arr(readJson(path.join(DATA, 'users.json')));
  const upUser = db.prepare(`INSERT INTO users (id, phone, nickname, preferences, llm_config, created_at, last_login_at)
    VALUES (@id,@phone,@nickname,@preferences,@llm_config,@created_at,@last_login_at)
    ON CONFLICT(id) DO UPDATE SET phone=excluded.phone, nickname=excluded.nickname,
      preferences=excluded.preferences, llm_config=excluded.llm_config, last_login_at=excluded.last_login_at`);
  for (const u of users) {
    upUser.run({
      id: u.id, phone: u.phone, nickname: u.nickname,
      preferences: jsonStr(u.preferences), llm_config: jsonStr(u.llmConfig),
      created_at: iso(u.createdAt), last_login_at: iso(u.lastLoginAt),
    });
    bump('users');
  }
  if (users.length) console.log(`  [users] ${users.length} 条`);

  /* ---- persons-{uid}.json ---- */
  const upPerson = db.prepare(`INSERT INTO persons (id,user_id,name,note,source,meet_count,goal,avatar_text,color_index,
    profile,stage,stage_reason,signals,last_strategy_label,message_count,last_active_at,created_at,updated_at)
    VALUES (@id,@user_id,@name,@note,@source,@meet_count,@goal,@avatar_text,@color_index,@profile,@stage,@stage_reason,
    @signals,@last_strategy_label,@message_count,@last_active_at,@created_at,@updated_at)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, note=excluded.note, source=excluded.source,
      meet_count=excluded.meet_count, goal=excluded.goal, profile=excluded.profile, stage=excluded.stage,
      stage_reason=excluded.stage_reason, signals=excluded.signals, last_strategy_label=excluded.last_strategy_label,
      message_count=excluded.message_count, last_active_at=excluded.last_active_at, updated_at=excluded.updated_at`);
  for (const f of shards('persons-')) {
    for (const p of arr(readJson(path.join(DATA, f)))) {
      upPerson.run({
        id: p.id, user_id: p.userId, name: p.name, note: p.note ?? null, source: p.source ?? null,
        meet_count: p.meetCount ?? null, goal: p.goal ?? null, avatar_text: p.avatarText ?? '',
        color_index: num(p.colorIndex), profile: jsonStr(p.profile), stage: p.stage ?? '陌生',
        stage_reason: p.stageReason ?? '', signals: jsonStr(p.signals),
        last_strategy_label: p.lastStrategyLabel ?? null, message_count: num(p.messageCount),
        last_active_at: iso(p.lastActiveAt), created_at: iso(p.createdAt), updated_at: iso(p.updatedAt),
      });
      bump('persons');
    }
    if (arr(readJson(path.join(DATA, f))).length) console.log(`  [persons] ${f}: ${arr(readJson(path.join(DATA, f))).length} 条`);
  }

  /* ---- self-{uid}.json（档案 + values 拆表）---- */
  // 注意：历史数据中可能残留"已删除用户"的分片文件（如 self-{未知uid}.json）。
  // 这类 uid 不在 users 表中，会触发外键约束失败。
  // 处理策略：**为其补建一条占位用户记录**（保留数据，不静默丢弃），
  // 并在日志中标注，便于事后核对。
  const knownUsers = new Set(db.prepare('SELECT id FROM users').all().map(r => r.id));
  const ensureUser = db.prepare(`INSERT INTO users (id, phone, nickname, created_at, last_login_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`);
  const ensureUserStub = (userId, label) => {
    if (knownUsers.has(userId)) return false;
    const now = new Date().toISOString();
    ensureUser.run(userId, `orphan:${userId.slice(0, 8)}`, label || '（历史占位）', now, now);
    knownUsers.add(userId);
    console.warn(`  ⚠ 补建占位用户 ${userId.slice(0, 12)}…（源文件中存在其数据，uid 不在 users 表）`);
    return true;
  };

  const upSelf = db.prepare(`INSERT INTO self_profile (user_id,display_name,positioning,mbti,mbti_source,style_card,
    portrait,corpus_samples,pending_corpus,last_fusion_at,created_at,updated_at)
    VALUES (@user_id,@display_name,@positioning,@mbti,@mbti_source,@style_card,@portrait,@corpus_samples,
    @pending_corpus,@last_fusion_at,@created_at,@updated_at)
    ON CONFLICT(user_id) DO UPDATE SET display_name=excluded.display_name, positioning=excluded.positioning,
      mbti=excluded.mbti, mbti_source=excluded.mbti_source, style_card=excluded.style_card, portrait=excluded.portrait,
      corpus_samples=excluded.corpus_samples, pending_corpus=excluded.pending_corpus,
      last_fusion_at=excluded.last_fusion_at, updated_at=excluded.updated_at`);
  const upValue = db.prepare(`INSERT INTO self_value (id,user_id,category,content,weight,source,status,created_at,updated_at)
    VALUES (@id,@user_id,@category,@content,@weight,@source,@status,@created_at,@updated_at)
    ON CONFLICT(id) DO UPDATE SET category=excluded.category, content=excluded.content, weight=excluded.weight,
      source=excluded.source, status=excluded.status, updated_at=excluded.updated_at`);
  for (const f of shards('self-')) {
    if (f.startsWith('self-corpus-') || f.startsWith('self-growth-')) continue;
    const p = readJson(path.join(DATA, f));
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue; // [] 视为空，跳过
    const userId = p.userId || f.replace(/^self-/, '').replace(/\.json$/, '');
    ensureUserStub(userId, p.displayName);
    upSelf.run({
      user_id: userId, display_name: p.displayName ?? null, positioning: p.positioning ?? null,
      mbti: p.mbti ?? null, mbti_source: p.mbtiSource ?? null, style_card: jsonStr(p.styleCard),
      portrait: jsonStr(p.portrait), corpus_samples: num(p.corpusSamples), pending_corpus: num(p.pendingCorpus),
      last_fusion_at: p.lastFusionAt ? iso(p.lastFusionAt) : null,
      created_at: iso(p.createdAt), updated_at: iso(p.updatedAt),
    });
    bump('self_profile');
    for (const v of arr(p.values)) {
      upValue.run({
        id: v.id, user_id: userId, category: v.category, content: v.content, weight: num(v.weight, 1),
        source: v.source ?? null, status: v.status ?? null, created_at: iso(v.createdAt), updated_at: iso(v.updatedAt),
      });
      bump('self_value');
    }
    console.log(`  [self_profile] ${f}: 1 档案 + ${arr(p.values).length} 价值`);
  }

  /* ---- self-corpus-{uid}.json ---- */
  const upCorpus = db.prepare(`INSERT INTO self_corpus (id,user_id,text,source,person_id,created_at)
    VALUES (@id,@user_id,@text,@source,@person_id,@created_at) ON CONFLICT(id) DO NOTHING`);
  for (const f of shards('self-corpus-')) {
    const userId = f.replace(/^self-corpus-/, '').replace(/\.json$/, '');
    let items = arr(readJson(path.join(DATA, f)));
    // 读出真实 userId（若条目带 userId 优先）
    for (const c of items) {
      upCorpus.run({
        id: c.id, user_id: c.userId || userId, text: c.text, source: c.source ?? 'manual',
        person_id: c.personId ?? null, created_at: iso(c.createdAt),
      });
      bump('self_corpus');
    }
    if (items.length) console.log(`  [self_corpus] ${f}: ${items.length} 条`);
  }

  /* ---- self-growth-{uid}.json ---- */
  const upGrowth = db.prepare(`INSERT INTO self_growth (id,user_id,person_id,analysis_id,theme,insight,value_conflict,adjustment,created_at)
    VALUES (@id,@user_id,@person_id,@analysis_id,@theme,@insight,@value_conflict,@adjustment,@created_at)
    ON CONFLICT(id) DO UPDATE SET theme=excluded.theme, insight=excluded.insight,
      value_conflict=excluded.value_conflict, adjustment=excluded.adjustment`);
  for (const f of shards('self-growth-')) {
    const userId = f.replace(/^self-growth-/, '').replace(/\.json$/, '');
    for (const g of arr(readJson(path.join(DATA, f)))) {
      upGrowth.run({
        id: g.id, user_id: g.userId || userId, person_id: g.personId ?? null, analysis_id: g.analysisId ?? null,
        theme: g.theme ?? null, insight: g.insight ?? '', value_conflict: g.valueConflict ?? null,
        adjustment: g.adjustment ?? null, created_at: iso(g.createdAt),
      });
      bump('self_growth');
    }
    if (arr(readJson(path.join(DATA, f))).length) console.log(`  [self_growth] ${f}: ${arr(readJson(path.join(DATA, f))).length} 条`);
  }

  /* ---- analyses.json ---- */
  const upAnalysis = db.prepare(`INSERT INTO analyses (id,user_id,person_id,created_at,dialog,profile,stage,stage_reason,
    signals,decision,tactics,suggestions,state_check,blocked,metadata)
    VALUES (@id,@user_id,@person_id,@created_at,@dialog,@profile,@stage,@stage_reason,@signals,@decision,@tactics,
    @suggestions,@state_check,@blocked,@metadata)
    ON CONFLICT(id) DO UPDATE SET stage=excluded.stage, stage_reason=excluded.stage_reason,
      signals=excluded.signals, decision=excluded.decision, tactics=excluded.tactics,
      suggestions=excluded.suggestions, state_check=excluded.state_check, blocked=excluded.blocked, metadata=excluded.metadata`);
  for (const a of arr(readJson(path.join(DATA, 'analyses.json')))) {
    upAnalysis.run({
      id: a.id, user_id: a.userId ?? null, person_id: a.personId ?? null, created_at: iso(a.createdAt),
      dialog: jsonStr(a.dialog), profile: jsonStr(a.profile), stage: a.stage ?? '', stage_reason: a.stageReason ?? '',
      signals: jsonStr(a.signals), decision: jsonStr(a.decision), tactics: jsonStr(a.tactics),
      suggestions: jsonStr(a.suggestions), state_check: jsonStr(a.stateCheck), blocked: a.blocked ? 1 : 0,
      metadata: jsonStr(a.metadata),
    });
    bump('analyses');
  }
  if (arr(readJson(path.join(DATA, 'analyses.json'))).length) console.log(`  [analyses] ${arr(readJson(path.join(DATA, 'analyses.json'))).length} 条`);

  /* ---- reviews.json ---- */
  const upReview = db.prepare(`INSERT INTO reviews (id,user_id,person_id,created_at,source,stats,insight,decision,metadata)
    VALUES (@id,@user_id,@person_id,@created_at,@source,@stats,@insight,@decision,@metadata)
    ON CONFLICT(id) DO UPDATE SET source=excluded.source, stats=excluded.stats, insight=excluded.insight,
      decision=excluded.decision, metadata=excluded.metadata`);
  for (const r of arr(readJson(path.join(DATA, 'reviews.json')))) {
    upReview.run({
      id: r.id, user_id: r.userId ?? null, person_id: r.personId ?? null, created_at: iso(r.createdAt),
      source: jsonStr(r.source), stats: jsonStr(r.stats), insight: jsonStr(r.insight),
      decision: jsonStr(r.decision), metadata: jsonStr(r.metadata),
    });
    bump('reviews');
  }
  if (arr(readJson(path.join(DATA, 'reviews.json'))).length) console.log(`  [reviews] ${arr(readJson(path.join(DATA, 'reviews.json'))).length} 条`);

  /* ---- conversations.json ---- */
  const upConv = db.prepare(`INSERT INTO conversations (id,user_id,person_id,title,messages,persona_id,created_at,updated_at)
    VALUES (@id,@user_id,@person_id,@title,@messages,@persona_id,@created_at,@updated_at)
    ON CONFLICT(id) DO UPDATE SET title=excluded.title, messages=excluded.messages, updated_at=excluded.updated_at`);
  for (const c of arr(readJson(path.join(DATA, 'conversations.json')))) {
    upConv.run({
      id: c.id, user_id: c.userId ?? null, person_id: c.personId ?? null, title: c.title ?? '',
      messages: jsonStr(c.messages), persona_id: c.personaId ?? null,
      created_at: iso(c.createdAt), updated_at: iso(c.updatedAt),
    });
    bump('conversations');
  }
  if (arr(readJson(path.join(DATA, 'conversations.json'))).length) console.log(`  [conversations] ${arr(readJson(path.join(DATA, 'conversations.json'))).length} 条`);

  /* ---- materials.json ---- */
  const upMat = db.prepare(`INSERT INTO materials (id,user_id,title,description,type,file_path,status,summary,content,chunks,
    group_id,quiz_weights,hash,error,created_at)
    VALUES (@id,@user_id,@title,@description,@type,@file_path,@status,@summary,@content,@chunks,@group_id,
    @quiz_weights,@hash,@error,@created_at)
    ON CONFLICT(id) DO UPDATE SET status=excluded.status, summary=excluded.summary, content=excluded.content,
      chunks=excluded.chunks, quiz_weights=excluded.quiz_weights`);
  for (const m of arr(readJson(path.join(DATA, 'materials.json')))) {
    upMat.run({
      id: m.id, user_id: m.userId ?? null, title: m.title ?? '', description: m.description ?? '',
      type: m.type ?? '', file_path: m.filePath ?? '', status: m.status ?? '', summary: m.summary ?? null,
      content: m.content ?? null, chunks: jsonStr(m.chunks), group_id: m.groupId ?? null,
      quiz_weights: jsonStr(m.quizWeights), hash: m.hash ?? null, error: m.error ?? null,
      created_at: iso(m.createdAt),
    });
    bump('materials');
  }
  if (arr(readJson(path.join(DATA, 'materials.json'))).length) console.log(`  [materials] ${arr(readJson(path.join(DATA, 'materials.json'))).length} 条`);

  /* ---- feedback.json ---- */
  const upFb = db.prepare(`INSERT INTO analysis_feedback (id,analysis_id,suggestion_index,outcome,edited_text,comment,created_at)
    VALUES (@id,@analysis_id,@suggestion_index,@outcome,@edited_text,@comment,@created_at) ON CONFLICT(id) DO NOTHING`);
  for (const fb of arr(readJson(path.join(DATA, 'feedback.json')))) {
    const id = `${fb.analysisId}-${fb.suggestionIndex}`;
    upFb.run({
      id, analysis_id: fb.analysisId, suggestion_index: num(fb.suggestionIndex), outcome: fb.outcome ?? '',
      edited_text: fb.editedText ?? null, comment: fb.comment ?? null, created_at: iso(fb.createdAt),
    });
    bump('analysis_feedback');
  }
  if (arr(readJson(path.join(DATA, 'feedback.json'))).length) console.log(`  [analysis_feedback] ${arr(readJson(path.join(DATA, 'feedback.json'))).length} 条`);

  /* ---- personas.json ---- */
  const upPersona = db.prepare(`INSERT INTO personas (id,name,description,style,system_prompt,knowledge_graph,rules,is_active,stats,material_ids,created_at,updated_at)
    VALUES (@id,@name,@description,@style,@system_prompt,@knowledge_graph,@rules,@is_active,@stats,@material_ids,@created_at,@updated_at)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description, style=excluded.style,
      system_prompt=excluded.system_prompt, knowledge_graph=excluded.knowledge_graph, rules=excluded.rules,
      is_active=excluded.is_active, stats=excluded.stats, material_ids=excluded.material_ids, updated_at=excluded.updated_at`);
  for (const p of arr(readJson(path.join(DATA, 'personas.json')))) {
    upPersona.run({
      id: p.id, name: p.name ?? '', description: p.description ?? '', style: p.style ?? '',
      system_prompt: p.systemPrompt ?? '', knowledge_graph: jsonStr(p.knowledgeGraph), rules: jsonStr(p.rules),
      is_active: p.isActive ? 1 : 0, stats: jsonStr(p.stats), material_ids: jsonStr(p.materialIds),
      created_at: iso(p.createdAt), updated_at: iso(p.updatedAt),
    });
    bump('personas');
  }
  if (arr(readJson(path.join(DATA, 'personas.json'))).length) console.log(`  [personas] ${arr(readJson(path.join(DATA, 'personas.json'))).length} 条`);

  db.close();

  console.log('\n[migrate] 完成');
  const keys = Object.keys(stats);
  if (keys.length === 0) console.log('  无旧数据可迁移（已建立空业务库）');
  else for (const k of keys) console.log(`  ${k}: ${stats[k]} 条`);
  console.log(`  业务库：${path.relative(ROOT, DB_FILE).replace(/\\/g, '/')}`);
  console.log('  （原 JSON 文件保留未动，可作回滚备份）');
}

main();
