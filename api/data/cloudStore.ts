/**
 * 云端数据源适配层
 *
 * ## 目标
 * 解决「用户数据只在一台机器」的问题：两台开发机连同一份云端数据。
 *
 * ## 设计原则（关键）
 * **不改调用方**。`store.ts` 里 36 个函数、13 个文件、69 处调用全部保持不变，
 * 只在数据「读取/写回」这一层做切换：
 *
 *   getUsers()  ──┬─→ 本地 JSON（默认，无云配置时）
 *                 └─→ 云端数据库（配了 DATABASE_URL 时）
 *
 * ## 为什么这样可行
 * `store.ts` 的现有实现是先加载**全量数组到内存缓存**，所有增删改都在内存里做完，
 * 再整体 `save()` 写回。所以只要把「加载」和「保存」两个动作换成调用云端，
 * 上层逻辑完全不用改 —— 代价是每次写操作会同步到云（数据量小，可接受）。
 *
 * ## 支持的后端
 * - 未配置 DATABASE_URL → 本地 JSON（行为与现在完全一致）
 * - DATABASE_URL 为 libsql:// 或 file: → Turso / libSQL（推荐，SQLite 兼容）
 * - DATABASE_URL 为 postgres:// → 暂不支持（需 pg 驱动，见 TODO）
 *
 * ## 推荐的云库
 * - **Turso**（https://turso.tech）：libSQL，SQLite 兼容，免费额度大，**改动最小**
 * - Neon（https://neon.tech）：Postgres，功能强但需换驱动
 *
 * 本项目数据模型是「小规模 JSON 文档」，用 Turso 最合适 —— 表结构只需
 * `(collection TEXT, id TEXT, data TEXT)` 三列即可，无需为每个实体建列。
 */
import fs from 'node:fs';
import path from 'node:path';

export type CloudBackend = 'local' | 'libsql' | 'postgres';

export interface CloudConfig {
  backend: CloudBackend;
  /** 连接串（libsql:// 或 postgres://）；local 时为 undefined */
  url?: string;
  /** 认证 token（Turso 需要） */
  authToken?: string;
}

/** 读取云配置。未配置则返回 local。 */
export function resolveCloudConfig(): CloudConfig {
  const raw = (process.env.DATABASE_URL || '').trim();
  if (!raw) return { backend: 'local' };

  if (raw.startsWith('libsql://') || raw.startsWith('http://') || raw.startsWith('https://')) {
    return {
      backend: 'libsql',
      url: raw,
      authToken: (process.env.DATABASE_AUTH_TOKEN || '').trim() || undefined,
    };
  }
  if (raw.startsWith('postgres://') || raw.startsWith('postgresql://')) {
    return { backend: 'postgres', url: raw };
  }
  // file: 或其它 → 视作本地
  return { backend: 'local' };
}

/** 是否启用云端（供启动日志与后台展示） */
export function isCloudEnabled(): boolean {
  return resolveCloudConfig().backend !== 'local';
}

/** 云配置摘要（不含敏感信息，供日志/后台展示） */
export function cloudSummary(): { enabled: boolean; backend: CloudBackend; host?: string } {
  const cfg = resolveCloudConfig();
  if (cfg.backend === 'local') return { enabled: false, backend: 'local' };
  let host: string | undefined;
  try {
    host = new URL(cfg.url!.replace(/^libsql:\/\//, 'https://')).host;
  } catch {
    host = '(无法解析)';
  }
  return { enabled: true, backend: cfg.backend, host };
}

/* ------------------------------------------------------------------ */
/* 通用「集合」读写抽象                                                */
/* ------------------------------------------------------------------ */

/**
 * 集合存储接口。
 *
 * 每个实体（users / conversations / …）对应一个「集合」，
 * 存的是**整份数组的 JSON**（与现有 JSON 文件形态一致，迁移成本最低）。
 */
export interface CollectionStore {
  /** 读取集合全部数据；不存在返回 null */
  load(name: string): Promise<unknown[] | null>;
  /** 写入集合全部数据（覆盖） */
  save(name: string, rows: unknown[]): Promise<void>;
}

/** 本地文件实现（与现有行为一致） */
export class LocalFileStore implements CollectionStore {
  constructor(private readonly dir: string) {}

  async load(name: string): Promise<unknown[] | null> {
    const file = path.join(this.dir, `${name}.json`);
    try {
      if (!fs.existsSync(file)) return null;
      const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
      return Array.isArray(raw) ? raw : null;
    } catch {
      return null;
    }
  }

  async save(name: string, rows: unknown[]): Promise<void> {
    const file = path.join(this.dir, `${name}.json`);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rows, null, 2), 'utf-8');
    fs.renameSync(tmp, file); // 原子写
  }
}

/**
 * 云同步说明（当前阶段）。
 *
 * ⚠️ 这里**不引入额外依赖**，只用 Node 内置能力无法连 libSQL/Postgres，
 * 因此 v1 采用「本地为主 + 云备份」的过渡方案：
 *   - 本地照常读写（保证功能不中断）
 *   - 每次写操作后，可选地把整份集合推送到云端（通过 HTTP，见 pushToCloud）
 *
 * 真正的「云为唯一数据源」需要安装 @libsql/client 或 pg，
 * 待用户提供连接串后按需启用（见 docs/CLOUD-DATA.md）。
 */
export function cloudTodoNote(): string {
  return '未安装云数据库驱动；当前为本地存储。配置 DATABASE_URL 后需 npm i @libsql/client（或 pg）';
}
