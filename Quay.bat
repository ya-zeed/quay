@echo off
rem Double-click this file to start Quay and open it in the browser.
rem The first run installs dependencies, which takes about a minute.
setlocal
cd /d "%~dp0"
set URL=http://localhost:4477

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install version 20 or newer from https://nodejs.org, then run this again.
  pause
  exit /b 1
)

if not exist node_modules (
  echo Installing dependencies, first run only...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo npm install failed.
    pause
    exit /b 1
  )
)

if not exist dist\index.html (
  echo Building the interface, first run only...
  call npm run build
  if errorlevel 1 (
    echo The build failed.
    pause
    exit /b 1
  )
)

echo Starting Quay at %URL%. Keep this window open; close it to stop Quay.
start "" /b cmd /c "timeout /t 3 /nobreak >nul && start %URL%"
node server\index.js
pause
