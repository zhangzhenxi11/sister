import { BrowserRouter as Router, Routes, Route, Navigate } from "react-router-dom";
import Home from "@/pages/Home";
import Chat from "@/pages/Chat";
import Diary from "@/pages/Diary";
import Learn from "@/pages/Learn";
import Settings from "@/pages/Settings";
import Profile from "@/pages/Profile";
import RulesLab from "@/pages/RulesLab";
import BottomNav from "@/components/BottomNav";

export default function App() {
  return (
    <Router>
      {/* pb-24 为移动端底部导航留出空间（桌面端隐藏导航则无影响可忽略） */}
      <div className="pb-16 md:pb-0">
        <Routes>
          <Route path="/" element={<Home />} />
          {/* 对话与分析已合并到 /chat：发文字聊天、发图自动分析 */}
          <Route path="/chat" element={<Chat />} />
          <Route path="/chat/:id" element={<Chat />} />
          <Route path="/diary" element={<Diary />} />
          <Route path="/diary/new" element={<Diary />} />
          <Route path="/learn" element={<Learn />} />
          <Route path="/learn/upload" element={<Learn />} />
          {/* 旧入口重定向，避免旧链接或书签失效 */}
          <Route path="/analyze" element={<Navigate to="/chat" replace />} />
          <Route path="/rules" element={<RulesLab />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/profile" element={<Profile />} />
        </Routes>
      </div>
      <BottomNav />
    </Router>
  );
}
