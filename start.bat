@echo off
setlocal
cd /d "%~dp0"
node start.mjs %*
if errorlevel 1 (
  echo.
  echo Failed to start Chrome debug. Read the error above.
  pause
)
endlocal
