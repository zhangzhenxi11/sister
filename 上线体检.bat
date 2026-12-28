@echo off
chcp 65001 > nul
cd /d "%~dp0"
title Guanlan - Release Check

echo.
echo ==================================================
echo   GUANLAN  -  RELEASE HEALTH CHECK
echo ==================================================
echo.
echo   Read-only. Nothing will be modified.
echo.

node "%~dp0scripts\release.mjs" --dry-run
echo.
pause
