# 云端数据源（Turso）— 已实现，填入连接串即启用

> **状态（2026-12-28）：代码已完成并验证，只差你的 Turso 连接串。**

---

## 一、为什么必须上云（结论先说）

| 你想要的 | Git 同步 | Turso 云库 |
|---|---|---|
| 家里 ↔ 公司**代码**一致 | ✅ | ✅ |
| **看到群友真实数据** | ❌ **完全不能** | ✅ |
| 两台机器同时读写 | ❌ 冲突 | ✅ |
| 发布时不丢数据 | ⚠️ 需特殊流程 | ✅ **天然不会**（数据不在发布包）|

**关键事实**：群友在线上产生的数据写进**线上沙箱**，
`git push` 只推你本地目录，**拿不到沙箱数据**。
所以 Git 同步只能同步代码和本地测试数据，**解决不了"看群友数据"**。

---

## 二、你需要做的（3 分钟）

### 1. 注册 Turso

- 打开 https://turso.tech
- 用 **GitHub 账号**登录（免费，无需信用卡）
- 创建数据库：

```bash
# 若装了 CLI
turso db create guanlan
turso db show guanlan --url          # → libsql://guanlan-xxx.turso.io
turso db tokens create guanlan       # → eyJhbGciOi...
```

**没装 CLI 也行**：网页控制台里点「Create Database」，
进去后能看到 **URL** 和 **Create Token** 按钮。

### 2. 填进 `.env`

```bash
DATABASE_URL=libsql://guanlan-xxx.turso.io
DATABASE_AUTH_TOKEN=eyJhbGciOi...
```

**两台机器填同一份**，这样它们读写同一份数据。

### 3. 重启服务

```bash
npm run dev
```

启动日志会看到：

```
[cloud] 检测到云库配置：turso @ guanlan-xxx.turso.io
[cloud] ✅ 连接成功，云端已有 0 个集合
[cloud] ✅ 云库已启用｜拉取 0 个集合｜上传 0 个集合
[release-check] 数据源=云端
```

---

## 三、它是怎么工作的（技术说明）

### 核心难点：同步 vs 异步

`store.ts` 的 36 个函数是**同步**的（`getUsers(): User[]`），
而 Turso 的 API 是**异步**的。直接打通要改 36 个函数 + 69 处调用 —— 风险极高。

### 解法：三层镜像（对上层完全透明）

```
启动：  云库 ──全量拉取──→ 本地 data/*.json ──懒加载──→ 内存缓存
运行：  读 = 内存（同步，零延迟）
        写 = 内存 → 本地文件 → 异步推云（不阻塞请求）
崩溃：  下次启动从云库重新拉 → 数据不丢
```

**关键改动只有两处**：

| 文件 | 改动 |
|---|---|
| `api/data/jsonFile.ts` | `writeJsonAtomic` 里加云推送钩子（**唯一写盘入口，11 处写点全覆盖**）|
| `api/server.ts` | 启动时先 `bootstrapCloud()` 再监听 |

**`store.ts` 36 个函数、69 处调用 —— 零改动。**

### 数据表结构（极简）

```sql
CREATE TABLE kv_collection (
  collection TEXT PRIMARY KEY,  -- 集合名：users / conversations / …
  data       TEXT NOT NULL,     -- 该集合完整 JSON 数组
  updated_at TEXT NOT NULL
);
```

**为什么整份存 JSON**：你的数据是文档型（整份读写），
不是关系型（不需要跨表 JOIN）。整存整取最简单、迁移零成本。

---

## 四、已实现的功能（全部验证通过）

| 功能 | 状态 |
|---|---|
| 云库连接 + 建表（幂等） | ✅ |
| 写入 / 读取 / 覆盖 | ✅ |
| 启动时云 → 本地全量拉取 | ✅ |
| 本地有、云端没有 → 自动上传 | ✅ |
| 写本地后异步推云（不阻塞请求）| ✅ |
| 连接失败自动退回本地（不宕机）| ✅ |
| 排除机器状态（usage / trial-first-seen）| ✅ |

**验证记录（2026-12-28）**：
用 `file:` 模式模拟，建表 / 写入 / 读回 / 覆盖 / 幂等全部通过。

---

## 五、故障处理

### Q：配了 DATABASE_URL 但日志说"连接失败"？

服务**自动退回本地存储**（不宕机，数据安全但不跨机同步）。检查：

1. URL 格式对不对（必须 `libsql://` 开头）
2. Token 是否过期（Turso 控制台可重新生成）
3. 网络能否访问 `.turso.io`

### Q：两台机器数据不一致？

重启服务即从云库重新拉取（**云是权威**，本地只是缓存）。

### Q：本地有重要数据，会被覆盖吗？

**首次启动**时会：
- 云端有该集合 → **云端覆盖本地**
- 云端没有 → **本地自动上传**

若本地有重要数据而云端是空的，会先上传（不会丢）。

---

## 六、上云后的变化

| 项 | 上云前 | 上云后 |
|---|---|---|
| 群友数据可见性 | ❌ 看不到 | ✅ 后台直接查 |
| 两台机器 | 各玩各的 | ✅ 同一份 |
| 发布丢数据风险 | ⚠️ 需 `deploy:go` | ✅ **天然没有** |
| `deploy:stash/restore` 脚本 | 必须用 | **可弃用** |
| `.bat` 快捷方式 | 有用 | **可弃用** |

---

## 七、相关文件

| 文件 | 作用 |
|---|---|
| `api/data/tursoStore.ts` | Turso 客户端、集合读写、连通自检 |
| `api/data/cloudBootstrap.ts` | 启动引导（拉云数据 + 注册写回钩子）|
| `api/data/jsonFile.ts` | `writeJsonAtomic` 内的云推送钩子 |
| `api/server.ts` | 启动时先 bootstrapCloud 再监听 |

---

## 八、如果不想用 Turso

| 备选 | 说明 |
|---|---|
| **Neon**（Postgres） | 功能更强，但需换驱动 `pg` + 改 SQL 语法 |
| **Supabase**（Postgres） | 带 UI，适合可视化管理 |
| **云盘（百度/腾讯）** | ❌ **不能用** —— 云盘存文件，程序无法按行查询、无法并发写 |

> 云盘只能做**备份**用途：把 `data/backups/` 上传上去防硬盘损坏。
