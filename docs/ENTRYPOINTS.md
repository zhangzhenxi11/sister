# 观澜 · 地址与入口总表

> **这是一份"随时可查"的目录**——所有地址、口令、命令集中在此。
> 更新于 2026-12-28。**改配置后请同步更新本文档。**

---

## 一、线上环境（群友用的）

| 项 | 值 |
|---|---|
| **应用地址** | https://guanlan-app.app.workbuddy.host/?sharecode=PC6JWP7PZM |
| **群口令** | `guanlan2026` |
| **登录方式** | 口令 + 昵称 → **提交后等管理员审核** → 通过才能进入 |
| **运营后台** | https://guanlan-app.app.workbuddy.host/admin |
| **管理员口令** | `HSCEZBrtnAt4LEEj` |
| **健康检查** | https://guanlan-app.app.workbuddy.host/api/health?sharecode=PC6JWP7PZM |

**注意**：直接访问 `https://guanlan-app.app.workbuddy.host/`（不带 `?sharecode=`）会被网关拦截，**必须带 sharecode 参数**。

### 线上校验方法

```bash
# 健康检查（应返回 {"success":true,"message":"ok"}）
curl "https://guanlan-app.app.workbuddy.host/api/health?sharecode=PC6JWP7PZM"
```

---

## 二、本地开发环境

| 项 | 值 |
|---|---|
| **前端（Vite）** | http://localhost:5174/ |
| **后端 API** | http://localhost:3001 |
| **后台** | http://localhost:5174/admin |
| **启动命令** | `npm run dev`（前后端并发） |
| **局域网启动** | `npm run dev:lan`（手机同 WiFi 可访问） |

### 本地常用命令

| 命令 | 作用 |
|---|---|
| `npm run dev` | 启动开发（前端 5174 + 后端 3001） |
| `npm run build` | 生产构建（tsc -b && vite build） |
| `npm test` | 跑测试（当前 18 项） |
| `npx tsc --noEmit` | 类型检查（应零报错） |
| `npm run seed:knowledge` | 从 `docs/L4` 重新导入知识库 |
| `npm run seed:knowledge:force` | 强制重建知识库 |
| `npm run migrate:business` | JSON → SQLite 业务数据迁移 |
| `npm start` | 生产启动（含构建 + seed + migrate） |

---

## 三、账号与凭据

| 用途 | 凭据 | 存于 |
|---|---|---|
| 群友登录 | 口令 `guanlan2026` + 自定昵称 | 群内告知 |
| 运营后台 | `HSCEZBrtnAt4LEEj` | `.env` 的 `ADMIN_PASSCODE` |
| 大模型 | 3 把 key（逗号分隔） | `.env` 的 `OPENAI_API_KEY` |
| 签名密钥 | `AUTH_SECRET` | `.env` |

> ⚠️ `.env` 已被 `.gitignore` 忽略，**不会进版本库**。换机器需自己重新配置。

---

## 四、数据存放位置

| 数据 | 位置 | 是否进 git |
|---|---|---|
| 知识库（九术 / L4） | `data/knowledge.db` | ❌（由 `docs/L4` 种子重建） |
| 业务库（用户 / 成长 / 复盘） | `data/business.db` | ❌（运行数据） |
| 用户运行时 JSON | `data/*.json` | ❌ |
| 上传文件 | `uploads/` | ❌ |
| 环境变量 | `.env` | ❌（含密钥） |
| L4 资料（种子源） | `docs/L4/` | ✅ |
| L5 资料 | `docs/L5/` | ✅ |

**原则**：代码走 git，数据走 Docker volume / 本地磁盘。

---

## 五、部署方式

### 沙箱发布（当前线上用的）

```
发布工具上传源码（排除 dist）→ 沙箱内 npm install → npm start
  → start.mjs：构建前端 → seed 知识库 → migrate 业务库 → 起服务
```

**关键点**：构建工具（vite/typescript）必须在 `dependencies`（沙箱只装生产依赖）。

### Docker 部署

```
docker compose up -d   # 见 docker-compose.yml / Dockerfile
```

启动链与 `start.mjs` 一致（seed → migrate → server）。

---

## 六、环境变量清单（.env）

| 变量 | 当前值 | 说明 |
|---|---|---|
| `PORT` | 3001 | 后端端口 |
| `AUTH_MODE` | passcode | 登录模式（passcode = 群口令） |
| `GROUP_PASSCODE` | `guanlan2026` | 群口令（**只改这里**） |
| `ADMIN_PASSCODE` | 已设置 | 后台门禁 |
| `OPENAI_API_KEY` | 3 把（逗号分隔） | 大模型 Key 池 |
| `OPENAI_BASE_URL` | tokenhub.tencentmaas.com/plan/v3 | 模型服务地址 |
| `OPENAI_MODEL` | deepseek-v4.1-flash-1017 | 默认模型 |
| `DAILY_LLM_LIMIT` | 50 | 每日每人上限（**后台可改**） |

### 后台可配（无需改 .env）

| 参数 | 位置 | 说明 |
|---|---|---|
| 基础 Key 试用天数 | 后台「运营参数」 | 优先级：后台 > .env > 默认 |
| 每日 AI 请求上限 | 后台「运营参数」 | 同上 |
| 特色功能试用次数 | 后台「运营参数」 | 同上 |

---

## 七、相关文档索引

| 文档 | 内容 |
|---|---|
| `docs/USER-SOP.md` | 群友使用说明 |
| `docs/ADMIN-GUIDE.md` | 后台操作指南 |
| `docs/RELEASE-CHECKLIST.md` | 发布前检查清单 |
| `docs/DEPLOY-PWA.md` | PWA / 部署说明 |
| `.workbuddy/memory/MEMORY.md` | 项目长期记忆（架构决策） |

---

## 八、常见问题

**Q：群里发的链接打开后直接进主界面，没看到登录页？**
A：浏览器缓存了旧版。用**无痕模式**打开，或清除站点数据。

**Q：群友说"等待审核"是什么意思？**
A：口令正确后需管理员在 `/admin` 批准才能进入。这是防口令转发的机制。

**Q：线上数据能改吗？**
A：线上数据在沙箱内，与本地独立。通过 `/admin` 管理线上用户。

**Q：改了 `.env` 的群口令，要做什么？**
A：重启服务生效，并**同步更新本文档第一节**。
