@echo off
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22 or newer is needed. Get it from https://nodejs.org and try again.
  pause
  exit /b 1
)
node "%~dp0server\index.js" --launch
if errorlevel 1 pause
