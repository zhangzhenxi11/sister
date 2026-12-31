/**
 * 复盘面板：上传聊天记录文件 → 四步 SSE 进度 → 统计 + AI 复盘 + 策略建议。
 * 状态挂在 reviewStore（路由切换不丢）。
 */
import { useRef, useState, useEffect, useCallback } from 'react';
import {
  FileText, X, Loader2, Check, Trash2,
  Users, CalendarDays, MessageSquare, Clock, MoonStar, UserPlus,
  Download, Upload, UserRound, ArrowRight, RotateCcw,
} from 'lucide-react';
import { useReviewStore, REVIEW_ACCEPT } from '@/stores/reviewStore';
import { usePersonStore } from '@/stores/personStore';
import { useLearnStore } from '@/stores/learnStore';
import { authFetch } from '@/stores/authStore';
import type { ReviewResult } from '../../api/services/review/types';

const STRATEGY_STYLES: Record<string, { badge: string; bg: string }> = {
  advance: { badge: 'bg-emerald-100 text-emerald-700', bg: 'from-emerald-50 to-teal-50 border-emerald-200' },
  hold: { badge: 'bg-amber-100 text-amber-700', bg: 'from-amber-50 to-yellow-50 border-amber-200' },
  retreat_unload: { badge: 'bg-rose-100 text-rose-700', bg: 'from-rose-50 to-indigo-50 border-rose-200' },
  retreat_freeze: { badge: 'bg-red-100 text-red-700', bg: 'from-red-50 to-rose-50 border-red-200' },
};

interface HistoryItem {
  id: string;
  createdAt: string;
  fileName: string;
  messageCount: number;
  stage: string;
  strategyLabel: string;
  timeStart: string | null;
  timeEnd: string | null;
}

/* ---------------- 结果视图 ---------------- */
function ReviewResultView({ result }: { result: ReviewResult }) {
  const style = STRATEGY_STYLES[result.decision.strategy] || STRATEGY_STYLES.hold;
  const { stats, insight } = result;

  const metrics = [
    { icon: MessageSquare, label: '总消息', value: `${stats.totalMessages}` },
    { icon: CalendarDays, label: '跨度', value: stats.days ? `${stats.days} 天` : '—' },
    { icon: Users, label: '日均', value: stats.avgPerDay ? `${stats.avgPerDay} 条` : '—' },
    { icon: Clock, label: '活跃时段', value: stats.topHour !== null ? `${stats.topHour} 点` : '—' },
    { icon: MoonStar, label: '最长沉默', value: stats.longestSilenceDays ? `${stats.longestSilenceDays} 天` : '—' },
    { icon: UserPlus, label: '发起人', value: stats.initiators[0]?.name ?? '—' },
  ];

  return (
    <div className="space-y-4">
      {/* 降级提示 */}
      {result.metadata.mock && (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4">
          <p className="text-xs font-medium text-amber-800">大模型部分环节不可用（已降级）</p>
          <p className="text-[11px] text-amber-700 mt-1 leading-relaxed">
            降级环节：{result.metadata.degradedSteps.join('、') || 'AI 复盘'}。
            全量统计为本地真实计算，不受影响。
          </p>
        </div>
      )}

      {/* 策略横幅 */}
      <div className={`rounded-2xl border bg-gradient-to-br p-5 ${style.bg}`}>
        <div className="flex items-center justify-between mb-2">
          <span className={`text-xs font-medium px-2.5 py-1 rounded-full ${style.badge}`}>
            {result.decision.strategyLabel}
          </span>
          <span className="text-[10px] text-gray-400">规则 {result.decision.ruleId}</span>
        </div>
        <p className="text-sm text-gray-800 font-medium">{result.decision.action}</p>
        {result.decision.reason.length > 0 && (
          <p className="text-[11px] text-gray-500 mt-2">{result.decision.reason.join('；')}</p>
        )}
      </div>

      {/* 思路指引：按所选思路（默认九术 / 人格）给出的「走到哪一步 / 问题点定位」 */}
      {result.decision.tacticGuide && (
        <div className="bg-white rounded-2xl shadow-lg p-4">
          {result.decision.tacticGuide.source === 'persona' ? (
            <>
              <h3 className="font-semibold text-gray-800 text-sm mb-2 flex items-center gap-1.5">
                <ArrowRight className="w-4 h-4 text-indigo-500" />
                按人格「{result.decision.tacticGuide.sourceName}」的思路定位问题点
              </h3>
              <p className="text-xs text-gray-700 leading-relaxed">{result.decision.tacticGuide.headline}</p>
              {result.decision.tacticGuide.problemPoints && result.decision.tacticGuide.problemPoints.length > 0 ? (
                <ul className="mt-3 space-y-2.5">
                  {result.decision.tacticGuide.problemPoints.map((p, i) => (
                    <li key={i} className="bg-gray-50 rounded-xl p-3">
                      <p className="text-xs font-medium text-gray-800 leading-relaxed">{i + 1}. {p.point}</p>
                      {p.basis && (
                        <p className="text-[11px] text-indigo-600 mt-1 leading-relaxed">依据：{p.basis}</p>
                      )}
                      {p.fix && (
                        <p className="text-[11px] text-emerald-700 mt-1 leading-relaxed">怎么改：{p.fix}</p>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-[11px] text-gray-400 mt-2">按这套思路没发现需要修正的问题点。</p>
              )}
            </>
          ) : (
            <>
              <h3 className="font-semibold text-gray-800 text-sm mb-2 flex items-center gap-1.5">
                <ArrowRight className="w-4 h-4 text-indigo-500" /> 九术走到了哪一步
                <span className="text-[10px] text-gray-400 font-normal">（默认思路）</span>
              </h3>
              <p className="text-xs text-gray-700 leading-relaxed">{result.decision.tacticGuide.headline}</p>
              <div className="mt-3 flex items-center gap-2 flex-wrap text-[11px]">
                <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700">
                  当前：{result.decision.tacticGuide.currentLevel}
                </span>
                {result.decision.tacticGuide.retreatTo ? (
                  <span className="px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 flex items-center gap-1">
                    <RotateCcw className="w-3 h-3" /> 回退到：{result.decision.tacticGuide.retreatTo}
                  </span>
                ) : (
                  <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700">
                    下一步：{result.decision.tacticGuide.nextStep.replace(/^推进到/, '').replace(/^「|」$/g, '')}
                  </span>
                )}
              </div>
              {result.decision.tacticGuide.retreatHint && (
                <p className="text-[11px] text-rose-600 mt-2 leading-relaxed">{result.decision.tacticGuide.retreatHint}</p>
              )}
              {result.decision.tacticGuide.tactics.length > 0 && (
                <p className="text-[10px] text-gray-400 mt-2">
                  依据操作：{result.decision.tacticGuide.tactics.join('、')}
                </p>
              )}
            </>
          )}
        </div>
      )}

      {/* 全量统计 */}
      <div className="bg-white rounded-2xl shadow-lg p-4">
        <h3 className="font-semibold text-gray-800 mb-3 text-sm">
          全量统计
          <span className="text-[10px] text-gray-400 font-normal ml-2">
            {result.source.fileName} · 采样 {result.source.sampledCount}/{result.source.messageCount} 条用于 AI 复盘
          </span>
        </h3>
        <div className="grid grid-cols-3 gap-2">
          {metrics.map(m => (
            <div key={m.label} className="bg-gray-50 rounded-xl p-2.5 text-center">
              <m.icon className="w-4 h-4 text-indigo-400 mx-auto mb-1" />
              <p className="text-sm font-semibold text-gray-800">{m.value}</p>
              <p className="text-[10px] text-gray-400">{m.label}</p>
            </div>
          ))}
        </div>
        {stats.speakers.length > 0 && (
          <div className="mt-3 space-y-1.5">
            {stats.speakers.slice(0, 3).map(s => (
              <div key={s.name} className="flex items-center gap-2">
                <span className="text-xs text-gray-600 w-16 truncate">{s.name}</span>
                <div className="flex-1 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-indigo-400 rounded-full"
                    style={{ width: `${Math.round(s.ratio * 100)}%` }}
                  />
                </div>
                <span className="text-[10px] text-gray-400 w-10 text-right">{Math.round(s.ratio * 100)}%</span>
              </div>
            ))}
          </div>
        )}
        {stats.timeStart && (
          <p className="text-[10px] text-gray-400 mt-3 text-center">
            {stats.timeStart} ~ {stats.timeEnd}
          </p>
        )}
      </div>

      {/* AI 复盘 */}
      <div className="bg-white rounded-2xl shadow-lg p-4 space-y-3">
        <h3 className="font-semibold text-gray-800 text-sm">AI 复盘</h3>
        <p className="text-xs text-gray-700 leading-relaxed">{insight.summary}</p>
        <div className="bg-indigo-50 rounded-xl p-3">
          <p className="text-[11px] text-indigo-700"><span className="font-medium">关系走向：</span>{insight.trajectory}</p>
        </div>
        <div className="bg-gray-50 rounded-xl p-3">
          <p className="text-[11px] text-gray-600"><span className="font-medium">对方态度：</span>{insight.rivalAttitude}</p>
          <p className="text-[10px] text-gray-400 mt-1">IOI {insight.ioiScore}/5 · IOD {insight.iodScore}/5 · 阶段「{insight.stage}」</p>
        </div>
        {insight.keyMoments.length > 0 && (
          <div>
            <p className="text-xs font-medium text-gray-700 mb-1.5">关键节点</p>
            <ul className="space-y-1">
              {insight.keyMoments.map((k, i) => (
                <li key={i} className="text-[11px] text-gray-600 flex gap-1.5">
                  <span className="text-indigo-400 flex-shrink-0">·</span>{k}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {/* 行动建议 */}
      {insight.advice.length > 0 && (
        <div className="bg-white rounded-2xl shadow-lg p-4">
          <h3 className="font-semibold text-gray-800 text-sm mb-2.5">行动建议</h3>
          <ul className="space-y-2">
            {insight.advice.map((a, i) => (
              <li key={i} className="flex gap-2.5 text-xs text-gray-700">
                <span className="w-5 h-5 rounded-full bg-indigo-100 text-indigo-600 flex items-center justify-center text-[10px] font-medium flex-shrink-0">
                  {i + 1}
                </span>
                <span className="leading-relaxed">{a}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/* ---------------- 主面板 ---------------- */
export default function ReviewPanel({ fixedPersonId }: { fixedPersonId?: string }) {
  const { file, steps, running, result, portraitLink, error, setFile, clearFile, runReview, setResult } = useReviewStore();
  const { persons, activePersonId, load: loadPersons } = usePersonStore();
  const { personas, loadPersonas } = useLearnStore();
  /**
   * 复盘按哪套思路：'' = 默认九术；否则是人格 id。
   * 2026-12-31 修：默认沿用 Chat 当前选的人格（localStorage 同一个 key），
   * 此前写死 '' —— 用户在 Chat 选了最新人格，来复盘却仍按九术跑。
   */
  const [personaId, setPersonaId] = useState<string>(() => {
    try {
      const saved = localStorage.getItem('guanlan-chat-thought') || '';
      return saved && saved !== 'jiushu' ? saved : '';
    } catch { return ''; }
  });
  const [personId, setPersonId] = useState<string>(fixedPersonId ?? '');
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [importMsg, setImportMsg] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const importRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void loadPersons();
  }, [loadPersons]);

  useEffect(() => {
    void loadPersonas();
  }, [loadPersonas]);

  // 人格列表加载后：①默认选中项失效则回 ''（明确九术，不发送无效 id）；
  // ②本设备从未选过思路时，跟随账号在「多模态学习」里启用的人格
  useEffect(() => {
    if (personas.length === 0) return;
    if (personaId) {
      if (!personas.some(p => p.id === personaId)) setPersonaId('');
      return;
    }
    let stored: string | null = null;
    try { stored = localStorage.getItem('guanlan-chat-thought'); } catch { /* 忽略 */ }
    if (!stored) {
      const active = personas.find(p => p.isActive);
      if (active) setPersonaId(active.id);
    }
  }, [personaId, personas]);

  useEffect(() => {
    if (fixedPersonId) {
      setPersonId(fixedPersonId);
      return;
    }
    if (activePersonId && !personId) setPersonId(activePersonId);
  }, [activePersonId, personId, fixedPersonId]);

  const loadHistory = useCallback(async () => {
    try {
      const url = fixedPersonId ? `/api/review?personId=${fixedPersonId}` : '/api/review';
      const res = await authFetch(url);
      const json = await res.json();
      if (json.success) setHistory(json.data.slice(0, 10));
    } catch { /* 忽略 */ }
  }, [fixedPersonId]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory, result]);

  const openHistory = async (id: string) => {
    try {
      const res = await authFetch(`/api/review/${id}`);
      const json = await res.json();
      if (json.success) {
        setResult(json.data as ReviewResult);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    } catch { /* 忽略 */ }
  };

  const removeHistory = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await authFetch(`/api/review/${id}`, { method: 'DELETE' });
      loadHistory();
    } catch { /* 忽略 */ }
  };

  /** 导出复盘 JSON（当前人物范围；无人物则导出全部） */
  const handleExport = async () => {
    try {
      const q = fixedPersonId ? `?personId=${fixedPersonId}` : '';
      const res = await authFetch(`/api/review/export${q}`);
      if (!res.ok) throw new Error('导出失败');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const cd = res.headers.get('Content-Disposition') || '';
      const m = /filename="([^"]+)"/.exec(cd);
      a.download = m ? m[1] : `guanlan-reviews-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setImportMsg('导出失败，请稍后重试');
    }
  };

  /** 导入复盘 JSON（幂等：已存在的 id 跳过） */
  const handleImport = async (f: File) => {
    setImportMsg('');
    try {
      const text = await f.text();
      let body: unknown;
      try { body = JSON.parse(text); } catch { throw new Error('文件不是合法 JSON'); }
      const res = await authFetch('/api/review/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await res.json();
      if (!j.success) throw new Error(j.error || '导入失败');
      const { added, skipped, invalid } = j.data as { added: number; skipped: number; invalid: string[] };
      setImportMsg(`已导入 ${added} 条${skipped ? `，跳过 ${skipped} 条（已存在）` : ''}${invalid?.length ? `，${invalid.length} 条格式不对` : ''}`);
      loadHistory();
    } catch (e) {
      setImportMsg(e instanceof Error ? e.message : '导入失败');
    }
  };

  return (
    <div className="space-y-4">
      {/* 上传卡片 */}
      <div className="bg-white rounded-2xl p-5 shadow-lg">
        <input
          ref={fileRef}
          type="file"
          accept={REVIEW_ACCEPT}
          className="hidden"
          onChange={e => {
            const f = e.target.files?.[0];
            if (f) setFile(f);
            e.target.value = '';
          }}
        />
        {file ? (
          <div className="flex items-center gap-3 bg-gray-50 rounded-xl p-3">
            <FileText className="w-8 h-8 text-indigo-400 flex-shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="text-sm text-gray-800 truncate">{file.name}</p>
              <p className="text-[10px] text-gray-400">{(file.size / 1024 / 1024).toFixed(2)} MB</p>
            </div>
            <button onClick={clearFile} className="p-1.5 text-gray-400 hover:text-gray-600">
              <X className="w-4 h-4" />
            </button>
          </div>
        ) : (
          <button
            onClick={() => fileRef.current?.click()}
            className="w-full border-2 border-dashed border-indigo-200 rounded-xl py-8 flex flex-col items-center gap-2 text-indigo-400"
          >
            <FileText className="w-9 h-9" />
            <span className="text-sm">选择聊天记录文件</span>
            <span className="text-[11px] text-gray-400">MemoTrace 导出的 HTML / DOCX / XLSX / TXT / MD</span>
          </button>
        )}

        {/* 归档到人物（嵌入人物详情页时锁定，不显示选择器） */}
        {!fixedPersonId && persons.length > 0 && (
          <div className="mt-3 flex items-center gap-2">
            <span className="text-[11px] text-gray-500 whitespace-nowrap">归档到</span>
            <select
              value={personId}
              onChange={e => setPersonId(e.target.value)}
              className="flex-1 bg-gray-100 rounded-lg px-2.5 py-1.5 text-xs text-gray-700 focus:outline-none"
            >
              <option value="">不归档（匿名复盘）</option>
              {persons.map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </div>
        )}

        {error && <p className="text-xs text-red-500 mt-3">{error}</p>}

        {running && (
          <div className="mt-4 bg-gray-50 rounded-xl p-3 space-y-2">
            {steps.map(s => (
              <div key={s.step} className="flex items-center gap-2">
                {s.status === 'running' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-500 flex-shrink-0" />
                ) : (
                  <Check className="w-3.5 h-3.5 text-emerald-500 flex-shrink-0" />
                )}
                <span className={`text-xs ${s.status === 'done' ? 'text-gray-400' : 'text-gray-700'}`}>
                  {s.name}{s.detail ? `（${s.detail}）` : ''}
                </span>
              </div>
            ))}
          </div>
        )}

        {/* 按哪套思路复盘：默认九术流水线，或选一个人格（按它的观点定位问题点） */}
        <div className="mt-3 flex items-center gap-2">
          <span className="text-[11px] text-gray-500 whitespace-nowrap">按思路</span>
          <select
            value={personaId}
            onChange={e => setPersonaId(e.target.value)}
            className="flex-1 bg-gray-100 rounded-lg px-2.5 py-1.5 text-xs text-gray-700 focus:outline-none"
          >
            <option value="">默认 · 九术流水线</option>
            {personas.map(p => (
              <option key={p.id} value={p.id}>人格：{p.name}</option>
            ))}
          </select>
        </div>

        <button
          onClick={() => runReview(personId || undefined, personaId || null)}
          disabled={!file || running}
          className="mt-4 w-full py-3 rounded-xl bg-gradient-to-r from-indigo-600 to-indigo-700 text-white font-medium disabled:opacity-40 flex items-center justify-center gap-2"
        >
          {running && <Loader2 className="w-4 h-4 animate-spin" />}
          开始复盘
        </button>
      </div>

      {/* 导入 / 导出复盘（JSON 备份、换机迁移） */}
      <div className="flex items-center gap-2">
        <input
          ref={importRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={e => {
            const f = e.target.files?.[0];
            if (f) void handleImport(f);
            e.target.value = '';
          }}
        />
        <button
          onClick={() => importRef.current?.click()}
          className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white shadow-sm text-[11px] text-gray-600"
        >
          <Upload className="w-3.5 h-3.5" /> 导入复盘
        </button>
        <button
          onClick={() => void handleExport()}
          className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white shadow-sm text-[11px] text-gray-600"
        >
          <Download className="w-3.5 h-3.5" /> 导出复盘
        </button>
        {importMsg && <span className="text-[11px] text-gray-500">{importMsg}</span>}
      </div>

      {/* 复盘完成后的画像联动结果 */}
      {result && portraitLink && (
        <div className={`rounded-2xl border p-4 ${
          portraitLink.error
            ? 'border-amber-200 bg-amber-50'
            : 'border-emerald-200 bg-emerald-50'
        }`}>
          <p className="flex items-center gap-1.5 text-xs font-medium text-emerald-800">
            <UserRound className="w-4 h-4" />
            已同步刻画 TA 的画像
          </p>
          {portraitLink.error ? (
            <p className="text-[11px] text-amber-700 mt-1">画像刻画没成功（{portraitLink.error}），复盘结果不受影响。可在「画像」里手动重新生成。</p>
          ) : (
            <p className="text-[11px] text-emerald-700 mt-1 leading-relaxed">
              从本次聊天记录提取到对方 {portraitLink.rivalTurnCount} 条发言，生成了 {portraitLink.items} 条画像候选
              {portraitLink.mock ? '（降级数据）' : ''}。去人物详情的「TA 的画像」里逐条确认后生效。
            </p>
          )}
        </div>
      )}

      {/* 结果 */}
      {result && <ReviewResultView result={result} />}

      {/* 历史 */}
      {history.length > 0 && !result && (
        <div className="bg-white rounded-2xl p-5 shadow-lg">
          <h3 className="font-semibold text-gray-800 mb-3 text-sm">
            {fixedPersonId ? 'TA 的复盘历史' : '历史复盘'}
          </h3>
          <div className="space-y-2">
            {history.map(h => (
              <div
                key={h.id}
                onClick={() => openHistory(h.id)}
                className="w-full flex items-center justify-between bg-gray-50 rounded-xl px-3 py-2.5 cursor-pointer"
              >
                <div className="min-w-0">
                  <p className="text-xs text-gray-700 truncate">{h.fileName}</p>
                  <p className="text-[10px] text-gray-400">
                    {h.timeStart ? `${h.timeStart} ~ ${h.timeEnd} · ` : ''}{h.messageCount} 条 · {new Date(h.createdAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                  </p>
                </div>
                <div className="flex items-center gap-2 flex-shrink-0">
                  <span className="text-xs text-indigo-600">{h.strategyLabel}</span>
                  <button onClick={(e) => removeHistory(h.id, e)} className="p-1 text-gray-300 hover:text-red-400">
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
