# 多模态学习模块改进计划

> 目标：把「上传资料 → 多模态提取 → 向量化 → 人格/RAG」这条主链路从「能跑」提升到「可用、可维护、可感知」。
> 本文档是执行依据，按 Phase 顺序推进，每完成一项勾选 `[x]`。

---

## 0. 现状诊断（代码级证据）

| # | 问题 | 位置 | 影响 |
|---|------|------|------|
| A1 | 整份资料只 embed 一次，无 chunk | `routes/learn.ts: addVectors([{content: processed.content}])` | 长资料向量被"稀释"，检索命中率低 |
| A2 | 检索无按资料/人格过滤 | `vectorStore.ts: searchSimilar(query, limit)` | 人格之间"串味" |
| A3 | `simpleSearch` 按**单字**匹配 | `vectorStore.ts: simpleSearch` 用 `split('')` | 降级检索≈随机 |
| A4 | `simpleSearch` 被 `searchSimilar` 内部调用时参数不匹配（调用 `simpleSearch(query, limit)` 但定义一致，签名 OK；真正问题是**单字**） | 同上 | 同上 |
| A5 | embedding 失败静默降级为字符哈希向量 | `vectorStore.ts: getEmbedding` catch | 语义检索彻底失效且无提示；无「重建索引」手段 |
| A6 | `processImage` 走 `Tesseract`，但 `analyzeImage` 以 `startsWith('data:')` 分支，**视频帧传的是文件路径** → 实际走的是 Vision 兜底；图片与视频帧路径行为不一致 | `multimodal.ts: processImage / analyzeImage / processVideo` | OCR 能力被绕过/行为漂移 |
| A7 | 视频只抽帧，**无音轨**；`frameCount` 无时间戳 | `multimodal.ts: processVideo` | 口播类资料丢失核心信息，无法定位「哪一分钟讲的」 |
| A8 | 音频 `duration: 'unknown'`，Whisper 未请求分段时间戳 | `multimodal.ts: processAudio` | 无时序定位 |
| A9 | PDF 用 `\s+→' '` 压平全文 | `multimodal.ts: processPdf` | 段落/标题/列表结构全丢，chunk 质量差 |
| A10 | `summarizeContent` 只截前 4000 字 | `multimodal.ts: summarizeContent` | 长资料总结只看开头 |
| A11 | 上传同步阻塞（请求内 `await processVideo`），进度条是假的（`setInterval +10%`） | `routes/learn.ts`、`Learn.tsx: handleFileSelect` | 长视频超时、用户感知失真 |
| A12 | 失败状态不落库（catch 只打日志，`status` 永远 `processing`）；无失败重试入口 | `routes/learn.ts` | 无法恢复 |
| A13 | 删除资料不删向量、不删 frames 目录 | `routes/learn.ts: DELETE /materials/:id` | 脏数据、孤儿向量 |
| A14 | 只有单个文件上传，无「一次一组多模态资料」 | `Learn.tsx` / `routes/learn.ts` | 无法把「截图×N + 语音 + 文本」作为一个学习单元 |
| A15 | 无资料详情/原文校对/删除 UI；`localFiles` 与 `materials` 两套数据源割裂 | `Learn.tsx` | 无法核对 OCR 是否可信 |
| A16 | 类型识别前后端不一致（前端缺 `webm/ogg/bmp`，后端有） | `Learn.tsx: handleFileSelect` vs `learn.ts: detectFileType` | 部分格式误判为 `text` |
| A17 | 创建人格 `style` 硬编码 `'custom'`，无预览/微调 | `Learn.tsx: handleCreatePersona` | 生成结果不可控 |
| A18 | 资料更新/新资料不会同步到已有人格（无增量学习） | `persona.ts` / `store.ts` | 人格不会「越学越懂」 |
| A19 | 无去重（重复上传生成重复向量） | `routes/learn.ts` | 检索结果重复 |
| A20 | `getOpenAI()` 每次调用都 new 一个 OpenAI client | `multimodal.ts`、`chat.ts`、`personaAgent.ts` | 连接池浪费 |

---

## 1. 改进项与优先级

### P0 — 检索质量（最高性价比，先做）

- **P0-1 语义分块 + 多向量**
  - 新增 `api/services/chunking.ts`：按段落/标题切分（目标 600 字、重叠 80 字），输出 `{text, index, title, start, end}`。
  - `addVectors` 改为接收 chunk 数组，payload 带 `materialId, chunkIndex, title, type`。
  - `searchSimilar(query, limit, filter?)` 支持按 `materialId` 过滤（创建人格时绑定）。
  - `Material` 增加 `chunkCount` 字段。
  - 验收：上传一份长文本 → 生成多 chunk；按 `materialId` 过滤检索只命中该资料。
- **P0-2 修复降级检索**
  - `simpleSearch` 改为基于**词典/汉字 bigram + 摘要加权**的评分，不再按单字。
  - `getEmbedding` 失败时在材料上标记 `degraded: true`（或返回给上层警告），并提供「重建索引」接口。
  - 验收：降级路径不再返回全量随机结果；能识别并提示索引降级。
- **P0-3 引用溯源**
  - 检索结果带 `title + chunkIndex`，RAG 注入上下文时格式化 `[资料名·第N段]`。
  - 聊天返回 `citations`（可选字段），前端可展示命中来源。
  - 验收：`generateResponse` / `generateAgentReply` 的上下文含溯源标记。

### P1 — 多模态提取质量

- **P1-1 修正图片/视频帧识别路径**
  - 统一 `analyzeImage`：传入 base64 data URI 一律 Vision 优先、OCR 兜底；传入文件路径一律读文件→base64→同上。去掉 `startsWith('data:')` 的误导分支。
  - 验收：图片上传与视频帧走同一条链路，日志一致。
- **P1-2 视频音轨 + 时间轴**
  - `processVideo` 增加音轨提取（ffmpeg → 临时 mp3 → Whisper 转写，带 `verbose_json` 分段时间戳），与帧描述按时间合并为 `[mm:ss] 画面 / 口播` 时序文本。
  - 无音轨/失败时降级为纯帧描述（不阻断）。
  - 验收：带音频的视频产出含时间戳的 content。
- **P1-3 PDF 结构化**
  - 保留段落换行（只压缩多余空白，不整体压平），检测空文本（扫描件）并提示/降级。
  - 验收：PDF 文本含段落分隔。
- **P1-4 长内容总结**
  - `summarizeContent` 超过 4000 字时先分段摘要再合并（map-reduce），而非只截开头。
  - 验收：长资料总结覆盖全文。

### P2 — 工程稳定性与体验

- **P2-1 真实处理状态 + 失败落库 + 重试**
  - `Material.status` 增加 `'failed'` + `error` 字段；catch 中落库。
  - 前端 `Learn.tsx` 去掉假进度，改为轮询 `GET /api/learn/materials/:id` 或让 `/upload` 返回后逐阶段更新；失败显示原因 + 重试按钮（`POST /api/learn/materials/:id/reprocess`）。
- **P2-2 删除级联**
  - `DELETE /materials/:id` 调用 `deleteVector`（按 materialId 批量删除）+ 删除 `uploads/frames/<basename>`。
- **P2-3 前端资料管理**
  - 资料详情弹窗（原文/摘要/chunk 数/OCR 置信度）+ 删除按钮；类型识别与后端对齐；补 `webm/ogg/bmp`。
- **P2-4 去重**
  - 上传时对文件算内容哈希（或大小+标题），命中已存在资料直接返回旧记录并提示。
- **P2-5 重建索引接口**
  - `POST /api/learn/reindex`：对所有 completed 资料重新分块并写向量。

### P3 — 创新增强（已完成，见「P3 实施」）

- 跨模态学习单元（批量上传为一个 material group）。
- 增量学习：新资料自动挂到关联人格并触发 knowledgeGraph 合并。
- 人格 knowledgeGraph 权重由反馈动态调整。
- 多模态检索（聊天发语音/图触发检索）。
- 学习问答自检（生成校验题）。
- 资料冲突检测（多资料观点矛盾提示）。

---

## 2. 实施顺序（本文件执行范围）

| Phase | 内容 | 状态 |
|-------|------|------|
| Phase 1 | P0-1 分块 + 多向量 + 过滤 | [x] |
| Phase 2 | P0-2 降级检索修复 + 索引降级标记 + 重建索引接口 | [x] |
| Phase 3 | P0-3 引用溯源 | [x] |
| Phase 4 | P1-1 统一识图路径 | [x] |
| Phase 5 | P1-2 视频音轨 + 时间轴 | [x] |
| Phase 6 | P1-3 PDF 结构化 + P1-4 长内容总结 | [x] |
| Phase 7 | P2-1 状态/失败落库/重试 + P2-2 删除级联 + P2-3 前端资料管理 + P2-4 去重 | [x] |
| Phase 8 | P3 创新增强（学习单元 / 增量学习 / 权重演化 / 多模态检索 / 问答自检 / 冲突检测） | [x] |

> 每个 Phase 完成后跑 `npm run check`（tsc）+ `npm run lint` + `npm run build`，并在文末「验证记录」登记。

---

## 3. 变更清单（本次实施）

新增文件：
- `api/services/chunking.ts` — 语义分块（按段落/句子边界切，600 字目标、80 字重叠）与 `normalizeText`
- `api/services/vectorSearch.ts` — 中文 bigram + 英文整词的轻量词法检索（替代原按单字匹配）

修改文件：
- `api/services/vectorStore.ts` — chunk 级多向量写入（payload 带 `materialId/chunkIndex/title`）、`searchSimilar(query, limit, { materialIds })` 过滤、Qdrant 失败降级到分块级词法检索（不再有「单字匹配」与「simpleSearch 调不存在函数」）、`isEmbeddingDegraded()` 标记、`deleteVectorsByMaterial()`
- `api/routes/learn.ts` — 上传后分块并逐 chunk 写向量；失败落库 `status='failed' + error`；内容哈希去重；`POST /materials/:id/reprocess` 重试；`POST /reindex` 重建索引；删除时级联清理向量 + `uploads/frames/<basename>`
- `api/data/store.ts` — `Material` 增加 `chunks / error / hash` 字段
- `api/services/chat.ts` — 检索命中按 `[资料名·第N段]` 格式化溯源；`generateAgentReply` 的 RAG 改为真实向量检索（带失败回退）
- `api/services/personaAgent.ts` — 对话时按 `persona.materialIds` 过滤检索，命中叠加到知识上下文
- `api/services/multimodal.ts` — `analyzeImage` 统一三种输入（文件路径/data URI/裸 base64）→ Vision 优先、OCR 兜底；视频增加音轨 Whisper 转写 + 帧时间戳（`[m:ss] 画面：`）；PDF 保留段落结构、空文本识别并标记；`summarizeContent` 超 4000 字改为 map-reduce 分段总结
- `src/pages/Learn.tsx` — 去掉假进度条，改为真实「处理中/失败/重试」；多文件上传；资料列表显示类型/分块数/日期；资料详情弹窗（原文校对/重新识别/删除）；失败列表与重试按钮；顶部「重建索引」；类型识别与后端对齐
- `src/stores/learnStore.ts` — `LearningMaterial` 增加 `error / chunkCount`

---

## 4. 验证记录

### 静态检查
- `npm run check`（tsc --noEmit）✅ 通过
- `eslint`（全部改动文件）✅ 0 告警
- `npm run build`（tsc -b && vite build）✅ 成功

### 功能验证（本地起 3001 + 假 OpenAI 服务）
| 项 | 结果 |
|---|---|
| 短文本上传 | ✓ `completed`，`chunks` 1 块（整篇） |
| 长文本（4665 字）上传 | ✓ 切成 **9 块**（586/599 交替，约 600 字/块，带 80 字重叠） |
| 重复上传同一文件 | ✓ `deduped: true`，返回既有记录，不产生重复向量 |
| LLM 不可达时上传 | ✓ 返回 500，`status='failed'`、`error='Connection error.'` 已落库（不再卡在 processing） |
| 降级检索（无 Qdrant/embedding 失败） | ✓ 词法检索命中长资料相关 chunk，按 `[资料名·第N段]` 输出；`materialIds` 过滤生效（只在指定资料内命中） |
| `DELETE /materials/:id` | ✓ 删除记录并级联清理上传文件（frames 目录逻辑同路径） |
| `POST /materials/:id/reprocess` | ✓ 重跑内容提取并重建 chunks |
| `POST /reindex` | ✓ 遍历 completed 资料重建（无 Qdrant 时逐项返回 ok=false + 原因，不崩溃） |

### 遗留 / 说明
- Qdrant 未在本地运行时，`addVectors` 会抛错但被 `indexMaterial` 捕获，向量写入被跳过；同时 `embedding` 失败会降级为哈希向量并打 `degraded` 标记——此时语义检索不可用，需检查 embedding 模型配置后调 `/api/learn/reindex`。
- 视频/音频路径（ffmpeg/Whisper）无法在无真实模型 Key 的环境跑通，代码路径已统一、失败可降级；接入真实 Key 后建议补一组带音轨的 mp4 实测。
- 测试产生的临时文件与 `data/materials.json` 已清理，未改动 `analyses.json` / `conversations.json`。

---

## 5. P3 实施（创新增强）

### P3-1 跨模态学习单元
- `Material` 增加 `groupId`；`POST /api/learn/upload` 接受 `groupId`，同一次多选的文件归为一组。
- `GET /api/learn/groups` 列出学习单元（组内资料、类型、完成数、合并摘要）；`PUT /api/learn/materials/:id/group` 可调整归属。
- Learn 页多选上传自动生成 groupId，并展示「学习单元」卡片。

### P3-2 增量学习
- `personaAgent.ts` 新增 `mergeKnowledgeGraph(existing, materials)`：同 `sourceMaterialId` 更新不重复、新资料追加 `kg-N`。
- `POST /api/learn/persona/:id/learn` `{ materialIds }`：追加 `persona.materialIds` + 合并 `knowledgeGraph` + 更新 `updatedAt`。
- Learn 页选中资料后可选「追加学习到已有人格」。

### P3-3 知识图谱权重演化
- `KnowledgeNode` 增加 `lastUsedAt`；`process()` 记录本次实际检索命中的节点 id（`knowledgeSources` 不再取 `slice(0,3)` 占位）。
- `POST /persona/:id/feedback` 支持 `usedNodeIds`：positive 时命中节点 ×1.2，negative ×0.85，未引用节点 ×0.97 衰减；权重 clamp 0.2~3。未传 `usedNodeIds` 时正反馈奖励 `lastUsedAt` 节点。

### P3-4 多模态检索
- `generateAgentReply` 带图 + `useRag` 时：先用 `analyzeImage` 把图转文本，与用户文字拼成查询词再 `searchSimilar`。
- `/agent/chat/stream` 与 `/agent/chat` 有图且 `useRag` 时用「用户文字 + 分析出的对话文本」检索，结果以 `rag` SSE 事件 / `ragHits` 字段返回。

### P3-5 学习问答自检
- `api/services/quiz.ts`：`generateQuiz`（LLM 出 3~5 道单选、带 `chunkIndex` 溯源）、`gradeQuiz`、`applyQuizWeights`。
- `POST /api/learn/materials/:id/quiz` 出题（暂存内存防篡改）；`POST /api/learn/quiz/grade` 批改，答错 chunk 权重 +0.1、答对 -0.05，写入 `material.quizWeights`，降级检索命中时优先。
- Learn 资料详情弹窗提供「出题检测」，逐题作答并显示解析。

### P3-6 资料冲突检测
- `api/services/conflicts.ts`：候选资料对按关键词重叠召回 → LLM 判断「同一问题相反建议」→ 返回冲突主题/双方观点/建议/置信度。
- `POST /api/learn/conflicts` `{ materialIds }`；Learn 创建人格弹窗内提供「检测选中的资料是否有矛盾观点」。

### P3 验证记录（本地 3001 + 假 LLM 服务）
| 项 | 结果 |
|---|---|
| 学习单元 | ✓ 带 groupId 上传后 `GET /groups` 返回组内资料；2 份 completed 归组正确 |
| 冲突检测 | ✓ 两份矛盾资料 → 返回 1 条冲突（主题「冷淡期该不该主动联系」+ 建议） |
| 增量学习 | ✓ 追加新资料：`added=1, updated=0, totalKnowledgeNodes=3`；重复追加同资料只 update 不重复；追加新资料 `added=1` |
| 权重演化 | ✓ positive(kg-0) → kg-0 1→1.2、kg-1 1→0.97；negative(kg-1) → kg-1 0.825；下限 clamp 到 0.2 验证通过 |
| 问答自检 | ✓ 出题 2 题 → 作答 `[1,3]` 批改 1 对 1 错 → `wrongChunkIndexes=[1]`；quizWeights 落库 `[{1,0.1},{0,-0.05}]` |
| 自检权重影响检索 | ✓ 2 chunk 资料在「答错 chunk0」后检索 chunk0 排第 1（score 4.037 > 3.888） |
| 多模态检索 | ✓ `/agent/chat` 与 `/agent/chat/stream` 带 `useRag` 正常返回（RAG 命中注入 system prompt 已在日志确认：`[A·第1段]`/`[B·第1段]`） |
| 纯函数单测 | ✓ mergeKnowledgeGraph / adjustKnowledgeWeights / gradeQuiz / applyQuizWeights / pickCandidatePairs 全通过 |

### P3 说明 / 遗留
- 图片带 `useRag` 的完整链路（视觉识别图片 → 检索）需要真实多模态模型 Key；本地用假服务只能验证到接口与对话文本兜底路径，接入真实 Key 后建议补一组「发截图 + 开启 RAG」实测。
- 学习单元目前只做分组与展示；「以单元为单位创建人格」「按单元检索」可作为后续增量。
- 自检题目暂存在进程内存（`quizStore`），重启后需重新出题；如需持久化可落 `data/quizzes.json`。
- 权重演化基于反馈的简单乘法；后续可引入时间衰减与更多信号（引用次数、话题命中率）。
