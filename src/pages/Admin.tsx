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
  Ban, CheckCircle2, RefreshCw, LogOut, KeyRound, Loader2, Trash2, Crown, Brain, Download,
  Upload, EyeOff,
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
  /** 会员等级（内测期手动开通） */
  membership: 'free' | 'member' | 'super';
  membershipExpiresAt: string | null;
  membershipActive: boolean;
  /** 特色功能（帮我规划）试用额度 */
  planning: { used: number; limit: number; unlimited: boolean };
  /** 审核状态（口令申请制） */
  approvalStatus?: 'pending' | 'approved' | 'rejected';
  appliedAt?: string | null;
  /** 角色（2026-12-30）：owner = 本尊超管（绝对权限） */
  role?: 'owner' | 'user';
  /** 个人口令状态（2026-12-30 方案 A）：是否已自设口令 */
  hasPin?: boolean;
  /** 口令自设时间（争议仲裁用） */
  pinSetAt?: string | null;
}

interface Overview {
  totalUsers: number;
  disabledUsers: number;
  activeToday: number;
  usageToday: number;
  dailyLimit: number;
}

/** 运营参数（后台可改，即时生效） */
interface SettingItem {
  value: number;
  source: 'admin' | 'env' | 'default';
  range: { min: number; max: number };
  label: string;
}
type SettingsMap = Record<'trialDays' | 'dailyLimit' | 'planningQuota', SettingItem>;

/** 待审核申请 */
interface PendingUser {
  id: string;
  nickname: string;
  account: string;
  appliedAt: string;
  createdAt: string;
}

/** 人格摘要（后台人格管理列表用） */
interface PersonaItem {
  id: string;
  name: string;
  description: string;
  /** 共享 = 无 userId（所有人可见） */
  shared: boolean;
  userId: string | null;
  /** 共享副本来源用户（用户推送的共享人格才有） */
  sourceUserId?: string | null;
  /** 归属人昵称（私有=本人；共享=来源人） */
  ownerNickname?: string | null;
  nodeCount: number;
  ruleCount: number;
  createdAt: string;
  updatedAt: string;
  publishedAt?: string | null;
}

const SOURCE_LABEL: Record<SettingItem['source'], string> = {
  admin: '后台设置',
  env: '环境变量',
  default: '默认值',
};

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
  /** 一键备份独立忙碌态（不与其他操作互斥） */
  const [backupBusy, setBackupBusy] = useState(false);

  /**
   * 一键备份（2026-12-30）：打包服务器全部业务数据下载到本地。
   * 含 data/*.json（对话/画像/人格/复盘/用户）+ uploads/（截图库房）。
   * 对冲沙箱单点风险——建议每周备份一次。
   */
  const handleBackup = async () => {
    setBackupBusy(true);
    setActionMsg('');
    setError('');
    try {
      const res = await adminFetch('/backup');
      if (!res.ok) {
        const j = await res.json().catch(() => null);
        throw new Error(j?.error || `备份失败（${res.status}）`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `guanlan-backup-${new Date().toISOString().slice(0, 10)}.tar.gz`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setActionMsg('备份已下载（含全部对话、画像、人格与截图）');
    } catch (e) {
      setError(e instanceof Error ? e.message : '备份失败，请检查网络');
    } finally {
      setBackupBusy(false);
    }
  };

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
  /** 会员设置弹窗：正在编辑的用户 id + 选择的等级 */
  const [memberId, setMemberId] = useState<string | null>(null);
  const [memberLevel, setMemberLevel] = useState<'free' | 'member' | 'super'>('member');
  /** 运营参数配置 */
  const [settings, setSettings] = useState<SettingsMap | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draft, setDraft] = useState<Record<string, string>>({});
  /** 待审核申请列表 */
  const [pending, setPending] = useState<PendingUser[]>([]);
  /** 人格管理：列表 + 导入框内容 + 折叠开关 */
  const [personas, setPersonas] = useState<PersonaItem[]>([]);
  const [personaOpen, setPersonaOpen] = useState(false);
  const [personaJson, setPersonaJson] = useState('');
  const [personaMsg, setPersonaMsg] = useState('');
  const [importing, setImporting] = useState(false);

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

      // 参数配置（独立请求，失败不影响主列表）
      try {
        const sRes = await adminFetch('/settings');
        const s = await sRes.json();
        if (s.success) setSettings(s.data as SettingsMap);
      } catch { /* 忽略 */ }

      // 待审核申请
      try {
        const pRes = await adminFetch('/pending');
        const p = await pRes.json();
        if (p.success) setPending(p.data as PendingUser[]);
      } catch { /* 忽略 */ }

      // 人格列表
      try {
        const peRes = await adminFetch('/personas');
        const pe = await peRes.json();
        if (pe.success) setPersonas(pe.data as PersonaItem[]);
      } catch { /* 忽略 */ }
    } catch {
      setError('加载失败，请检查网络');
    } finally {
      setLoading(false);
    }
  }, [q]);

  useEffect(() => {
    if (token) void load();
  }, [token, load]);

  /** 导出用户运营数据（CSV）。不导出聊天原文/画像/Key，仅运营所需字段。 */
  const handleExportUsers = async () => {
    setActionMsg('');
    setError('');
    try {
      const res = await adminFetch('/export/users.csv');
      if (!res.ok) {
        const j = await res.json().catch(() => ({ error: '导出失败' }));
        setError(j.error || `导出失败（HTTP ${res.status}）`);
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `guanlan-users-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setActionMsg('已导出用户数据（CSV，可用 Excel 打开）');
    } catch {
      setError('导出失败，请检查网络');
    }
  };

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

  /** 设置/取消超管角色（owner = 绝对权限，2026-12-30） */
  const handleSetRole = async (u: AdminUser, role: 'owner' | 'user') => {
    if (role === 'user' && !window.confirm(`取消「${u.nickname}」的超管权限？`)) return;
    setBusy(true);
    setActionMsg('');
    setError('');
    try {
      const res = await adminFetch(`/users/${u.id}/role`, {
        method: 'POST',
        body: JSON.stringify({ role }),
      });
      const j = await res.json();
      if (j.success) {
        setActionMsg(role === 'owner' ? `已设「${u.nickname}」为超管（绝对权限）` : `已取消「${u.nickname}」的超管`);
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

  /**
   * 重置成员个人口令（2026-12-30 方案 A）。
   * 管理员不接触口令明文——重置后成员下次登录重新自设。
   * 场景：成员忘记口令 / 口令疑似泄露 / 占坑争议还原给真人。
   */
  const handleResetPin = async (u: AdminUser) => {
    if (!window.confirm(`重置「${u.nickname}」的个人口令？重置后该成员下次登录需要重新自设。`)) return;
    setBusy(true);
    setActionMsg('');
    setError('');
    try {
      const res = await adminFetch(`/users/${u.id}/pin/reset`, { method: 'POST' });
      const j = await res.json();
      if (j.success) {
        setActionMsg(j.message || `已重置「${u.nickname}」的个人口令`);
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

  /* ---------- 审核（口令申请制） ---------- */
  const handleReview = async (u: PendingUser, action: 'approve' | 'reject') => {
    setBusy(true);
    setActionMsg('');
    setError('');
    try {
      const res = await adminFetch(`/users/${u.id}/${action}`, { method: 'POST' });
      const j = await res.json();
      if (j.success) {
        setActionMsg(action === 'approve' ? `已批准「${u.nickname}」，对方现在可以登录` : `已拒绝「${u.nickname}」`);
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

  /* ---------- 人格管理 ---------- */
  const handleImportPersona = async () => {
    setPersonaMsg('');
    setError('');
    let parsed: unknown;
    try {
      parsed = JSON.parse(personaJson.trim());
    } catch {
      setPersonaMsg('JSON 格式有误，请检查后重试');
      return;
    }
    // 兼容两种形态：直接是人格对象，或 { persona: {...} }
    const persona = (parsed && typeof parsed === 'object' && 'persona' in (parsed as Record<string, unknown>))
      ? (parsed as { persona: unknown; shared?: boolean; overwriteId?: string })
      : { persona: parsed, shared: true };

    setImporting(true);
    try {
      const res = await adminFetch('/personas/import', {
        method: 'POST',
        body: JSON.stringify(persona),
      });
      const j = await res.json();
      if (j.success) {
        setPersonaMsg(j.message || '已导入');
        setPersonaJson('');
        void load();
      } else {
        setPersonaMsg(j.error || '导入失败');
      }
    } catch {
      setPersonaMsg('导入失败，请检查网络');
    } finally {
      setImporting(false);
    }
  };

  const handleDeletePersona = async (p: PersonaItem) => {
    if (!p.shared) {
      if (!window.confirm(`确定删除用户私有的人格「${p.name}」？此操作不可恢复！`)) return;
    }
    setPersonaMsg('');
    setError('');
    try {
      // 私有需显式 force=1（后台绝对权限）
      const res = await adminFetch(`/personas/${p.id}${p.shared ? '' : '?force=1'}`, { method: 'DELETE' });
      const j = await res.json();
      if (j.success) {
        setPersonaMsg(`已删除人格「${p.name}」`);
        void load();
      } else {
        setError(j.error || '删除失败');
      }
    } catch {
      setError('删除失败，请检查网络');
    }
  };

  /**
   * 后台「上架 / 推送」：把任意人格（含用户私有）复制为共享人格（所有用户可见）。
   * 绝对权限，无需审核。
   */
  const handlePublishPersona = async (p: PersonaItem) => {
    setPersonaMsg('');
    setError('');
    try {
      const res = await adminFetch(`/personas/${p.id}/publish`, { method: 'POST' });
      const j = await res.json();
      if (j.success) {
        setPersonaMsg(j.message || `已上架「${p.name}」，所有用户刷新可见`);
        void load();
      } else {
        setError(j.error || '上架失败');
      }
    } catch {
      setError('上架失败，请检查网络');
    }
  };

  /** 后台「下架」：下架任意共享人格（原私有不受影响，只删共享副本）。 */
  const handleUnpublishPersona = async (p: PersonaItem) => {
    if (!window.confirm(`下架共享人格「${p.name}」？下架后群友将不再看到它（原私有数据不变）。`)) return;
    setPersonaMsg('');
    setError('');
    try {
      const res = await adminFetch(`/personas/${p.id}/unpublish`, { method: 'DELETE' });
      const j = await res.json();
      if (j.success) {
        setPersonaMsg(`已下架共享人格「${p.name}」`);
        void load();
      } else {
        setError(j.error || '下架失败');
      }
    } catch {
      setError('下架失败，请检查网络');
    }
  };

  /** 后台「拉取」：下载该人格完整 JSON（含 knowledgeGraph），可用于本地存档/编辑后再导入。 */
  const handlePullPersona = async (p: PersonaItem) => {
    setPersonaMsg('');
    setError('');
    try {
      const res = await adminFetch(`/personas/${p.id}`);
      const j = await res.json();
      if (!j.success) {
        setError(j.error || '拉取失败');
        return;
      }
      const blob = new Blob([JSON.stringify(j.data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `persona-${p.name}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setPersonaMsg(`已拉取人格「${p.name}」（${p.nodeCount} 节点）`);
    } catch {
      setError('拉取失败，请检查网络');
    }
  };

  const handlePersonaFile = (f: File | undefined) => {
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => setPersonaJson(String(reader.result || ''));
    reader.readAsText(f, 'utf-8');
  };

  /* ---------- 运营参数配置 ---------- */
  const openSettings = () => {
    if (!settings) return;
    const d: Record<string, string> = {};
    (Object.keys(settings) as Array<keyof SettingsMap>).forEach(k => {
      d[k] = String(settings[k].value);
    });
    setDraft(d);
    setSettingsOpen(true);
  };

  const handleSaveSettings = async () => {
    setBusy(true);
    setActionMsg('');
    setError('');
    try {
      const patch: Record<string, number | null> = {};
      (Object.keys(draft) as string[]).forEach(k => {
        const raw = draft[k].trim();
        if (raw === '') { patch[k] = null; return; }   // 清空 → 回退 env/默认
        const n = Number(raw);
        if (!Number.isFinite(n)) { throw new Error(`${k} 必须是数字`); }
        patch[k] = n;
      });
      const res = await adminFetch('/settings', {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      const j = await res.json();
      if (j.success) {
        setSettings(j.data as SettingsMap);
        setSettingsOpen(false);
        setActionMsg('运营参数已保存，立即生效（无需重启）');
        void load();
      } else {
        setError(j.error || '保存失败');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  /* ---------- 会员设置 ---------- */
  const handleSetMembership = async (u: AdminUser) => {
    setBusy(true);
    setActionMsg('');
    try {
      const res = await adminFetch(`/users/${u.id}/membership`, {
        method: 'POST',
        body: JSON.stringify({ level: memberLevel }),
      });
      const j = await res.json();
      if (j.success) {
        const label = memberLevel === 'super' ? '超级会员（永久）' : memberLevel === 'member' ? '会员（一年）' : '免费用户';
        setActionMsg(`已设置「${u.nickname}」为 ${label}`);
        setMemberId(null);
        void load();
      } else {
        setError(j.error || '设置失败');
      }
    } catch {
      setError('设置失败，请检查网络');
    } finally {
      setBusy(false);
    }
  };

  const handleResetPlanning = async (u: AdminUser) => {
    setBusy(true);
    setActionMsg('');
    try {
      const res = await adminFetch(`/users/${u.id}/reset-planning`, { method: 'POST' });
      const j = await res.json();
      if (j.success) {
        setActionMsg(`已重置「${u.nickname}」的特色功能额度`);
        void load();
      } else {
        setError(j.error || '重置失败');
      }
    } catch {
      setError('重置失败，请检查网络');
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
        <button onClick={() => void load()} className="p-2 text-gray-500 hover:bg-gray-100 rounded-full" title="刷新" aria-label="刷新">
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
        {/* 导出必须有文字：纯图标在移动端和首次使用时几乎发现不了 */}
        <button
          onClick={() => void handleExportUsers()}
          className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-full transition-colors"
          title="导出用户运营数据（CSV，可用 Excel 打开）"
          aria-label="导出 CSV"
        >
          <Download className="w-3.5 h-3.5" />
          <span>导出 CSV</span>
        </button>
        <button
          onClick={() => { clearToken(); setTokenState(''); setUsers([]); setOverview(null); }}
          className="p-2 text-gray-500 hover:bg-gray-100 rounded-full"
          title="退出后台"
          aria-label="退出后台"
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

        {/* 运营参数配置（可折叠） */}
        {settings && (
          <div className="bg-white rounded-2xl shadow-sm p-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-gray-700 flex items-center gap-1.5">
                <RefreshCw className="w-3.5 h-3.5" /> 运营参数
              </h2>
              <button
                onClick={settingsOpen ? () => setSettingsOpen(false) : openSettings}
                className="text-xs px-2.5 py-1 rounded-lg bg-slate-100 text-slate-600 hover:bg-slate-200"
              >
                {settingsOpen ? '收起' : '修改'}
              </button>
            </div>

            {!settingsOpen ? (
              <div className="flex flex-wrap gap-1.5 mt-2 text-[11px]">
                {(Object.keys(settings) as Array<keyof SettingsMap>).map(k => (
                  <span key={k} className="px-2 py-0.5 rounded-full bg-slate-50 text-slate-600">
                    {settings[k].label} <b>{settings[k].value}</b>
                    <span className="text-slate-400"> · {SOURCE_LABEL[settings[k].source]}</span>
                  </span>
                ))}
              </div>
            ) : (
              <div className="mt-3 space-y-2.5">
                {(Object.keys(settings) as Array<keyof SettingsMap>).map(k => (
                  <div key={k}>
                    <label className="text-xs text-gray-600 flex items-center justify-between">
                      <span>{settings[k].label}</span>
                      <span className="text-[10px] text-gray-400">
                        范围 {settings[k].range.min}~{settings[k].range.max} · 现值来自 {SOURCE_LABEL[settings[k].source]}
                      </span>
                    </label>
                    <input
                      type="number"
                      value={draft[k] ?? ''}
                      onChange={e => setDraft(d => ({ ...d, [k]: e.target.value }))}
                      placeholder={`留空则回退环境变量（当前 ${settings[k].value}）`}
                      className="w-full mt-1 px-3 py-2 rounded-lg border border-gray-200 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-100"
                    />
                  </div>
                ))}
                <p className="text-[11px] text-gray-400">
                  保存后立即生效（下一次请求即按新值），无需重启。留空表示清除后台值、回退到 .env。
                </p>
                <div className="flex gap-2">
                  <button
                    onClick={() => void handleSaveSettings()}
                    disabled={busy}
                    className="px-3 py-2 rounded-lg bg-indigo-600 text-white text-xs font-medium disabled:opacity-50"
                  >
                    {busy ? '保存中…' : '保存并生效'}
                  </button>
                  <button
                    onClick={() => setSettingsOpen(false)}
                    className="px-3 py-2 rounded-lg bg-gray-100 text-gray-600 text-xs"
                  >
                    取消
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* 人格管理（共享人格导入：本地训练好 → 粘贴/上传 → 群友立即可见） */}
        <div className="bg-white rounded-2xl shadow-sm p-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-gray-700 flex items-center gap-1.5">
              <Brain className="w-4 h-4" /> 人格管理
              {personas.filter(p => p.shared).length > 0 && (
                <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-indigo-50 text-indigo-600">
                  共享 {personas.filter(p => p.shared).length}
                </span>
              )}
            </h2>
            <button
              onClick={() => setPersonaOpen(v => !v)}
              className="text-xs px-2.5 py-1 rounded-lg bg-slate-100 text-slate-600 hover:bg-slate-200"
            >
              {personaOpen ? '收起' : '导入人格'}
            </button>
          </div>

          {/* 已有人格列表 —— 后台绝对权限：上架/下架/推送/拉取/删除 任意人格 */}
          {personas.length > 0 && (
            <div className="mt-2.5 space-y-1.5">
              {personas.map(p => (
                <div key={p.id} className="bg-slate-50 rounded-xl px-3 py-2">
                  <div className="flex items-center gap-2">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm text-gray-800 truncate flex items-center gap-1.5">
                        {p.name}
                        {p.shared
                          ? <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-600">共享</span>
                          : <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-gray-200 text-gray-500">私有</span>}
                        {p.ownerNickname && (
                          <span className="text-[10px] text-gray-400 font-normal">@{p.ownerNickname}</span>
                        )}
                      </p>
                      <p className="text-[11px] text-gray-400 truncate">
                        {p.nodeCount} 节点 · {p.ruleCount} 规则{p.description ? ` · ${p.description}` : ''}
                      </p>
                    </div>
                    {/* 拉取：下载完整 JSON（任意人格） */}
                    <button
                      onClick={() => void handlePullPersona(p)}
                      className="p-1.5 text-gray-400 hover:text-indigo-600"
                      title="拉取（下载完整 JSON）"
                    >
                      <Download className="w-3.5 h-3.5" />
                    </button>
                    {/* 上架/推送：任意人格 → 共享（已是共享则显示已上架） */}
                    {!p.shared && (
                      <button
                        onClick={() => void handlePublishPersona(p)}
                        className="p-1.5 text-gray-400 hover:text-indigo-600"
                        title="上架 / 推送为共享人格（所有用户可见）"
                      >
                        <Upload className="w-3.5 h-3.5" />
                      </button>
                    )}
                    {/* 下架：共享人格可下架 */}
                    {p.shared && (
                      <button
                        onClick={() => void handleUnpublishPersona(p)}
                        className="p-1.5 text-gray-400 hover:text-amber-500"
                        title="下架共享人格（群友不再看到）"
                      >
                        <EyeOff className="w-3.5 h-3.5" />
                      </button>
                    )}
                    {/* 删除：共享直接删；私有强制删（?force=1） */}
                    <button
                      onClick={() => void handleDeletePersona(p)}
                      className="p-1.5 text-gray-400 hover:text-red-500"
                      title={p.shared ? '删除共享人格' : '删除用户私有（强制）'}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          {personas.length === 0 && (
            <p className="mt-2.5 text-[11px] text-gray-400 text-center py-2">暂无人格（导入一个或让用户推送后在此管理）</p>
          )}

          {/* 导入区 */}
          {personaOpen && (
            <div className="mt-3 space-y-2">
              <p className="text-[11px] text-gray-500 leading-relaxed">
                把在本地训练好的人格 JSON <b>粘贴</b>到下面，或<b>选择文件</b>上传。
                导入后作为<b>共享人格</b>，所有群友刷新即可见 —— <b>无需重新发布</b>。
              </p>
              <textarea
                value={personaJson}
                onChange={e => setPersonaJson(e.target.value)}
                rows={6}
                placeholder='{"name":"迷男人格","knowledgeGraph":[...]}  （也支持 {"persona":{...},"shared":true}）'
                className="w-full px-3 py-2 rounded-lg border border-gray-200 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-indigo-100"
              />
              <div className="flex items-center gap-2">
                <input
                  type="file"
                  accept=".json,application/json"
                  onChange={e => handlePersonaFile(e.target.files?.[0])}
                  className="text-xs"
                />
                <button
                  onClick={() => void handleImportPersona()}
                  disabled={importing || !personaJson.trim()}
                  className="ml-auto px-3 py-2 rounded-lg bg-indigo-600 text-white text-xs font-medium disabled:opacity-50"
                >
                  {importing ? '导入中…' : '导入为共享人格'}
                </button>
              </div>
              {personaMsg && (
                <p className="text-[11px] text-indigo-600 bg-indigo-50 rounded-lg px-2.5 py-1.5">{personaMsg}</p>
              )}
            </div>
          )}
        </div>

        {pending.length > 0 && (
          <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4">
            <h2 className="text-sm font-semibold text-amber-800 flex items-center gap-1.5 mb-2">
              <Users className="w-4 h-4" />
              待审核申请（{pending.length}）
            </h2>
            <p className="text-[11px] text-amber-700 mb-2.5">
              口令正确但尚未批准的用户。批准后对方才能进入；拒绝后不可登录。
            </p>
            <div className="space-y-2">
              {pending.map(u => (
                <div key={u.id} className="bg-white rounded-xl p-3 flex items-center gap-3">
                  <div className="w-9 h-9 rounded-full bg-amber-100 text-amber-600 flex items-center justify-center flex-shrink-0">
                    <Users className="w-4 h-4" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="font-medium text-gray-800 text-sm truncate">{u.nickname}</p>
                    <p className="text-[11px] text-gray-400">
                      {u.account} · 申请于 {new Date(u.appliedAt).toLocaleString('zh-CN')}
                    </p>
                  </div>
                  <div className="flex gap-1.5 flex-shrink-0">
                    <button
                      onClick={() => void handleReview(u, 'approve')}
                      disabled={busy}
                      className="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-medium disabled:opacity-40"
                    >
                      批准
                    </button>
                    <button
                      onClick={() => void handleReview(u, 'reject')}
                      disabled={busy}
                      className="px-2.5 py-1.5 rounded-lg bg-gray-100 text-gray-600 text-xs font-medium disabled:opacity-40"
                    >
                      拒绝
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 数据备份（沙箱单点风险对冲 · 2026-12-30） */}
        <div className="bg-white rounded-2xl shadow-sm p-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 bg-indigo-100 rounded-xl flex items-center justify-center flex-shrink-0">
                <Download className="w-5 h-5 text-indigo-600" />
              </div>
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-gray-700">数据备份</h2>
                <p className="text-[11px] text-gray-400 leading-relaxed">
                  一键打包全部业务数据（对话/画像/人格/截图）到本地，对冲线上单点风险。建议每周备份一次。
                </p>
              </div>
            </div>
            <button
              onClick={() => void handleBackup()}
              disabled={backupBusy}
              className="px-3 py-2 rounded-lg bg-indigo-600 text-white text-xs font-medium disabled:opacity-50 whitespace-nowrap flex-shrink-0 flex items-center gap-1.5"
            >
              {backupBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {backupBusy ? '打包中…' : '一键备份'}
            </button>
          </div>
        </div>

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
                  {u.approvalStatus === 'pending' && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-700">待审核</span>
                  )}
                  {u.approvalStatus === 'rejected' && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-gray-200 text-gray-600">已拒绝</span>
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
                  <Chip>
                    特色功能 {u.planning.unlimited ? '不限' : `${u.planning.used}/${u.planning.limit}`}
                  </Chip>
                </div>

                {/* 会员状态 */}
                <div className="flex items-center gap-1.5 mt-1.5">
                  {u.role === 'owner' && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-fuchsia-100 text-fuchsia-700">
                      超管 · 绝对权限
                    </span>
                  )}
                  <span
                    className={`text-[10px] px-1.5 py-0.5 rounded-full ${
                      u.hasPin ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-100 text-gray-500'
                    }`}
                    title={u.hasPin ? `口令自设于 ${u.pinSetAt ? new Date(u.pinSetAt).toLocaleString('zh-CN') : ''}` : '尚未自设个人口令（登录时会被要求设置）'}
                  >
                    {u.hasPin ? '已设口令' : '未设口令'}
                  </span>
                  {u.membershipActive ? (
                    <span className={`text-[10px] px-1.5 py-0.5 rounded-full ${
                      u.membership === 'super' ? 'bg-amber-100 text-amber-700' : 'bg-indigo-100 text-indigo-600'
                    }`}>
                      {u.membership === 'super' ? '超级会员 · 永久' : '会员'}
                      {u.membership === 'member' && u.membershipExpiresAt
                        ? ` · 至 ${new Date(u.membershipExpiresAt).toLocaleDateString('zh-CN')}`
                        : ''}
                    </span>
                  ) : (
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-gray-100 text-gray-500">
                      {u.membership === 'member' ? '会员已过期' : '免费用户'}
                    </span>
                  )}
                </div>
                {u.status === 'disabled' && u.disabledReason && (
                  <p className="text-[11px] text-red-500 mt-1">原因：{u.disabledReason}</p>
                )}
              </div>
              <div className="flex flex-col gap-1.5 flex-shrink-0">
                <button
                  onClick={() => { setMemberId(u.id); setMemberLevel(u.membership || 'member'); }}
                  disabled={busy}
                  title="设置会员等级（手动开通）"
                  className="px-3 py-1.5 rounded-lg bg-amber-50 text-amber-700 text-xs font-medium flex items-center gap-1 disabled:opacity-40"
                >
                  <Crown className="w-3.5 h-3.5" /> 会员
                </button>
                {/* 超管开关（2026-12-30）：本尊=绝对权限（用户端可管所有人的人格） */}
                {u.role === 'owner' ? (
                  <button
                    onClick={() => void handleSetRole(u, 'user')}
                    disabled={busy}
                    title="取消超管（恢复普通用户）"
                    className="px-3 py-1.5 rounded-lg bg-fuchsia-50 text-fuchsia-700 text-xs font-medium flex items-center gap-1 disabled:opacity-40"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" /> 取消超管
                  </button>
                ) : (
                  <button
                    onClick={() => void handleSetRole(u, 'owner')}
                    disabled={busy}
                    title="设为超管（绝对权限：可管所有人的人格）"
                    className="px-3 py-1.5 rounded-lg bg-gray-50 text-gray-500 text-xs font-medium flex items-center gap-1 disabled:opacity-40"
                  >
                    <ShieldAlert className="w-3.5 h-3.5" /> 设为超管
                  </button>
                )}
                <button
                  onClick={() => void handleResetPin(u)}
                  disabled={busy || !u.hasPin}
                  title={u.hasPin ? '重置个人口令（成员下次登录重新自设）' : '该成员尚未自设口令，无需重置'}
                  className="px-3 py-1.5 rounded-lg bg-gray-50 text-gray-500 text-xs font-medium flex items-center gap-1 disabled:opacity-40"
                >
                  <KeyRound className="w-3.5 h-3.5" /> 重置口令
                </button>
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

            {memberId === u.id && (
              <div className="mt-3 pt-3 border-t border-gray-100 space-y-2">
                <p className="text-xs text-gray-600">
                  设置「{u.nickname}」的会员等级（内测期手动开通，不做支付）：
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {([
                    { v: 'free', label: '免费用户' },
                    { v: 'member', label: '会员（一年）' },
                    { v: 'super', label: '超级会员（永久）' },
                  ] as const).map(opt => (
                    <button
                      key={opt.v}
                      onClick={() => setMemberLevel(opt.v)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium border ${
                        memberLevel === opt.v
                          ? 'bg-amber-500 text-white border-amber-500'
                          : 'bg-white text-gray-600 border-gray-200'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <p className="text-[11px] text-gray-400">
                  会员 = 特色功能（截图速析/人格蒸馏）不限次，到期自动失效；
                  超会 = 永久有效。选「免费用户」可降级并清除到期时间。
                </p>
                <div className="flex gap-2">
                  <button
                    onClick={() => void handleSetMembership(u)}
                    disabled={busy}
                    className="px-3 py-2 rounded-lg bg-amber-600 text-white text-xs font-medium disabled:opacity-50"
                  >
                    {busy ? '设置中…' : '确认设置'}
                  </button>
                  <button
                    onClick={() => setMemberId(null)}
                    className="px-3 py-2 rounded-lg bg-gray-100 text-gray-600 text-xs"
                  >
                    取消
                  </button>
                  <button
                    onClick={() => void handleResetPlanning(u)}
                    disabled={busy}
                    className="px-3 py-2 rounded-lg bg-slate-100 text-slate-600 text-xs"
                    title="把特色功能已用次数清零（试用期重来）"
                  >
                    重置试用次数
                  </button>
                </div>
              </div>
            )}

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
