# ============================================================
# 情感AI伴侣 —— 全栈一体化镜像
# 阶段 1：构建前端 dist
# 阶段 2：安装后端生产依赖
# 阶段 3：运行时（Express 同时托管 API 与静态资源，单端口 3001）
# ============================================================

# ---------- 阶段 1：前端构建 ----------
FROM node:20-alpine AS webbuild
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts tailwind.config.js postcss.config.js index.html ./
COPY src ./src
COPY public ./public
RUN npm run build

# ---------- 阶段 2：后端生产依赖 ----------
FROM node:20-alpine AS serverdeps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---------- 阶段 3：运行时 ----------
FROM node:20-alpine
ENV NODE_ENV=production
WORKDIR /app

COPY --from=serverdeps /app/node_modules ./node_modules
COPY package.json ./
COPY api ./api
COPY scripts ./scripts
COPY docs/L4 ./docs/L4
COPY --from=webbuild /app/dist ./dist

# OCR 语言数据（与仓库根目录保持一致布局；缺失时 tesseract 会尝试联网下载）
COPY chi_sim.traineddata eng.traineddata ./

# 数据与上传目录（compose 中以 volume 挂载持久化）
RUN mkdir -p /app/data /app/uploads
# 敏感数据加密：密钥只从运行时 env 注入，不写进镜像；
# data/secrets.json 中的默认 Key 以 AES-256-GCM 密文落盘。
# 请在 compose 的 env_file（.env）里配置 DATA_ENCRYPTION_KEY。

# 知识库自举 + 业务数据迁移：data/ 是 volume，镜像内的库文件会被空卷覆盖，
# 因此在启动前依次执行（均幂等）：
#   1) seed-knowledge   从 docs/L4 导入九术/L4 知识
#   2) migrate-business 把已有 JSON 业务数据导入 SQLite（首次为空则建库）
CMD ["sh", "-c", "npx tsx scripts/seed-knowledge.mjs && node scripts/migrate-business.mjs && npx tsx api/server.ts"]

EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3001/api/health || exit 1
