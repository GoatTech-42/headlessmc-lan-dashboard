@echo off
setlocal
cd /d "%~dp0"
set "NODE_EXE=node"
if exist "%~dp0runtime\node-v24.24.0-win-x64\node.exe" set "NODE_EXE=%~dp0runtime\node-v24.24.0-win-x64\node.exe"
if "%NODE_EXE%"=="node" (
  where node >nul 2>nul
  if errorlevel 1 (
    echo Node.js 24 LTS is required. Download it from https://nodejs.org/
    echo Then run setup.cmd again.
    pause
    exit /b 1
  )
)
"%NODE_EXE%" setup.mjs %*
set "CODE=%ERRORLEVEL%"
if not "%CODE%"=="0" pause
exit /b %CODE%
