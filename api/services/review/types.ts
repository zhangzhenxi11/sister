/**
 * 复盘总结（长聊天记录分析）的类型定义。
 *
 * 与「截图速析」的区别：
 *  - 速析：少量截图 → 逐条结构化 → 当下怎么回
 *  - 复盘：整段导出 → 全量确定性统计 + 采样 LLM → 这段时间关系怎么样、接下来怎么做
 */

/** 解析后的单条消息（复盘用） */
export interface ReviewTurn {
  /** 原始时间字符串（可能为空） */
  time: string;
  /** 解析出的 Date（无法解析时为 null） */
  date: Date | null;
  speaker: string;
  text: string;
}

/** 全量统计（纯确定性计算，零 LLM） */
export interface ReviewStats {
  totalMessages: number;
  /** 各发言人消息数（按数量降序） */
  speakers: { name: string; count: number; ratio: number }[];
  timeStart: string | null;
  timeEnd: string | null;
  /** 覆盖天数（有日期信息时） */
  days: number | null;
  avgPerDay: number | null;
  /** 最活跃时段（0-23，null 表示无时间信息） */
  topHour: number | null;
  /** 最长连续沉默天数（双方都没说话） */
  longestSilenceDays: number | null;
  /** 每日首条消息的发起人统计 */
  initiators: { name: string; count: number }[];
  /** 各发言人平均消息长度 */
  avgLength: { name: string; avg: number }[];
}

/** LLM 复盘输出 */
export interface ReviewInsight {
  /** 整体复盘（3-5 句） */
  summary: string;
  /** 关系走向（升温/平稳/降温 + 依据） */
  trajectory: string;
  /** 关键节点 */
  keyMoments: string[];
  /** 阶段判定（与分析流水线同一枚举） */
  stage: string;
  /** 对方态度评估 */
  rivalAttitude: string;
  ioiScore: number;
  iodScore: number;
  /** 行动建议 */
  advice: string[];
}

export interface ReviewResult {
  id: string;
  createdAt: Date;
  userId?: string;
  /** 归档到的人物（匿名复盘为空） */
  personId?: string;
  source: {
    fileName: string;
    format: string;
    messageCount: number;
    /** 采样送入 LLM 的消息数（全量统计不采样） */
    sampledCount: number;
  };
  stats: ReviewStats;
  insight: ReviewInsight;
  /** 复用规则引擎的策略决策 */
  decision: {
    strategy: string;
    strategyLabel: string;
    action: string;
    ruleId: string;
    reason: string[];
  };
  metadata: {
    model: string;
    mock: boolean;
    degradedSteps: string[];
    durationMs: number;
  };
}
