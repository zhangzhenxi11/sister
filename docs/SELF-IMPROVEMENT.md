# 观澜 · 改造清单（Self 中心化）

> 执行依据文档。配套设计思想见 `docs/SELF-MODEL.md`。
> 每完成一项勾选 `[x]`。**优先级判据**：P0 = 形成"了解自己 → 模仿自己"最小闭环。

---

## 0. 清单总览

| 批次 | 主题 | 项数 | 目标 |
|---|---|---|---|
| **P0** | Self 数据模型 + 双通道采集 + 生成注入 + 内核校验层 | 9 | 跑通最小闭环 |
| **P1** | 体验缺口补齐（对照截图产品） | 6 | 提升相关性/留存 |
| **P2** | 成长体系（认识自己 → 塑造自己） | 11 | 形成"成长自己" |
| **P3** | 工程债清理 | 6 | 可维护性 |

---

## P0 · 最小闭环（了解自己 → 模仿自己）

### [x] P0-1 新增 Self 数据模型与持久化

**目标**：建立"我自己"这一维。

**改动点**：
- 新增 `api/services/selfTypes.ts`：`SelfStyleCard` / `SelfValue` / `SelfProfile` / `SelfGrowthLog`（见 SELF-MODEL.md §3.2）
- 新增 `api/services/selfRepo.ts`：按 `userId` 读写，模式对齐现有 `personRepo.ts`
- `api/data/store.ts`：新增 `selfProfilesFile = data/self-profiles.json`，提供
  `getSelfProfile(userId)` / `upsertSelfProfile(userId, patch)` / `clearSelfCorpus(userId)`
- **注意**：`User` 类型不改，Self 独立成实体，避免账号结构膨胀

**验收**：登录用户可读写自己的 SelfProfile，重启后不丢。

---

### [x] P0-2 新增 Self 路由（读 / 写 / 清空）

**目标**：让前端能操作 Self。

**改动点**：新增 `api/routes/self.ts`，挂载到 `app.ts` 的 `/api/self`：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/self` | 取当前用户 SelfProfile（无则返回空骨架） |
| PUT | `/api/self` | 更新 displayName / positioning / portrait / values |
| POST | `/api/self/values` | 追加一条价值（category + content + weight） |
| DELETE | `/api/self/values/:id` | 删除一条价值 |
| POST | `/api/self/style/extract` | 贴语料 → 提取/融合风格卡 |
| DELETE | `/api/self/style` | 清空语料与风格卡（隐私要求） |

**验收**：全部走 `requireAuth`，未登录 401。

---

### [x] P0-3 实现「说话风格提取 + 融合」

**目标**：AI 学会"像我"。

**改动点**：
- 新增 `api/services/self/extractStyle.ts`
- 复用 `api/services/analysis/llm.ts` 的 `getModel()` 统一模型配置
- Prompt 三条硬要求（写进 system prompt）：
  1. **只分析语言形式**（句长、语气词、标点、情绪基调），**不评判内容、不提取隐私**
  2. 输出严格 JSON，字段对齐 `SelfStyleCard`
  3. 复用 `api/services/json.ts` 做容错解析，失败降级返回旧卡
- **融合策略**：新卡与旧卡按 `sampleCount` 加权；`catchphrases` 取并集按频次截断 Top 10；`sampleCount` 累加

**验收**：贴 10 句 → 有卡；再贴 10 句 → 卡变准且 `sampleCount=20`。

---

### [x] P0-3b 语料沉淀出口（通道 B · 被动采集）★核心

**目标**：用户正常使用 App 时，人设**自动**长出来，无需额外操作。

**为什么成本低**：`api/services/analysis/index.ts` 的流水线**已经**产出
`dialog.turns[]` 并标注 `speaker='user'|'rival'`，只是被丢弃了（见 SELF-MODEL.md S6）。

**改动点**：
- `api/services/selfRepo.ts` 新增 `appendCorpus(userId, { source, texts, personId })`
- `api/routes/chat.ts` 的 `/agent/chat` 与 `/agent/chat/stream`，
  在 `applyProfile`（回写对方）之后，新增"回写我方语料"调用：
  ```ts
  const myTurns = analysis.dialog.turns.filter(t => t.speaker === 'user').map(t => t.text);
  if (myTurns.length > 0) await selfRepo.appendCorpus(userId, { source: 'screenshot', texts: myTurns });
  ```
- `api/pages/Chat.tsx` 日常对话：用户发送的文字同样计入语料池（`source: 'chat'`）

**触发策略**（避免频繁调 LLM）：
- 累积新增 ≥ 20 条语料 → 自动触发一次风格融合
- 用户手动点"更新我的人设" → 立即触发
- 融合为增量式，频率低不影响准确性

**验收**：新用户不贴任何语料，仅正常聊天 + 发截图分析若干次后，SelfStyleCard 自动生成。

---

### [x] P0-3c 通道 A 改为「截图优先」

**目标**：把采集门槛从"打字/复制粘贴"降到"选图"。

**改动点**：
- `src/pages/Self.tsx` 提供两个入口，**截图在前、文字在后**
- 截图入口直接复用 `src/pages/Chat.tsx:404` 的 `addImages()` 多图上传逻辑
- 服务端复用 `api/services/analysis/parser.ts` 的 `parseScreenshots()`
- 新增 `POST /api/self/style/extract-from-images`：走 parser → 取 `speaker='user'` 的 turns → 提取风格
- 文案强调："不用挑哪句是你说的话，我会自己认出来"

**验收**：传 3 张聊天截图即可生成风格卡，无需打字。

---

### [x] P0-4 生成链路注入 Self（核心改造）

**目标**：回复从"通用顾问"变成"我的数字人"。

**改动点**（集中在 `api/routes/chat.ts`）：
- 新增 `buildSelfContext(self)`：把 `styleCard.summary / catchphrases / tone` 与
  `values`（重点 `category='boundary'`）拼成背景描述
- `/agent/chat` 与 `/agent/chat/stream` 两处，在 `buildPersonContext` **之前**注入 self context
- 同步改 `api/services/chat.ts` 的 `generateAgentReply` 签名，接收 `selfContext?: string`
- **风格归属规则（2026-12-26 定稿，替代旧口径）**：导师是完整的外部参谋——
  **思路/视角/语气/措辞全部归导师**，严格保持导师风格，不与使用者风格混缠；
  `SelfStyleCard` 只用于「使用者本人要发出去的话术候选」（如「可以这样回」），
  不用于决定导师回复的腔调。旧口径"口吻用我自己的、导师只决定分析角度"已废弃。
- **硬约束**：`boundary` 类价值写入 prompt 的禁止项

**验收**：同一条输入，设置 Self 前后**话术候选**的口吻明显不同（更像我本人），且不违反底线条目；**导师的回复腔调保持不变**（导师风格归导师）。

---

### [x] P0-4b 七步流水线注入内核校验层（★架构级改造）

**目标**：实现"道-术投射"——L4/L3 作为约束注入流水线，不让建议脱离内核。

**设计依据**：`docs/SELF-MODEL.md` §3.4。

**现状缺陷（代码级证据）**：

| # | 问题 | 位置 |
|---|---|---|
| P1 | `decideStrategy()` 输入 `{ stage, profile, summary }` **全是对方状态，没有"我"** | `analysis/index.ts:105` |
| P2 | `generateReplies()` 直接产出话术，**无内核过滤** | `analysis/reply.ts` |
| P3 | 无任何环节判断"我方是小男孩还是男人" | —— |

**改动点**：

- **新增第 8 步：内核校验**（`analysis/index.ts` 的 `PIPELINE_STEPS` 追加）
  ```ts
  export const PIPELINE_STEPS = [
    '识图解析','人格侧写','阶段判定','IOI·IOD 识别',
    '策略决策','九术匹配','话术生成',
    '内核校验',   // 新增
  ] as const;
  ```
- 新增 `api/services/analysis/selfState.ts`：`checkSelfState(dialog, signals, selfProfile)`
  → 返回 `SelfStateCheck`（`mode` + `symptoms` + `observation` + `reminder`）
- **第 5 步注入 L4**：`decideStrategy()` 入参增加 `selfProfile`，
  在规则引擎命中后追加"这是否是我的内核在驱动"的判断
- **第 7 步注入 L4 + StyleCard**：`generateReplies()` 入参增加 `selfContext`
- **第 8 步硬约束拦截**（已确认采用）：
  ```ts
  if (state.mode === 'boy') {
    const rewritten = await reviseWithSelf(replies, selfProfile, state);
    return { suggestions: rewritten, stateCheck: state, blocked: true };
  }
  ```
  改写优先级：按内核改写 → 无法改写时降级为"暂不给话术，先说明状态"
- **L3 解释层**：第 6 步 `九术匹配` 每项附"为什么匹配"的认知解释（不拦截）

**冷启动**（已确认：中性默认 + 引导建档）：
- 新增 `NEUTRAL_SELF_BASELINE`（两条：不违背意愿讨好 / 想成为稳定有分寸的人）
- `SelfProfile` 为空时用基线参与流水线，**不跳过内核层**
- 响应体新增 `selfGuide: { needProfile, reason }`，前端据此提示建档

**验收**：
1. 未建档用户也能得到"中性内核"过滤后的建议（非纯术）
2. 检测到小男孩模式时，用户看到的是改写后的话术 + 状态觉察，而非原始建议
3. `docs/L4/01-泡妞的本质.md` 中的理论能在 `reminder` 里被正确引用

---

### [x] P0-5 前端「我的人设」页

**目标**：采集入口。

**改动点**：
- 新增 `src/pages/Self.tsx`（参考截图产品的两段式布局）
- 新增 `src/stores/selfStore.ts`（对齐 `personStore.ts` 的写法，用 `authFetch`）
- 文案必须包含截图产品的三条关键提示（见 SELF-MODEL.md §4.1）：
  越随意越好 / 分次融合越贴越像 / **只看你怎么说话，不看内容**
- `src/App.tsx` 注册 `/self` 路由
- `src/pages/Home.tsx` 在**最顶部**加"我的人设"入口卡片（当前 Home 无此入口）

**验收**：新用户进 Home 第一眼能看到"我的人设"，且可达。

---

### [x] P0-6 冷启动引导

**目标**：Self 为空时不退化，而是引导采集。

**改动点**：
- `src/pages/Chat.tsx`：`activePerson` 存在但 SelfProfile 为空时，
  在消息区顶部展示一条引导条："先建立我的人设，回复才会像你自己 → [去设置]"
- `Home.tsx`：Self 未设置时，"我的人设"卡片加"未设置"角标

**验收**：全新账号首次进 Chat 能看到引导，不出现通用话术。

---

## P1 · 体验缺口（对照截图产品补齐）

### [x] P1-1 「添加思路」约束输入

**目标**：让用户干预 AI 的推理前提（截图产品最亮眼的交互）。

**改动点**：
- `SendInput`（`src/stores/agentStore.ts:35`）增加 `extraThought?: string`
- `/agent/chat` 与 `/agent/chat/stream`（`api/routes/chat.ts`）增加 `extraThought`
- 透传给 `analyzeScreenshots` 后续步（`profiler` / `strategy` / `reply`）
- `src/pages/Chat.tsx` 输入区（约 782 行）上方加可折叠"+ 添加思路（可选）"输入行

**验收**：填写思路后，策略与话术明显受该前提影响。

---

### [x] P1-2 话术一键复制

**改动点**：`AnalysisCard`（`src/pages/Chat.tsx:79`）每条话术加复制按钮，
`navigator.clipboard.writeText` + 2 秒"已复制"反馈。

**验收**：点击即复制。

---

### [x] P1-3 上游大模型异常兜底

**目标**：避免把 `402 Insufficient Balance` 这类原始报错透给用户（截图产品的反面教材）。

**改动点**：
- `api/services/errors.ts`：增加识别 `402 / 429 / insufficient balance / quota / rate limit`
- `api/routes/chat.ts:726` 的错误映射分支补齐上述情况
- `src/stores/agentStore.ts:87` `friendlyError` 同步覆盖新文案
- 文案方向："AI 服务额度不足，请在设置中更换 Key" / "调用过于频繁，请稍后重试"

**验收**：模拟 402 时前端显示可执行提示，而非原始 JSON。

---

### [x] P1-4 画像/风格可解释展示

**改动点**：
- `ProfileCard`（`src/pages/Chat.tsx:168`）增加"为什么这样判断"入口，
  展开显示 `decision.reason[]` 与命中的 `ruleId`
- Self 风格卡展示 `catchphrases` 等**具体证据**，而非仅一句 summary

**验收**：用户能看到判断依据，而非黑盒结论。

---

### [x] P1-5 指标口径说明

**目标**：避免"数字崇拜"。

**改动点**：`ProfileCard` 展示 `netScore` 时，同时显示 IOI / IOD 条数；
若引入 0-100 归一化展示，必须附口径说明（"按最近 N 条信号映射"）。

**验收**：不再出现孤立百分比/分数。

---

### [x] P1-6 建档字段扩展（对方侧）

**改动点**：`personTypes.ts` 的 `Person` / `CreatePersonInput` 增可选
`source`（怎么认识）/ `meetCount`（见过几次）/ `goal`（当前目标）；
`Chat.tsx` 新建/编辑弹窗（848 / 894 行）补输入；`buildPersonContext` 纳入。

**验收**：冷启动时背景描述更充分。

---

## P2 · 成长体系（认识自己 → 塑造自己）

> 设计依据见 SELF-MODEL.md §5。核心：**线 A 认识自己（镜子）与线 B 塑造自己（方向）必须并行**。

### [ ] P2-1 独立「历史 / 复盘」页（线 A）

**改动点**：
- 新增 `src/pages/History.tsx`，按人物分组展示会话时间线
- 展示 `stage / netScore` 随时间的曲线
- 后端 `GET /api/chat/persons/:id/timeline` 聚合该人物历史分析快照
- "生成复盘"按钮：把最近 N 次分析交 LLM 产出趋势总结

**验收**：可看到"我在某段关系里的变化"。

---

### [ ] P2-2 成长轨迹 `SelfGrowthLog`（线 A）

**改动点**：
- 复盘结果写入 `SelfGrowthLog`（P0-1 已建类型）
- Self 页新增"我的成长"区块，倒序展示
- 记录价值体系演变（权重提升的条目）

**验收**：成长有可回看的记录。

---

### [ ] P2-3 价值冲突提示（线 A）

**目标**：让"价值观"真正参与成长，而不只是生成约束。

**改动点**：
- 复盘时用 LLM 比对："本次我的行为是否与价值体系一致"
- 不一致则产出 `valueConflict` + `adjustment` 写入 `SelfGrowthLog`

**验收**：出现可解释的价值冲突提示。

---

### [ ] P2-4 「适配分析」（线 A · 回答"什么样的伴侣适合我"）

**目标**：把**双向比对**做成功能，而非只分析对方。

**改动点**：
- 新增 `POST /api/self/match/:personId`：
  `SelfValue`（我有的/我看重的）与 `Person.profile` 做差异比对
- 输出：她符合我看重的什么 / 不符合什么 / 需要我调整什么
- Self 页或 Person 画像侧栏展示

**验收**：用户能看到"适配度"及其依据（非黑盒分数）。

---

### [ ] P2-5 「内化」动作（线 B）

**目标**：让学习资料从"话术参考"升级为"成长教材"。

**改动点**（在 `src/pages/Learn.tsx`）：
- 资料详情页新增"我从这篇学到了什么"输入
- 心得沉淀为 `SelfGrowthLog`，用户确认后可影响 `SelfValue` 权重
- 学习内容分层展示（L1 技巧 / L2 策略 / L3 认知 / L4 内核，见 SELF-MODEL.md §5.3）

**验收**：学习行为能沉淀进自我体系。

---

### [ ] P2-6 `SelfValue` 新增 `ideal` 类别（线 B）

**目标**：承载"我想成为什么样的人"——这是"成长为男人"的落点。

**改动点**：
- `SelfValue.category` 增加 `'ideal'`（描述**方向**，区别于其他类的**现状**）
- 定期比对 `现状` 与 `ideal` 的差距，产出成长建议
- Self 页展示"我想成为的样子"与当前差距

**验收**：产品能在 L4（内核层）承载用户的价值追求，而非只服务话术。

---

### [ ] P2-7 高敏感推断的确认流

**目标**：三观/心理活动**不可自动写入**，须"推断 → 展示 → 用户确认"。

**改动点**：
- LLM 从语料/对话中归纳的立场、价值观，先落 `pending` 状态
- Self 页展示"我根据你的表达推测你在意……"，用户确认后才入 `SelfValue`
- 提供"不准确/删除"入口

**验收**：用户感到被理解而非被冒犯。

---

### [ ] P2-8 L4 资料库接入（`docs/L4/`）★

**目标**：把用户的 L4 内核资料（首份：《泡妞的本质》）接进系统，作为成长内容源。

**现状**：资料已归档至 `docs/L4/01-泡妞的本质.md`，索引见 `docs/L4/README.md`。

**改动点**：
- `api/routes/learn.ts` 或新增 `api/routes/l4.ts`：支持上传/登记 L4 资料
  - 复用已有 `Material` 与向量化链路，但**打 L4 标签**
  - 或在 `Material` 上加 `layer: 'L1'|'L2'|'L3'|'L4'` 字段
- 前端 `Learn` 页按 L1/L2/L3/L4 分层展示（见 SELF-MODEL.md §5.3）
- `docs/L4/` 目录作为**资料来源的版本化归档**，新增资料按 `0N-标题.md` 命名

**验收**：L4 资料可被系统识别、检索，且不与 L1/L2 话术混为一谈。

---

### [ ] P2-9 `SelfStateCheck` 前端展示与调优

> **注**：`SelfStateCheck` 的**后端实现已前移至 P0-4b**（内核校验层）。
> 本项只负责前端展示与检测阈值调优。

**目标**：把分析结果从"该怎么回她"升级为"你现在在什么状态"。

**改动点**：
- `AnalysisCard`（`src/pages/Chat.tsx:44`）增加状态提示区块：
  展示 `mode` / `symptoms` / `observation` / `reminder`
- 被拦截（`blocked: true`）时，明示"原建议未通过内核校验，已为你改写"
- 检测阈值调优（`seeking_approval` / `fear_of_disconnect` / `over_explaining`）

**措辞要求（硬性）**：
- **只陈述事实观察**，不给用户贴"你在跪舔"这类标签
- `reminder` 引用 L4 原话，简洁、中性
- 不鼓励操控/打压对方

**验收**：用户能看到"我此刻的状态"，且措辞中性不冒犯。

---

### [ ] P2-10 `SelfGrowthLog` 主题化（六道关卡）

**目标**：让"我的成长"页按 L4 六章展示关卡进度，而非流水账。

**改动点**：
- `SelfGrowthLog` 增加 `theme` 字段：
  `'approval'|'disconnect'|'self_proof'|'rhythm'|'loss'|'definition'`
  （对应《泡妞的本质》六章，见 `docs/L4/README.md`）
- 复盘时由 LLM 判定本次经历主要触及哪一关
- Self 页"我的成长"按六关分组展示，标出"当前卡在第几关"

**验收**：用户能清楚看到自己在哪一章、卡在哪里。

---

### [ ] P2-11 `ideal` 内容初始化

**目标**：用 L4 资料为 `SelfValue.ideal` 提供候选内容。

**改动点**：
- 从《泡妞的本质》第 6 章提取终态描述作为候选（见 SELF-MODEL.md §5.4.3 落点 3）
- Self 页"我想成为的样子"提供**候选推荐 + 自由编辑**
- **必须是用户勾选确认后才写入**（遵循 §8 原则 6）

**验收**：用户能基于 L4 资料快速建立自己的 `ideal`，且有自主权。

---

## P3 · 工程债

### [ ] P3-1 消解 `Persona` 命名歧义
在 `api/data/store.ts:100` 的 `Persona` 补注释或重命名 `KnowledgePersona`，
明确"知识分身 ≠ 我自己"。

### [ ] P3-2 清理新旧链路并存
`chatStore.ts`（localStorage 版）与 `agentStore.ts` 并存；
`learn/persona` 链路与 `analysis` 新链路并存。明确主链路，逐步下线旧链路。

### [x] P3-3 修复 persona 路由重复
`learn.ts` 与 `persona.ts` 均定义 `POST /persona` 且都挂 `/api/learn`
（CODE_WIKI §11-2），清理其一。

### [ ] P3-4 密钥治理
确认 `.gitignore` 排除 `.env`；轮换已泄露 Key；生产改环境变量注入。

### [ ] P3-5 清理未使用代码
`hooks/useTheme.ts`、`components/Empty.tsx` 复核后删除或接入。

### [ ] P3-6 更新 CODE_WIKI
现有 CODE_WIKI 部分描述已过时（认证已实现、会话已持久化、分析流水线已建），
按实际代码刷新，并补入 Self 模块。

---

## 执行建议顺序

```
第 1 批（最小闭环）：P0-1 → P0-2 → P0-3 → P0-3b（被动采集）→ P0-4 → P0-4b（内核校验层）
                    → P0-5 → P0-6
                     改完即可自用，且人设会随使用自动生长
第 2 批（小改动高感知）：P1-1 / P1-2 / P1-3
第 3 批（体验补齐）：P1-4 / P1-5 / P1-6
第 4 批（成长体系）：P2-1 → P2-2 → P2-3   （线 A 镜子）
                    P2-4 → P2-5 → P2-6   （线 B 方向）
                    P2-7                  （隐私边界）
                    P2-8 → P2-9 → P2-10 → P2-11  （L4 内核层落地）
第 5 批（工程债）：P3-1 ~ P3-6（随迭代带掉）
```

**两个关键里程碑**：

1. **P0 完成** = 产品中心从"TA"迁到"我"，
   且**建议不再脱离内核**（P0-4b 使 L4 成为硬约束）——这是本方案的结构性分水岭。
2. **P2 完成** = 产品从"话术工具"升级为"自我成长体系"——这是与截图产品的本质分野。

> **关于 P0-3b（被动采集）的特别说明**：
> 它是整个方案的**杠杆点**。因为它复用已有数据（分析流水线已识别的我方发言），
> 实现成本极低，但直接决定了产品能否"用着用着就懂你"。
> 建议**优先于** P0-3c（截图采集）落地。
