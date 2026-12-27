/**
 * /admin —— 运营后台（管理员专用）
 *
 * 入口：/admin（不在首页/BottomNav 里露出，只有知道路径的管理员能进）。
 * 鉴权：管理员口令 → admin token（与用户登录态完全独立，存 sessionStorage，
 * 关掉标签页即失效）。
 *
 * 能力：
 *   - 看总览：总用户 / 今日活跃 / 今日用量
 *   - 看使用者列表：昵称、账号、最近登录、今日用量、资料数、状态
 *   - 禁用 / 解禁（带原因）—— 禁用后对方立即无法登录、已登录的 token 也立即失效
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowLeft, ShieldCheck, ShieldAlert, Users, Activity, Search,
  Ban, CheckCircle2, RefreshCw, LogOut, KeyRound, Loader2, Trash2,
} from 'lucide-react';

const ADMIN_TOKEN_KEY = 'guanlan-admin-token';

interface AdminUser {
  id: string;
  nickname: string;
  account: string;
  createdAt: string;
  lastLoginAt: string;
  status: 'active' | 'disabled';
  disabledAt: string | null;
  disabledReason: string;
  counts: {
    materials: number;
    conversations: number;
    analyses: number;
    reviews: number;
    personas: number;
    personasShared: number;
  };
  usage: { today: number; limit: number; total: number };
}

interface Overview {
  totalUsers: number;
  disabledUsers: number;
  activeToday: number;
  usageToday: number;
  dailyLimit: number;
}

function getToken(): string {
  try { return sessionStorage.getItem(ADMIN_TOKEN_KEY) || ''; } catch { return ''; }
}
function setToken(t: string): void {
  try { sessionStorage.setItem(ADMIN_TOKEN_KEY, t); } catch { /* 忽略 */ }
}
function clearToken(): void {
  try { sessionStorage.removeItem(ADMIN_TOKEN_KEY); } catch { /* 忽略 */ }
}

async function adminFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = getToken();
  const headers = new Headers(init.headers);
  // 与用户端一致：走 x-auth-token（沙箱网关会覆盖 Authorization）
  if (token) headers.set('x-auth-token', `Bearer ${token}`);
  if (init.body) headers.set('Content-Type', 'application/json');
  return fetch(`/api/admin${path}`, { ...init, headers });
}

export default function Admin() {
  const [token, setTokenState] = useState(getToken());
  const [passcode, setPasscode] = useState('');
  const [loginError, setLoginError] = useState('');
  const [busy, setBusy] = useState(false);

  const [overview, setOverview] = useState<Overview | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [actionMsg, setActionMsg] = useState('');
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  /** 删除确认（二次确认：填删/点确认后才真删） */
  const [deleteId, setDeleteId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!getToken()) return;
    setLoading(true);
    setError('');
    try {
      const [oRes, uRes] = await Promise.all([
        adminFetch('/overview'),
        adminFetch(`/users?q=${encodeURIComponent(q)}`),
      ]);
      const o = await oRes.json();
      const u = await uRes.json();
      if (oRes.status === 403 || uRes.status === 403) {
        clearToken();
        setTokenState('');
        setLoginError('管理员登录已失效，请重新登录');
        return;
      }
      if (o.success) setOverview(o.data);
      if (u.success) setUsers(u.data);
    } catch {
      setError('加载失败，请检查网络');
    } finally {
      setLoading(false);
    }
  }, [q]);

  useEffect(() => {
    if (token) void load();
  }, [token, load]);

  const handleLogin = async () => {
    if (!passcode.trim() || busy) return;
    setBusy(true);
    setLoginError('');
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: passcode.trim() }),
      });
      const j = await res.json();
      if (!j.success) {
        setLoginError(j.error || '登录失败');
        return;
      }
      setToken(j.data.token);
      setTokenState(j.data.token);
      setPasscode('');
    } catch {
      setLoginError('登录失败，请检查网络');
    } finally {
      setBusy(false);
    }
  };

  const handleDisable = async (u: AdminUser) => {
    setBusy(true);
    setActionMsg('');
    try {
      const res = await adminFetch(`/users/${u.id}/disable`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      });
      const j = await res.json();
      if (j.success) {
        setActionMsg(`已禁用「${u.nickname}」，对方将立即无法使用`);
        setConfirmId(null);
        setReason('');
        void load();
      } else {
        setError(j.error || '操作失败');
      }
    } catch {
      setError('操作失败，请检查网络');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (u: AdminUser) => {
    setBusy(true);
    setActionMsg('');
    try {
      const res = await adminFetch(`/users/${u.id}`, { method: 'DELETE' });
      const j = await res.json();
      if (j.success) {
        setActionMsg(`已删除「${u.nickname}」及其名下数据`);
        setDeleteId(null);
        void load();
      } else {
        setError(j.error || '删除失败');
      }
    } catch {
      setError('删除失败，请检查网络');
    } finally {
      setBusy(false);
    }
  };

  const handleEnable = async (u: AdminUser) => {
    setBusy(true);
    setActionMsg('');
    try {
      const res = await adminFetch(`/users/${u.id}/enable`, { method: 'POST' });
      const j = await res.json();
      if (j.success) {
        setActionMsg(`已解禁「${u.nickname}」`);
        void load();
      } else {
        setError(j.error || '操作失败');
      }
    } catch {
      setError('操作失败，请检查网络');
    } finally {
      setBusy(false);
    }
  };

  /* ---------- 未登录：管理员口令 ---------- */
  if (!token) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-slate-100 to-slate-50 flex items-center justify-center p-4">
        <div className="w-full max-w-sm bg-white rounded-2xl shadow-lg p-6 space-y-4">
          <div className="flex items-center gap-2 text-gray-800">
            <KeyRound className="w-5 h-5 text-slate-700" />
            <h1 className="font-semibold">运营后台</h1>
          </div>
          <p className="text-xs text-gray-400">
            管理员专用入口。输入管理员口令后进入；与用户端登录态完全分离。
          </p>
          <input
            type="password"
            value={passcode}
            onChange={e => setPasscode(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void handleLogin(); }}
            placeholder="管理员口令"
            autoFocus
            className="w-full rounded-xl border border-gray-200 px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-slate-300"
          />
          {loginError && <p className="text-xs text-red-500">{loginError}</p>}
          <button
            onClick={handleLogin}
            disabled={busy || !passcode.trim()}
            className="w-full py-3 rounded-xl bg-slate-800 text-white font-medium disabled:opacity-40 flex items-center justify-center gap-2"
          >
            {busy && <Loader2 className="w-4 h-4 animate-spin" />}
            进入后台
          </button>
          <Link to="/" className="block text-center text-xs text-gray-400 hover:text-indigo-500 pt-1">
            返回首页
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-100 to-slate-50 pb-16">
      <header className="bg-white shadow-sm px-4 py-3 flex items-center gap-3 sticky top-0 z-10">
        <Link to="/" className="p-2 hover:bg-gray-100 rounded-full">
          <ArrowLeft className="w-5 h-5 text-gray-600" />
        </Link>
        <ShieldCheck className="w-5 h-5 text-slate-700" />
        <h1 className="font-semibold text-gray-800 flex-1">运营后台</h1>
        <button onClick={() => void load()} className="p-2 text-gray-500 hover:bg-gray-100 rounded-full" title="刷新">
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
        <button
          onClick={() => { clearToken(); setTokenState(''); setUsers([]); setOverview(null); }}
          className="p-2 text-gray-500 hover:bg-gray-100 rounded-full"
          title="退出后台"
        >
          <LogOut className="w-4 h-4" />
        </button>
      </header>

      <div className="max-w-2xl mx-auto p-3 space-y-3">
        {/* 总览 */}
        {overview && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <StatCard icon={<Users className="w-4 h-4" />} label="使用者" value={overview.totalUsers} />
            <StatCard icon={<Activity className="w-4 h-4" />} label="今日活跃" value={overview.activeToday} />
            <StatCard icon={<Activity className="w-4 h-4" />} label="今日用量" value={overview.usageToday} />
            <StatCard icon={<ShieldAlert className="w-4 h-4" />} label="已禁用" value={overview.disabledUsers} />
          </div>
        )}

        {/* 搜索 */}
        <div className="relative">
          <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            value={q}
            onChange={e => setQ(e.target.value)}
            placeholder="搜索昵称 / 账号"
            className="w-full pl-9 pr-4 py-2.5 bg-white rounded-xl text-sm text-gray-700 shadow-sm border border-gray-100 focus:outline-none focus:ring-2 focus:ring-slate-300"
          />
        </div>

        {actionMsg && (
          <p className="text-xs text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">{actionMsg}</p>
        )}
        {error && <p className="text-xs text-red-500">{error}</p>}

        {users.length === 0 && !loading && (
          <div className="bg-white rounded-2xl shadow-sm p-8 text-center text-sm text-gray-400">
            还没有使用者。等群友用口令登录后，这里会自动出现。
          </div>
        )}

        {users.map(u => (
          <div key={u.id} className="bg-white rounded-2xl shadow-sm p-4">
            <div className="flex items-start gap-3">
              <div className={`w-10 h-10 rounded-full flex items-center justify-center flex-shrink-0 ${
                u.status === 'disabled' ? 'bg-red-100 text-red-500' : 'bg-indigo-100 text-indigo-600'
              }`}>
                {u.status === 'disabled' ? <Ban className="w-5 h-5" /> : <Users className="w-5 h-5" />}
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <h2 className="font-semibold text-gray-800 truncate">{u.nickname}</h2>
                  {u.status === 'disabled' && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-red-100 text-red-600">已禁用</span>
                  )}
                </div>
                <p className="text-xs text-gray-400 mt-0.5">{u.account}</p>
                <p className="text-[11px] text-gray-400 mt-1">
                  最近登录：{u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString('zh-CN') : '—'}
                  {' · '}注册：{new Date(u.createdAt).toLocaleDateString('zh-CN')}
                </p>
                <div className="flex flex-wrap gap-1.5 mt-2 text-[11px]">
                  <Chip>今日 {u.usage.today}/{u.usage.limit}</Chip>
                  <Chip>累计 {u.usage.total}</Chip>
                  <Chip>资料 {u.counts.materials}</Chip>
                  <Chip>会话 {u.counts.conversations}</Chip>
                  <Chip>人格 {u.counts.personas}</Chip>
                  <Chip>分析 {u.counts.analyses}</Chip>
                  <Chip>复盘 {u.counts.reviews}</Chip>
                </div>
                {u.status === 'disabled' && u.disabledReason && (
                  <p className="text-[11px] text-red-500 mt-1">原因：{u.disabledReason}</p>
                )}
              </div>
              <div className="flex flex-col gap-1.5 flex-shrink-0">
                {u.status === 'disabled' ? (
                  <button
                    onClick={() => void handleEnable(u)}
                    disabled={busy}
                    className="px-3 py-1.5 rounded-lg bg-emerald-50 text-emerald-600 text-xs font-medium flex items-center gap-1 disabled:opacity-40"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" /> 解禁
                  </button>
                ) : (
                  <button
                    onClick={() => { setConfirmId(u.id); setReason(''); }}
                    disabled={busy}
                    className="px-3 py-1.5 rounded-lg bg-red-50 text-red-600 text-xs font-medium flex items-center gap-1 disabled:opacity-40"
                  >
                    <Ban className="w-3.5 h-3.5" /> 禁用
                  </button>
                )}
                <button
                  onClick={() => setDeleteId(u.id)}
                  disabled={busy}
                  title="彻底删除该使用者及其数据"
                  className="px-3 py-1.5 rounded-lg bg-gray-50 text-gray-500 text-xs font-medium flex items-center gap-1 disabled:opacity-40"
                >
                  <Trash2 className="w-3.5 h-3.5" /> 删除
                </button>
              </div>
            </div>

            {deleteId === u.id && (
              <div className="mt-3 pt-3 border-t border-gray-100 space-y-2">
                <p className="text-xs text-red-600">
                  确定彻底删除「{u.nickname}」？其名下资料、人格、会话、分析、复盘会一并删除，不可恢复。
                </p>
                <div className="flex gap-2">
                  <button
                    onClick={() => void handleDelete(u)}
                    disabled={busy}
                    className="px-3 py-2 rounded-lg bg-red-600 text-white text-xs font-medium disabled:opacity-50"
                  >
                    {busy ? '删除中…' : '确认删除'}
                  </button>
                  <button
                    onClick={() => setDeleteId(null)}
                    className="px-3 py-2 rounded-lg bg-gray-100 text-gray-600 text-xs"
                  >
                    取消
                  </button>
                </div>
              </div>
            )}

            {confirmId === u.id && (
              <div className="mt-3 pt-3 border-t border-gray-100 space-y-2">
                <p className="text-xs text-gray-500">
                  确定禁用「{u.nickname}」？禁用后对方将无法登录，正在进行的会话也会立即失效。
                </p>
                <input
                  value={reason}
                  onChange={e => setReason(e.target.value)}
                  placeholder="原因（可留空，仅后台可见）"
                  className="w-full px-3 py-2 bg-gray-50 rounded-lg text-xs text-gray-700 focus:outline-none focus:ring-2 focus:ring-red-200"
                />
                <div className="flex gap-2">
                  <button
                    onClick={() => void handleDisable(u)}
                    disabled={busy}
                    className="px-3 py-2 rounded-lg bg-red-600 text-white text-xs font-medium disabled:opacity-50"
                  >
                    {busy ? '处理中…' : '确认禁用'}
                  </button>
                  <button
                    onClick={() => setConfirmId(null)}
                    className="px-3 py-2 rounded-lg bg-gray-100 text-gray-600 text-xs"
                  >
                    取消
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function StatCard({ icon, label, value }: { icon: React.ReactNode; label: string; value: number }) {
  return (
    <div className="bg-white rounded-xl shadow-sm p-3 flex items-center gap-2">
      <div className="w-8 h-8 rounded-lg bg-slate-100 text-slate-600 flex items-center justify-center flex-shrink-0">
        {icon}
      </div>
      <div>
        <p className="text-[10px] text-gray-400 leading-tight">{label}</p>
        <p className="text-lg font-semibold text-gray-800 leading-tight">{value}</p>
      </div>
    </div>
  );
}

function Chip({ children }: { children: React.ReactNode }) {
  return <span className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-500">{children}</span>;
}
