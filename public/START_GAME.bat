@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required. Install Node.js 18 or newer, then run this file again.
  pause
  exit /b 1
)
if not exist node_modules\ws (
  echo Installing the game's WebSocket dependency...
  call npm install
  if errorlevel 1 (
    echo Dependency installation failed.
    pause
    exit /b 1
  )
)
echo Starting FableDevil multiplayer server...
echo When ready, open http://localhost:3000 in your browser.
echo Keep this window open while playing.
call npm start
pause
