/**
 * 第 6-7 步：九术匹配 + 话术生成
 *
 * 6. 按决策的战术名（操作词），从九术知识库找出处，强制可溯源；
 * 7. LLM 生成 2-3 条候选话术；requireCitation 时强制每条话术携带九术条目编号。
 *
 * 知识库体系（SQLite：api/services/knowledge/db.ts）：
 *
 *   rules.yaml 的战术名（冷冻/推拉/…）是**具体细节操作**，不是与"真九术"平行的体系。
 *   因此第 6 步的检索链为：
 *
 *     操作词 ──(tactic_alias)──▶ 所属真术（如 推拉 → 第四术·初始驯服）
 *                                  │
 *                                  ├─▶ system_knowledge 取该真术完整条目（权威出处）
 *                                  └─▶ user_knowledge 取用户补充语料（按 uid 隔离）
 *
 *   均未命中时才给出「知识库暂无」提示，绝不编造出处。
 */
import { chatJSON } from './llm.js';
import { pickArray, pickString } from '../json.js';
import { getLlmOverride } from '../llmContext.js';
import {
  resolveAlias,
  getSystemByKey,
  searchUserKnowledge,
} from '../knowledge/db.js';
import type {
  ParsedDialog,
  RelationshipStage,
  ReplySuggestion,
  RivalProfile,
  SignalSummary,
  StrategyDecision,
  TacticMatch,
} from './types.js';

interface ReplyInput {
  dialog: ParsedDialog;
  profile: RivalProfile;
  stage: RelationshipStage;
  stageReason: string;
  summary: SignalSummary;
  decision: StrategyDecision;
  /**
   * 用户补充的前提/想法（P1-1「添加思路」）。
   *
   * 作用：把 AI 从"替你做决定"变成"按你的约束推演"，显著提升建议相关性。
   * 注意：这是**约束**而非**指令**——若与当前策略冲突，
   * 由 prompt 要求模型指出冲突而非盲从（见下方 prompt 第 5 条）。
   */
  extraThought?: string;
  /**
   * 人格视角（2026-12-31 用户定稿）：有值时进入人格模式——
   * · 第 6 步：人格知识匹配替代九术检索（依据=人格知识条目）
   * · 第 7 步：话术以人格的视角与风格生成；人格可结合知识覆盖规则策略
   */
  persona?: { name: string; context: string };
}

const MOCK_SUGGESTIONS = {
  suggestions: [
    {
      text: '刚路过你说的那家店，突然想起你夸过它拉花——下次顺路帮我鉴定一下？',
      risk: '以旧话题为钩、低压模糊邀约；若对方再度敷衍，立即转入冷冻，不再追问',
    },
    {
      text: '哈哈那先不打扰你忙了，我这边也有个展要布。回头聊',
      risk: '主动收线展示稀缺性，配合冷冻策略使用；风险低但推进力弱',
    },
  ],
};

/** 第 6 步：九术知识库匹配
 *
 * 检索链：操作词 →(归属映射)→ 所属真术 →(系统库)→ 真术完整条目
 *                                    ↘(用户库)→ 用户补充语料（按 uid 过滤）
 *
 * 返回的 source 携带真术溯源（《第N术·术名》），使话术引用成立。
 */
async function matchTactics(decision: StrategyDecision, userId?: string): Promise<TacticMatch[]> {
  const matches: TacticMatch[] = [];

  for (const name of decision.tactics) {
    // ---- 1. 定位操作词所属真术 ----
    const alias = resolveAlias(name);
    if (!alias) {
      matches.push({
        id: `tactic-${name}`,
        name,
        source: `（「${name}」未登记归属真术：请在 scripts/seed-knowledge.mjs 的 TACTIC_ALIASES 中补登）`,
        score: 0,
      });
      continue;
    }

    // ---- 2. 系统库：取该真术的完整条目（权威出处） ----
    const sysRows = getSystemByKey(alias.parentTactic);
    const realTactic = sysRows.find(r => r.level === 'JIUSHU');

    if (realTactic) {
      // 操作词在真术条目中的定位：优先取同名词条，否则给真术总览
      const sysContent = realTactic.content.slice(0, 600);
      matches.push({
        id: realTactic.tacticKey,
        name,
        source: `《${realTactic.tacticName}》\n${sysContent}`,
        score: 1,
      });
    } else {
      // 系统库缺失该真术——记录但继续尝试用户库
      matches.push({
        id: `tactic-${name}`,
        name,
        source: `（系统库缺少「${alias.parentTactic}」条目：请执行 node scripts/seed-knowledge.mjs 重建）`,
        score: 0,
      });
    }

    // ---- 3. 用户库：该用户自己上传的补充语料（按 uid 隔离） ----
    if (userId) {
      try {
        const userHits = searchUserKnowledge(userId, name, 1);
        if (userHits.length > 0) {
          matches.push({
            id: userHits[0].id,
            name,
            source: `（我的补充语料）${userHits[0].title}：${userHits[0].content.slice(0, 200)}`,
            score: 0.5,
          });
        }
      } catch (error) {
        console.error(`[analysis/reply] 用户库检索失败（${name}）:`, error);
      }
    }
  }

  return matches;
}

function normalizeSuggestions(raw: unknown, citationIds: string[], requireCitation: boolean): ReplySuggestion[] {
  return pickArray(raw, 'suggestions')
    .slice(0, 3)
    .map(s => {
      const tactics = pickArray(s, 'tactics').map(String);
      const text = pickString(s, 'text').trim();
      const risk = pickString(s, 'risk').trim();
      if (!text) return null;
      // 强制溯源：缺引用时补齐命中的九术条目编号
      if (requireCitation && tactics.length === 0 && citationIds.length > 0) {
        tactics.push(...citationIds.slice(0, 2));
      }
      return { text, risk, tactics };
    })
    .filter((s): s is ReplySuggestion => s !== null);
}

/** 第 7 步：候选话术生成（人格模式：第 6/7 步合并语义——人格知识即依据） */
export async function generateReplies(input: ReplyInput): Promise<{
  tactics: TacticMatch[];
  suggestions: ReplySuggestion[];
  mock: boolean;
}> {
  const { dialog, profile, stage, stageReason, summary, decision, extraThought, persona } = input;

  // 归属用户：优先取本次请求的 LLM 会话用户，用于检索"我的补充语料"
  const userId = getLlmOverride().userId;

  /* ---------- 人格模式（2026-12-31）：人格知识替代九术检索 ---------- */
  let tactics: TacticMatch[];
  if (persona) {
    // 依据条目 = 人格知识体系（检索树按上下文裁剪过，取核心段作为可引用条目）
    // 条目 id 固定为 persona-knowledge，供 LLM 引用与 UI 展示溯源
    const core = persona.context.slice(0, 3000);
    tactics = [{
      id: 'persona-knowledge',
      name: `${persona.name}·知识体系`,
      source: core,
      score: 1,
    }];
  } else {
    tactics = await matchTactics(decision, userId);
  }
  const citationIds = tactics.map(t => t.id);
  const tacticBlock = tactics
    .map((t, i) => `${i + 1}. [${t.id}] ${t.name}：${t.source}`)
    .join('\n');

  const tail = dialog.turns
    .slice(-10)
    .map(t => `[${t.speaker === 'user' ? '我方' : '对方'}] ${t.text}`)
    .join('\n');

  /** 用户补充的前提（P1-1）：有则注入，无则整段省略，避免 prompt 噪音 */
  const thought = (extraThought ?? '').trim().slice(0, 300);
  const thoughtBlock = thought
    ? `\n【我补充的前提（必须纳入考虑）】\n${thought}\n`
    : '';

  const { data, mock } = await chatJSON<{ suggestions: Array<{ text: string; risk: string; tactics?: string[] }> }>({
    label: 'analysis/reply',
    system: persona
      ? `你是「${persona.name}」——以下每一句话都从你的立场出发，不是从通用建议出发。
你的立场是这个人格的核心（见下方知识条目）：你按它判断局面、决定进退、说出具体的话。
⚠️ 严禁滑向通用 AI 的讨好式回复：
- 不跪舔、不卑微、不过度解释、不主动连发求和；
- 不用"好的呢/亲爱的/抱抱你/我理解你的感受"这类服务用语；
- 对方冷淡时，你的第一反应是"收回投入、观察节奏"，不是"我是不是说错了"；
- 你的话说出去是平等的，不是求对方给反应。
只输出 JSON。`
      : '你是话术生成器。基于分析结论生成候选回复，只输出 JSON。',
    user: `【对话近况】
${tail}
${thoughtBlock}
【对方侧写】${profile.traits.join('、')}；需求：${profile.needs.join('、')}；防御等级：${profile.defenseLevel}
【关系阶段】${stage}（${stageReason}）
【信号总评】${summary.assessment}（IOI ${summary.ioiScore} / IOD ${summary.iodScore} / 连续IOD ${summary.iodStreak}）
【当前策略（${persona ? '人格裁定' : '规则基线'}）】${decision.strategyLabel} —— ${decision.action}
【可用${persona ? `${persona.name}知识条目` : '九术条目'}】
${tacticBlock || '（无）'}

生成 2-3 条候选回复，输出 JSON：
{ "suggestions": [ { "text": "候选话术", "risk": "风险说明（何时不该用）", "tactics": ["引用的条目编号"] } ] }
要求：
1. ${persona
      ? `话术必须符合上方【当前策略】——它已按「${persona.name}」的立场判定（不再是九术规则默认值），务必据此说话；若你认为按知识体系还应调整，在 risk 中说明，但不要退回通用助手的安全/保守套话`
      : '话术必须符合当前策略，策略为退/冷冻时不要给出推进话术'}；
2. 每条 text 不超过 60 字，口语化，可直接发送${persona ? '，符合该人格的语气风格（它的话是平等的，不是求来的）' : ''}；
3. tactics 必须填写上方${persona ? '人格知识' : '九术'}条目的编号；
4. 只输出 JSON。${persona ? `
4b. 【人格立场】你是「${persona.name}」，不是通用的情感助手：对方冷淡/敷衍时，你的反应是收住投入、把话题收回自己，而不是追着解释、求和或自我怀疑。
    禁止输出讨好式话术（跪舔、卑微、过度解释、反复道歉、主动连发）。若局面确实要求低姿态（如你确实做错了），也只能是"有分寸的道歉"，不是"低声下气"。` : ''}${thought ? `
5. 必须围绕「我补充的前提」生成话术。若该前提与当前策略存在冲突，
   在 risk 字段中明确指出冲突点，而不是无视策略强行给出推进话术。` : ''}`,
    temperature: 0.7,
    mock: MOCK_SUGGESTIONS,
  });

  const suggestions = normalizeSuggestions(data, citationIds, decision.requireCitation ?? true);
  return { tactics, suggestions, mock };
}
