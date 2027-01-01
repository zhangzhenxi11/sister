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

- `docs/自我模型设计.md`（中心思想/Self 模型/八步）、`docs/自我提升规划.md`（P0-P3）、`CODE_WIKI.md`（部分过时）
- `docs/L4/九术资料库/`（xmind+PDF 蒸馏原料）、`docs/L4/案例分析/`（49 篇含截图，要视觉转录+原话）、
  `docs/L5/`（长期关系 3 docx+4 PDF+3 PNG）、`docs/L4/README.md`（索引+六关表）
- **腾讯文档（云端，不在 git）**：需求进度表 `docs.qq.com/sheet/DRkh2Y2F1SkRyU2xN`·FHvcauJDrSlM；
  功能全景 `docs.qq.com/aio/DRkxzUkhFTnZpWHpp`·FLsRHENviXzi；维护走 `tencent-docs` skill

---

## 三、核心架构约定

### 鉴权体系（统一，勿另造）

- 用户端：手机号验证码登录（`auth.ts`）+ JWT；中间件 `optionalAuth`/`requireAuth`；归属 `ownership.ts`（复用 req.user.uid）
- ❌ 禁止为某模块单独造 key/token；请求链取 uid：`llmContext.ts` 的 `LlmOverride.userId`；**头用 `x-auth-token`**（Authorization 会被网关覆盖）

### 双库架构（SQLite）

| 库 | 文件 | 主要表 |
|---|---|---|
| 知识库 | `data/knowledge.db` | system_knowledge / user_knowledge / tactic_alias / l4_chapter |
| 业务库 | `data/business.db` | users / persons / self_* / analyses / reviews / conversations / materials / personas |

- 拆表：价值/语料/成长/实体主表；存 JSON：dialog/signals/decision/tactics/suggestions/messages/styleCard/portrait/preferences/llmConfig
- `selfRepo.ts` 默认 SQLite；`SELF_STORE=json` 回退；迁移 `npm run migrate:business`；
  迁移坑：残留"已删用户"分片（`[]`）外键失败 → 补占位用户+空数组跳过

### ★数据库定位

**存「数据」（名词），不存「逻辑」（动词）。** ❌ 正则/阈值/if-then 属代码或 AI 判断，不入库；✅ 九术条目/L4 章节/语料/成长记录才进库；存疑先问：**这是数据还是逻辑？**

### 知识库层（九术）

- 层级：真九术（xmind 一级分支 第一术 女性解码…第九术 心性融合）= 主体；操作细节（rules.yaml）= 附属
- 第 6 步检索链：操作词→tactic_alias→真术→system_knowledge→user_knowledge；全未命中才提示"暂无"，禁止编造
- 种子唯一入口 `docs/L4/`（改后 `npm run seed:knowledge`，hash 幂等）；⚠️ `tactic_alias` 9 条仅「推拉」精确命中

### L4 内化层

- `knowledge/l4.ts` 的 `buildTheoryBlock` → 第 8 步改写 prompt 注入「L4 内核依据」；成长链路 `routes/analyze.ts` 的 `persistGrowthIfNeeded`
- 症状→关卡 `SYMPTOM_THEME`：seeking_approval→approval、fear_of_disconnect→disconnect、over_explaining→self_proof
- 维护：改 `docs/L4` → 跑 seed

### 第 8 步状态觉察（LLM 主判）

**「我此刻是不是小男孩模式」是判断问题，不是匹配问题。**
- 确定性层只产**可计数客观事实**；LLM 层参照 L4 六关判 mode/theme/observation/reminder
- 反例：曾用句式正则识别症状 → 已删全部症状正则 + `symptom_pattern` 表
- 边界：宁可放过不可错判、不贴标签、LLM 不可用保守判断；入口 `selfState.ts` `checkSelfState`（第 8 步 await）
- ⚠️ **核心分界不是「LLM vs 正则」，而是「事实 vs 判断」**

### 分析流水线（八步，勿擅自增删）

```
1 识图解析 → 2 人格侧写 → 3 阶段判定 → 4 IOI/IOD 识别 → 5 策略决策
→ 6 九术匹配 → 7 话术生成 → 8 内核校验
```
- 1-4、7 生成：LLM；5、8 检测：确定性逻辑
- 第 8 步**硬约束拦截**：`mode==='boy'` 改写话术；改写失败**不返回原话术**

### 自我档案（Self）

- `data/self-{uid}.json` + `self-corpus-{uid}.json` + `self-growth-{uid}.json`；`NEUTRAL_SELF_BASELINE` 冷启动不跳过内核层

### 九术 = 导师人格之一（2026-12-29 定）

**九术不是流程，是一个导师人格**（①知识体系熟悉 ②设默认）
- 「九术」=知识内容（`九术操作版.xmind` 一级分支）；「八步」=引擎骨架；❌「九术 vs 八步」旧说法已废弃；632 节点并入「魅聊顾问」

### ★九术双形态（12-29）

**按消费方定形态，不是二选一**：

| 形态 | 消费端 | 检索 | 特点 |
|---|---|---|---|
| 条目 `jiu-1..9` | 第 6 步 `matchTactics` | 操作词→alias→真术→user_knowledge | 窄入口、强制 citation |
| 树 knowledgeGraph | Chat `retrievePersonaContext` | 问题 bigram→branch→叶子 | 宽入口；4 分支+8 叶子 |

- **导师式帮回复 = Chat 主线**：腔调归导师 → 九术作依据 → 底线硬约束 → styleContext 仅染话术候选
- 投影管线（待固化）：xmind→seed→knowledge.db→转换脚本→persona 树；632 树里 420 节点是临时产物

### ★人格蒸馏链路（12-31）

- `processPdf` 内嵌图视觉转录 → `distillPersonaMaterials` 每份资料一棵树（branch 相似度≥0.55 归并；600 字块/80 重叠）
- 硬规则：案例必须**原话保留在 evidence（≤200 字）**、每条 point 必挂 evidence；验收 `scripts/verify-persona.mjs`
- ⚠️ 弱点：evidence 注入截断（已 160 字）；49 篇不合并；theme 专名归「综合」；人格定位只看前 60 观点×1 LLM
- 总图：`mapChapters`→`attachChapterMap`→map-root→chapter→root→branch→leaf；章数=资料数
- 情境化：`KnowledgeNode.when`；检索前置 `〔情境：…〕`

### ★Chat 内核觉察（680e0c4）

- Chat 文本轮前跑 `checkSelfStateFromSelfReport`（事实层只留自述条数，**不伪造连发/冷淡计数**）；mode≠man 注入「先照见再建议」
- 门槛：自述 ≥8 字 或 历史 ≥2 条；截图轮走流水线第 8 步
- 成长沉淀：Chat 只在 mode=boy+关卡落 SelfGrowthLog；流水线版任何症状都记
- Chat 内核校验=prompt 级；硬拦截 `applySelfGate` 只属流水线；done 带 `stateCheck`

### ★人格共享机制

**用户定稿**：① 公开到所有人可见 ② 不需审核 ③ 按钮在「多模态学习→已创建的人格」卡片 ④ 后台拥有绝对权限

- **核心**：共享人格 = `userId` 为空（`/chat/thoughts` 过滤 `!p.userId` → 所有人可见，零改动）
- **推送/上架 = 复制共享副本**（`shared-<uuid>`，`sourceUserId`）——不置空原记录 userId（会抢走用户私有资产）
- `personaShare.ts`：`makeSharedCopy`（纯函数）/`pushPersonaToShared`（幂等）/`unpublishPersona`/`findSharedPersona`/`sharedCopyOf`
- 用户端：`POST /persona/:id/publish`、`DELETE .../unpublish`（仅本人）；`Learn.tsx` 按钮+共享徽章
- 后台：`POST /personas/:id/publish`、`DELETE .../unpublish`、`GET /personas/:id`（拉取）、`DELETE ?force=1`；`Admin.tsx` 每行 ⬆上架/👁下架/⬇拉取/🗑删除
- `store.ts`：`sourceUserId?`/`publishedAt?`；`personaSummary` 同步
- ⚠️ 教训：涉及 store 写盘的函数单测只测纯函数（曾把 `shared-*` 写进真实 data）

### ★本尊 = owner 绝对权限

- `User.role='owner'`；`ownerRole.ts` `isOwnerUid` 实时查表 + `OWNER_UID` 兜底；`isOwnorShared` 对 owner 全放行
- 后台 `POST /api/admin/users/:id/role` + Admin「设为超管/取消超管」
- 两套鉴权不混：admin=后台口令进 /admin；owner=用户 token 里的超管
- ⚠️ 线上旧代码：发布后调 `/admin/users/<本尊uid>/role` 才生效；**Learn 页不加载人格已修**（useEffect 补 loadPersonas）

### 情感顾问 · 单轮对话注入顺序

- 选择器（`Chat.tsx`）：`jiushu` 默认 + 人格；4 风格预设**已删**（旧 id 回落默认）；`aiStyle` 死配置已删；**偏好设置页已删**（/settings→/profile）
- **边界**：默认九术=基础引擎（规则+九术知识库）；人格=蒸馏数据（知识树+规则+frames+voiceSamples）
- `resolveThought(personaId,tutorId)` 兼容旧字段；localStorage `guanlan-chat-thought`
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

**guanlan-app** = `guanlan-app.app.workbuddy.host/?sharecode=PC6JWP7PZM`（`wbapp_rg6JAIT4WgjlNWU0EbbTTX`）✅ 唯一活跃；57818 已删
- **目录绑定**：公司 `D://MyCode//sisterPrj` → guanlan-app；家里 `E://MyCodeprj//sister` → 护栏拦截
- **★发布映射是客户端寄存器**（本机 local，不随仓库同步）：家里发会**新建应用**（曾命中 guanlan-16340）。
  **生产发布只能在公司机器发起**；家里 = 开发 + `npm run sync:d` 同步 D 盘；unpublish 只能由发布它的机器执行

### 成功配方（勿改回）

```
deploy:stash → deploy（port: 3000 +
startCmd = `npx vite build && SKIP_WEB_BUILD=true npm start`）→ deploy:restore
```

- **★port 对齐是铁律**：探测端口=deploy `port`；服务端口=start.mjs 默认（沙箱 linux 无 PORT env=3000）；**必须相等**否则 60s 超时
- **60s 超时真根因**（2a616cb）：沙箱不设 PORT → 旧默认 3001 → 平台探测 3000 → 超时；修复：PORT 按平台分流（win32→3001 / linux→3000）
- 沙箱覆盖式同步：本地已删文件残留 → `start.mjs` 类型检查非致命；护栏 `deploy-guard.mjs`（全入口，绑定=生产才放行）
- 验证：发布返回链接必须 = `...PC6JWP7PZM`

### 家里机器发布（回家先做这三步，顺序别乱）

```bash
rm .workbuddy/applications.yaml   # 删本地旧登记表（否则 pull 报 untracked 冲突）
git pull                          # 拿 rg6J 登记表 + 代码
# 在 D:\MyCode\sisterPrj 发起发布（stash → 发布 → restore）
```

### 线上账号

- 本尊登录：`POST /api/auth/passcode-login {passcode, nickname:"本尊"}` → 头 `x-auth-token`；admin token 在顶层 `token`
- 本尊人格 `9d927d21-…`（魅聊顾问 632 私有）；群友共用走共享版；合树 `meiliao_persona_merged.json`；本地 uid `42ecb980-…`

---

## 五、★数据层

> 用户批评：「遇到问题就打补丁，不是统筹全局」「一会变来变去，刷我啊」。

```
代码 → Git（版本管理）
数据 → 独立通道：Git 同步 data/*.json（发布包永不含数据）
```

现在用 **Git 同步 `data/*.json`**；云库 ⏸ 暂不启用（选型 **MySQL** 不是 Turso；固定 IP 短期不需要、接微信支付才要）
- 暂不上云：18 个后台接口已实现且只用本地 JSON；解法：看群友数据→导出 CSV；双机→Git；发布丢数据→`deploy:go`
- 云库代码勿删：`mysqlStore.ts`/`cloudBootstrap.ts`/`jsonFile.ts`/`server.ts`；填 `MYSQL_*` 即切

进 Git：`data/*.json`（用户/会话/画像/人格/分析/复盘）、`settings.json`、`self-*.json`；
不进：`usage.json`（机器状态）、`knowledge.db`（由 docs/L4 重建）、`uploads/`
- 铁律：`*.db` 二进制，Git 合并必坏 → 永不进 Git；Git 边界：✅ 家里↔公司【代码+data】；❌ 线上沙箱 data（靠导出 CSV）
- 何时上云：两人同时改数据 / 单集合超 10 万行 / 接微信支付 → 当前均不成立

---

## 六、★工作方式铁律

1. **先验证前提，再动手**——禁止"边写边发现再推翻"；外部服务必须先实测
2. **方案定了不推翻**——调研清楚 → 给方案 → 用户确认 → 执行到底；必须推翻时先说明原因并征得同意
3. **不在即将废弃的方案上投入**——先问「这个工作会不会白做」

---

## ★资料层级的真实含义（2026-12-31 用户澄清）

- **「L4/L5」不是系统固定层级，只是「蒸馏语料」的资料类别**。用什么资料蒸馏就得到什么级别人格——
  **不存在"给流水线加 L4/L5 路由"**；「人格路由」已覆盖（资料决定人格，人格决定回复）
- 对照：`docs/L4/`→脱单级（陌生→情侣）；`docs/L5/`→长期关系级（情侣后维护/升华）
- **魅聊顾问尚未到位（用户 12-31）**：① 不是「帝王人格」② 舔狗味残留 ③ **能量平衡+心理博弈最缺**
- 待办：① 补「能量平衡/心理博弈」（阶段流+原则已覆盖大半）② L5 可蒸馏新人格（需要时）

---

## ★★ 阶段流/点线面（2027-01-01 核心意图 · 已落地）

> 用户认为 AI「把资料当查表、不会内化」。主线：**点线面 ↑ 已落进 Persona.frames，并长出表达层**。

### 用户的原话（意图基准）
- 「回复为啥不遵循底层逻辑（能量平衡、框架争夺、推拉、破废测）？人家回几个字，你一下回十几个字？」
- 「怀疑 ai 只是把资料当查表了…知识一定有点到线再到图」「魅男笔记/底层逻辑/网恋速成班**都是魅男（一个人格）**；AI 伴侣 49 篇**是独立人格，不要混**」
- 「九术偏长期、速约五术偏短期…**分开来**，但可切换」「落盘的 md 不是你的人格吧」→ 要真正进 Persona 字段

### 点线面 → 结构（已落地）
| 层 | 数据形态 | 字段 |
|---|---|---|
| 点 | 叶子观点（when + 原话 evidence） | `knowledgeGraph` |
| 线 | 阶段流（按 order，不可跳级） | `frames[].nodes[]` |
| 面 | 贯穿原则（跨阶段） | `frames[].principles[]` |
| **表达**（2027-01-02 新增 P1） | 真实往返原话（怎么说出口） | **`voiceSamples[]`** |

- 关系：后阶段可用前阶段方法，前阶段不可用后阶段方法（资料原话）
- **资料归属（勿混）**：魅男导师=`九术资料库/`（长期线魅惑九术/短期线速约五术，定位术=切换点）；AI伴侣=`案例分析/` 49 篇（技巧库，别套阶段流）

### 已产出
- `docs/L4/体系/`：长期线 12 阶段+14 原则；短期线 5 阶段+6 原则；通用原则 7 条（=九术内核一部分）
  → 用户定：**长期线用 12 阶段**、**通用原则并入长期线**（去重后 18 条）；魅男人格=**魅聊顾问**
- `Persona.frames` + `scripts/seed-frames.mjs`（`npm run seed:frames`）已灌入；`chat.ts renderFrames` 渲染阶段目录+命中阶段+原则
- `services/chat.ts` 注入文案：`# 你是谁（人格：这就是你的内核，不是参考）` + 阶段/原则/对等回复 4 条

### 2027-01-02 追加（32ab992）
- **P0**：`/persona/:id/learn` 补 `rebuildChapterMap`（先 `dropChapterMapNodes` 摘旧 map/chapter）→ 增量喂资料不再「没归章」；
  ⚠️ 真坑：旧 `/learn` 只合并树不重建章
- **P1**：`Persona.voiceSamples` + `renderVoiceSamples`（top3，**单字兜底**：嗯/哦 bigram 必失配）+ 注入文案「5. 表达方式」
  （短/接球/表情克制/字数对等）+ PUT 校验
- **P3**：`voiceSampleMine.ts` `mineVoiceSamples(turns)` 挖「对方→我→对方反应」；`review.ts` 复盘 done 前
  挖 6 条 → 追加 voiceSamples → `voiceMined:{added,total}`
- 验证：tsc 0 错 / 38 测试 / 3015 端到端 ✓
- **P2（868b1b7）**：`Persona.lessons`（复盘问题点→教训，`personaLesson.ts`）+ `renderLessons`（只注入命中的）+ voiceSamples.weight 排序
  + /feedback 权重×1.1/×0.9；⚠️ 合并判「关键词交集≥3」
- **三档策略**（`docs/L4/体系/蒸馏三档策略.md`）：①体系型→frames ②主题型→自动蒸馏 ③混合→拆开；「线」是选配；魅男导师≠AI伴侣

### 待办（后续）
- **线上未发布**（代码已 push 到 e86eecf+868b1b7，线上仍旧码）
- 其余：能量平衡/心理博弈、帝王基调、舔狗味、L5、检索语义化、复盘术层

---

## 八、工作空间 / 分组（两套存储）

- `~/.workbuddy/workbuddy.db`：`spaces.primary_folder_path`=分组文件夹；`sessions.cwd`=会话工作空间
- 改分组文件夹只改 spaces，历史会话 cwd 不变 → 界面仍显示旧盘（正常）；换工作空间=在目标目录新开会话

## 九、技术基线

| 项 | 命令 / 值 |
|---|---|
| 类型检查 | `npx tsc --noEmit`（应零报错） |
| 生产构建 | `npm run build`（tsc -b + vite build，必须通过） |
| 开发启动 | `npm run dev`（client 5174 + server 3001） |
| 前端代理 | `/api` → `http://localhost:3001` |

- `.gitignore` 覆盖：`data/*.json` 业务数据、`uploads/*`、`.env`、`data/secrets.json`（已移出版本库 `4466b4d`）

---

## 十、运营端

已上线 `/admin`（审核/会员/禁用/人格管理/导出 CSV）

- 注册后待审核（pending）；**单超管**；前端独立
- 三原则：后端共用 / 前端独立 / 鉴权独立（后台口令 vs 用户手机号）
- 理由：后台做高权限写操作，攻击面须与用户端物理隔离

---

## 十一、预留功能

### 复盘升级为「道术双层」

- 只有"道"层（大纲策略）；缺"术"层（消息级点评：哪句说错、怎么回更好）
- 术层：① 确定性预扫描定位可疑点 ② 逐窗口 LLM 点评（诊断+RAG 九术+参考话术+认知点）③ 锚定消息
- UI 移动端卡片流（不选双栏批注）；作"深度复盘"独立动作

---

## 十二、外部沉淀

| 资产 | 位置 | 说明 |
|---|---|---|
| **小西（Cici）· app小白助手** | `~/.workbuddy/plugins/marketplaces/my-experts/plugins/qingliang-app-coach/` | 面向非程序员：默认「一个网页+浏览器本地+一条链接」，零成本零注册；**不推销技术栈，但绕不开的概念用大白话解释（解释≠推荐，人话在前名词在后）**，附 12 词白话词典 + 7 类 30 条踩坑清单。已注册到 my-experts 市场（花名「小西」、职业「app小白助手」，目录/name 不变） |
