import { Link } from 'react-router-dom';
import { MessageCircle, BookOpen, Heart, Settings, User, Brain, FlaskConical, Layers } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useAuthStore, authFetch } from '@/stores/authStore';

export default function Home() {
  const { token } = useAuthStore();
  /** 是否已建立自我档案（未建档时入口卡片显示引导角标） */
  const [selfEstablished, setSelfEstablished] = useState<boolean | null>(null);
  /** 认证模式：passcode（内测发布）下隐藏开发者工具入口 */
  const [authMode, setAuthMode] = useState<'sms' | 'passcode'>('sms');

  useEffect(() => {
    fetch('/api/auth/mode')
      .then(r => r.json())
      .then(j => {
        if (j?.success) setAuthMode(j.data.mode as 'sms' | 'passcode');
      })
      .catch(() => { /* 默认 sms 显示全部 */ });
  }, []);

  useEffect(() => {
    if (!token) {
      setSelfEstablished(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const res = await authFetch('/api/self');
        const json = await res.json();
        if (!cancelled) setSelfEstablished(Boolean(json?.data?.established));
      } catch {
        if (!cancelled) setSelfEstablished(null);
      }
    })();
    return () => { cancelled = true; };
  }, [token]);

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-100 to-slate-50">
      <div className="max-w-md mx-auto px-4 py-8">
        <div className="text-center mb-8">
          <h1 className="text-3xl font-bold text-slate-800 mb-2">
            观澜
          </h1>
          <p className="text-gray-500 text-sm">观水有术，必观其澜</p>
        </div>

        <div className="space-y-4">
          {/* 我的人设：产品中心从"TA"迁到"我"，故置于最顶部 */}
          <Link
            to="/self"
            className="block bg-white rounded-2xl p-6 shadow-lg hover:shadow-xl transition-all duration-300 hover:scale-[1.02] ring-1 ring-indigo-100"
          >
            <div className="flex items-center gap-4">
              <div className="w-14 h-14 bg-gradient-to-br from-violet-600 to-indigo-700 rounded-2xl flex items-center justify-center">
                <Layers className="w-7 h-7 text-white" />
              </div>
              <div className="flex-1">
                <div className="flex items-center gap-2">
                  <h3 className="font-semibold text-gray-800">我的人设</h3>
                  {selfEstablished === false && (
                    <span className="text-[10px] bg-amber-100 text-amber-700 px-1.5 py-0.5 rounded-full">
                      未设置
                    </span>
                  )}
                  {selfEstablished === true && (
                    <span className="text-[10px] bg-emerald-50 text-emerald-600 px-1.5 py-0.5 rounded-full">
                      已建立
                    </span>
                  )}
                </div>
                <p className="text-sm text-gray-500">让 AI 用你自己的口吻，守住你的底线</p>
              </div>
            </div>
          </Link>

          {/* 对话与分析已合并：发图即分析，可继续追问 */}
          <Link
            to="/chat"
            className="block bg-white rounded-2xl p-6 shadow-lg hover:shadow-xl transition-all duration-300 hover:scale-[1.02]"
          >
            <div className="flex items-center gap-4">
              <div className="w-14 h-14 bg-gradient-to-br from-indigo-600 to-indigo-700 rounded-2xl flex items-center justify-center">
                <MessageCircle className="w-7 h-7 text-white" />
              </div>
              <div>
                <h3 className="font-semibold text-gray-800">情感顾问</h3>
                <p className="text-sm text-gray-500">跟每个 TA 单独聊，发截图自动分析</p>
              </div>
            </div>
          </Link>

          <Link
            to="/learn"
            className="block bg-white rounded-2xl p-6 shadow-lg hover:shadow-xl transition-all duration-300 hover:scale-[1.02]"
          >
            <div className="flex items-center gap-4">
              <div className="w-14 h-14 bg-gradient-to-br from-indigo-600 to-indigo-700 rounded-2xl flex items-center justify-center">
                <Brain className="w-7 h-7 text-white" />
              </div>
              <div>
                <h3 className="font-semibold text-gray-800">多模态学习</h3>
                <p className="text-sm text-gray-500">上传资料，定制专属AI人格</p>
              </div>
            </div>
          </Link>

          <Link
            to="/diary"
            className="block bg-white rounded-2xl p-6 shadow-lg hover:shadow-xl transition-all duration-300 hover:scale-[1.02]"
          >
            <div className="flex items-center gap-4">
              <div className="w-14 h-14 bg-gradient-to-br from-indigo-600 to-indigo-700 rounded-2xl flex items-center justify-center">
                <BookOpen className="w-7 h-7 text-white" />
              </div>
              <div>
                <h3 className="font-semibold text-gray-800">心情日记</h3>
                <p className="text-sm text-gray-500">记录情感变化</p>
              </div>
            </div>
          </Link>

          {/* 规则实验室：开发者调参工具，群友内测（passcode 模式）不展示 */}
          {authMode === 'sms' && (
          <Link
            to="/rules"
            className="block bg-white rounded-2xl p-6 shadow-lg hover:shadow-xl transition-all duration-300 hover:scale-[1.02]"
          >
            <div className="flex items-center gap-4">
              <div className="w-14 h-14 bg-gradient-to-br from-slate-600 to-slate-700 rounded-2xl flex items-center justify-center">
                <FlaskConical className="w-7 h-7 text-white" />
              </div>
              <div>
                <h3 className="font-semibold text-gray-800">规则实验室</h3>
                <p className="text-sm text-gray-500">调参验证策略决策与规则覆盖</p>
              </div>
            </div>
          </Link>
          )}

          <Link
            to="/settings"
            className="block bg-white rounded-2xl p-6 shadow-lg hover:shadow-xl transition-all duration-300 hover:scale-[1.02]"
          >
            <div className="flex items-center gap-4">
              <div className="w-14 h-14 bg-gradient-to-br from-indigo-600 to-indigo-700 rounded-2xl flex items-center justify-center">
                <Settings className="w-7 h-7 text-white" />
              </div>
              <div>
                <h3 className="font-semibold text-gray-800">偏好设置</h3>
                <p className="text-sm text-gray-500">定制AI回复风格</p>
              </div>
            </div>
          </Link>

          <Link
            to="/profile"
            className="block bg-white rounded-2xl p-6 shadow-lg hover:shadow-xl transition-all duration-300 hover:scale-[1.02]"
          >
            <div className="flex items-center gap-4">
              <div className="w-14 h-14 bg-gradient-to-br from-indigo-600 to-indigo-700 rounded-2xl flex items-center justify-center">
                <User className="w-7 h-7 text-white" />
              </div>
              <div>
                <h3 className="font-semibold text-gray-800">个人中心</h3>
                <p className="text-sm text-gray-500">账户和API设置</p>
              </div>
            </div>
          </Link>
        </div>

        {authMode === 'passcode' && (
          <div className="mt-6 rounded-xl bg-amber-50 border border-amber-200 p-3 text-[11px] text-amber-700 leading-relaxed">
            <p className="font-medium mb-1">内测说明</p>
            <p>· 用群口令 + 昵称即可进入，数据按昵称独立保存</p>
            <p>· 内容由 AI 生成，可能有误，请自行判断；涉及隐私请先脱敏</p>
            <p>· 用量有限（每人每天有额度），遇到失败可稍后再试</p>
          </div>
        )}

        <div className="mt-8 text-center">
          <Heart className="w-6 h-6 text-indigo-500 mx-auto mb-2" />
          <p className="text-xs text-gray-400">用AI赋能你的情感成长</p>
        </div>
      </div>
    </div>
  );
}
