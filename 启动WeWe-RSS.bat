@echo off
chcp 65001 >nul 2>&1
setlocal
rem WeWe-RSS 快速本地启动：若已运行过“一键安装WeWe-RSS.bat”，直接无黑框秒开桌面应用；否则走快速 Node 启动
if exist "%~dp0.desktop-runtime\WeWe-RSS.exe" (
  start "" "%~dp0.desktop-runtime\WeWe-RSS.exe"
  exit /b 0
)

where node >nul 2>&1 || (
  echo [错误] 找不到 Node.js，请先安装 Node.js 20+。
  pause
  exit /b 1
)

node "%~dp0scripts\desktop\fast-launch.cjs"
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)
exit /b 0
