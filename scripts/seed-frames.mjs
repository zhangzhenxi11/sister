/**
 * 阶段流（frames）导入脚本 —— 方案 A（2027-01-01）
 *
 * ⚠️ 先读 `docs/L4/体系/蒸馏三档策略.md`：
 *   ① 体系型资料（有推进顺序）才该归纳成 `docs/L4/体系/*.md` 并跑本脚本；
 *   ② 主题型资料（并列技巧/案例）**不要**硬套阶段流，走自动蒸馏（点 + 章）。
 *
 * ## 作用
 *   把 `docs/L4/体系/*.md`（点线面里的「线」+「面」）灌进人格的 `Persona.frames` 字段。
 *   md 是**唯一编辑入口**（改 md → 重跑本脚本 → 人格 frames 更新）。
 *
 * ## 源文件
 *   docs/L4/体系/魅男导师-长期线.md   → frames[0] kind='long'  （12 阶段 + 14 原则）
 *   docs/L4/体系/魅男导师-短期线.md   → frames[1] kind='short' （5 阶段 + 6 原则）
 *   docs/L4/体系/通用原则.md          → 用户 2027-01-01 定：**通用原则 7 条是九术内核的一部分**，
 *                                        并入长期线（九术）的 principles 末尾
 *
 * ## 用法
 *   npm run seed:frames                # 灌进「魅聊顾问」人格（按 name 找）
 *   npm run seed:frames -- --id <id>   # 指定人格 id
 *   npm run seed:frames -- --dry       # 只解析并打印，不落盘
 *
 * ## 解析格式（与 md 的写法对应）
 *   阶段：`### 1. 女性解码：三个冲突`  →  下面 `- **做什么**：…` `- **为什么**：…`
 *         `- **关键点**：…`（分号/；分隔） `- **原文依据**：> …`（可多行合并）
 *   原则：`| 1 | 道术结合 | 为什么… | 原文… |`（表格，第 1 列序号，2=名，3=why，4=evidence）
 *   通用原则.md 是 `| 1 | 原则 | 为什么 |`（3 列：无 evidence）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TI_DIR = path.join(ROOT, 'docs', 'L4', '体系');
const PERSONAS_FILE = path.join(ROOT, 'data', 'personas.json');

const args = process.argv.slice(2);
const DRY = args.includes('--dry');
const idArg = (() => {
  const i = args.indexOf('--id');
  return i >= 0 ? args[i + 1] : '';
})();

/** 读取 md，按行拆 */
function lines(file) {
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n');
}

/** 把表格里一行拆成格子（去掉首尾 |，按 | 切，trim） */
function cells(line) {
  const t = line.trim();
  if (!t.startsWith('|')) return null;
  const inner = t.replace(/^\|/, '').replace(/\|$/, '');
  return inner.split('|').map(c => c.trim());
}

/** 跳过 Markdown 表格分隔行（|---|---|） */
function isSep(c) {
  return c.every(x => /^:?-+:?$/.test(x) || x === '');
}

/* ------------------------------------------------------------------ */
/* 解析一份「线」md（长期线 / 短期线）                                  */
/* ------------------------------------------------------------------ */

function parseLine(file) {
  const L = lines(file);
  /** 标题行 # xxx → name */
  const title = (L.find(l => /^#\s+/.test(l)) || '').replace(/^#\s+/, '').trim();

  /** 阶段：### N. 名称 */
  const nodes = [];
  let cur = null;
  let inPrinciples = false; // 到「## 贯穿原则」后切表
  let principles = [];

  const flushNode = () => {
    if (cur) nodes.push(cur);
    cur = null;
  };

  for (let i = 0; i < L.length; i++) {
    const raw = L[i];
    const line = raw.trimEnd();

    if (/^##\s*贯穿原则/.test(line)) {
      flushNode();
      inPrinciples = true;
      continue;
    }
    if (/^##\s/.test(line) && !/贯穿原则/.test(line)) {
      // 其它二级标题（如「## 阶段流」）——保持当前逻辑
      inPrinciples = false;
      continue;
    }
    const stageM = line.match(/^###\s*(\d+)[.、]\s*(.+)$/);
    if (stageM) {
      flushNode();
      cur = {
        order: Number(stageM[1]),
        stage: stageM[2].replace(/\*\*/g, '').trim(),
        whatToDo: '', why: '', keyPoints: [], evidence: '',
      };
      continue;
    }
    if (!inPrinciples && cur) {
      const m = line.match(/^\s*[-*]\s*\*\*(.+?)\*\*\s*[：:]\s*(.*)$/);
      if (m) {
        const key = m[1].trim();
        const val = m[2].trim();
        if (key === '做什么') cur.whatToDo = val;
        else if (key === '为什么') cur.why = val;
        else if (key === '关键点') cur.keyPoints = splitPoints(val);
        else if (key === '原文依据') cur.evidence = val.replace(/^>\s*/, '');
        continue;
      }
      // 关键点多行续写（以 - 开头但没有 **）
      if (cur.keyPoints.length > 0 && /^\s{2,}[-*]\s+/.test(raw)) {
        cur.keyPoints.push(raw.replace(/^\s*[-*]\s*/, '').trim());
      }
      continue;
    }

    if (inPrinciples) {
      const c = cells(line);
      if (!c) continue;
      if (isSep(c)) continue;
      // 表头：| # | 原则 | 为什么 | 原文… |  → 跳过（首格非数字）
      if (!/^\d+$/.test(c[0])) continue;
      const name = c[1] || '';
      const why = c[2] || '';
      const evidence = c[3] || '';
      if (!name) continue;
      principles.push({ name, why, evidence });
    }
  }
  flushNode();

  return { title, nodes, principles };
}

/** 关键点分号切分（；）/ 顿号不切（保留「A，B；C」） */
function splitPoints(val) {
  if (!val) return [];
  return val
    .split(/[；;]/)
    .map(s => s.trim())
    .filter(Boolean);
}

/** 解析通用原则.md（3 列：序号 | 原则 | 为什么） */
function parseCommon(file) {
  const L = lines(file);
  const out = [];
  for (const raw of L) {
    const c = cells(raw.trimEnd());
    if (!c) continue;
    if (isSep(c)) continue;
    if (!/^\d+$/.test(c[0])) continue;
    const name = c[1] || '';
    const why = c[2] || '';
    if (name) out.push({ name, why, evidence: '' });
  }
  return out;
}

/* ------------------------------------------------------------------ */

function main() {
  const longFile = path.join(TI_DIR, '魅男导师-长期线.md');
  const shortFile = path.join(TI_DIR, '魅男导师-短期线.md');
  const commonFile = path.join(TI_DIR, '通用原则.md');

  for (const f of [longFile, shortFile, commonFile]) {
    if (!fs.existsSync(f)) {
      console.error(`[seed:frames] ❌ 缺少源文件：${f}`);
      process.exit(1);
    }
  }

  const longP = parseLine(longFile);
  const shortP = parseLine(shortFile);
  const common = parseCommon(commonFile);

  // 用户 2027-01-01 定：通用原则 7 条是**九术内核的一部分** → 并入长期线 principles
  // 去重：通用原则与长期线自身原则有同名/近名条目（如「无需求心态」「吸引是过程」）→ 按名字归一化去掉重复
  //   ① 完全同名去重；② 语义重复（名字互相包含 >=6 字）也去重（保守：只删后出现的通用原则条目）
  const normName = (n) => n.replace(/[\s，,。.、「」『』"“”()（）]/g, '').replace(/：/g, '').toLowerCase();
  const seen = new Set();
  const longPrinciples = [];
  const longKeys = longP.principles.map(p => normName(p.name));
  /** 只在「通用原则」与「长期线自身原则」之间去重（长期线内部 14 条都是独立的，不去重） */
  const bags = (s) => {
    const t = normName(s);
    const out = new Set();
    for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
    return out;
  };
  const longBags = longKeys.map(bags);
  // ① 长期线自身原则：全部保留（原样）
  for (const p of longP.principles) {
    const key = normName(p.name);
    if (seen.has(key)) continue;
    seen.add(key);
    longPrinciples.push(p);
  }
  // ② 通用原则 7 条：只保留「与长期线原则不重复（bigram 重合 <50%）」的
  for (const p of common) {
    const key = normName(p.name);
    if (seen.has(key)) continue;
    const myBag = bags(p.name);
    const isDup = longBags.some((b) => {
      let inter = 0;
      for (const x of myBag) if (b.has(x)) inter++;
      return inter / Math.max(1, myBag.size) >= 0.5;
    });
    if (isDup) continue;
    seen.add(key);
    longPrinciples.push(p);
  }

  console.log(`[seed:frames] 长期线：${longP.nodes.length} 阶段 + ${longPrinciples.length} 原则（含通用 ${common.length}）`);
  console.log(`[seed:frames] 短期线：${shortP.nodes.length} 阶段 + ${shortP.principles.length} 原则`);

  const frames = [
    {
      kind: 'long',
      name: longP.title || '魅男导师·长期线（魅惑九术）',
      nodes: longP.nodes,
      principles: longPrinciples,
    },
    {
      kind: 'short',
      name: shortP.title || '魅男导师·短期线（速约五术）',
      nodes: shortP.nodes,
      principles: shortP.principles,
    },
  ];

  // 打印摘要（--dry 也看得到）
  for (const fr of frames) {
    console.log(`\n=== ${fr.kind} / ${fr.name} ===`);
    for (const n of fr.nodes) {
      console.log(`  ${n.order}. ${n.stage}  [what=${n.whatToDo.length}字, why=${n.why.length}字, kp=${n.keyPoints.length}, ev=${n.evidence.length}字]`);
    }
    console.log(`  原则 ${fr.principles.length} 条`);
  }

  if (DRY) {
    console.log('\n[dry] 未落盘（去掉 --dry 执行写入）');
    return;
  }

  // 读取 personas.json → 找目标人格 → 写 frames
  if (!fs.existsSync(PERSONAS_FILE)) {
    console.error(`[seed:frames] ❌ 找不到 ${PERSONAS_FILE}`);
    process.exit(1);
  }
  const personas = JSON.parse(fs.readFileSync(PERSONAS_FILE, 'utf8'));
  const target = idArg
    ? personas.find(p => p.id === idArg)
    : personas.find(p => p.name === '魅聊顾问');

  if (!target) {
    console.error(`[seed:frames] ❌ 找不到人格：${idArg || '魅聊顾问'}（用 --id 指定）`);
    console.error('  现有：', personas.map(p => `${p.name}(${p.id})`).join(' / '));
    process.exit(1);
  }

  target.frames = frames;
  target.updatedAt = new Date().toISOString();
  fs.writeFileSync(PERSONAS_FILE, JSON.stringify(personas, null, 2), 'utf8');
  console.log(`\n[seed:frames] ✓ 已写入「${target.name}」(${target.id})：frames = 2 条线（long/short）`);
}

main();
