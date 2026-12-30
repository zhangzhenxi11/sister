/**
 * 第 3 步：阶段判定器
 * 对话 + 侧写 → 关系阶段 RelationshipStage
 */
import { chatJSON } from './llm.js';
import type { ParsedDialog, RelationshipStage, RivalProfile } from './types.js';

const STAGES: RelationshipStage[] = ['陌生', '破冰', '熟悉', '升温', '暧昧', '确立'];

const MOCK_STAGE = {
  stage: '升温' as RelationshipStage,
  reason: '已有单独邀约与旧话题延续，属升温期；但对方近期 IOD 明显，推进需放缓',
};

export async function assessStage(
  dialog: ParsedDialog,
  profile: RivalProfile,
  /** 人格视角（2026-12-31）：有值时以该人格的知识体系为判定参照 */
  persona?: { name: string; context: string },
): Promise<{ stage: RelationshipStage; stageReason: string; mock: boolean }> {
  /** 人格透镜：把人格知识注入为判定参照（无则整段省略，保持原行为） */
  const lens = persona
    ? `\n【分析参照：${persona.name}的知识体系（按此视角判定阶段）】\n${persona.context.slice(0, 2500)}\n`
    : '';
  const { data, mock } = await chatJSON<{ stage: string; reason: string }>({
    label: 'analysis/stage',
    system: `你是关系阶段判定器。阶段只能是：${STAGES.join(' / ')}。只输出 JSON。`,
    user: `对话记录：
${dialog.turns.map((t, i) => `#${i + 1} [${t.speaker === 'user' ? '我方' : '对方'}] ${t.text}`).join('\n')}

对方侧写：${profile.traits.join('、')}；防御等级 ${profile.defenseLevel}。
${lens}
输出 JSON：
{ "stage": "上述六个阶段之一", "reason": "判定依据，一句话${persona ? '，体现人格视角' : ''}" }
只输出 JSON。`,
    temperature: 0.2,
    mock: MOCK_STAGE,
  });

  const stage = STAGES.includes(data?.stage as RelationshipStage)
    ? (data.stage as RelationshipStage)
    : '破冰';
  return { stage, stageReason: String(data?.reason ?? ''), mock };
}
