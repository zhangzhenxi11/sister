/**
 * 自我档案（Self）类型定义
 *
 * 产品模型的核心前提：**TA 是变量，「我」是常量**。
 * 一段关系会结束，但"我"会带到下一段关系里。
 * 因此数据的重心不能只放在 Person（对方）上，必须有 Self（自己）。
 *
 * 三层递进：
 *   了解自己（采集）→ 模仿自己（生成）→ 成长自己（沉淀）
 *
 * 主命题（见 docs/SELF-MODEL.md §3.4）：
 *   L1/L2 是 L4/L3 的表现形式（投影）。
 *   脱离内核谈技巧 = 教会小男孩更熟练地讨好。
 *
 * 隐私边界：
 *   - 语料只用于提取**语言形式**（句长/语气词/标点/基调），不评判内容；
 *   - 三观/心理活动属高敏感推断，必须"推断 → 展示 → 用户确认"后才生效。
 */

/** 语料来源 */
export type CorpusSource =
  | 'screenshot' // 截图分析出的我方发言（被动）
  | 'chat'       // 日常对话中我输入的文字（被动）
  | 'manual';    // 用户主动贴的文字

/** 一条语料（落库形态，仅存文本 + 来源，不含原图） */
export interface SelfCorpusItem {
  id: string;
  text: string;
  source: CorpusSource;
  /** 关联的对话对象（若来自某段关系） */
  personId?: string;
  createdAt: Date;
}

/**
 * 说话风格卡：从用户语料中提取，用于让 AI "像我"。
 *
 * 只分析**语言形式**，不涉及内容评判与隐私。
 */
export interface SelfStyleCard {
  /** 一句话风格概述，如"短句为主、爱用语气词、少用句号" */
  summary: string;
  /** 句式特征：平均句长、是否用问句、是否连发多条 */
  sentencePattern: string[];
  /** 高频口头禅 / 语气词，如 ["哈哈哈", "确实", "emmm"] */
  catchphrases: string[];
  /** 标点与表情习惯，如"几乎不用句号"、"常用[doge]" */
  punctuationHabits: string[];
  /** 情绪基调：克制的 / 热情的 / 自嘲的 */
  tone: string;
  /** 提取来源语料条数（用于"越贴越像"的进度反馈） */
  sampleCount: number;
  updatedAt: Date;
}

/** 价值体系分类 */
export type SelfValueCategory =
  | 'appearance' // 外形
  | 'career'     // 事业
  | 'ability'    // 能力
  | 'character'  // 性格
  | 'life'       // 生活
  | 'boundary'   // 底线（生成硬约束）
  | 'ideal';     // 我想成为的样子（描述方向，区别于其他类的现状）

/**
 * 价值体系条目（会什么 / 有什么 / 想成为什么）
 *
 * 必须结构化（category + weight）而非一段自由文本，
 * 否则无法用于生成时的硬约束（见 docs/SELF-MODEL.md §6.2）。
 */
export interface SelfValue {
  id: string;
  category: SelfValueCategory;
  /** 内容，如"情绪稳定，不轻易炸" */
  content: string;
  /** 权重 0-1：我多看重这一条（用于生成时的优先级） */
  weight: number;
  /** 来源：手填 / 从对话语料推断 / 从学习资料内化 */
  source?: 'manual' | 'inferred' | 'learned';
  /** 推断类条目的确认状态（高敏感推断不可自动生效） */
  status?: 'confirmed' | 'pending';
  createdAt: Date;
  updatedAt: Date;
}

/** 自我档案（一个人只有一份） */
export interface SelfProfile {
  userId: string;
  /** 自称 / 希望别人怎么称呼我 */
  displayName?: string;
  /** 一句话自我定位 */
  positioning?: string;
  /**
   * MBTI 人格类型（如 "INFJ"）。
   *
   * 采集方式：用户手填为主；语料足够时由系统推断并请用户确认
   * （高敏感推断不可自动生效，见 docs/SELF-MODEL.md §8 原则 9）。
   */
  mbti?: string;
  /**
   * MBTI 的来源标记。
   *   manual    —— 用户手填（可信）
   *   inferred  —— 系统从语料推断（需用户确认后才算 manual）
   */
  mbtiSource?: 'manual' | 'inferred';
  /** 说话风格卡；尚未提取时为 null */
  styleCard: SelfStyleCard | null;
  /** 价值体系条目 */
  values: SelfValue[];
  /** 硬信息（可选，允许留空） */
  portrait?: {
    appearance?: string;
    career?: string;
    ability?: string;
    character?: string;
    life?: string;
  };
  /** 累计语料条数（用于"越贴越像"的进度反馈） */
  corpusSamples: number;
  /**
   * 距上次风格融合**尝试**后新增的语料条数。
   * 达到阈值（见 CORPUS_FUSION_THRESHOLD）时触发一次风格融合，
   * 避免每来一条语料就调一次 LLM。
   *
   * 注意：**降级时也会清零**（见 selfRepo.markFused 注释）。
   * 否则 LLM 持续不可用（如 API 欠费）时，
   * 每新增一条语料都会重复触发一次注定失败的融合。
   */
  pendingCorpus: number;
  /** 上次融合尝试时间（用于降级退避的可观测性） */
  lastFusionAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

/** 成长轨迹主题（对应 L4 资料的六道关卡，见 docs/L4/README.md） */
export type SelfGrowthTheme =
  | 'approval'    // 求批准 → 我来判断
  | 'disconnect'  // 怕断联 → 能承受悬
  | 'self_proof'  // 急着自证 → 承受误解
  | 'rhythm'      // 控制女人 → 控制自己
  | 'loss'        // 怕失去 → 完成断奶
  | 'definition'; // 定义权归还自己

/** 成长轨迹：每次复盘沉淀一条 */
export interface SelfGrowthLog {
  id: string;
  userId: string;
  /** 关联的对方（可选） */
  personId?: string;
  /** 本次触及的关卡主题 */
  theme?: SelfGrowthTheme;
  /** 本次复盘结论：我在这次互动中的模式 */
  insight: string;
  /** 价值冲突提示：我的行为与价值体系是否一致 */
  valueConflict?: string;
  /** 建议的自我调整 */
  adjustment?: string;
  createdAt: Date;
}

/** 自我状态觉察（内核校验层产出，见 docs/SELF-MODEL.md §3.4.3） */
export type SelfMode = 'boy' | 'man' | 'transition';

/** 小男孩模式的三个症状（对应 L4 资料三症状） */
export type SelfSymptom =
  | 'seeking_approval'   // 求批准：反复确认"她怎么想"
  | 'fear_of_disconnect' // 怕断联：连续追发、逼清楚
  | 'over_explaining';   // 过解释：被质疑即自证

export interface SelfStateCheck {
  /** 我方在本次互动中的状态判断 */
  mode: SelfMode;
  /** 命中的症状 */
  symptoms: SelfSymptom[];
  /** 事实观察（只说看到了什么，不评判） */
  observation: string;
  /** 一句话提醒（可引用 L4 理论原话） */
  reminder: string;
  /**
   * 对应 L4 六关卡主题（由主症状映射而来）。
   *
   * 用途：打通「状态觉察 → 成长沉淀」链路——
   * 复盘时据此写入 SelfGrowthLog.theme，让用户看到自己正在跨哪一关。
   * 无症状（man 模式）时不设置。
   */
  theme?: SelfGrowthTheme;
}

/** 新建/更新 Self 档案的入参 */
export interface UpdateSelfInput {
  displayName?: string;
  positioning?: string;
  /** MBTI 类型；传空串表示清除 */
  mbti?: string;
  portrait?: SelfProfile['portrait'];
}

/**
 * 语料融合阈值：累积新增达到这个条数时，自动触发一次风格融合。
 * 目的：避免每条语料都调一次 LLM。
 */
export const CORPUS_FUSION_THRESHOLD = 20;

/** 语料池单用户上限，超出时丢弃最旧的（防无限增长） */
export const MAX_CORPUS_ITEMS = 2000;

/** 风格卡融合后保留的口头禅条数 */
export const MAX_CATCHPHRASES = 10;

/**
 * 未建档时的中性内核基线。
 *
 * 设计理由（docs/SELF-MODEL.md §3.4.4）：
 * 冷启动**不跳过内核层**，否则立即退回"纯术"、失去与截图产品的区分度。
 * 基线既不偏向讨好，也不偏向强势。
 */
export const NEUTRAL_SELF_BASELINE = {
  positioning: '一个在了解自己、尚未定型的人',
  values: [
    { category: 'boundary' as const, content: '不违背自己的意愿去讨好', weight: 1.0 },
    { category: 'ideal' as const, content: '想成为一个稳定、有分寸的人', weight: 1.0 },
  ],
};
