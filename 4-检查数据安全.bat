@echo off
title Guanlan - Check Data Safety
cd /d "%~dp0"

echo ============================================
echo   Guanlan - Check Data Safety
echo ============================================
echo.
echo   Check whether it is safe to deploy.
echo   (local data/ existing = will overwrite online)
echo.

call npm run deploy:status
call npm run deploy:check

echo.
pause
