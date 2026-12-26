/**
 * 手动备份 data/ 根目录下的 JSON 数据。
 * 自动写入备份由 api/data/jsonFile.ts 负责；本脚本用于发布前或运维巡检。
 */
import fs from 'node:fs';
import path from 'node:path';

const dataDir = path.resolve(process.cwd(), 'data');
if (!fs.existsSync(dataDir)) {
  console.log('data/ 不存在，无需备份。');
  process.exit(0);
}

const files = fs.readdirSync(dataDir)
  .filter(name => name.endsWith('.json') && fs.statSync(path.join(dataDir, name)).isFile());
if (files.length === 0) {
  console.log('data/ 下没有 JSON 数据，无需备份。');
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupDir = path.join(dataDir, 'backups', `manual-${stamp}`);
fs.mkdirSync(backupDir, { recursive: true });
for (const name of files) {
  fs.copyFileSync(path.join(dataDir, name), path.join(backupDir, name));
}
console.log(`已备份 ${files.length} 个 JSON 文件到 ${backupDir}`);
