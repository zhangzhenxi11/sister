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

/**
 * 思路指引（复盘联动到聊天输入框的"下一步该怎么想"）。
 *
 * 两种来源（由 `source` 区分）：
 *   - `source: 'jiushu'`（默认）—— 按九术体系：当前第几术 → 下一步 / 回退到哪一步
 *   - `source: 'persona'`—— 按用户选择的人格（导师人格）：用该人格的观点树给出
 *     "按这个人的思路，你卡在哪、下一步该怎么想"
 *
 * 现有策略（advance/hold/retreat_*）是「横向」判断（该不该推进）；
 * 这里补「纵向」——在所选思路体系里走到了哪一步。
 */
export interface ReviewTacticGuide {
  /** 来源：jiushu = 默认九术流水线；persona = 用户选择的人格 */
  source: 'jiushu' | 'persona';
  /** 来源名字（"默认 · 九术流水线" 或人格名）——给 UI 展示 */
  sourceName: string;
  /** 九术体系里的当前层级（如"第一术 女性解码"）——由命中的 tactics 映射；人格来源时可为空 */
  currentLevel?: string;
  /** 下一步建议 */
  nextStep: string;
  /** 是否建议回退以及回退到哪一步 */
  retreatTo?: string;
  /** 需要回退时的说明 */
  retreatHint?: string;
  /** 对应的九术操作词（默认来源时来自规则命中的 tactics；人格来源时可为空） */
  tactics: string[];
  /** 一句话总体建议（给输入框联动条展示） */
  headline: string;
  /**
   * 问题点定位（复盘专用）：按所选思路，这次聊天里最关键的几处问题分别是什么、
   * 对应思路里的哪条观点/哪个阶段。
   */
  problemPoints?: Array<{
    /** 问题点（一句话描述，如"对方连回三个嗯还在追问原因"） */
    point: string;
    /** 思路依据（引用了九术的哪一层 / 人格树里的哪条观点） */
    basis: string;
    /** 建议怎么改（一句话） */
    fix: string;
  }>;
}

/**
 * 复盘后「画像联动」的结果（随 done 事件返回给前端；不写入 ReviewResult）。
 * 复盘归档到人物时，会同步用本次解析出的对方发言生成画像候选（pending）。
 */
export interface ReviewPortraitLink {
  /** 新生成的画像候选条数（状态为 pending，需用户确认） */
  items: number;
  /** 提取到的对方发言条数 */
  rivalTurnCount: number;
  /** 是否降级数据（LLM 不可用） */
  mock: boolean;
  /** 失败原因（有值表示画像刻画没成功，但不影响复盘本身） */
  error?: string;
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
    /** 九术层级指引（2026-12-28 新增：复盘→输入框联动用） */
    tacticGuide?: ReviewTacticGuide;
  };
  metadata: {
    model: string;
    mock: boolean;
    degradedSteps: string[];
    durationMs: number;
  };
}
