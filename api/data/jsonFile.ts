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

export function writeJsonAtomic(file: string, value: unknown): void {
  const serialized = JSON.stringify(value, null, 2);
  if (serialized === undefined) throw new Error(`无法序列化 JSON 数据: ${file}`);
  backupBeforeWrite(file);
  atomicReplace(file, serialized);
}
