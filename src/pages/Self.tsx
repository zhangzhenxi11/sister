/**
 * 我的人设 · /self
 *
 * 产品中心是"我"：了解自己 → 模仿自己 → 成长自己。
 * 本页是「了解自己」的入口。
 *
 * 三段式布局（参考截图产品，但接上了 Self 数据模型）：
 *   一、我的人设（说话风格）—— 贴语料提取，明示"只看怎么说话，不看内容"
 *   二、我的价值（会什么 / 有什么 / 想成为什么）
 *   三、我的成长（成长轨迹，按六道关卡分组）
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowLeft, Sparkles, MessageSquareQuote, Plus, Trash2, X,
  Loader2, AlertCircle, Check, Layers, Compass, ShieldAlert,
  Image as ImageIcon, FileText, Fingerprint, Pencil, Info,
} from 'lucide-react';
import {
  useSelfStore, VALUE_CATEGORIES, categoryLabel, MBTI_TYPES, MBTI_DIMENSIONS,
  filterCatchphrases,
  type SelfValue, type SelfValueCategory,
} from '@/stores/selfStore';
import { useAuthStore, authFetch, updateMe } from '@/stores/authStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { compressImage, blobToBase64 } from '@/lib/imageCompress';

/** 成长六关（对应 L4 资料的六道关卡） */
const GROWTH_THEMES: Record<string, string> = {
  approval: '求批准 → 我来判断',
  disconnect: '怕断联 → 能承受悬',
  self_proof: '急着自证 → 承受误解',
  rhythm: '控制对方 → 控制自己',
  loss: '怕失去 → 完成断奶',
  definition: '定义权归还自己',
};

/** 兴趣话题选项（2026-12-29 从偏好设置迁入本页） */
const INTEREST_OPTIONS = [
  { value: 'dating_tips', label: '约会技巧' },
  { value: 'communication', label: '沟通技巧' },
  { value: 'emotion_control', label: '情绪管理' },
  { value: 'relationship_maintenance', label: '关系维护' },
  { value: 'self_growth', label: '自我成长' },
];

export default function Self() {
  const { token } = useAuthStore();
  /** 兴趣话题（2026-12-29 从偏好设置迁入）：数据仍走 preferences，登录随账号同步 */
  const { preferences } = useSettingsStore();
  const {
    profile, established, baseline, growthLogs,
    loading, saving, extracting, error,
    load, update, addValue, removeValue, extractStyle, clearStyle, loadGrowth, clearError,
    setExtracting,
  } = useSelfStore();

  const [corpusInput, setCorpusInput] = useState('');
  /** 采集方式：贴文字 / 传截图 / 导入文件 */
  const [mode, setMode] = useState<'text' | 'image' | 'file'>('text');
  /** 文本类文件需要指定本人/对方昵称（用于判定归属，二选一） */
  const [selfNickname, setSelfNickname] = useState('');
  const [rivalNickname, setRivalNickname] = useState('');
  /** 导入结果提示 */
  const [fileHint, setFileHint] = useState('');
  const [imageHint, setImageHint] = useState('');
  const shotRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [showAddValue, setShowAddValue] = useState(false);
  /** MBTI 选择器展开态 */
  const [showMbtiPicker, setShowMbtiPicker] = useState(false);
  const [newCategory, setNewCategory] = useState<SelfValueCategory>('character');
  const [newContent, setNewContent] = useState('');
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const valueInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (token) {
      void load();
      void loadGrowth();
    }
  }, [token, load, loadGrowth]);

  /** 未登录：提示登录（Self 数据需要账号承载） */
  if (!token) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-slate-100 to-slate-50 flex items-center justify-center px-6">
        <div className="text-center">
          <Layers className="w-12 h-12 text-indigo-400 mx-auto mb-4" />
          <h2 className="text-base font-semibold text-gray-800 mb-2">需要登录</h2>
          <p className="text-sm text-gray-500 mb-5 leading-relaxed">
            我的人设属于你自己，<br />登录后才会保存到你的账号。
          </p>
          <Link
            to="/profile"
            className="inline-block px-5 py-2.5 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white rounded-xl text-sm font-medium"
          >
            去登录
          </Link>
        </div>
      </div>
    );
  }

  /** 提交语料，逐行解析（支持换行 / 分号分隔） */
  const handleExtract = async () => {
    const texts = corpusInput
      .split(/\n|;|；/)
      .map(t => t.trim())
      .filter(t => t.length > 0);
    if (texts.length === 0) return;

    const r = await extractStyle(texts);
    if (r.ok) {
      setCorpusInput('');
    }
  };

  const handleAddValue = async () => {
    if (!newContent.trim()) return;
    const ok = await addValue({ category: newCategory, content: newContent.trim() });
    if (ok) {
      setNewContent('');
      setShowAddValue(false);
    }
  };

  /**
   * 传截图：压缩后送后端识别，复用分析流水线的说话人区分能力。
   */
  const handleImages = async (files: File[]) => {
    setImageHint('');
    setExtracting(true);
    try {
      const images: string[] = [];
      for (const f of files.slice(0, 9)) {
        try {
          const compressed = await compressImage(f);
          images.push(`data:image/jpeg;base64,${await blobToBase64(compressed)}`);
        } catch {
          console.error('图片压缩失败:', f.name);
        }
      }
      if (images.length === 0) {
        setImageHint('图片读取失败，请重试');
        return;
      }

      const res = await authFetch('/api/self/style/extract-from-images', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ images }),
      });
      const json = await res.json();
      if (!json?.success) {
        setImageHint(json?.error || '识别失败');
        return;
      }
      const d = json.data;
      setImageHint(
        `识别到 ${d.totalCount} 条消息，其中你的发言 ${d.userCount} 条已收录` +
        (d.fused ? '，风格已更新' : ''),
      );
      await load();
    } catch (e) {
      setImageHint(e instanceof Error ? e.message : '识别失败');
    } finally {
      setExtracting(false);
    }
  };

  /**
   * 导入聊天记录文件：multipart 直传后端解析。
   * 支持 MemoTrace 导出的 HTML / DOCX / XLSX / TXT / MD / CSV。
   * HTML 与 DOCX 自带"我方"判定（is_send / 表格布局），无需昵称。
   */
  const handleFile = async (file: File) => {
    setFileHint('');
    if (file.size > 50 * 1024 * 1024) {
      setFileHint('文件过大（上限 50MB）');
      return;
    }

    setExtracting(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      if (selfNickname.trim()) {
        fd.append('selfNickname', selfNickname.trim());
      }
      if (rivalNickname.trim()) {
        fd.append('rivalNickname', rivalNickname.trim());
      }
      const res = await authFetch('/api/self/style/import-upload', {
        method: 'POST',
        body: fd,
      });
      const json = await res.json();
      if (!json?.success) {
        setFileHint(json?.error || '解析失败');
        return;
      }
      const d = json.data;
      const fmtLabel: Record<string, string> = {
        'memotrace-html': 'MemoTrace HTML',
        'memotrace-docx': 'MemoTrace DOCX',
        'memotrace-xlsx': 'MemoTrace XLSX',
        'memotrace-txt': 'MemoTrace TXT',
        'memotrace-csv': 'MemoTrace CSV',
        'wechat-csv': '微信留痕 CSV',
        'wechat-forward': '微信合并转发文本',
        'generic-txt': '通用文本',
        'timestamped-txt': '带时间戳文本',
        unknown: '未知格式（按通用文本解析）',
      };
      setFileHint(
        `识别为「${fmtLabel[d.format] ?? d.format}」：共 ${d.totalCount} 条消息，` +
        `你的发言 ${d.userCount} 条已收录` +
        (d.unknownCount > 0 ? `，${d.unknownCount} 条未能判定归属` : '') +
        (d.fused ? '，风格已更新' : ''),
      );
      await load();
    } catch (e) {
      setFileHint(e instanceof Error ? e.message : '解析失败');
    } finally {
      setExtracting(false);
    }
  };

  /** 按分类分组已填价值 */
  const grouped = useMemo(() => {
    const map = new Map<SelfValueCategory, SelfValue[]>();
    for (const v of profile?.values ?? []) {
      const list = map.get(v.category) ?? [];
      list.push(v);
      map.set(v.category, list);
    }
    return map;
  }, [profile?.values]);

  /** 内核聚合：价值取向取非 boundary/ideal 的条目（与后端 buildSelfContext 口径一致） */
  const coreValues = useMemo(
    () => (profile?.values ?? []).filter(v => v.category !== 'boundary' && v.category !== 'ideal'),
    [profile?.values],
  );
  const idealValues = useMemo(
    () => (profile?.values ?? []).filter(v => v.category === 'ideal'),
    [profile?.values],
  );

  const style = profile?.styleCard ?? null;
  /**
   * 口头禅展示前过滤。
   * 兼容存量数据——旧版本可能已把单字虚词（我/还/都）写入卡片。
   */
  const catchphrases = useMemo(
    () => filterCatchphrases(style?.catchphrases ?? []),
    [style?.catchphrases],
  );

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-100 to-slate-50">
      <header className="bg-white shadow-sm px-4 py-3 flex items-center gap-3 sticky top-0 z-10">
        <Link to="/" className="p-2 hover:bg-gray-100 rounded-full">
          <ArrowLeft className="w-5 h-5 text-gray-600" />
        </Link>
        <h1 className="font-semibold text-gray-800">我的人设</h1>
        {established && (
          <span className="ml-auto text-[10px] bg-emerald-50 text-emerald-600 px-2 py-0.5 rounded-full">
            已建立
          </span>
        )}
      </header>

      <div className="max-w-md mx-auto p-4 space-y-4 pb-24">
        {loading && !profile && (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="w-6 h-6 animate-spin text-indigo-500" />
          </div>
        )}

        {error && (
          <div className="flex gap-2 bg-red-50 rounded-xl px-3 py-2">
            <AlertCircle className="w-4 h-4 text-red-500 flex-shrink-0 mt-0.5" />
            <div className="flex-1">
              <p className="text-xs text-red-700">{error}</p>
              <button onClick={clearError} className="text-[11px] text-red-400 mt-0.5 underline">
                知道了
              </button>
            </div>
          </div>
        )}

        {/* 未建档提示 */}
        {!established && !loading && (
          <div className="bg-amber-50 border border-amber-100 rounded-2xl p-4">
            <p className="text-xs text-amber-800 leading-relaxed">
              还没有建立你的人设。建立之后，AI 给出的建议会用<strong>你自己的口吻</strong>，
              并遵守你设定的底线。
            </p>
            {baseline && (
              <p className="text-[11px] text-amber-600 mt-2">
                当前使用中性基线（{baseline.values.length} 条）：{baseline.values.map(v => v.content).join('、')}
              </p>
            )}
          </div>
        )}

        {/* ==================== 一、说话风格 ==================== */}
        <section className="bg-white rounded-2xl shadow-lg p-4">
          <div className="flex items-center gap-3 mb-3">
            <div className="w-10 h-10 bg-indigo-100 rounded-xl flex items-center justify-center">
              <MessageSquareQuote className="w-5 h-5 text-indigo-600" />
            </div>
            <div className="flex-1">
              <h2 className="font-semibold text-gray-800">我的人设（说话风格）</h2>
              <p className="text-[11px] text-gray-400">
                {style ? `已从 ${style.sampleCount} 条语料提炼` : '让 AI 说话像你'}
              </p>
            </div>
          </div>

          {/* 已提取的风格卡 */}
          {style ? (
            <div className="space-y-2.5 mb-3">
              <p className="text-sm text-gray-800 bg-indigo-50/70 rounded-lg px-3 py-2 leading-relaxed">
                {style.summary}
              </p>

              {catchphrases.length > 0 && (
                <div>
                  <p className="text-[11px] text-gray-500 mb-1">常用口头禅</p>
                  <div className="flex flex-wrap gap-1">
                    {catchphrases.map(c => (
                      <span key={c} className="text-[11px] bg-amber-50 text-amber-700 px-2 py-0.5 rounded-full">
                        {c}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {style.sentencePattern.length > 0 && (
                <div>
                  <p className="text-[11px] text-gray-500 mb-1">句式特征</p>
                  <ul className="space-y-0.5">
                    {style.sentencePattern.map(s => (
                      <li key={s} className="text-[11px] text-gray-600">· {s}</li>
                    ))}
                  </ul>
                </div>
              )}

              {style.punctuationHabits.length > 0 && (
                <p className="text-[11px] text-gray-500 leading-relaxed">
                  <span className="text-gray-400">标点习惯：</span>
                  {style.punctuationHabits.join('；')}
                </p>
              )}

              <p className="text-[11px] text-gray-500">
                <span className="text-gray-400">情绪基调：</span>{style.tone}
              </p>

              <button
                onClick={() => setShowClearConfirm(true)}
                className="text-[11px] text-gray-400 hover:text-red-500 flex items-center gap-1 pt-1"
              >
                <Trash2 className="w-3 h-3" /> 清空语料与风格
              </button>
            </div>
          ) : (
            <p className="text-xs text-gray-500 leading-relaxed mb-3">
              还没设置 —— 下面贴几句你说过的话，我帮你提取。
            </p>
          )}

          {/* 语料输入：三种方式 */}
          <div className="border-t border-gray-100 pt-3">
            {/* 方式切换 */}
            <div className="flex gap-1.5 mb-3 bg-gray-100 p-1 rounded-xl">
              {([
                { key: 'text', label: '贴文字' },
                { key: 'image', label: '传截图' },
                { key: 'file', label: '导入文件' },
              ] as const).map(m => (
                <button
                  key={m.key}
                  onClick={() => setMode(m.key)}
                  className={`flex-1 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                    mode === m.key ? 'bg-white text-indigo-700 shadow-sm' : 'text-gray-500'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>

            <div className="bg-gray-50 rounded-xl p-3 mb-2.5">
              <p className="text-[11px] text-gray-500 leading-relaxed">
                {mode === 'text' && (
                  <>
                    · 从微信里挑你平时怎么说话的，<strong>越随意越好</strong>
                    （带点错别字、语气词反而更准）<br />
                    · <strong>20-50 句能用，50 句以上最像</strong>；一次贴不完就分几次<br />
                    · 每次都会和已有的融合，<strong>越贴越像</strong><br />
                    · ⚠️ 我只看你怎么说话，<strong>不看内容</strong>
                  </>
                )}
                {mode === 'image' && (
                  <>
                    · 传你和 TA 的聊天截图，我会<strong>自己认出哪句是你说的</strong><br />
                    · 可一次传多张（最多 9 张），越清晰越准<br />
                    · ⚠️ 我只看你怎么说话，<strong>不看内容</strong>
                  </>
                )}
                {mode === 'file' && (
                  <>
                    · 支持你自己导出的聊天记录文件：<strong>微信留痕 CSV / TXT / 通用文本</strong><br />
                    · 请用<strong>你自己导出</strong>的文件——我不会读取你的聊天数据库<br />
                    · 只提取<strong>你说的话</strong>，对方的发言不会进入档案
                  </>
                )}
              </p>
            </div>

            {/* 方式一：贴文字 */}
            {mode === 'text' && (
              <>
                <textarea
                  value={corpusInput}
                  onChange={e => setCorpusInput(e.target.value)}
                  placeholder={'在此粘贴你说过的话，每行一句即可\n例如：\n哈哈哈 确实\n在忙 等我一下\nemmm 让我想想'}
                  rows={5}
                  className="w-full bg-gray-100 rounded-xl px-3 py-2.5 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-indigo-300"
                />
                <button
                  onClick={() => void handleExtract()}
                  disabled={extracting || !corpusInput.trim()}
                  className="w-full mt-2 py-2.5 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white rounded-xl text-sm font-medium disabled:opacity-40 flex items-center justify-center gap-1.5"
                >
                  {extracting ? (
                    <><Loader2 className="w-4 h-4 animate-spin" /> 正在提取…</>
                  ) : (
                    <><Sparkles className="w-4 h-4" /> 提取我的说话风格</>
                  )}
                </button>
              </>
            )}

            {/* 方式二：传截图 */}
            {mode === 'image' && (
              <>
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  ref={shotRef}
                  onChange={e => {
                    const files = Array.from(e.target.files || []);
                    if (files.length > 0) void handleImages(files);
                    e.target.value = '';
                  }}
                  className="hidden"
                />
                <button
                  onClick={() => shotRef.current?.click()}
                  disabled={extracting}
                  className="w-full py-2.5 border border-dashed border-indigo-300 rounded-xl text-sm text-indigo-600 hover:bg-indigo-50 disabled:opacity-40 flex items-center justify-center gap-1.5"
                >
                  {extracting ? (
                    <><Loader2 className="w-4 h-4 animate-spin" /> 正在识别…</>
                  ) : (
                    <><ImageIcon className="w-4 h-4" /> 选择聊天截图</>
                  )}
                </button>
                {imageHint && <p className="text-[11px] text-emerald-600 mt-2">{imageHint}</p>}
              </>
            )}

            {/* 方式三：导入文件 */}
            {mode === 'file' && (
              <>
                <input
                  type="file"
                  accept=".html,.htm,.docx,.xlsx,.xls,.txt,.md,.markdown,.csv"
                  ref={fileRef}
                  onChange={e => {
                    const f = e.target.files?.[0];
                    if (f) void handleFile(f);
                    e.target.value = '';
                  }}
                  className="hidden"
                />
                <button
                  onClick={() => fileRef.current?.click()}
                  disabled={extracting}
                  className="w-full py-2.5 border border-dashed border-indigo-300 rounded-xl text-sm text-indigo-600 hover:bg-indigo-50 disabled:opacity-40 flex items-center justify-center gap-1.5"
                >
                  {extracting ? (
                    <><Loader2 className="w-4 h-4 animate-spin" /> 正在解析…</>
                  ) : (
                    <><FileText className="w-4 h-4" /> 选择聊天记录文件</>
                  )}
                </button>

                {/* 昵称（TXT/XLSX 等无"我方"标记的格式：填你或对方任一即可） */}
                <div className="mt-2.5">
                  <label className="text-[11px] text-gray-500 block mb-1">
                    昵称（HTML/DOCX 通常无需填写；其他格式填你<b>或</b>对方任一即可）
                  </label>
                  <div className="flex gap-2">
                    <input
                      value={selfNickname}
                      onChange={e => setSelfNickname(e.target.value)}
                      placeholder="你的昵称"
                      maxLength={24}
                      className="flex-1 bg-gray-100 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
                    />
                    <input
                      value={rivalNickname}
                      onChange={e => setRivalNickname(e.target.value)}
                      placeholder="对方的昵称（如：李xx）"
                      maxLength={24}
                      className="flex-1 bg-gray-100 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
                    />
                  </div>
                </div>
                {fileHint && <p className="text-[11px] text-emerald-600 mt-2">{fileHint}</p>}
              </>
            )}

            <p className="text-[10px] text-gray-400 mt-2 leading-relaxed">
              提示：在「情感顾问」里聊天、发截图分析，你的说话方式也会被自动累积，越用越像。
            </p>
          </div>
        </section>

        {/* ==================== 二、我的内核 ==================== */}
        <section className="bg-white rounded-2xl shadow-lg p-4">
          <div className="flex items-center gap-3 mb-2">
            <div className="w-10 h-10 bg-violet-100 rounded-xl flex items-center justify-center">
              <Fingerprint className="w-5 h-5 text-violet-600" />
            </div>
            <div className="flex-1">
              <h2 className="font-semibold text-gray-800">我的内核</h2>
              <p className="text-[11px] text-gray-400">我是谁、在意什么</p>
            </div>
          </div>

          {/* MBTI */}
          <div className="mb-3">
            <div className="flex items-center gap-1.5 mb-1.5">
              <p className="text-[11px] text-gray-500">人格类型（MBTI）</p>
              {profile?.mbti && profile.mbtiSource === 'inferred' && (
                <span className="text-[10px] bg-amber-50 text-amber-600 px-1.5 py-0.5 rounded">
                  推断·待确认
                </span>
              )}
            </div>
            {showMbtiPicker ? (
              <>
                <div className="grid grid-cols-4 gap-1.5">
                  {MBTI_TYPES.map(t => (
                    <button
                      key={t}
                      onClick={async () => {
                        await update({ mbti: t });
                        setShowMbtiPicker(false);
                      }}
                      className={`py-1.5 rounded-lg text-[11px] font-medium transition-colors ${
                        profile?.mbti === t
                          ? 'bg-violet-600 text-white'
                          : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                      }`}
                    >
                      {t}
                    </button>
                  ))}
                </div>
                <div className="flex gap-2 mt-2">
                  <button
                    onClick={() => setShowMbtiPicker(false)}
                    className="flex-1 py-1.5 bg-gray-100 text-gray-600 rounded-lg text-[11px]"
                  >
                    取消
                  </button>
                  {profile?.mbti && (
                    <button
                      onClick={async () => {
                        await update({ mbti: '' });
                        setShowMbtiPicker(false);
                      }}
                      className="flex-1 py-1.5 bg-gray-100 text-red-500 rounded-lg text-[11px]"
                    >
                      清除
                    </button>
                  )}
                </div>
              </>
            ) : (
              <button
                onClick={() => setShowMbtiPicker(true)}
                className={`w-full py-2 rounded-lg text-xs flex items-center justify-center gap-1.5 transition-colors ${
                  profile?.mbti
                    ? 'bg-violet-50 text-violet-700 font-medium'
                    : 'border border-dashed border-gray-300 text-gray-400 hover:border-violet-300 hover:text-violet-600'
                }`}
              >
                {profile?.mbti ? (
                  <>
                    {profile.mbti}
                    <Pencil className="w-3 h-3 opacity-60" />
                  </>
                ) : (
                  <>
                    <Plus className="w-3.5 h-3.5" /> 填写我的 MBTI
                  </>
                )}
              </button>
            )}
            <p className="text-[10px] text-gray-400 mt-1.5 leading-relaxed">
              {MBTI_DIMENSIONS.map(d => d.desc).join('　')}
            </p>
          </div>

          {/* 内核聚合：复用已有字段，不重复造数据 */}
          <div className="space-y-2 pt-2 border-t border-gray-100">
            <div className="flex gap-2">
              <span className="text-[11px] text-gray-400 w-16 flex-shrink-0">自我定位</span>
              <span className="text-[11px] text-gray-700 flex-1 leading-relaxed">
                {profile?.positioning || <span className="text-gray-300">未填写（可在下方设置）</span>}
              </span>
            </div>
            <div className="flex gap-2">
              <span className="text-[11px] text-gray-400 w-16 flex-shrink-0">情绪基调</span>
              <span className="text-[11px] text-gray-700 flex-1 leading-relaxed">
                {style?.tone || <span className="text-gray-300">待采集</span>}
              </span>
            </div>
            <div className="flex gap-2">
              <span className="text-[11px] text-gray-400 w-16 flex-shrink-0">价值取向</span>
              <span className="text-[11px] text-gray-700 flex-1 leading-relaxed">
                {coreValues.length > 0
                  ? coreValues.map(v => v.content).join(' · ')
                  : <span className="text-gray-300">待采集</span>}
              </span>
            </div>
            <div className="flex gap-2">
              <span className="text-[11px] text-gray-400 w-16 flex-shrink-0">想成为</span>
              <span className="text-[11px] text-gray-700 flex-1 leading-relaxed">
                {idealValues.length > 0
                  ? idealValues.map(v => v.content).join(' · ')
                  : <span className="text-gray-300">待采集</span>}
              </span>
            </div>
          </div>

          <p className="text-[10px] text-violet-500 mt-3 pt-2 border-t border-gray-100 leading-relaxed flex gap-1">
            <Info className="w-3 h-3 flex-shrink-0 mt-0.5" />
            <span>
              内核由上面的说话风格、价值体系与定位共同描绘。
              语料累积足够后，我会尝试推断你的 MBTI 并请你确认。
            </span>
          </p>
        </section>

        {/* ==================== 三、价值体系 ==================== */}
        <section className="bg-white rounded-2xl shadow-lg p-4">
          <div className="flex items-center gap-3 mb-2">
            <div className="w-10 h-10 bg-emerald-100 rounded-xl flex items-center justify-center">
              <Compass className="w-5 h-5 text-emerald-600" />
            </div>
            <div className="flex-1">
              <h2 className="font-semibold text-gray-800">我的价值</h2>
              <p className="text-[11px] text-gray-400">会什么 / 有什么 / 想成为什么</p>
            </div>
          </div>

          <p className="text-[11px] text-gray-500 leading-relaxed mb-3">
            价值不只是"会什么"——外形、事业、能力、性格、生活都算。挑几条<strong>真实有的</strong>写。
          </p>

          {/* 按分类分组展示 */}
          {VALUE_CATEGORIES.map(cat => {
            const list = grouped.get(cat.key) ?? [];
            if (list.length === 0) return null;
            const isBoundary = cat.key === 'boundary';
            const isIdeal = cat.key === 'ideal';
            return (
              <div key={cat.key} className="mb-3">
                <div className="flex items-center gap-1.5 mb-1">
                  <p className="text-[11px] text-gray-500">{cat.label}</p>
                  {isBoundary && (
                    <span className="text-[10px] bg-rose-50 text-rose-600 px-1.5 py-0.5 rounded flex items-center gap-0.5">
                      <ShieldAlert className="w-3 h-3" /> 硬约束
                    </span>
                  )}
                  {isIdeal && (
                    <span className="text-[10px] bg-violet-50 text-violet-600 px-1.5 py-0.5 rounded">
                      方向
                    </span>
                  )}
                </div>
                <div className="space-y-1">
                  {list.map(v => (
                    <div
                      key={v.id}
                      className={`group flex items-start gap-2 rounded-lg px-2.5 py-1.5 ${
                        isBoundary ? 'bg-rose-50/60' : isIdeal ? 'bg-violet-50/60' : 'bg-gray-50'
                      }`}
                    >
                      <span className="text-xs text-gray-700 flex-1 leading-relaxed">{v.content}</span>
                      {v.status === 'pending' && (
                        <span className="text-[10px] text-amber-600 flex-shrink-0 mt-0.5">待确认</span>
                      )}
                      <button
                        onClick={() => void removeValue(v.id)}
                        className="text-gray-300 hover:text-red-500 flex-shrink-0 mt-0.5 opacity-0 group-hover:opacity-100"
                        title="删除"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}

          {/* 添加 */}
          {showAddValue ? (
            <div className="bg-indigo-50/60 rounded-xl p-3 space-y-2.5 mt-2">
              <div>
                <p className="text-[11px] text-gray-600 mb-1.5">选择分类</p>
                <div className="flex flex-wrap gap-1.5">
                  {VALUE_CATEGORIES.map(cat => (
                    <button
                      key={cat.key}
                      onClick={() => setNewCategory(cat.key)}
                      className={`text-[11px] px-2.5 py-1 rounded-full transition-colors ${
                        newCategory === cat.key
                          ? 'bg-indigo-600 text-white'
                          : 'bg-white text-gray-600 hover:bg-gray-100'
                      }`}
                    >
                      {cat.label}
                    </button>
                  ))}
                </div>
                <p className="text-[10px] text-gray-400 mt-1.5">
                  {VALUE_CATEGORIES.find(c => c.key === newCategory)?.hint}
                </p>
              </div>
              <input
                ref={valueInputRef}
                value={newContent}
                onChange={e => setNewContent(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') void handleAddValue();
                }}
                placeholder="例如：情绪稳定，不轻易炸"
                maxLength={100}
                className="w-full bg-white rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
              />
              <div className="flex gap-2">
                <button
                  onClick={() => { setShowAddValue(false); setNewContent(''); }}
                  className="flex-1 py-2 bg-gray-100 text-gray-600 rounded-xl text-sm"
                >
                  取消
                </button>
                <button
                  onClick={() => void handleAddValue()}
                  disabled={saving || !newContent.trim()}
                  className="flex-1 py-2 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white rounded-xl text-sm disabled:opacity-40 flex items-center justify-center gap-1"
                >
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                  添加
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => setShowAddValue(true)}
              className="w-full py-2.5 border border-dashed border-gray-300 rounded-xl text-xs text-gray-500 hover:border-indigo-300 hover:text-indigo-600 flex items-center justify-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" /> 添加一条
            </button>
          )}
        </section>

        {/* ==================== 三、自我定位（可选） ==================== */}
        <section className="bg-white rounded-2xl shadow-lg p-4">
          <h2 className="font-semibold text-gray-800 mb-1 text-sm">自我定位（可选）</h2>
          <p className="text-[11px] text-gray-400 mb-2">一句话描述现在的你，帮助 AI 更准确地理解你</p>
          <input
            defaultValue={profile?.positioning ?? ''}
            onBlur={e => {
              const v = e.target.value.trim();
              if (v !== (profile?.positioning ?? '')) void update({ positioning: v });
            }}
            placeholder="例如：一个在学着好好相处的人"
            maxLength={100}
            className="w-full bg-gray-100 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
          />
        </section>

        {/* ==================== 三·五、兴趣话题（2026-12-29 从偏好设置迁入） ==================== */}
        <section className="bg-white rounded-2xl shadow-lg p-4">
          <div className="flex items-center gap-3 mb-2">
            <div className="w-10 h-10 bg-indigo-100 rounded-xl flex items-center justify-center">
              <Compass className="w-5 h-5 text-indigo-600" />
            </div>
            <h2 className="font-semibold text-gray-800">兴趣话题</h2>
          </div>
          <p className="text-[11px] text-gray-400 mb-3">你关注的方向（可多选）——帮我更贴合你的需要</p>
          <div className="flex flex-wrap gap-2">
            {INTEREST_OPTIONS.map(option => {
              const isSelected = preferences.interests.includes(option.value);
              return (
                <button
                  key={option.value}
                  onClick={() => {
                    const next = isSelected
                      ? preferences.interests.filter(i => i !== option.value)
                      : [...preferences.interests, option.value];
                    useSettingsStore.getState().setPreferences({ interests: next });
                    if (token) {
                      const s = useSettingsStore.getState();
                      void updateMe({
                        preferences: { ...s.preferences, theme: s.theme, interests: next },
                      }).catch(() => {});
                    }
                  }}
                  className={`py-2 px-3 rounded-xl text-sm font-medium transition-colors ${
                    isSelected
                      ? 'bg-indigo-600 text-white'
                      : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </section>

        {/* ==================== 四、成长轨迹 ==================== */}
        {growthLogs.length > 0 && (
          <section className="bg-white rounded-2xl shadow-lg p-4">
            <h2 className="font-semibold text-gray-800 mb-3 text-sm">我的成长</h2>
            <div className="space-y-3">
              {growthLogs.map(log => (
                <div key={log.id} className="border-l-2 border-indigo-100 pl-3">
                  {log.theme && (
                    <span className="text-[10px] bg-indigo-50 text-indigo-600 px-1.5 py-0.5 rounded">
                      {GROWTH_THEMES[log.theme] ?? log.theme}
                    </span>
                  )}
                  <p className="text-xs text-gray-700 leading-relaxed mt-1">{log.insight}</p>
                  {log.valueConflict && (
                    <p className="text-[11px] text-amber-600 leading-relaxed mt-0.5">
                      价值冲突：{log.valueConflict}
                    </p>
                  )}
                  {log.adjustment && (
                    <p className="text-[11px] text-emerald-600 leading-relaxed mt-0.5">
                      调整建议：{log.adjustment}
                    </p>
                  )}
                  <p className="text-[10px] text-gray-400 mt-1">
                    {new Date(log.createdAt).toLocaleDateString('zh-CN')}
                  </p>
                </div>
              ))}
            </div>
          </section>
        )}

        <div className="text-center pt-2">
          <p className="text-[11px] text-gray-400 leading-relaxed">
            TA 会变，但「我」会带到下一段关系里。<br />
            人设越完整，建议越像你自己。
          </p>
        </div>
      </div>

      {/* 清空确认 */}
      {showClearConfirm && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl w-full max-w-sm p-5 space-y-3">
            <h3 className="font-semibold text-gray-800">清空语料与风格？</h3>
            <p className="text-xs text-gray-600 leading-relaxed">
              会删除已累积的语料和提炼出的说话风格卡。<br />
              <strong>你的价值体系不会被删除。</strong>
            </p>
            <div className="flex gap-2 pt-1">
              <button
                onClick={() => setShowClearConfirm(false)}
                className="flex-1 py-2.5 bg-gray-100 text-gray-600 rounded-xl text-sm"
              >
                取消
              </button>
              <button
                onClick={async () => {
                  await clearStyle();
                  setShowClearConfirm(false);
                }}
                className="flex-1 py-2.5 bg-red-500 text-white rounded-xl text-sm"
              >
                确认清空
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
