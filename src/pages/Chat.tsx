/**
 * 情感顾问 Agent · /chat
 *
 * 对话与分析合一：
 * - 发文字 = 聊天；发图（可多张）= 自动分析，出结构化卡片
 * - 分析后可继续追问，模型记得上下文与该人物画像
 * - 顶部有选择：跟谁聊（人物 tab）、用哪种「思路」（内置思路 / 学习资料人格，二合一）
 * - 图片只用于当轮，不落库
 */
import { useState, useRef, useEffect } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowLeft, Send, Plus, Trash2, User, Image as ImageIcon, X,
  Loader2, AlertCircle, Users, Pencil, GraduationCap, Check, ChevronDown, ClipboardList, Brain,
  RotateCcw, ArrowRight, Lightbulb, History, MessageSquare, PanelLeftClose, PanelLeftOpen,
} from 'lucide-react';
import { useAgentStore, type AgentMessage, type StepProgress } from '@/stores/agentStore';
import { useReviewStore } from '@/stores/reviewStore';
import type { ReviewResult } from '../../api/services/review/types';
import { usePersonStore, avatarClass, stageProgress, STAGE_ORDER, type Person } from '@/stores/personStore';
import { useAuthStore, authFetch } from '@/stores/authStore';
import { useSelfStore } from '@/stores/selfStore';
import { useLearnStore } from '@/stores/learnStore';
import { compressImage, blobToBase64 } from '@/lib/imageCompress';
import type { AnalysisResult } from '../../api/services/analysis/types';

const MAX_IMAGE_MB = 10;
/** 一次最多几张截图（与分析页保持一致） */
const MAX_IMAGES = 9;
/** 人物少于等于这个数时平铺 tab，超过则收成下拉 */
const TAB_LIMIT = 5;

/**
 * 内置思路（2026-12-29 合并后）：
 * 以前是「导师 4 风格」+「人格（思路）」两个选择器，语义混淆；
 * 现在合成一个「思路」选择器：内置思路 + 学习资料人格。
 *  - jiushu = 默认（九术流水线，无 systemPrompt）
 *  - gentle/rational/humorous/direct = 各有 systemPrompt 的说话风格
 */
/**
 * 内置思路（2026-12-29 收敛后仅剩默认）。
 *
 * 温柔倾听/理性分析/幽默犀利/直给答案 4 个风格预设已彻底删除（前后端同删）：
 * 手写 prompt、零数据支撑，且与「人格」语义混淆（用户定稿）。
 * 选择器收敛为两类：默认九术流水线 + 学习资料人格。
 * 旧 id 请求（后端）一律回落默认。
 */
const BUILTIN_THOUGHTS = [
  { id: 'jiushu', name: '默认（九术流水线）', desc: '按规则引擎 + 九术知识库走八步流水线' },
] as const;

/** 已下架的风格预设 id：localStorage 残留时回落默认（避免后端按旧风格解析） */
const HIDDEN_STYLE_PRESETS = ['gentle', 'rational', 'humorous', 'direct'];

/**
 * 最近浏览的会话（模块级变量 + localStorage 双层）：
 *   - SPA 切页/回页 → 模块级变量存活（组件销毁不清除）
 *   - 整页刷新/重开 App → localStorage 兜底恢复（对齐豆包「重开回到最近对话」）
 * Chat 重挂载时据此恢复原对话，而不是清空视图。
 * 2026-12-30 修复：用户切到其他页面再回来，历史对话消失。
 */
const LAST_CONV_STORAGE_KEY = 'guanlan-chat-last-conv';
let lastViewedConv: { personId: string | null; convId: string } | null = null;
try {
  const raw = localStorage.getItem(LAST_CONV_STORAGE_KEY);
  if (raw) lastViewedConv = JSON.parse(raw) as typeof lastViewedConv;
} catch { /* 损坏数据忽略 */ }

/* ---------- 历史会话：按天分组（豆包式） ---------- */

/** 会话的时间标签：今天只显时分，昨天带前缀，更早显日期 */
function convTimeLabel(ts?: string): string {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.toDateString() === now.toDateString()) return hm;
  if (d.toDateString() === new Date(now.getTime() - 86_400_000).toDateString()) return `昨天 ${hm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 把已按时间倒序的会话列表分组成：今天 / 昨天 / 7 天内 / 更早 */
function groupByDay<T extends { updatedAt?: string }>(convs: T[]): Record<string, T[]> {
  const now = new Date();
  const groups: Record<string, T[]> = {};
  for (const c of convs) {
    const d = c.updatedAt ? new Date(c.updatedAt) : null;
    let group = '更早';
    if (d && !Number.isNaN(d.getTime())) {
      if (d.toDateString() === now.toDateString()) group = '今天';
      else if (d.toDateString() === new Date(now.getTime() - 86_400_000).toDateString()) group = '昨天';
      else if (now.getTime() - d.getTime() < 7 * 86_400_000) group = '7 天内';
    }
    (groups[group] ??= []).push(c);
  }
  // 保持「今天→昨天→7天内→更早」的固定顺序（列表本身已按时间倒序）
  const order = ['今天', '昨天', '7 天内', '更早'];
  return Object.fromEntries(order.filter(g => groups[g]).map(g => [g, groups[g]]));
}

/** 记住上次选的「思路」（人格 or 内置思路），跨刷新/跨设备保留 */
const THOUGHT_STORAGE_KEY = 'guanlan-chat-thought';

const STRATEGY_STYLES: Record<string, string> = {
  advance: 'bg-emerald-100 text-emerald-700',
  hold: 'bg-amber-100 text-amber-700',
  retreat_unload: 'bg-rose-100 text-rose-700',
  retreat_freeze: 'bg-red-100 text-red-700',
};

/* ---------------- 分析结果卡片 ---------------- */
/**
 * 复制文本到剪贴板，带降级。
 *
 * navigator.clipboard 在非 HTTPS / 非 localhost 环境下不可用
 * （局域网 IP 访问时会失败），此时回退到 execCommand。
 */
async function copyText(text: string, key: string, setKey: (k: string) => void): Promise<void> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      // 降级：临时 textarea + execCommand
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setKey(key);
    setTimeout(() => setKey(''), 1600);
  } catch {
    console.error('复制失败');
  }
}

function AnalysisCard({ data }: { data: AnalysisResult }) {
  const badge = STRATEGY_STYLES[data.decision.strategy] || STRATEGY_STYLES.hold;
  /** 当前已复制的按钮标识（用于短暂显示"已复制"） */
  const [copiedKey, setCopiedKey] = useState('');
  const copy = (text: string, key: string) => copyText(text, key, setCopiedKey);
  return (
    <div className="mt-2 space-y-2.5">
      {/* 阶段 + 策略 */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[10px] bg-indigo-50 text-indigo-700 px-2 py-0.5 rounded-full">
          {data.stage}
        </span>
        <span className={`text-[10px] px-2 py-0.5 rounded-full ${badge}`}>
          {data.decision.strategyLabel}
        </span>
        {/* P1-5 指标口径：不只给孤立数字，标注构成 */}
        <span
          className="text-[10px] text-gray-400"
          title={`净评分 = 积极信号 ${data.signals.ioiScore} 分 − 冷淡信号 ${data.signals.iodScore} 分（共 ${data.signals.ioi.length + data.signals.iod.length} 条信号）`}
        >
          净评分 {data.signals.netScore >= 0 ? '+' : ''}{data.signals.netScore}
          <span className="text-gray-300">
            （+{data.signals.ioiScore}/−{data.signals.iodScore}）
          </span>
        </span>
        {data.dialog.sourceImageCount > 0 && (
          <span className="text-[10px] text-gray-400">{data.dialog.sourceImageCount} 张截图</span>
        )}
      </div>

      {/* 侧写 */}
      {data.profile.traits.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {data.profile.traits.map(t => (
            <span key={t} className="text-[10px] bg-gray-100 text-gray-600 px-2 py-0.5 rounded-full">{t}</span>
          ))}
        </div>
      )}

      {/* 策略动作 */}
      <p className="text-xs text-gray-700 bg-indigo-50/60 rounded-lg px-2.5 py-1.5 leading-relaxed">
        {data.decision.action}
      </p>

      {/* 话术 */}
      {data.suggestions.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-[10px] text-gray-400">可以这样回</p>
          {data.suggestions.map((s, i) => (
            <div key={i} className="bg-emerald-50/70 rounded-lg px-2.5 py-2 group relative">
              <p className="text-xs text-gray-800 leading-relaxed pr-12">{s.text}</p>
              {s.risk && <p className="text-[10px] text-amber-600 mt-0.5">风险：{s.risk}</p>}
              {/* P1-2 一键复制：贴到聊天框直接发 */}
              <button
                onClick={() => void copy(s.text, `s${i}`)}
                className="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded text-[10px] transition-colors
                           bg-white/80 text-gray-400 hover:text-emerald-600 hover:bg-white
                           opacity-0 group-hover:opacity-100 focus:opacity-100"
                title="复制这条话术"
              >
                {copiedKey === `s${i}` ? '已复制' : '复制'}
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 降级提示（2026-12-31 用户要求：明确告知原因 + 已用兜底 + 请稍后重试） */}
      {data.metadata.mock && (
        <div className="rounded-xl bg-amber-50 border border-amber-200 p-3 space-y-1">
          <p className="text-xs text-amber-800 font-medium">
            {degradeReasonLabel(data.metadata.degradeReason)}
          </p>
          <p className="text-[11px] text-amber-700 leading-relaxed">
            模型服务暂时不可用，部分环节（{data.metadata.degradedSteps?.join('、') || '若干步骤'}）
            已用兜底内容代替，本次结论仅供参考。<b>请稍后重试</b>，重试后通常可恢复真实分析。
          </p>
        </div>
      )}

      {/* P1-4 判断依据：让结论可解释，而非黑盒 */}
      {(data.decision.reason.length > 0 || data.stageReason || data.tactics.length > 0) && (
        <details className="pt-1.5 border-t border-gray-100">
          <summary className="cursor-pointer text-[10px] text-gray-400 select-none hover:text-indigo-500">
            为什么这样判断？
          </summary>
          <div className="mt-2 space-y-2">
            {/* 策略命中的规则与理由 */}
            <div>
              <p className="text-[10px] text-gray-400 mb-0.5">策略依据</p>
              <p className="text-[10px] text-gray-600 leading-relaxed">
                {data.decision.reason.map((r, i) => (
                  <span key={i} className="block">· {r}</span>
                ))}
              </p>
              <p className="text-[10px] text-gray-300 mt-0.5">规则：{data.decision.ruleId}</p>
            </div>

            {/* 阶段判定理由 */}
            {data.stageReason && (
              <div>
                <p className="text-[10px] text-gray-400 mb-0.5">阶段判定</p>
                <p className="text-[10px] text-gray-600 leading-relaxed">{data.stageReason}</p>
              </div>
            )}

            {/* 信号明细：不只给净评分，给构成 */}
            <div>
              <p className="text-[10px] text-gray-400 mb-0.5">信号构成</p>
              <p className="text-[10px] text-gray-600 leading-relaxed">
                积极信号 {data.signals.ioi.length} 条（{data.signals.ioiScore} 分）
                {' · '}
                冷淡信号 {data.signals.iod.length} 条（{data.signals.iodScore} 分）
                {data.signals.iodStreak > 0 && ` · 连续冷淡 ${data.signals.iodStreak} 轮`}
              </p>
              {data.signals.assessment && (
                <p className="text-[10px] text-gray-500 mt-0.5 leading-relaxed">{data.signals.assessment}</p>
              )}
            </div>

            {/* 引用的知识条目（可溯源；人格模式显示人格依据） */}
            {data.tactics.length > 0 && (
              <div>
                <p className="text-[10px] text-gray-400 mb-0.5">
                  {data.tactics.some(t => t.id === 'persona-knowledge') ? '引用的人格知识依据' : '引用的九术依据'}
                </p>
                {data.tactics.map(t => (
                  <p key={t.id} className="text-[10px] text-gray-600 leading-relaxed">
                    · 【{t.name}】{t.source.slice(0, 60)}{t.source.length > 60 ? '…' : ''}
                  </p>
                ))}
              </div>
            )}
          </div>
        </details>
      )}
    </div>
  );
}

/* ---------------- 思考过程面板 ---------------- */
function ThinkingPanel({ steps }: { steps: StepProgress[] }) {
  if (steps.length === 0) {
    return (
      <div className="flex items-center gap-2 px-1 py-2">
        <Loader2 className="w-4 h-4 animate-spin text-indigo-500" />
        <span className="text-xs text-gray-500">正在准备…</span>
      </div>
    );
  }

  const doneCount = steps.filter(s => s.status === 'done').length;
  const current = steps.find(s => s.status === 'running');

  return (
    <div className="bg-white rounded-2xl shadow-sm overflow-hidden">
      {/* 头部：总进度 */}
      <div className="flex items-center gap-2 px-3 py-2 bg-indigo-50/60 border-b border-indigo-100">
        <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-500 flex-shrink-0" />
        <span className="text-xs font-medium text-indigo-700">
          {current ? current.name : '收尾中'}
        </span>
        <span className="text-[10px] text-indigo-400 ml-auto tabular-nums">
          {doneCount}/{steps.length}
        </span>
      </div>

      {/* 步骤列表 */}
      <div className="px-3 py-2 space-y-2">
        {steps.map((s, i) => (
          <div key={s.step} className="flex gap-2">
            {/* 状态点 */}
            <div className="flex flex-col items-center flex-shrink-0 pt-0.5">
              {s.status === 'done' ? (
                <Check className="w-3.5 h-3.5 text-emerald-500" />
              ) : (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-500" />
              )}
              {i < steps.length - 1 && <div className="w-px flex-1 bg-gray-100 my-1" />}
            </div>
            {/* 内容 */}
            <div className="min-w-0 flex-1 pb-0.5">
              <p className={`text-[11px] ${s.status === 'done' ? 'text-gray-700' : 'text-indigo-700 font-medium'}`}>
                {s.step}. {s.name}
              </p>
              {s.detail && (
                <p className="text-[10px] text-gray-400 leading-relaxed mt-0.5">{s.detail}</p>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ---------------- 头像 ---------------- */
function Avatar({ person, size = 'md' }: { person: Person; size?: 'sm' | 'md' | 'lg' }) {
  const cls = size === 'sm' ? 'w-8 h-8 text-xs' : size === 'lg' ? 'w-14 h-14 text-lg' : 'w-10 h-10 text-sm';
  return (
    <div className={`${cls} rounded-full bg-gradient-to-br ${avatarClass(person.colorIndex)} flex items-center justify-center text-white font-medium flex-shrink-0`}>
      {person.avatarText}
    </div>
  );
}

/* ---------------- 画像卡片 ---------------- */
function ProfileCard({ person, onEdit }: { person: Person; onEdit: () => void }) {
  const progress = stageProgress(person.stage);
  const { profile, signals } = person;

  return (
    <div className="bg-white rounded-2xl p-4 shadow-sm space-y-3.5">
      <div className="flex items-center gap-3">
        <Avatar person={person} size="lg" />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5">
            <h2 className="font-semibold text-gray-800 truncate">{person.name}</h2>
            <button onClick={onEdit} className="text-gray-300 hover:text-indigo-600 flex-shrink-0">
              <Pencil className="w-3 h-3" />
            </button>
            <Link
              to={`/persons/${person.id}`}
              className="text-[10px] text-indigo-600 bg-indigo-50 px-1.5 py-0.5 rounded flex-shrink-0"
            >
              详情
            </Link>
          </div>
          <p className="text-xs text-gray-500 truncate">{person.note || '暂无备注'}</p>
        </div>
        <div className="text-right flex-shrink-0">
          <p className="text-[10px] text-gray-400">对话</p>
          <p className="text-sm font-semibold text-gray-700 tabular-nums">{person.messageCount}</p>
        </div>
      </div>

      {/* 关系阶段进度 */}
      <div>
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[11px] text-gray-500">关系阶段</span>
          <span className="text-xs font-medium text-indigo-700">{person.stage}</span>
        </div>
        <div className="flex gap-1">
          {STAGE_ORDER.map((s, i) => (
            <div
              key={s}
              className={`flex-1 h-1.5 rounded-full ${i <= progress ? 'bg-indigo-500' : 'bg-gray-100'}`}
              title={s}
            />
          ))}
        </div>
        {person.stageReason && (
          <p className="text-[10px] text-gray-400 mt-1.5 leading-relaxed">{person.stageReason}</p>
        )}
      </div>

      {/* 侧写 */}
      {profile ? (
        <div className="space-y-2">
          <div>
            <p className="text-[11px] text-gray-500 mb-1">性格特质</p>
            <div className="flex flex-wrap gap-1">
              {profile.traits.map(t => (
                <span key={t} className="text-[10px] bg-indigo-50 text-indigo-700 px-2 py-0.5 rounded-full">{t}</span>
              ))}
              <span className="text-[10px] bg-gray-100 text-gray-500 px-2 py-0.5 rounded-full">
                防御{profile.defenseLevel === 'high' ? '高' : profile.defenseLevel === 'low' ? '低' : '中'}
              </span>
            </div>
          </div>
          {profile.needs.length > 0 && (
            <div>
              <p className="text-[11px] text-gray-500 mb-1">核心需求</p>
              <div className="flex flex-wrap gap-1">
                {profile.needs.map(n => (
                  <span key={n} className="text-[10px] bg-amber-50 text-amber-700 px-2 py-0.5 rounded-full">{n}</span>
                ))}
              </div>
            </div>
          )}
          {profile.communicationStyle && (
            <p className="text-[11px] text-gray-500 leading-relaxed">
              <span className="text-gray-400">沟通风格：</span>{profile.communicationStyle}
            </p>
          )}
        </div>
      ) : (
        <p className="text-[11px] text-gray-400 bg-gray-50 rounded-lg px-3 py-2 leading-relaxed">
          还没有画像。在「截图分析」里分析你跟 TA 的聊天并选择此人，画像会自动出现在这里。
        </p>
      )}

      {/* 信号（P1-5：附口径，避免孤立数字造成误读） */}
      {signals && (
        <div className="pt-2 border-t border-gray-100 space-y-1.5">
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-gray-400">净评分</span>
            <span
              className={`text-xs font-semibold tabular-nums ${signals.netScore >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}
              title={`净评分 = 积极信号 ${signals.ioiScore} 分 − 冷淡信号 ${signals.iodScore} 分`}
            >
              {signals.netScore >= 0 ? '+' : ''}{signals.netScore}
            </span>
            {signals.iodStreak > 0 && (
              <span className="text-[10px] text-amber-600 bg-amber-50 px-1.5 py-0.5 rounded">
                连续冷淡 {signals.iodStreak} 轮
              </span>
            )}
            {person.lastStrategyLabel && (
              <span className="text-[10px] text-indigo-600 bg-indigo-50 px-1.5 py-0.5 rounded ml-auto">
                {person.lastStrategyLabel}
              </span>
            )}
          </div>
          {/* 口径说明：让数字可被理解，而非盲目相信 */}
          <p className="text-[10px] text-gray-400 leading-relaxed">
            积极 {signals.ioi.length} 条（{signals.ioiScore} 分）
            {' · '}
            冷淡 {signals.iod.length} 条（{signals.iodScore} 分）
            {' · '}
            来源：最近一次分析
          </p>
        </div>
      )}
    </div>
  );
}

/** 降级根因 → 用户可读文案（2026-12-31） */
function degradeReasonLabel(reason?: string): string {
  switch (reason) {
    case 'rate_limit':
      return '模型服务瞬时限流（当前使用人数较多）';
    case 'gateway':
      return '模型网关临时抖动';
    case 'timeout':
      return '上游模型响应超时';
    case 'auth':
      return '模型服务密钥异常';
    case 'config':
      return '模型配置异常';
    default:
      return '模型服务暂时不可用';
  }
}

/* ---------------- 气泡 ---------------- */
function Bubble({ msg, person }: { msg: AgentMessage; person: Person | null }) {
  const isUser = msg.role === 'user';
  // 图片两级回退：本轮本地预览（dataUrl，立即可见）→ 服务端持久 URL（历史回看）
  const imgs = msg.localImages ?? msg.images ?? [];
  const hasAnalysis = Boolean(msg.analysis);

  return (
    <div className={`flex gap-2 ${isUser ? 'justify-end' : 'justify-start'}`}>
      {!isUser && person && <Avatar person={person} size="sm" />}
      <div
        className={`${hasAnalysis ? 'max-w-[88%]' : 'max-w-[75%]'} rounded-2xl px-3.5 py-2.5 ${
          isUser ? 'bg-gradient-to-r from-indigo-600 to-indigo-700 text-white' : 'bg-white text-gray-800 shadow-sm'
        }`}
      >
        {/* 多图预览 */}
        {imgs.length > 0 && (
          <div className={`grid gap-1.5 mb-2 ${imgs.length === 1 ? 'grid-cols-1' : imgs.length <= 4 ? 'grid-cols-2' : 'grid-cols-3'}`}>
            {imgs.map((src, i) => (
              <img
                key={i}
                src={src}
                alt={`截图 ${i + 1}`}
                className="w-full max-h-40 rounded-lg object-cover bg-black/5"
              />
            ))}
          </div>
        )}

        <p className="text-sm whitespace-pre-wrap leading-relaxed">{msg.content}</p>

        {/* 结构化分析卡片 */}
        {msg.analysis && <AnalysisCard data={msg.analysis} />}

        {/* 思路来源：用了人格 or 默认九术流水线 */}
        {!isUser && msg.role === 'assistant' && !msg.analysis && (
          <p className="text-[10px] text-gray-400 mt-1.5 flex items-center gap-1">
            <Brain className="w-2.5 h-2.5" />
            {msg.personaName ? `人格：${msg.personaName}` : '思路：默认（九术流水线）'}
          </p>
        )}

        {msg.createdAt && (
          <p className={`text-[10px] mt-1 ${isUser ? 'text-indigo-200' : 'text-gray-400'}`}>
            {new Date(msg.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
          </p>
        )}

        {/* 回看本次分析的思考过程 */}
        {msg.steps && msg.steps.length > 0 && (
          <details className="mt-2 pt-2 border-t border-gray-100">
            <summary className="cursor-pointer text-[10px] text-gray-400 select-none">
              查看分析过程（{msg.steps.length} 步）
            </summary>
            <div className="mt-2 space-y-1.5">
              {msg.steps.map(s => (
                <div key={s.step} className="flex gap-1.5">
                  <span className="text-[10px] text-emerald-500 flex-shrink-0">✓</span>
                  <div className="min-w-0">
                    <p className="text-[10px] text-gray-600">{s.name}</p>
                    {s.detail && <p className="text-[10px] text-gray-400 leading-relaxed">{s.detail}</p>}
                  </div>
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}

/* ---------------- 主页面 ---------------- */
export default function Chat() {
  const { token } = useAuthStore();
  /** P0-6 冷启动引导：未建档时在消息区顶部提示建立人设 */
  const selfEstablished = useSelfStore(s => s.established);
  const selfLoaded = useSelfStore(s => s.profile !== null);
  const loadSelf = useSelfStore(s => s.load);
  const {
    persons, activePersonId, load: loadPersons, create: createPerson,
    update: updatePerson, remove: removePerson, setActive,
  } = usePersonStore();
  const { current, sending, steps, error, loadList, startNew, send, clearError, open, list } = useAgentStore();

  const [input, setInput] = useState('');
  /** P1-1「添加思路」：用户补充的前提（可选） */
  const [thought, setThought] = useState('');
  const [showThought, setShowThought] = useState(false);
  /** 待发送的多张图片 */
  const [selectedImages, setSelectedImages] = useState<File[]>([]);
  const [imagePreviews, setImagePreviews] = useState<string[]>([]);
  /**
   * 统一「思路」选择（2026-12-29 合并）：内置思路 id 或 人格 id。
   * 初值从 localStorage 恢复——用户反馈"每次进来都要重新选，很烦"。
   */
  const [thoughtId, setThoughtIdState] = useState<string>(() => {
    try {
      // 没存过偏好时，沿用「多模态学习」页最近启用的人格（activePersonaId），而不是直接回九术
      return localStorage.getItem(THOUGHT_STORAGE_KEY) || useLearnStore.getState().activePersonaId || 'jiushu';
    } catch { return 'jiushu'; }
  });
  const [showThoughtPicker, setShowThoughtPicker] = useState(false);
  const setThoughtId = (id: string) => {
    setThoughtIdState(id);
    try { localStorage.setItem(THOUGHT_STORAGE_KEY, id); } catch { /* 忽略 */ }
  };
  const { personas, activePersonaId, loadPersonas } = useLearnStore();
  const [showProfile, setShowProfile] = useState(false);
  const [showNewPerson, setShowNewPerson] = useState(false);
  /** 当前人物最近一次复盘（用于输入框联动：九术走到哪一步） */
  const [lastReview, setLastReview] = useState<ReviewResult | null>(null);
  const [showPersonPicker, setShowPersonPicker] = useState(false);
  /** 桌面端侧栏默认展开（lg 屏以上常驻），移动端默认收起 */
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    try { return window.matchMedia('(min-width: 1024px)').matches; } catch { return false; }
  });
  const [newName, setNewName] = useState('');
  const [newNote, setNewNote] = useState('');
  /** P1-6 建档字段 */
  const [newSource, setNewSource] = useState('');
  const [newMeetCount, setNewMeetCount] = useState('');
  const [newGoal, setNewGoal] = useState('');
  const [editPerson, setEditPerson] = useState<Person | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const activePerson = persons.find(p => p.id === activePersonId) ?? null;
  /** 统一思路：先看内置思路，再看人格；都没有则回落到默认 */
  const activeThought = (() => {
    const b = BUILTIN_THOUGHTS.find(t => t.id === thoughtId);
    if (b) return { id: b.id, name: b.name, desc: b.desc, kind: 'builtin' as const };
    const p = personas.find(x => x.id === thoughtId);
    if (p) return { id: p.id, name: p.name, desc: p.description || '学习资料人格', kind: 'persona' as const };
    return { id: 'jiushu', name: BUILTIN_THOUGHTS[0].name, desc: BUILTIN_THOUGHTS[0].desc, kind: 'builtin' as const };
  })();
  /** 当前选的是否为学习资料人格（复盘指引按人格匹配时用） */
  const activePersona = activeThought.kind === 'persona' ? activeThought : null;

  /**
   * 输入框联动的「思路指引」：
   *   - 用户选的是人格 → 取最近复盘里按该人格生成的指引（source=persona 且名字对得上）
   *   - 选内置思路（含默认九术）→ 取最近复盘的九术指引（source=jiushu）
   * 两者对不上时不硬展示（说明上次复盘用的不是当前思路），给出「切回默认/换人格重复盘」的提示。
   */
  const reviewGuide = lastReview?.decision?.tacticGuide ?? null;
  const guideMatchesCurrent = (() => {
    if (!reviewGuide) return false;
    if (activePersona) {
      return reviewGuide.source === 'persona' && reviewGuide.sourceName === activePersona.name;
    }
    return reviewGuide.source !== 'persona';
  })();

  // 首次加载人物
  useEffect(() => {
    void loadPersons();
  }, [loadPersons]);

  // 加载人格列表（以后端为准，换设备/清缓存也能看到）
  useEffect(() => {
    void loadPersonas();
  }, [loadPersonas]);

  // 2026-12-29：风格预设下架后，localStorage 若残留旧 id（如 gentle）→ 回落默认。
  // 只精确匹配已下架的 id，不依赖人格列表加载状态（避免误伤尚未加载的合法人格选择）。
  useEffect(() => {
    if (HIDDEN_STYLE_PRESETS.includes(thoughtId)) {
      setThoughtId('jiushu');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thoughtId]);

  // 2026-12-31 修：localStorage 残留已删/换账号的人格 id 时，界面虽回落显示九术，
  // 但发送仍带旧 id → 后端查不到静默回落九术。人格列表加载后校正一次：
  // 失效 id → 改用当前启用的人格（若有效），否则明确回默认九术。
  useEffect(() => {
    if (personas.length === 0) return; // 列表未加载完不判定，避免误伤
    // 本设备从未选过思路（无 localStorage）：跟随账号在「多模态学习」里启用的人格
    let stored: string | null = null;
    try { stored = localStorage.getItem(THOUGHT_STORAGE_KEY); } catch { /* 忽略 */ }
    if (!stored) {
      const active = personas.find(p => p.isActive)
        ?? (activePersonaId ? personas.find(p => p.id === activePersonaId) : undefined);
      if (active) {
        setThoughtId(active.id);
        return;
      }
    }
    if (BUILTIN_THOUGHTS.some(t => t.id === thoughtId)) return;
    if (personas.some(p => p.id === thoughtId)) return;
    const fallback = activePersonaId && personas.some(p => p.id === activePersonaId) ? activePersonaId : 'jiushu';
    console.warn(`[chat] 已保存的思路 id「${thoughtId}」不存在，回落到 ${fallback}`);
    setThoughtId(fallback);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [personas, activePersonaId, thoughtId]);

  // P0-6：加载自我档案，用于判断是否展示建档引导
  useEffect(() => {
    if (token) void loadSelf();
  }, [token, loadSelf]);

  // 会话切换/新建 → 记住最近浏览（模块级 + localStorage，刷新也能恢复）
  useEffect(() => {
    if (current?.id) {
      lastViewedConv = { personId: current.personId ?? null, convId: current.id };
      try { localStorage.setItem(LAST_CONV_STORAGE_KEY, JSON.stringify(lastViewedConv)); } catch { /* 忽略 */ }
    }
  }, [current?.id, current?.personId]);

  // 挂载/切换人物 → 重挂载且人物未变时恢复最近对话；否则新对话（2026-12-30 修复切页丢历史）
  useEffect(() => {
    if (activePersonId) {
      const restore = lastViewedConv && lastViewedConv.personId === activePersonId;
      if (restore) {
        void open(lastViewedConv.convId).then(() => {
          // 会话已被删除等情形：open 失败 current 仍为空 → 回退新对话
          if (!useAgentStore.getState().current) startNew();
        });
      } else {
        startNew();
      }
      void loadList(activePersonId);
    }
  }, [activePersonId, loadList, startNew, open]);

  // 拉取当前人物最近一次复盘（输入框联动的「九术指引」来源）
  const reviewResult = useReviewStore(s => s.result);
  useEffect(() => {
    if (!activePersonId) { setLastReview(null); return; }
    let cancelled = false;
    void (async () => {
      try {
        const res = await authFetch(`/api/review?personId=${activePersonId}`);
        const j = await res.json();
        if (!j?.success || !Array.isArray(j.data) || j.data.length === 0) {
          if (!cancelled) setLastReview(null);
          return;
        }
        // 取最近一条的完整详情
        const latest = j.data[0];
        const r2 = await authFetch(`/api/review/${latest.id}`);
        const j2 = await r2.json();
        if (!cancelled && j2?.success) setLastReview(j2.data as ReviewResult);
      } catch { /* 忽略：没有复盘就不显示指引 */ }
    })();
    return () => { cancelled = true; };
  }, [activePersonId, reviewResult]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [current?.messages.length, sending]);

  /**
   * iOS 键盘弹出时可视区域会缩小，固定高度布局下输入框会被遮住。
   * 用 visualViewport 把容器高度对齐到可视区，键盘收起后自动还原。
   */
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const root = rootRef.current;
    if (!root) return;

    const sync = () => {
      // 仅当键盘确实弹出（可视高度明显变小）时才压缩高度
      const shrink = window.innerHeight - vv.height;
      root.style.height = shrink > 80 ? `${vv.height}px` : '';
    };

    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
    return () => {
      vv.removeEventListener('resize', sync);
      vv.removeEventListener('scroll', sync);
      if (root) root.style.height = '';
    };
  }, []);

  /** 追加多张图片（校验大小、去重、限上限） */
  const addImages = (files: File[]) => {
    // 未超限、合法的图片
    const valid = files.filter(f => {
      if (!f.type.startsWith('image/')) return false;
      if (f.size > MAX_IMAGE_MB * 1024 * 1024) {
        alert(`「${f.name}」超过 ${MAX_IMAGE_MB}MB，已跳过`);
        return false;
      }
      return true;
    });
    if (valid.length === 0) return;

    // 关键：用当前 state 快照计算（不在 setState 更新函数里做副作用，
    // 否则 React 严格模式下更新函数执行两次，预览会被追加重复）
    const room = MAX_IMAGES - selectedImages.length;
    if (room <= 0) {
      alert(`最多 ${MAX_IMAGES} 张`);
      return;
    }
    const accepted = valid.slice(0, room);
    if (valid.length > room) alert(`最多 ${MAX_IMAGES} 张，已添加前 ${room} 张`);

    setSelectedImages(prev => [...prev, ...accepted]);

    // 预览异步生成，按索引对齐写回（与 selectedImages 一一对应）
    const startIndex = selectedImages.length;
    accepted.forEach((file, i) => {
      const reader = new FileReader();
      reader.onload = ev => {
        const url = ev.target?.result as string;
        setImagePreviews(prev => {
          const next = [...prev];
          next[startIndex + i] = url;
          return next;
        });
      };
      reader.readAsDataURL(file);
    });
  };

  const handleImageSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length > 0) addImages(files);
    e.target.value = '';
  };

  const removeImageAt = (index: number) => {
    setSelectedImages(prev => prev.filter((_, i) => i !== index));
    setImagePreviews(prev => prev.filter((_, i) => i !== index));
  };

  const clearImages = () => {
    setSelectedImages([]);
    setImagePreviews([]);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  // 支持粘贴截图（可连续粘贴多张）
  // paste 监听只绑定一次；用 ref 持有最新的 addImages，避免反复解绑重绑
  const addImagesRef = useRef(addImages);
  addImagesRef.current = addImages;

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files || []).filter(f => f.type.startsWith('image/'));
      if (files.length > 0) addImagesRef.current(files);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  const handleSend = async () => {
    const text = input.trim();
    if ((!text && selectedImages.length === 0) || sending || !activePersonId) return;

    const files = [...selectedImages];
    setInput('');
    clearImages();

    // 逐张压缩（顺序执行，控制内存峰值）
    const imageData: string[] = [];
    for (const file of files) {
      try {
        const compressed = await compressImage(file);
        imageData.push(`data:image/jpeg;base64,${await blobToBase64(compressed)}`);
      } catch {
        console.error('图片压缩失败:', file.name);
      }
    }

    await send({
      text,
      images: imageData.length > 0 ? imageData : undefined,
      personId: activePersonId,
      // 统一思路：内置 id 或 人格 id 都走这个字段（后端按 id 识别）
      thoughtId,
      // P1-1：补充思路随本次请求发出；发送后清空（避免下一轮被误带）
      extraThought: thought.trim() || undefined,
    });

    // 发送后收起并清空思路（本轮已完成使命）
    if (thought.trim()) {
      setThought('');
      setShowThought(false);
    }
  };

  const handleCreatePerson = async () => {
    if (!newName.trim()) return;
    const meet = newMeetCount.trim() === '' ? undefined : Number(newMeetCount);
    const p = await createPerson({
      name: newName,
      note: newNote,
      source: newSource.trim() || undefined,
      meetCount: Number.isFinite(meet) && (meet as number) >= 0 ? meet : undefined,
      goal: newGoal.trim() || undefined,
    });
    if (p) {
      setShowNewPerson(false);
      setNewName('');
      setNewNote('');
      setNewSource('');
      setNewMeetCount('');
      setNewGoal('');
    }
  };

  /** 删除人物；不传则删当前选中的 */
  const handleDeletePerson = async (target?: Person) => {
    const victim = target ?? activePerson;
    if (!victim) return;
    if (!confirm(`删除「${victim.name}」？该人物的所有对话与画像都会一起删除。`)) return;
    await removePerson(victim.id);
    setShowProfile(false);
    setShowPersonPicker(false);
  };

  const messages = current?.messages ?? [];

  return (
    <div ref={rootRef} className="h-screen flex bg-gradient-to-br from-slate-100 to-slate-50 overflow-hidden">
      {/* ========== 左侧侧栏（2026-12-31 对齐豆包：可展开/收起；桌面 lg 以上常驻） ========== */}
      {sidebarOpen && (
        <aside className="w-72 max-w-[80vw] lg:w-80 bg-white border-r flex flex-col flex-shrink-0 shadow-lg lg:shadow-none z-30">
          {/* 侧栏头：标题 + 收起按钮 */}
          <div className="flex items-center justify-between px-4 py-3 pt-[calc(0.75rem+env(safe-area-inset-top,0px))] border-b flex-shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <Link to="/" className="p-1.5 hover:bg-gray-100 rounded-full flex-shrink-0">
                <ArrowLeft className="w-4 h-4 text-gray-600" />
              </Link>
              <h2 className="font-semibold text-gray-800 text-sm truncate">
                {activePerson ? `与${activePerson.name}的对话` : '历史会话'}
              </h2>
            </div>
            <button
              onClick={() => setSidebarOpen(false)}
              className="p-1.5 hover:bg-gray-100 rounded-full text-gray-400 flex-shrink-0"
              title="收起侧栏"
              aria-label="收起侧栏"
            >
              <PanelLeftClose className="w-4 h-4" />
            </button>
          </div>

          {/* 新对话 */}
          <div className="p-3 border-b flex-shrink-0">
            <button
              onClick={() => { startNew(); }}
              className="w-full flex items-center justify-center gap-1.5 py-2.5 rounded-xl bg-indigo-600 text-white text-sm font-medium hover:bg-indigo-700 transition-colors"
            >
              <Plus className="w-4 h-4" />
              开启新对话
            </button>
          </div>

          {/* 人物操作区：详情 / 画像（原顶部按钮，2026-12-31 移入左侧） */}
          {activePerson && (
            <div className="px-3 py-2 border-b flex-shrink-0 flex gap-1.5">
              <Link
                to={`/persons/${activePerson.id}`}
                className="flex-1 flex items-center justify-center gap-1 py-1.5 rounded-lg text-xs bg-indigo-50 text-indigo-700 hover:bg-indigo-100"
                title="人物工作台：画像 / 复盘 / 档案"
              >
                <ClipboardList className="w-3.5 h-3.5" />
                详情
              </Link>
              <button
                onClick={() => setShowProfile(v => !v)}
                className={`flex-1 flex items-center justify-center gap-1 py-1.5 rounded-lg text-xs ${
                  showProfile ? 'bg-indigo-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                }`}
              >
                <User className="w-3.5 h-3.5" />
                画像
              </button>
            </div>
          )}

          {/* 历史会话列表（按天分组） */}
          <div className="flex-1 overflow-y-auto p-2">
            {list.length === 0 && (
              <p className="text-center text-xs text-gray-400 py-10">还没有对话记录</p>
            )}
            {Object.entries(groupByDay(list)).map(([group, convs]) => (
              <div key={group} className="mb-2">
                <p className="text-[11px] font-medium text-gray-400 px-2 py-1.5 sticky top-0 bg-white z-10">
                  {group}
                </p>
                {convs.map(c => (
                  <button
                    key={c.id}
                    onClick={() => { void open(c.id); }}
                    className={`w-full text-left px-3 py-2.5 rounded-xl mb-1 transition-colors ${
                      current?.id === c.id
                        ? 'bg-indigo-50 ring-1 ring-indigo-200'
                        : 'hover:bg-gray-50'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <MessageSquare className={`w-3.5 h-3.5 flex-shrink-0 ${current?.id === c.id ? 'text-indigo-500' : 'text-gray-300'}`} />
                      <p className="flex-1 text-[13px] text-gray-800 truncate">{c.title}</p>
                      <span className="text-[10px] text-gray-400 flex-shrink-0">{convTimeLabel(c.updatedAt)}</span>
                    </div>
                    {(c.preview || c.messageCount) && (
                      <p className="text-[11px] text-gray-400 truncate mt-1 pl-5">
                        {c.preview || `${c.messageCount ?? 0} 条消息`}
                      </p>
                    )}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </aside>
      )}

      {/* ========== 右侧主区 ========== */}
      <div className="flex-1 flex flex-col min-w-0">
      {/* 顶栏 */}
      <header className="bg-white shadow-sm px-4 py-3 pt-[calc(0.75rem+env(safe-area-inset-top,0px))] flex items-center gap-2 flex-shrink-0">
        <Link to="/" className="p-2 hover:bg-gray-100 rounded-full flex-shrink-0">
          <ArrowLeft className="w-5 h-5 text-gray-600" />
        </Link>
        {!sidebarOpen && (
          <button
            onClick={() => setSidebarOpen(true)}
            className="p-2 hover:bg-gray-100 rounded-full flex-shrink-0"
            title="展开历史会话"
            aria-label="展开历史会话"
          >
            <PanelLeftOpen className="w-5 h-5 text-gray-600" />
          </button>
        )}
        <h1 className="font-semibold text-gray-800 flex-1 truncate">情感顾问</h1>
        <button
          onClick={() => setShowNewPerson(true)}
          className="p-2 hover:bg-gray-100 rounded-full flex-shrink-0"
          title="添加人物"
        >
          <Plus className="w-5 h-5 text-gray-600" />
        </button>
      </header>

      {/* 人物 tab + 导师选择 */}
      <div className="bg-white border-b flex-shrink-0">
        {persons.length === 0 ? null : persons.length <= TAB_LIMIT ? (
          /* 人不多：直接平铺 tab */
          <div className="flex gap-2 px-3 pt-2 pb-1 overflow-x-auto">
            {persons.map(p => (
              <div
                key={p.id}
                className={`flex items-center rounded-full flex-shrink-0 group transition-colors ${
                  p.id === activePersonId ? 'bg-indigo-50 ring-1 ring-indigo-200' : 'hover:bg-gray-50'
                }`}
              >
                <button
                  onClick={() => setActive(p.id)}
                  className="flex items-center gap-2 pl-1 pr-2 py-1"
                >
                  <Avatar person={p} size="sm" />
                  <span className={`text-xs ${p.id === activePersonId ? 'text-indigo-700 font-medium' : 'text-gray-600'}`}>
                    {p.name}
                  </span>
                </button>
                {/* 悬停显示删除，避免误触 */}
                <button
                  onClick={() => void handleDeletePerson(p)}
                  className="pr-1.5 text-gray-300 hover:text-red-500 opacity-0 group-hover:opacity-100 transition-opacity"
                  title="删除此人"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ))}
            <button
              onClick={() => setShowNewPerson(true)}
              className="flex items-center gap-1 px-3 py-1 rounded-full border border-dashed border-gray-300 text-gray-400 flex-shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span className="text-xs">添加</span>
            </button>
          </div>
        ) : (
          /* 人多了：收成下拉，避免 tab 挤成一排 */
          <div className="px-3 pt-2 pb-1 flex items-center gap-2">
            <button
              onClick={() => setShowPersonPicker(v => !v)}
              className="flex items-center gap-2 pl-1 pr-3 py-1 rounded-full bg-indigo-50 ring-1 ring-indigo-200"
            >
              {activePerson && <Avatar person={activePerson} size="sm" />}
              <span className="text-xs text-indigo-700 font-medium">
                {activePerson?.name ?? '选择人物'}
              </span>
              <span className="text-[10px] text-indigo-400">共 {persons.length} 人</span>
              <ChevronDown className="w-3.5 h-3.5 text-indigo-500" />
            </button>
            <button
              onClick={() => setShowNewPerson(true)}
              className="flex items-center gap-1 px-3 py-1 rounded-full border border-dashed border-gray-300 text-gray-400 flex-shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span className="text-xs">添加</span>
            </button>
          </div>
        )}

        {/* 人物下拉（人超过 TAB_LIMIT 时显示） */}
        {showPersonPicker && (
          <div className="px-3 pb-2">
            <div className="bg-white rounded-xl border shadow-sm max-h-64 overflow-y-auto">
              {persons.map(p => (
                <div
                  key={p.id}
                  className={`flex items-center gap-2 px-3 py-2 border-b border-gray-50 last:border-0 ${
                    p.id === activePersonId ? 'bg-indigo-50' : ''
                  }`}
                >
                  <button
                    onClick={() => { setActive(p.id); setShowPersonPicker(false); }}
                    className="flex items-center gap-2 flex-1 min-w-0 text-left"
                  >
                    <Avatar person={p} size="sm" />
                    <div className="min-w-0 flex-1">
                      <p className={`text-xs truncate ${p.id === activePersonId ? 'text-indigo-700 font-medium' : 'text-gray-700'}`}>
                        {p.name}
                      </p>
                      <p className="text-[10px] text-gray-400 truncate">
                        {p.stage} · {p.messageCount} 条
                      </p>
                    </div>
                    {p.id === activePersonId && <Check className="w-3.5 h-3.5 text-indigo-600 flex-shrink-0" />}
                  </button>
                  <button
                    onClick={() => void handleDeletePerson(p)}
                    className="p-1 text-gray-300 hover:text-red-500 flex-shrink-0"
                    title="删除"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 统一选择器：思路 = 顾问怎么想 + 怎么说（内置思路 / 学习资料人格 二合一） */}
        <div className="px-3 pb-2 pt-1">
          <div className="relative">
            <button
              onClick={() => setShowThoughtPicker(v => !v)}
              className="flex items-center gap-1.5 text-[11px] text-gray-500 hover:text-indigo-600"
            >
              <Brain className="w-3.5 h-3.5" />
              <span>{activeThought.kind === 'persona' ? `人格：${activeThought.name}` : `思路：${activeThought.name}`}</span>
              <span className="text-gray-300">·</span>
              <span className="text-gray-400">{activeThought.desc}</span>
              <ChevronDown className="w-3 h-3" />
            </button>

            {showThoughtPicker && (
              <div className="absolute left-0 top-full mt-1.5 w-64 bg-white rounded-xl shadow-lg border z-30 overflow-hidden max-h-72 overflow-y-auto">
                <p className="px-3 pt-2 pb-1 text-[10px] text-gray-400">内置思路</p>
                {BUILTIN_THOUGHTS.map(t => (
                  <button
                    key={t.id}
                    onClick={() => { setThoughtId(t.id); setShowThoughtPicker(false); }}
                    className={`w-full px-3 py-2 text-left flex items-center justify-between hover:bg-gray-50 ${
                      activeThought.id === t.id ? 'bg-indigo-50' : ''
                    }`}
                  >
                    <div>
                      <p className="text-xs font-medium text-gray-800">{t.name}</p>
                      <p className="text-[10px] text-gray-500">{t.desc}</p>
                    </div>
                    {activeThought.id === t.id && <Check className="w-3.5 h-3.5 text-indigo-600" />}
                  </button>
                ))}

                <p className="px-3 pt-2 pb-1 text-[10px] text-gray-400 border-t border-gray-50">学习资料人格</p>
                {personas.map(p => (
                  <button
                    key={p.id}
                    onClick={() => { setThoughtId(p.id); setShowThoughtPicker(false); }}
                    className={`w-full px-3 py-2 text-left flex items-center justify-between hover:bg-gray-50 ${
                      activeThought.id === p.id ? 'bg-indigo-50' : ''
                    }`}
                  >
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-gray-800 truncate">{p.name}</p>
                      <p className="text-[10px] text-gray-500 truncate">{p.description || '学习资料人格'}</p>
                    </div>
                    {activeThought.id === p.id && <Check className="w-3.5 h-3.5 text-indigo-600 flex-shrink-0" />}
                  </button>
                ))}
                {personas.length === 0 && (
                  <p className="px-3 py-2 text-[10px] text-gray-400">
                    还没有人格，去「学习资料」页选资料创建
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 主体 */}
      <div className="flex-1 overflow-hidden flex">
        <div className="flex-1 flex flex-col overflow-hidden">
          {!activePerson ? (
            /* 空态：还没有任何人物 */
            <div className="flex-1 flex flex-col items-center justify-center px-6 text-center">
              <div className="w-16 h-16 bg-gradient-to-br from-indigo-500 to-indigo-600 rounded-full flex items-center justify-center mb-4">
                <Users className="w-8 h-8 text-white" />
              </div>
              <h3 className="text-base font-semibold text-gray-800 mb-2">先添加一个人</h3>
              <p className="text-sm text-gray-500 max-w-xs leading-relaxed mb-5">
                每个 tab 对应一个人。添加之后，你可以跟他/她单独聊，
                TA 的性格画像和关系进度会随着聊天和分析慢慢积累。
              </p>
              <button
                onClick={() => setShowNewPerson(true)}
                className="px-5 py-2.5 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white rounded-xl text-sm font-medium"
              >
                添加人物
              </button>
              {!token && (
                <p className="text-[11px] text-amber-600 mt-4">未登录，数据对所有人可见；登录后只属于你</p>
              )}
            </div>
          ) : (
            <>
              {/* 消息区 */}
              <div className="flex-1 overflow-y-auto p-4 space-y-3">
                {/* P0-6 冷启动引导：未建档时提示（建立后自动消失） */}
                {token && selfLoaded && !selfEstablished && (
                  <Link
                    to="/self"
                    className="block bg-gradient-to-r from-violet-50 to-indigo-50 border border-indigo-100 rounded-2xl px-3.5 py-3 hover:border-indigo-200 transition-colors"
                  >
                    <div className="flex items-start gap-2.5">
                      <div className="w-8 h-8 bg-violet-100 rounded-lg flex items-center justify-center flex-shrink-0">
                        <GraduationCap className="w-4 h-4 text-violet-600" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-medium text-gray-800">
                          先建立「我的人设」
                        </p>
                        <p className="text-[11px] text-gray-500 leading-relaxed mt-0.5">
                          设置之后，话术候选会用你自己的口吻（导师仍保持导师风格），并遵守你设定的底线。
                        </p>
                      </div>
                      <ChevronDown className="w-3.5 h-3.5 text-indigo-400 -rotate-90 flex-shrink-0 mt-1" />
                    </div>
                  </Link>
                )}

                {messages.length === 0 && (
                  <div className="text-center py-12 px-4">
                    <Avatar person={activePerson} size="lg" />
                    <h3 className="text-sm font-semibold text-gray-800 mt-3 mb-1">
                      和 {activePerson.name} 的对话
                    </h3>
                    <p className="text-xs text-gray-500 max-w-xs mx-auto leading-relaxed">
                      说说你们之间发生了什么，或者发一张聊天截图让我看看。
                    </p>
                  </div>
                )}

                {messages.map((m, i) => (
                  <Bubble
                    key={m.localId || `${m.role}-${i}-${m.createdAt ?? ''}`}
                    msg={m}
                    person={activePerson}
                  />
                ))}

                {sending && (
                  <div className="flex gap-2 justify-start">
                    <Avatar person={activePerson} size="sm" />
                    <div className="flex-1 max-w-[88%]">
                      <ThinkingPanel steps={steps} />
                    </div>
                  </div>
                )}

                {error && (
                  <div className="flex gap-2 bg-red-50 rounded-xl px-3 py-2">
                    <AlertCircle className="w-4 h-4 text-red-500 flex-shrink-0 mt-0.5" />
                    <div className="flex-1">
                      <p className="text-xs text-red-700">{error}</p>
                      <button onClick={clearError} className="text-[11px] text-red-400 mt-1 underline">知道了</button>
                    </div>
                  </div>
                )}

                <div ref={messagesEndRef} />
              </div>

              {/* 输入区 */}
              <div className="bg-white border-t p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] flex-shrink-0 chat-input-fix">
                {/* 复盘联动：按当前所选思路（人格 / 默认九术）给出的指引条，点击可带进本轮思路 */}
                {reviewGuide && guideMatchesCurrent && (
                  <button
                    onClick={() => {
                      const g = reviewGuide;
                      const srcLabel = g.source === 'persona' ? `按人格「${g.sourceName}」` : '九术';
                      const line = `【最近复盘 · ${srcLabel}思路】` +
                        (g.source === 'persona'
                          ? `${g.headline}${g.problemPoints?.length ? '；问题点：' + g.problemPoints.map(p => `${p.point} → ${p.fix}`).join('；') : ''}`
                          : `当前在「${g.currentLevel}」；` +
                            (g.retreatTo ? `建议回退到「${g.retreatTo}」：${g.retreatHint || g.nextStep}` : `下一步：${g.nextStep}`) +
                            (g.tactics.length ? `（依据：${g.tactics.join('、')}）` : ''));
                      setThought(line);
                      setShowThought(true);
                    }}
                    className="mb-2 w-full text-left bg-indigo-50/70 rounded-xl p-2.5 border border-indigo-100 flex items-start gap-2"
                    title="点击把这条指引带进「补充思路」"
                  >
                    <Lightbulb className="w-4 h-4 text-indigo-500 flex-shrink-0 mt-0.5" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-[11px] text-indigo-700 font-medium">
                        最近复盘 · {reviewGuide.source === 'persona' ? `人格「${reviewGuide.sourceName}」思路` : '九术思路'}
                      </span>
                      <span className="block text-[11px] text-indigo-600 leading-relaxed">
                        {reviewGuide.headline}
                      </span>
                      {reviewGuide.retreatTo && (
                        <span className="inline-flex items-center gap-1 mt-1 text-[10px] text-rose-600">
                          <RotateCcw className="w-3 h-3" /> 建议回退到「{reviewGuide.retreatTo}」
                        </span>
                      )}
                      {reviewGuide.problemPoints && reviewGuide.problemPoints.length > 0 && (
                        <span className="block mt-1 text-[10px] text-indigo-500 leading-relaxed">
                          问题点：{reviewGuide.problemPoints.map(p => p.point).join('；')}
                        </span>
                      )}
                    </span>
                    <ArrowRight className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0 mt-0.5" />
                  </button>
                )}
                {/* 上次复盘用的思路 ≠ 当前所选思路：提示去看或重跑 */}
                {reviewGuide && !guideMatchesCurrent && (
                  <p className="mb-2 text-[10px] text-gray-400 leading-relaxed">
                    上次复盘用的是「{reviewGuide.source === 'persona' ? reviewGuide.sourceName : '九术'}」思路，
                    当前选的是「{activePersona ? activePersona.name : '默认九术'}」；去「详情」里用当前思路重新复盘即可看到对应指引。
                  </p>
                )}

                {/* P1-1「添加思路」：可选的前提输入，折叠在输入区上方 */}
                {showThought ? (
                  <div className="mb-2 bg-violet-50/70 rounded-xl p-2.5 border border-violet-100">
                    <div className="flex items-center justify-between mb-1.5">
                      <p className="text-[11px] text-violet-700 font-medium">
                        补充思路（可选）
                      </p>
                      <button
                        onClick={() => { setShowThought(false); setThought(''); }}
                        className="text-gray-400 hover:text-gray-600"
                        title="收起并清空"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                    <textarea
                      value={thought}
                      onChange={e => setThought(e.target.value)}
                      placeholder="例如：她说过周六要加班 / 我想先确认她到底有没有兴趣 / 我不想再加码了"
                      rows={2}
                      maxLength={300}
                      className="w-full bg-white rounded-lg px-2.5 py-2 text-xs resize-none focus:outline-none focus:ring-1 focus:ring-violet-300"
                    />
                    <p className="text-[10px] text-violet-500 mt-1">
                      {thought.trim()
                        ? `已填写 ${thought.trim().length} 字 · 建议会围绕它生成`
                        : '写下你的实际情况或想法，建议会更贴合'}
                    </p>
                  </div>
                ) : (
                  <button
                    onClick={() => setShowThought(true)}
                    className="mb-2 text-[11px] text-violet-600 hover:text-violet-700 flex items-center gap-1"
                  >
                    <Plus className="w-3 h-3" />
                    添加思路（可选）
                    {thought.trim() && (
                      <span className="text-violet-400">· 已填写</span>
                    )}
                  </button>
                )}

                {imagePreviews.length > 0 && (
                  <div className="mb-2">
                    <div className="flex gap-1.5 overflow-x-auto pb-1">
                      {imagePreviews.map((src, i) => (
                        <div key={i} className="relative flex-shrink-0">
                          <img src={src} alt={`预览 ${i + 1}`} className="h-20 w-20 object-cover rounded-lg" />
                          <button
                            onClick={() => removeImageAt(i)}
                            className="absolute -top-1.5 -right-1.5 p-0.5 bg-red-500 text-white rounded-full"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                    <p className="text-[10px] text-indigo-600 mt-1">
                      已选 {imagePreviews.length} 张 · 发送后将自动分析这段聊天
                    </p>
                  </div>
                )}
                <div className="flex items-end gap-2">
                  <input
                    type="file"
                    ref={fileInputRef}
                    accept="image/*"
                    multiple
                    onChange={handleImageSelect}
                    className="hidden"
                  />
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    className="p-2.5 bg-gray-100 hover:bg-gray-200 rounded-full text-gray-600 flex-shrink-0"
                    title="发送截图（可多选）"
                  >
                    <ImageIcon className="w-5 h-5" />
                  </button>
                  <textarea
                    value={input}
                    onChange={e => setInput(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        void handleSend();
                      }
                    }}
                    placeholder={`跟 ${activePerson.name} 有关的事…（发图则自动分析）`}
                    className="flex-1 bg-gray-100 rounded-2xl px-4 py-2.5 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-indigo-300 max-h-32"
                    rows={1}
                  />
                  <button
                    onClick={() => void handleSend()}
                    disabled={(!input.trim() && selectedImages.length === 0) || sending}
                    className="p-2.5 bg-gradient-to-r from-indigo-600 to-indigo-700 rounded-full text-white disabled:opacity-40 flex-shrink-0"
                  >
                    {sending ? <Loader2 className="w-5 h-5 animate-spin" /> : <Send className="w-5 h-5" />}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>

        {/* 画像侧栏（桌面常驻 / 移动端浮层） */}
        {showProfile && activePerson && (
          <>
            <div className="absolute inset-0 bg-black/20 z-10 md:hidden" onClick={() => setShowProfile(false)} />
            <aside className="absolute md:relative right-0 top-0 bottom-0 w-72 bg-slate-50 border-l z-20 overflow-y-auto p-3 space-y-3">
              <div className="flex items-center justify-between">
                <p className="text-xs font-medium text-gray-500">人物画像</p>
                <button onClick={() => setShowProfile(false)} className="text-gray-400 md:hidden">
                  <X className="w-4 h-4" />
                </button>
              </div>
              <ProfileCard person={activePerson} onEdit={() => setEditPerson(activePerson)} />
              <button
                onClick={() => void handleDeletePerson(activePerson)}
                className="w-full flex items-center justify-center gap-1.5 py-2 text-xs text-red-500 bg-white rounded-xl"
              >
                <Trash2 className="w-3.5 h-3.5" /> 删除此人
              </button>
            </aside>
          </>
        )}
      </div>
      </div>

      {/* 新建人物弹窗 */}
      {showNewPerson && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl w-full max-w-sm p-5 space-y-4">
            <h3 className="font-semibold text-gray-800 flex items-center gap-2">
              <Users className="w-4 h-4 text-indigo-600" /> 添加人物
            </h3>
            <div>
              <label className="text-xs text-gray-600 block mb-1">称呼 *</label>
              <input
                value={newName}
                onChange={e => setNewName(e.target.value)}
                placeholder="如：小雨、公司的李"
                maxLength={20}
                className="w-full bg-gray-100 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
              />
            </div>
            <div>
              <label className="text-xs text-gray-600 block mb-1">备注</label>
              <input
                value={newNote}
                onChange={e => setNewNote(e.target.value)}
                placeholder="怎么认识的、什么关系"
                maxLength={60}
                className="w-full bg-gray-100 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
              />
            </div>

            {/* P1-6：补三笔先验，减少冷启动时的泛化建议（均可跳过） */}
            <div className="border-t border-gray-100 pt-3 space-y-3">
              <p className="text-[11px] text-gray-400">
                以下几项选填 —— 填了能让第一次分析就切中情况
              </p>
              <div>
                <label className="text-xs text-gray-600 block mb-1">怎么认识的</label>
                <input
                  value={newSource}
                  onChange={e => setNewSource(e.target.value)}
                  placeholder="如：朋友介绍 / 公司同事 / 社交软件"
                  maxLength={40}
                  className="w-full bg-gray-100 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
                />
              </div>
              <div>
                <label className="text-xs text-gray-600 block mb-1">见过几次面</label>
                <input
                  type="number"
                  inputMode="numeric"
                  min={0}
                  value={newMeetCount}
                  onChange={e => setNewMeetCount(e.target.value)}
                  placeholder="0 表示只在线上聊过"
                  className="w-full bg-gray-100 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
                />
              </div>
              <div>
                <label className="text-xs text-gray-600 block mb-1">当前目标</label>
                <input
                  value={newGoal}
                  onChange={e => setNewGoal(e.target.value)}
                  placeholder="如：先聊熟 / 约出来 / 确认关系"
                  maxLength={60}
                  className="w-full bg-gray-100 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
                />
              </div>
            </div>

            <div className="flex gap-2 pt-1">
              <button
                onClick={() => {
                  setShowNewPerson(false);
                  setNewName(''); setNewNote('');
                  setNewSource(''); setNewMeetCount(''); setNewGoal('');
                }}
                className="flex-1 py-2.5 bg-gray-100 text-gray-600 rounded-xl text-sm"
              >
                取消
              </button>
              <button
                onClick={() => void handleCreatePerson()}
                disabled={!newName.trim()}
                className="flex-1 py-2.5 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white rounded-xl text-sm disabled:opacity-40"
              >
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 编辑人物 */}
      {editPerson && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl w-full max-w-sm p-5 space-y-4">
            <h3 className="font-semibold text-gray-800">编辑人物</h3>
            <div>
              <label className="text-xs text-gray-600 block mb-1">称呼</label>
              <input
                defaultValue={editPerson.name}
                onChange={e => setEditPerson({ ...editPerson, name: e.target.value })}
                maxLength={20}
                className="w-full bg-gray-100 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
              />
            </div>
            <div>
              <label className="text-xs text-gray-600 block mb-1">备注</label>
              <input
                defaultValue={editPerson.note}
                onChange={e => setEditPerson({ ...editPerson, note: e.target.value })}
                maxLength={60}
                className="w-full bg-gray-100 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
              />
            </div>

            {/* P1-6 建档字段（选填） */}
            <div className="border-t border-gray-100 pt-3 space-y-3">
              <div>
                <label className="text-xs text-gray-600 block mb-1">怎么认识的</label>
                <input
                  defaultValue={editPerson.source}
                  onChange={e => setEditPerson({ ...editPerson, source: e.target.value })}
                  placeholder="如：朋友介绍 / 社交软件"
                  maxLength={40}
                  className="w-full bg-gray-100 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
                />
              </div>
              <div>
                <label className="text-xs text-gray-600 block mb-1">见过几次面</label>
                <input
                  type="number"
                  inputMode="numeric"
                  min={0}
                  defaultValue={editPerson.meetCount ?? ''}
                  onChange={e => setEditPerson({
                    ...editPerson,
                    meetCount: e.target.value === '' ? undefined : Number(e.target.value),
                  })}
                  placeholder="0 表示只在线上"
                  className="w-full bg-gray-100 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
                />
              </div>
              <div>
                <label className="text-xs text-gray-600 block mb-1">当前目标</label>
                <input
                  defaultValue={editPerson.goal}
                  onChange={e => setEditPerson({ ...editPerson, goal: e.target.value })}
                  placeholder="如：先聊熟 / 约出来"
                  maxLength={60}
                  className="w-full bg-gray-100 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
                />
              </div>
            </div>

            <div className="flex gap-2 pt-1">
              <button onClick={() => setEditPerson(null)} className="flex-1 py-2.5 bg-gray-100 text-gray-600 rounded-xl text-sm">
                取消
              </button>
              <button
                onClick={async () => {
                  await updatePerson(editPerson.id, {
                    name: editPerson.name,
                    note: editPerson.note,
                    source: editPerson.source,
                    meetCount: editPerson.meetCount,
                    goal: editPerson.goal,
                  });
                  setEditPerson(null);
                }}
                className="flex-1 py-2.5 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white rounded-xl text-sm"
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
