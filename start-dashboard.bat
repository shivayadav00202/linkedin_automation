@echo off
setlocal
cd /d "%~dp0"

if not exist node_modules (
  echo Installing dependencies...
  call npm install || exit /b 1
)

if not exist dist\index.html (
  echo Building dashboard UI...
  call npm run build:ui || exit /b 1
)

echo Starting LinkedIn Connection Manager at http://127.0.0.1:3456 ...
start "" http://127.0.0.1:3456
call npm run ui

