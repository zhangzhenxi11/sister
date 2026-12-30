# 观澜 · 项目长期记忆

> 跨会话有效的项目约定、架构决策与技术基线。日常流水账见 `YYYY-MM-DD.md`。

---

## 一、项目定位与设计思想

**观澜**（`package.json` 名 `trae-project`）——「个人情感辅助 AI」。

### Self（用户自己）中心化

```
了解自己（采集）→ 模仿自己（生成）→ 成长自己（沉淀）
```

**核心判据**：`TA` 是变量，`我` 是常量。关系会结束，"我"要带到下一段。
- `Person`（对方）数据**可清空/可丢弃**；`Self`（自己）数据**必须累积、跨关系保留**
- 数据挂哪的疑问：关系结束后它还有价值吗？

### 主命题：道-术投射

> **每个行为/心理活动都是内核（L4）的表现；L1/L2 是道的投影。**

- L4 内核（道）→ L3 认知（理）→ L2 策略（术）→ L1 技巧（术）
- **脱离 L4 谈 L1/L2 = 教会小男孩更熟练地讨好**（所有话术工具的共同陷阱）
- 同一句"我在忙"：小男孩模式 = 逃避性后撤；男人模式 = 节奏性后撤

| 层 | 内容 | 性质 |
|---|---|---|
| L1 技巧 | 话术模板 | 术 |
| L2 策略 | 推进节奏、IOI/IOD（规则引擎承载） | 术 |
| L3 认知 | 两性心理、沟通结构 | 理 |
| L4 内核 | 恋爱本质、我要什么 | 道（决定一切） |

L4 资料库：`docs/L4/`，首份 `01-泡妞的本质.md`。

---

## 二、设计文档索引

| 文档 | 用途 |
|---|---|
| `docs/自我模型设计.md` | 中心设计思想、Self 数据模型、采集机制、成长体系、八步流水线 |
| `docs/自我提升规划.md` | 改造清单 P0-P3（含勾选进度） |
| `docs/L4/README.md` | L4 内核资料索引 + 六道关卡表 + 落地边界 |
| `docs/L4/九术资料库/` | xmind + 魅男笔记/底层逻辑/网聊速成班 PDF（九术人格蒸馏原料） |
| `CODE_WIKI.md` | 代码级架构说明（部分已过时，见 P3-6） |

### 腾讯文档（云端，编辑即保存）
| 文档 | 链接 / file_id | 用途 |
|---|---|---|
| 观澜·需求进度表（表格） | `docs.qq.com/sheet/DRkh2Y2F1SkRyU2xN` · FHvcauJDrSlM（sheet BB08J2） | 需求总表 46 条 |
| 观澜·功能全景与优化路线 | `docs.qq.com/aio/DRkxzUkhFTnZpWHpp` · FLsRHENviXzi | 功能总览/待办/已知问题/口径 |

- 维护走 `tencent-docs` skill；⚠️ 云端文档不在 git；建 smartcanvas 用 `markdown` 偶发带模板内容

---

## 三、核心架构约定

### 鉴权体系（统一，勿另造）

- **用户端**：手机号验证码登录（`api/routes/auth.ts`）+ JWT；中间件 `optionalAuth` / `requireAuth`
- 归属用户：`api/services/ownership.ts` 的 `requireOwner` / `currentOwner` —— **复用 req.user.uid**
- ❌ 禁止为某模块单独造 key/token 体系
- 请求链内取 uid：`llmContext.ts` 的 `LlmOverride.userId`（鉴权中间件写入）
- **自定义头用 `x-auth-token`**（不是 `Authorization`，会被网关覆盖）

### 知识库层（九术，SQLite）

**体系层级（勿混淆）**：真九术（xmind 一级分支，第一术 女性解码 … 第九术 心性融合）= 主体；
具体细节操作（rules.yaml 术名：冷冻/冷读/升级术/卸防/反筛选/推拉/故事植入/框架控制/稀缺展示）= 附属。

- 存储：`data/knowledge.db`（better-sqlite3，WAL）仅九术层；其余走 `store.ts` JSON 方案
- **四表**：`system_knowledge`（真术+操作细节，共享只读）/ `user_knowledge`（按 uid 隔离）/
  `tactic_alias`（操作词→所属真术）/ `l4_chapter`（L4 六关卡）
- 第 6 步检索链：操作词→tactic_alias→真术→system_knowledge→user_knowledge；均未命中才提示"暂无"，禁止编造出处
- 种子源唯一编辑入口：`docs/L4/`（增删后跑 `npm run seed:knowledge`，hash 幂等）
- ⚠️ `tactic_alias` 9 条中仅 `推拉` 精确命中 xmind，其余为语义推测；按"数据库不存逻辑"原则本该交给 AI 关联

### L4 内化层

- `knowledge/l4.ts` 的 `buildTheoryBlock` → 第 8 步改写 prompt 注入「L4 内核依据」
- 症状→关卡映射 `SYMPTOM_THEME`：`seeking_approval→approval`、`fear_of_disconnect→disconnect`、
  `over_explaining→self_proof`（rhythm/loss/definition 由复盘渐进触及）
- 成长链路：`routes/analyze.ts` 的 `persistGrowthIfNeeded`（登录+命中关卡落 SelfGrowthLog）
- 维护：改 `docs/L4` → 跑 seed → 理论/提醒/成长随之更新

### ★数据库定位（最高原则）

**数据库存「数据」（名词），不存「逻辑」（动词）。**
- ❌ 正则、阈值、if-then 规则 = 逻辑 → 属代码或 AI 判断，不入库
- ✅ 九术条目、L4 章节、用户语料、成长记录 = 数据 → 才进库
- 数据库是"AI 的数据供给源"，不是"规则存放处"；遇到"要不要入库/写死"先问：**这是数据还是逻辑？**

### 双库架构（SQLite）

| 库 | 文件 | 职责 | 表 |
|---|---|---|---|
| **知识库** | `data/knowledge.db` | 知识数据 | system_knowledge/l4_chapter/tactic_alias/user_knowledge |
| **业务库** | `data/business.db` | 业务数据 | users/persons/self_*/analyses/reviews/conversations/materials/personas |

- 拆表：价值条目/语料/成长/实体主表；存 JSON：dialog/signals/decision/tactics/suggestions/messages/styleCard/portrait/preferences/llmConfig
- 核心：跨表关联（成长↔分析↔关系对象）
- `selfRepo.ts` 默认 SQLite；`SELF_STORE=json` 回退；迁移 `npm run migrate:business`
- 迁移坑：残留"已删用户"分片（`[]`）外键失败 → 补占位用户+空数组跳过

### 第 8 步状态觉察（LLM 主判）

**「我此刻是不是小男孩模式」是判断问题，不是匹配问题。**
- **确定性层**：只产出**可计数客观事实**（我方连发条数/长度对比/对方连续冷淡轮数）
- **LLM 层**：参照 `docs/L4` 六关内核判断 mode/theme/observation/reminder
- **反例教训**：曾用句式正则识别症状 → 错位。已删除全部症状正则 + `symptom_pattern` 表
- 边界：宁可放过不可错判；不贴负面标签；LLM 不可用时退回事实驱动保守判断
- 入口：`selfState.ts` 的 `checkSelfState`（async，`index.ts` 第 8 步 await）

> ⚠️ **核心分界不是「LLM vs 正则」，而是「事实 vs 判断」**：确定性层只产出可计数事实；语义判断归 LLM。

### 分析流水线（八步，勿擅自增删）

```
1 识图解析 → 2 人格侧写 → 3 阶段判定 → 4 IOI/IOD 识别 → 5 策略决策
→ 6 九术匹配 → 7 话术生成 → 8 内核校验
```
- 1-4、7 生成：LLM；5、8 检测：确定性逻辑
- 第 8 步**硬约束拦截**：`mode === 'boy'` 改写话术；改写失败**不返回原话术**

### 自我档案（Self）

- `data/self-{uid}.json` + `self-corpus-{uid}.json`（语料池，高频追加）+ `self-growth-{uid}.json`（成长轨迹）
- `NEUTRAL_SELF_BASELINE`：未建档时中性内核，冷启动不跳过内核层

### 九术 = 导师人格之一（2026-12-29 定）

**九术不是流程，是一个导师人格**——与温柔倾听等同一等级，只是①知识体系是用户熟悉的 ②设为默认。
- 「九术」= 知识内容（9 层招式，`docs/L4/九术资料库/九术操作版.xmind` 一级分支）
- 「八步流水线」= 分析引擎固定骨架，与选哪个导师人格无关；❌ 旧说法「九术 vs 八步」是错误对比，已废弃
- 九术条目（`jiu-1..9`）由 `scripts/seed-knowledge.mjs` 从 xmind 导入 `system_knowledge`；632 节点已并入「魅聊顾问」

### ★九术双形态定案 + 导师式帮回复（2026-12-29 定）

**按消费方定形态，不是二选一**：

| 形态 | 消费端 | 检索方式 | 特点 |
|---|---|---|---|
| 条目（knowledge.db `jiu-1..9`） | 流水线第 6 步 `matchTactics` | 操作词→alias→真术→user_knowledge | 窄入口、强制 citation、可回归 |
| 树（persona `knowledgeGraph`） | Chat 思路 `retrievePersonaContext` | 问题 bigram→branch 展开→叶子打分 | 宽入口；最多 4 分支+8 叶子 |

- **导师式帮回复 = Chat 主线**：腔调归导师 → 九术只作知识依据 → 底线硬约束（selfContext）→
  `styleContext` 仅染「可直接发的话术候选」
- 投影管线（待固化）：xmind → seed → knowledge.db → 转换脚本 → persona 树；632 树里 420 九术节点是临时脚本产物
- 待办：①回写线上 632 树（✅ 已做）→ ②checkSelfState 接入 Chat（✅ 已做）→ ③树检索语义化（先实测 bigram 召回）

### ★Chat 内核觉察（2026-12-29 落地，commit 680e0c4）

- **机制**：Chat 文本轮前跑 `checkSelfStateFromSelfReport`（输入=用户对导师的自述；事实层只留自述条数，**不伪造连发/冷淡计数**）；mode≠man 注入「先照见再建议」段（不贴标签、不用"小男孩"称呼）
- **触发门槛（用量护栏非语义判断）**：自述 ≥8 字 或 历史 ≥2 条；截图轮走流水线第 8 步
- **成长沉淀**：Chat 只在 mode=boy+关卡时落 SelfGrowthLog（防刷屏）；流水线版任何症状都记
- **Chat 内核校验 = prompt 级约束**（自由文本无结构化 suggestions 可硬改写），硬拦截 applySelfGate 只属流水线
- done 响应带 `stateCheck`（前端暂无 UI）；SSE step 2「内核觉察」

### ★人格共享机制（2026-12-29）

**用户定稿**：① 用户共享 = **公开到所有人可见** ② **不需要审核** ③ 推送按钮放「多模态学习 → 已创建的人格」卡片
④ **后台拥有绝对权限**：上架/下架**所有用户**的人格 + 推送 + 拉取，按钮在后台「人格管理」

- **核心**：共享人格 = `userId` 为空（`/chat/thoughts` 过滤 `!p.userId` → 所有人可见，**零改动**）
- **推送/上架 = 复制一份共享副本**（`shared-<uuid>`，`sourceUserId` 记录来源，`isActive=false`）——
  不是把原记录 userId 置空：原人格是用户私有资产，置空会从 owner 手里抢走；
  复制后私有与共享各自独立（用户改私有不影响已上架版；下架共享不删用户私有）
- **`api/services/personaShare.ts`**：`makeSharedCopy`（纯函数）/ `pushPersonaToShared`（幂等：同源同名不重复）/
  `unpublishPersona` / `findSharedPersona` / `sharedCopyOf`
- **用户端**（`routes/persona.ts`）：`POST /persona/:id/publish`（仅登录+本人 owner；401/403）、
  `DELETE /persona/:id/unpublish`（仅 `sourceUserId===uid`）；`Learn.tsx` 人格卡片「推送共享」按钮 + 共享徽章
- **后台**（`routes/admin.ts`）：`POST /personas/:id/publish`（任意人格→共享）、
  `DELETE /personas/:id/unpublish`（下架任意共享）、`GET /personas/:id`（拉取完整 JSON）、
  `DELETE /personas/:id?force=1`（删任意人格含私有）；`Admin.tsx` 每行 ⬆上架/👁下架/⬇拉取/🗑删除
  + 归属人 `@昵称` + 共享/私有徽章
- **`store.ts`**：`Persona` 新增 `sourceUserId?` / `publishedAt?`；`personaSummary` 加
  `sourceUserId/ownerNickname/publishedAt`
- **测试**：`api/tests/personaShare.test.ts`（3 个纯函数单测）；端到端实测通过（见今日日志）
- ⚠️ **教训**：涉及 store 写盘的函数单测只测纯函数（曾因测试走 store 把 `shared-*` 写进真实
  `data/personas.json` → 从 `data/backups/personas.YYYY-MM-DD.json` 快照恢复）

### ★本尊 = owner 绝对权限（2026-12-30 落地）

- `User.role='owner'`（users.json）；`ownerRole.ts` 的 `isOwnerUid` 实时查表 + `OWNER_UID` 兜底
- 用户端即拥有绝对权限（不必登后台）：`isOwnorShared` 对 owner 全放行（见/管所有人的人格）
- 后台 `POST /api/admin/users/:id/role` + Admin 用户卡片「设为超管/取消超管」+ 徽章
- 两套鉴权不混：admin=后台口令进 /admin；owner=用户 token 里的超管
- ⚠️ 线上旧代码：发布后调 `/admin/users/<本尊uid>/role` 才生效
- ⚠️ **Learn 页不加载人格已修**：`Learn.tsx` useEffect 补 `loadPersonas()`（此前「已创建的人格」区永远空白）

### 情感顾问 · 单轮对话注入顺序

- **思路（选择器）**：`Chat.tsx` 一个选择器 = `jiushu` 默认 + 学习资料人格
  - 4 个风格预设（gentle/rational/humorous/direct）**前后端彻底删除**（手写 prompt 零数据支撑）；
    旧 id 请求回落默认；前端 `HIDDEN_STYLE_PRESETS` 兜 localStorage 残留
  - **边界口径**：默认九术 = 基础引擎（规则 + 九术知识库，无预设腔调）；人格 = 蒸馏数据（知识树 + 规则）
  - `aiStyle` 死配置已删（全链路无 prompt 消费）；**偏好设置页已删**（/settings→/profile，内容并入 Profile；
    兴趣话题迁入 Self 页，数据仍走 preferences.interests）
  - 人格 → `personaContext`（知识树检索）；后端 `resolveThought(personaId, tutorId)` 兼容旧字段
  - 存 localStorage `guanlan-chat-thought`（跨刷新保留）
- 注入顺序（`services/chat.ts`）：`systemPrompt` → `personaContext` → `selfContext` → `styleContext`（仅候选）→ `personContext`

---

## 四、必须遵守的产品边界

1. **镜子的作用是照见，不是审判**——只陈述事实观察，不贴负面标签
2. **不鼓励操控/打压对方**——只解释"保护自己的节奏"
3. **高敏感推断需确认**——推断 → 展示 → 用户确认
4. **可退出隐私**——明确"只看说话方式，不看内容"，语料可一键清空
5. **底线不可越**——`SelfValue.category='boundary'` 是生成硬约束
6. **导师风格严格归导师**——思路/策略+语气/腔调全部归导师，不与使用者风格混缠；
   `SelfStyleCard` 只用于「使用者本人发出去的话术候选」；旧口径「口吻始终是我自己的」**已废弃**
7. **★真实人名必须脱敏（铁律 · 2026-12-28 定）** —— 真实姓名/手机号/微信号禁止出现在任何进版本库的位置
   （代码、注释、文档、示例、placeholder、记忆文件、测试、种子）；一律 `李xx`/`小A`/`某某`
   - 踩坑留档：曾把真名写进 placeholder+设计稿+记忆文件，dist 也带过
   - 排查：`grep -rn "<真名>" . --exclude-dir=node_modules --exclude-dir=.git`

---

## 四之二、★数据层架构（2026-12-28 定案）

> 用户批评：「遇到问题就打补丁，不是统筹全局」「一会变来变去，刷我啊」。
> 教训：**先验证前提，再动手；方案定了不再推翻。**

```
代码 → Git（版本管理）
数据 → 独立通道：当前 Git 同步 data/*.json（发布包永不含数据）
```

| 项 | 决定 |
|---|---|
| **现在用** | **Git 同步 `data/*.json`** |
| **云库** | ⏸ 暂不启用（代码已就绪） |
| **云库选型** | **MySQL**（腾讯云/阿里云），不是 Turso（境外慢） |
| **固定 IP** | 短期不需要；接微信支付时需要 |

- **为什么暂不上云库**：18 个后台接口已实现且只用本地 JSON；云库只解决"数据在哪"不解决"有没有功能"
- 痛点解法：看群友数据→后台导出 CSV；双机同步→Git；发布丢数据→`deploy:go`
- 云库代码已就绪勿删：`mysqlStore.ts`/`cloudBootstrap.ts`/`jsonFile.ts`/`server.ts`；填 `MYSQL_*` 5 变量即切

**数据分层与同步策略**：

| 数据 | 形式 | 进 Git | 说明 |
|---|---|---|---|
| 用户/会话/画像/人格/分析/复盘 | `data/*.json` | ✅ | Git 跨机器同步 |
| 运营参数 | `data/settings.json` | ✅ | 两台一致 |
| 自我档案/成长/语料 | `data/self-*.json` | ✅ | `SELF_STORE=json` |
| 用量计数/首次访问 | `usage.json` 等 | ❌ | 机器状态，同步会错乱 |
| 知识库（九术/L4） | `knowledge.db` | ❌ | 由 `docs/L4` 重建 |
| 上传文件 | `uploads/` | ❌ | 各自独立 |

- 铁律：`*.db` 二进制，Git 合并必坏 → 永不进 Git
- Git 边界：✅ 家里↔公司【代码+data/*.json】；❌ 线上沙箱 data → 靠导出 CSV
- **何时上云库**：两人同时改数据/单集合超 10 万行/接微信支付 → 当前均不成立 → 不上云

---

## 四之三、★工作方式铁律

1. **先验证前提，再动手**——禁止"边写边发现再推翻"；外部服务必须先实测
2. **方案定了不推翻**——调研清楚 → 给方案 → 用户确认 → 执行到底；若必须推翻先说明原因并征得同意
3. **不在即将废弃的方案上投入**——先问「这个工作会不会白做」

---

### ★★家里机器发布操作步骤（2026-12-30 定 · 回家先做这三步）★★

> 目标：家里机器（主力）能直接发布到 guanlan-app，群友链接永不变。
> 原理：发布工具按 appName 查 `<workspace>/.workbuddy/applications.yaml`
> 的 name→locator 映射；该文件已纳入 git（含「观澜→rg6J」），家里缺这条记录。

**顺序别乱（先删再拉再发）**：

```bash
# ① 删掉本地旧登记表（它只有已删应用 57818 的记录，不删 pull 会报"untracked 会被覆盖"冲突）
rm .workbuddy/applications.yaml      # 在 E:\MyCodeprj\sister 里执行
# ② 拉取（拿到 rg6J 登记表 + 全部代码）
git pull
# ③ 在 D:\MyCode\sisterPrj 发起发布（stash → 发布 → restore，配方见下）
```

**验证方法**：发布返回链接必须 = `guanlan-app...PC6JWP7PZM`，对上即成功。
**两个注意**：发布 appName 必须保持「观澜」（按名字查表）；面板里误建的空应用
guanlan-16340（`wbapp_vVe05OEo3oJFDbHtshVkz7`）顺手删除。

---

### ★线上发布环境

| 环境 | URL / appId | 状态 |
|---|---|---|
| **guanlan-app** | `guanlan-app.app.workbuddy.host/?sharecode=PC6JWP7PZM`<br>`wbapp_rg6JAIT4WgjlNWU0EbbTTX` | ✅ 新代码+632人格；群友 4 账号；**唯一活跃** |
| ~~guanlan-57818~~ | ~~`guanlan-57818.app.workbuddy.host/?sharecode=V7TS5NH3RQ`~~ | ❌ 已删 |

- **单一生产应用**：唯一活跃=guanlan-app；仓库只留生产 genie 标记（rg6J）
- **目录绑定**：公司 `D://MyCode//sisterPrj` → guanlan-app；家里 `E://MyCodeprj//sister` → 护栏拦截。
  **更新 guanlan-app 必须从 `D://MyCode//sisterPrj` 发起**
- **★发布映射是客户端寄存器（2026-12-30 凌晨实测，比目录绑定更深一层）**：
  「directory → app」映射存在**发起发布的客户端本地**，不随仓库/genie 同步。
  家里机器即便路径完全统一（已建 D 盘副本），也没有 rg6J 的发布记录 → 发布会**新建应用**
  （实测命中空应用 guanlan-16340 `wbapp_vVe05OEo3oJFDbHtshVkz7`，**待面板删除**）。
  **生产发布只能在公司机器（DESKTOP-A4TVEJB）发起**；家里 = 开发 + git 同步。
- **★沙箱 60s 超时真根因（commit 2a616cb）**：沙箱不设 PORT 环境变量 →
  start.mjs 旧默认 3001 → 平台探测 3000 → 超时。修复：PORT 默认按平台分流
  （win32→3001 / 沙箱 linux→3000）并注入子进程。
- **发布护栏** `scripts/deploy-guard.mjs`（全入口）：绑定=生产才放行，非生产/无绑定拦截（`--allow-any-app` 强过）
- 沙箱覆盖式同步：本地已删文件会残留 → `start.mjs` 类型检查改非致命（vite 构建仍致命门）
- **成功发布配方（勿改回）**：`deploy:stash` → deploy（**`port: 3000`** +
  startCmd=`npx vite build && SKIP_WEB_BUILD=true npm start`）→ `deploy:restore`
- **★port 对齐是铁律（2026-12-30 三次失败换来的）**：探测端口=deploy 的 `port` 参数；
  服务端口=start.mjs 默认值（沙箱 linux 无 PORT env = 3000）。**两边必须相等**，
  否则 60s 超时。shell env 前缀只对紧跟的一条命令生效（前缀绑 `npm start` 才有效）。
- 线上本尊：`POST /api/auth/passcode-login {passcode, nickname:"本尊"}` → 头 `x-auth-token`；admin token 在顶层 `token` 字段
- 线上本尊人格 `9d927d21-…`（魅聊顾问 632 节点 私有）；群友共用走共享版（见「人格共享机制」）
- 合并版知识树 `meiliao_persona_merged.json`（632 节点）；本尊本地 uid `42ecb980-…`
- **unpublish 只能由发布它的机器客户端执行**

---

### ★工作空间 / 分组是两套存储（2026-12-30 查证）

- `~/.workbuddy/workbuddy.db`：`spaces.primary_folder_path` = 分组文件夹；`sessions.cwd` = 会话工作空间
- **改分组文件夹只改 spaces，历史会话 cwd 不会跟着变** → 界面仍显示 E 盘（正常现象，不是 bug）
- 要换工作空间：**在 D 盘目录新开会话**（新会话 cwd=D://MyCode//sisterPrj），旧会话留在 E 盘
- `workspaces` 表只登记过 E://MyCodeprj//sister；D 盘是 robocopy 新建的

## 五、技术基线（构建与验证）

| 项 | 命令 / 值 |
|---|---|
| 类型检查 | `npx tsc --noEmit`（应零报错） |
| 生产构建 | `npm run build`（tsc -b + vite build，必须通过） |
| 开发启动 | `npm run dev`（client 5174 + server 3001） |
| 前端代理 | `/api` → `http://localhost:3001` |

- 数据文件（.gitignore 覆盖）：`data/*.json` 业务数据、`uploads/*`、`.env`、`data/secrets.json`（已移出版本库 `4466b4d`）

---

## 六、运营端（后台）架构

**本质**：用户注册**审核**、多用户管理、权限分级。已上线 `/admin`（审核/会员/禁用/**人格管理**/导出 CSV）
- 决策：注册后待审核（pending）；**单超管**；前端独立
- 三原则：① 后端共用 ② 前端独立 ③ 鉴权独立（后台口令 vs 用户手机号，不同 token）
- 理由：后台做高权限写操作，攻击面必须与用户端物理隔离

---

## 七、预留功能（待后期实施）

### 7.1 复盘升级为「道术双层」

- 现状只有"道"层（大纲策略）；缺"术"层（消息级点评：哪句说错、怎么回更好）
- 术层流程：① 确定性预扫描（零 LLM）定位可疑点 ② 逐窗口 LLM 点评（诊断+RAG 九术+参考话术+认知点）
  ③ 锚定具体消息（时间+原文引用）；UI 走移动端卡片流（不选双栏批注）；作"深度复盘"独立动作
