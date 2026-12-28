@echo off
title Guanlan - Backup Data
cd /d "%~dp0"

echo ============================================
echo   Guanlan - Backup Data
echo ============================================
echo.

call npm run backup:data

echo.
echo ============================================
echo   Backup location: data\backups\
echo.
echo   Suggest copying it to cloud drive / USB disk
echo   (backup shares the same disk as data)
echo ============================================
pause
