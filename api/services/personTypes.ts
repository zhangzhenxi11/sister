/**
 * 人物档案（Person）
 *
 * 产品模型的核心：以"人"为中心，而不是以"会话"为中心。
 * 每个档案对应现实中的一个人（小雨、公司的李…），
 * 聊天记录只是这个人的材料，画像与关系进度随对话持续演进。
 *
 * 图片不进入任何存储：只在当轮请求的内存里用于识图，用完即弃。
 */
import type { RivalProfile, RelationshipStage, SignalSummary } from './analysis/types.js';

/** 人物档案 */
export interface Person {
  id: string;
  /** 归属用户 */
  userId: string;
  /** 显示名（如"小雨"） */
  name: string;
  /** 备注：怎么认识的、在哪加的等 */
  note?: string;
  /** 头像用文字（取名字首字），前端渲染成彩色圆形 */
  avatarText: string;
  /** 头像配色索引 0-7，保证同一人颜色稳定 */
  colorIndex: number;

  // ── 画像（由分析结果持续更新）──
  /** 对方侧写；尚未分析时为 null */
  profile: RivalProfile | null;
  /** 关系阶段 */
  stage: RelationshipStage;
  /** 阶段判定理由 */
  stageReason: string;
  /** 最近一次信号摘要（净评分、连续 IOD 等） */
  signals: SignalSummary | null;
  /** 最近一次建议的策略标签（如"观察 · 蓄能"） */
  lastStrategyLabel?: string;

  // ── 统计 ──
  /** 消息总数（仅文本） */
  messageCount: number;
  /** 最近互动时间 */
  lastActiveAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

/** 新建人物时的入参 */
export interface CreatePersonInput {
  name: string;
  note?: string;
}

/** 画像更新入参（分析结果回写） */
export interface PersonProfilePatch {
  profile?: RivalProfile;
  stage?: RelationshipStage;
  stageReason?: string;
  signals?: SignalSummary;
  lastStrategyLabel?: string;
}
