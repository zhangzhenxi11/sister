# 开发计划：人物工作台（本轮三项）

> 版本：v1（2026-12-23）
> 上游文档：`CHAT-FILE-FEATURES.md`（功能总规划）、`SELF-MODEL.md`（Self 中心化）
> 范围：本轮必做三项——复盘 Tab、TA 的画像、复盘归档人物（含人物详情页落地）

---

## 一、目标

把"上传聊天文件"的价值从"一次性分析"升级为"围绕具体人物的持续资产"：

1. **复盘 Tab**：用户上传 MemoTrace 导出文件，立即可见"这段时间关系怎么样"（后端已就绪，补前端）；
2. **复盘归档人物**：复盘不再是匿名的一次性动作，按人物累积形成历史；
3. **TA 的画像**：从同一份文件刻画对方的思维逻辑、心理、三观、性格、处世——每条推断附原句证据，用户确认后写入人物档案，反哺对话顾问。

## 二、现状盘点（已有资产）

| 资产 | 位置 | 状态 |
|---|---|---|
| 复盘后端四步流水线 | `api/services/review/` + `POST /api/review/stream` | ✅ 已冒烟通过 |
| 复盘持久化 | `data/reviews.json`（store.ts） | ✅ |
| 文件解析器（多格式） | `api/services/parsers/chatImport.ts` | ✅ |
| 采样器（头尾+关键词窗口） | `api/services/review/sampler.ts` | ✅ 可复用于画像 |
| 人物 API | `/api/chat/persons/*`（chat.ts） | ✅ |
| 人物选择器 | Chat/Analyze 页 activePersonId | ✅ |
| SSE 流式模式 | analyze/review 两条流式端点 | ✅ 前端模式可复用 |
| **人物详情页** | **不存在** | ⬜ 本轮新建 |

## 三、交付物 D1：复盘 Tab + 复盘面板

### 前端

- `src/pages/Analyze.tsx`：顶部加 Tab 切换「截图速析 / 复盘总结」，
  两 Tab 状态各自独立（复盘面板状态进 `analyzeStore` 或新 `reviewStore`，切换路由不丢）；
- 新组件 `src/components/ReviewPanel.tsx`：
  - 文件选择（html/docx/xlsx/txt/md，单文件，≤50MB）；
  - SSE 四步进度（复用步骤条 UI：文件解析 → 全量统计 → AI 复盘 → 策略决策）；
  - 结果视图：统计卡片（总消息/跨度/日均/活跃时段/最长沉默/发起人）、
    AI 复盘（总结/走向/关键节点/对方态度）、策略决策横幅、行动建议列表；
- `src/lib/reviewStream.ts`：multipart POST + SSE 读取（参照 analyzeStream）。

### 后端

已就绪，无需改动（`/api/review/stream`、`GET /api/review`、`GET/DELETE /api/review/:id`）。

### 验收标准

- 上传 MemoTrace HTML 后，四步进度实时推进，结果页展示统计与复盘内容；
- 降级时明确标注（LLM 不可用时统计仍完整展示）；
- 历史复盘列表可查看、可删除。

## 四、交付物 D2：复盘归档人物 + 人物详情页

### 数据模型

- `ReviewResult` 增加 `personId?: string`（可空：匿名复盘仍允许）；
- `POST /api/review/stream` 的 multipart 增加 `personId` 字段；
- `GET /api/review?personId=xxx` 支持按人物过滤。

### 人物详情页（新建 `src/pages/PersonDetail.tsx`，路由 `/persons/:id`）

```
┌─────────────────────────┐
│ 杨艳琴        [上传记录] │  ← 头部：头像/昵称/阶段/消息数
├─────────────────────────┤
│ TA 的画像（D3 落地）     │
├─────────────────────────┤
│ 复盘历史                 │  ← 该人物的历次复盘，按时间排列
│  ├ 2026-12-01 熟悉 · 观察·蓄能
│  └ …                    │
├─────────────────────────┤
│ [继续聊天]  [截图速析]   │  ← 跳转入口（带 personId）
└─────────────────────────┘
```

- 入口：Chat/Analyze 的人物选择器旁加"详情"跳转；
- 复盘 Tab（D1）上传时增加"归档到人物"下拉（默认当前活跃人物，可不选）。

### 验收标准

- 复盘完成并指定 personId 后，人物详情页"复盘历史"出现该条；
- 匿名复盘不出现在任何人物名下；
- 详情页区块为空时显示引导文案（"上传聊天记录生成 TA 的画像"）。

## 五、交付物 D3：TA 的画像（人物面貌刻画）

### 维度与机制

| 维度 | 采样关键词（窗口信号） | 输出 |
|---|---|---|
| 思维逻辑 | 因为/所以/然后/计划/打算 | 线性或发散、理性或感性主导 |
| 心理特征 | 没事/随便/算了/担心/害怕 | 安全感来源、防御模式、依恋倾向 |
| 三观/情感观 | 应该/值得/钱/家庭/结婚/未来 | 对关系/金钱/家庭的态度线索 |
| 性格 | 哈哈/烦/累/忙/开心/生气 | 内外向、情绪稳定性、幽默类型 |
| 处世态度 | 冲突/道歉/拒绝/帮忙/边界 | 冲突应对、边界感、付出模式 |

**硬性机制**：
1. 每条推断**必须附 1-3 条原句证据**（无证据不出结论）；
2. 每条推断带置信度（高/中/低）；
3. 全部以 **pending 候选**返回，**用户逐条确认/拒绝**后才写入人物档案；
4. 画像仅用于"理解与沟通"，不生成操控/打压策略（产品边界 #2）。

### 后端

- 新服务 `api/services/portrait/index.ts`：
  复用 chatImport 解析 + sampler 采样（按维度关键词分组取窗口），
  单次 LLM 调用输出五维 JSON（复用 `chatJSON`，失败降级并标注）；
- 数据模型（存 `data/portraits.json`）：
  ```ts
  interface PortraitItem {
    id: string;
    dimension: '思维逻辑' | '心理特征' | '三观情感观' | '性格' | '处世态度';
    content: string;          // 推断内容
    evidence: string[];       // 原句证据（1-3 条）
    confidence: 'high' | 'medium' | 'low';
    status: 'pending' | 'confirmed' | 'rejected';
  }
  interface Portrait {
    personId: string;
    items: PortraitItem[];
    updatedAt: Date;
  }
  ```
- API（挂 chat.ts persons 命名空间）：
  - `POST /api/chat/persons/:id/portrait/generate`（multipart 文件）→ 返回 pending 候选；
  - `GET /api/chat/persons/:id/portrait` → 全部候选 + 已确认画像；
  - `POST /api/chat/persons/:id/portrait/confirm`（`{ ids, action: 'confirm'|'reject' }`）→ 更新状态；
  - 确认后的条目聚合写入 `Person.profile`（聊天时随人物上下文注入）。

### 前端

- 人物详情页「TA 的画像」区块：
  - 空态：上传按钮 + 引导文案；
  - 生成中：SSE 或轮询进度（可与复盘共用上传入口，一次文件两个分析——**复用 D1 上传的文件**，避免二次上传）；
  - 候选列表：每条 = 维度标签 + 推断 + 可展开证据 + [确认]/[拒绝]；
  - 已确认区：按维度分组展示，作为 Person 画像的长期内容。

### 验收标准

- 每条推断可展开查看原句证据，无证据条目不得出现；
- 拒绝的候选不进入画像；确认后立即反映到聊天顾问的上下文；
- LLM 失败时降级提示，不留脏数据。

## 六、里程碑与顺序

```
M1（D1）：复盘 Tab + 面板            —— 纯前端，打通后端现有能力
M2（D2）：personId 归档 + 人物详情页  —— 新页面 + 小后端改动
M3（D3）：TA 的画像（生成+确认流）    —— 新服务 + 详情页区块
```

依赖关系：D3 依赖 D2 的详情页容器；D1 可独立先上。
上传入口复用：D2/D3 完成后，一次上传文件同时产出「复盘」与「画像候选」。

## 七、边界与红线

1. 画像推断必须附证据 + 用户确认，未确认不进档案；
2. 对方语料不进自我语料池（隐私隔离）；
3. 画像只服务"理解"，不生成操控策略；
4. 镜子原则：呈现对用户自身的观察时只陈述事实，不贴负面标签。

## 八、后期项备忘（不在本轮）

健康度仪表盘、关键时刻时间线、话题兴趣图谱、多对象对比、
话术有效性回溯、降温预警（触发条件见 `CHAT-FILE-FEATURES.md` §四）。
