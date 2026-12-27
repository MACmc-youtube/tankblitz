@echo off
chcp 65001 >nul
title Tank Blitz 3D - May chu online
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Chua cai Node.js. Tai ban LTS tai https://nodejs.org roi chay lai file nay.
  pause
  exit /b
)
node server.js
pause
