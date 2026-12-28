/**
 * JSON 文件安全读写。
 *
 * - 正式文件始终通过同目录临时文件 + rename 原子替换，避免半写入 JSON。
 * - 每次写入前保留上一版 <file>.bak。
 * - 每天首次写入前在 backups/ 留一份快照，默认保留最近 7 天。
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const RETENTION_DAYS = Math.max(1, Number(process.env.DATA_BACKUP_RETENTION_DAYS) || 7);

export function readJsonFile(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
}

export function readJsonArrayFile(file: string): Record<string, unknown>[] {
  if (!fs.existsSync(file)) return [];
  const parsed = readJsonFile(file);
  if (!Array.isArray(parsed)) {
    throw new Error(`JSON 数据文件不是数组: ${file}`);
  }
  return parsed.filter((item): item is Record<string, unknown> =>
    typeof item === 'object' && item !== null && !Array.isArray(item)
  );
}

function atomicReplace(file: string, content: string): void {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(temp, 'wx');
    fs.writeFileSync(descriptor, content, 'utf-8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;
    fs.renameSync(temp, file);
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function dateStamp(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

function backupBeforeWrite(file: string): void {
  if (!fs.existsSync(file)) return;

  // 上一版备份也走原子替换，避免备份文件本身只写了一半。
  atomicReplace(`${file}.bak`, fs.readFileSync(file, 'utf-8'));

  const backupDir = path.join(path.dirname(file), 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const baseName = path.basename(file, '.json');
  const dailyFile = path.join(backupDir, `${baseName}.${dateStamp()}.json`);
  if (!fs.existsSync(dailyFile)) {
    atomicReplace(dailyFile, fs.readFileSync(file, 'utf-8'));
  }

  const prefix = `${baseName}.`;
  const snapshots = fs.readdirSync(backupDir)
    .filter(name => name.startsWith(prefix) && name.endsWith('.json'))
    .sort()
    .reverse();
  for (const stale of snapshots.slice(RETENTION_DAYS)) {
    fs.unlinkSync(path.join(backupDir, stale));
  }
}

/**
 * 云同步钩子（2026-12-28 接入 MySQL 云库）。
 *
 * 设计：`writeJsonAtomic` 是全项目唯一的写盘入口（11 处写点都经过它），
 * 所以在这里挂一个「写本地 + 异步推云」的钩子，就能全覆盖，
 * **store.ts 的 36 个函数与 69 处调用完全不用改**。
 *
 * 为什么不 await：调用方全是同步函数（`saveUsers(): void`）。
 * 异步推送失败时只记录日志，不影响请求；下次启动会从云库拉最新。
 * 若云端写入持续失败，本地文件仍是权威副本，不会丢数据。
 */
type CloudPush = (collection: string, rows: unknown[]) => void;
let cloudPush: CloudPush | null = null;

/** 注册云同步回调（由 server 启动时注入；未注册则纯本地） */
export function setCloudPush(fn: CloudPush | null): void {
  cloudPush = fn;
}

/** 从文件路径推导集合名：data/users.json → users */
function collectionOf(file: string): string | null {
  const base = path.basename(file);
  if (!base.endsWith('.json')) return null;
  const name = base.slice(0, -'.json'.length);
  // 排除备份/临时/机器状态文件
  if (name.endsWith('.bak') || name.includes('.tmp')) return null;
  if (name === 'usage' || name === 'trial-first-seen') return null;
  // 排除分片文件里的时间戳快照（形如 users.2026-12-28）
  if (/\.\d{4}-\d{2}-\d{2}$/.test(name)) return null;
  return name;
}

export function writeJsonAtomic(file: string, value: unknown): void {
  const serialized = JSON.stringify(value, null, 2);
  if (serialized === undefined) throw new Error(`无法序列化 JSON 数据: ${file}`);
  backupBeforeWrite(file);
  atomicReplace(file, serialized);

  // 本地写成功后，异步推送到云库（不阻塞调用方）
  if (cloudPush && Array.isArray(value)) {
    const name = collectionOf(file);
    if (name) {
      try {
        cloudPush(name, value);
      } catch (e) {
        console.error(`[cloud] 推送集合 ${name} 失败：`, (e as Error).message);
      }
    }
  }
}
