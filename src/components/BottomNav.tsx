import { NavLink, useLocation } from 'react-router-dom';
import { Home, MessageCircle, Brain, User } from 'lucide-react';
import { useAuthStore } from '@/stores/authStore';

const TABS = [
  { to: '/', label: '首页', icon: Home, end: true },
  { to: '/chat', label: '顾问', icon: MessageCircle },
  { to: '/learn', label: '学习', icon: Brain },
  { to: '/profile', label: '我的', icon: User },
];

export default function BottomNav() {
  const token = useAuthStore((s) => s.token);
  const { pathname } = useLocation();

  // 未登录不显示导航条：此时只有登录页，露出导航会诱导用户点进受保护页面
  // （虽会被 RequireAuth 拦住，但体验混乱）
  if (!token) return null;
  // 运营后台自带完整布局，不叠加用户端底部导航
  if (pathname.startsWith('/admin')) return null;

  return (
    <nav className="md:hidden fixed bottom-0 left-0 right-0 z-50 bg-white/95 backdrop-blur border-t border-gray-100 safe-area-bottom">
      <div className="max-w-md mx-auto grid grid-cols-4">
        {TABS.map(({ to, label, icon: Icon, end }) => (
          <NavLink
            key={to}
            to={to}
            end={end}
            className={({ isActive }) =>
              `flex flex-col items-center gap-0.5 py-2 text-[10px] transition-colors ${
                isActive ? 'text-indigo-600' : 'text-gray-400'
              }`
            }
          >
            <Icon className="w-5 h-5" />
            {label}
          </NavLink>
        ))}
      </div>
    </nav>
  );
}
