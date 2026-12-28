/**
 * 知识库种子导入脚本
 *
 * 用法：
 *   node scripts/seed-knowledge.mjs            # 增量导入（按 hash 幂等）
 *   node scripts/seed-knowledge.mjs --force    # 全量重建（清空系统库后重导）
 *
 * 种子源（开发者唯一的编辑入口）：
 *   docs/L4/九术资料库/九术操作版_*.xmind   → 真九术体系（每术 1 条聚合记录，保留道/术/注意层级）
 *   （旧位置 docs/L4/九术操作版_*.xmind 仍兼容）
 *   docs/L4/01-泡妞的本质.md     → L4 内核条目
 *   docs/L4/README.md            → 六道关卡元信息
 *
 * 维护方式（按用户决策）：
 *   增删 docs/L4 下的资料后，重新执行本脚本即可；
 *   hash 未变的条目跳过、变更的更新、文件被删除的条目从库中移除。
 *   （不做在线编辑界面，确定性优先。）
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import JSZip from 'jszip';
import Database from 'better-sqlite3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const L4_DIR = path.join(ROOT, 'docs', 'L4');
const DB_FILE = path.join(ROOT, 'data', 'knowledge.db');

/* ------------------------------------------------------------------ */
/* 归属映射：操作词（rules.yaml 术名）→ 所属真术                        */
/* basis 标注依据，便于日后人工复核与修正                               */
/* ------------------------------------------------------------------ */

const TACTIC_ALIASES = [
  { alias: '故事植入', parentTactic: 'jiu-3', basis: '推测：第三术·诱饵呈现/情绪价值（讲故事展示价值）' },
  { alias: '推拉',     parentTactic: 'jiu-4', basis: 'xmind 原文：第四术·推拉(情绪投资)（精确命中）' },
  { alias: '冷读',     parentTactic: 'jiu-1', basis: '推测：第一术·女性解码（读懂对方）' },
  { alias: '卸防',     parentTactic: 'jiu-4', basis: '推测：第四术·初始驯服（降低戒备）' },
  { alias: '框架控制', parentTactic: 'jiu-5', basis: '推测：第五术·门槛设定（建立人格框架）' },
  { alias: '反筛选',   parentTactic: 'jiu-5', basis: '推测：第五术·门槛设定（筛选/反废测）' },
  { alias: '冷冻',     parentTactic: 'jiu-6', basis: '推测：第六术·极限引诱（以退为进/欲情故纵）' },
  { alias: '稀缺展示', parentTactic: 'jiu-6', basis: '推测：第六术·极限引诱（奖品性/稀缺）' },
  { alias: '升级术',   parentTactic: 'jiu-8', basis: '推测：第八术·灵魂协议（关系升级）' },
];

/* ------------------------------------------------------------------ */
/* 工具：hash                                                          */
/* ------------------------------------------------------------------ */

const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
const uid = (prefix, key) => `${prefix}-${sha1(key).slice(0, 16)}`;

/* ------------------------------------------------------------------ */
/* xmind 解析                                                          */
/* ------------------------------------------------------------------ */

/**
 * 找到 xmind 源文件。
 *
 * 2026-12-29 起九术资料统一收进 `docs/L4/九术资料库/`（xmind + 魅男笔记等 PDF 一起作
 * 「九术人格」的多模态蒸馏原料），旧位置 `docs/L4/九术操作版_*.xmind` 也已兼容。
 */
function findXmind() {
  const candidates = [
    L4_DIR,
    path.join(L4_DIR, '九术资料库'),
  ];
  for (const dir of candidates) {
    if (!fs.existsSync(dir)) continue;
    const f = fs.readdirSync(dir).find((n) => n.toLowerCase().endsWith('.xmind'));
    if (f) return path.join(dir, f);
  }
  return null;
}

/**
 * 把 topic 树拍平成"缩进文本"。
 * 保留层级是刻意的：第 6 步引用时需展示"道 / 术 / 注意点"的归属关系。
 * 过长文本（xmind 里存在整段案例）截断，避免单条膨胀。
 */
const MAX_LEAF = 400;

function flattenTopic(node, depth, lines) {
  const title = (node.title || '').replace(/\s+/g, ' ').trim();
  if (title) lines.push(`${'  '.repeat(depth)}${title.length > MAX_LEAF ? title.slice(0, MAX_LEAF) + '…' : title}`);
  const children = node.children?.attached || [];
  for (const c of children) flattenTopic(c, depth + 1, lines);
}

/** 解析 xmind，返回 [{ seq, name, title, content }]（每术 1 条） */
async function parseXmind(file) {
  const buf = fs.readFileSync(file);
  const zip = await JSZip.loadAsync(buf);

  const contentFile = zip.file('content.json');
  if (!contentFile) throw new Error('xmind 缺少 content.json（仅支持 XMind Zen/2020+ 格式）');
  const sheets = JSON.parse(await contentFile.async('string'));

  const results = [];
  for (const sheet of sheets) {
    const tops = sheet.rootTopic?.children?.attached || [];
    for (const top of tops) {
      // 只取一级分支（真九术本体），形如 "第三术 诱饵呈现"
      const m = /第([一二三四五六七八九十]+)术/.exec(top.title || '');
      if (!m) continue;
      const CN = '一二三四五六七八九十';
      const seq = CN.indexOf(m[1]) + 1;
      if (seq <= 0) continue;

      const lines = [];
      flattenTopic(top, 0, lines);
      results.push({
        seq,
        name: (top.title || '').replace(/\s+/g, ' ').trim(),
        title: (top.title || '').replace(/\s+/g, ' ').trim(),
        content: lines.join('\n'),
      });
    }
  }
  return results;
}

/* ------------------------------------------------------------------ */
/* L4 章节定义（六道关卡）                                             */
/*                                                                     */
/* 与 docs/L4/README.md 的关卡表一致；正文关键句从 md 原文按章抽取。    */
/* ------------------------------------------------------------------ */

const L4_CHAPTERS = [
  { seq: 1, theme: 'approval',    transformation: '求批准 → 我来判断' },
  { seq: 2, theme: 'disconnect',  transformation: '怕断联 → 能承受悬' },
  { seq: 3, theme: 'self_proof',  transformation: '急着自证 → 承受误解' },
  { seq: 4, theme: 'rhythm',      transformation: '控制女人 → 控制自己' },
  { seq: 5, theme: 'loss',        transformation: '怕失去 → 完成断奶' },
  { seq: 6, theme: 'definition',  transformation: '定义权归还自己' },
];

/** 中文数字 → 阿拉伯数字 */
function cnNum(s) {
  const CN = '一二三四五六七八九十';
  return CN.indexOf(s) + 1;
}

/**
 * 从 L4 正文抽取六章：标题 + 关键句。
 *
 * 关键句选取标准（重要：必须偏"正面内核"，避免把"小男孩反面例句"注入 prompt）：
 *   1. 优先：含正面内核词（主导/定义权/承受/断奶/节奏/重量/我来判断/不需要世界），
 *      且不是疑问句（问句多为"小男孩"的症状台词，如"她会不会喜欢我？"）；
 *   2. 次选：引号包裹的格言（“…” 或 「…」），同样排除疑问句；
 *   3. 长度 8-60 字，上限 8 句。
 */
function parseL4Chapters(raw, rel) {
  // 章节标题形如：**第三章：小男孩一被质疑就急着解释；男人知道，主导不是自证，是承受误解**
  const headerRe = /\*\*第([一二三四五六七八九十]*)章：([^\n*]+)\*\*/g;
  const headers = [];
  let m;
  while ((m = headerRe.exec(raw)) !== null) {
    headers.push({ seq: cnNum(m[1]), title: m[2].trim(), index: m.index });
  }
  if (headers.length === 0) return [];

  /** 正面内核词（男人模式的特征表述） */
  const POSITIVE = /主导|定义权|承受|断奶|节奏|重量|我来判断|不需要世界|不脑补|风险可控|能承压|边界|行动和时间/;
  /** 疑问句特征（多为小男孩的症状台词，须排除） */
  const QUESTION = /[？?]|会不会|是不是|怎么|为什么|要不要|到底/;

  const chapters = [];
  for (let i = 0; i < headers.length; i++) {
    const start = headers[i].index + headers[i].title.length;
    const end = i + 1 < headers.length ? headers[i + 1].index : raw.length;
    const body = raw.slice(start, end);

    const lines = body.split('\n').map((l) => l.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
    const quotes = [];
    // 第一轮：正面内核句（非疑问）
    for (const line of lines) {
      if (line.length < 8 || line.length > 60) continue;
      if (QUESTION.test(line)) continue;
      if (POSITIVE.test(line)) quotes.push(line);
    }
    // 第二轮：引号格言（非疑问），补足
    for (const line of lines) {
      const qm = line.match(/[“「]([^”」]{8,60})[”」]/);
      if (!qm) continue;
      const q = qm[1].trim();
      if (QUESTION.test(q) || quotes.includes(q)) continue;
      quotes.push(q);
    }

    const keyPoints = quotes.slice(0, 8).join('\n');
    const def = L4_CHAPTERS.find((c) => c.seq === headers[i].seq);

    chapters.push({
      seq: headers[i].seq,
      title: headers[i].title,
      theme: def ? def.theme : 'definition',
      transformation: def ? def.transformation : '',
      keyPoints,
      source: rel,
    });
  }
  return chapters;
}

/* ------------------------------------------------------------------ */
/* 症状特征（正则可配置化）                                            */
/*                                                                     */
/* 从 docs/L4/01-泡妞的本质.md 的「小男孩症状台词」抽取正则源串；        */
/* 同时保留内置默认作为兜底（库不可用时确定性检测仍可用）。              */
/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

async function main() {
  const force = process.argv.includes('--force');

  if (!fs.existsSync(L4_DIR)) {
    console.error(`[seed] 未找到种子目录：${L4_DIR}`);
    process.exit(1);
  }

  // ---- 1. 确保库与表存在（与 db.ts 保持一致的 schema） ----
  if (!fs.existsSync(path.dirname(DB_FILE))) fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  const db = new Database(DB_FILE);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS system_knowledge (
      id TEXT PRIMARY KEY, tacticKey TEXT NOT NULL, parentKey TEXT,
      tacticName TEXT NOT NULL, title TEXT NOT NULL, layer TEXT NOT NULL,
      level TEXT NOT NULL, content TEXT NOT NULL, source TEXT NOT NULL,
      hash TEXT NOT NULL, isSystem INTEGER NOT NULL DEFAULT 1, updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sys_tactickey ON system_knowledge(tacticKey);
    CREATE INDEX IF NOT EXISTS idx_sys_parent    ON system_knowledge(parentKey);
    CREATE INDEX IF NOT EXISTS idx_sys_level     ON system_knowledge(level);
    CREATE TABLE IF NOT EXISTS user_knowledge (
      id TEXT PRIMARY KEY, userId TEXT NOT NULL, title TEXT NOT NULL,
      content TEXT NOT NULL, source TEXT NOT NULL, hash TEXT NOT NULL, createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_usr_userid ON user_knowledge(userId);
    CREATE TABLE IF NOT EXISTS tactic_alias (
      alias TEXT PRIMARY KEY, parentTactic TEXT NOT NULL, basis TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS l4_chapter (
      id TEXT PRIMARY KEY, seq INTEGER NOT NULL, title TEXT NOT NULL,
      theme TEXT NOT NULL, transformation TEXT NOT NULL, keyPoints TEXT NOT NULL,
      source TEXT NOT NULL, updatedAt TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_l4_seq ON l4_chapter(seq);
    CREATE INDEX IF NOT EXISTS idx_l4_theme ON l4_chapter(theme);
  `);

  if (force) {
    db.prepare('DELETE FROM system_knowledge').run();
    db.prepare('DELETE FROM tactic_alias').run();
    db.prepare('DELETE FROM l4_chapter').run();
    console.log('[seed] --force：已清空系统库、归属映射与 L4 章节');
  }

  /** upsert：按 id 存在性 + hash 变化决定 插入/更新/跳过 */
  const upsert = db.prepare(`
    INSERT INTO system_knowledge
      (id, tacticKey, parentKey, tacticName, title, layer, level, content, source, hash, isSystem, updatedAt)
    VALUES (@id, @tacticKey, @parentKey, @tacticName, @title, @layer, @level, @content, @source, @hash, 1, @updatedAt)
  `);
  const getHash = db.prepare('SELECT hash FROM system_knowledge WHERE id = ?');
  const delById = db.prepare('DELETE FROM system_knowledge WHERE id = ?');

  const now = new Date().toISOString();
  const seenIds = new Set();
  let inserted = 0, updated = 0, skipped = 0;

  const commit = (row) => {
    seenIds.add(row.id);
    const prev = getHash.get(row.id);
    if (!prev) { upsert.run(row); inserted++; return; }
    if (prev.hash === row.hash) { skipped++; return; }
    upsert.run(row); updated++;
  };

  // ---- 2. 真九术（xmind）→ JIUSHU 级，每术 1 条聚合 ----
  const xmindFile = findXmind();
  if (xmindFile) {
    const tactics = await parseXmind(xmindFile);
    const rel = path.relative(ROOT, xmindFile).replace(/\\/g, '/');
    for (const t of tactics) {
      const key = `jiu-${t.seq}`;
      const row = {
        id: uid('sys', key),
        tacticKey: key,
        parentKey: null,
        tacticName: t.title,
        title: t.title,
        layer: '总览',
        level: 'JIUSHU',
        content: t.content,
        source: rel,
        hash: sha1(`${key}|${t.content}`),
        updatedAt: now,
      };
      commit(row);
      console.log(`  [真九术] ${key} ${t.title}（${t.content.split('\n').length} 行）`);
    }
  } else {
    console.warn('[seed] 未找到 xmind，跳过真九术导入');
  }

  // ---- 3. L4 内核（md）→ L4 级 ----
  const mdFiles = fs.readdirSync(L4_DIR).filter((n) => n.endsWith('.md') && !n.startsWith('README'));
  for (const f of mdFiles) {
    const full = path.join(L4_DIR, f);
    const raw = fs.readFileSync(full, 'utf-8');
    const rel = path.relative(ROOT, full).replace(/\\/g, '/');
    const key = `l4-${f.replace(/\.md$/, '')}`;
    const row = {
      id: uid('sys', key),
      tacticKey: key,
      parentKey: null,
      tacticName: 'L4 内核',
      title: f.replace(/\.md$/, ''),
      layer: '道',
      level: 'L4',
      content: raw,
      source: rel,
      hash: sha1(`${key}|${raw}`),
      updatedAt: now,
    };
    commit(row);
    console.log(`  [L4 内核] ${key} ${row.title}（${raw.split('\n').length} 行）`);
  }

  // ---- 4. 归属映射：操作词 → 真术 ----
  const upAlias = db.prepare(`
    INSERT INTO tactic_alias (alias, parentTactic, basis) VALUES (?, ?, ?)
    ON CONFLICT(alias) DO UPDATE SET parentTactic = excluded.parentTactic, basis = excluded.basis
  `);
  for (const a of TACTIC_ALIASES) {
    upAlias.run(a.alias, a.parentTactic, a.basis);
  }
  console.log(`[seed] 归属映射：${TACTIC_ALIASES.length} 条（操作词 → 真术）`);

  // ---- 4b. L4 章节（六道关卡）→ l4_chapter 表 ----
  const mainMd = mdFiles.find((n) => n.startsWith('01-'));
  if (mainMd) {
    const full = path.join(L4_DIR, mainMd);
    const raw = fs.readFileSync(full, 'utf-8');
    const rel = path.relative(ROOT, full).replace(/\\/g, '/');
    const chapters = parseL4Chapters(raw, rel);
    const upChapter = db.prepare(`
      INSERT INTO l4_chapter (id, seq, title, theme, transformation, keyPoints, source, updatedAt)
      VALUES (@id, @seq, @title, @theme, @transformation, @keyPoints, @source, @updatedAt)
      ON CONFLICT(seq) DO UPDATE SET
        title = excluded.title, theme = excluded.theme,
        transformation = excluded.transformation, keyPoints = excluded.keyPoints,
        source = excluded.source, updatedAt = excluded.updatedAt
    `);
    for (const c of chapters) {
      upChapter.run({
        id: uid('l4', `ch-${c.seq}`),
        seq: c.seq,
        title: c.title,
        theme: c.theme,
        transformation: c.transformation,
        keyPoints: c.keyPoints,
        source: c.source,
        updatedAt: now,
      });
      console.log(`  [L4 关卡] 第${c.seq}章 ${c.theme}（${c.transformation}）关键句 ${c.keyPoints ? c.keyPoints.split('\n').length : 0} 条`);
    }
    console.log(`[seed] L4 章节：${chapters.length} 道关卡`);
  } else {
    console.warn('[seed] 未找到 01- 开头的 L4 主资料，跳过关卡抽取');
  }

  // ---- 5. 清理：库中存在但源文件已消失的系统条目（删除文件即下线） ----
  const allIds = db.prepare('SELECT id FROM system_knowledge').all().map((r) => r.id);
  let removed = 0;
  for (const id of allIds) {
    if (!seenIds.has(id) && !force) { delById.run(id); removed++; }
  }

  db.close();

  console.log('\n[seed] 完成');
  console.log(`  新增 ${inserted} / 更新 ${updated} / 跳过(未变) ${skipped} / 移除(源已删) ${removed}`);
  console.log(`  数据库：${path.relative(ROOT, DB_FILE).replace(/\\/g, '/')}`);
}

main().catch((e) => {
  console.error('[seed] 失败：', e);
  process.exit(1);
});
