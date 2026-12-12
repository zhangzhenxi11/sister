/**
 * 规则实验室 /rules
 *
 * 让「策略决策」从改 YAML 盲猜变成可视化验证：
 * - 调参台：拖动事实值 → 实时看命中的规则、决策、逐条评估轨迹；
 * - 覆盖率体检：找出只能落到默认规则的盲区；
 * - 决策分布：压力测试任意规模的事实网格，看各规则接管比例。
 *
 * 说明：调试台调用的是与生产分析完全相同的 decideStrategy / evaluateAll，
 * 所见即真实行为，不存在"演示逻辑"与"线上逻辑"两套代码。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowLeft, FlaskConical, Loader2, Check, X, AlertTriangle,
  RefreshCw, Activity, ChevronDown, ChevronRight, ShieldCheck,
} from 'lucide-react';
import {
  simulateRules, fetchCoverage,
  STAGE_OPTIONS, DEFENSE_OPTIONS,
  type RuleFacts, type SimulateResult, type CoverageReport, type RuleTrace,
} from '@/lib/rulesLab';

/* ---------------- 策略配色（与 Analyze 页保持一致） ---------------- */
const STRATEGY_STYLES: Record<string, { badge: string; bg: string; accent: string }> = {
  advance: { badge: 'bg-emerald-100 text-emerald-700', bg: 'from-emerald-50 to-teal-50 border-emerald-200', accent: 'text-emerald-600' },
  hold: { badge: 'bg-amber-100 text-amber-700', bg: 'from-amber-50 to-yellow-50 border-amber-200', accent: 'text-amber-600' },
  retreat_unload: { badge: 'bg-rose-100 text-rose-700', bg: 'from-rose-50 to-indigo-50 border-rose-200', accent: 'text-rose-600' },
  retreat_freeze: { badge: 'bg-red-100 text-red-700', bg: 'from-red-50 to-rose-50 border-red-200', accent: 'text-red-600' },
};

/* ---------------- 滑块控件 ---------------- */
function Slider({
  label, value, min, max, onChange, hint,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
  hint?: string;
}) {
  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <label className="text-xs text-gray-600">
          {label}
          {hint && <span className="text-[10px] text-gray-400 ml-1">{hint}</span>}
        </label>
        <span className="text-xs font-mono font-semibold text-indigo-700 tabular-nums min-w-[2.5rem] text-right">
          {value}
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={1}
        value={value}
        onChange={e => onChange(Number(e.target.value))}
        className="w-full h-1.5 bg-gray-200 rounded-full appearance-none cursor-pointer accent-indigo-600"
      />
    </div>
  );
}

/* ---------------- 规则轨迹行 ---------------- */
function TraceRow({ trace, isWinner }: { trace: RuleTrace; isWinner: boolean }) {
  const [open, setOpen] = useState(false);
  const hasConditions = trace.conditions.length > 0;

  return (
    <div
      className={`rounded-xl border transition-colors ${
        isWinner
          ? 'border-emerald-300 bg-emerald-50/70'
          : trace.passed
            ? 'border-gray-200 bg-gray-50/70'
            : 'border-gray-100 bg-white'
      }`}
    >
      <button
        onClick={() => hasConditions && setOpen(o => !o)}
        className="w-full flex items-center gap-2 px-3 py-2 text-left"
      >
        {trace.passed ? (
          <Check className={`w-3.5 h-3.5 flex-shrink-0 ${isWinner ? 'text-emerald-600' : 'text-gray-400'}`} />
        ) : (
          <X className="w-3.5 h-3.5 text-gray-300 flex-shrink-0" />
        )}
        <span className={`text-xs font-mono flex-1 truncate ${trace.passed ? 'text-gray-800' : 'text-gray-400'}`}>
          {trace.id}
        </span>
        {isWinner && (
          <span className="text-[10px] bg-emerald-600 text-white px-1.5 py-0.5 rounded-full flex-shrink-0">
            已命中
          </span>
        )}
        <span className="text-[10px] text-gray-400 flex-shrink-0">p{trace.priority}</span>
        {hasConditions && (
          open
            ? <ChevronDown className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
            : <ChevronRight className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
        )}
      </button>

      {open && hasConditions && (
        <div className="px-3 pb-2.5 space-y-1">
          {trace.conditions.map((c, i) => (
            <div key={i} className="flex items-start gap-1.5 text-[11px]">
              <span className={c.passed ? 'text-emerald-500' : 'text-rose-400'}>
                {c.passed ? '✓' : '✗'}
              </span>
              <span className="font-mono text-gray-500">
                {c.fact}
                <span className="text-gray-400"> = </span>
                <span className={c.passed ? 'text-gray-700' : 'text-rose-600'}>
                  {String(c.actual)}
                </span>
                <span className="text-gray-400"> {c.op} </span>
                <span className="text-gray-600">{JSON.stringify(c.expected)}</span>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------------- 主页面 ---------------- */
export default function RulesLab() {
  // 可调事实值
  const [facts, setFacts] = useState<RuleFacts>({
    netScore: 0,
    ioiScore: 0,
    iodScore: 0,
    iodStreak: 0,
    stage: '破冰',
    defenseLevel: 'medium',
  });

  const [sim, setSim] = useState<SimulateResult | null>(null);
  const [simLoading, setSimLoading] = useState(false);
  const [simError, setSimError] = useState('');

  const [coverage, setCoverage] = useState<CoverageReport | null>(null);
  const [covLoading, setCovLoading] = useState(false);
  const [covError, setCovError] = useState('');

  // 请求竞态保护：只有最后一次请求的结果才写入（拖动滑块会连续触发）
  const seqRef = useRef(0);

  const runSimulate = useCallback(async (input: RuleFacts) => {
    const seq = ++seqRef.current;
    setSimLoading(true);
    setSimError('');
    try {
      const data = await simulateRules(input);
      if (seq === seqRef.current) setSim(data);
    } catch (e) {
      if (seq === seqRef.current) setSimError(e instanceof Error ? e.message : '仿真失败');
    } finally {
      if (seq === seqRef.current) setSimLoading(false);
    }
  }, []);

  const loadCoverage = useCallback(async () => {
    setCovLoading(true);
    setCovError('');
    try {
      setCoverage(await fetchCoverage());
    } catch (e) {
      setCovError(e instanceof Error ? e.message : '覆盖率分析失败');
    } finally {
      setCovLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCoverage();
  }, [loadCoverage]);

  // 事实值变化 → 防抖后重新仿真（80ms，拖动时保持跟手）
  useEffect(() => {
    const timer = setTimeout(() => void runSimulate(facts), 80);
    return () => clearTimeout(timer);
  }, [facts, runSimulate]);

  const patch = (p: Partial<RuleFacts>) => setFacts(f => ({ ...f, ...p }));

  /** 净评分与 IOI/IOD 联动：保持 netScore = ioiScore - iodScore 的语义一致 */
  const setNet = (net: number) => {
    const ioi = Math.max(0, net);
    const iod = Math.max(0, -net);
    patch({ netScore: net, ioiScore: ioi, iodScore: iod });
  };

  const decision = sim?.decision;
  const style = decision ? STRATEGY_STYLES[decision.strategy] || STRATEGY_STYLES.hold : STRATEGY_STYLES.hold;

  /** 排序：命中优先 → 未命中但"差一条"的次之 → 其余 */
  const sortedTraces = useMemo(() => {
    if (!sim) return [];
    return [...sim.traces].sort((a, b) => {
      if (a.passed !== b.passed) return a.passed ? -1 : 1;
      if (a.priority !== b.priority) return b.priority - a.priority;
      return 0;
    });
  }, [sim]);

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-100 to-slate-50">
      <div className="max-w-md mx-auto px-4 py-6 pb-28">
        {/* 头部 */}
        <div className="flex items-center justify-between mb-5">
          <Link to="/" className="p-2 -ml-2 text-gray-500">
            <ArrowLeft className="w-5 h-5" />
          </Link>
          <h1 className="text-lg font-bold text-gray-800 flex items-center gap-2">
            <FlaskConical className="w-5 h-5 text-indigo-600" />
            规则实验室
          </h1>
          <div className="w-9" />
        </div>

        {/* 调参台 */}
        <div className="bg-white rounded-2xl p-5 shadow-lg mb-4 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-gray-800">调参台</h2>
            {simLoading && <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-500" />}
          </div>
          <p className="text-[11px] text-gray-400 -mt-2 leading-relaxed">
            拖动下面的值，实时看规则引擎会怎么判。与真实分析使用同一套引擎。
          </p>

          <Slider
            label="净评分"
            hint="(IOI − IOD)"
            value={facts.netScore}
            min={-8}
            max={12}
            onChange={setNet}
          />
          <Slider
            label="连续 IOD 轮数"
            hint="≥3 触发冷冻"
            value={facts.iodStreak}
            min={0}
            max={6}
            onChange={v => patch({ iodStreak: v })}
          />

          <div>
            <label className="text-xs text-gray-600 block mb-1.5">关系阶段</label>
            <div className="grid grid-cols-3 gap-1.5">
              {STAGE_OPTIONS.map(s => (
                <button
                  key={s}
                  onClick={() => patch({ stage: s })}
                  className={`text-xs py-1.5 rounded-lg transition-colors ${
                    facts.stage === s
                      ? 'bg-indigo-600 text-white'
                      : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                  }`}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="text-xs text-gray-600 block mb-1.5">对方防御等级</label>
            <div className="grid grid-cols-3 gap-1.5">
              {DEFENSE_OPTIONS.map(d => (
                <button
                  key={d.value}
                  onClick={() => patch({ defenseLevel: d.value })}
                  className={`text-xs py-1.5 rounded-lg transition-colors ${
                    facts.defenseLevel === d.value
                      ? 'bg-indigo-600 text-white'
                      : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                  }`}
                >
                  {d.label}
                </button>
              ))}
            </div>
          </div>

          {simError && <p className="text-xs text-red-500">{simError}</p>}
        </div>

        {/* 决策结果 */}
        {decision && (
          <div className={`rounded-2xl border bg-gradient-to-br p-5 mb-4 ${style.bg}`}>
            <div className="flex items-center justify-between mb-2">
              <span className={`text-xs font-medium px-2.5 py-1 rounded-full ${style.badge}`}>
                {decision.strategyLabel}
              </span>
              <span className="text-[10px] text-gray-500 font-mono">{decision.ruleId}</span>
            </div>
            <p className="text-gray-800 font-medium text-sm">{decision.action}</p>
            {decision.tactics.length > 0 && (
              <div className="flex flex-wrap gap-1 mt-2">
                {decision.tactics.map(t => (
                  <span key={t} className="text-[10px] bg-white/70 text-gray-600 px-2 py-0.5 rounded-full">
                    {t}
                  </span>
                ))}
              </div>
            )}
            {decision.requireCitation && (
              <p className={`text-[11px] mt-2 ${style.accent}`}>
                该策略要求话术强制引用九术条目
              </p>
            )}
            <div className="mt-3 pt-2.5 border-t border-black/5 space-y-0.5">
              <p className="text-[10px] text-gray-400 mb-1">命中依据</p>
              {decision.reason.map((r, i) => (
                <p key={i} className="text-[11px] text-gray-600 font-mono">· {r}</p>
              ))}
            </div>
          </div>
        )}

        {/* 逐条评估轨迹 */}
        {sim && sortedTraces.length > 0 && (
          <div className="bg-white rounded-2xl p-5 shadow-lg mb-4">
            <div className="flex items-center justify-between mb-3">
              <h2 className="font-semibold text-gray-800">规则评估轨迹</h2>
              <span className="text-[10px] text-gray-400">
                {sim.traces.filter(t => t.passed).length}/{sim.traces.length} 通过
              </span>
            </div>
            <div className="space-y-1.5">
              {sortedTraces.map(t => (
                <TraceRow key={t.id} trace={t} isWinner={t.id === sim.firstMatchId} />
              ))}
            </div>
            <p className="text-[10px] text-gray-400 mt-3 leading-relaxed">
              点击任一规则可展开逐条条件对比。命中即返回——排在前面且通过的规则优先。
            </p>
          </div>
        )}

        {/* 覆盖率体检 */}
        <div className="bg-white rounded-2xl p-5 shadow-lg mb-4">
          <div className="flex items-center justify-between mb-3">
            <h2 className="font-semibold text-gray-800 flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-indigo-600" />
              规则覆盖率
            </h2>
            <button
              onClick={() => void loadCoverage()}
              disabled={covLoading}
              className="text-gray-400 hover:text-indigo-600 disabled:opacity-40 p-1"
              title="重新体检"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${covLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          {covError && <p className="text-xs text-red-500">{covError}</p>}

          {coverage && (
            <>
              <div className="grid grid-cols-3 gap-2 mb-3">
                <div className="bg-gray-50 rounded-xl p-2.5 text-center">
                  <p className="text-lg font-bold text-gray-800 tabular-nums">{coverage.total}</p>
                  <p className="text-[10px] text-gray-400">采样组合</p>
                </div>
                <div className="bg-emerald-50 rounded-xl p-2.5 text-center">
                  <p className="text-lg font-bold text-emerald-600 tabular-nums">{coverage.covered}</p>
                  <p className="text-[10px] text-emerald-500">规则覆盖</p>
                </div>
                <div className={`rounded-xl p-2.5 text-center ${coverage.realGapCount > 0 ? 'bg-amber-50' : 'bg-gray-50'}`}>
                  <p className={`text-lg font-bold tabular-nums ${coverage.realGapCount > 0 ? 'text-amber-600' : 'text-gray-400'}`}>
                    {coverage.realGapCount}
                  </p>
                  <p className="text-[10px] text-amber-500">真实缺口</p>
                </div>
              </div>

              {coverage.realGapCount > 0 ? (
                <div className="flex gap-2 bg-amber-50 rounded-xl px-3 py-2 mb-3">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-500 flex-shrink-0 mt-0.5" />
                  <p className="text-[11px] text-amber-700 leading-relaxed">
                    有 {coverage.realGapCount} 组已出现信号（净评分非零或已有连续 IOD）却没有具体规则接管，
                    全由默认「观察」兜底。这些是 rules.yaml 真正需要补的地方。
                  </p>
                </div>
              ) : (
                <div className="flex gap-2 bg-emerald-50 rounded-xl px-3 py-2 mb-3">
                  <Check className="w-3.5 h-3.5 text-emerald-500 flex-shrink-0 mt-0.5" />
                  <p className="text-[11px] text-emerald-700 leading-relaxed">
                    所有已出现信号的组合都有具体规则接管，不存在策略盲区。
                  </p>
                </div>
              )}

              <p className="text-[11px] text-gray-500 mb-1.5">
                另有 {coverage.benignFallback} 组为「无信号」场景，由默认观察兜底是合理的
                （双方均未释放 IOI/IOD，此时本就该蓄能而非表态）。
              </p>

              {/* 策略分布：发现某类策略垄断 */}
              <p className="text-[11px] text-gray-500 mt-3 mb-1.5 flex items-center gap-1">
                <Activity className="w-3 h-3" /> 策略大类分布
              </p>
              <div className="flex gap-1.5 mb-1">
                {coverage.byStrategy.map(s => {
                  const pct = coverage.total > 0 ? (s.hits / coverage.total) * 100 : 0;
                  const cls = STRATEGY_STYLES[s.strategy]?.badge || 'bg-gray-100 text-gray-600';
                  return (
                    <div key={s.strategy} className={`flex-1 rounded-lg px-1.5 py-1 text-center ${cls}`}>
                      <p className="text-[11px] font-semibold tabular-nums">{Math.round(pct)}%</p>
                      <p className="text-[9px] opacity-80 truncate">
                        {s.strategy === 'advance' ? '进攻' : s.strategy === 'hold' ? '观察'
                          : s.strategy === 'retreat_unload' ? '卸防' : '冷冻'}
                      </p>
                    </div>
                  );
                })}
              </div>

              {/* 各规则接管分布 */}
              <p className="text-[11px] text-gray-500 mb-1.5 flex items-center gap-1">
                <Activity className="w-3 h-3" /> 各规则接管样本数
              </p>
              <div className="space-y-1">
                {coverage.byRule.map(r => {
                  const pct = coverage.total > 0 ? (r.hits / coverage.total) * 100 : 0;
                  const isDefault = r.priority <= 0;
                  return (
                    <div key={r.ruleId} className="flex items-center gap-2">
                      <span className={`text-[10px] font-mono w-28 truncate ${isDefault ? 'text-gray-400' : 'text-gray-600'}`}>
                        {r.ruleId}
                      </span>
                      <div className="flex-1 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                        <div
                          className={`h-full rounded-full ${isDefault ? 'bg-gray-300' : 'bg-indigo-500'}`}
                          style={{ width: `${Math.max(pct, 1)}%` }}
                        />
                      </div>
                      <span className="text-[10px] text-gray-400 tabular-nums w-9 text-right">
                        {r.hits}
                      </span>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>

        <p className="text-center text-[10px] text-gray-400 mt-4 leading-relaxed">
          规则配置位于 api/data/rules.yaml<br />
          设 RULES_HOT_RELOAD=true 可改完即生效，无需重启
        </p>
      </div>
    </div>
  );
}
