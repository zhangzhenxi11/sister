/**
 * 路由守卫：未登录一律拦住，只显示登录页
 *
 * 解决什么问题（2026-12-28 用户发现）：
 *   改造前 App.tsx 的 Routes 没有任何守卫，未登录也能直接访问
 *   /self、/chat、/learn 等页面 —— 页面框架能打开，只是接口 401，
 *   用户看到的是空页面/报错，且无法理解"为什么进得去却什么都用不了"。
 *
 * 设计要点：
 *   1. **只拦未登录**：有 token 直接放行，不做多余判断（后端仍是最终权威）
 *   2. **登录页全屏**：未登录时渲染独立的登录视图，不渲染底部导航等主界面元素
 *   3. **不影响 /admin**：运营后台有自己的 admin 鉴权与登录卡，
 *      不能包在这个守卫里（否则管理员被要求先过用户登录）
 *   4. **不闪屏**：使用 persist 的同步恢复 —— zustand persist 在首帧即从
 *      localStorage 还原 token，因此无需 loading 态；如后续出现闪屏再补
 */
import type { ReactNode } from 'react';
import LoginCard from './LoginCard';
import { useAuthStore } from '@/stores/authStore';

interface RequireAuthProps {
  children: ReactNode;
}

export default function RequireAuth({ children }: RequireAuthProps) {
  const token = useAuthStore((s) => s.token);

  if (!token) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-slate-100 to-slate-50">
        <div className="max-w-md mx-auto px-4 py-10">
          {/* 品牌头：让未登录用户知道这是哪个应用 */}
          <div className="text-center mb-8">
            <h1 className="text-3xl font-bold text-slate-800 mb-2">观澜</h1>
            <p className="text-gray-500 text-sm">观水有术，必观其澜</p>
          </div>
          <LoginCard />
          <p className="text-center text-[11px] text-gray-400 mt-6">
            输入群口令与昵称即可开始；数据按昵称独立保存
          </p>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
