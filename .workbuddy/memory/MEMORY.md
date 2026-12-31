# 观澜 · 项目长期记忆

> 跨会话有效的约定、架构决策与技术基线；流水账见 `YYYY-MM-DD.md`。单条 ≤3 行、同主题合并。
> ★架构权威参考：`docs/架构图.html`（2026-12-31 卡片版全景）；`CODE_WIKI.md` 已明显滞后，勿以其为准。

## 一、定位与中心思想

- **观澜**（`package.json` 名 `trae-project`）=「个人情感辅助 AI」。
- **Self 中心化**：`TA` 是变量，`我` 是常量；`Person` 数据可弃、`Self` 跨关系累积。存疑问「关系结束后它还有价值吗？」
- **道-术投射**：L1 技巧 / L2 策略（术）是 L3 认知 / L4 内核（道）的投影；脱离 L4 谈 L1/L2 = 教小男孩更熟练地讨好。
- **技术总纲**（架构图 §01）：用 LLM 做感知、确定性代码做决策、文件/库做记忆、Self 做中心。第一性约束 = 可解释（必须答得出规则 id 与触发事实），故生成链路末端第 8 步是硬拦截而非可选润色。
- **演进判据**：任何新功能先问「是让『我』更完整，还是只让『对付 TA』更高效？」前者做、后者不做。

## 二、技术形态与存储（★以源码为准）

- **单容器单体**：React SPA (`src/`) + Express API (`api/`) 同仓；Express 托管 `dist/` 与 API，另支持 Vercel Serverless / Capacitor 移动壳。
- **四层职责**：`routes`（薄：校验/鉴权/响应）→ `services`（厚：算法/LLM/领域）→ `Repository`（隔离存储）→ `store`（缓存+落盘）。
- **★混合存储（2026-12-25 业务入库后的真实实现，架构图 §04 全 JSON 描述已过时）**：
  - `data/knowledge.db`：九术/L4 知识（`system_knowledge`/`user_knowledge`/`tactic_alias`/`l4_chapter`），`docs/L4` 为唯一编辑源，`npm run seed:knowledge` 幂等导入。
  - `data/business.db`：**仅 Self 体系**（`selfSqlite.ts`）；`selfRepo` 默认 SQLite，`SELF_STORE=json` 可回滚；`npm run migrate:business` 从 JSON 迁移。
  - **其余仍走 JSON**（`api/data/store.ts` + `writeJsonAtomic`）：全局 `materials/personas/analyses/reviews/feedback/conversations/users/settings`；按用户分片 `persons-{uid}.json`；`personRepo`/`chatRepo` 仍是 File 实现。
  - 高频追加拆独立文件：`self-corpus-{uid}.json`（≤500字/条，超 `MAX_CORPUS_ITEMS` 裁旧）、`self-growth-{uid}.json`（只增不改）。
- **★数据库定位**：存「数据」（名词），不存「逻辑」（动词）；正则、阈值、if-then 属代码或 AI 判断。
- **仓库/数据分工**：代码 → Git；`data/*.json` → Git 同步（发布包永不含数据，靠 `deploy:stash`）；`*.db` 二进制永不进 Git（由 seed/migrate 重建）；`usage.json`/`uploads/` 不进 Git。云库（MySQL）代码就绪但**暂不启用**，填 `MYSQL_*` 即切。

## 三、算法核心

- **八步流水线**（`services/analysis/index.ts`，勿增删）：1 识图 → 2 侧写 → 3 阶段 → 4 IOI/IOD → 5 策略决策 → 6 九术匹配 → 7 话术生成 → 8 内核校验。
  - 1-4、6-7 为 LLM 感知/生成；5 纯确定性；第 4 步混合（LLM 只打标签给证据，评分与 `iodStreak` 由代码算：`netScore = Σioi.weight − Σiod.weight`）。LLM 无权输出净分。
  - 第 8 步硬约束：`checkSelfState`（LLM 主判，参照 `docs/L4` 六关；确定性层仅给可计数事实，无 LLM 时保守兜底）→ `mode='boy'` 触发 `applySelfGate` 改写，**改写失败返回空/blocked，绝不返回原话术**。宁放过不错判、不贴负面标签。
  - ⚠️ 架构图 §6.3「三组正则识别症状」为旧段，症状正则与 `symptom_pattern` 表已删除；核心分界是**事实 vs 判断**，不是 LLM vs 正则。
- **人格路由（2026-12-31）**：选自定义人格时，流水线 3/4/5/6/7 步改走人格知识视角（`tactics.id='persona-knowledge'`），第 5 步规则仍为基线、6/7 步可覆盖但须在 risk 说明；**第 8 步内核校验不变**。选默认 `jiushu` 走原路线。
- **规则引擎**（`rules/engine.ts` + `data/rules.yaml`，热重载）：`evaluate()` 按 priority 首个全命中、`evaluateAll()` 调试 traces、`analyzeCoverage()` 枚举 `(ioiScore, iodScore)` 二维盲区（IOI/IOD 可共存，勿用 `max(0,-net)` 反推）。
- **检索三级降级**：Qdrant cosine top-k (1536d) → `simpleHashEmbedding` → `lexicalSearch`（英文整词 w3 / 中文 bigram w2 / 短查询 w4）；叠加 `quizBoost`（答错 +0.1、答对 −0.05，限 [−0.2,0.5]）。语义分块 600 字 / 80 重叠。
- **九术双形态**：真九术（xmind 一级分支，主体；`rules.yaml` 9 个操作名是附属手法）① `jiu-1..9` 条目供第 6 步窄检索、强制 citation；② persona `knowledgeGraph` 树供 Chat 宽检索（bigram 打分，最多 4 分支+8 叶子）。九术是默认导师人格，不是流程；「九术 vs 八步」旧说法已废弃。
- **LLM 封装**（`analysis/llm.ts`）：`chatJSON`/`visionJSON` 统一正则抽首个 `{...}`、推理模型自适应 maxTokens、截断加倍重试、单请求 90s 超时；失败降级 mock 并上报 `mock:true`。
- **请求级 LLM 凭据**（`llmContext.ts`）：`x-llm-*` 头或账号级 `user.llmConfig` → `AsyncLocalStorage`，无全局可变状态、并发不串号；用户自带 Key 不受试用限制、不走默认 Key 池。
- **Chat 内核觉察**（commit 680e0c4）：文本轮前 `checkSelfStateFromSelfReport`（只留自述条数，不伪造连发/冷淡计数），≥8 字或历史 ≥2 条触发；prompt 级约束，硬拦截只属流水线；done 响应带 `stateCheck`。

## 四、Self 体系与产品边界

- 三段递进：了解自己（主动贴语料/导文件/传截图 + `turns[]` 异步静默采集）→ 模仿自己（`SelfStyleCard` 注入生成，`boundary` 类价值作硬约束）→ 成长自己（`SelfGrowthLog`、价值冲突 `conflicts.ts`）。
- 未建档走 `NEUTRAL_SELF_BASELINE`（不落盘），**冷启动不跳过内核层**。
- **产品边界（必须遵守）**：①镜子照见不审判，不贴负面标签 ②不鼓励操控/打压对方 ③高敏感推断需确认 ④可退出隐私（只看形式不看内容、风格卡与语料一键清空）⑤`SelfValue.category='boundary'` 硬约束 ⑥导师风格严格归导师，`SelfStyleCard` 只染「使用者本人发出的话术候选」⑦★真实人名/手机号/微信号禁止进任何版本库位置，一律 `李xx`/`小A`/`某某`。
- 隐私边界代码强制：推断类价值（`source≠manual`）一律 `pending`，用户确认才生效；Self 路由全挂 `requireAuth`。

## 五、鉴权、人格共享与对话注入

- **三套物理分离**：用户端（用户 JWT，头 `x-auth-token`，`Authorization` 会被网关覆盖；`optionalAuth`/`requireAuth`）· 运营端（后台口令 → admin token）· owner 超管（`role='owner'`，`ownerRole.ts` 实时查表）。❌ 禁止为某模块另造 key/token。
- **passcode 登录三态（2026-12-31 定稿）**：`account-state` 昵称失焦查询 → `new`（群口令+个人口令三件套建 pending）/`needsPin`（群口令必验防占坑、首填即设）/`known`（昵称+个人口令两件套，**免群口令**）。`pinAuth.ts` HMAC-SHA256 + 常量时间校验，4-12 位；群口令仅创建时用一次。
- **人格共享**：共享 = `userId` 为空（所有人可见）；推送/上架 = 复制共享副本（`shared-<uuid>`，`sourceUserId` 记来源），**原人格是私有资产不动**；`dedupeSharedCopies` 展示层去重（不改缓存）。权限口径三处统一：`userId===自己 || !userId || isOwnerUid`（`/thoughts` 列表、文字对话、图片分析）。`api/services/personaShare.ts`；单测只测纯函数，勿走 store 写盘（曾污染真实 `data/personas.json`）。
- **Chat 注入顺序**（`services/chat.ts`）：`systemPrompt → personaContext → selfContext → styleContext（仅候选）→ personContext`。`jiushu` 默认 + 学习资料人格；4 个风格预设前后端已彻底删除；偏好设置页已删（`/settings→/profile`），兴趣话题迁入 Self 页。
- **试用/配额/Key 池**：`usage.ts` + `runtimeConfig.ts`（优先级 后台 > .env > 默认）；`keyPool.ts` 默认 Key 轮换，429/401 冷却 30 分钟自动切换。

## 六、★线上发布

- **唯一活跃**：`guanlan-app.app.workbuddy.host/?sharecode=PC6JWP7PZM` · `wbapp_rg6JAIT4WgjlNWU0EbbTTX`。**必须从公司 `D://MyCode//sisterPrj` 发起**，家里目录被护栏拦截。
- ★发布映射是**客户端本地寄存器**，不随仓库同步；家里发布会新建应用，unpublish 只能由原发布机执行；生产发布只在公司机器，家里 = 开发 + git 同步。
- **配方**：`deploy:stash → deploy（port: 3000，startCmd = npx vite build && SKIP_WEB_BUILD=true npm start）→ deploy:restore`。
  - ★port 对齐铁律：探测端口 = deploy `port` = `start.mjs` 默认（沙箱 linux 3000 / win32 3001）；不等则 60s 超时（commit 2a616cb）。shell env 前缀只对紧跟一条命令生效。
  - ★**stash 期间只 `git add` 代码文件**：`deploy:stash` 移走 `data/` 后 `git add -A` 会把"数据删除"当变更提交（2026-12-31 踩坑）。
  - 护栏 `scripts/deploy-guard.mjs`（全入口，读 `.workbuddy/applications.yaml`，`--allow-any-app` 强过）；沙箱覆盖式同步会残留本地已删文件，`start.mjs` 类型检查非致命（vite 构建为致命门）；返回链接必须含 `PC6JWP7PZM`。
- **版本与备份**：`gen-version.mjs` + `changelog.json` → `public/version.json`（个人中心展示，发布前追加条目）；`GET /api/admin/backup` 流式 tar.gz 打包 `data/*.json + uploads/`。
- **线上账号**：本尊登录 `POST /api/auth/passcode-login` → 头 `x-auth-token`（admin token 在顶层 `token`）；本尊人格 `9d927d21-…`（魅聊顾问 632 节点私有），群友走共享版；合并版 `meiliao_persona_merged.json`。

## 七、技术债与演进

- **T1 高**：JSON 全量同步写、无锁无事务，并发覆盖风险 → 多实例前须单写队列或迁 SQLite/Postgres（WAL）。
- **T2 中**：`POST /persona` 在 `learn.ts` 与 `persona.ts` 重复定义（已路径规避，持续核对）；**T4 中**：persons/self 无长驻缓存；**T5 中**：~180 处裸 `console.*`，日志仅 stdout。
- **T6 部分解决**：12-30 起补 32 个单测（personaShare/pinAuth/selfState 等），规则引擎与 signals 评分待补；**T9 P1**：人格 bigram 字面匹配漏同义，待语义化；**T10 P2**：人格纠错闭环（反馈→反例库→影响生成）。
- **演进六步**：日志层 → 存储一致性 → 测试基线 → 运营端骨架 → 运营操作与审计 → 复盘术层。
- **复盘「道术双层」（预留）**：现只有道层（大纲策略）；术层 = 确定性预扫描 → 逐窗口 LLM 消息级点评（RAG 九术）→ 锚定具体消息，作为「深度复盘」独立动作、移动端卡片流。
- **T3 已解决**：会话持久化 + 三层恢复（单一数据源=服务端）；历史左栏按天分组（桌面展开/移动收起）。**T8**：`CODE_WIKI.md` 滞后，架构图为其替代版参考。

## ★L4 / L5 内容层级与 L4 未到位清单（2026-12-31 用户明确）

- **L4 = 脱单之术（九术/魅男笔记/网聊速成班）**：服务「陌生人 → 推进关系 → 情侣」的追逐阶段，
  八步流水线当前完整对齐的是 L4。
- **L5 = 长期关系（docs/L5/）**：服务「情侣后的维护与升华」——
  三阶段理论（蜜月期/矛盾期/稳定期）、蜜月期危机（安全感·未来模拟·投入）、
  稳定期升维（人生合伙人·共同成长）。**尚未入库、未接入分析链路**。
- **L4 尚未到位（用户 12-31 指出，优先级高于接 L5）**：
  1. **回复不是「帝王人格」**——居高临下/掌控感的基调没立起来；
  2. **舔狗味仍有残留**（P0 反讨好已做但只覆盖图片分析回复）；
  3. **能量平衡 + 心理博弈**这两块最缺（投入对等、推拉节奏、框架博弈）。
  → 待办：L4 补「能量平衡 / 心理博弈」章节与话术训练；L5 资料待蒸馏入库（下一阶段）。

## 八、工作铁律与技术基线

1. **先验证前提再动手**，禁止边写边发现再推翻；外部服务必须先实测。
2. **方案定了不推翻**：调研 → 给方案 → 用户确认 → 执行到底；必须推翻先说明原因并征得同意。
3. **不在即将废弃的方案上投入**——先问「这工作会不会白做」。
4. 类型检查 `npx tsc --noEmit`；生产构建 `npm run build`；开发 `npm run dev`（client 5174 / server 3001）；前端代理 `/api → localhost:3001`。

## 九、文档与外部沉淀

| 资产 | 位置 / 链接 | 用途 |
|---|---|---|
| `docs/架构图.html` | 本地 | ★技术路线与架构全景（卡片版，12-31 更新） |
| `docs/自我模型设计.md` / `docs/SELF-MODEL.md` | 本地 | Self 中心设计、采集机制、八步流水线 |
| `docs/自我提升规划.md` / `docs/SELF-IMPROVEMENT.md` | 本地 | 改造清单 P0-P3 |
| `docs/L4/README.md` + `docs/L4/九术资料库/` | 本地 | L4 内核资料与六关、九术 xmind 与蒸馏原料 | 
| `docs/L5/` | 本地 | **L5 长期关系**（情侣维护/升华）：三阶段理论、蜜月期危机、稳定期升维；3 讲义 docx + 4 PDF + 3 PNG，**待蒸馏入库** |
| 观澜·需求进度表 | `docs.qq.com/sheet/DRkh2Y2F1SkRyU2xN` · FHvcauJDrSlM（BB08J2） | 需求总表 46 条 |
| 观澜·功能全景与优化路线 | `docs.qq.com/aio/DRkxzUkhFTnZpWHpp` · FLsRHENviXzi | 功能总览/待办/已知问题（走 `tencent-docs` skill） |
| 小西（Cici）· app小白助手 | `~/.workbuddy/plugins/marketplaces/my-experts/plugins/qingliang-app-coach/` | 面向非程序员：不推销技术栈，绕不开的概念大白话解释；12 词词典 + 7 类 30 条踩坑 |
