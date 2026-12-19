@echo off
setlocal
cd /d "%~dp0"
if exist "%~dp0runtime\node-v24.24.0-win-x64\node.exe" (
  set "PATH=%~dp0runtime\node-v24.24.0-win-x64;%PATH%"
  "%~dp0runtime\node-v24.24.0-win-x64\node.exe" server.mjs
  exit /b %ERRORLEVEL%
)
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 24 LTS is required. Run setup.cmd first.
  pause
  exit /b 1
)
node server.mjs
