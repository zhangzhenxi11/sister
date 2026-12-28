# 待推送说明

本地有 7 个提交等待推送到 GitHub，因本机未保存 GitHub 凭据，需要你登录一次。

## 一键推送

```bash
cd E:\MyCodeprj\sister
git push origin main
```

会弹出 GitHub 登录窗口，登录一次后 git 会记住，以后直接 `git push` 即可。

## 如果弹窗失败，用 Token 推送

1. 打开 https://github.com/settings/tokens → Generate new token (classic)
2. 勾选 `repo` 权限，生成后复制
3. 执行（把 `TOKEN` 换成你的 token）：

```bash
git push https://zhangzhenxi11:TOKEN@github.com/zhangzhenxi11/sister.git main
```

## 已配置好的东西（不用动）

本仓库已配置走你本机的代理，否则连不上 GitHub：

```bash
http.proxy    = http://127.0.0.1:7890
http.sslVerify = false   # 你的网络访问不到证书吊销服务器，必须跳过
```

## 待推送的 9 个提交

| 提交 | 说明 |
|---|---|
| 8d35d36 | 学习模块 P3 增强：问答自检与资料冲突检测 |
| eceab56 | docs: 补充待推送提交与认证说明 |
| 5fc2fed | 多模态学习模块升级：分块检索、真实状态、资料管理 |
| 94b8abd | SSE 心跳保活，修复 iOS 断连报 Load failed |
| ba6d177 | 分析卡在识图：补超时保护与视觉截断重试 |
| 1215ec8 | 支持 PWA 安装到 iPhone 主屏幕 |
| be4f3b6 | 以人物为中心的对话 Agent，分析与聊天合一 |
| 1c04b65 | 代码质量清理与视觉识图打通 |
| 2b90352 | 规则实验室与规则库重构 |
