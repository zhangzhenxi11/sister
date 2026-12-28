# 云端数据源接入（两台机器共享同一份数据）

> **目标**：解决「数据只在一台机器」的问题 —— 公司电脑和家里电脑连**同一份云端数据**。
> 状态：**已备好适配层，等连接串即可启用**。

---

## 一、为什么需要

现状：

```
公司电脑                        家里电脑
data/business.db（各自独立）      data/business.db（各自独立）
        ↑                                ↑
   互不相通 —— 在 A 机注册的用户，B 机看不到
```

目标：

```
公司电脑 ─┐
          ├──→ 云端数据库（唯一数据源）
家里电脑 ─┘
```

---

## 二、推荐：Turso（libSQL）

**为什么选它**：
- **SQLite 兼容** → 现有表结构几乎不用改
- 免费额度充足（500 个库、9GB 存储）
- 全球边缘节点，国内访问尚可

### 步骤

**1. 注册**（你来做，约 3 分钟）

- 打开 https://turso.tech
- 用 GitHub 账号登录（免费）
- 创建数据库：`turso db create guanlan`
- 拿连接信息：
  ```bash
  turso db show guanlan --url          # 得到 libsql://xxx.turso.io
  turso db tokens create guanlan       # 得到 token
  ```

**2. 填进 `.env`**（两台机器都填同一份）

```bash
DATABASE_URL=libsql://guanlan-xxx.turso.io
DATABASE_AUTH_TOKEN=eyJhbGciOi...
```

**3. 装驱动**（我来做，或你自己跑）

```bash
npm install @libsql/client
```

**4. 数据迁移**（我来做）

把本地 `data/*.json` 推到云端，之后两台机器读写云端。

---

## 三、备选：Neon（Postgres）

**优点**：功能强、生态好
**缺点**：需要改驱动（`pg`）、SQL 语法差异

连接串形如：
```
DATABASE_URL=postgresql://user:pass@ep-xxx.neon.tech/neondb
```

---

## 四、当前阶段能做什么（不改代码）

在装驱动前，可以用**「本地为主 + 云备份」**过渡：

| 场景 | 做法 |
|---|---|
| 想在家里看公司的数据 | `npm run backup:data` 导出 → 拷到家里 → `--restore` |
| 想定期同步 | 手动，或加计划任务 |

**这不能替代真正的云数据源**，但能缓解「完全不通」的问题。

---

## 五、适配层已就绪的位置

| 文件 | 作用 |
|---|---|
| `api/data/cloudStore.ts` | 云配置解析（`DATABASE_URL`）+ 集合读写抽象 |
| `resolveCloudConfig()` | 判断走本地还是云 |
| `cloudSummary()` | 供日志/后台展示云状态 |

**设计要点**：`store.ts` 的 36 个函数、69 处调用**完全不用改** ——
因为现有实现是「全量加载到内存 → 改完整体写回」，
只要把「加载」和「写回」两个动作换成云端即可。

---

## 六、为什么不能直接用 WorkBuddy 云服务

WorkBuddy 的 cloud-service 是**前端 SDK 直连**模式（浏览器 / 小程序用），
提供的是 `publishableKey` + `endpoint`，**不提供标准数据库连接串**。

你的项目是 **Node.js 后端**，需要的是 `postgres://` 或 `libsql://` 这类连接串，
所以必须用 Turso / Neon 这类**标准数据库服务**。

---

## 七、启用后的效果

| 项 | 之前 | 之后 |
|---|---|---|
| 用户注册 | 只在该机器 | **两台机器都能看到** |
| 聊天记录 | 各自独立 | **共享** |
| 发布是否会丢数据 | 会（覆盖本地 data） | **不会**（数据在云，与发布无关） |
| `deploy:go` 脚本 | 必须用 | 可不用（数据不在本地） |

---

## 八、需要你做的

**只需一件事**：去 https://turso.tech 注册并创建数据库，把两行配置发我：

```
DATABASE_URL=libsql://...
DATABASE_AUTH_TOKEN=...
```

我拿到后：装驱动 → 改适配层 → 迁移数据 → 验证两台机器互通。
