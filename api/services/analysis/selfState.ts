/**
 * 第 8 步：内核校验层（P0-4b · ★架构级改造）
 *
 * 设计依据：docs/SELF-MODEL.md §3.4。
 *
 * 主命题：L1/L2 是 L4/L3 的表现形式。
 *   脱离内核谈技巧 = 教会小男孩更熟练地讨好。
 *
 * 职责：
 *   1. 检测我方在本次互动中的状态（小男孩 / 男人 / 过渡期）；
 *   2. mode === 'boy' 时**否决**原话术并改写为符合内核的版本（硬约束拦截）；
 *   3. 无论是否拦截，都产出 SelfStateCheck 供前端展示"我此刻的状态"。
 *
 * 边界（必须遵守）：
 *   - 只陈述事实观察，不给用户贴负面标签；
 *   - 不鼓励操控或打压对方，只解释"保护自己的节奏"。
 *   原则：镜子的作用是照见，不是审判。
 */
import { chatJSON } from './llm.js';
import { pickArray, pickString } from '../json.js';
import type {
  ParsedDialog,
  ReplySuggestion,
  SignalSummary,
} from './types.js';
import type { SelfMode, SelfStateCheck, SelfSymptom, SelfValue } from '../selfTypes.js';

/* ==================== 确定性症状检测 ==================== */

/**
 * 检测信号（全部从现有数据推导，无需新采集）。
 *
 * 三个症状及其可检测特征（对应 L4 资料《泡妞的本质》三症状）：
 *   - seeking_approval   求批准：反复征求确认、问"你怎么想"
 *   - fear_of_disconnect 怕断联：对方冷淡（iodStreak 高）时仍高频发消息
 *   - over_explaining    过解释：我方单条消息显著偏长、出现自证句式
 */

/** 求批准：我方消息中的征求意见/自我怀疑句式 */
const APPROVAL_PATTERNS = [
  /是不是我(哪里|哪点|什么)?(没做好|做错|不对)/,
  /你(到底)?(怎么想|什么意思|是怎麼想)/,
  /你是不是(不想|不愿意|不喜欢)/,
  /我(是不是|会不会)(说错|做错|太)/,
  /你觉得我(怎么样|如何)/,
];

/** 过解释：自证与辩白句式 */
const SELF_PROOF_PATTERNS = [
  /(我)?真的(不是|没有)/,
  /你要(相信|信任)我/,
  /不是你想的那样/,
  /我(对|跟)你(是)?(很)?认真/,
  /我可以解释/,
];

/** 焦虑式追问（怕断联的典型表现） */
const ANXIOUS_PATTERNS = [
  /你在(忙|干嘛|做什么)吗/,
  /怎么(突然)?(不回|不理|不说话)/,
  /是不是(我|哪里)/,
  /(到底|究竟)(什么意思|怎么样)/,
  /在吗[?？]?$/,
];

function matchAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some(p => p.test(text));
}

interface DetectedFacts {
  /** 我方消息条数 */
  userCount: number;
  /** 我方平均字数 */
  userAvgLen: number;
  /** 命中的求批准句式数 */
  approvalHits: number;
  /** 命中的自证句式数 */
  selfProofHits: number;
  /** 命中的焦虑追问句式数 */
  anxiousHits: number;
}

/** 从对话中提取确定性事实（不调 LLM） */
function detectFacts(dialog: ParsedDialog): DetectedFacts {
  const userTurns = dialog.turns.filter(t => t.speaker === 'user');
  const texts = userTurns.map(t => t.text);
  const totalLen = texts.reduce((sum, t) => sum + t.length, 0);

  return {
    userCount: texts.length,
    userAvgLen: texts.length > 0 ? totalLen / texts.length : 0,
    approvalHits: texts.filter(t => matchAny(t, APPROVAL_PATTERNS)).length,
    selfProofHits: texts.filter(t => matchAny(t, SELF_PROOF_PATTERNS)).length,
    anxiousHits: texts.filter(t => matchAny(t, ANXIOUS_PATTERNS)).length,
  };
}

/** 各症状的判定阈值 */
const THRESHOLDS = {
  /** 求批准：至少 2 条命中，或命中率超过 1/3 */
  approvalHits: 2,
  /** 过解释：至少 2 条命中 */
  selfProofHits: 2,
  /** 怕断联：连续冷淡 ≥ 3 轮 且 我方仍高频发言 ≥ 4 条 */
  iodStreak: 3,
  anxietyMinTurns: 4,
};

/**
 * 确定性状态判定。
 *
 * 返回命中症状列表；由调用方决定是否叠加 LLM 复核。
 */
export function detectSymptoms(facts: DetectedFacts, summary: SignalSummary): SelfSymptom[] {
  const symptoms: SelfSymptom[] = [];

  // 求批准：命中数达标，或命中密度高
  const approvalDensity = facts.userCount > 0 ? facts.approvalHits / facts.userCount : 0;
  if (facts.approvalHits >= THRESHOLDS.approvalHits || approvalDensity >= 1 / 3) {
    symptoms.push('seeking_approval');
  }

  // 过解释：命中数达标，或我方消息显著偏长（≥ 60 字）且含自证句式
  if (facts.selfProofHits >= THRESHOLDS.selfProofHits || (facts.selfProofHits >= 1 && facts.userAvgLen >= 60)) {
    symptoms.push('over_explaining');
  }

  // 怕断联：对方持续冷淡，我方仍高频发言/追问
  if (
    summary.iodStreak >= THRESHOLDS.iodStreak &&
    (facts.userCount >= THRESHOLDS.anxietyMinTurns || facts.anxiousHits >= 2)
  ) {
    symptoms.push('fear_of_disconnect');
  }

  return symptoms;
}

/** 症状 → 中性的事实观察描述（不评判） */
const SYMPTOM_OBSERVATION: Record<SelfSymptom, string> = {
  seeking_approval: '你在这段对话里多次向对方确认态度（是不是我哪里不好、你怎么想）',
  fear_of_disconnect: '对方连续几轮回应偏冷，而你这边仍在高频发消息',
  over_explaining: '你这边的消息篇幅变长，并出现了向对方解释、自证的表达',
};

/** 症状 → 一句话提醒（引用 L4 理论，简洁中性） */
const SYMPTOM_REMINDER: Record<SelfSymptom, string> = {
  seeking_approval: '主导的第一步，是把重心从「求被选」拉回「我来判断」',
  fear_of_disconnect: '她不给窗口，我就收——她冷下来，我先看事实，不脑补',
  over_explaining: '被误解时不必立刻跪下解释，你的定义权可以留在自己手里',
};

/** 由症状推导总体状态 */
function deriveMode(symptoms: SelfSymptom[]): SelfMode {
  if (symptoms.length === 0) return 'man';
  if (symptoms.length === 1) return 'transition';
  return 'boy';
}

/**
 * 基于确定性事实生成状态觉察（不调 LLM 的快速路径）。
 */
export function checkSelfStateDeterministic(
  dialog: ParsedDialog,
  summary: SignalSummary,
): SelfStateCheck {
  const facts = detectFacts(dialog);
  const symptoms = detectSymptoms(facts, summary);
  const mode = deriveMode(symptoms);

  if (symptoms.length === 0) {
    return {
      mode,
      symptoms,
      observation: '你在这段对话里保持了稳定的节奏，没有被对方的反应带跑',
      reminder: '继续按自己的节奏走：该推进时推进，该停时停',
    };
  }

  // 主症状取第一个（按检测顺序：求批准 → 怕断联 → 过解释）
  const primary = symptoms[0];
  return {
    mode,
    symptoms,
    observation: symptoms.map(s => SYMPTOM_OBSERVATION[s]).join('；'),
    reminder: SYMPTOM_REMINDER[primary],
  };
}

/* ==================== 硬约束改写 ==================== */

/** 把 SelfValue 底线项转成改写的约束文本 */
function boundariesOf(values: SelfValue[]): string[] {
  return values
    .filter(v => v.category === 'boundary' && (v.status ?? 'confirmed') === 'confirmed')
    .map(v => v.content);
}

interface ReviseResult {
  suggestions: ReplySuggestion[];
  /** 是否实际发生了改写 */
  revised: boolean;
}

/**
 * 按内核改写话术（硬约束拦截）。
 *
 * 触发条件：mode === 'boy'。
 * 目标：把"讨好的、自证的、逼问的"话术，改写为"有节奏、有边界"的版本。
 *
 * 失败兜底：LLM 不可用时，**不返回原话术**（那可能违反内核），
 * 而是返回空数组 + 由调用方提示"暂不给话术"。
 */
export async function reviseWithSelf(
  suggestions: ReplySuggestion[],
  state: SelfStateCheck,
  boundaries: string[],
): Promise<ReviseResult> {
  if (suggestions.length === 0) {
    return { suggestions, revised: false };
  }

  const symptomLabels: Record<SelfSymptom, string> = {
    seeking_approval: '求批准（反复确认对方态度）',
    fear_of_disconnect: '怕断联（对方冷淡时仍持续追发）',
    over_explaining: '过解释（急着自证清白）',
  };

  const { data, mock } = await chatJSON<{ suggestions: Array<{ text: string; risk: string; tactics?: string[] }> }>({
    label: 'analysis/self-revise',
    system:
      '你是话术改写器。任务：把带「小男孩模式」色彩的话术，改写为保持自己节奏与边界的版本。只输出 JSON。\n' +
      '改写原则：\n' +
      '1. 不讨好、不求确认、不逼对方表态；\n' +
      '2. 不自证清白、不解释过多；\n' +
      '3. 保留原话术的推进意图（若原本是退，则保持退）；\n' +
      '4. 语气平静、有分寸，不冷嘲热讽，不操控对方；\n' +
      '5. 篇幅不比原文更长。',
    user: `【我方当前状态】${state.observation}
【需要纠正的模式】${state.symptoms.map(s => symptomLabels[s]).join('；')}
${boundaries.length > 0 ? `【我的底线（不可违背）】${boundaries.join('；')}` : ''}

【原始话术（含小男孩模式色彩）】
${suggestions.map((s, i) => `${i + 1}. ${s.text}${s.risk ? `（风险：${s.risk}）` : ''}`).join('\n')}

请改写为符合上述原则的版本，输出 JSON：
{ "suggestions": [ { "text": "改写后话术", "risk": "风险说明", "tactics": [] } ] }
数量与原话术一致，每条 text 不超过 60 字。只输出 JSON。`,
    temperature: 0.6,
    mock: { suggestions: [] },
  });

  // LLM 降级：不返回原话术（可能违反内核），交给调用方提示"暂不给话术"
  if (mock) {
    console.warn('[self-state] 改写降级，不返回原话术（避免违反内核）');
    return { suggestions: [], revised: false };
  }

  const revised = pickArray(data, 'suggestions')
    .slice(0, 3)
    .map(s => {
      const text = pickString(s, 'text').trim();
      if (!text) return null;
      return {
        text,
        risk: pickString(s, 'risk').trim(),
        tactics: pickArray(s, 'tactics').map(String),
      };
    })
    .filter((s): s is ReplySuggestion => s !== null);

  return { suggestions: revised, revised: revised.length > 0 };
}

/** 便捷入口：给定 SelfProfile 的价值与状态，执行改写 */
export async function applySelfGate(
  suggestions: ReplySuggestion[],
  state: SelfStateCheck,
  values: SelfValue[],
): Promise<ReviseResult> {
  if (state.mode !== 'boy') {
    return { suggestions, revised: false };
  }
  return reviseWithSelf(suggestions, state, boundariesOf(values));
}
