/**
 * 云库启动引导（MySQL）：把云数据拉进本地 JSON，并注册「写本地 → 推云」钩子。
 *
 * ## 工作流程
 * ```
 * 启动：
 *   ① 若配了 DATABASE_URL → 连通性自检 + 建表
 *   ② 从云库拉取每个集合 → 写到本地 data/*.json（覆盖）
 *      （为什么写本地：store.ts 的缓存是懒加载的，读的是本地文件；
 *        先把云数据落到本地，缓存加载时自然就是云数据）
 *   ③ 注册钩子：之后每次 writeJsonAtomic → 异步推回云
 *
 * 运行：
 *   读 = 本地文件（已被云数据覆盖，等价于读云）
 *   写 = 本地文件 + 异步推云
 * ```
 *
 * ## 为什么这样设计
 * `store.ts` 全是同步函数。改成异步要动 36 个函数 + 69 处调用，风险极高。
 * 「云 → 本地 → 内存」三层镜像，让云库对上层完全透明。
 *
 * ## 冲突处理（当前阶段）
 * 启动时**以云为准**（云数据覆盖本地）。
 * 这是「单一数据源」原则：云是权威，本地只是缓存。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  isCloudEnabled,
  cloudSummary,
  pingCloud,
  cloudLoad,
  cloudSave,
  cloudListCollections,
} from './mysqlStore.js';
import { setCloudPush } from './jsonFile.js';

export interface CloudBootstrapResult {
  enabled: boolean;
  ok: boolean;
  message: string;
  pulled: string[];
  pushed: string[];
}

/**
 * 启动引导。返回结果供日志展示。
 *
 * @param dataDir 本地数据目录（通常是 <cwd>/data）
 * @param preferCloud true=云覆盖本地（默认）；false=本地覆盖云（首次上传）
 */
export async function bootstrapCloud(
  dataDir: string,
  preferCloud = true,
): Promise<CloudBootstrapResult> {
  if (!isCloudEnabled()) {
    return {
      enabled: false,
      ok: true,
      message: '未配置 DATABASE_URL，使用本地存储',
      pulled: [],
      pushed: [],
    };
  }

  const summary = cloudSummary();
  console.log(`[cloud] 检测到云库配置：${summary.backend} @ ${summary.host}`);

  // ① 连通性 + 建表
  const ping = await pingCloud();
  if (!ping.ok) {
    console.error(`[cloud] ❌ 连接失败：${ping.message}`);
    console.error('[cloud] 将退回本地存储（数据仍安全，但不会跨机器同步）');
    return { enabled: true, ok: false, message: ping.message, pulled: [], pushed: [] };
  }
  console.log(`[cloud] ✅ ${ping.message}`);

  const pulled: string[] = [];
  const pushed: string[] = [];

  // ② 同步：云 ⇄ 本地
  const collections = await cloudListCollections();
  const localFiles = fs.existsSync(dataDir)
    ? fs.readdirSync(dataDir).filter((n) => n.endsWith('.json'))
    : [];

  if (preferCloud) {
    // 云 → 本地（云为权威）
    for (const name of collections) {
      try {
        const rows = await cloudLoad(name);
        if (rows === null) continue;
        const file = path.join(dataDir, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify(rows, null, 2), 'utf-8');
        pulled.push(`${name}(${rows.length})`);
      } catch (e) {
        console.warn(`[cloud] 拉取 ${name} 失败：`, (e as Error).message);
      }
    }
    // 本地有、云端没有的集合 → 首次上传（避免本地数据被忽略）
    for (const f of localFiles) {
      const name = f.replace(/\.json$/, '');
      if (collections.includes(name)) continue;
      if (name === 'usage' || name === 'trial-first-seen') continue;
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf-8'));
        if (!Array.isArray(raw) || raw.length === 0) continue;
        await cloudSave(name, raw);
        pushed.push(`${name}(${raw.length})`);
      } catch { /* ignore */ }
    }
  } else {
    // 本地 → 云（首次迁移模式）
    for (const f of localFiles) {
      const name = f.replace(/\.json$/, '');
      if (name === 'usage' || name === 'trial-first-seen') continue;
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf-8'));
        if (!Array.isArray(raw) || raw.length === 0) continue;
        await cloudSave(name, raw);
        pushed.push(`${name}(${raw.length})`);
      } catch { /* ignore */ }
    }
  }

  // ③ 注册写回钩子（之后所有 writeJsonAtomic 自动推云）
  let pending = 0;
  setCloudPush((name, rows) => {
    pending += 1;
    void cloudSave(name, rows)
      .catch((e) => console.error(`[cloud] 推送 ${name} 失败：`, (e as Error).message))
      .finally(() => {
        pending -= 1;
      });
  });

  const msg = `云库已启用｜拉取 ${pulled.length} 个集合｜上传 ${pushed.length} 个集合`;
  console.log(`[cloud] ✅ ${msg}`);
  if (pulled.length) console.log(`[cloud]   拉取: ${pulled.join(', ')}`);
  if (pushed.length) console.log(`[cloud]   上传: ${pushed.join(', ')}`);

  return { enabled: true, ok: true, message: msg, pulled, pushed };
}
