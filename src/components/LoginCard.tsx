import { useState, useEffect } from 'react';
import { LogIn, Loader2, Wrench, KeyRound, Eye, EyeOff } from 'lucide-react';
import { useAuthStore, sendSmsCode, verifySmsCode, devLogin } from '@/stores/authStore';

interface AuthMode {
  mode: 'sms' | 'passcode';
  devLogin: boolean;
}

/** 登录卡片（Analyze / Profile 共用）：自动适配 短信验证码 / 群口令 两种模式 */
export default function LoginCard() {
  const setAuth = useAuthStore(s => s.setAuth);
  const [authMode, setAuthMode] = useState<AuthMode>({ mode: 'sms', devLogin: false });
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [devCode, setDevCode] = useState('');
  const [passcode, setPasscode] = useState('');
  const [nickname, setNickname] = useState('');
  const [pin, setPin] = useState('');
  /** 口令明文可见切换（2026-12-30 用户要求：自己输入的能检查） */
  const [showPasscode, setShowPasscode] = useState(false);
  const [showPin, setShowPin] = useState(false);
  /**
   * 昵称对应账号的状态（2026-12-30：老账号重登不再出示群口令）。
   * known = 已设个人口令的正式账号 → 隐藏群口令框；
   * unknown/new/needsPin → 显示群口令框（注册与首登自设仍需群准入）。
   */
  type AccountState = 'unknown' | 'new' | 'needsPin' | 'known' | 'pending' | 'rejected' | 'disabled';
  const [accountState, setAccountState] = useState<AccountState>('unknown');
  const [stateBusy, setStateBusy] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const [error, setError] = useState('');
  /** 申请已提交、等待审核的提示（非错误态） */
  const [pendingMsg, setPendingMsg] = useState('');
  const [busy, setBusy] = useState<'send' | 'login' | 'dev' | null>(null);

  useEffect(() => {
    fetch('/api/auth/mode')
      .then(r => r.json())
      .then(j => {
        if (j?.success) setAuthMode(j.data as AuthMode);
      })
      .catch(() => { /* 默认 sms 模式 */ });
  }, []);

  const handleDevLogin = async () => {
    setError('');
    setBusy('dev');
    try {
      const data = await devLogin();
      setAuth(data.token, data.user);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : '登录失败');
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => {
    if (countdown <= 0) return;
    const t = setTimeout(() => setCountdown(c => c - 1), 1000);
    return () => clearTimeout(t);
  }, [countdown]);

  const handleSend = async () => {
    setError('');
    setBusy('send');
    try {
      const data = await sendSmsCode(phone);
      setCountdown(60);
      if (data.devCode) setDevCode(data.devCode);
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败');
    } finally {
      setBusy(null);
    }
  };

  const handleLogin = async () => {
    setError('');
    setBusy('login');
    try {
      const data = await verifySmsCode(phone, code);
      setAuth(data.token, data.user);
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败');
    } finally {
      setBusy(null);
    }
  };

  /** 昵称输入完成（失焦）后查询账号状态，决定显隐群口令框 */
  const checkAccountState = async () => {
    const name = nickname.trim();
    if (!name) return;
    setStateBusy(true);
    try {
      const res = await fetch('/api/auth/account-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: name }),
      });
      const json = await res.json();
      if (json?.success && json.data?.state) {
        setAccountState(json.data.state as AccountState);
      }
    } catch { /* 查询失败保持 unknown，显示全部输入框（保守默认） */ }
    finally { setStateBusy(false); }
  };

  const handlePasscodeLogin = async () => {
    setError('');
    setPendingMsg('');
    setBusy('login');
    try {
      const res = await fetch('/api/auth/passcode-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // 老账号（known）不携带群口令：个人口令即完整凭证
        body: JSON.stringify({
          passcode: accountState === 'known' ? '' : passcode,
          nickname,
          pin,
        }),
      });
      const json = await res.json();
      if (!json?.success) {
        throw new Error(json?.error || '登录失败');
      }
      // 申请制：口令正确但需管理员审核 → 不发 token，只提示等待
      if (json.data?.pending) {
        setPendingMsg(json.data.message || '申请已提交，等待管理员审核。');
        return;
      }
      setAuth(json.data.token, json.data.user);
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败');
    } finally {
      setBusy(null);
    }
  };

  /* ---------- 群口令模式（内测发布） ---------- */
  if (authMode.mode === 'passcode') {
    return (
      <div className="bg-white rounded-2xl p-6 shadow-lg space-y-4">
        <div className="flex items-center gap-2 text-gray-800">
          <KeyRound className="w-5 h-5 text-indigo-600" />
          <h2 className="font-semibold">口令登录</h2>
        </div>
        <p className="text-xs text-gray-400">昵称 + 个人口令；数据按昵称独立保存</p>
        <div className="relative">
          <input
            type="text"
            placeholder="昵称（你在群里的称呼）"
            value={nickname}
            onChange={e => { setNickname(e.target.value); setAccountState('unknown'); }}
            onBlur={() => void checkAccountState()}
            maxLength={20}
            autoComplete="username"
            name="nickname"
            className="w-full rounded-xl border border-gray-200 px-4 py-3 pr-11 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
          />
          {stateBusy && (
            <Loader2 className="w-4 h-4 animate-spin absolute right-3 top-1/2 -translate-y-1/2 text-gray-300" />
          )}
        </div>
        {/* 群口令 = 群准入凭证：仅注册新账号 / 老账号首设口令时出示（2026-12-30） */}
        {accountState !== 'known' && (
          <div className="relative">
            <input
              type={showPasscode ? 'text' : 'password'}
              placeholder="群口令"
              value={passcode}
              onChange={e => setPasscode(e.target.value)}
              autoComplete="off"
              name="group-passcode"
              data-1p-ignore
              data-lpignore="true"
              data-bwignore
              data-form-type="other"
              className="w-full rounded-xl border border-gray-200 px-4 py-3 pr-11 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
            />
            <button
              type="button"
              onClick={() => setShowPasscode(v => !v)}
              aria-label={showPasscode ? '隐藏群口令' : '显示群口令'}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-indigo-500"
            >
              {showPasscode ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>
        )}
        <div className="relative">
          <input
            type={showPin ? 'text' : 'password'}
            placeholder="个人口令（4-12 位字母或数字）"
            value={pin}
            onChange={e => setPin(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void handlePasscodeLogin(); }}
            autoComplete="current-password"
            name="pin"
            className="w-full rounded-xl border border-gray-200 px-4 py-3 pr-11 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
          />
          <button
            type="button"
            onClick={() => setShowPin(v => !v)}
            aria-label={showPin ? '隐藏个人口令' : '显示个人口令'}
            className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-indigo-500"
          >
            {showPin ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
          </button>
        </div>
        {/* 状态提示：按昵称查到的账号状态给对应文案 */}
        {accountState === 'known' && (
          <p className="text-[11px] text-gray-400 leading-relaxed">
            老账号登录：个人口令即完整凭证，无需群口令。忘记口令找管理员重置。
          </p>
        )}
        {accountState === 'new' && (
          <p className="text-[11px] text-indigo-500 leading-relaxed">
            新账号注册：需群口令验证群身份 + 设置个人口令（4-12 位字母或数字），
            提交后等待管理员审核。
          </p>
        )}
        {accountState === 'needsPin' && (
          <p className="text-[11px] text-amber-600 leading-relaxed">
            此账号首次启用个人口令：填写群口令 + 要设置的个人口令，首次设置即生效。
          </p>
        )}
        {accountState === 'pending' && (
          <p className="text-[11px] text-amber-600 leading-relaxed">此昵称的申请正在审核中，请耐心等待管理员批准。</p>
        )}
        {accountState === 'rejected' && (
          <p className="text-[11px] text-red-500 leading-relaxed">此昵称的申请未通过审核，如有疑问请联系管理员。</p>
        )}
        {accountState === 'disabled' && (
          <p className="text-[11px] text-red-500 leading-relaxed">此账号已被禁用，请联系管理员。</p>
        )}
        {(accountState === 'unknown') && (
          <p className="text-[11px] text-gray-400 leading-relaxed">
            个人口令是你的账号钥匙：新账号注册时设置，老账号登录只需昵称 + 个人口令；
            忘记时找管理员重置（管理员看不到你的口令）。
          </p>
        )}
        {error && <p className="text-xs text-red-500">{error}</p>}
        {pendingMsg && (
          <div className="rounded-xl bg-amber-50 border border-amber-200 p-3">
            <p className="text-xs text-amber-800 font-medium mb-1">已提交申请，等待审核</p>
            <p className="text-xs text-amber-700 leading-relaxed">{pendingMsg}</p>
            <p className="text-[11px] text-amber-600 mt-1.5">
              管理员批准后，用同样的口令与昵称即可进入。
            </p>
          </div>
        )}
        <button
          onClick={handlePasscodeLogin}
          disabled={
            busy === 'login' ||
            !nickname.trim() ||
            !pin.trim() ||
            (accountState !== 'known' && !passcode) ||
            accountState === 'pending' ||
            accountState === 'rejected' ||
            accountState === 'disabled'
          }
          className="w-full py-3 rounded-xl bg-gradient-to-r from-indigo-600 to-indigo-700 text-white font-medium disabled:opacity-40 flex items-center justify-center gap-2"
        >
          {busy === 'login' && <Loader2 className="w-4 h-4 animate-spin" />}
          {accountState === 'new' ? '提交申请' : '进入'}
        </button>
      </div>
    );
  }

  /* ---------- 短信验证码模式（默认） ---------- */
  return (
    <div className="bg-white rounded-2xl p-6 shadow-lg space-y-4">
      <div className="flex items-center gap-2 text-gray-800">
        <LogIn className="w-5 h-5 text-indigo-600" />
        <h2 className="font-semibold">手机号登录</h2>
      </div>
      <p className="text-xs text-gray-400">登录后分析记录自动同步到账号；不登录也可匿名使用</p>
      <input
        type="tel"
        inputMode="numeric"
        placeholder="手机号"
        value={phone}
        onChange={e => setPhone(e.target.value)}
        className="w-full rounded-xl border border-gray-200 px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
      />
      <div className="flex gap-2">
        <input
          type="tel"
          inputMode="numeric"
          placeholder="6 位验证码"
          value={code}
          onChange={e => setCode(e.target.value)}
          className="flex-1 rounded-xl border border-gray-200 px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
        />
        <button
          onClick={handleSend}
          disabled={busy === 'send' || countdown > 0 || phone.length !== 11}
          className="px-4 rounded-xl bg-indigo-100 text-indigo-700 text-sm font-medium disabled:opacity-40 whitespace-nowrap"
        >
          {countdown > 0 ? `${countdown}s` : '发送验证码'}
        </button>
      </div>
      {devCode && (
        <p className="text-xs text-amber-600 bg-amber-50 rounded-lg px-3 py-2">开发模式验证码：{devCode}</p>
      )}
      {error && <p className="text-xs text-red-500">{error}</p>}
      <button
        onClick={handleLogin}
        disabled={busy === 'login' || code.length !== 6}
        className="w-full py-3 rounded-xl bg-gradient-to-r from-indigo-600 to-indigo-700 text-white font-medium disabled:opacity-40 flex items-center justify-center gap-2"
      >
        {busy === 'login' && <Loader2 className="w-4 h-4 animate-spin" />}
        登录
      </button>
      {authMode.devLogin && (
        <button
          onClick={handleDevLogin}
          disabled={busy === 'dev'}
          className="w-full py-2 rounded-xl text-gray-400 text-xs flex items-center justify-center gap-1.5 hover:text-indigo-500"
        >
          {busy === 'dev' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wrench className="w-3.5 h-3.5" />}
          开发者一键登录（免验证码，仅测试环境）
        </button>
      )}
    </div>
  );
}
