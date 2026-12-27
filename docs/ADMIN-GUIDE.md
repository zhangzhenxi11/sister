# 观澜 · 管理员手册（运营后台）

> 适用对象：**你（唯一管理员）**。本文件含管理员口令，**不要发群、不要外传**。
> 已随仓库提交（用户确认远程仓库为私有）；如仓库改为公开，请先移除此文件并更换管理员口令。

## 一、入口与登录

| 项 | 值 |
|---|---|
| 线上地址 | <https://guanlan-57818.app.workbuddy.host/admin?sharecode=V7TS5NH3RQ> |
| 本地开发地址 | <http://localhost:5174/admin>（需先 `npm run dev`） |
| 管理员口令 | `r3rUn0iUW0ji`（`.env` 的 `ADMIN_PASSCODE`） |
| 登录态 | 存 `sessionStorage`，**关标签页即失效**；有效期 12 小时 |
| 谁看得到 | 只有知道 `/admin` 路径的人；首页和底部导航**没有入口** |

> ⚠️ 口令只你自己知道。要换：改 `.env` 的 `ADMIN_PASSCODE` → 重新发布。
> 没配 `ADMIN_PASSCODE` 时后台整体关闭（接口 403「管理后台未开启」）。

## 二、进去能看到什么

1. **总览 4 卡**：使用者数 / 今日活跃 / 今日用量 / 已禁用
2. **搜索框**：按昵称或账号搜
3. **使用者卡片**，每人显示：
   - 昵称、账号（手机号类显示 `138****1234`，群口令账号显示 `pc:昵称`，原样）
   - 最近登录时间、注册时间
   - 今日用量 / 上限（默认 50）、累计用量
   - 资料数 / 人格数 / 会话数 / 分析数 / 复盘数
   - 状态：正常 / 已禁用（含禁用原因）

**看不到的**（隐私边界）：用户的大模型 Key、聊天/语料原文。

## 三、操作

### 1) 禁用某人（让他立刻不能用）

卡片右侧点 **「禁用」** → 填原因（可留空，仅后台可见）→ 确认。

生效方式（**即时，不用等 token 过期**）：
- 他重新登录 → 403「账号已被禁用，请联系管理员」
- 他**已登录还挂着旧 token** → 所有接口 403（后端在每个 `/api` 请求前查一次账号状态）

### 2) 解禁

卡片右侧点 **「解禁」** → 立刻恢复正常，旧 token 也恢复可用。

### 3) 删除测试账号（彻底删）

卡片右侧点 **「删除」** → 二次确认 → 连同其名下资料 / 人格 / 会话 / 分析 / 复盘**一并删除，不可恢复**。

用于：清理测试号、注销用户。

## 四、接口一览（给排障用）

所有接口都要管理员 token，且**不走 `Authorization` 头**（沙箱网关会覆盖它，见下节）；
统一用 `x-auth-token: Bearer <adminToken>`。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/admin/status` | 后台是否启用（公开） |
| POST | `/api/admin/login` | `{passcode}` → `{token}` |
| GET | `/api/admin/overview` | 总览 |
| GET | `/api/admin/users?q=` | 使用者列表（可搜） |
| GET | `/api/admin/users/:id` | 单个使用者 |
| POST | `/api/admin/users/:id/disable` | 禁用 `{reason?}` |
| POST | `/api/admin/users/:id/enable` | 解禁 |
| DELETE | `/api/admin/users/:id` | 彻底删除（级联） |

## 五、安全设计（别破坏这几条）

| 项 | 现状 |
|---|---|
| 鉴权分离 | 用户 token 与 admin token 互不通用：用户 token 调后台 403，admin token 调用户接口 401 |
| 管理员口令 | 只在 `.env` 的 `ADMIN_PASSCODE`，不进代码、不进前端 bundle |
| 网关坑 | 发布沙箱网关会给每个请求注入 `Authorization: Bearer sit_L...` 覆盖客户端值 → **所有鉴权头改用 `x-auth-token`**（后端仍兼容 `Authorization` 但过滤 `sit_` 开头的平台 token） |
| 后台位置 | `/admin` 路由不进首页/底部导航；`Admin.tsx` 独立页面 |
| 数据 | 后台列表只回计数与脱敏账号，不回 Key / 语料原文 |

## 六、环境变量（与管理员相关）

```bash
ADMIN_PASSCODE=xxx        # 管理员口令；留空 = 后台关闭
ADMIN_TOKEN_TTL_HOURS=12  # 后台登录态有效期（小时）
GROUP_PASSCODE=guanlan2026 # 群友登录口令（不是管理员口令）
```

## 七、没有后台时怎么临时排障

- 看线上状态：`GET /api/admin/status`（不需要登录）
- 看用量额度：`GET /api/usage`（返回当前身份用量与 `defaultKeyReady`）
- 看默认大模型配置（开发者）：`GET /api/dev/llm-config`（需 `x-dev-key` 请求头，且只允许本机/内网）
