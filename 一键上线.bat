@echo off
chcp 65001 > nul
cd /d "%~dp0"
title 观澜 · 一键上线

echo.
echo ══════════════════════════════════════════════════
echo   观澜 · 一键上线（开发完 ^-^ 发布上线）
echo ══════════════════════════════════════════════════
echo.
echo   将依次执行：
echo     1. 类型检查 + 测试 + 构建
echo     2. 提交代码
echo     3. 备份本地 data
echo     4. 移走 data（防止覆盖线上群友数据）
echo     5. 暂停，等你去发布
echo     6. 恢复 data + 校验
echo     7. 推送 Git
echo.
pause

call npm run release
set EXITCODE=%ERRORLEVEL%

echo.
if not "%EXITCODE%"=="0" (
  echo ══════════════════════════════════════════════════
  echo   流程中断（退出码 %EXITCODE%）
  echo.
  echo   如果 data 目录不见了，执行下面这条恢复：
  echo     npm run deploy:restore
  echo ══════════════════════════════════════════════════
)

echo.
pause
