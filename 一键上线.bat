@echo off
chcp 65001 > nul
cd /d "%~dp0"
title Guanlan - Release

echo.
echo ==================================================
echo   GUANLAN  -  ONE-CLICK RELEASE
echo ==================================================
echo.
echo   [1] type check + tests + build
echo   [2] git commit
echo   [3] backup local data
echo   [4] move data away  (protect online users)
echo   [5] PAUSE  -  you publish in WorkBuddy
echo   [6] restore data + verify
echo   [7] git push
echo.
echo   Press any key to start...
pause > nul

node "%~dp0scripts\release.mjs"
set EXITCODE=%ERRORLEVEL%

echo.
if not "%EXITCODE%"=="0" (
  echo ==================================================
  echo   FAILED  exit code %EXITCODE%
  echo.
  echo   If the data folder is missing, run:
  echo     node scripts\deploy-publish.mjs --restore
  echo ==================================================
)

echo.
pause
