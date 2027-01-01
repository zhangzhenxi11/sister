# 观澜 · 项目长期记忆

> 跨会话有效的项目约定、架构决策与技术基线；流水账见 `YYYY-MM-DD.md`。
> 维护：单条 ≤3 行，同主题合并，旧流水账沉淀后删除。

---

## 一、项目定位与设计思想

**观澜**（`package.json` 名 `trae-project`）——「个人情感辅助 AI」。

### Self（用户自己）中心化

```
了解自己（采集）→ 模仿自己（生成）→ 成长自己（沉淀）
```

- **核心判据**：`TA` 是变量，`我` 是常量。关系会结束，"我"要带到下一段
- `Person` 数据可清空/可丢弃；`Self` 数据必须累积、跨关系保留
- 数据挂哪存疑时问：**关系结束后它还有价值吗？**

### 主命题：道-术投射

> 每个行为/心理活动都是内核（L4）的表现；L1/L2 是道的投影。

| 层 | 内容 | 性质 |
|---|---|---|
| L1 技巧 | 话术模板 | 术 |
| L2 策略 | 推进节奏、IOI/IOD（规则引擎承载） | 术 |
| L3 认知 | 两性心理、沟通结构 | 理 |
| L4 内核 | 恋爱本质、我要什么 | 道（决定一切） |

- **脱离 L4 谈 L1/L2 = 教会小男孩更熟练地讨好**（所有话术工具的共同陷阱）
- 同一句"我在忙"：小男孩模式 = 逃避性后撤；男人模式 = 节奏性后撤
- L4 资料库：`docs/L4/`（首份 `01-泡妞的本质.md`）

---

## 二、文档索引

| 文档 | 用途 |
|---|---|
| `docs/自我模型设计.md` | 中心思想、Self 数据模型、采集、八步流水线 |
| `docs/自我提升规划.md` | 改造清单 P0-P3 |
| `docs/L4/README.md` | L4 资料索引 + 六关卡表 + 落地边界 |
| `docs/L4/九术资料库/` | xmind + 魅男笔记等 PDF（九术人格蒸馏原料） |
| `docs/L4/案例分析/` | 49 篇案例 PDF（含聊天截图；6 主题）——要视觉转录+保留原话 |
| `docs/L5/` | 长期关系资料：3 docx+4 PDF+3 PNG——**用户想用时蒸馏** |
| `CODE_WIKI.md` | 代码级架构说明（部分过时） |

**腾讯文档（云端，编辑即保存，不在 git）**

| 文档 | 链接 · file_id | 用途 |
|---|---|---|
| 观澜·需求进度表（表格） | `docs.qq.com/sheet/DRkh2Y2F1SkRyU2xN` · FHvcauJDrSlM | 需求总表 |
| 观澜·功能全景与优化路线 | `docs.qq.com/aio/DRkxzUkhFTnZpWHpp` · FLsRHENviXzi | 总览/待办/已知问题 |

- 维护走 `tencent-docs` skill；⚠️ 建 smartcanvas 用 `markdown` 偶发带模板内容

---

## 三、核心架构约定

### 鉴权体系（统一，勿另造）

- 用户端：手机号验证码登录（`api/routes/auth.ts`）+ JWT；中间件 `optionalAuth` / `requireAuth`
- 归属：`api/services/ownership.ts` 的 `requireOwner` / `currentOwner` —— **复用 req.user.uid**
- ❌ 禁止为某模块单独造 key/token 体系
- 请求链内取 uid：`llmContext.ts` 的 `LlmOverride.userId`
- **自定义头用 `x-auth-token`**（`Authorization` 会被网关覆盖）

### 双库架构（SQLite）

| 库 | 文件 | 职责 | 主要表 |
|---|---|---|---|
| 知识库 | `data/knowledge.db` | 知识数据 | system_knowledge / user_knowledge / tactic_alias / l4_chapter |
| 业务库 | `data/business.db` | 业务数据 | users / persons / self_* / analyses / reviews / conversations / materials / personas |

- 拆表：价值/语料/成长/实体主表；存 JSON：dialog/signals/decision/tactics/suggestions/messages/styleCard/portrait/preferences/llmConfig
- `selfRepo.ts` 默认 SQLite；`SELF_STORE=json` 回退；迁移 `npm run migrate:business`
- 迁移坑：残留"已删用户"分片（`[]`）外键失败 → 补占位用户+空数组跳过

### ★数据库定位（最高原则）

**数据库存「数据」（名词），不存「逻辑」（动词）。**
- ❌ 正则、阈值、if-then 规则 → 属代码或 AI 判断，不入库
- ✅ 九术条目、L4 章节、用户语料、成长记录 → 才进库
- 存疑先问：**这是数据还是逻辑？**

### 知识库层（九术）

- **体系层级**：真九术（xmind 一级分支：第一术 女性解码 … 第九术 心性融合）= 主体；
  操作细节（rules.yaml：冷冻/冷读/升级术/卸防/反筛选/推拉/故事植入/框架控制/稀缺展示）= 附属
- 第 6 步检索链：操作词→tactic_alias→真术→system_knowledge→user_knowledge；全未命中才提示"暂无"，禁止编造出处
- 种子唯一编辑入口 `docs/L4/`（改后跑 `npm run seed:knowledge`，hash 幂等）
- ⚠️ `tactic_alias` 9 条仅「推拉」精确命中，其余为语义推测

### L4 内化层

- `knowledge/l4.ts` 的 `buildTheoryBlock` → 第 8 步改写 prompt 注入「L4 内核依据」
- 症状→关卡 `SYMPTOM_THEME`：`seeking_approval→approval`、`fear_of_disconnect→disconnect`、`over_explaining→self_proof`
- 成长链路：`routes/analyze.ts` 的 `persistGrowthIfNeeded`
- 维护：改 `docs/L4` → 跑 seed → 理论/提醒/成长随之更新

### 第 8 步状态觉察（LLM 主判）

**「我此刻是不是小男孩模式」是判断问题，不是匹配问题。**
- 确定性层：只产**可计数客观事实**（连发条数/长度对比/冷淡轮数）；LLM 层：参照 L4 六关判断 mode/theme/observation/reminder
- 反例：曾用句式正则识别症状 → 错位，已删全部症状正则 + `symptom_pattern` 表
- 边界：宁可放过不可错判；不贴标签；LLM 不可用时保守判断
- 入口 `selfState.ts` 的 `checkSelfState`（`index.ts` 第 8 步 await）
- ⚠️ **核心分界不是「LLM vs 正则」，而是「事实 vs 判断」**

### 分析流水线（八步，勿擅自增删）

```
1 识图解析 → 2 人格侧写 → 3 阶段判定 → 4 IOI/IOD 识别 → 5 策略决策
→ 6 九术匹配 → 7 话术生成 → 8 内核校验
```
- 1-4、7 生成：LLM；5、8 检测：确定性逻辑
- 第 8 步**硬约束拦截**：`mode==='boy'` 改写话术；改写失败**不返回原话术**

### 自我档案（Self）

- `data/self-{uid}.json` + `self-corpus-{uid}.json`（语料池）+ `self-growth-{uid}.json`（成长轨迹）
- `NEUTRAL_SELF_BASELINE`：未建档时中性内核，冷启动不跳过内核层

### 九术 = 导师人格之一（2026-12-29 定）

**九术不是流程，是一个导师人格**（与温柔倾听同等级，①知识体系熟悉 ②设默认）
- 「九术」= 知识内容（`九术操作版.xmind` 一级分支）；「八步」= 引擎骨架，与选导师无关
- ❌ 旧说法「九术 vs 八步」已废弃；九术条目 `jiu-1..9` 由 seed 导入；632 节点并入「魅聊顾问」

### ★九术双形态（2026-12-29 定）

**按消费方定形态，不是二选一**：

| 形态 | 消费端 | 检索方式 | 特点 |
|---|---|---|---|
| 条目（`jiu-1..9`） | 流水线第 6 步 `matchTactics` | 操作词→alias→真术→user_knowledge | 窄入口、强制 citation、可回归 |
| 树（persona `knowledgeGraph`） | Chat `retrievePersonaContext` | 问题 bigram→branch→叶子打分 | 宽入口；最多 4 分支+8 叶子 |

- **导师式帮回复 = Chat 主线**：腔调归导师 → 九术作知识依据 → 底线硬约束 → `styleContext` 仅染话术候选
- 投影管线（待固化）：xmind→seed→knowledge.db→转换脚本→persona 树；632 树里 420 节点是临时产物
- 待办：树检索语义化（先实测 bigram 召回）

### ★人格蒸馏链路（2026-12-31 案例资料吸收改造）

- `processPdf` 内嵌图视觉转录 → `distillPersonaMaterials` 每份资料各自一棵树（branch 相似度≥0.55 归并；600 字块/80 重叠）
- 质量硬规则：案例必须**原话保留在 evidence（≤200 字）**、每条 point 必挂 evidence；验收 `scripts/verify-persona.mjs`（旧 26% ❌ → 新 100% ✅）
- ⚠️ 弱点：evidence 注入被截断（已 160 字）；49 篇不合并；theme 专名会被归「综合」；人格定位只看前 60 条观点×1 次 LLM
- ★总图（B 方案）：`mapChapters` → `attachChapterMap` → map-root → chapter → root(branch) → leaf；章数=资料数
- ★情境化：`KnowledgeNode.when`（什么局面下用）；检索前置 `〔情境：…〕`；实测 6/6 叶带 when

### ★Chat 内核觉察（commit 680e0c4）

- Chat 文本轮前跑 `checkSelfStateFromSelfReport`（事实层只留自述条数，**不伪造连发/冷淡计数**）；mode≠man 注入「先照见再建议」
- 触发门槛（用量护栏非语义判断）：自述 ≥8 字 或 历史 ≥2 条；截图轮走流水线第 8 步
- 成长沉淀：Chat 只在 mode=boy+关卡时落 SelfGrowthLog（防刷屏）；流水线版任何症状都记
- Chat 内核校验 = prompt 级约束；硬拦截 `applySelfGate` 只属流水线
- done 响应带 `stateCheck`（前端暂无 UI）；SSE step 2「内核觉察」

### ★人格共享机制

**用户定稿**：① 用户共享 = 公开到所有人可见 ② 不需审核 ③ 推送按钮在「多模态学习→已创建的人格」卡片 ④ 后台拥有绝对权限

- **核心**：共享人格 = `userId` 为空（`/chat/thoughts` 过滤 `!p.userId` → 所有人可见，零改动）
- **推送/上架 = 复制共享副本**（`shared-<uuid>`，`sourceUserId` 记来源）——不置空原记录 userId（原人格是用户私有资产）；私有与共享各自独立
- `api/services/personaShare.ts`：`makeSharedCopy`（纯函数）/ `pushPersonaToShared`（幂等）/ `unpublishPersona` / `findSharedPersona` / `sharedCopyOf`
- 用户端：`POST /persona/:id/publish`、`DELETE /persona/:id/unpublish`（仅本人）；`Learn.tsx` 卡片按钮+共享徽章
- 后台：`POST /personas/:id/publish`、`DELETE /personas/:id/unpublish`、`GET /personas/:id`（拉取）、`DELETE ?force=1`；`Admin.tsx` 每行 ⬆上架/👁下架/⬇拉取/🗑删除
- `store.ts`：`Persona` 增 `sourceUserId?` / `publishedAt?`；`personaSummary` 同步
- ⚠️ 教训：涉及 store 写盘的函数单测只测纯函数（曾把 `shared-*` 写进真实 data → 从 backups 快照恢复）

### ★本尊 = owner 绝对权限

- `User.role='owner'`；`ownerRole.ts` 的 `isOwnerUid` 实时查表 + `OWNER_UID` 兜底
- 用户端即拥有绝对权限：`isOwnorShared` 对 owner 全放行
- 后台 `POST /api/admin/users/:id/role` + Admin「设为超管/取消超管」
- 两套鉴权不混：admin = 后台口令进 /admin；owner = 用户 token 里的超管
- ⚠️ 线上旧代码：发布后调 `/admin/users/<本尊uid>/role` 才生效
- ⚠️ **Learn 页不加载人格已修**：`Learn.tsx` useEffect 补 `loadPersonas()`

### 情感顾问 · 单轮对话注入顺序

- 选择器（`Chat.tsx`）：`jiushu` 默认 + 学习资料人格；4 风格预设（gentle/rational/humorous/direct）**已删**，旧 id 回落默认
- **边界口径**：默认九术=基础引擎（规则+九术知识库）；人格=蒸馏数据（知识树+规则）
- `aiStyle` 死配置已删；**偏好设置页已删**（/settings→/profile，兴趣话题迁入 Self 页）
- 人格 → `personaContext`；`resolveThought(personaId,tutorId)` 兼容旧字段；localStorage `guanlan-chat-thought`
- 注入序：`systemPrompt`→`personaContext`→`selfContext`→`styleContext`→`personContext`

---

## 四、产品边界（必须遵守）

1. **镜子的作用是照见，不是审判**——只陈述事实观察，不贴负面标签
2. **不鼓励操控/打压对方**——只解释"保护自己的节奏"
3. **高敏感推断需确认**——推断 → 展示 → 用户确认
4. **可退出隐私**——"只看说话方式，不看内容"，语料可一键清空
5. **底线不可越**——`SelfValue.category='boundary'` 是生成硬约束
6. **导师风格严格归导师**——思路/策略+语气/腔调全归导师，不与使用者风格混缠；`SelfStyleCard` 只用于「使用者本人发出的话术候选」；旧口径「口吻始终是我自己的」已废弃
7. **★真实人名必须脱敏（铁律）** —— 真实姓名/手机号/微信号禁止出现在任何进版本库的位置（代码、注释、文档、示例、placeholder、记忆文件、测试、种子）；一律 `李xx`/`小A`/`某某`
   - 踩坑：曾把真名写进 placeholder + 设计稿 + 记忆文件，dist 也带过
   - 排查：`grep -rn "<真名>" . --exclude-dir=node_modules --exclude-dir=.git`

---

## 七、★线上发布

### 环境

| 环境 | URL / appId | 状态 |
|---|---|---|
| **guanlan-app** | `guanlan-app.app.workbuddy.host/?sharecode=PC6JWP7PZM`<br>`wbapp_rg6JAIT4WgjlNWU0EbbTTX` | ✅ 唯一活跃 |
| ~~guanlan-57818~~ | ~~sharecode=V7TS5NH3RQ~~ | ❌ 已删 |

- **目录绑定**：公司 `D://MyCode//sisterPrj` → guanlan-app；家里 `E://MyCodeprj//sister` → 护栏拦截
- **更新 guanlan-app 必须从 `D://MyCode//sisterPrj` 发起**
- **★发布映射是客户端寄存器**：「directory → app」映射在**发起发布的客户端本地**，不随仓库同步。
  家里发布会**新建应用**（曾命中空应用 guanlan-16340）。**生产发布只能在公司机器发起**；家里=开发+git 同步
- **unpublish 只能由发布它的机器客户端执行**

### 成功配方（勿改回）

```
deploy:stash → deploy（port: 3000 +
startCmd = `npx vite build && SKIP_WEB_BUILD=true npm start`）→ deploy:restore
```

- **★port 对齐是铁律（三次失败换来）**：探测端口=deploy 的 `port` 参数；服务端口=start.mjs 默认值（沙箱 linux 无 PORT env=3000）。**两边必须相等**否则 60s 超时
- **沙箱 60s 超时真根因**（commit 2a616cb）：沙箱不设 PORT → start.mjs 旧默认 3001 → 平台探测 3000 → 超时。修复：PORT 按平台分流（win32→3001 / linux→3000）并注入子进程
- shell env 前缀只对紧跟的一条命令生效（前缀绑 `npm start` 才有效）
- 沙箱覆盖式同步：本地已删文件会残留 → `start.mjs` 类型检查改非致命（vite 构建仍致命门）
- 发布护栏 `scripts/deploy-guard.mjs`（全入口）：绑定=生产才放行；`--allow-any-app` 强过
- 验证：发布返回链接必须 = `...PC6JWP7PZM`

### 家里机器发布（回家先做这三步，顺序别乱）

```bash
rm .workbuddy/applications.yaml   # 删本地旧登记表（否则 pull 报 untracked 冲突）
git pull                          # 拿 rg6J 登记表 + 代码
# 在 D:\MyCode\sisterPrj 发起发布（stash → 发布 → restore）
```

### 线上账号

- 本尊登录：`POST /api/auth/passcode-login {passcode, nickname:"本尊"}` → 头 `x-auth-token`；admin token 在顶层 `token`
- 本尊人格 `9d927d21-…`（魅聊顾问 632 节点 私有）；群友共用走共享版
- 合并版知识树 `meiliao_persona_merged.json`（632 节点）；本尊本地 uid `42ecb980-…`

---

## 五、★数据层架构

> 用户批评：「遇到问题就打补丁，不是统筹全局」「一会变来变去，刷我啊」。

```
代码 → Git（版本管理）
数据 → 独立通道：Git 同步 data/*.json（发布包永不含数据）
```

| 项 | 决定 |
|---|---|
| 现在用 | **Git 同步 `data/*.json`** |
| 云库 | ⏸ 暂不启用（代码已就绪） |
| 云库选型 | **MySQL**（腾讯云/阿里云），不是 Turso（境外慢） |
| 固定 IP | 短期不需要；接微信支付时需要 |

- 暂不上云库：18 个后台接口已实现且只用本地 JSON；云库只解决"数据在哪"不解决"有没有功能"
- 痛点解法：看群友数据→导出 CSV；双机同步→Git；发布丢数据→`deploy:go`
- 云库代码勿删：`mysqlStore.ts`/`cloudBootstrap.ts`/`jsonFile.ts`/`server.ts`；填 `MYSQL_*` 即切

| 数据 | 形式 | 进 Git |
|---|---|---|
| 用户/会话/画像/人格/分析/复盘 | `data/*.json` | ✅ |
| 运营参数 | `data/settings.json` | ✅ |
| 自我档案/成长/语料 | `data/self-*.json` | ✅ |
| 用量计数/首次访问 | `usage.json` 等 | ❌ 机器状态 |
| 知识库（九术/L4） | `knowledge.db` | ❌ 由 docs/L4 重建 |
| 上传文件 | `uploads/` | ❌ |

- 铁律：`*.db` 二进制，Git 合并必坏 → 永不进 Git
- Git 边界：✅ 家里↔公司【代码+data/*.json】；❌ 线上沙箱 data → 靠导出 CSV
- **何时上云库**：两人同时改数据 / 单集合超 10 万行 / 接微信支付 → 当前均不成立

---

## 六、★工作方式铁律

1. **先验证前提，再动手**——禁止"边写边发现再推翻"；外部服务必须先实测
2. **方案定了不推翻**——调研清楚 → 给方案 → 用户确认 → 执行到底；必须推翻时先说明原因并征得同意
3. **不在即将废弃的方案上投入**——先问「这个工作会不会白做」

---

## ★资料层级的真实含义（2026-12-31 用户澄清）

- **「L4 / L5」不是系统里的固定层级，只是「蒸馏语料」所属的资料类别**（作者自己的区分）。
  用户用什么资料蒸馏，得到的就是什么级别的人格——**不存在"给流水线加 L4/L5 路由"这回事**；
  现有「人格路由」已覆盖：选谁的人格，就用谁的知识（资料决定人格，人格决定回复）。
- **资料类别对照**：`docs/L4/`（九术/魅男笔记/网聊速成班）→ 脱单级人格（陌生→情侣）；
  `docs/L5/`（长期关系三阶段/蜜月期危机/稳定期升维）→ 长期关系级人格（情侣后维护/升华）。
- **当前脱单级人格（魅聊顾问）尚未到位（用户 12-31 指出）**：① 不是「帝王人格」（掌控感基调没立起来）；
  ② 舔狗味残留（P0 反讨好目前只覆盖图片分析回复，文字分支待查）；③ **能量平衡 + 心理博弈**最缺
  （投入对等、推拉节奏、框架博弈）。
- 待办：① 脱单级人格补「能量平衡/心理博弈」；② L5 资料可蒸馏成新人格（需要时）——**不是"接 L5 到流水线"**。

---

## ★★ 阶段流 / 点线面（2027-01-01 用户核心意图 · 优先读）

> 这是最近几轮对话的**主线**：用户认为 AI「把资料当查表、不会内化」。到了新电脑先读这一节。

### 用户的原话（意图基准，别曲解）

- 「人格给的回复为啥不遵循底层逻辑来（前期的能量平衡，框架争夺，舒适感，安全感，前中深层次聊天，推拉，破废测）这种思维来呢，人家回几个字，你一下回十几个字😓？这明显没学会资料里知识。」
- 「我严重怀疑目前 ai 只是把资料当查表了，并没有学会和自我内化点，知识一定是有点到线，再到图的知识图谱在任何里的！」
- 「我说的那些名词是举例子而已，我没说全还有很多……我需要你理解资料里的说的底层逻辑呀，一个从陌生人到聊到情侣的，推进关系的循序和技巧话术，更重要的是技术后的逻辑。」
- 「魅男笔记（九术知识体系），底层逻辑，网恋速成班其实都是叫魅男的导师资料，**也就是一个人格**。后面的 AI 伴侣 49 篇文件不是魅男导师的，**是独立的人格。不要混在一起！**」
- 「魅男导师的阶段流：九术更偏向于长期打法，速约五术更偏短期打法……我倾向于把这些**分开来**，不然太乱了。当然目前恋爱学也不咋分长短期可切换了，要灵活一点。」
- 「你落盘的 md 文件，也不是人格吧，只是让我查看你的点线面数据是吧」→ 用户要的是**真正进 Persona 的 frames 字段**，md 只是草稿。**「可以，按方案 A 来，先出 md 草稿」** ✅ 已做。

### 诊断（根因，已查证）

`api/services/chat.ts` 里把人格写成：
```
# 参考资料（人格：知识来源，仅作思路参考）
{personaContext}
注意：以上是你的「知识来源／思路依据」…但你的说话风格仍按你自己的导师风格…
```
+ `retrievePersonaContext` 只取 `maxLeaves: 8` 条**孤立叶子**（无顺序、无体系）+ `DEFAULT_SYSTEM_PROMPT` 说「温暖耐心、给实用建议」→ 模型按默认回长文、把人格当引文。
**= 只喂了 8 个「点」，没喂「线」和「面」。**

### 点线面定义（用户的术语 → 落地结构）

| 层 | 用户说的 | 数据形态 |
|---|---|---|
| 点 | 观点/技巧 | 现有 `knowledgeGraph` 叶子（concept + when + evidence）✅ 已有 |
| 线 | 推进顺序（阶段流） | `frames.nodes[]`：按 order 的阶段，每阶段 whatToDo/why/keyPoints/evidence |
| 面 | 贯穿原则 | `frames.principles[]`：跨阶段的底层逻辑（如「投资与框架成反比」） |
| 关系 | 阶段之间「先→后」 | 资料原话：后阶段可用前阶段方法，前阶段不能用后阶段方法（不可跳级） |

### 资料归属（⚠️ 用户纠正过，勿混）

| 人格 | 资料 | 备注 |
|---|---|---|
| **魅男导师**（同一人，多份资料） | `docs/L4/九术资料库/`：魅男笔记.pdf、底层逻辑.pdf、网聊速成班——笔记.pdf、九术操作版.xmind | 「魅惑九术」= **长期线**；「速约五术」= **短期线**；两者分开 |
| **AI伴侣**（独立人格） | `docs/L4/案例分析/` 49 篇 | 是「聊天技巧库」不是阶段流；**别套魅男的阶段流** |
| 其他 | `docs/L4/01-泡妞的本质.md`、`迷男方法.pdf`、`docs/L5/` 7 份 | 各自独立 |

### 已产出（commit 7dbc185，已 push）

- `docs/L4/体系/魅男导师-长期线.md`：魅惑九术 **12 阶段**（女性解码三冲突 → 八大分类 → 帝王/浪子属性 → 释放人物属性与属性颠覆 → 吸引破解 → 诱饵呈现 → 初始驯服 → 门槛设定 → 极限引诱 → 人格颠覆 → 灵魂协议 → 心性融合）+ 14 原则
- `docs/L4/体系/魅男导师-短期线.md`：速约五术 **5 阶段**（撒网术→强筛术→破局术→引诱术→定位术）+ 6 原则；**定位术 = 长短期切换点**（原文：长期重时间沉淀安全感 / 短期重繁衍价值筛选诱惑）
- `docs/L4/体系/通用原则.md`：跨战略 7 条（投资与框架成反比 / 不跪舔保持强者框架 / 窗口决定推进时机 / 吸引是过程非开关 / 无需求心态 / 先判断当下属性 / 关系是流程化不可跳级）
- 每阶段都带 **做什么 / 为什么 / 关键点 / 原文依据**（逐字可查，实验已验证：底层逻辑→8 阶段+6 原则；魅男笔记→9 节；速约五术→5 步）
- 抽取 prompt 已验证可用：`你是知识结构分析师…还原推进体系（阶段流+why）…evidence 必须逐字可查`（单次 1.2 万字/段，maxTokens 需 6000+，会截断后加倍重试）

### 方案 A（用户已选 · **下一步要做**）

1. **给 `Persona` 加 `frames` 字段**（`api/data/store.ts`）：
   ```ts
   frames?: {
     kind: 'long' | 'short';
     name: string;                     // 「魅男导师·长期线（魅惑九术）」
     nodes: Array<{ stage: string; order: number; whatToDo: string; why: string; keyPoints: string[]; evidence: string }>;
     principles: Array<{ name: string; why: string; evidence: string }>;
   }[];
   ```
2. **导入脚本**：读 `docs/L4/体系/*.md` → 灌进对应人格的 `frames`（相当于「seed-knowledge」的做法；md 是源文件，改 md 再灌）
3. **改检索/注入**（`personaDistill.ts` 的 `retrievePersonaContext` / `chat.ts` 的 `buildPersonaContext`）：
   - 不再取 8 条散点；按「**当前战略（长/短）→ 当前阶段**」端出整条线：阶段名 + whatToDo + why + keyPoints + 依据
   - 注入时把「参考资料…仅作思路参考」改成「**你就是这个人格本人，按这套体系判断**」
   - 加「对等回复」约束：对方回几个字→话术长度对等（从阶段逻辑推出来，不是硬规则）
4. **验收**：拿真实场景问 → 看回复是否「遵循阶段 + 对等 + 不超阶段推进」

### 待用户确认（做 1 之前）

- 长期线 **12 阶段** 还是合回「九术 9 节」？通用原则 7 条独立文件还是并进两条线？
- 魅男导师人格在线上是哪一个？（线上「魅聊顾问」632 节点是旧版；「AI伴侣」是 49 篇那一个）

### 相关待办（来自进度表 + 架构图，2027-01-01 盘点）

- P0：L4 补「能量平衡 + 心理博弈」→ **现在有了新答案：不是单独补规则，而是阶段流 + 原则（本轮已在做）**
- P0：L4「帝王人格」基调 / 舔狗味残留（文字分支）
- P1：L5 长期关系资料（docs/L5/ 7 份）蒸馏成人格
- P1：T9 人格检索 bigram 字面匹配 → 语义化（LLM 选章 / embedding）
- P1：复盘·术层（消息级点评，唯一「已设计未开发」）
- P2：T10 人格纠错闭环；LLM 60s 超时兜底 + 内测告知弹层
- 工程债：T1 JSON 全量同步写无锁；T5 日志仅 stdout

---

## 八、工作空间 / 分组（两套存储）

- `~/.workbuddy/workbuddy.db`：`spaces.primary_folder_path` = 分组文件夹；`sessions.cwd` = 会话工作空间
- 改分组文件夹只改 spaces，历史会话 cwd 不变 → 界面仍显示旧盘（正常现象，不是 bug）
- 换工作空间：**在目标目录新开会话**

## 九、技术基线

| 项 | 命令 / 值 |
|---|---|
| 类型检查 | `npx tsc --noEmit`（应零报错） |
| 生产构建 | `npm run build`（tsc -b + vite build，必须通过） |
| 开发启动 | `npm run dev`（client 5174 + server 3001） |
| 前端代理 | `/api` → `http://localhost:3001` |

- `.gitignore` 覆盖：`data/*.json` 业务数据、`uploads/*`、`.env`、`data/secrets.json`（已移出版本库 `4466b4d`）

---

## 十、运营端（后台）

已上线 `/admin`（审核/会员/禁用/人格管理/导出 CSV）

- 注册后待审核（pending）；**单超管**；前端独立
- 三原则：后端共用 / 前端独立 / 鉴权独立（后台口令 vs 用户手机号）
- 理由：后台做高权限写操作，攻击面须与用户端物理隔离

---

## 十一、预留功能

### 复盘升级为「道术双层」

- 现状只有"道"层（大纲策略）；缺"术"层（消息级点评：哪句说错、怎么回更好）
- 术层流程：① 确定性预扫描（零 LLM）定位可疑点 ② 逐窗口 LLM 点评（诊断+RAG 九术+参考话术+认知点）③ 锚定具体消息（时间+原文引用）
- UI 走移动端卡片流（不选双栏批注）；作为"深度复盘"独立动作

---

## 十二、外部沉淀

| 资产 | 位置 | 说明 |
|---|---|---|
| **小西（Cici）· app小白助手** | `~/.workbuddy/plugins/marketplaces/my-experts/plugins/qingliang-app-coach/` | 面向非程序员：默认「一个网页+浏览器本地+一条链接」，零成本零注册；**不推销技术栈，但绕不开的概念用大白话解释（解释≠推荐，人话在前名词在后）**，附 12 词白话词典 + 7 类 30 条踩坑清单。已注册到 my-experts 市场（花名「小西」、职业「app小白助手」，目录/name 不变） |
