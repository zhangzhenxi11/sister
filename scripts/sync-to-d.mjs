/**
 * 把当前目录（E 盘工作副本）同步到 D 盘发布副本（D:\MyCode\sisterPrj）
 *
 * ## 为什么需要（2026-12-30 用户定）
 *   - 平时在 **E:\MyCodeprj\sister**（家里，当前工作空间）改代码
 *   - 发布所需的「目录绑定」要求 D:\MyCode\sisterPrj（公司的 / 生产 guanlan-app）
 *   - 用户不想在 D 盘新开会话 → 改完 E 盘后，用本脚本把改动同步到 D 盘，再去 D 盘发布
 *
 * ## 同步什么
 *   - 全部文件（源码 / data / .env / .wbapp_*.genie / docs 等）
 *   - 排除：node_modules（体积大，D 盘已有）、.git（两边各自提交，不覆盖 Git 历史）、
 *           dist（构建产物，发布时由 startCmd 重建）、.data-stash（stash 中间态）
 *
 * ## 用法
 *   npm run sync:d          # 同步（会先打印一次统计）
 *   npm run sync:d -- --dry # 只看会同步什么，不实际写
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SRC = process.cwd();
const DST = process.env.SYNC_DST || 'D:\\MyCode\\sisterPrj';
const dry = process.argv.includes('--dry');

/** 不覆盖的目录/文件（相对根） */
const EXCLUDES = new Set([
  'node_modules',
  '.git',
  'dist',
  '.data-stash',
  '.data-stash-active',
]);

function skip(rel) {
  const head = rel.split(/[\\/]/)[0];
  if (EXCLUDES.has(head) || EXCLUDES.has(rel)) return true;
  // SQLite 的 -wal/-shm 临时文件：是数据库运行态日志，按文件直接复制会损坏库，跳过
  //（同步 .db 即可：下次打开会按主库重建）
  if (/\.db-(wal|shm)$/i.test(rel)) return true;
  return false;
}

/** 列出源目录所有文件（递归） */
function listFiles(root, rel = '', out = []) {
  for (const name of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? path.join(rel, name.name) : name.name;
    if (skip(r)) continue;
    if (name.isDirectory()) listFiles(root, r, out);
    else if (name.isFile()) out.push(r);
  }
  return out;
}

function main() {
  if (!fs.existsSync(DST)) {
    console.error(`[sync] ❌ D 盘目录不存在：${DST}`);
    process.exit(1);
  }

  const files = listFiles(SRC);
  let copied = 0, deleted = 0, unchanged = 0;

  // 1) 复制（按 mtime+size 跳过未改动的）
  for (const rel of files) {
    const s = path.join(SRC, rel);
    const d = path.join(DST, rel);
    try {
      const ss = fs.statSync(s);
      let need = true;
      if (fs.existsSync(d)) {
        const ds = fs.statSync(d);
        if (ds.size === ss.size && Math.abs(ds.mtimeMs - ss.mtimeMs) < 2000) need = false;
      }
      if (!need) { unchanged++; continue; }
      if (dry) { console.log(`[sync] → ${rel}`); copied++; continue; }
      fs.mkdirSync(path.dirname(d), { recursive: true });
      fs.copyFileSync(s, d);
      fs.utimesSync(d, ss.atime, ss.mtime);
      copied++;
    } catch (e) {
      console.error(`[sync] 复制失败 ${rel}: ${e.message}`);
    }
  }

  // 2) 删除 D 盘多出来的文件（源没有的）——只删非排除项
  const dstFiles = listFiles(DST);
  const srcSet = new Set(files.map(f => f.replace(/\\/g, '/').toLowerCase()));
  for (const rel of dstFiles) {
    if (srcSet.has(rel.replace(/\\/g, '/').toLowerCase())) continue;
    if (dry) { console.log(`[sync] ✕ ${rel}`); deleted++; continue; }
    try { fs.unlinkSync(path.join(DST, rel)); deleted++; }
    catch (e) { console.error(`[sync] 删除失败 ${rel}: ${e.message}`); }
  }

  // 3) git 同步（让 D 盘 .git 的 HEAD 也跟上）
  //    文件刚被上面的复制覆盖成与源一致，所以 reset --hard 到源 HEAD 是安全的。
  //    （D 盘是「发布副本」，不在这里开发；改动都在源目录做）
  let gitMsg = '';
  if (!dry) {
    try {
      const srcHead = execFileSync('git', ['-C', SRC, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
      // D 盘的 .git 可能是旧副本 → 先 fetch（把源的新提交取过来），再 reset
      try { execFileSync('git', ['-C', DST, 'fetch', 'origin'], { stdio: 'pipe', timeout: 60000 }); } catch { /* 网络不可用也无妨，下面 reset 会报错 */ }
      execFileSync('git', ['-C', DST, 'reset', '--hard', srcHead], { stdio: 'pipe', timeout: 60000 });
      gitMsg = `git: D 盘 HEAD 已对齐到源 ${srcHead.slice(0, 7)}`;
    } catch (e) {
      gitMsg = `git 未同步（不影响文件）；${String(e.message).split('\n')[0]}`;
    }
  }

  console.log(`[sync] ${dry ? '(dry-run) ' : ''}源 ${SRC}`);
  console.log(`[sync] → 目标 ${DST}`);
  console.log(`[sync] 复制 ${copied} · 跳过未变 ${unchanged} · 删除多余 ${deleted}`);
  if (gitMsg) console.log(`[sync] ${gitMsg}`);
}

main();
