/**
 * 数据备份：把 data/ 下的 JSON + SQLite 全量备份（防硬盘坏 / 误删 / 发布事故）。
 *
 * ## 为什么需要
 * 用户数据分布：JSON（用户/会话/画像/人格）+ SQLite（自我档案/成长/知识库）。
 * 旧版本只备份 JSON，**漏掉了 business.db**（而成长/语料/价值体系都在里面）。
 *
 * ## 用法
 *   npm run backup:data                    # 备份（JSON + .db）
 *   npm run backup:data -- --list          # 查看已有备份
 *   npm run backup:data -- --restore manual-2026-...   # 恢复（需先停服务）
 *
 * ## 备份位置
 *   data/backups/backup-YYYYMMDD-HHmmss/   （整目录复制，含 .db）
 *
 * ## 保留策略
 *   默认保留最近 10 份，更早的自动清理（--keep=N 可调）。
 */
import fs from 'node:fs';
import path from 'node:path';

const dataDir = path.resolve(process.cwd(), 'data');
const backupsRoot = path.join(dataDir, 'backups');
const args = process.argv.slice(2);

function log(m) { console.log(`[backup] ${m}`); }
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 要备份的文件：JSON + SQLite（含 -wal/-shm 以保持一致性） */
function collect() {
  if (!fs.existsSync(dataDir)) return [];
  return fs.readdirSync(dataDir)
    .filter(n => /\.(json|db|db-wal|db-shm)$/.test(n))
    .filter(n => {
      const p = path.join(dataDir, n);
      return fs.statSync(p).isFile();
    });
}

/* ---------- list ---------- */
if (args.includes('--list')) {
  if (!fs.existsSync(backupsRoot)) { log('暂无备份'); process.exit(0); }
  const dirs = fs.readdirSync(backupsRoot)
    .filter(n => fs.statSync(path.join(backupsRoot, n)).isDirectory())
    .sort().reverse();
  if (!dirs.length) { log('暂无备份'); process.exit(0); }
  log(`共 ${dirs.length} 份备份（新 → 旧）：`);
  for (const d of dirs) {
    const p = path.join(backupsRoot, d);
    const files = fs.readdirSync(p);
    const size = files.reduce((s, f) => s + fs.statSync(path.join(p, f)).size, 0);
    log(`  ${d}  ${files.length} 个文件  ${(size / 1024).toFixed(1)} KB`);
  }
  process.exit(0);
}

/* ---------- restore ---------- */
const ri = args.indexOf('--restore');
if (ri !== -1) {
  const name = args[ri + 1];
  if (!name) { log('❌ 请指定备份目录名（--list 查看）'); process.exit(1); }
  const src = path.join(backupsRoot, name);
  if (!fs.existsSync(src)) { log(`❌ 备份不存在：${name}`); process.exit(1); }
  log(`⚠️ 即将把 ${name} 覆盖回 data/，请确认服务已停止`);
  let n = 0;
  for (const f of fs.readdirSync(src)) {
    fs.copyFileSync(path.join(src, f), path.join(dataDir, f));
    n += 1;
  }
  log(`✓ 已恢复 ${n} 个文件`);
  process.exit(0);
}

/* ---------- backup（默认） ---------- */
const keepArg = args.find(a => a.startsWith('--keep='));
const keep = keepArg ? Number(keepArg.split('=')[1]) || 10 : 10;

if (!fs.existsSync(dataDir)) {
  log('data/ 不存在，无需备份');
  process.exit(0);
}

const files = collect();
if (files.length === 0) {
  log('data/ 下没有可备份的数据');
  process.exit(0);
}

const dir = path.join(backupsRoot, `backup-${stamp()}`);
fs.mkdirSync(dir, { recursive: true });

let total = 0;
for (const name of files) {
  const src = path.join(dataDir, name);
  fs.copyFileSync(src, path.join(dir, name));
  total += fs.statSync(src).size;
}
log(`✓ 已备份 ${files.length} 个文件（${(total / 1024 / 1024).toFixed(2)} MB）→ ${path.relative(process.cwd(), dir)}`);
log(`  含：${files.join(', ')}`);

// 清理旧备份
if (fs.existsSync(backupsRoot)) {
  const dirs = fs.readdirSync(backupsRoot)
    .filter(n => fs.statSync(path.join(backupsRoot, n)).isDirectory() && n.startsWith('backup-'))
    .sort().reverse();
  for (const old of dirs.slice(keep)) {
    try {
      fs.rmSync(path.join(backupsRoot, old), { recursive: true, force: true });
      log(`  已清理旧备份：${old}`);
    } catch { /* ignore */ }
  }
}

log(`完成（保留最近 ${keep} 份）`);
log('');
log('💡 备份在 data/backups/，与 data 同盘。建议定期拷到网盘/U盘，防硬盘损坏。');
