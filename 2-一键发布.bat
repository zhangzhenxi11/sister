@echo off
title Guanlan - Deploy (Data Protected)
cd /d "%~dp0"

echo ============================================
echo   Guanlan - Deploy (Data Protected)
echo ============================================
echo.
echo   Auto steps:
echo     1. Backup data
echo     2. Move data/ away (protect online data)
echo     3. Prompt you to deploy
echo     4. Press Enter after deploy -> auto restore
echo.
echo   NOTE: local dev server will be stopped.
echo ============================================
echo.
echo Press any key to continue (Ctrl+C to cancel)...
pause >nul

call npm run deploy:go

echo.
echo ============================================
echo   Done. Restart dev via: 1-Start-Dev.bat
echo ============================================
pause
