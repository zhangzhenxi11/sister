/**
 * TA 的画像区块（人物详情页）
 *
 * 流程：上传聊天文件 → 生成候选（pending）→ 用户逐条确认/拒绝 →
 * 确认项进入聊天上下文（buildPersonContext 注入）。
 * 每条推断必须附原句证据，可展开核对。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Sparkles, Loader2, ChevronDown, ChevronUp, Check, X, FileUp } from 'lucide-react';
import { getPortraitItems, generatePortrait, resolvePortrait, type PortraitItem } from '@/lib/portrait';

const DIM_ORDER = ['思维逻辑', '心理特征', '三观情感观', '性格', '处世态度'];

const CONFIDENCE_LABEL: Record<string, { text: string; cls: string }> = {
  high: { text: '高置信', cls: 'bg-emerald-50 text-emerald-700' },
  medium: { text: '中置信', cls: 'bg-amber-50 text-amber-700' },
  low: { text: '初步线索', cls: 'bg-gray-100 text-gray-500' },
};

const DIM_COLORS: Record<string, string> = {
  思维逻辑: 'bg-sky-50 text-sky-700',
  心理特征: 'bg-purple-50 text-purple-700',
  三观情感观: 'bg-rose-50 text-rose-700',
  性格: 'bg-indigo-50 text-indigo-700',
  处世态度: 'bg-teal-50 text-teal-700',
};

function ItemCard({
  item,
  onResolve,
  resolving,
}: {
  item: PortraitItem;
  onResolve: (ids: string[], action: 'confirm' | 'reject') => void;
  resolving: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const conf = CONFIDENCE_LABEL[item.confidence] ?? CONFIDENCE_LABEL.low;

  return (
    <div className="border border-gray-100 rounded-xl p-3">
      <div className="flex items-center gap-1.5 mb-1.5">
        <span className={`text-[10px] px-1.5 py-0.5 rounded ${DIM_COLORS[item.dimension] ?? 'bg-gray-100 text-gray-600'}`}>
          {item.dimension}
        </span>
        <span className={`text-[10px] px-1.5 py-0.5 rounded ${conf.cls}`}>{conf.text}</span>
      </div>
      <p className="text-xs text-gray-800 leading-relaxed">{item.content}</p>

      {/* 证据（可展开） */}
      <button
        onClick={() => setExpanded(v => !v)}
        className="flex items-center gap-1 text-[10px] text-indigo-600 mt-1.5"
      >
        {expanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
        {item.evidence.length} 条原句证据
      </button>
      {expanded && (
        <div className="mt-1.5 space-y-1">
          {item.evidence.map((e, i) => (
            <p key={i} className="text-[11px] text-gray-500 bg-gray-50 rounded-lg px-2.5 py-1.5 leading-relaxed">
              “{e}”
            </p>
          ))}
        </div>
      )}

      {item.status === 'pending' && (
        <div className="flex gap-2 mt-2.5">
          <button
            onClick={() => onResolve([item.id], 'confirm')}
            disabled={resolving}
            className="flex-1 py-1.5 rounded-lg bg-emerald-500 text-white text-xs font-medium flex items-center justify-center gap-1 disabled:opacity-40"
          >
            <Check className="w-3.5 h-3.5" /> 准确
          </button>
          <button
            onClick={() => onResolve([item.id], 'reject')}
            disabled={resolving}
            className="flex-1 py-1.5 rounded-lg bg-gray-100 text-gray-600 text-xs font-medium flex items-center justify-center gap-1 disabled:opacity-40"
          >
            <X className="w-3.5 h-3.5" /> 不准确
          </button>
        </div>
      )}
    </div>
  );
}

export default function PortraitSection({ personId, personName }: { personId: string; personName: string }) {
  const [items, setItems] = useState<PortraitItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [error, setError] = useState('');
  const [hint, setHint] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      setItems(await getPortraitItems(personId));
    } catch { /* 忽略 */ } finally {
      setLoading(false);
    }
  }, [personId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleGenerate = async (file: File) => {
    setError('');
    setHint('');
    setGenerating(true);
    try {
      const r = await generatePortrait(personId, file);
      setItems(r.items);
      const pending = r.items.filter(i => i.status === 'pending').length;
      setHint(`从 ${r.rivalTurnCount} 条对方发言中生成 ${pending} 条候选画像，请逐条核对`);
      if (r.mock) setError('大模型降级：当前为演示数据，请检查设置页的 Key 配置后重新生成');
    } catch (e) {
      setError(e instanceof Error ? e.message : '生成失败');
    } finally {
      setGenerating(false);
    }
  };

  const handleResolve = async (ids: string[], action: 'confirm' | 'reject') => {
    setResolving(true);
    try {
      setItems(await resolvePortrait(personId, ids, action));
    } catch { /* 忽略 */ } finally {
      setResolving(false);
    }
  };

  const pending = items.filter(i => i.status === 'pending');
  const confirmed = items.filter(i => i.status === 'confirmed');

  return (
    <div className="bg-white rounded-2xl p-5 shadow-lg mb-4">
      <div className="flex items-center justify-between mb-3">
        <h3 className="font-semibold text-gray-800 text-sm flex items-center gap-1.5">
          <Sparkles className="w-4 h-4 text-indigo-500" />
          TA 的画像
        </h3>
        <button
          onClick={() => fileRef.current?.click()}
          disabled={generating}
          className="text-[11px] text-indigo-600 bg-indigo-50 px-2.5 py-1 rounded-full flex items-center gap-1 disabled:opacity-40"
        >
          {generating ? <Loader2 className="w-3 h-3 animate-spin" /> : <FileUp className="w-3 h-3" />}
          {generating ? '生成中…' : confirmed.length > 0 || pending.length > 0 ? '重新生成' : '上传记录生成'}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".html,.htm,.docx,.xlsx,.xls,.txt,.md,.markdown"
          className="hidden"
          onChange={e => {
            const f = e.target.files?.[0];
            if (f) void handleGenerate(f);
            e.target.value = '';
          }}
        />
      </div>

      {generating && (
        <div className="bg-indigo-50 rounded-xl p-3 mb-3">
          <p className="text-xs text-indigo-700 flex items-center gap-2">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            正在分析「{personName}」的发言：提取 → 五维度采样 → 生成推断（约 30 秒）…
          </p>
        </div>
      )}
      {hint && !generating && <p className="text-[11px] text-emerald-600 mb-3">{hint}</p>}
      {error && <p className="text-[11px] text-red-500 mb-3">{error}</p>}

      {/* 待确认候选 */}
      {pending.length > 0 && (
        <div className="mb-4">
          <div className="flex items-center justify-between mb-2">
            <p className="text-[11px] text-gray-500">待核对（{pending.length} 条，确认后才进入画像）</p>
            <div className="flex gap-2">
              <button
                onClick={() => handleResolve(pending.map(i => i.id), 'confirm')}
                disabled={resolving}
                className="text-[10px] text-emerald-600 disabled:opacity-40"
              >
                全部准确
              </button>
              <button
                onClick={() => handleResolve(pending.map(i => i.id), 'reject')}
                disabled={resolving}
                className="text-[10px] text-gray-400 disabled:opacity-40"
              >
                全部拒绝
              </button>
            </div>
          </div>
          <div className="space-y-2">
            {pending.map(item => (
              <ItemCard key={item.id} item={item} onResolve={handleResolve} resolving={resolving} />
            ))}
          </div>
        </div>
      )}

      {/* 已确认画像（按维度分组） */}
      {confirmed.length > 0 && (
        <div className="space-y-2.5">
          <p className="text-[11px] text-gray-500">已确认的画像（对话时将作为上下文）</p>
          {DIM_ORDER.map(dim => {
            const list = confirmed.filter(i => i.dimension === dim);
            if (list.length === 0) return null;
            return (
              <div key={dim}>
                <p className={`text-[10px] inline-block px-1.5 py-0.5 rounded mb-1 ${DIM_COLORS[dim]}`}>{dim}</p>
                <ul className="space-y-1">
                  {list.map(i => (
                    <li key={i.id} className="text-xs text-gray-700 leading-relaxed flex gap-1.5">
                      <span className="text-indigo-400 flex-shrink-0">·</span>{i.content}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      )}

      {/* 空态 */}
      {!loading && items.length === 0 && !generating && (
        <p className="text-[11px] text-gray-400 bg-gray-50 rounded-lg px-3 py-2.5 leading-relaxed">
          上传与 TA 的聊天记录文件（MemoTrace 导出的 HTML/DOCX/XLSX/TXT），
          从 TA 的真实发言中刻画思维逻辑、心理、三观、性格与处世态度。
          每条推断都会附原句证据，经你确认后才生效。
        </p>
      )}
    </div>
  );
}
