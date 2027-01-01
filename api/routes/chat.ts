/**
 * /api/chat —— 情感顾问 Agent（对话 + 截图分析合一）
 *
 * 人物档案：/persons/**
 * 会话：/agent/conversations/**
 * 对话与分析：POST /agent/chat
 *   - 无图 → 常规多轮对话
 *   - 有图（单图/多图）→ 走完整分析流水线，返回结构化结果
 *
 * 旧的 POST /chat 保留以兼容现有调用方。
 */
import express, { type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { generateResponse, generateAgentReply, type AgentHistoryMessage } from '../services/chat.js';
import { errorMessage, friendlyUpstreamError } from '../services/errors.js';
import { analyzeImage } from '../services/multimodal.js';
import { createPersonaAgent } from '../services/personaAgent.js';
import { retrievePersonaContext } from '../services/personaDistill.js';
import { analyzeScreenshots } from '../services/analysis/index.js';
import { collectFromAnalysis, collectSelfCorpus } from '../services/self/collect.js';
import { selfRepo } from '../services/selfRepo.js';
import { buildStyleContext } from '../services/self/styleExtract.js';
import { NEUTRAL_SELF_BASELINE, type SelfProfile, type SelfStateCheck } from '../services/selfTypes.js';
import { checkSelfStateFromSelfReport } from '../services/analysis/selfState.js';
import type { AnalysisResult } from '../services/analysis/types.js';
import { searchSimilar } from '../services/vectorStore.js';
import { conversationRepo } from '../services/chatRepo.js';
import { personRepo } from '../services/personRepo.js';
import { isOwnerUid } from '../services/ownerRole.js';
import type { Person } from '../services/personTypes.js';
import { getPersonaById, getPersonas, getReviews, type StoredMessage } from '../data/store.js';
import { dedupeSharedCopies } from '../services/personaShare.js';
import { generatePortrait, getPortrait, getConfirmedPortraitText, resolvePortraitItems } from '../services/portrait/index.js';
import { llmQuota } from '../services/usage.js';

const router = express.Router();

/** 当前请求归属的用户；未登录用 anonymous（保证功能可用） */
function currentUser(req: Request): string {
  return req.user?.uid ?? 'anonymous';
}

/** 统一成 data URI，供视觉模型直接使用 */
function toDataUrl(image: string): string {
  return image.startsWith('data:') ? image : `data:image/jpeg;base64,${image}`;
}

/**
 * 聊天截图落盘（2026-12-30：切页回来历史丢图的修复）。
 * dataUrl → uploads/chatimg-xxx.png → 返回可访问的 URL 路径。
 * 消息里只存 URL（不存 base64，避免 conversations.json 膨胀）；
 * 静态服务由 app.use('/uploads', ...) 提供。
 * 落盘失败返回 null（不阻断对话流程，只是该图历史回看不可见）。
 */
function saveChatImage(dataUrl: string): string | null {
  try {
    const m = /^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/i.exec(dataUrl);
    if (!m) return null;
    const raw = m[1].toLowerCase();
    const ext = raw === 'jpeg' ? 'jpg' : raw;
    const buf = Buffer.from(m[2], 'base64');
    const name = `chatimg-${uuidv4()}.${ext}`;
    fs.writeFileSync(path.join(process.cwd(), 'uploads', name), buf);
    return `/uploads/${name}`;
  } catch (err) {
    console.warn('[chat] 截图落盘失败（不阻断对话）:', errorMessage(err));
    return null;
  }
}

/**
 * 把人物档案转成给模型看的一段背景描述。
 * 画像越完整，回复越贴合"跟谁聊"。
 */
function buildPersonContext(person: Person): string {
  const parts: string[] = [`对方叫「${person.name}」，当前关系阶段：${person.stage}。`];
  if (person.note) parts.push(`背景备注：${person.note}`);
  // P1-6 建档字段：先验越充分，冷启动时越不泛化
  if (person.source) parts.push(`认识渠道：${person.source}`);
  if (typeof person.meetCount === 'number') {
    parts.push(person.meetCount === 0 ? '尚未线下见过面（仅线上接触）' : `已见过 ${person.meetCount} 次面`);
  }
  if (person.goal) parts.push(`我当前的目标：${person.goal}`);
  if (person.profile) {
    const { traits, needs, defenseLevel, communicationStyle } = person.profile;
    if (traits.length) parts.push(`性格特质：${traits.join('、')}`);
    if (needs.length) parts.push(`核心需求：${needs.join('、')}`);
    parts.push(`防御等级：${defenseLevel === 'high' ? '高' : defenseLevel === 'low' ? '低' : '中'}`);
    if (communicationStyle) parts.push(`沟通风格：${communicationStyle}`);
  }
  if (person.signals) {
    parts.push(`最近信号：净评分 ${person.signals.netScore}，连续冷淡 ${person.signals.iodStreak} 轮`);
    if (person.signals.assessment) parts.push(`信号总评：${person.signals.assessment}`);
  }
  if (person.stageReason) parts.push(`阶段判定依据：${person.stageReason}`);
  // 深度画像：用户逐条确认过的推断（带证据），可信度高
  const portraitText = getConfirmedPortraitText(person.id);
  if (portraitText) parts.push(portraitText);

  // 最近一次复盘（若归档到此人）：把复盘结论与九术指引带进聊天，让建议接着复盘走
  const reviewText = buildLatestReviewContext(person.id);
  if (reviewText) parts.push(reviewText);

  return parts.join('\n');
}

/**
 * 某人物最近一次复盘的摘要（给聊天上下文用）。
 * 只取「结论性」字段（阶段/走向/建议/九术指引），不把聊天原文塞进 prompt。
 */
function buildLatestReviewContext(personId: string): string {
  try {
    const latest = getReviews()
      .filter(r => r.personId === personId)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
    if (!latest) return '';
    const lines: string[] = ['【最近一次复盘结论（供接着往下聊）】'];
    lines.push(`复盘阶段：${latest.insight.stage}；关系走向：${latest.insight.trajectory}`);
    if (latest.insight.rivalAttitude) lines.push(`对方态度：${latest.insight.rivalAttitude}`);
    if (latest.decision?.strategyLabel) lines.push(`当时建议策略：${latest.decision.strategyLabel}（${latest.decision.action}）`);
    const g = latest.decision?.tacticGuide;
    if (g) {
      if (g.source === 'persona') {
        lines.push(`思路来源：人格「${g.sourceName}」；${g.headline}`);
        if (g.problemPoints?.length) {
          lines.push('问题点定位：' + g.problemPoints.map(p => `${p.point}（依据：${p.basis}；改法：${p.fix}）`).join('；'));
        }
      } else {
        lines.push(`九术进度：当前在「${g.currentLevel}」；${g.retreatTo ? `建议回退到「${g.retreatTo}」` : `下一步：${g.nextStep}`}`);
      }
    }
    if (latest.insight.advice?.length) lines.push(`当时建议：${latest.insight.advice.slice(0, 3).join('；')}`);
    lines.push(
      g?.source === 'persona'
        ? `回答时请以此为准：按「${g.sourceName}」的思路继续，优先修正复盘指出的问题点。`
        : '回答时请以此为准：顺着复盘给出的九术层级走，不要跳过当前层级直接推进。',
    );
    return lines.join('\n');
  } catch {
    return '';
  }
}

/**
 * 把「我」的档案转成给模型看的一段背景描述（P0-4）。
 *
 * 与 buildPersonContext 对称：那个描述对方，这个描述我。
 * 关键约束：boundary（底线）类价值必须以"禁止"措辞给出，作为硬约束。
 */
function buildSelfContext(profile: SelfProfile): string {
  const parts: string[] = [];

  if (profile.positioning) parts.push(`自我定位：${profile.positioning}`);
  if (profile.mbti) {
    // MBTI 影响沟通偏好，作为风格约束注入（手填的可信度高于推断）
    const tag = profile.mbtiSource === 'inferred' ? '（系统推断，供参考）' : '';
    parts.push(`人格类型：${profile.mbti}${tag}`);
  }

  // 未建档：使用中性基线（冷启动不跳过内核层）
  const values = profile.values.length > 0 ? profile.values : NEUTRAL_SELF_BASELINE.values.map(v => ({
    category: v.category,
    content: v.content,
    weight: v.weight,
  }));

  const byCategory = (cat: string) => values.filter(v => v.category === cat);

  const boundaries = byCategory('boundary');
  if (boundaries.length > 0) {
    parts.push(`底线（硬约束，不可违背）：${boundaries.map(v => v.content).join('；')}`);
  }

  const ideals = byCategory('ideal');
  if (ideals.length > 0) {
    parts.push(`想成为的样子：${ideals.map(v => v.content).join('；')}`);
  }

  const others = values.filter(v => v.category !== 'boundary' && v.category !== 'ideal');
  if (others.length > 0) {
    parts.push(`自我认知：${others.map(v => v.content).join('；')}`);
  }

  if (!profile.positioning && values.length === 0) {
    return '';
  }
  return parts.join('\n');
}

/**
 * 「思路 / 人格」统一选择模型（2026-12-29 用户定稿 · 勿再拆回两组选择）
 *
 * 旧版有两个互不感知的选择器：
 *   ① 导师 4 风格（gentle/rational/humorous/direct）→ systemPrompt（语气措辞）
 *   ② 人格 personaId → personaContext（知识来源）
 * 用户反馈两者语义混淆、前者"不一定有作用"。现合并为**一个选择器**，
 * 一个选项 = 一种「顾问思路」，同时定下：怎么想（知识来源）+ 怎么说话（风格）。
 *
 * 两类选项：
 *   - 内置思路（id 固定）：默认（九术流水线）
 *     ※ 4 个风格预设 2026-12-29 已彻底删除（手写 prompt 零数据支撑，
 *       与人格混淆，用户定稿），旧 id 一律回落默认
 *   - 学习资料人格（动态，id = personaId）：知识树提供依据 + 自己的说话风格
 *
 * 边界（用户定稿口径）：选择器收敛后就是两类——
 *   默认九术 = 基础引擎（规则引擎 + 九术知识库，无预设腔调）；
 *   人格 = 蒸馏数据（知识树 + 规则，有真实资料支撑）。
 *
 * 兼容：旧请求仍可能只传 tutorId（旧版前端/缓存）→ resolveId 优先用
 * personaId（若为内置 id）再退 tutorId，都不识别则走默认。
 */

/**
 * 内置思路（2026-12-29 深度下架后仅剩默认）。
 *
 * 温柔倾听/理性分析/幽默犀利/直给答案 4 个风格预设已**彻底删除**：
 * 手写 prompt、零数据支撑，且与「人格」语义混淆（用户定稿）。
 * 选择器收敛为两类：默认九术流水线 + 学习资料人格。
 * 旧客户端传来的 tutorId/personaId 若命中已删 id → 一律回落默认，无兼容特判。
 */
const BUILTIN_THOUGHTS: Record<string, { name: string; desc: string; prompt?: string }> = {
  jiushu: {
    name: '默认（九术流水线）',
    desc: '按规则引擎 + 九术知识库走八步流水线',
  },
};

/**
 * 解析「本轮思路」——把两个旧入参收敛成一个结果。
 *
 * 优先级：`personaId`（若是内置 id → 内置思路；否则视为人格 id）→ `tutorId`（旧请求兼容）→ 默认九术。
 * 返回的 `systemPrompt` 只在内置思路有 prompt 时存在（人格不碰导师风格，见下方 buildPersonaContext 注释）。
 */
function resolveThought(
  rawPersonaId: unknown,
  rawTutorId: unknown,
): { builtinId?: string; prompt?: string } {
  const pid = typeof rawPersonaId === 'string' ? rawPersonaId : '';
  if (pid && BUILTIN_THOUGHTS[pid]) {
    return { builtinId: pid, prompt: BUILTIN_THOUGHTS[pid].prompt };
  }
  if (pid) return {}; // 走人格路径（由调用方按 personaId 查库）
  const tid = typeof rawTutorId === 'string' ? rawTutorId : '';
  if (tid && BUILTIN_THOUGHTS[tid]) {
    return { builtinId: tid, prompt: BUILTIN_THOUGHTS[tid].prompt };
  }
  return { builtinId: 'jiushu' };
}

/**
 * 把人格转成「思路素材」文本（供 generateAgentReply 的 personaContext）。
 *
 * 只提供：名称 / 描述 / 规则 / **按问题检索到的知识树节点**。
 * ⚠️ 不提供 systemPrompt（那是旧式"角色扮演"用的，会把导师风格冲掉——与
 *   「导师风格严格归导师」的边界冲突）。
 *
 * 合并后：人格 + 导师风格 = 同一个选择（思路）。所以人格选项本来就带
 * 它自己的「风格」；只有内置思路才用 systemPrompt 定风格。
 * 检索方式：retrievePersonaContext（树形：分支→叶子，按 query 词面匹配）。
 * 旧版是「取前 6 个固定节点」，改成按问题选之后，一本书的观点才真正可被问到。
 */
/**
 * 阶段流渲染（点线面：「线」+「面」）—— 2027-01-01 方案 A。
 *
 * 输出结构：
 *   - 两条线（长期/短期）的**阶段目录**（有顺序 → 不可跳级）
 *   - 按 query 词面命中定位「当前可能所在阶段」，给该阶段完整卡片（做什么/为什么/关键点/原文）
 *   - 贯穿原则（「面」）全量（长期线含「通用原则 7 条」，用户定的九术内核一部分）
 *
 * 为什么不再只喂 8 条散点：模型会当「查表」；给了阶段顺序才知道「现在在哪一步、下一步做什么」。
 */
function renderFrames(
  frames: Array<{
    kind: 'long' | 'short';
    name: string;
    nodes: Array<{ stage: string; order: number; whatToDo: string; why: string; keyPoints: string[]; evidence: string }>;
    principles: Array<{ name: string; why: string; evidence: string }>;
  }>,
  query?: string,
): string {
  const q = (query || '').toLowerCase();
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, '');
  /** query 命中某阶段名的程度（0 = 没命中） */
  const scoreStage = (stage: string, why: string, kp: string[]): number => {
    if (!q) return 0;
    const text = norm(`${stage} ${why} ${kp.join(' ')}`);
    let sc = 0;
    // 阶段名整词命中权重高
    if (q.length >= 2 && text.includes(norm(stage))) sc += 10;
    // 二元组命中
    const run = q.match(/[\u4e00-\u9fff]+/g) ?? [];
    for (const r of run) {
      for (let i = 0; i < r.length - 1; i++) {
        const bg = r.slice(i, i + 2);
        if (text.includes(bg)) sc += 1;
      }
    }
    return sc;
  };

  const out: string[] = [];
  out.push('【阶段流体系（点线面：先看「线」与「面」，再结合具体观点）】');

  for (const f of frames) {
    const kindLabel = f.kind === 'long' ? '长期线' : '短期线';
    out.push(`\n■ ${kindLabel}：${f.name}`);

    // 阶段目录（有顺序 → 不可跳级）
    out.push('阶段（按顺序，不可跳级；后一阶段可用前一阶段方法，前一阶段不能用后一阶段方法）：');
    for (const n of f.nodes) out.push(`  ${n.order}. ${n.stage}`);

    // 命中：当前可能所在阶段（取分最高前 2）
    if (q) {
      const ranked = f.nodes
        .map(n => ({ n, sc: scoreStage(n.stage, n.why, n.keyPoints) }))
        .filter(x => x.sc > 0)
        .sort((a, b) => b.sc - a.sc)
        .slice(0, 2);
      if (ranked.length > 0) {
        out.push('\n当前可能所在阶段（按你的问题词面命中）：');
        for (const { n } of ranked) {
          out.push(`〔阶段 ${n.order} · ${n.stage}〕`);
          out.push(`  - 做什么：${n.whatToDo}`);
          out.push(`  - 为什么：${n.why}`);
          if (n.keyPoints.length) out.push(`  - 关键点：${n.keyPoints.join('；')}`);
          if (n.evidence) out.push(`  - 原文依据：${n.evidence}`);
        }
      }
    }

    // 贯穿原则（面）
    if (f.principles.length > 0) {
      out.push(`\n贯穿原则（${f.principles.length} 条，跨阶段都成立）：`);
      for (const p of f.principles) {
        out.push(`  - ${p.name}${p.why ? `：${p.why}` : ''}${p.evidence ? `（原文：${p.evidence}）` : ''}`);
      }
    }
  }

  return out.join('\n');
}

/**
 * 表达层渲染（2027-01-02 P1）：「怎么说出口」——真实聊天往返样本。
 *
 * 策略（2027-01-02 改）：
 *   - 样本是 few-shot，**量本来就少**（几条到十几条），词面匹配对短消息（"嗯/哦"）
 *     几乎命中不了（bigram 失配）→ 所以「命中不足就全给」：
 *     有命中 → 命中的 + 补足到 3 条；没命中 → 直接给前 3 条。
 *   只给原话样本，不写抽象规则——节奏、字数、表情从样本里看得见。
 */
function renderVoiceSamples(
  samples: Array<{ scene?: string; them: string; us: string; reaction?: string; note?: string; weight?: number }>,
  query?: string,
): string {
  if (!samples || samples.length === 0) return '';
  const q = (query || '').toLowerCase().replace(/\s+/g, '');
  const terms: string[] = [];
  if (q) {
    for (const run of q.match(/[\u4e00-\u9fff]+/g) ?? []) {
      if (run.length === 1) continue;
      for (let i = 0; i < run.length - 1; i++) terms.push(run.slice(i, i + 2));
    }
  }
  const score = (s: { scene?: string; them: string; us: string; reaction?: string; note?: string; weight?: number }): number => {
    if (!terms.length) return 0;
    const text = `${s.scene || ''}${s.note || ''}${s.them}${s.us}${s.reaction || ''}`.toLowerCase().replace(/\s+/g, '');
    let n = 0;
    for (const t of new Set(terms)) if (text.includes(t)) n++;
    // 单字兜底：query 含「嗯」这类单字且有同字命中，给 0.5 分（避免 bigram 全失配时永远 0）
    for (const ch of new Set(q)) {
      if (/[\u4e00-\u9fff]/.test(ch) && text.includes(ch)) n += 0.5;
    }
    // 样本权重（P2）：复盘回流/被验证过的样本优先
    n *= Math.min(2, s.weight ?? 1);
    return n;
  };
  const ranked = samples
    .map((s, i) => ({ s, i, sc: score(s) }))
    .sort((a, b) => b.sc - a.sc || a.i - b.i)
    .slice(0, 3);
  const out: string[] = ['【表达样本（怎么把话说出口：学节奏与字数，不是抄内容）】'];
  for (const { s } of ranked) {
    out.push(`〔场景：${s.scene || '通用'}〕`);
    out.push(`  对方：${s.them}`);
    out.push(`  我：${s.us}`);
    if (s.reaction) out.push(`  对方反应：${s.reaction}`);
    if (s.note) out.push(`  要点：${s.note}`);
  }
  return out.join('\n');
}

/**
 * 复盘教训渲染（2027-01-02 P2）：「你在这类局面上踩过坑」。
 *
 * 教训来自真实复盘（problemPoints），不是凭空写的原则。
 * 按 query 词面命中 scene / point / fix 取 top3（hitCount 高者优先）；
 * **只注入命中的**（没命中不硬塞——教训多了会变成叨叨）。
 */
function renderLessons(
  lessons: Array<{ point: string; basis?: string; fix?: string; scene?: string; hitCount?: number; weight?: number }>,
  query?: string,
): string {
  if (!lessons || lessons.length === 0) return '';
  const q = (query || '').toLowerCase().replace(/\s+/g, '');
  const terms: string[] = [];
  if (q) {
    for (const run of q.match(/[\u4e00-\u9fff]+/g) ?? []) {
      if (run.length === 1) continue;
      for (let i = 0; i < run.length - 1; i++) terms.push(run.slice(i, i + 2));
    }
  }
  const score = (l: { point: string; scene?: string; fix?: string; hitCount?: number }): number => {
    let n = 0;
    if (terms.length) {
      const text = `${l.scene || ''}${l.point}${l.fix || ''}`.toLowerCase().replace(/\s+/g, '');
      for (const t of new Set(terms)) if (text.includes(t)) n += 1;
      for (const ch of new Set(q)) {
        if (/[\u4e00-\u9fff]/.test(ch) && text.includes(ch)) n += 0.5;
      }
    }
    // 命中次数高（反复踩坑）优先
    n += Math.min(2, (l.hitCount || 1) * 0.2);
    return n;
  };
  const ranked = lessons
    .map((l, i) => ({ l, i, sc: score(l) }))
    .filter(x => x.sc > 0)
    .sort((a, b) => b.sc - a.sc || a.i - b.i)
    .slice(0, 3);
  if (ranked.length === 0) return '';
  const out: string[] = ['【复盘教训（你在这方面踩过坑——这次别再犯）】'];
  for (const { l } of ranked) {
    out.push(`- 场景：${l.scene || '通用'}`);
    out.push(`  踩过的坑：${l.point}`);
    if (l.fix) out.push(`  该怎么回：${l.fix}`);
    if (l.basis) out.push(`  依据：${l.basis}`);
  }
  return out.join('\n');
}

function buildPersonaContext(
  persona: {
    name?: string;
    description?: string;
    rules?: Array<{ name?: string; action?: string }>;
    knowledgeGraph?: Array<{ id: string; type?: string; content?: string; parentId?: string; evidence?: string; when?: string; weight?: number }>;
    /** 阶段流（2027-01-01 方案 A）：点线面里的「线」+「面」 */
    frames?: Array<{
      kind: 'long' | 'short';
      name: string;
      nodes: Array<{ stage: string; order: number; whatToDo: string; why: string; keyPoints: string[]; evidence: string }>;
      principles: Array<{ name: string; why: string; evidence: string }>;
    }>;
    /** 表达层（2027-01-02 P1）：真实聊天往返样本——教「怎么说出口」（节奏/字数/表情/互动） */
    voiceSamples?: Array<{
      scene?: string;
      them: string;
      us: string;
      reaction?: string;
      note?: string;
      weight?: number;
      source?: 'review' | 'manual';
    }>;
    /** 复盘教训（2027-01-02 P2）：复盘指出的问题点 + 该怎么回（真实聊天里踩过的坑） */
    lessons?: Array<{
      point: string;
      basis?: string;
      fix?: string;
      scene?: string;
      from?: string;
      hitCount?: number;
      at?: string;
      weight?: number;
    }>;
  },
  query?: string,
): string {
  const parts: string[] = [];
  if (persona.name) parts.push(`人格名称：${persona.name}`);
  if (persona.description) parts.push(`人格描述：${persona.description}`);
  const rules = (persona.rules || [])
    .map(r => [r.name, r.action].filter(Boolean).join('：'))
    .filter(Boolean);
  if (rules.length > 0) parts.push(`人格规则：${rules.join('；')}`);

  // ★阶段流（2027-01-01 方案 A）：先端「线」与「面」，再端点
  //   「点」= 现有 knowledgeGraph 叶子（散点）；「线」= 阶段流；「面」= 贯穿原则。
  //   只喂点 → 模型只会查表；喂了线 → 才知道「现在在哪一步、下一步做什么」。
  const frames = persona.frames || [];
  if (frames.length > 0) {
    parts.push(renderFrames(frames, query));
  }

  // ★表达层（2027-01-02 P1）：怎么把话说出口——真实往返样本（节奏/字数/表情/互动）
  const voiceSamples = persona.voiceSamples || [];
  if (voiceSamples.length > 0) {
    const voice = renderVoiceSamples(voiceSamples, query);
    if (voice) parts.push(voice);
  }

  // ★复盘教训（2027-01-02 P2）：在这类局面上踩过的坑——只注入命中的，没命中不硬塞
  const lessons = persona.lessons || [];
  if (lessons.length > 0) {
    const l = renderLessons(lessons, query);
    if (l) parts.push(l);
  }

  const graph = persona.knowledgeGraph || [];
  if (graph.length > 0) {
    const tree = retrievePersonaContext(graph, query || '', { maxLeaves: 8, maxBranches: 4 });
    if (tree) parts.push(`知识（按问题从树中检索）：\n${tree}`);
    /**
     * 兜底（2026-12-31）：发截图但没配文字时 query 为空（或只有"怎么/什么"等虚词），
     * retrievePersonaContext 只返回「可用章节/主题」目录、不给任何叶子观点——
     * 人格立场等于空，模型只能退回规则基线（表现为"选了人格仍像九术"）。
     * 这里按权重补一批核心观点，保证任何情况下人格都有可依据的立场。
     */
    const isCatalogOnly = !tree || /^■\s*(可用章节|可用主题|资料)/.test(tree.trim());
    if (isCatalogOnly) {
      const leaves = graph
        .filter(n => {
          const t = String(n.type || '');
          return t !== 'root' && t !== 'branch' && t !== 'map' && t !== 'chapter' && (n.content || '').trim();
        })
        .sort((a, b) => (b.weight ?? 1) - (a.weight ?? 1))
        .slice(0, 12);
      if (leaves.length > 0) {
        parts.push(`【人格核心观点（按权重兜底，未按问题命中时据此判断）】\n${leaves
          .map(l => `- ${l.when ? `〔情境：${l.when}〕` : ''}${l.content}${l.evidence ? `（原文：${String(l.evidence).slice(0, 120)}）` : ''}`)
          .join('\n')}`);
      }
    }
  }
  // P0 兜底（2026-12-31）：知识检索未命中时，把人格的「规则」当立场锚点注入——
  // 否则模型会滑回通用 AI 的讨好口吻（用户反馈"舔狗"的根因之一）。
  // rules 本身就是该人格的行动原则（含"不跪舔/关系对等"类反讨好条款）。
  if (rules.length > 0) {
    parts.push(`【人格立场（优先于通用建议，判断与回复都必须据此）】\n${rules.map(r => `- ${r}`).join('\n')}`);
  }
  return parts.join('\n');
}

/**
 * 图片分析的人格路由（2026-12-31 用户定稿）：
 * 选中人格时返回 { name, context }，供八步流水线的 3/4/5/6/7 步
 * 换用「人格知识视角」——九术匹配被人格知识匹配替代，内核校验（第 8 步）不变。
 * 选中内置思路（jiushu）或未选中时返回 undefined（走原九术路线）。
 * 权限与思路选择器一致：自己的 / 共享的 / owner 可见的。
 */
/**
 * 思路路由裁定（2026-12-31 收紧为「绝不静默回落」）。
 *
 * 判定规则（唯一入口，四个对话端点共用）：
 *   - 传了 personaId 且它是内置思路（jiushu）→ 九术路线（用户明确选择）；
 *   - 没传 personaId（且无旧 tutorId）→ 九术路线（默认）；
 *   - 传了非内置 personaId → **必须是人格模式**：查无此人格 / 无权限 → 返回 error，
 *     由端点直接报 400 让用户重选，而不是悄悄退回九术。
 *     （此前静默回落是"选了最新人格却走九术"的直接原因，且日志里看不出来。）
 */
type PersonaRoute =
  | { mode: 'jiushu'; reason: string }
  | { mode: 'persona'; persona: NonNullable<ReturnType<typeof getPersonaById>> }
  | { mode: 'error'; error: string };

function resolvePersonaRoute(personaId: unknown, tutorId: unknown, userId: string): PersonaRoute {
  const thought = resolveThought(personaId, tutorId);
  if (thought.builtinId) {
    return { mode: 'jiushu', reason: `内置思路 ${thought.builtinId}` };
  }
  const pid = typeof personaId === 'string' ? personaId.trim() : '';
  if (!pid) {
    return { mode: 'jiushu', reason: '未选人格（默认九术）' };
  }
  const persona = getPersonaById(pid);
  if (!persona) {
    console.warn(`[persona-route] personaId=${pid} 查无此人格（已删除/未同步/缓存未刷新）→ 拒绝回落，返回错误`);
    return { mode: 'error', error: '所选人格不存在或已被删除，请重新选择思路后再发送' };
  }
  const visible = persona.userId === userId || !persona.userId || isOwnerUid(userId);
  if (!visible) {
    console.warn(`[persona-route] personaId=${pid} 无权限（owner=${persona.userId}，uid=${userId}）→ 拒绝回落，返回错误`);
    return { mode: 'error', error: '无法使用该人格（无权限），请重新选择思路后再发送' };
  }
  console.log(`[persona-route] personaId=${pid} name=${persona.name} → 人格模式`);
  return { mode: 'persona', persona };
}

/** 把已裁定的人格转成分析流水线用的 { name, context }（3/4/5/6/7 步共用） */
function buildAnalysisPersona(
  route: Extract<PersonaRoute, { mode: 'persona' }>,
  query: string,
): { name: string; context: string } {
  const context = buildPersonaContext(route.persona, query);
  // 兜底：即使人格资料极简，也保证上下文含名称，不让 persona 模式退化成九术
  return { name: route.persona.name || '未命名人格', context: context || `人格名称：${route.persona.name || '未命名人格'}` };
}

/**
 * ★第 8 步延伸：内核觉察接入 Chat 文本轮（P0 · 2026-12-29）。
 *
 * 主命题「脱离 L4 谈 L1/L2 = 教会小男孩更熟练地讨好」——
 * 导师拿九术/人格帮回复前，先照见使用者此刻的状态。
 * 截图轮走流水线第 8 步（checkSelfState），不经这里。
 *
 * 触发门槛（用量护栏，非语义判断；症状识别全部交 LLM）：
 *   本轮自述有实质内容（≥8 字），或对话已形成模式（≥2 条历史自述）。
 * 成长沉淀：明显偏离（boy）且命中关卡时落一条 SelfGrowthLog——
 * Chat 频率高，只记 boy（流水线版任何症状命中都记），防同一晚刷出十几条。
 * 失败/降级一律静默跳过，绝不阻塞对话。
 */
async function runChatSelfCheck(opts: {
  userId: string;
  person?: Pick<Person, 'id'> | null;
  priorSelfTexts: string[];
  text: string;
  onPhase?: (status: 'running' | 'done', detail?: string) => void;
}): Promise<SelfStateCheck | undefined> {
  const { userId, person, priorSelfTexts, text, onPhase } = opts;
  if (!text || (text.length < 8 && priorSelfTexts.length < 2)) return undefined;

  onPhase?.('running');
  let selfCheck: SelfStateCheck | undefined;
  try {
    selfCheck = await checkSelfStateFromSelfReport([...priorSelfTexts.slice(-6), text]);
  } catch (e) {
    console.warn('内核觉察失败（不影响对话）:', errorMessage(e));
    onPhase?.('done', '本轮跳过');
    return undefined;
  }
  onPhase?.('done', selfCheck.mode !== 'man' ? '已检出偏离，导师将先照见' : undefined);

  if (
    selfCheck.mode === 'boy' &&
    selfCheck.theme &&
    userId && userId !== 'anonymous'
  ) {
    void selfRepo.addGrowthLog(userId, {
      personId: person?.id,
      theme: selfCheck.theme,
      insight: selfCheck.observation,
      adjustment: selfCheck.reminder,
    }).catch(e => console.error('成长沉淀失败（不影响对话）:', errorMessage(e)));
  }
  return selfCheck;
}

/**
 * 思路选项（前端渲染统一选择器用）。
 * 合并前叫 `/tutors`（只有 4 个导师风格）；现在返回「内置思路 + 学习资料人格」两类。
 * `/tutors` 保留为兼容别名（返回内置部分），新前端走 `/thoughts`。
 *
 * 2026-12-29（晚）：4 个风格预设（温柔/理性/幽默/直给）已**彻底删除**——
 * 手写 prompt、零数据支撑、与人格语义混淆（用户定稿"有选择人格已涵盖需求"）。
 * 选择器收敛为：默认九术 + 人格。旧 id 请求一律回落默认，无兼容特判。
 */
function listThoughts(userId: string): Array<{
  id: string;
  name: string;
  desc: string;
  kind: 'builtin' | 'persona';
}> {
  const builtins = Object.entries(BUILTIN_THOUGHTS)
    .filter(([id]) => id === 'jiushu')
    .map(([id, v]) => ({
      id,
      name: v.name,
      desc: v.desc,
      kind: 'builtin' as const,
    }));
  const personas = dedupeSharedCopies(getPersonas()
    // 本尊（owner）拥有绝对权限：能看到所有人的人格（含别人私有）——2026-12-30
    .filter(p => p.userId === userId || !p.userId || isOwnerUid(userId)))
    .map(p => ({
      id: p.id,
      name: p.name,
      desc: p.description || '学习资料人格',
      kind: 'persona' as const,
    }));
  return [...builtins, ...personas];
}

router.get('/thoughts', (req: Request, res: Response): void => {
  res.json({ success: true, data: listThoughts(currentUser(req)) });
});

/** 兼容旧前端：只返回内置思路 */
router.get('/tutors', (req: Request, res: Response): void => {
  res.json({
    success: true,
    data: listThoughts(currentUser(req)).filter(t => t.kind === 'builtin'),
  });
});

/* ==================== 人物档案 ==================== */

router.get('/persons', async (req: Request, res: Response): Promise<void> => {
  try {
    const list = await personRepo.list(currentUser(req));
    res.json({ success: true, data: list });
  } catch (error) {
    console.error('List persons error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '获取人物列表失败') });
  }
});

router.post('/persons', async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, note, source, meetCount, goal } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) {
      res.status(400).json({ success: false, error: '请填写人物名称' });
      return;
    }
    const person = await personRepo.create(currentUser(req), { name, note, source, meetCount, goal });
    res.json({ success: true, data: person });
  } catch (error) {
    console.error('Create person error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '创建人物失败') });
  }
});

router.get('/persons/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    const person = await personRepo.get(currentUser(req), req.params.id);
    if (!person) {
      res.status(404).json({ success: false, error: '人物不存在' });
      return;
    }
    res.json({ success: true, data: person });
  } catch (error) {
    console.error('Get person error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '获取人物失败') });
  }
});

router.patch('/persons/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, note, source, meetCount, goal } = req.body || {};
    const person = await personRepo.update(currentUser(req), req.params.id, { name, note, source, meetCount, goal });
    if (!person) {
      res.status(404).json({ success: false, error: '人物不存在' });
      return;
    }
    res.json({ success: true, data: person });
  } catch (error) {
    console.error('Update person error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '更新人物失败') });
  }
});

router.delete('/persons/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = currentUser(req);
    const ok = await personRepo.remove(userId, req.params.id);
    if (!ok) {
      res.status(404).json({ success: false, error: '人物不存在' });
      return;
    }
    // 连带清理该人物的会话，避免留下无主记录
    const removed = await conversationRepo.removeByPerson(userId, req.params.id);
    res.json({ success: true, data: { removedConversations: removed } });
  } catch (error) {
    console.error('Delete person error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '删除人物失败') });
  }
});

/** 把某次分析结果回写到人物画像 */
router.post('/persons/:id/profile', async (req: Request, res: Response): Promise<void> => {
  try {
    const { profile, stage, stageReason, signals, lastStrategyLabel } = req.body || {};
    const person = await personRepo.applyProfile(currentUser(req), req.params.id, {
      profile,
      stage,
      stageReason,
      signals,
      lastStrategyLabel,
    });
    if (!person) {
      res.status(404).json({ success: false, error: '人物不存在' });
      return;
    }
    res.json({ success: true, data: person });
  } catch (error) {
    console.error('Apply profile error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '更新画像失败') });
  }
});

/* ==================== 人物面貌刻画（TA 的画像） ==================== */

const portraitUploadDir = path.join(process.cwd(), 'uploads');
const portraitUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, portraitUploadDir),
    filename: (_req, file, cb) => cb(null, `portrait-${uuidv4()}${path.extname(file.originalname)}`),
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (['.html', '.htm', '.docx', '.xlsx', '.xls', '.txt', '.md', '.markdown'].includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('不支持的格式（支持：HTML/DOCX/XLSX/TXT/MD）'));
    }
  },
});

/** 生成画像候选：上传聊天文件 → 提取对方发言 → 五维度采样 → LLM 推断（带证据） */
router.post(
  '/persons/:id/portrait/generate',
  llmQuota(),
  (req: Request, res: Response, next: NextFunction): void => {
    portraitUpload.single('file')(req, res, (err?: unknown) => {
      if (err) {
        res.status(400).json({ success: false, error: errorMessage(err, '文件上传失败') });
        return;
      }
      next();
    });
  },
  async (req: Request, res: Response): Promise<void> => {
    if (!req.file) {
      res.status(400).json({ success: false, error: '缺少文件：请使用 multipart 字段名 "file" 上传聊天记录' });
      return;
    }
    const filePath = req.file.path;
    const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    try {
      const userId = currentUser(req);
      const person = await personRepo.get(userId, req.params.id);
      if (!person) {
        res.status(404).json({ success: false, error: '人物不存在' });
        return;
      }
      const result = await generatePortrait(person.id, userId, person.name, filePath, originalName);
      res.json({
        success: true,
        data: {
          items: result.doc.items,
          rivalTurnCount: result.rivalTurnCount,
          mock: result.mock,
        },
      });
    } catch (error) {
      console.error('Portrait generate error:', error);
      res.status(500).json({ success: false, error: errorMessage(error, '画像生成失败') });
    } finally {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch { /* 忽略 */ }
    }
  },
);

/** 获取画像（含 pending 候选与已确认条目） */
router.get('/persons/:id/portrait', async (req: Request, res: Response): Promise<void> => {
  try {
    const person = await personRepo.get(currentUser(req), req.params.id);
    if (!person) {
      res.status(404).json({ success: false, error: '人物不存在' });
      return;
    }
    const doc = getPortrait(person.id);
    res.json({ success: true, data: doc?.items ?? [] });
  } catch (error) {
    console.error('Get portrait error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '获取画像失败') });
  }
});

/** 确认/拒绝候选（确认后进入聊天上下文） */
router.post('/persons/:id/portrait/confirm', async (req: Request, res: Response): Promise<void> => {
  try {
    const { ids, action } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0 || (action !== 'confirm' && action !== 'reject')) {
      res.status(400).json({ success: false, error: '参数错误：ids 为数组，action 为 confirm/reject' });
      return;
    }
    const doc = resolvePortraitItems(req.params.id, ids.map(String), action);
    if (!doc) {
      res.status(404).json({ success: false, error: '画像不存在，请先生成' });
      return;
    }
    res.json({ success: true, data: doc.items });
  } catch (error) {
    console.error('Portrait confirm error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '操作失败') });
  }
});

/* ==================== 会话管理 ==================== */

router.get('/agent/conversations', async (req: Request, res: Response): Promise<void> => {
  try {
    // 可按人物过滤：?personId=xxx
    const personId = typeof req.query.personId === 'string' ? req.query.personId : undefined;
    const list = await conversationRepo.list(currentUser(req), personId);
    res.json({ success: true, data: list });
  } catch (error) {
    console.error('List conversations error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '获取会话列表失败') });
  }
});

router.post('/agent/conversations', async (req: Request, res: Response): Promise<void> => {
  try {
    const { title = '新对话', personId, personaId } = req.body || {};
    const conv = await conversationRepo.create(currentUser(req), { title, personId, personaId });
    res.json({ success: true, data: conv });
  } catch (error) {
    console.error('Create conversation error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '创建会话失败') });
  }
});

router.get('/agent/conversations/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    const conv = await conversationRepo.get(currentUser(req), req.params.id);
    if (!conv) {
      res.status(404).json({ success: false, error: '会话不存在' });
      return;
    }
    res.json({ success: true, data: conv });
  } catch (error) {
    console.error('Get conversation error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '获取会话失败') });
  }
});

router.delete('/agent/conversations/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    const ok = await conversationRepo.remove(currentUser(req), req.params.id);
    if (!ok) {
      res.status(404).json({ success: false, error: '会话不存在' });
      return;
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Delete conversation error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '删除会话失败') });
  }
});

router.patch('/agent/conversations/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    const { title } = req.body || {};
    if (!title || typeof title !== 'string') {
      res.status(400).json({ success: false, error: '缺少 title' });
      return;
    }
    const ok = await conversationRepo.rename(currentUser(req), req.params.id, title);
    if (!ok) {
      res.status(404).json({ success: false, error: '会话不存在' });
      return;
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Rename conversation error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '重命名失败') });
  }
});

/* ==================== 对话主接口 ==================== */

/**
 * 流式版对话：有图时逐步推送分析进度（SSE），让用户看到"思考过程"。
 *
 * 事件：
 *   step  { step, name, status, detail }  分析流水线各步进度
 *   done  { conversationId, personId, title, message, reply, analysis }
 *   error { message }
 *
 * 无图时直接用一条 step 表示"正在思考"，随后 done。
 */
router.post('/agent/chat/stream', llmQuota(), async (req: Request, res: Response): Promise<void> => {
  const { personId, conversationId, message = '', image, images, useRag = false, extraThought, personaId, tutorId } = req.body || {};
  const text = String(message || '').trim();

  const imageList: string[] = [];
  if (Array.isArray(images)) {
    for (const img of images) {
      if (typeof img === 'string' && img) imageList.push(toDataUrl(img));
    }
  }
  if (typeof image === 'string' && image) imageList.push(toDataUrl(image));

  if (!text && imageList.length === 0) {
    res.status(400).json({ success: false, error: '请输入内容或上传图片' });
    return;
  }

  // 思路路由先于 SSE 建立：若选的人格无效/无权限 → 直接 400 明确报错，绝不静默走九术
  const userId = currentUser(req);
  const personaRoute = resolvePersonaRoute(personaId, tutorId, userId);
  if (personaRoute.mode === 'error') {
    res.status(400).json({ success: false, error: personaRoute.error });
    return;
  }

  // 建立 SSE
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  /**
   * 断连安全写（2026-12-31）：手机切后台会被 iOS 掐断 SSE 连接，
   * 但服务端分析继续执行并落库。所有写都必须容忍对端已消失，
   * 否则向已销毁的流写入会抛未捕获异常。
   */
  const send = (event: string, data: unknown): void => {
    try {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    } catch { /* 对端已离开：静默，分析继续并落库，客户端回前台轮询恢复 */ }
  };

  /**
   * 心跳保活。
   *
   * iOS Safari 对长期无数据的连接会判定超时并中断（报 "Load failed"）。
   * 分析链路单个模型调用可能耗时数十秒，期间没有任何字节发出，
   * 所以每 15 秒推一行 SSE 注释（以 ':' 开头，客户端解析时自动忽略）保活。
   */
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, 15_000);
  res.on('close', () => clearInterval(heartbeat));
  res.on('error', () => clearInterval(heartbeat));

  try {
    const person = personId ? await personRepo.get(userId, personId) : null;

    // 会话：优先指定；前端声明「新对话」时直接新建线程（2026-12-31），
    // 其余情况沿用「续该人物最近一个」（兼容旧客户端无此字段的调用）。
    const wantNewConversation = Boolean((req.body || {}).newConversation);
    let convId = conversationId as string | undefined;
    let conv = convId ? await conversationRepo.get(userId, convId) : null;
    if (!conv && person && !wantNewConversation) {
      const recent = await conversationRepo.list(userId, person.id);
      conv = recent.length > 0 ? await conversationRepo.get(userId, recent[0].id) : null;
    }
    if (!conv) {
      // 标题用首条消息摘要（豆包式）——多条对话在历史列表里可区分
      conv = await conversationRepo.create(userId, {
        title: text.slice(0, 30) || '图片对话',
        personId: person?.id,
      });
    }
    convId = conv.id;

    /* ---------- 有图：流式分析 ---------- */
    if (imageList.length > 0) {
      send('step', { step: 0, name: `已接收 ${imageList.length} 张截图`, status: 'done' });

      // 截图落盘（2026-12-30）：消息存 URL，历史回看不再丢图
      const savedImages = imageList
        .map(saveChatImage)
        .filter((u): u is string => Boolean(u));

      const userMsg: StoredMessage = {
        role: 'user',
        content: text || `[发送了 ${imageList.length} 张截图]`,
        createdAt: new Date().toISOString(),
        images: savedImages.length > 0 ? savedImages : undefined,
      };
      await conversationRepo.append(userId, convId, userMsg);

      // P0-4b：把「我」的价值体系传入内核校验层（未建档时由编排器使用中性基线）
      const selfProfileEarly = await selfRepo.getOrEmpty(userId);

      // 人格路由（2026-12-31 用户定稿）：选了人格时，分析流水线的感知与决策步骤
      // （3/4/5/6/7）走人格知识视角，九术匹配被人格知识匹配替代；内核校验（8）不变。
      const personaOpt = personaRoute.mode === 'persona' ? buildAnalysisPersona(personaRoute, text) : undefined;

      const analysis = await analyzeScreenshots(
        imageList,
        (step, name, status, detail) => {
          send('step', { step, name, status, detail });
        },
        {
          selfGate: { values: selfProfileEarly.values },
          // P1-1「添加思路」：用户补充的前提
          extraThought,
          persona: personaOpt,
        },
      );

      if (person) {
        await personRepo.applyProfile(userId, person.id, {
          profile: analysis.profile,
          stage: analysis.stage,
          stageReason: analysis.stageReason,
          signals: analysis.signals,
          lastStrategyLabel: analysis.decision.strategyLabel,
        }).catch(e => console.error('画像回写失败:', errorMessage(e)));
      }

      // P0-3b 被动采集：把识别出的「我方发言」沉淀进 Self 语料池。
      // 不 await 结果——采集失败不应影响分析主流程（用户看到分析结果才是首要的）。
      if (analysis.dialog.turns.length > 0) {
        void collectFromAnalysis(userId, analysis.dialog, person?.id)
          .catch(e => console.error('Self 语料采集失败（不影响分析）:', errorMessage(e)));
      }

      // P3-4 多模态检索：有图且开启 RAG 时，用「用户文字 + 识别出的对话」作为查询词检索学习资料
      let ragLines: string[] = [];
      if (useRag) {
        try {
          const dialogText = analysis.dialog.turns.map(t => t.text).join(' ');
          const query = [text, dialogText].filter(Boolean).join(' ').trim();
          if (query) {
            const hits = await searchSimilar(query, 3);
            if (hits.length > 0) {
              ragLines = hits.map(h => {
                const title = h.title || '学习资料';
                const label = h.chunkIndex !== undefined ? `[${title}·第${h.chunkIndex + 1}段]` : `[${title}]`;
                return `- ${label} ${h.content}`;
              });
              send('step', { step: 0, name: '匹配到相关学习资料', status: 'done', detail: `${hits.length} 条` });
              res.write(`event: rag\ndata: ${JSON.stringify({ hits: ragLines })}\n\n`);
            }
          }
        } catch (ragErr) {
          console.warn('多模态检索失败，不影响分析:', errorMessage(ragErr));
        }
      }

      const summaryText = buildAnalysisSummary(analysis);
      const updated = await conversationRepo.append(userId, convId, {
        role: 'assistant',
        content: summaryText,
        createdAt: new Date().toISOString(),
        // 2026-12-31 修复：图片分析分支落库时漏写 personaName——
        // 导致历史回看/切页重载后都显示成「九术流水线」
        personaName: personaOpt?.name,
      });
      if (person) await personRepo.touch(userId, person.id, 2);

      send('done', {
        conversationId: convId,
        personId: person?.id,
        title: updated?.title ?? conv.title,
        message: userMsg,
        reply: summaryText,
        analysis,
        /** 本次分析所用的人格（人格路由 2026-12-31；undefined = 默认九术） */
        personaName: personaOpt?.name,
      });
      res.end();
      return;
    }

    /* ---------- 无图：常规对话（无法逐字流式时给一个占位进度） ---------- */
    send('step', { step: 1, name: '理解你的问题', status: 'running' });

    const history: AgentHistoryMessage[] = conv.messages
      .filter(m => m.role === 'user' || m.role === 'assistant')
      .map(m => ({ role: m.role as 'user' | 'assistant', content: m.content }));

    // P0-4：注入「我」的内核与说话风格（先确立我是谁，再谈对方是谁）
    const self = await selfRepo.getOrEmpty(userId);
    const selfContext = buildSelfContext(self);
    const styleContext = buildStyleContext(self.styleCard);

    // 思路（统一路由裁定，已保证：选了人格就一定走人格；无效人格在入口已 400 拦截）
    const thought = resolveThought(personaId, tutorId);
    const persona = personaRoute.mode === 'persona' ? personaRoute.persona : undefined;
    const personaContext = persona ? buildPersonaContext(persona, text) : undefined;

    // ★第 8 步延伸：内核觉察（门槛与沉淀逻辑见 runChatSelfCheck 注释）
    const priorSelfTexts = history
      .filter(m => m.role === 'user')
      .map(m => m.content)
      .filter(Boolean);
    const selfCheck = await runChatSelfCheck({
      userId,
      person,
      priorSelfTexts,
      text,
      onPhase: (status, detail) => send('step', { step: 2, name: '内核觉察', status, detail }),
    });

    const reply = await generateAgentReply({
      history,
      userMessage: text,
      personContext: person ? buildPersonContext(person) : undefined,
      selfContext: selfContext || undefined,
      styleContext: styleContext || undefined,
      personaContext,
      selfCheck,
      systemPrompt: thought.prompt,
      useRag: Boolean(useRag),
    });
    send('step', { step: 1, name: '理解你的问题', status: 'done', detail: person ? `已结合「${person.name}」的画像` : undefined });

    const userMsg: StoredMessage = {
      role: 'user',
      content: text,
      createdAt: new Date().toISOString(),
    };
    await conversationRepo.append(userId, convId, userMsg);

    // P0-3b 被动采集：用户日常输入的文字也计入语料池（通道 B）
    if (text) {
      void collectSelfCorpus({ userId, source: 'chat', texts: [text], personId: person?.id })
        .catch(e => console.error('Self 语料采集失败（不影响对话）:', errorMessage(e)));
    }

    // 记录本轮思考来源（人格名 或 内置思路名）；默认九术不标
    const thoughtName = persona
      ? persona.name
      : thought.builtinId && thought.builtinId !== 'jiushu'
        ? BUILTIN_THOUGHTS[thought.builtinId]?.name
        : undefined;

    const updated = await conversationRepo.append(userId, convId, {
      role: 'assistant',
      content: reply,
      createdAt: new Date().toISOString(),
      personaName: thoughtName,
    });
    if (person) await personRepo.touch(userId, person.id, 2);

    send('done', {
      conversationId: convId,
      personId: person?.id,
      personaName: thoughtName,
      title: updated?.title ?? conv.title,
      message: userMsg,
      reply,
      /** 本轮内核觉察结果（第 8 步延伸；未触发/降级时为 undefined） */
      stateCheck: selfCheck,
    });
    res.end();
  } catch (error) {
    console.error('Agent stream error:', error);
    send('error', { message: friendlyUpstreamError(error) ?? errorMessage(error, '对话失败，请稍后重试') });
    res.end();
  }
});

/**
 * 发消息：文字、单图、多图均可。带多轮记忆。
 *
 * 有图时走「分析流水线」（识别对话→侧写→阶段→信号→策略→话术），
 * 产出结构化结果作为回复；无图时走常规对话。
 * 图片用完即弃，不落库。
 *
 * body: { personId?, conversationId?, message?, image?, images?: string[], useRag? }
 */
router.post('/agent/chat', llmQuota(), async (req: Request, res: Response): Promise<void> => {
  try {
    const { personId, conversationId, message = '', image, images, useRag = false, extraThought, personaId, tutorId } = req.body || {};
    const text = String(message || '').trim();

    // 统一成图片数组：兼容单图 image 与多图 images
    const imageList: string[] = [];
    if (Array.isArray(images)) {
      for (const img of images) {
        if (typeof img === 'string' && img) imageList.push(toDataUrl(img));
      }
    }
    if (typeof image === 'string' && image) imageList.push(toDataUrl(image));

    if (!text && imageList.length === 0) {
      res.status(400).json({ success: false, error: '请输入内容或上传图片' });
      return;
    }

    const userId = currentUser(req);
    // 思路路由（与流式端点同一函数）：人格无效/无权限 → 400 明确报错，绝不静默走九术
    const personaRoute = resolvePersonaRoute(personaId, tutorId, userId);
    if (personaRoute.mode === 'error') {
      res.status(400).json({ success: false, error: personaRoute.error });
      return;
    }
    const person = personId ? await personRepo.get(userId, personId) : null;

    // 会话：优先复用指定会话；前端声明「新对话」时直接新建（2026-12-31，与流式一致）
    const wantNewConversation = Boolean((req.body || {}).newConversation);
    let convId = conversationId as string | undefined;
    let conv = convId ? await conversationRepo.get(userId, convId) : null;
    if (!conv && person && !wantNewConversation) {
      const recent = await conversationRepo.list(userId, person.id);
      conv = recent.length > 0 ? await conversationRepo.get(userId, recent[0].id) : null;
    }
    if (!conv) {
      // 标题用首条消息摘要（豆包式）——多条对话在历史列表里可区分
      conv = await conversationRepo.create(userId, {
        title: text.slice(0, 30) || '图片对话',
        personId: person?.id,
      });
    }
    convId = conv.id;

    /* ---------- 有图：走分析流水线 ---------- */
    if (imageList.length > 0) {
      // 用户消息落库（2026-12-30：截图落盘存 URL，不再丢弃）
      const savedImages = imageList
        .map(saveChatImage)
        .filter((u): u is string => Boolean(u));
      const userMsg: StoredMessage = {
        role: 'user',
        content: text || `[发送了 ${imageList.length} 张截图]`,
        createdAt: new Date().toISOString(),
        images: savedImages.length > 0 ? savedImages : undefined,
      };
      await conversationRepo.append(userId, convId, userMsg);

      let analysis: AnalysisResult;
      let personaOpt: { name: string; context: string } | undefined;
      try {
        // P0-4b：传入「我」的价值体系，供内核校验层做硬约束判断
        // P1-1：透传用户补充的前提
        // 人格路由（2026-12-31）：与流式端点一致
        const selfProfileEarly = await selfRepo.getOrEmpty(userId);
        personaOpt = personaRoute.mode === 'persona' ? buildAnalysisPersona(personaRoute, text) : undefined;
        analysis = await analyzeScreenshots(imageList, undefined, {
          selfGate: { values: selfProfileEarly.values },
          extraThought,
          persona: personaOpt,
        });
      } catch (err) {
        console.error('对话内分析失败:', errorMessage(err));
        res.status(500).json({ success: false, error: errorMessage(err, '分析失败，请稍后重试') });
        return;
      }

      // 画像回写到人物档案
      if (person) {
        await personRepo.applyProfile(userId, person.id, {
          profile: analysis.profile,
          stage: analysis.stage,
          stageReason: analysis.stageReason,
          signals: analysis.signals,
          lastStrategyLabel: analysis.decision.strategyLabel,
        }).catch(e => console.error('画像回写失败:', errorMessage(e)));
      }

      // P0-3b 被动采集：把识别出的「我方发言」沉淀进 Self 语料池
      if (analysis.dialog.turns.length > 0) {
        void collectFromAnalysis(userId, analysis.dialog, person?.id)
          .catch(e => console.error('Self 语料采集失败（不影响分析）:', errorMessage(e)));
      }

      // P3-4 多模态检索：有图且开启 RAG 时，用识别出的对话作为查询词检索学习资料
      let ragHits: Array<{ label: string; content: string }> = [];
      if (useRag) {
        try {
          const dialogText = analysis.dialog.turns.map(t => t.text).join(' ');
          const query = [text, dialogText].filter(Boolean).join(' ').trim();
          if (query) {
            const hits = await searchSimilar(query, 3);
            ragHits = hits.map(h => {
              const title = h.title || '学习资料';
              const label = h.chunkIndex !== undefined ? `[${title}·第${h.chunkIndex + 1}段]` : `[${title}]`;
              return { label, content: h.content };
            });
          }
        } catch (ragErr) {
          console.warn('多模态检索失败，不影响分析:', errorMessage(ragErr));
        }
      }

      // 组装给用户看的文本摘要（作为助手消息入库，保证历史可读）
      const summaryText = buildAnalysisSummary(analysis);
      const assistantMsg: StoredMessage = {
        role: 'assistant',
        content: summaryText,
        createdAt: new Date().toISOString(),
      };
      const updated = await conversationRepo.append(userId, convId, assistantMsg);
      if (person) await personRepo.touch(userId, person.id, 2);

      res.json({
        success: true,
        data: {
          conversationId: convId,
          personId: person?.id,
          title: updated?.title ?? conv.title,
          message: userMsg,
          reply: summaryText,
          /** 结构化分析结果，前端渲染成卡片 */
          analysis,
          /** P3-4：命中的学习资料（带来源标注） */
          ragHits,
          /** 本次分析所用的人格（人格路由 2026-12-31） */
          personaName: personaOpt?.name,
        },
      });
      return;
    }

    /* ---------- 无图：常规多轮对话 ---------- */
    const history: AgentHistoryMessage[] = conv.messages
      .filter(m => m.role === 'user' || m.role === 'assistant')
      .map(m => ({ role: m.role as 'user' | 'assistant', content: m.content }));

    const personContext = person ? buildPersonContext(person) : undefined;

    // 思路（统一路由裁定，已保证：选了人格就一定走人格；无效人格在入口已 400 拦截）
    const thought = resolveThought(personaId, tutorId);
    const persona = personaRoute.mode === 'persona' ? personaRoute.persona : undefined;
    const personaContext = persona ? buildPersonaContext(persona, text) : undefined;

    // ★第 8 步延伸：内核觉察（门槛与沉淀逻辑见 runChatSelfCheck 注释）
    const priorSelfTexts = history
      .filter(m => m.role === 'user')
      .map(m => m.content)
      .filter(Boolean);
    const selfCheck = await runChatSelfCheck({ userId, person, priorSelfTexts, text });

    // P0-4：注入「我」的内核与说话风格
    const self = await selfRepo.getOrEmpty(userId);
    const selfContext = buildSelfContext(self);
    const styleContext = buildStyleContext(self.styleCard);

    let reply: string;
    try {
      reply = await generateAgentReply({
        history,
        userMessage: text,
        personContext,
        selfContext: selfContext || undefined,
        styleContext: styleContext || undefined,
        personaContext,
        selfCheck,
        systemPrompt: thought.prompt,
        useRag: Boolean(useRag),
      });
    } catch (err) {
      console.warn('对话失败:', errorMessage(err));
      throw err;
    }

    const userMsg: StoredMessage = {
      role: 'user',
      content: text,
      createdAt: new Date().toISOString(),
    };
    await conversationRepo.append(userId, convId, userMsg);

    // P0-3b 被动采集：用户日常输入的文字也计入语料池（通道 B）
    if (text) {
      void collectSelfCorpus({ userId, source: 'chat', texts: [text], personId: person?.id })
        .catch(e => console.error('Self 语料采集失败（不影响对话）:', errorMessage(e)));
    }

    const assistantMsg: StoredMessage = {
      role: 'assistant',
      content: reply,
      createdAt: new Date().toISOString(),
    };
    const updated = await conversationRepo.append(userId, convId, assistantMsg);
    if (person) await personRepo.touch(userId, person.id, 2);

    res.json({
      success: true,
      data: {
        conversationId: convId,
        personId: person?.id,
        title: updated?.title ?? conv.title,
        message: userMsg,
        reply,
        /** 本轮内核觉察结果（第 8 步延伸；未触发/降级时为 undefined） */
        stateCheck: selfCheck,
      },
    });
  } catch (error) {
    console.error('Agent chat error:', error);
    res.status(500).json({ success: false, error: friendlyUpstreamError(error) ?? errorMessage(error, '对话失败，请稍后重试') });
  }
});

/** 把分析结果拼成可读的助手回复（同时用于历史展示） */
function buildAnalysisSummary(a: AnalysisResult): string {
  const lines: string[] = [];
  lines.push(`【关系阶段】${a.stage}${a.stageReason ? ` —— ${a.stageReason}` : ''}`);
  lines.push(`【对方侧写】${a.profile.traits.join('、') || '信息不足'}`);
  if (a.profile.needs.length) lines.push(`【核心需求】${a.profile.needs.join('、')}`);
  lines.push(`【信号】净评分 ${a.signals.netScore >= 0 ? '+' : ''}${a.signals.netScore}${a.signals.assessment ? `，${a.signals.assessment}` : ''}`);
  lines.push(`【建议策略】${a.decision.strategyLabel} —— ${a.decision.action}`);
  if (a.suggestions.length > 0) {
    lines.push('【可以这样回】');
    a.suggestions.forEach((s, i) => lines.push(`${i + 1}. ${s.text}`));
  }
  return lines.join('\n');
}

/* ==================== 兼容：旧版单轮对话 ==================== */

router.post('/chat', llmQuota(), async (req: Request, res: Response): Promise<void> => {
  try {
    const { message, conversationId, personaId, useRag = true, image } = req.body;

    if (!message && !image) {
      res.status(400).json({ success: false, error: 'Message or image is required' });
      return;
    }

    const userId = currentUser(req);
    let convId = conversationId as string | undefined;
    let conv = convId ? await conversationRepo.get(userId, convId) : null;
    if (!conv) {
      conv = await conversationRepo.create(userId, {
        title: String(message || '图片对话'),
        personaId,
      });
      convId = conv.id;
    }

    const history = conv.messages.map(m => ({
      role: m.role as 'system' | 'user' | 'assistant',
      content: m.content,
    }));

    let imageAnalysis = '';
    if (image) {
      try {
        imageAnalysis = await analyzeImage(
          image,
          '请详细描述这张图片的内容，包括人物、场景、动作、表情等细节。'
        );
      } catch (imgError) {
        console.error('Image analysis failed:', imgError);
        imageAnalysis = '[图片分析失败，无法识别图片内容]';
      }
    }

    let response: string;

    if (personaId) {
      const cand = getPersonaById(personaId);
      const persona = cand && (cand.userId === userId || !cand.userId) ? cand : undefined;
      if (persona) {
        try {
          const agent = createPersonaAgent(persona);
          const agentInput = imageAnalysis
            ? `${message || '请分析这张图片'}\n\n[图片分析结果] ${imageAnalysis}`
            : (message || '请分析这张图片');

          const agentResult = await agent.process({
            userMessage: agentInput,
            conversationHistory: history.slice(-5),
            useRag: true,
          });

          response = agentResult.success
            ? agentResult.response
            : await generateResponse(message, history, { useRag, ragLimit: 3 });
        } catch (agentError) {
          console.error('PersonaAgent 调用失败，回退通用回复:', agentError);
          response = await generateResponse(message, history, { useRag, ragLimit: 3 });
        }
      } else {
        response = await generateResponse(message, history, { useRag, ragLimit: 3 });
      }
    } else {
      const enhancedMessage = imageAnalysis
        ? `${message}\n\n[图片分析：${imageAnalysis}]`
        : message;

      response = await generateResponse(enhancedMessage, history, { useRag, ragLimit: 3 });
    }

    await conversationRepo.append(userId, convId, { role: 'user', content: message || '[发送了一张图片]' });
    await conversationRepo.append(userId, convId, { role: 'assistant', content: response });

    res.json({
      success: true,
      data: {
        response,
        conversationId: convId,
        title: conv.title,
        imageAnalysis,
      },
    });
  } catch (error) {
    console.error('Chat error:', error);

    // P1-3：统一把上游错误翻译成用户可执行的提示
    // （此前只覆盖 401/403/超时，402 欠费、429 限流会原样透出）
    const reply = friendlyUpstreamError(error)
      ?? '抱歉，我现在无法回复。请稍后再试。';

    res.status(500).json({ success: false, error: reply });
  }
});

/* ==================== 兼容：旧版会话接口 ==================== */

router.get('/conversations', async (req: Request, res: Response): Promise<void> => {
  const list = await conversationRepo.list(currentUser(req));
  res.json({ success: true, data: list });
});

router.get('/conversations/:id', async (req: Request, res: Response): Promise<void> => {
  const conv = await conversationRepo.get(currentUser(req), req.params.id);
  if (!conv) {
    res.status(404).json({ success: false, error: 'Conversation not found' });
    return;
  }
  res.json({ success: true, data: conv });
});

router.delete('/conversations/:id', async (req: Request, res: Response): Promise<void> => {
  const ok = await conversationRepo.remove(currentUser(req), req.params.id);
  if (!ok) {
    res.status(404).json({ success: false, error: 'Conversation not found' });
    return;
  }
  res.json({ success: true });
});

export default router;
