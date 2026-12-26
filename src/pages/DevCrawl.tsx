/**
 * 开发者专用 · 网页爬取
 *
 * 仅开发者可用（需在 .env 配置 DEV_KEY，并在页面里填同一个 key）。
 * 输入网址 + 浏览器 Cookie → 服务端抓取并提取正文 → 入学习库。
 */
import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, Globe, KeyRound, Loader2, CheckCircle2, AlertCircle, Trash2 } from 'lucide-react';
import { authFetch } from '@/stores/authStore';

const DEV_KEY_STORAGE = 'guanlan-dev-key';
const COOKIE_STORAGE = 'guanlan-crawl-cookie';

interface CrawlResource {
  url: string;
  file: string;
  type: string;
  size: number;
  materialId?: string;
  error?: string;
}

/** 按资源类型给出徽标（PDF / 图片 / 音频 / 视频 / 其他） */
function resourceKindOf(r: { file: string; type?: string }): { label: string; cls: string } {
  const ext = (r.file.split('.').pop() || '').toLowerCase();
  const ct = (r.type || '').toLowerCase();
  if (ext === 'pdf' || ct.includes('pdf')) return { label: 'PDF', cls: 'bg-orange-100 text-orange-700' };
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext) || ct.startsWith('image/')) return { label: '图片', cls: 'bg-green-100 text-green-700' };
  if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac'].includes(ext) || ct.startsWith('audio/')) return { label: '音频', cls: 'bg-blue-100 text-blue-700' };
  if (['mp4', 'mov', 'webm', 'mkv', 'avi'].includes(ext) || ct.startsWith('video/')) return { label: '视频', cls: 'bg-red-100 text-red-700' };
  return { label: '其他', cls: 'bg-gray-100 text-gray-600' };
}

interface CrawlOk {
  material: { id: string; title: string; chunks?: string[]; content?: string };
  deduped?: boolean;
  textLength: number;
  chunkCount?: number;
  /** 是否走了 Chrome 渲染路径 */
  rendered?: boolean;
  /** 页面里发现的资源（如 PDF 电子书）下载结果 */
  resources?: CrawlResource[];
}

/** 读取开发者 key（存本机，不上传服务器） */
function getDevKey(): string {
  try {
    return localStorage.getItem(DEV_KEY_STORAGE) || '';
  } catch {
    return '';
  }
}

export default function DevCrawl() {
  const [devKey, setDevKey] = useState(() => getDevKey());
  const [url, setUrl] = useState('');
  const [cookie, setCookie] = useState(() => {
    try { return localStorage.getItem(COOKIE_STORAGE) || ''; } catch { return ''; }
  });
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CrawlOk | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    try {
      localStorage.setItem(DEV_KEY_STORAGE, devKey);
    } catch { /* 忽略 */ }
  }, [devKey]);

  useEffect(() => {
    try { localStorage.setItem(COOKIE_STORAGE, cookie); } catch { /* 忽略 */ }
  }, [cookie]);

  const handleCrawl = async () => {
    if (!url.trim()) { setError('请填写网址'); return; }
    if (!devKey.trim()) { setError('请填写开发者凭证（DEV_KEY）'); return; }
    try {
      const host = new URL(url.trim()).hostname;
      if (/(^|\.)layfcdn\.com$/i.test(host) && !/(?:^|;\s*)sid=[^;]+/i.test(cookie.replace(/^Cookie\s*:\s*/i, '').trim())) {
        setError('课程平台需要包含 sid 的完整 Cookie，请先粘贴 Cookie 再抓取。');
        return;
      }
    } catch { setError('网址格式不正确'); return; }

    setBusy(true);
    setError('');
    setResult(null);

    try {
      const res = await authFetch('/api/dev/crawl', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-dev-key': devKey.trim(),
        },
        body: JSON.stringify({ url: url.trim(), cookie: cookie.trim(), title: title.trim() }),
      });
      const json = await res.json();
      if (!json.success) {
        setError(json.error || '抓取失败');
        return;
      }
      setResult(json.data as CrawlOk);
    } catch (e) {
      setError(e instanceof Error ? e.message : '网络异常');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-100 to-slate-50">
      <header className="bg-white shadow-sm px-4 py-3 flex items-center gap-3">
        <Link to="/learn" className="p-2 hover:bg-gray-100 rounded-full">
          <ArrowLeft className="w-5 h-5 text-gray-600" />
        </Link>
        <h1 className="font-semibold text-gray-800">开发者 · 网页抓取</h1>
      </header>

      <div className="max-w-md mx-auto p-4 space-y-4">
        <div className="bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 text-[11px] text-amber-700 leading-relaxed">
          仅开发者使用。需服务端 <code className="font-mono">.env</code> 里配置了 <code className="font-mono">DEV_KEY</code>。
          抓取会以你的 Cookie 身份访问目标页面。
        </div>

        <div className="bg-white rounded-2xl shadow-lg p-4 space-y-3">
          <div>
            <label className="flex items-center gap-1.5 text-xs text-gray-600 mb-1">
              <KeyRound className="w-3.5 h-3.5" /> 开发者凭证（DEV_KEY）
            </label>
            <input
              type="password"
              value={devKey}
              onChange={e => setDevKey(e.target.value)}
              placeholder="与服务端 .env 里的 DEV_KEY 一致"
              className="w-full px-4 py-2.5 bg-gray-100 rounded-xl text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-300"
            />
          </div>

          <div>
            <label className="flex items-center gap-1.5 text-xs text-gray-600 mb-1">
              <Globe className="w-3.5 h-3.5" /> 网址（URL）
            </label>
            <input
              type="text"
              value={url}
              onChange={e => setUrl(e.target.value)}
              placeholder="https://..."
              className="w-full px-4 py-2.5 bg-gray-100 rounded-xl text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-300"
            />
          </div>

          <div>
            <label className="text-xs text-gray-600 mb-1 block">Cookie（登录页面必填，会保存在本机供下次使用）</label>
            <textarea
              value={cookie}
              onChange={e => setCookie(e.target.value)}
              placeholder="必须包含 sid=...；从已登录课程页的 Network → Request Headers → Cookie 复制"
              rows={3}
              className="w-full px-4 py-2.5 bg-gray-100 rounded-xl text-xs text-gray-800 resize-none focus:outline-none focus:ring-2 focus:ring-indigo-300 font-mono"
            />
          </div>

          <div>
            <label className="text-xs text-gray-600 mb-1 block">标题（可选，默认取页面 title）</label>
            <input
              type="text"
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder="给这份资料起个名字"
              className="w-full px-4 py-2.5 bg-gray-100 rounded-xl text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-300"
            />
          </div>

          <button
            onClick={() => void handleCrawl()}
            disabled={busy}
            className="w-full py-2.5 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white rounded-xl text-sm font-medium disabled:opacity-50 flex items-center justify-center gap-2"
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Globe className="w-4 h-4" />}
            {busy ? '抓取与提取中…' : '抓取并入库'}
          </button>
        </div>

        {error && (
          <div className="flex gap-2 bg-red-50 rounded-xl px-3 py-2">
            <AlertCircle className="w-4 h-4 text-red-500 flex-shrink-0 mt-0.5" />
            <p className="text-xs text-red-700">{error}</p>
          </div>
        )}

        {result && (
          <div className="bg-white rounded-2xl shadow-lg p-4 space-y-2">
            <div className="flex items-center gap-2 text-emerald-600">
              <CheckCircle2 className="w-4 h-4" />
              <span className="text-sm font-medium">{result.deduped ? '已存在（复用已有资料）' : '抓取成功，已入库'}</span>
            </div>
            <p className="text-xs text-gray-700 font-medium">{result.material.title}</p>
            <div className="flex gap-3 text-[11px] text-gray-500">
              <span>正文 {result.textLength} 字</span>
              <span>分块 {result.chunkCount ?? result.material.chunks?.length ?? 0} 段</span>
              {result.rendered && <span className="text-indigo-500">JS 渲染</span>}
            </div>
            {result.material.content && (
              <div className="relative">
                <pre className="text-[10px] text-gray-500 bg-gray-50 rounded-lg p-2 max-h-40 overflow-auto whitespace-pre-wrap leading-relaxed">
                  {result.material.content.slice(0, 600)}
                  {result.material.content.length > 600 ? '…' : ''}
                </pre>
              </div>
            )}

            {/* 页面里发现的资源（图片/音频/视频/PDF）：已下载到本地并入库 */}
            {result.resources && result.resources.length > 0 && (
              <div className="bg-emerald-50 border border-emerald-100 rounded-lg p-2 space-y-1">
                <p className="text-[11px] font-medium text-emerald-700">
                  发现 {result.resources.length} 个资源（成功下载 {result.resources.filter(r => r.file).length} 个）
                </p>
                {result.resources.map((r, idx) => {
                  const kind = resourceKindOf(r);
                  return (
                    <div key={idx} className="flex items-center justify-between gap-2 text-[10px] text-emerald-700">
                      <span className="flex items-center gap-1 min-w-0">
                        <span className={`px-1 py-0.5 rounded text-[9px] flex-shrink-0 ${kind.cls}`}>{kind.label}</span>
                        <span className="truncate" title={r.error || r.url}>{r.file ? r.file.split(/[\\/]/).pop() : r.url}</span>
                      </span>
                      <span className="flex-shrink-0 text-emerald-600">
                        {r.file ? `${(r.size / 1024).toFixed(0)}KB` : '未下载'}
                        {r.error ? ' · 失败' : r.materialId ? ' · 已入库' : ''}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="flex items-center gap-3">
              <Link
                to="/learn"
                className="text-xs text-indigo-600 hover:underline"
              >
                去学习页查看 →
              </Link>
              {result.material.content && (
                <button
                  onClick={() => {
                    const blob = new Blob([result.material.content || ''], { type: 'text/plain;charset=utf-8' });
                    const a = document.createElement('a');
                    a.href = URL.createObjectURL(blob);
                    a.download = `${result.material.title || 'crawl'}.txt`;
                    a.click();
                    URL.revokeObjectURL(a.href);
                  }}
                  className="text-xs text-emerald-600 hover:underline"
                >
                  下载正文 .txt
                </button>
              )}
            </div>
          </div>
        )}

        <div className="text-[10px] text-gray-400 leading-relaxed px-1">
          支持网页正文、懒加载图片、音频、视频（含 m3u8）、PDF 和 iframe 电子书。
          登录页不会被当成正文入库；Cookie 仅保存在当前浏览器，请勿在公用设备上使用。
        </div>

        {/* 清空本地保存的凭证 */}
        {(devKey || cookie) && (
          <button
            onClick={() => { setDevKey(''); setCookie(''); }}
            className="text-[11px] text-gray-400 flex items-center gap-1 mx-auto"
          >
            <Trash2 className="w-3 h-3" /> 清空本机保存的凭证
          </button>
        )}
      </div>
    </div>
  );
}
