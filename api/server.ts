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
const PORT = process.env.PORT || 3001;

const server = app.listen(PORT, () => {
  console.log(`Server ready on port ${PORT}`);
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