import { useEffect, useState } from 'react';
import { X, Sparkles } from 'lucide-react';

interface ChangelogEntry {
  date: string;
  title: string;
  items: string[];
}

interface VersionData {
  version: string;
  commit: string;
  commitDate: string;
  builtAt: string;
  entries: ChangelogEntry[];
}

/**
 * 版本徽章：首页页脚的小字版本号，点击弹窗显示「这次更新了啥」。
 * 数据源 /version.json（构建期由 scripts/gen-version.mjs 生成，见 changelog.json）。
 */
export default function VersionInfo() {
  const [data, setData] = useState<VersionData | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    fetch('/version.json')
      .then(r => (r.ok ? r.json() : null))
      .then(j => setData(j as VersionData))
      .catch(() => { /* 旧版本没有 version.json，静默不显示 */ });
  }, []);

  if (!data) return null;

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-gray-200 bg-white text-[11px] text-gray-500 hover:border-indigo-300 hover:text-indigo-600 hover:bg-indigo-50 transition-all"
      >
        <Sparkles className="w-3 h-3" />
        {data.version} · 更新日志
      </button>

      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => setOpen(false)}
        >
          <div
            className="bg-white rounded-2xl w-full max-w-sm max-h-[70vh] overflow-y-auto p-5 shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-1">
              <h3 className="font-semibold text-gray-800">版本信息</h3>
              <button
                onClick={() => setOpen(false)}
                className="text-gray-400 hover:text-gray-600"
                aria-label="关闭"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-[11px] text-gray-400 mb-4">
              {data.version} · 构建于 {data.builtAt}
            </p>

            {data.entries.length === 0 && (
              <p className="text-xs text-gray-400">暂无更新记录</p>
            )}
            {data.entries.map((entry, i) => (
              <div key={i} className="mb-4 last:mb-0">
                <p className="text-sm font-medium text-gray-800">
                  <span className="text-indigo-500">{entry.date}</span> · {entry.title}
                </p>
                <ul className="mt-1.5 space-y-1">
                  {entry.items.map((item, j) => (
                    <li key={j} className="text-xs text-gray-600 leading-relaxed pl-3 relative before:content-['·'] before:absolute before:left-0 before:text-indigo-400">
                      {item}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
