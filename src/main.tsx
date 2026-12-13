import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './index.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

/**
 * 注册 PWA Service Worker
 *
 * 仅生产环境注册：开发时 SW 会缓存资源，导致改代码看不到效果。
 * 注册后可离线打开，并支持"添加到主屏幕"。
 */
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .then((reg) => {
        // 有新版本就绪时在控制台提示（不强制打断用户）
        reg.addEventListener('updatefound', () => {
          const worker = reg.installing;
          worker?.addEventListener('statechange', () => {
            if (worker.state === 'installed' && navigator.serviceWorker.controller) {
              console.info('[PWA] 新版本已就绪，刷新页面即可更新');
            }
          });
        });
      })
      .catch((err) => {
        // SW 注册失败不影响主流程
        console.warn('[PWA] Service Worker 注册失败:', err);
      });
  });
}
