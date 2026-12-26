/**
 * 恢复被删除的学习资料（从备份里按标题找回）。
 *
 * 用法：
 *   node scripts/restore-material.mjs "迷男方法"            # 先预览，不写入
 *   node scripts/restore-material.mjs "迷男方法" --apply    # 确认写入
 *   node scripts/restore-material.mjs --list                # 看备份里有哪些可恢复条目
 *
 * 原理：data/backups 下的 JSON 保留了 materials 数组（含提取好的 content/chunks），
 * 被删的只是 data/materials.json 里的一条记录 —— 找回来追加即可，**不需要原文件**。
 * 恢复后请到学习页点一次「重建索引」（POST /api/learn/reindex），让该资料的
 * chunks 重新进入向量库（检索才命中）。原始 PDF 已不在 uploads/ 时，
 * 「重新识别」会失败（依赖原文件），但正文与检索不受影响。
 */
import fs from 'node:fs';
import path from 'node:path';

const dataDir = path.resolve(process.cwd(), 'data');
const materialsFile = path.join(dataDir, 'materials.json');
const backupsDir = path.join(dataDir, 'backups');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** 收集所有备份里的 materials 数组（含根目录的 .bak 与 backups/*.json 及 manual-* 目录） */
function collectBackups() {
  const found = [];
  const push = (file) => {
    const arr = readJson(file);
    if (Array.isArray(arr) && arr.length > 0 && arr[0] && typeof arr[0] === 'object' && 'title' in arr[0]) {
      found.push({ file: path.relative(process.cwd(), file), items: arr });
    }
  };
  if (fs.existsSync(path.join(dataDir, 'materials.json.bak'))) push(path.join(dataDir, 'materials.json.bak'));
  if (fs.existsSync(backupsDir)) {
    for (const name of fs.readdirSync(backupsDir)) {
      const p = path.join(backupsDir, name);
      if (name.endsWith('.json')) push(p);
      else if (fs.statSync(p).isDirectory()) {
        const inner = path.join(p, 'materials.json');
        if (fs.existsSync(inner)) push(inner);
      }
    }
  }
  return found;
}

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const listMode = args.includes('--list');
const keyword = args.find(a => !a.startsWith('--')) || '';

if (listMode) {
  const backups = collectBackups();
  const seen = new Map();
  for (const b of backups) for (const m of b.items) {
    if (!m || !m.title || !m.type) continue; // 只要 material 形态（conversations 等其它数组排除）
    const key = m.title + '|' + (m.id || '');
    if (!seen.has(key)) seen.set(key, { title: m.title, id: m.id, type: m.type, len: (m.content || '').length, from: b.file });
  }
  console.log('备份中可恢复的条目：');
  for (const v of seen.values()) {
    console.log(`  - ${v.title} [${v.type}] id=${String(v.id).slice(0, 8)} 正文${v.len}字  ← ${v.from}`);
  }
  process.exit(0);
}

if (!keyword) {
  console.log('用法: node scripts/restore-material.mjs "<标题关键词>" [--apply] | --list');
  process.exit(1);
}

const current = readJson(materialsFile) || [];
const currentIds = new Set(current.map(m => m.id));
const backups = collectBackups();

// 找最完整的一条（同标题取正文最长，且不在当前列表里）
let pick = null;
for (const b of backups) {
  for (const m of b.items) {
    if (!m || !m.title || !m.type || !m.title.includes(keyword)) continue;
    if (currentIds.has(m.id)) continue;
    if (!pick || (m.content || '').length > (pick.m.content || '').length) {
      pick = { m, from: b.file };
    }
  }
}

if (!pick) {
  console.log(`备份里没找到可恢复的「${keyword}」条目（可能已恢复，或备份不含此项）。`);
  process.exit(0);
}

const m = pick.m;
console.log('找到备份条目：');
console.log(`  标题: ${m.title}  类型: ${m.type}  正文: ${(m.content || '').length} 字  分块: ${(m.chunks || []).length}`);
console.log(`  来源: ${pick.from}`);
console.log(`  原文件: ${m.filePath}（存在: ${fs.existsSync(m.filePath)}）`);

if (!apply) {
  console.log('\n以上为预览，未写入。确认无误后加 --apply 执行：');
  console.log(`  node scripts/restore-material.mjs "${keyword}" --apply`);
  process.exit(0);
}

// 写入：追加回 materials.json（原样恢复；若 filePath 已不存在仍保留字段，重新识别会报"文件不存在"，不影响检索）
// 备份里的老条目可能没有 userId —— 回填成现有条目的归属，避免变成"无主资料"
if (!m.userId) {
  const sampleUid = current.map(x => x.userId).find(Boolean);
  if (sampleUid) m.userId = sampleUid;
}
current.push(m);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
fs.copyFileSync(materialsFile, path.join(dataDir, `materials.json.bak-${stamp}`));
fs.writeFileSync(materialsFile, JSON.stringify(current, null, 2));
console.log(`\n已恢复到 data/materials.json（当前共 ${current.length} 条资料）。`);
console.log('下一步：刷新学习页 → 顶部「重建索引」（或 POST /api/learn/reindex），让这份资料的 chunks 重新进入向量库。');
