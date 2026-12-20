import { useState, useEffect } from 'react';
import { LogIn, Loader2, Wrench } from 'lucide-react';
import { useAuthStore, sendSmsCode, verifySmsCode, devLogin } from '@/stores/authStore';

/** 手机号 + 验证码登录卡片（Analyze / Profile 共用） */
export default function LoginCard() {
  const setAuth = useAuthStore(s => s.setAuth);
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [devCode, setDevCode] = useState('');
  const [countdown, setCountdown] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'send' | 'login' | 'dev' | null>(null);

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
      <button
        onClick={handleDevLogin}
        disabled={busy === 'dev'}
        className="w-full py-2 rounded-xl text-gray-400 text-xs flex items-center justify-center gap-1.5 hover:text-indigo-500"
      >
        {busy === 'dev' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wrench className="w-3.5 h-3.5" />}
        开发者一键登录（免验证码，仅测试环境）
      </button>
    </div>
  );
}
