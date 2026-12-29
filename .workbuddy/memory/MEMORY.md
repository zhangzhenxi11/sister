# 观澜 · 项目长期记忆

> 跨会话有效的项目约定、架构决策与技术基线。日常流水账见 `YYYY-MM-DD.md`。

---

## 一、项目定位

**观澜**（`package.json` 名为 `trae-project`）——「个人情感辅助 AI」。

### 中心设计思想：Self（用户自己）中心化

```
了解自己（采集）→ 模仿自己（生成）→ 成长自己（沉淀）
```

**核心判据**：`TA` 是变量，`我` 是常量。一段关系会结束，但"我"会带到下一段关系里。
因此数据重心必须从 `Person`（对方）迁到 `Self`（自己）。
- `Person`（对方）的数据是**可清空/可丢弃**的（关系结束即无意义）
- `Self`（自己）的数据是**必须累积、跨关系保留**的（成长轨迹/语料/价值体系）
- 任何"这条数据该挂在哪"的疑问，判据都是：关系结束后它还有价值吗？

### 主命题：道-术投射

> **每一个行为或心理活动，都是内核（L4）的表现；L1/L2 是道的表现形式（投影）。**

- L4 内核（道）→ L3 认知（理）→ L2 策略（术）→ L1 技巧（术）
- **脱离 L4 谈 L1/L2 = 教会小男孩更熟练地讨好**（所有话术工具的共同陷阱）
- 同一句"我在忙"：小男孩模式 = 逃避性后撤；男人模式 = 节奏性后撤

### 学习内容分层

| 层 | 内容 | 性质 |
|---|---|---|
| L1 技巧 | 话术模板 | 术 |
| L2 策略 | 关系推进节奏、IOI/IOD | 术（已由规则引擎承载） |
| L3 认知 | 两性心理、沟通结构 | 理 |
| L4 内核 | 恋爱本质、我要什么 | 道（决定一切） |

L4 资料库：`docs/L4/`，首份为 `01-泡妞的本质.md`。

---

## 二、设计文档索引

| 文档 | 用途 |
|---|---|
| `docs/自我模型设计.md` | 中心设计思想、Self 数据模型、采集机制、成长体系、八步流水线 |
| `docs/自我提升规划.md` | 改造清单 P0-P3（含勾选进度） |
| `docs/L4/README.md` | L4 内核资料索引 + 六道关卡表 + 落地边界 |
| `docs/L4/九术资料库/` | **九术资料库**（2026-12-29 用户新建）：xmind + 魅男笔记/底层逻辑/网聊速成班 PDF，九术人格的多模态蒸馏原料 |
| `CODE_WIKI.md` | 代码级架构说明（**部分已过时**，见 P3-6） |

### 腾讯文档（云端，**不进 git**，编辑即保存）

| 文档 | 链接 / file_id | 用途 |
|---|---|---|
| 观澜·需求进度表（表格） | https://docs.qq.com/sheet/DRkh2Y2F1SkRyU2xN · `FHvcauJDrSlM`（sheet `BB08J2`） | 需求总表（模块/需求项/优先级/状态/时间/备注），24+ 项 |
| 观澜 · 功能全景与优化路线（智能文档） | https://docs.qq.com/aio/DRkxzUkhFTnZpWHpp · `FLsRHENviXzi` | 功能分区总览：已上线 7 大区 / 待办 P0-P3 / 未来优化点 / 已知问题 / 口径 |

- 维护走 `tencent-docs` skill（search_file → get_cell_data / set_range_value_by_csv）
- ⚠️ 云端文档不在 GitHub 仓库；"已同步更新"指**云端编辑**，不是 git 提交
- ⚠️ 创建 smartcanvas 用 `content_format: markdown` 偶发带模板内容（「智能文档是什么」），
  本次首次创建的 `FAPPqsGdNXlL` 即模板（已删）；重建的 `FLsRHENviXzi` 内容干净

---

## 三、核心架构约定

### 鉴权体系（统一，不要另造）

- **用户端**：手机号验证码登录（`api/routes/auth.ts`）+ JWT
- 中间件：`optionalAuth`（有 token 挂载 req.user）/ `requireAuth`（无则 401）
- 归属用户：`api/services/ownership.ts` 的 `requireOwner` / `currentOwner`
  —— **复用 req.user.uid，不自建凭据体系**
- ❌ 禁止为某个模块单独造一套 key/token 体系
- 请求链内取 uid：`llmContext.ts` 的 `LlmOverride.userId`（鉴权中间件写入），
  服务层无需穿透 req 即可按 uid 隔离数据

### 知识库层（九术，SQLite）

**体系层级（关键，勿混淆）**：

```
真九术（xmind 一级分支）           = 主体
  第一术 女性解码 … 第九术 心性融合
具体细节操作（rules.yaml 术名）     = 附属，挂于真术之下
  冷冻/冷读/升级术/卸防/反筛选/推拉/故事植入/框架控制/稀缺展示
```

- 存储：`data/knowledge.db`（better-sqlite3，WAL），仅承载九术这一层；
  其余 materials/users/self-* 仍走 `api/data/store.ts` 的 JSON 方案
- **四表**：`system_knowledge`（真术+操作细节，共享只读）/ `user_knowledge`（按 uid 隔离）/
  `tactic_alias`（操作词 → 所属真术）/ **`l4_chapter`（L4 六关卡）**
- 第 6 步检索链：**操作词 →(tactic_alias)→ 所属真术 →(system_knowledge)→ 真术完整条目
  →(user_knowledge)→ 用户补充语料**；均未命中才提示"暂无"，禁止编造出处
- 种子源唯一编辑入口：`docs/L4/`（增删资料后跑 `npm run seed:knowledge`，hash 幂等）
- 归属映射标注 basis，属人工推测，待用户复核修正
  ⚠️ **`tactic_alias` 现状**：9 条中仅 `推拉` 精确命中 xmind，其余 8 条为语义推测；
  且按"数据库不存逻辑"原则，它**本该交给 AI 关联**。**勿当确定知识依赖**。

### L4 内化层

**含义**：`docs/L4` 不是"参考资料"，而是**流水线的理论依据来源**。三种取用形态：

| 用途 | 入口 | 消费方 |
|---|---|---|
| 关卡理论（原文关键句） | `knowledge/l4.ts` 的 `buildTheoryBlock` | 第 8 步改写 prompt |
| 症状→关卡映射 | `SYMPTOM_THEME` | `SelfStateCheck.theme` |
| 全部关卡 | `listAllChapters` | 展示 / 复盘 |

- 数据：`l4_chapter` 表（6 关），由 seed 从 `01-泡妞的本质.md` 抽取
- 症状→关卡：`seeking_approval→approval`、`fear_of_disconnect→disconnect`、
  `over_explaining→self_proof`（剩余三关 rhythm/loss/definition 由复盘渐进触及）
- 第 8 步：改写 prompt 注入「L4 内核依据」段；提醒语从 L4 库取（不再硬编码）
- 成长链路：`routes/analyze.ts` 的 `persistGrowthIfNeeded`——
  登录+命中关卡时落 SelfGrowthLog（打通原先无调用的 `selfRepo.addGrowthLog`）
- 维护：改 `docs/L4` 资料 → 跑 seed → 理论/提醒/成长记录随之更新

### ★数据库定位（最高原则）

**数据库存「数据」（名词），不存「逻辑」（动词）。** 三层意图：

| 意图 | 数据库承担 |
|---|---|
| 文件数据化 | `docs/L4`（md/xmind）→ 结构化记录（可查询/引用/关联） |
| 可交互化 | 数据能被程序主动读写、组合、跨表关联 |
| 存储化 | 运行时业务数据（画像/成长轨迹/复盘/语料）持久化 |

- ❌ **正则、阈值、if-then 规则 = 逻辑** → 属代码或 AI 判断，**不入库**
- ✅ 九术条目、L4 章节、用户语料、成长记录 = 数据 → 才进库
- **数据库是「AI 的数据供给源」，不是「规则存放处」**

> ⚠️ 这条不是清单条目，是判据/世界观。遇到任何"要不要入库/要不要写死"的决策，
> 都应先问：**这是数据还是逻辑？**

### 双库架构

| 库 | 文件 | 职责 | 表 |
|---|---|---|---|
| **知识库** | `data/knowledge.db` | 知识数据（文件数据化产物） | `system_knowledge`(九术) / `l4_chapter` / `tactic_alias` / `user_knowledge` |
| **业务库** | `data/business.db` | 用户业务数据（存储化） | `users` / `persons` / `self_profile` / `self_value` / `self_corpus` / `self_growth` / `analyses` / `reviews` / `conversations` / `materials` / `analysis_feedback` / `personas` |

**拆表 vs 存 JSON 的分界**：
- **拆表**（有跨表关联价值、需按字段查询）：价值条目、语料、成长记录、实体主表
- **存 JSON**（一次性分析产物、文档型）：dialog / signals / decision / tactics /
  suggestions / messages / styleCard / portrait / preferences / llmConfig

**核心价值**：跨表关联（JSON 方案做不到）——成长记录 ↔ 分析 ↔ 关系对象
（`self_growth` LEFT JOIN `persons`）；按关卡聚合"我在哪些关卡反复出现"

**切换与回滚**：
- `selfRepo.ts` 默认走 SQLite；设 `SELF_STORE=json` 退回文件实现
- 迁移 `npm run migrate:business`（幂等，原 JSON 保留为备份）
- Docker 启动：`seed-knowledge` → `migrate-business` → `server`（均幂等）

**迁移已知坑**：残留"已删除用户"分片（`self-{未知uid}.json` 为 `[]`）会触发外键失败；
处理：补建占位用户（不静默丢数据）+ `[]` 视为空跳过

### 第 8 步状态觉察（LLM 主判）

**「我此刻是不是小男孩模式」是判断问题，不是匹配问题。**

- **确定性层**：只产出**可计数的客观事实**（我方连发条数/长度对比/对方连续冷淡轮数）。
  判据：「连发 4 条」是事实，「这 4 条在求批准」是判断。
- **LLM 层**：参照 `docs/L4` **全部六关**内核，判断 mode/theme/observation/reminder。
- **反例教训**：曾用句式正则识别症状 → 错位。已**删除**全部症状正则 + `symptom_pattern` 表。
- 边界：宁可放过不可错判；不贴负面标签；LLM 不可用时退回事实驱动的保守判断。
- 入口：`selfState.ts` 的 `checkSelfState`（async，`index.ts` 第 8 步 await 调用）

> ⚠️ **核心分界不是「LLM vs 正则」，而是「事实 vs 判断」**：
> 确定性层只产出**可计数事实**；语义判断归 LLM。任何"识别类"需求先问这句。

### 分析流水线（八步，勿擅自增删）

```
1 识图解析 → 2 人格侧写 → 3 阶段判定 → 4 IOI/IOD 识别 → 5 策略决策
→ 6 九术匹配 → 7 话术生成 → 8 内核校验
```

- 1-4、7 的生成部分：LLM（感知）；5、8 的检测：**确定性逻辑**（可解释、可回归）
- 第 8 步是**硬约束拦截**：`mode === 'boy'` 时改写话术；
  改写失败**不返回原话术**（可能违反内核）

### 自我档案（Self）

- 存储：`data/self-{uid}.json`（档案）+ `self-corpus-{uid}.json`（语料池，高频追加）
  + `self-growth-{uid}.json`（成长轨迹）
- 语料池单独存放，避免高频追加重写整个档案
- `NEUTRAL_SELF_BASELINE`：未建档时的中性内核，**冷启动不跳过内核层**（否则退回"纯术"）

### 九术 = 导师人格之一（2026-12-29 用户定 · 勿再混为一谈）

**九术不是一个「流程/机制」，是一个导师人格**——与温柔倾听/理性分析/幽默犀利/直给答案
**同一等级**，只是① 知识体系是用户自己熟悉的 ② 被 app 设为**默认选项**。
- 「九术」= 知识内容（9 层招式：第一术 女性解码 … 第九术 心性融合，`docs/L4/九术资料库/九术操作版.xmind` 一级分支）
- 「八步流水线」= 分析引擎**固定骨架**（1 识图解析→…→8 内核校验），与选哪个导师人格无关；
  第 6 步「九术匹配」只是**去九术这个知识源检索**，第 9 层心性融合并不对应某一步
- ❌ 旧说法「九术 vs 八步 / 九术 vs 七步」是**错误对比**（两维度不同），已废弃
- 9 术条目（`jiu-1..9`）目前由 `scripts/seed-knowledge.mjs` 从 xmind 导入
  `system_knowledge`，但**九术还没落成 persona**（`data/personas.json` 为空）；
  用户正通过多模态蒸馏「魅男笔记等」做真正的九术人格（`docs/L4/九术资料库/`）

### 情感顾问 · 单轮对话注入顺序（合并后）

- **思路（选择器）**：`Chat.tsx` 一个选择器（`BUILTIN_THOUGHTS` + 学习资料人格）
  - **2026-12-29 晚收敛：只剩 `jiushu` 默认 + 人格两类**——4 个风格预设已
    **前后端彻底删除**（手写 prompt 零数据支撑、与人格混淆，用户定稿）；
    旧 id 请求一律回落默认；前端 `HIDDEN_STYLE_PRESETS` 兜 localStorage 残留
  - **边界口径**：默认九术 = 基础引擎（规则 + 九术知识库，无预设腔调）；
    人格 = 蒸馏数据（知识树 + 规则）——勿再造"有腔调无数据"的中间态选项
  - **`aiStyle` 死配置已删**（Settings「AI 性格」）：全链路无 prompt 消费，
    字段已从 UserPreferences/前后端 store 删除；旧 JSON 残留读取时忽略
  - **偏好设置页已删**（2026-12-29）：并入个人中心（/settings 重定向 /profile），
    大模型配置/恋爱状态/深色模式都在 Profile；**兴趣话题迁入 Self 页**
    （数据仍走 preferences.interests，随账号同步）
  - 内置 `jiushu` → 无 systemPrompt、无人格注入（纯默认引擎行为）
  - 人格 → `personaContext`（知识树检索，按问题匹配，不改变说话风格）
  - 后端 `resolveThought(personaId, tutorId)` 兼容旧字段；`personaId` 可传内置 id 或 人格 id
  - 存 localStorage `guanlan-chat-thought`（跨刷新保留）；**用户反馈"每次进来要重选很烦"**（2026-12-29）
- 注入（现行代码序，`services/chat.ts`）：`systemPrompt`（内置思路时，含边界声明）→
  `personaContext`（人格知识树）→ `selfContext` → `styleContext`（仅候选）→ `personContext`；
  默认导师用 `DEFAULT_SYSTEM_PROMPT`（`TUTOR_PROMPTS` 已在合并时删除）

### ★九术双形态定案 + 导师式帮回复（2026-12-29 用户确认 · 勿再反复）

**按消费方定形态，不是二选一**：

| 形态 | 消费端 | 检索方式 | 特点 |
|---|---|---|---|
| 条目（knowledge.db `jiu-1..9`） | 流水线第 6 步 `matchTactics` | 操作词→tactic_alias→真术→user_knowledge | 窄入口（仅 rules.yaml ~10 战术名）；强制 citation；可回归 |
| 树（persona `knowledgeGraph`） | Chat 思路 `retrievePersonaContext` | 问题 bigram→branch 命中整支展开→叶子打分 | 宽入口（任意自然语言）；最多 4 分支+8 叶子；无 citation/uid 语料层 |

- **导师式帮回复 = Chat 主线**（已实现）：腔调归导师 → 九术只作知识依据 →
  底线硬约束（selfContext）→ `styleContext` 仅染「可直接发的话术候选」
- **P0 缺口：`checkSelfState`（第 8 步内核觉察）只在 `analysis/index.ts` 调用，
  Chat 链路未接入** → 脱离内核的九术话术 = 教小男孩更熟练讨好。
  待办：chat 路由把对话历史送 checkSelfState，命中小男孩模式时注入提醒 + 话术候选过内核校验
- **投影管线（待固化）**：xmind → seed → knowledge.db → 转换脚本 → persona 树九术片段。
  632 树里的 420 九术节点目前是临时脚本一次性产物，改 xmind 不会同步 → 需固化成
  `scripts/` 正式脚本；PDF 蒸馏的 212 节点当数据存，不参与投影
- 待办排序（用户确认）：①回写线上 632 树 → ②checkSelfState 接入 Chat →
  ③树检索语义化（先实测 bigram 召回再定）

### ★Chat 内核觉察（②已落地 · 2026-12-29，commit 680e0c4）

- **机制**：Chat 文本轮在生成回复前跑 `checkSelfStateFromSelfReport`
  （`selfState.ts`，输入=用户对导师的自述；与流水线版共用归一化，事实层只留自述条数，
  **不伪造连发/冷淡计数**）；mode≠man 时经 `selfCheck` 注入「先照见再建议」段
  （不贴标签、不用"小男孩"称呼使用者）。
- **触发门槛（用量护栏非语义判断）**：自述 ≥8 字 或 历史 ≥2 条；截图轮走流水线第 8 步不经此。
- **成长沉淀**：Chat 只在 mode=boy+关卡时落 SelfGrowthLog（防高频刷屏）；
  流水线版任何症状命中都记。
- **Chat 内核校验 = prompt 级约束**（自由文本无结构化 suggestions 可硬改写），
  硬拦截 applySelfGate 仍只属流水线——勿混淆两层。
- done 响应带 `stateCheck`（前端暂无 UI，经导师回复体现）；SSE step 2「内核觉察」。
- 实测：连发自述 → boy / 三症状全中 / approval 关卡 / 导师先照见再建议 ✔

---

## 四、必须遵守的产品边界

1. **镜子的作用是照见，不是审判**——只陈述事实观察，不给用户贴负面标签
2. **不鼓励操控/打压对方**——只解释"保护自己的节奏"
3. **高敏感推断需确认**——三观/心理活动的推断必须"推断 → 展示 → 用户确认"
4. **可退出隐私**——明确"只看说话方式，不看内容"，语料可一键清空
5. **底线不可越**——`SelfValue.category='boundary'` 是生成硬约束
6. **导师风格严格归导师**——导师是**完整的外部参谋**：
   **思路/视角/策略 + 语气/措辞/腔调全部归导师**，严格保持导师风格，**不与使用者风格混缠**。
   使用者风格 `SelfStyleCard` **只用于「使用者本人发出去的话术候选」**，不用于决定导师腔调。
   - 旧口径「风格优先级 SelfStyleCard > TUTOR_PROMPTS、口吻始终是我自己的」**已废弃**
   - 与 Self 中心化不矛盾：Self 说的是"数据重心在我"，不是"导师要变成我"
7. **★真实人名必须脱敏（铁律 · 2026-12-28 用户定，勿违反）**——
   对象/朋友/客户/群友的真实姓名、手机号、微信号等可识别个人的信息，禁止出现在
   任何会进版本库的位置：代码、注释、文档、示例数据、placeholder、
   记忆文件（`.workbuddy/memory/`）、测试用例、种子数据。
   - **一律用占位名**：`李xx` / `小A` / `某某`
   - **踩坑留档**：曾把对象真名写进 `Self.tsx` 的昵称输入框 placeholder + 设计稿 + 记忆文件，
     `dist` 构建产物里也带过。排查：`grep -rn "<真名>" . --exclude-dir=node_modules --exclude-dir=.git`
   - 已推过 GitHub 的真名历史记录里可能残留 → **一开始就别写进去**

---

## 四之二、★数据层架构（2026-12-28 最终定案 · 勿再反复）

> **用户批评**：①「遇到问题就打补丁，不是统筹全局」②「一会变来变去，刷我啊」。
> **教训：先验证前提，再动手；方案定了不再推翻。**

```
代码 → Git（版本管理）
数据 → 独立通道：当前 Git 同步 data/*.json（发布包永不含数据）
```

| 项 | 决定 |
|---|---|
| **现在用** | **Git 同步 `data/*.json`** |
| **云库** | ⏸ **暂不启用**（代码已就绪，可随时切） |
| **云库选型** | **MySQL**（腾讯云/阿里云），**不是 Turso** |
| **固定 IP** | 短期不需要；接微信支付时需要 |

**为什么暂不上云库**：18 个后台接口全部已实现 **且只依赖本地 JSON**
（审核 approve/reject、会员、禁用、删除、参数配置、人格管理）。
**云库只解决"数据在哪"，不解决"功能有没有"。**

**三个真实痛点的当前解法**：换电脑看群友数据 → 后台「**导出 CSV**」按钮
（`GET /api/admin/export/users.csv`）；两台机器同步 → Git；发布丢数据 → `npm run deploy:go`。

**为什么不用 Turso（实测）**：腾讯云 0.17s 对照；Turso（境外）**4-5 秒** ❌；
Neon / Supabase 更慢 → **大陆部署必须用国内云库**。

**云库代码现状（已就绪，勿删）**：

| 文件 | 作用 |
|---|---|
| `api/data/mysqlStore.ts` | 连接池、建库建表、集合读写、自检 |
| `api/data/cloudBootstrap.ts` | 启动引导（拉云 + 注册写回 + 失败降级）|
| `api/data/jsonFile.ts` | `writeJsonAtomic` 云推送钩子（**唯一写盘入口，11 处覆盖**）|
| `api/server.ts` | 启动先 bootstrapCloud 再监听 |

启用：填 `MYSQL_HOST/PORT/USER/PASSWORD/DATABASE` 5 个变量即切，`store.ts` 36 函数**零改动**
（见 `docs/云数据库说明.md`）。三层镜像：启动云→本地→内存；读内存（同步）；写内存→本地→异步推云。

**数据分层与同步策略（最终）**：

| 数据 | 形式 | 进 Git | 说明 |
|---|---|---|---|
| 用户/会话/画像/人格/分析/复盘 | `data/*.json` | ✅ | **Git 跨机器同步** |
| 运营参数 | `data/settings.json` | ✅ | 两台一致 |
| 自我档案/成长/语料 | `data/self-*.json` | ✅ | `SELF_STORE=json` |
| **用量计数 / 首次访问** | `usage.json` 等 | ❌ | **机器状态**，同步会错乱 |
| 知识库（九术/L4） | `knowledge.db` | ❌ | 由 `docs/L4` 重建 |
| 上传文件 | `uploads/` | ❌ | 各自独立 |

**铁律**：`*.db` 是二进制，**Git 合并必坏** → 永不进 Git。

**⚠️ Git 同步的边界**：✅ 家里 ↔ 公司的【代码 + data/*.json】；
❌ 线上沙箱的 data（独立容器，Git 拿不到）→ "看线上群友数据"靠**导出 CSV**，不是 Git。

**何时必须上云库**（当前 5 人群、单人开发 → 都不成立 → 不上云）：
两个开发者同时改数据（Git 冲突）／单集合超 10 万行／接微信支付（需稳定后端+固定 IP）／
需要**实时**看数据（不想手动导出）。

---

## 四之三、★工作方式铁律（2026-12-28 立）

> 用户原话：「怎么一会变来变去的，一会本地数据库一会现在上云库，你麻痹的，刷我啊」

1. **先验证前提，再动手** —— 禁止"边写代码边发现问题再推翻"；涉及外部服务**必须先实测**
2. **方案定了不推翻** —— 一次调研清楚 → 给方案 → 用户确认 → 执行到底；
   若中途发现新事实必须推翻，**先说明原因并征求同意**
3. **不在即将废弃的方案上投入** —— 先问「这个工作会不会白做」

**根因**：每次都先动手、后验证。**此后：先验证，再动手。**

---

### ★线上发布环境（2026-12-29 18:57 已收敛 · 域名分叉解决）

| 环境 | URL / appId | 状态 |
|---|---|---|
| **guanlan-app** | `guanlan-app.app.workbuddy.host/?sharecode=PC6JWP7PZM`<br>`wbapp_rg6JAIT4WgjlNWU0EbbTTX` | ✅ **新代码 + 632 人格已回写**；群友 4 账号存活 |
| **guanlan-57818** | `guanlan-57818.app.workbuddy.host/?sharecode=V7TS5NH3RQ`<br>`wbapp_idXhjHJwiwLk0tCbzfEpOd` | 空环境备用（E 盘机器的发布落点） |

- **目录绑定（按发起机器路径各归各）**：公司 `D:\MyCode\sisterPrj` → guanlan-app；
  家里 `E:\MyCodeprj\sister` → 57818。**更新 guanlan-app 必须从公司 D 盘发起**
- **★沙箱是覆盖式同步**：本地已删除的文件会**残留在沙箱**（删文件不生效）——
  改动以"覆盖"生效；残留文件可能引用已删类型，故 start.mjs 类型检查已改非致命（`30e37fe`）
- **★发布目标护栏（2026-12-29 立，commit 0829047）**：`scripts/deploy-guard.mjs`
  已接入全部发布入口（release / deploy:stash / deploy:go；`npm run deploy:guard` 独立查）。
  当前目录绑定=生产（rg6J/guanlan-app）才放行；非生产绑定或无绑定一律拦截
  （`--allow-any-app` 强过）。**从任何机器、任何目录发起发布都先过这道闸**。
- **★成功发布配方（勿改回）**：stash → deploy（startCmd=`npx vite build && SKIP_WEB_BUILD=true npm start`）
  → restore；⚠️ 勿用 `npm run build && npm start`（双份构建超时 + 残留文件误伤 tsc）
- **治理待办**：①家里机器路径统一到 `D:\MyCode\sisterPrj`（无 D 盘报告盘符再定）；
  ②面板删除 guanlan-57818 空应用（防再分叉）
- **发布前必做**：`npm run deploy:stash` 移走 `data/` → 发布 → `npm run deploy:restore`
- 线上本尊账号：`POST /api/auth/passcode-login {passcode, nickname:"本尊"}` → 自定义头 **`x-auth-token`**
  （**不是** `Authorization`，会被网关覆盖）；admin 登录响应的 token 在**顶层 `token` 字段**
- 线上本尊人格：`9d927d21-dbbc-486b-bd34-59f90a282de7`（魅聊顾问，**已 632 节点**，3 root，
  私有）；群友若要共用需 admin import 共享版（待用户拍板）
- 合并版知识树：根目录 `meiliao_persona_merged.json`（632 节点，0 重复 id）

---

## 五、技术基线（构建与验证）

| 项 | 命令 / 值 |
|---|---|
| 类型检查 | `npx tsc --noEmit`（**应零报错**） |
| 生产构建 | `npm run build`（tsc -b + vite build，**必须通过**） |
| 开发启动 | `npm run dev`（client 5174 + server 3001） |
| 前端代理 | `/api` → `http://localhost:3001` |

**数据文件（均在 `.gitignore` 覆盖范围）**：`data/*.json` 业务数据、`uploads/*` 上传文件、
`.env`（含 API Key，严禁提交）。

**存量问题（已修复）**：~~`api/routes/dev.ts` 引用不存在的 `services/ownership.js` 导致
build 失败~~ → 2026-12-22 修复（commit e8a5504）。

---

## 六、运营端（后台）架构

**需求本质**：不是只读看板，而是**运营端**——用户注册**审核**、多用户关系管理、权限分级。

| 项 | 决策 |
|---|---|
| 审核机制 | **注册后待审核**（pending 状态，通过后才能正常使用） |
| 后台权限 | **单超管**（不做多角色，可预留字段） |
| 前端形态 | **独立前端工程**（与产品端完全隔离） |

```
产品端（用户）              运营端（你）
  React SPA                 独立前端工程
  手机号登录                  后台账号 + 角色
       │                          │
   /api/*                      /api/admin/*
  （用户 token）               （admin token，独立签发）
       └────────┬─────────────────┘
          同一个后端进程
      （数据层共用，路由与鉴权完全分离）
```

**三条原则**：① 后端共用（数据层只有一份，不拆服务）② 前端独立（独立构建产物/入口/部署）
③ 鉴权独立（后台账号密码 vs 用户手机号，不同 token）。

**决定性理由**：运营端做"审核/封禁/改数据"等高权限**写操作**，
攻击面必须与用户端**物理隔离**——共用一套鉴权时管理接口一旦漏校验，普通用户即可直达。

**现状基线（改造前留档）**：无日志库（180 处裸 `console.*`，无持久化）、无管理后台
（`dev.ts` 是爬虫接口）。待办顺序：日志层（本地文件 + Docker volume 持久化）
→ 后台骨架（独立工程 + 独立鉴权 + 登录页 + 布局）→ 审核流程 → 数据查看 → 运营操作（带审计日志）。

---

## 七、预留功能（已讨论、待后期实施）

### 7.1 复盘升级为「道术双层」

**现状**：复盘只有"道"层——大纲式策略（阶段/走向/建议）。
**缺口**：缺"术"层——消息级点评（哪句说错了、正确说法是什么）。

**道术分工**：**道** = 现有的大纲/策略层（回答"现在该怎么办"）；
**术** = 逐条回复的复盘（回答"哪句搞砸了、怎么回更好"）：
查看记录 → 找出回复不好的消息 → 基于对方反馈 → 对照九术/知识库的技术点
→ 给出正确思路与话语 → **形成自己的认知**（沉淀进 Self 成长体系）→ 跟踪感情状态变化。

**术层技术流程**：① 确定性预扫描（零 LLM）：定位可疑回复点——我方消息后对方出现
回复变短/时延变长/情绪转负/连续"嗯哦"等信号的窗口；② 逐窗口 LLM 点评：我方原话 →
对方反应 → 问题诊断 → RAG 对照九术条目 → 正确思路 + 参考话术 → 认知点（进 Self 成长）；
③ 每条点评锚定具体消息（时间 + 原文引用）。

**UI 呈现（已定方向）**：移动端卡片流，每条点评一张卡——上半"我的原话+对方反应"原文气泡对，
下半"诊断+九术引用+更好回法+认知点"。❌ 不选双栏批注式（手机操作密度太低）。

**注意**：术层是长耗时分析（多窗口多次 LLM 调用），应作为"深度复盘"独立动作，
与快速复盘（道）分离，进度分段展示。
