# 观澜项目优化实施计划

> 状态：待审核，仅供评审；本文不代表已授权修改业务代码。  
> 依据：当前 `src/`、`api/`、`docker-compose.yml`、`.env.example` 与现有文档。  
> 目标：在不破坏截图分析、人物对话、多模态学习和规则实验台的前提下，统一领域模型，完成生产化存储与任务改造，并建立可持续维护的测试和文档体系。

---

## 1. 背景与问题界定

当前项目已经具备完整业务闭环，核心分析流水线与规则引擎应保留，不做推倒重写。主要问题集中在基础设施和历史模型并存：

1. **领域模型并存**
   - `Person` 表示用户正在咨询的现实人物，包含画像、关系阶段、信号与互动统计。
   - `Persona` 表示由学习资料构建的 AI 人格，包含系统提示词、知识节点和关联资料。
   - `Tutor` 表示顾问回复风格，目前主要是前端预设。
   - `/api/chat/persons`、`/api/learn/persona`、兼容版 `/api/chat/chat` 等入口并存，职责边界不够直观。
   - 前端直接引用后端内部类型，例如 `AnalysisResult`，API 合约与服务实现耦合。

2. **持久化仍偏单机原型**
   - 用户、资料、人格、分析、反馈、会话等使用 JSON 文件和进程内缓存。
   - 人物和会话已有 Repository 抽象，但其他模块仍直接依赖 `api/data/store.ts`。
   - 多处同步读写会阻塞 Node.js 事件循环；多实例部署时缓存和文件状态不一致。
   - 上传文件依赖本地 `uploads/`，不适合多实例、容器重建和统一生命周期管理。
   - Qdrant 是检索索引，不应承担业务事实数据的唯一来源。

3. **长任务在请求内执行**
   - 资料提取、OCR、Whisper、视频处理、Embedding 和索引仍与上传/重处理请求耦合。
   - 状态、重试、幂等、真实进度和进程重启恢复需要统一设计。
   - 后台任务不能直接依赖仅存在于 HTTP 请求上下文中的大模型配置。

4. **多用户边界需要成为强制约束**
   - 当前同时存在匿名数据、按用户隔离的数据和全局数组查询。
   - 迁移数据库前必须统一 `userId` 所有权、查询条件和删除语义，避免把历史隔离问题带入新存储。
   - 用户自定义 LLM Key 需要加密存储、掩码返回和日志脱敏。

5. **测试与文档不足**
   - 当前未发现自动化测试文件，`package.json` 也没有统一测试脚本。
   - `CODE_WIKI.md` 是历史快照，部分描述已与当前源码不一致。
   - 架构、API、数据迁移、后台任务和灾备文档需要随实现同步更新。

---

## 2. 优化目标与非目标

### 2.1 目标

- 明确 `Person / Persona / Tutor / Conversation / Material / Analysis` 的职责和关系。
- 保留现有七步分析流水线、确定性规则引擎、RAG 溯源和前端主要交互。
- 建立统一 Repository/Service 边界，业务逻辑不再直接操作 JSON 文件。
- 使用 PostgreSQL 保存业务事实数据，对象存储保存文件，Qdrant 保存可重建索引。
- 将耗时处理迁移为可重试、可观测、可恢复的异步任务。
- 所有用户数据查询默认带所有权条件，匿名能力有明确且独立的策略。
- 建立单元测试、仓储契约测试、API 集成测试、迁移验证和关键 E2E 测试。
- 文档与代码同步，旧接口有明确兼容期和退出标准。

### 2.2 非目标

- 不重写 React 页面，不重新设计 UI。
- 不调整既有 IOI/IOD 业务规则和提示词效果，不为“优化”改变策略结论。
- 不引入微服务拆分；仍保持单体 API + Worker 的部署形态。
- 不在第一阶段建设复杂权限系统、组织/团队、多租户 SaaS 计费。
- 不在同一阶段替换前端框架、状态管理或向量数据库。
- 不在缺乏真实指标时承诺大模型调用延迟或识别准确率提升。

---

## 3. 目标架构

```text
React SPA
   │ HTTPS / REST / SSE
   ▼
Express API（无本地业务状态）
   ├─ Domain Services
   │    ├─ AnalysisService       七步分析编排
   │    ├─ ConversationService   人物上下文与顾问对话
   │    ├─ LearningService       资料、人格、增量学习
   │    └─ RuleService           规则评估、仿真与反馈统计
   ├─ Repositories ──────────────► PostgreSQL（唯一业务事实源）
   ├─ ObjectStorage ─────────────► S3 兼容对象存储
   ├─ JobProducer ───────────────► Redis / BullMQ
   └─ VectorIndex ───────────────► Qdrant（可删除、可重建）
                                      ▲
Worker ────────────────────────────────┘
   ├─ material.process
   ├─ material.reindex
   ├─ persona.learn
   └─ material.cleanup
```

### 3.1 原则

1. **数据库是事实源，Qdrant 是派生数据**：向量丢失时可从 PostgreSQL 和对象存储重建。
2. **API 与 Worker 共享领域服务，不共享进程内缓存**。
3. **写操作使用事务和所有权条件**，避免“先按 ID 查出、再静默越权修改”。
4. **所有长任务幂等**，同一任务重复投递不会产生重复资料、重复知识节点或重复向量。
5. **先兼容再删除**，旧 API 只有在前端切换、观测期结束且调用量归零后才能移除。

---

## 4. 领域模型统一方案

### 4.1 概念定义

| 概念 | 唯一定义 | 关键关系 |
|---|---|---|
| `User` | 登录账号 | 拥有人物、资料、人格、会话、分析和反馈 |
| `Person` | 用户咨询的现实人物档案 | 属于一个用户；可关联多个会话和分析 |
| `Persona` | 从资料学习得到的 AI 人格 | 属于一个用户；通过关联表绑定多份资料 |
| `Tutor` | 顾问表达风格，不是知识人格 | 第一阶段保留预设枚举；持久化到会话设置即可 |
| `Conversation` | 一次持续顾问对话 | 必须属于用户；可选关联 `Person` 和 `Persona` |
| `Material` | 一份学习资料及其处理状态 | 属于用户；可属于学习单元；关联多个分块 |
| `MaterialChunk` | 资料的可检索分块 | 属于资料；向量点保存其稳定 ID |
| `KnowledgeNode` | 人格从资料中提炼的知识 | 属于人格；可溯源到资料/分块 |
| `Analysis` | 一次七步分析的结构化快照 | 属于用户；可选关联人物；记录规则版本 |
| `AnalysisFeedback` | 对某条候选话术的反馈 | 属于用户、分析和候选序号 |

### 4.2 命名策略

- **暂不强制把 `Person` 改名为 `Contact`**。保留现有前端和 API 词汇，降低迁移风险；通过类型注释和文档明确它是“现实人物”。
- **保留 `Persona`**，统一称为“学习人格”，禁止再用它表示现实人物。
- **保留 `Tutor` 为轻量风格配置**，不为其复制知识图谱、RAG 或人物画像能力。
- `persona.materialIds` 逐步迁移为 `persona_materials` 关联表，避免数组外键无法约束和审计。
- `AnalysisResult` 保持分析结果 DTO 名称；数据库实体使用 `Analysis`，避免把持久化模型与完整 LLM 输出混为一体。

### 4.3 服务与路由边界

建议逐步整理为以下领域服务，而不是继续把所有逻辑堆入路由：

```text
api/
├─ domain/                 领域类型与输入输出 DTO
├─ services/
│  ├─ analysis/            保留现有流水线
│  ├─ conversations/       对话编排、人物上下文
│  ├─ learning/            资料处理、学习、人格构建
│  └─ rules/               保留现有规则引擎
├─ repositories/           Repository 接口
├─ infrastructure/
│  ├─ prisma/              PostgreSQL Repository
│  ├─ storage/             ObjectStorage 实现
│  └─ queue/               任务生产者
└─ routes/                 参数校验、鉴权、响应，不承载业务流程
```

目标路由如下；旧路由暂存为兼容适配器：

| 目标能力 | 推荐主入口 | 旧入口处理 |
|---|---|---|
| 人物档案 | `/api/persons` | `/api/chat/persons` 保留并标记废弃 |
| 顾问会话 | `/api/conversations` | `/api/chat/agent/conversations` 保留 |
| 顾问消息 | `/api/chat/agent/chat*` 暂保留 | 不在本期为追求整齐而改 SSE 协议 |
| 学习人格 | `/api/personas` | `/api/learn/persona*` 保留 |
| 学习资料 | `/api/materials` | `/api/learn/materials` 保留 |
| 截图分析 | `/api/analyze*` | 保持现有主入口 |
| 旧通用聊天 | 不新增功能 | `/api/chat/chat` 文档标记 legacy |

> 路由迁移只改变对外组织方式，不改变七步分析和规则决策行为。若评审希望缩小范围，可将“新 canonical 路由”延后，先完成内部 Service/Repository 统一。

### 4.4 API 合约

- 新增顶层 `shared/contracts/`，通过 `tsconfig` 路径别名供前后端引用。
- 第一批只迁移 `AnalysisResult`、`Person`、`Persona`、`Conversation`、`Material` 的公开 DTO。
- DTO 不包含服务端内部字段，例如文件绝对路径、LLM Key、任务内部错误堆栈。
- 路由边界增加输入校验；LLM 的非可信结构化输出继续经过 normalize，不直接把数据库类型当作校验器。
- API 日期统一 ISO 8601 字符串，数据库内部使用带时区时间。

---

## 5. 分阶段实施计划

## Phase 0：行为基线、数据隔离与测试护栏

**建议优先级：P0；预计 2～3 人日。**

### 工作项

1. 盘点现有路由、数据文件、匿名/登录行为、文件生命周期和兼容接口，形成基线清单。
2. 引入 Vitest；API 集成测试使用 Supertest，前端关键流程测试可在后续加入 Playwright。
3. 为以下纯逻辑补单元测试：
   - 规则优先级、空规则、条件比较、覆盖率与仿真；
   - IOI/IOD 评分和 `iodStreak`；
   - 分析结果 normalize、引用补齐、异常降级；
   - chunk、测验评分、冲突候选、知识权重变化。
4. 为 `PersonRepository`、`ConversationRepository` 建立契约测试，未来同一套测试同时运行 File 与 PostgreSQL 实现。
5. 修复并验证所有权约束：
   - 每个业务表/文件记录明确 `userId`；
   - `get/update/delete/feedback` 使用 `id + userId`；
   - 列表不返回其他用户或来源不明的数据；
   - 对匿名数据制定“隔离、禁止跨匿名会话读取”的策略，不默认归入公共账号。
6. 增加 LLM Key、手机号、聊天原文、token 的日志脱敏检查。
7. 在迁移前完成一次数据备份和恢复演练。

### 验收条件

- 核心规则与分析纯函数有自动化回归测试，迁移前后结果一致。
- 跨用户读取、修改、删除测试全部返回 404 或统一的无权限响应，不泄露资源是否存在。
- 重启后现有 File 实现行为不变。
- 生成《数据迁移基线》：各实体数量、匿名记录数量、缺 `userId` 数量、孤儿关联数量、文件缺失数量。

---

## Phase 1：统一领域模型和内部服务边界

**建议优先级：P0；预计 3～5 人日。依赖 Phase 0。**

### 工作项

1. 按第 4 节落地公开 DTO，移除前端对 `api/services/**` 内部类型的直接依赖。
2. 把 `chat.ts` 中的人物、会话、截图分析、RAG、回复保存逻辑拆为应用服务；路由只处理 HTTP。
3. 把 `learn.ts` / `persona.ts` 中人格创建、增量学习、资料绑定和反馈调权逻辑拆为服务。
4. 为 Material、Persona、Analysis、Feedback、User 增加 Repository 接口，先用现有 JSON 实现适配，确保本阶段不改变存储。
5. 统一 `personaId + userId`、`personId + userId`、`conversationId + userId` 的关联验证。
6. 明确兼容路由只做转发，不允许新旧两套业务逻辑继续分叉。
7. 保持 `Tutor` 为风格预设；会话保存其 ID，后端映射为受控提示词配置。

### 验收条件

- 前端仍可使用现有路径完成人物、对话、学习和分析流程。
- 路由层不再直接调用 JSON 文件存取函数。
- 同一用例只有一套实现，新旧入口调用相同 Service。
- `Person`、`Persona`、`Tutor` 在类型、文档和 UI 文案中不再混用。
- TypeScript、lint、单元测试和关键 API 集成测试通过。

---

## Phase 2：PostgreSQL 持久化与数据迁移

**建议优先级：P1；预计 4～7 人日。依赖 Phase 1。**

### 5.1 推荐选型

- PostgreSQL 16+
- Prisma：Schema、迁移和类型生成
- 保留现有 Repository 接口，以 Prisma 实现替换 File 实现
- 开发环境使用 Docker Compose；生产优先云数据库，单服务器小规模部署可暂用 Compose PostgreSQL

### 5.2 首批数据表

```text
users
persons
personas
conversations
messages
materials
material_groups
material_chunks
persona_materials
knowledge_nodes
analyses
analysis_feedback
jobs
schema_migrations（由迁移工具维护）
```

设计要求：

- 主键继续使用 UUID；向量点 payload 保存 `materialId + chunkId`，不以数组下标作为永久身份。
- 所有用户业务表包含 `user_id`，常用查询建立 `(user_id, updated_at)`、`(user_id, id)` 等索引。
- 外键明确 `onDelete`：会话消息级联删除；分析反馈随分析删除；资料与人格关联按业务决定限制或级联。
- JSONB 只保存天然动态的分析快照、规则原因、模型元数据；需要查询和约束的字段必须列化。
- 会话 append、分析保存与画像回写、人格资料绑定等多步写操作使用事务。
- 用户 LLM Key 使用独立加密字段，禁止明文落库；返回时只给掩码和“是否已配置”。

### 5.3 迁移步骤

1. 编写 Prisma Schema 和初始 migration，在测试环境从空库启动。
2. 编写一次性 `scripts/migrate-json-to-postgres.ts`：
   - 输入指定数据目录和数据库；
   - 支持 dry-run；
   - 输出逐表成功、跳过、冲突、孤儿记录报告；
   - 使用固定 UUID 保持原有关联；
   - 可重复执行，按来源 ID 幂等 upsert。
3. 对历史缺 `userId` 的数据不猜测归属：进入隔离导入表或标记为待处理，由管理员决定迁移/归档/删除。
4. 在维护窗口执行：停止写入 → 备份 JSON → dry-run → 正式导入 → 校验 → 切换 `DATA_BACKEND=postgres`。
5. 切换后运行只读巡检和关键业务冒烟测试；JSON 备份只读保留，不立即删除。

### 5.4 回滚

- 切换前失败：不修改原 JSON，直接终止发布。
- 切换后短时间失败：停止新写入，导出 PostgreSQL 增量或恢复切换点备份，再切回 File。
- 不允许在无增量处理方案时直接切回旧 JSON，否则会丢失切换后的新数据。
- PostgreSQL 稳定运行一个评审周期后，才可删除 File 写实现；备份仍按保留策略保存。

### 验收条件

- 迁移前后实体数量、关键关联、抽样内容哈希一致；异常记录有清单而非静默丢弃。
- 同一迁移脚本重复执行不产生重复数据。
- API 与 Worker 重启后数据完整，多实例看到同一状态。
- 同一 Repository 契约测试在 PostgreSQL 实现上全部通过。
- 常规元数据 API 不再同步读写整份 JSON 文件。

---

## Phase 3：对象存储与异步任务

**建议优先级：P1；预计 5～8 人日。可与 Phase 2 后半段部分并行，但正式切换依赖数据库任务表。**

### 5.5 对象存储

- 定义 `ObjectStorage` 接口：`put / getSignedUrl / delete / exists`。
- 提供 Local 实现用于开发，S3 兼容实现用于生产；业务只保存 `storageKey`，不保存服务器绝对路径。
- Key 采用 `users/{userId}/materials/{materialId}/{uuid}.{ext}`，不使用原始文件名作为路径。
- 上传初期仍由 API 接收文件后写入对象存储，降低前端改动；稳定后再评估预签名直传。
- 删除资料采用“数据库软删除/待清理 → 删除向量 → 删除对象 → 完成删除”的可恢复流程。
- 聊天截图继续遵循“仅当轮内存使用、不落库”的现有产品约束，并为测试增加断言。

### 5.6 异步任务

推荐 Redis + BullMQ，PostgreSQL `jobs` 表保存面向用户的任务状态，Redis 不作为业务状态唯一来源。

| 任务 | 幂等键示例 | 失败策略 |
|---|---|---|
| `material.process` | `materialId + sourceHash` | 有界指数退避；最终失败记录可读原因 |
| `material.reindex` | `materialId + indexVersion` | 可重试；允许全量重建 |
| `persona.learn` | `personaId + materialIds 哈希` | 不重复追加知识节点和关联 |
| `material.cleanup` | `materialId + deleteRevision` | 可重复执行，忽略已不存在对象 |

统一状态：

```text
queued → running → succeeded
                 → retrying → running
                 → failed
                 → cancelled（仅支持安全取消点）
```

工作项：

1. 上传接口完成权限、文件和配额校验后创建资料与任务，返回 `202 + materialId + jobId`。
2. Worker 执行内容提取、分块、Embedding 和索引，按真实阶段更新进度，不再使用前端定时器伪造进度。
3. 前端第一阶段轮询任务状态；已有 SSE 可复用时再增加进度推送，不同时维护两套进度协议。
4. 每次任务保存所需模型配置的安全引用或快照，不直接读取已经结束的 HTTP 请求上下文。
5. 设置单任务超时、重试上限、并发数、锁续期和 stalled job 恢复；OCR/视频任务与轻量任务分队列限制内存。
6. 处理“索引成功、数据库更新失败”等部分完成状态；通过幂等重试收敛，而非重复插入。
7. 增加管理接口：查看失败原因、手动重试、重建索引；不向普通用户暴露内部堆栈。

### 验收条件

- 大文件上传后 API 快速返回，不在 HTTP 请求中等待 OCR/Whisper/视频处理完成。
- 杀掉并重启 Worker 后，任务可恢复或明确失败，不会永久停留在 `running`。
- 同一任务重复投递不产生重复 chunk、知识节点或向量。
- 删除和重建索引后，业务数据不丢失，Qdrant 可从事实源恢复。
- 前端显示真实排队、处理、失败和重试状态。

---

## Phase 4：生产加固、旧接口退出与文档同步

**建议优先级：P1/P2；预计 3～5 人日。**

### 工作项

1. **可观测性**
   - 结构化日志带 `requestId / userId（哈希）/ jobId / materialId`；禁止记录 Key、token 和完整聊天原文。
   - 增加 `/health/live` 与 `/health/ready`，readiness 检查 PostgreSQL、Redis，Qdrant 按降级策略决定是否阻断。
   - 记录任务队列长度、失败率、重试次数、处理时长、数据库错误和向量降级次数。
2. **安全与配置**
   - 生产启动强制校验 `AUTH_SECRET`、短信模式和数据库配置，禁止 mock 短信误开公网。
   - LLM Key 加密存储，配置值不进入仓库；增加密钥轮换说明。
   - 增加上传大小、类型、用户配额和任务频率限制。
3. **备份与恢复**
   - PostgreSQL 定期备份并做恢复演练；对象存储生命周期与软删除配合。
   - 明确 RPO/RTO 前先采用小规模默认值，评审后写入运维文档。
4. **旧接口退出**
   - 响应头或日志标记 `deprecated`，统计旧路由调用量。
   - 前端全部切换、兼容期内无错误且旧路由调用量归零后，单独提交删除兼容代码。
5. **文档更新**
   - 更新 README：架构、环境变量、本地启动、Worker、测试与部署。
   - 重写或重新生成 CODE_WIKI，注明对应 commit 和更新时间。
   - 新增 `docs/ARCHITECTURE.md`、`docs/DATA-MIGRATION.md`、`docs/ASYNC-JOBS.md`、`docs/API-COMPATIBILITY.md`。
   - 部署文档补齐 PostgreSQL、Redis、对象存储、备份、回滚、升级顺序和故障排查。

### 验收条件

- 新开发者仅依据 README 即可启动 API、Worker 和依赖服务并运行测试。
- 文档中的路由、数据所有权、环境变量和实际代码一致。
- 旧接口删除不影响现有前端和已公开客户端。
- 完成一次数据库备份恢复和 Worker 故障恢复演练。

---

## 6. 测试与发布策略

### 6.1 测试分层

| 层级 | 重点 |
|---|---|
| 单元测试 | 规则、评分、normalize、chunk、知识权重、任务幂等键 |
| Repository 契约测试 | File/PostgreSQL 行为一致，所有权、事务、分页和删除语义 |
| API 集成测试 | 鉴权、越权、参数校验、新旧路由一致、SSE 错误事件 |
| Worker 集成测试 | 重试、超时、重复投递、重启恢复、部分失败收敛 |
| 迁移测试 | dry-run、重复执行、数量/关联/哈希校验、异常清单 |
| E2E | 登录 → 建人物 → 发截图分析 → 追问 → 反馈；上传资料 → 创建人格 → RAG 对话 |
| 非功能测试 | 大文件内存、并发任务、慢 LLM、Qdrant/Redis/数据库不可用 |

### 6.2 发布顺序

```text
Phase 0 测试与隔离修复
  → Phase 1 内部重构（存储不变）
  → Phase 2 PostgreSQL（功能开关 + 数据迁移）
  → Phase 3 对象存储与 Worker
  → Phase 4 生产加固与文档
  → 独立版本删除 legacy 代码
```

- 每个 Phase 独立提交、独立部署、独立回滚，不把全部改造合并成一次大发布。
- 数据库 migration 采用“先兼容扩展，再切换代码，最后收敛删除”的顺序。
- 功能开关至少包括 `DATA_BACKEND`、`STORAGE_BACKEND`、`ASYNC_LEARNING`；默认值在开发和生产配置中显式列出。
- 每阶段发布前运行 `check + lint + test + build`，并保留迁移报告和冒烟测试记录。

---

## 7. 总体完成定义（Definition of Done）

只有同时满足以下条件，才认为本次优化完成：

- [ ] 人物、学习人格、导师风格有唯一且一致的领域定义。
- [ ] 路由不包含直接 JSON 存取和复杂业务流程，新旧接口共用服务。
- [ ] PostgreSQL 是业务事实源，所有用户数据默认按 `userId` 隔离。
- [ ] 文件通过 ObjectStorage 访问，业务记录不再依赖服务器绝对路径。
- [ ] 长任务可重试、可恢复、可观测、幂等，前端显示真实状态。
- [ ] Qdrant 可完整重建，故障时降级行为可见。
- [ ] 截图不落库约束、LLM Key 加密和日志脱敏经过测试。
- [ ] 核心单元、仓储、API、Worker、迁移和关键 E2E 测试通过。
- [ ] 数据迁移、回滚、备份恢复均有实际演练记录。
- [ ] README、架构、API 兼容和部署文档与代码一致。
- [ ] legacy 接口只有达到退出标准后才删除。

---

## 8. 风险与控制措施

| 风险 | 控制措施 |
|---|---|
| 重构时改变规则或话术行为 | 先固定规则与分析快照测试；本计划不包含提示词和阈值调优 |
| 历史数据缺少用户归属 | dry-run 报告、隔离处理，禁止自动猜测或混入公共用户 |
| 双写导致数据不一致 | 默认采用维护窗口单次迁移，不引入长期双写 |
| 数据库切换后回滚丢新数据 | 停写、增量导出或恢复切换点，不允许直接回旧文件 |
| 任务重复导致重复向量/知识节点 | 稳定 chunk ID、幂等键、数据库唯一约束、可重复清理 |
| 对象删除后无法恢复 | 软删除、异步清理、短期保留和恢复演练 |
| 新旧路由长期并存 | 路由调用统计、兼容截止日期、独立删除 PR |
| 技术栈一次增加过多 | 保持单体；每阶段独立验收，不引入 Kubernetes/微服务 |
| 工期估计偏差 | 每阶段结束按实际数据量和测试结果重新评估后续阶段 |

---

## 9. 需要审核确认的决策

| 决策项 | 建议默认值 | 备选/影响 |
|---|---|---|
| ORM | **Prisma** | Drizzle 更轻量，但需要另行设计迁移和类型工作流 |
| 异步队列 | **Redis + BullMQ** | 极简场景可先用 PostgreSQL 队列表，但锁与延迟处理能力需自建 |
| 对象存储 | **S3 兼容接口 + Local 开发实现** | 可先保留本地磁盘，但无法完成多实例目标 |
| 路由整理范围 | **先统一内部服务，新 canonical 路由可延后** | 一次改完更整洁，但前端和兼容风险更高 |
| 数据迁移方式 | **维护窗口单次迁移，不长期双写** | 零停机需要更复杂的 CDC/双写方案 |
| 匿名历史数据 | **隔离并生成待处理清单** | 自动映射存在串号风险，不建议 |
| 部署形态 | **单体 API + Worker + PostgreSQL/Redis/Qdrant** | 生产优先托管数据库和对象存储 |
| 旧实现删除时间 | **稳定观察一个评审周期后单独删除** | 过早删除会降低回滚能力 |
| 工期 | **约 17～28 人日，按 Phase 单独估算和验收** | 不含真实短信、UI 改版、提示词调优和 Kubernetes |

---

## 10. 推荐落地顺序（精简版）

如果希望先获得最高收益、控制改造范围，推荐按以下顺序审核和执行：

1. **先执行 Phase 0**：自动化测试、所有权隔离、数据基线。
2. **再执行 Phase 1**：统一 Person/Persona/Tutor，路由抽 Service，Repository 覆盖全部实体。
3. **随后执行 Phase 2**：PostgreSQL 与可重复迁移脚本。
4. **最后执行 Phase 3**：对象存储和异步 Worker，这是改变运行方式最大的一步。
5. Phase 4 与以上阶段同步补文档，但旧接口和 File 实现最后单独删除。

每完成一个 Phase 先交付代码、测试报告、迁移/回滚记录和文档 diff，经审核后再进入下一阶段。
