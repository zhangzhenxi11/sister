@echo off
chcp 65001 > nul
cd /d "%~dp0"
title 观澜 · 上线体检

echo.
echo ══════════════════════════════════════════════════
echo   观澜 · 上线体检（只看不改，安全）
echo ══════════════════════════════════════════════════
echo.
echo   检查：Git 状态、待推送提交、本机数据情况
echo   不会修改任何文件，可以放心跑。
echo.

call npm run release -- --dry-run
echo.
pause
