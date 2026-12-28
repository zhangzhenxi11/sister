@echo off
title Guanlan - Start Dev Server
cd /d "%~dp0"

echo ============================================
echo   Guanlan - Start Dev Server
echo ============================================
echo.
echo   Frontend : http://localhost:5174
echo   Backend  : http://localhost:3001
echo   Admin    : http://localhost:5174/admin
echo.
echo   Data is NOT affected by starting.
echo   Close this window to stop.
echo ============================================
echo.

call npm run dev

pause
