import { useEffect } from "react";
import { BrowserRouter as Router, Routes, Route, Navigate } from "react-router-dom";
import Home from "@/pages/Home";
import Chat from "@/pages/Chat";
import Diary from "@/pages/Diary";
import Learn from "@/pages/Learn";
import Settings from "@/pages/Settings";
import Profile from "@/pages/Profile";
import RulesLab from "@/pages/RulesLab";
import DevCrawl from "@/pages/DevCrawl";
import Admin from "@/pages/Admin";
import Self from "@/pages/Self";
import PersonDetail from "@/pages/PersonDetail";
import BottomNav from "@/components/BottomNav";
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
          <Route path="/" element={<Home />} />
          {/* 我的人设：Self 中心化的采集入口（说话风格 + 价值体系 + 成长） */}
          <Route path="/self" element={<Self />} />
          {/* 对话与分析已合并到 /chat：发文字聊天、发图自动分析 */}
          <Route path="/chat" element={<Chat />} />
          <Route path="/chat/:id" element={<Chat />} />
          {/* 人物详情页：关系工作台（画像/复盘历史/档案） */}
          <Route path="/persons/:id" element={<PersonDetail />} />
          <Route path="/diary" element={<Diary />} />
          <Route path="/diary/new" element={<Diary />} />
          <Route path="/learn" element={<Learn />} />
          <Route path="/learn/upload" element={<Learn />} />
          {/* 旧入口重定向，避免旧链接或书签失效 */}
          <Route path="/analyze" element={<Navigate to="/chat" replace />} />
          <Route path="/rules" element={<RulesLab />} />
          {/* 开发者专用：带 Cookie 抓网页入库（需 DEV_KEY） */}
          <Route path="/dev/crawl" element={<DevCrawl />} />
          {/* 运营后台：管理员专用（口令入口，与用户端登录态完全分离） */}
          <Route path="/admin" element={<Admin />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/profile" element={<Profile />} />
        </Routes>
      </div>
      <BottomNav />
    </Router>
  );
}
