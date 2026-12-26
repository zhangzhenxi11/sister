/**
 * 将旧版公共 anonymous / 缺 userId 的数据明确认领给一个账号或匿名浏览器。
 *
 * 默认只 dry-run；确认报告后加 --apply 才写盘。
 * 例：node scripts/claim-legacy-data.mjs --owner "<用户UUID>" --apply
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const ownerIndex = args.indexOf('--owner');
const owner = ownerIndex >= 0 ? args[ownerIndex + 1] : '';
const apply = args.includes('--apply');
if (!owner || !/^(?:anonymous:)?[a-zA-Z0-9_-]{8,80}$/.test(owner)) {
  console.error('用法：node scripts/claim-legacy-data.mjs --owner "<用户UUID 或 anonymous:浏览器ID>" [--apply]');
  process.exit(1);
}

const dataDir = path.resolve(process.cwd(), 'data');
const collectionFiles = ['materials.json', 'personas.json', 'analyses.json', 'conversations.json'];
const changes = [];
const read = file => JSON.parse(fs.readFileSync(file, 'utf-8'));

for (const name of collectionFiles) {
  const file = path.join(dataDir, name);
  if (!fs.existsSync(file)) continue;
  const records = read(file);
  if (!Array.isArray(records)) throw new Error(`${name} 不是 JSON 数组`);
  const candidates = records.filter(record => record && (!record.userId || record.userId === 'anonymous'));
  if (candidates.length > 0) changes.push({ file, name, records, candidates });
}

const legacyPersonsFile = path.join(dataDir, 'persons-anonymous.json');
let legacyPersons = [];
if (fs.existsSync(legacyPersonsFile)) {
  const records = read(legacyPersonsFile);
  if (!Array.isArray(records)) throw new Error('persons-anonymous.json 不是 JSON 数组');
  legacyPersons = records.filter(record => record && (!record.userId || record.userId === 'anonymous'));
}

for (const change of changes) console.log(`${change.name}: ${change.candidates.length} 条待认领`);
console.log(`persons-anonymous.json: ${legacyPersons.length} 条待认领`);
console.log(`目标归属：${owner}`);

if (!apply) {
  console.log('当前为 dry-run，未修改数据。确认后追加 --apply。');
  process.exit(0);
}
if (changes.length === 0 && legacyPersons.length === 0) {
  console.log('没有需要迁移的记录。');
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupDir = path.join(dataDir, 'backups', `legacy-claim-${stamp}`);
fs.mkdirSync(backupDir, { recursive: true });
for (const name of fs.readdirSync(dataDir).filter(name => name.endsWith('.json'))) {
  fs.copyFileSync(path.join(dataDir, name), path.join(backupDir, name));
}

function writeAtomic(file, value) {
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), 'utf-8');
  fs.renameSync(temp, file);
}

for (const change of changes) {
  for (const record of change.candidates) record.userId = owner;
  writeAtomic(change.file, change.records);
}

if (legacyPersons.length > 0) {
  const safeOwner = owner.replace(/[^a-zA-Z0-9_-]/g, '_');
  const targetFile = path.join(dataDir, `persons-${safeOwner}.json`);
  const existing = fs.existsSync(targetFile) ? read(targetFile) : [];
  if (!Array.isArray(existing)) throw new Error(`${path.basename(targetFile)} 不是 JSON 数组`);
  const existingIds = new Set(existing.map(record => record.id));
  const additions = legacyPersons
    .filter(record => !existingIds.has(record.id))
    .map(record => ({ ...record, userId: owner }));
  writeAtomic(targetFile, [...additions, ...existing]);
}

console.log(`认领完成；原文件已备份到 ${backupDir}`);
console.log('资料完成认领后，请在应用内执行一次「重建索引」，为旧向量补充归属信息。');
