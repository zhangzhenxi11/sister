/**
 * 个人中心 · /profile
 *
 * 2026-12-29 合并：原「偏好设置」(/settings) 并入本页（用户定稿——
 * 定制 AI 回复风格已由「人格」替代，独立偏好页失去存在理由）。
 * AI 性格 (aiStyle) 为死配置（全链路无 prompt 消费），已删除；
 * 兴趣话题迁移至「我的人设」(/self) 页填写。
 *
 * 现本页承载：账号卡 / 大模型配置 / 恋爱状态 / 深色模式 / 退出登录。
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowLeft, User, Heart, LogOut, Phone, CalendarDays, Pencil, Check, X,
  KeyRound, Eye, EyeOff, RotateCcw, CloudUpload, ShieldCheck, Moon, Sun,
} from 'lucide-react';
import { useSettingsStore } from '@/stores/settingsStore';
import { useAuthStore, updateMe, authFetch } from '@/stores/authStore';
import { useEffect } from 'react';
import VersionInfo from '@/components/VersionInfo';
import LoginCard from '@/components/LoginCard';

export default function Profile() {
  const { preferences, setPreferences, theme, setTheme, apiKey, llmBaseUrl, llmModel, setLlmConfig } = useSettingsStore();
  const { token, user, clearAuth } = useAuthStore();

  const [editingName, setEditingName] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const [savingName, setSavingName] = useState(false);

  const [keyInput, setKeyInput] = useState(apiKey);
  const [baseUrlInput, setBaseUrlInput] = useState(llmBaseUrl);
  const [modelInput, setModelInput] = useState(llmModel);
  const [showKey, setShowKey] = useState(false);
  const [saved, setSaved] = useState(false);
  /** 试用期状态（第一天起 N 天内可用服务端默认 Key） */
  const [trial, setTrial] = useState<{ enabled: boolean; expired: boolean; endsAt: string | null; days: number; defaultKeyReady?: boolean } | null>(null);

  useEffect(() => {
    // 试用期状态所有用户都要看（匿名也有 2 天体验），所以不依赖 token
    let cancelled = false;
    void (async () => {
      try {
        const res = await authFetch('/api/usage');
        const j = await res.json();
        if (!cancelled && j?.success && j.data?.trial) {
          setTrial({ ...j.data.trial, defaultKeyReady: j.data.defaultKeyReady });
        }
      } catch { /* 忽略 */ }
    })();
    return () => { cancelled = true; };
  }, [token]);

  const startEditName = () => {
    setNameInput(user?.nickname || '');
    setEditingName(true);
  };

  const saveName = async () => {
    const n = nameInput.trim();
    if (!n || savingName) return;
    setSavingName(true);
    try {
      await updateMe({ nickname: n });
      setEditingName(false);
    } catch {
      /* 网络异常时保留编辑态 */
    } finally {
      setSavingName(false);
    }
  };

  /** 偏好变更：本地 + 登录时同步到账号（换设备免配置） */
  const syncPrefs = (patch: Record<string, unknown>) => {
    setPreferences(patch);
    if (token) {
      const s = useSettingsStore.getState();
      void updateMe({
        preferences: { ...s.preferences, theme: s.theme, ...patch },
      }).catch(() => {});
    }
  };

  const syncTheme = (t: 'light' | 'dark') => {
    setTheme(t);
    if (token) {
      const s = useSettingsStore.getState();
      void updateMe({ preferences: { ...s.preferences, theme: t } }).catch(() => {});
    }
  };

  const handleSaveLlm = () => {
    setLlmConfig({ apiKey: keyInput, baseUrl: baseUrlInput, model: modelInput });
    if (token) {
      // apiKey 为空时不覆盖服务器已存 Key（baseUrl/model 照常更新）
      const llmConfig: { apiKey?: string; baseUrl?: string; model?: string } = {
        baseUrl: baseUrlInput.trim(),
        model: modelInput.trim(),
      };
      if (keyInput.trim()) llmConfig.apiKey = keyInput.trim();
      void updateMe({ llmConfig }).catch(() => {});
    }
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  const handleResetLlm = () => {
    setKeyInput('');
    setBaseUrlInput('');
    setModelInput('');
    setLlmConfig({ apiKey: '', baseUrl: '', model: '' });
    if (token) {
      void updateMe({ llmConfig: { apiKey: '', baseUrl: '', model: '' } }).catch(() => {});
    }
  };

  const relationshipOptions = [
    { value: 'single', label: '单身' },
    { value: 'crush', label: '暗恋中' },
    { value: 'dating', label: '恋爱中' },
    { value: 'married', label: '已婚' },
  ];

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-100 to-slate-50">
      <header className="bg-white shadow-sm px-4 py-3 flex items-center gap-3">
        <Link to="/" className="p-2 hover:bg-gray-100 rounded-full">
          <ArrowLeft className="w-5 h-5 text-gray-600" />
        </Link>
        <h1 className="font-semibold text-gray-800">个人中心</h1>
      </header>

      <div className="max-w-md mx-auto p-4 space-y-4">
        {/* 账号卡片 */}
        {token && user ? (
          <div className="bg-white rounded-2xl shadow-lg p-6">
            <div className="flex items-center gap-4">
              <div className="w-16 h-16 bg-gradient-to-br from-indigo-500 to-indigo-600 rounded-full flex items-center justify-center flex-shrink-0">
                <User className="w-8 h-8 text-white" />
              </div>
              <div className="flex-1 min-w-0">
                {editingName ? (
                  <div className="flex items-center gap-1.5">
                    <input
                      value={nameInput}
                      onChange={e => setNameInput(e.target.value)}
                      maxLength={20}
                      autoFocus
                      className="flex-1 min-w-0 px-2 py-1 text-sm bg-gray-100 rounded-lg text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-300"
                    />
                    <button onClick={saveName} className="p-1 text-emerald-600"><Check className="w-4 h-4" /></button>
                    <button onClick={() => setEditingName(false)} className="p-1 text-gray-400"><X className="w-4 h-4" /></button>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <h2 className="text-lg font-semibold text-gray-800 truncate">{user.nickname}</h2>
                    <button onClick={startEditName} className="p-1 text-gray-400"><Pencil className="w-3.5 h-3.5" /></button>
                  </div>
                )}
                <div className="flex items-center gap-1.5 text-gray-500 text-sm mt-0.5">
                  <Phone className="w-3.5 h-3.5" />
                  {user.phone}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-1.5 text-xs text-gray-400 mt-4">
              <CalendarDays className="w-3.5 h-3.5" />
              注册于 {new Date(user.createdAt).toLocaleDateString('zh-CN')}
            </div>
          </div>
        ) : (
          <LoginCard />
        )}

        {/* 大模型配置 */}
        <div className="bg-white rounded-2xl shadow-lg p-4">
          <div className="flex items-center gap-3 mb-2">
            <div className="w-10 h-10 bg-amber-100 rounded-xl flex items-center justify-center">
              <KeyRound className="w-5 h-5 text-amber-500" />
            </div>
            <h2 className="font-semibold text-gray-800">大模型配置</h2>
          </div>
          <p className="text-[11px] text-gray-400 mb-3">
            填写后所有 AI 功能使用你的 Key；登录后加密保存到账号（服务端只存密文、不回传原文），换设备免配置。留空则使用服务器默认配置。
          </p>
          <p className="flex items-center gap-1 text-[11px] text-gray-400 mb-3">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
            Key 仅用于调用模型，不会在页面、日志或接口中回显
          </p>

          {trial?.defaultKeyReady === false && (
            <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3">
              服务器默认 Key 未配置，请填写你自己的大模型 Key 后使用。
            </p>
          )}
          {trial?.enabled && trial.defaultKeyReady !== false && !apiKey && (
            trial.expired ? (
              <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3">
                试用期已结束 —— 请在下方填写你自己的大模型 Key 后继续使用。
              </p>
            ) : (
              <p className="text-[11px] text-indigo-600 bg-indigo-50 rounded-lg px-3 py-2 mb-3">
                试用中：默认 Key 免费体验 {trial.days} 天（自首次登录起），
                {trial.endsAt ? `还剩约 ${Math.max(0, Math.ceil((new Date(trial.endsAt).getTime() - Date.now()) / 3600000))} 小时` : ''}。
                也可随时填写自己的 Key 不受限。
              </p>
            )
          )}
          {token && user?.llmConfig?.hasKey && !apiKey && (
            <p className="flex items-center gap-1 text-[11px] text-emerald-600 bg-emerald-50 rounded-lg px-3 py-2 mb-3">
              <CloudUpload className="w-3.5 h-3.5" />
              账号云端已保存配置（模型 {user.llmConfig.model || '默认'} / Key 尾号 {user.llmConfig.keyTail}），本机及其他设备自动生效
            </p>
          )}

          <label className="block text-xs text-gray-500 mb-1">API Key</label>
          <div className="relative mb-3">
            <input
              type={showKey ? 'text' : 'password'}
              value={keyInput}
              onChange={e => setKeyInput(e.target.value)}
              placeholder="sk-..."
              className="w-full px-4 py-2.5 bg-gray-100 rounded-xl pr-11 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-300"
            />
            <button
              onClick={() => setShowKey(!showKey)}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400"
            >
              {showKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>

          <label className="block text-xs text-gray-500 mb-1">Base URL（可选）</label>
          <input
            type="text"
            value={baseUrlInput}
            onChange={e => setBaseUrlInput(e.target.value)}
            placeholder="https://api.deepseek.com/v1"
            className="w-full px-4 py-2.5 bg-gray-100 rounded-xl text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-300 mb-3"
          />

          <label className="block text-xs text-gray-500 mb-1">模型名（可选）</label>
          <input
            type="text"
            value={modelInput}
            onChange={e => setModelInput(e.target.value)}
            placeholder="deepseek-chat / gpt-4o-mini ..."
            className="w-full px-4 py-2.5 bg-gray-100 rounded-xl text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-300 mb-3"
          />

          <div className="flex gap-2">
            <button
              onClick={handleSaveLlm}
              className={`flex-1 py-2.5 rounded-xl text-sm font-medium text-white transition-colors ${
                saved ? 'bg-emerald-500' : 'bg-gradient-to-r from-indigo-600 to-indigo-700'
              }`}
            >
              {saved ? '已保存' : '保存配置'}
            </button>
            {(apiKey || keyInput) && (
              <button
                onClick={handleResetLlm}
                className="px-4 py-2.5 rounded-xl bg-gray-100 text-gray-500 text-sm flex items-center gap-1"
              >
                <RotateCcw className="w-4 h-4" /> 恢复默认
              </button>
            )}
          </div>
          {apiKey && (
            <p className="flex items-center gap-1 text-[11px] text-emerald-600 mt-2">
              <Check className="w-3 h-3" /> 自定义 Key 生效中（仅本次页面会话持有，刷新后需重新输入；登录后由服务端加密保存）
            </p>
          )}
        </div>

        {/* 恋爱状态 */}
        <div className="bg-white rounded-2xl shadow-lg p-4">
          <div className="flex items-center gap-3 mb-4">
            <div className="w-10 h-10 bg-indigo-100 rounded-xl flex items-center justify-center">
              <Heart className="w-5 h-5 text-indigo-600" />
            </div>
            <h2 className="font-semibold text-gray-800">恋爱状态</h2>
          </div>

          <div className="grid grid-cols-2 gap-2">
            {relationshipOptions.map(option => (
              <button
                key={option.value}
                onClick={() => syncPrefs({ relationshipStatus: option.value })}
                className={`py-2 px-3 rounded-xl text-sm font-medium transition-colors ${
                  preferences.relationshipStatus === option.value
                    ? 'bg-indigo-600 text-white'
                    : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        {/* 深色模式 */}
        <div className="bg-white rounded-2xl shadow-lg p-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-indigo-100 rounded-xl flex items-center justify-center">
                {theme === 'dark' ? (
                  <Moon className="w-5 h-5 text-indigo-500" />
                ) : (
                  <Sun className="w-5 h-5 text-indigo-500" />
                )}
              </div>
              <h2 className="font-semibold text-gray-800">深色模式</h2>
            </div>

            <button
              onClick={() => syncTheme(theme === 'light' ? 'dark' : 'light')}
              className={`w-12 h-6 rounded-full transition-colors ${
                theme === 'dark' ? 'bg-indigo-500' : 'bg-gray-200'
              }`}
            >
              <div className={`w-5 h-5 bg-white rounded-full shadow transform transition-transform ${
                theme === 'dark' ? 'translate-x-6' : 'translate-x-0.5'
              }`} />
            </button>
          </div>
        </div>

        <div className="space-y-2">
          {token && (
            <button
              onClick={clearAuth}
              className="w-full flex items-center gap-3 p-4 bg-white rounded-xl shadow hover:shadow-md transition-shadow text-left text-red-500"
            >
              <LogOut className="w-5 h-5" />
              <span>退出登录</span>
            </button>
          )}
        </div>

        {/* 版本信息（真版本号 + 更新日志入口，替代原写死的 v1.0.0 占位） */}
        <div className="flex justify-center mt-4">
          <VersionInfo />
        </div>
      </div>
    </div>
  );
}
