/**
 * This is a API server
 */

import express, {
  type Request,
  type Response,
  type NextFunction,
} from 'express'
import cors from 'cors'
import path from 'path'
import fs from 'fs'
import dotenv from 'dotenv'
import authRoutes from './routes/auth.js'
import learnRoutes from './routes/learn.js'
import personaRoutes from './routes/persona.js'
import chatRoutes from './routes/chat.js'
import analyzeRoutes from './routes/analyze.js'
import reviewRoutes from './routes/review.js'
import devRoutes from './routes/dev.js'
import selfRoutes from './routes/self.js'
import adminRoutes from './routes/admin.js'
import { optionalAuth } from './middleware/auth.js'
import { verifyToken } from './services/auth/token.js'
import { findUserById } from './data/store.js'
import { usageOf, trialOf, trialDays } from './services/usage.js'
import { withLlmOverride } from './services/llmContext.js'
import { initSecrets } from './services/secretStore.js'

dotenv.config()

// 加载加密存储的默认大模型配置并回填环境变量（测试/脚本直接 import app 时也生效）
initSecrets()

const app: express.Application = express()

// 反代（Caddy/Nginx）后需信任代理，req.ip 才能取到真实客户端地址（试用期按 IP 计、开发者接口限内网都依赖它）
app.set('trust proxy', 1)

app.use(cors())

// 账号禁用总闸：所有 /api 请求在路由之前先查一次「token 是否属于被禁用账号」。
// 为什么放在这里而不是只靠 optionalAuth：
//   optionalAuth 遇到禁用账号只是「不挂 req.user」继续放行（匿名身份），
//   于是持有旧 token 的被禁用者仍能调用接口——必须在入口直接拦掉。
app.use('/api', (req: Request, res: Response, next: NextFunction): void => {
  // 放行：管理后台（走自己的 admin token）、登录相关、健康检查、公开的 mode
  if (
    req.path.startsWith('/admin') ||
    req.path.startsWith('/auth') ||
    req.path === '/health'
  ) {
    next();
    return;
  }
  const header = req.headers.authorization;
  const token = header && header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) {
    next();
    return;
  }
  const payload = verifyToken(token);
  if (payload && (payload as { role?: string }).role !== 'admin' && findUserById(payload.uid)?.status === 'disabled') {
    res.status(403).json({ success: false, error: '账号已被禁用，请联系管理员' });
    return;
  }
  next();
})
app.use(express.json({
  limit: '25mb',
  verify: (req: Request, _res, buf) => {
    // rawBody 供签名校验等场景使用（部分 SDK 需要原始字节）
    (req as Request & { rawBody?: Buffer }).rawBody = buf;
  }
}))
app.use(express.urlencoded({ extended: true, limit: '10mb' }))

/**
 * API 响应默认 JSON 类型。
 *
 * 注意：只对 /api 生效。早先无条件给所有响应设置 application/json，
 * 导致静态资源（js/css/png/sw.js）MIME 类型全错：
 *   - sw.js 被当成 JSON，浏览器拒绝注册 Service Worker
 *   - 部分浏览器对错误 MIME 的 JS/CSS 会拒绝执行
 * 静态文件由 express.static 依据扩展名自行设置，不要覆盖。
 */
app.use((req: Request, res: Response, next: NextFunction): void => {
  if (req.path.startsWith('/api')) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
  }
  next();
});

/**
 * 请求级 LLM 配置覆盖：x-llm-key / x-llm-base-url / x-llm-model
 * 设置页配置的自定义大模型凭据在此注入本请求链路。
 */
app.use((req: Request, _res: Response, next: NextFunction): void => {
  const override: { apiKey?: string; baseURL?: string; model?: string } = {};
  const key = req.headers['x-llm-key'];
  const baseURL = req.headers['x-llm-base-url'];
  const model = req.headers['x-llm-model'];
  if (typeof key === 'string' && key.trim()) override.apiKey = key.trim();
  if (typeof baseURL === 'string' && baseURL.trim()) override.baseURL = baseURL.trim();
  if (typeof model === 'string' && model.trim()) override.model = model.trim();

  if (Object.keys(override).length === 0) {
    next();
    return;
  }
  withLlmOverride(override, () => next());
});

app.use('/uploads', express.static(path.join(process.cwd(), 'uploads')));

app.use('/api/auth', authRoutes)
app.use('/api/learn', optionalAuth, learnRoutes)
app.use('/api/learn', optionalAuth, personaRoutes)
// optionalAuth：有 token 则挂载 req.user（用于按用户隔离会话），无则匿名放行
app.use('/api/chat', optionalAuth, chatRoutes)
app.use('/api/analyze', optionalAuth, analyzeRoutes)
app.use('/api/review', optionalAuth, reviewRoutes)

/** 当前身份的 LLM 用量与配额（前端展示剩余次数）+ 试用期状态 */
app.get('/api/usage', optionalAuth, (req: Request, res: Response): void => {
  const t = trialOf(req);
  res.json({
    success: true,
    data: {
      ...usageOf(req),
      trial: { enabled: t.enabled, expired: t.expired, endsAt: t.endsAt, days: trialDays() },
      // 是否配置了服务端默认 Key（只回布尔，绝不回 Key 原文）
      defaultKeyReady: Boolean(process.env.OPENAI_API_KEY),
    },
  })
})
// 自我档案（Self）：以"我"为中心，全部需要登录
app.use('/api/self', selfRoutes)
// 开发者专用（需 x-dev-key 请求头；DEV_KEY 未配置时整组禁用）
app.use('/api/dev', optionalAuth, devRoutes)
// 运营后台（管理员专用；鉴权与用户端完全分离：admin token，不是用户 token）
app.use('/api/admin', adminRoutes)

/**
 * 生产模式：Express 直接托管前端构建产物（单容器部署形态）。
 * SPA 路由回退到 index.html；/api 与 /uploads 已在上方注册，不受影响。
 */
const distDir = path.join(process.cwd(), 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get(/^(?!\/(api|uploads)\/).*/, (_req: Request, res: Response) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
} else {
  // 没有构建产物时（例如只跑后端 / 沙箱首次启动）给出可读提示，而不是只回 API not found
  app.get('/', (_req: Request, res: Response) => {
    res.status(503).send('前端构建产物 dist/ 不存在：请先执行 npm run build，或用 npm run dev 启动前端开发服务。');
  });
}

/**
 * health
 */
app.use(
  '/api/health',
  (_req: Request, res: Response): void => {
    res.status(200).json({
      success: true,
      message: 'ok',
    })
  },
)

/**
 * error handler middleware
 * 注意：Express 依靠 4 个形参识别错误处理器，next 不能省略。
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((error: Error, req: Request, res: Response, next: NextFunction) => {
  console.error('Unhandled error:', error);
  res.status(500).json({
    success: false,
    error: 'Server internal error',
  })
})

/**
 * 404 handler
 */
app.use((req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    error: 'API not found',
  })
})

export default app
