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

  const handlePasscodeLogin = async () => {
    setError('');
    setPendingMsg('');
    setBusy('login');
    try {
      const res = await fetch('/api/auth/passcode-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode, nickname, pin }),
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
        <p className="text-xs text-gray-400">群口令 + 昵称 + 个人口令；数据按昵称独立保存</p>
        <input
          type="text"
          placeholder="昵称（你在群里的称呼）"
          value={nickname}
          onChange={e => setNickname(e.target.value)}
          maxLength={20}
          autoComplete="username"
          name="nickname"
          className="w-full rounded-xl border border-gray-200 px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300"
        />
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
        <p className="text-[11px] text-gray-400 leading-relaxed">
          个人口令是你的账号钥匙：新账号首次设置后每次登录必用；
          老账号首次填写即自动设置；忘记时找管理员重置（管理员看不到你的口令）。
        </p>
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
          disabled={busy === 'login' || !nickname.trim() || !passcode || !pin.trim()}
          className="w-full py-3 rounded-xl bg-gradient-to-r from-indigo-600 to-indigo-700 text-white font-medium disabled:opacity-40 flex items-center justify-center gap-2"
        >
          {busy === 'login' && <Loader2 className="w-4 h-4 animate-spin" />}
          进入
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
