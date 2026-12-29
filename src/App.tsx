import { useEffect } from "react";
import { BrowserRouter as Router, Routes, Route, Navigate } from "react-router-dom";
import Home from "@/pages/Home";
import Chat from "@/pages/Chat";
import Diary from "@/pages/Diary";
import Learn from "@/pages/Learn";
import Profile from "@/pages/Profile";
import RulesLab from "@/pages/RulesLab";
import DevCrawl from "@/pages/DevCrawl";
import Admin from "@/pages/Admin";
import Self from "@/pages/Self";
import PersonDetail from "@/pages/PersonDetail";
import BottomNav from "@/components/BottomNav";
import RequireAuth from "@/components/RequireAuth";
import { hydrateMe } from "@/stores/authStore";

export default function App() {
  // 启动时若已有登录态：拉取账号资料（偏好设置/大模型配置随账号生效）
  useEffect(() => {
    void hydrateMe();
  }, []);

  return (
    <Router>
      {/* pb-24 为移动端底部导航留出空间（桌面端隐藏导航则无影响可忽略） */}
      <div className="pb-16 md:pb-0">
        <Routes>
          {/* 运营后台：独立的 admin 鉴权（不走用户登录守卫） */}
          <Route path="/admin" element={<Admin />} />

          {/* 以下全部为使用者页面：未登录一律拦截，只显示登录页 */}
          <Route path="/" element={<RequireAuth><Home /></RequireAuth>} />
          {/* 我的人设：Self 中心化的采集入口（说话风格 + 价值体系 + 成长） */}
          <Route path="/self" element={<RequireAuth><Self /></RequireAuth>} />
          {/* 对话与分析已合并到 /chat：发文字聊天、发图自动分析 */}
          <Route path="/chat" element={<RequireAuth><Chat /></RequireAuth>} />
          <Route path="/chat/:id" element={<RequireAuth><Chat /></RequireAuth>} />
          {/* 人物详情页：关系工作台（画像/复盘历史/档案） */}
          <Route path="/persons/:id" element={<RequireAuth><PersonDetail /></RequireAuth>} />
          <Route path="/diary" element={<RequireAuth><Diary /></RequireAuth>} />
          <Route path="/diary/new" element={<RequireAuth><Diary /></RequireAuth>} />
          <Route path="/learn" element={<RequireAuth><Learn /></RequireAuth>} />
          <Route path="/learn/upload" element={<RequireAuth><Learn /></RequireAuth>} />
          {/* 旧入口重定向，避免旧链接或书签失效 */}
          <Route path="/analyze" element={<RequireAuth><Navigate to="/chat" replace /></RequireAuth>} />
          <Route path="/rules" element={<RequireAuth><RulesLab /></RequireAuth>} />
          {/* 开发者专用：带 Cookie 抓网页入库（需 DEV_KEY） */}
          <Route path="/dev/crawl" element={<RequireAuth><DevCrawl /></RequireAuth>} />
          {/* 偏好设置已并入个人中心（2026-12-29）：旧链接重定向 */}
          <Route path="/settings" element={<RequireAuth><Navigate to="/profile" replace /></RequireAuth>} />
          <Route path="/profile" element={<RequireAuth><Profile /></RequireAuth>} />
        </Routes>
      </div>
      <BottomNav />
    </Router>
  );
}
