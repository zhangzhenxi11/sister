# 发布检查清单（群里内测）

> 面向「把观澜发布到 WorkBuddy 沙箱，给群友打开链接就能用」
> 每次重新发布前过一遍；标 ✅ 的已在代码/配置里处理。

## 一、发布前必查（P0）

| # | 项 | 状态 | 说明 |
|---|---|---|---|
| 1 | `AUTH_MODE=passcode` | ✅ 已写入 .env | 群口令登录；不走短信，不会回显验证码 |
| 2 | `GROUP_PASSCODE` 已设置 | ✅ `guanlan2026` | 群友凭「口令 + 昵称」登录；可改 |
| 3 | `AUTH_SECRET` 随机长串 | ✅ 已生成 | 登录态签名密钥（默认值会被启动自检告警） |
| 4 | `ALLOW_DEV_LOGIN` 未开 | ✅ 未设置 | 公网不得开放一键登录 |
| 5 | `DEV_KEY` 随机并保密 | ✅ 已生成 | 开发者接口 + 开发者登录需 `x-dev-key`，且只允许本机/内网访问；**不得写进前端或群公告** |
| 6 | `SMS_PROVIDER` 非 mock | ✅ 不需设置 | passcode 模式已封掉 `/api/auth/sms/send` |
| 7 | `DAILY_LLM_LIMIT` 已设 | ✅ 50 | 每账号每天用量上限，防刷 |
| 8 | 服务绑定 `0.0.0.0` | ✅ 已改 | 沙箱要求：`app.listen(PORT, '0.0.0.0')` |
| 9 | `data/` 干净实例 | ⚠️ 待确认 | 发布前把本地测试数据清掉（或用脚本） |
| 10 | 默认大模型 Key | ✅ 已加密写入 | `data/secrets.json` 存 **AES-256-GCM 密文**；密钥 `DATA_ENCRYPTION_KEY` 只在 .env（不进 git）。写入方式：`npm run set:llm -- --key sk-... --base-url ... --model ...` |
| 10b | `DATA_ENCRYPTION_KEY` | ✅ 已生成 | 必须与 `AUTH_SECRET` 不同；更换后已加密的 Key 无法解密，需重新写入并让用户重填 |
| 11 | `TRIAL_DAYS=2` 试用期 | ✅ 已设 | 新用户自首次登录起 2 天内可用默认 Key；过期后要求自配 Key（403 提示） |

## 二、发布操作（WorkBuddy 沙箱）

1. 确认本地 `.env` 已按上面配置
2. 用「发布为应用」重新发布（会覆盖线上同一链接）
3. 发布后打开链接 → 应看到「口令登录」页（不是短信验证码页）
4. 用口令 + 昵称登录 → 进入首页
5. 首页应只有：我的人设 / 情感顾问 / 多模态学习 / 心情日记 / 偏好设置 / 个人中心
   （「规则实验室」在 passcode 模式下已隐藏）
6. 首页底部应显示「内测说明」提示块

## 二·五、Key 安全设计（2026-12-27）

| 层 | 做法 |
|---|---|
| 落盘 | 默认 Key 写 `data/secrets.json`；用户自配 Key 写 `data/users.json`，**apiKey 字段都是 `enc:v1:...` 密文**（AES-256-GCM，随机 IV） |
| 密钥 | `DATA_ENCRYPTION_KEY`（推荐）或 `AUTH_SECRET` 派生；只在运行时 env，不写进镜像/前端/仓库 |
| 接口 | `GET/PUT /api/dev/llm-config` 仅开发者可用（`x-dev-key` + 本机/内网）；返回只有掩码 `sk-…H1vu`，**永不回完整 Key**；`/api/usage` 只回 `defaultKeyReady: true/false` |
| 前端 | 用户输入的 Key 不进 localStorage（`apiKey` 从 persist 中剔除，旧版本残留启动时清掉）；页面只显示「Key 尾号 xxxx」 |
| 日志/报错 | `redactSecrets()` 把错误消息里的 `sk-...`、`Bearer ...` 一律抹成 `sk-***`；启动自检只打印模型名 + 掩码 |
| 开发者登录 | `/api/auth/dev-login` 需 `x-dev-key`（此前只靠开关）；开发者接口强制本机/内网 |

> 说明：这是「静态加密 + 最小暴露」，能防 data 文件外泄/备份泄露/接口回显。
> 服务器 root 与进程内存仍能读到解密后的 Key（进程必须用它调模型），这是所有服务端代理型产品的边界。

## 三、已修/本次完善

| 项 | 说明 |
|---|---|
| `api/server.ts` | `app.listen(PORT, '0.0.0.0')`；启动自检告警（AUTH_SECRET 默认值 / 口令空 / dev-login 开启） |
| `src/pages/Home.tsx` | passcode 模式显示「内测说明」提示块（数据按昵称隔离 / AI 内容可能有误 / 用量有限） |
| `.env` | 重建发布配置：AUTH_MODE=passcode + GROUP_PASSCODE + AUTH_SECRET + 用量护栏 |

## 四、仍待用户决定

| 项 | 说明 |
|---|---|
| 群口令 | 现用 `guanlan2026`（沿用上次）；要改就改 `GROUP_PASSCODE` 后重新发布 |
| 默认 LLM Key | 填了群友零配置即可用（你承担成本）；不填每个群友自己配 Key。已配 TRIAL_DAYS=2 试用期限制默认 Key 的免费使用时长 |
| 隐私数据清理 | 发布前把 `data/` 的测试数据（人格/资料/会话）清干净 |
| 真实短信 | 不做（群口令替代；正式运营再上） |
| 运营后台 | 不做（7 人内测手动运维） |

## 五、群友怎么用（发到群里的说明可参考）

1. 打开链接 → 输入群口令 → 填昵称（数据按昵称保存）
2. 先在「我的人设」设置底线/风格；或直接用「情感顾问」聊天
3. 发截图自动分析；「多模态学习」上传资料可创建专属人格
4. AI 内容可能有误；涉及隐私请先脱敏
