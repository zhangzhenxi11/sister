# 部署到 iPhone（PWA）

把观澜装到 iPhone 主屏幕，像原生 App 一样全屏运行。
**不需要 Mac、不需要苹果开发者账号、不需要审核。**

> 为什么需要服务器：后端（分析/对话）跑在服务端，
> 电脑关机后手机还要能用，就必须有台 24 小时在线的机器。

---

## 前置条件

| 条件 | 说明 |
|---|---|
| 一台云服务器 | 2 核 2G 起，推荐阿里云/腾讯云轻量应用服务器 |
| 一个域名 | **必需**。iOS 只允许 HTTPS 页面添加到主屏幕 |
| 域名已解析到服务器 IP | A 记录指向你的服务器 |
| Docker | 服务器装好 docker + docker compose（见下方第 0 节） |

### 1. 买服务器（约 ¥60-150/年，新用户活动价）

1. 阿里云/腾讯云 → 搜「轻量应用服务器」
2. 选 **2 核 2G**、系统镜像选 **Ubuntu 22.04 / Debian 12**
3. 买完在控制台记住：**公网 IP**
4. 在「防火墙」放行端口：**80、443**（必须），22（SSH 登录用）

> 1 核 2G 也能跑，但 OCR 吃内存，2G 更稳。本项目已限制容器内存 1500m。

### 2. 买域名并解析（约 ¥30-50/年）

1. 阿里云/腾讯云 → 域名注册 → 买个 `.com` 或 `.cn`
2. 进域名解析 → 添加 A 记录：**主机记录 `@`**（或 `www`）、**记录值 = 服务器公网 IP**
3. 等待生效（几分钟到一小时，可用 `ping 你的域名` 看是否指向正确 IP）

### 3. 登录服务器并装 Docker

```bash
ssh root@你的服务器IP
# 装 docker（Ubuntu 官方方式）
curl -fsSL https://get.docker.com | sh
# 验证
docker --version && docker compose version
```

---

## 一、服务器上部署

### 1. 拉代码

```bash
git clone https://github.com/zhangzhenxi11/sister.git
cd sister
```

> **仓库是私有的**？先在本机把本地提交推上去（`git push origin main`），
> 然后服务器上 clone 时用带 token 的地址：
> `git clone https://用户名:TOKEN@github.com/zhangzhenxi11/sister.git`

### 2. 配置环境变量

```bash
cp .env.example .env
```

编辑 `.env`，**至少改这三项**：

```env
# 大模型（必填，否则分析和对话都不可用）
# 用你设置页里那一组配置（模型名要支持图片输入 vision）
OPENAI_API_KEY=sk-你的key
OPENAI_BASE_URL=https://api.minimaxi.com/v1
OPENAI_MODEL=MiniMax-M2.7

# 鉴权密钥：必须改成随机长字符串，否则 token 可被伪造
AUTH_SECRET=换成一段随机字符串
```

生成随机密钥：

```bash
openssl rand -hex 32
```

> **模型必须支持图片输入（vision）**，否则识图会降级到本地 OCR（准确率低）。
> 你的模型若是推理模型（含 reasoning），代码会自动给足 maxTokens，无需额外配置。

> **注意**：`.env` 里的 `OPENAI_MODEL` 必须和你在网页「设置」页填的一致，
> 否则请求头没带模型时（如后台任务）会回退到默认模型导致 403。

> **安全提醒**：`SMS_PROVIDER=mock` 时验证码会回显在接口响应里，
> 公网环境等于没有验证。若只自己用，可接受；
> 若要给别人用，务必接入真实短信服务商。

### 3. 配置域名与 HTTPS

```bash
cp deploy/Caddyfile.example deploy/Caddyfile
```

编辑 `deploy/Caddyfile`，把 `your-domain.com` 换成你的真实域名：

```caddy
your-domain.com {
    ...
}
```

> Caddy 会**自动申请并续期 Let's Encrypt 证书**，无需手动配 SSL。
> 前提：域名已解析到本机，且 80/443 端口对外开放。

### 4. 启动

```bash
docker compose --profile tls up -d --build
```

查看日志确认启动成功：

```bash
docker compose logs -f app
```

看到 `Server ready on port 3001` 即可。

### 5. 验证

浏览器打开 `https://你的域名/api/health`，应返回：

```json
{"success":true,"message":"ok"}
```

打开 `https://你的域名`，页面正常显示。

---

## 二、装到 iPhone

### 步骤

1. **用 Safari 打开** `https://你的域名`
   > 必须是 Safari。Chrome 在 iOS 上不能添加到主屏幕。

2. 点击底部**分享按钮**（方框带向上箭头）

3. 向下滑动，点击**「添加到主屏幕」**

4. 可修改名称，点击**「添加」**

5. 回到桌面，出现「观澜」图标

6. 点开——**全屏运行，没有地址栏**，和 App 一样

### 验证 PWA 生效

全屏打开后，从屏幕底部上滑，如果看到的是应用切换器而不是浏览器标签，
说明已是独立模式。

---

## 三、常见问题

### 添加到主屏幕后是白屏

检查 `https://你的域名/sw.js` 是否能访问，且返回 `Content-Type: application/javascript`。

若返回 `application/json`，说明后端 MIME 中间件未更新，重新部署。

### 图标是灰色的默认图标

iOS 不读 manifest 的 icons，只用 `<link rel="apple-touch-icon">`。
确认 `public/icons/apple-touch-icon.png` 存在（180×180 最佳）。
若已添加过，删掉主屏幕图标重新添加一次。

### 改了代码，手机上还是旧版

Service Worker 有缓存。三种方式：

1. 完全关闭 App（上滑杀掉）再打开，等几秒自动更新
2. Safari 里访问一次，下拉刷新
3. 删除主屏幕图标，重新添加

> Caddyfile 已配置 `sw.js` 不缓存，正常情况下打开两次就是新版。

### 输入框被键盘挡住

已通过 `visualViewport` 适配，键盘弹出时容器高度会自动收缩。
若仍有问题，可能是 iOS 版本较旧，反馈一下。

### HTTP 环境下无法添加

PWA 强制要求安全上下文（HTTPS 或 localhost）。
用服务器 IP 直接访问是 HTTP，iOS 不认。
**必须配域名 + HTTPS。**

---

## 四、更新部署

```bash
cd sister
git pull
docker compose --profile tls up -d --build
```

手机上完全关闭 App 再打开，或刷新两次，即更新到新版。

数据存在 Docker volume（`app-data`）里，重新构建不会丢失。

---

## 五、数据备份

```bash
# 导出人物档案与对话
docker cp guanlan-app:/app/data ./backup-data-$(date +%Y%m%d)
```

恢复时反向复制回去即可。

---

## 附：为什么不打包成原生 App

原生 iOS App 需要：

- Mac 电脑（+ Xcode，约 10GB）
- 苹果开发者账号 $99/年（约 700 元）
- 每次更新重新签名打包

PWA 的优势：手机刷新即更新、零成本、跨平台。
代价：不能上架 App Store、iOS 上无推送通知。

先跑 PWA，确定要长期用、需要推送或上架时，项目里已配好 Capacitor，随时可切。
