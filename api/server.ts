/**
 * local server entry file, for local development
 */
// dotenv 必须在所有模块之前加载：各路由/服务在模块级读取 process.env，
// ESM 的 import 会先于 app.ts 的 dotenv.config() 执行，导致 .env 注入太晚
import 'dotenv/config';
import app from './app.js';

/**
 * start server with port
 */
const PORT = Number(process.env.PORT) || 3001;

// 发布沙箱要求：监听 PORT 环境变量并绑定 0.0.0.0（否则反代访问不到）
// 本地开发也兼容（0.0.0.0 在本机等价于 localhost）
const HOST = process.env.HOST || '0.0.0.0';

/**
 * 发布前自检（仅告警，不阻断）：
 * 生产/群口令模式下若仍用默认密钥，明确提醒 —— 否则任何人可伪造登录态。
 */
(function releaseSelfCheck(): void {
  const mode = process.env.AUTH_MODE || 'sms';
  const secret = process.env.AUTH_SECRET || '';
  const weak = !secret || secret === 'dev-insecure-secret-change-me';
  if (weak) {
    console.warn(
      '[release-check] AUTH_SECRET 未配置或仍为默认值：生产/群口令模式请设置 AUTH_SECRET 为随机长字符串（否则登录态可被伪造）'
    );
  }
  if (mode === 'passcode' && !process.env.GROUP_PASSCODE) {
    console.warn('[release-check] AUTH_MODE=passcode 但 GROUP_PASSCODE 为空：口令登录不可用');
  }
  if (process.env.ALLOW_DEV_LOGIN === 'true' && mode !== 'passcode') {
    console.warn('[release-check] ALLOW_DEV_LOGIN=true：公网发布请关闭（仅 mock 短信环境有效）');
  }
})();

const server = app.listen(PORT, HOST, () => {
  console.log(`Server ready on port ${PORT} (host ${HOST})`);
});

/**
 * close server
 */
process.on('SIGTERM', () => {
  console.log('SIGTERM signal received');
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  console.log('SIGINT signal received');
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
});

export default app;