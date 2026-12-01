@echo off
chcp 65001 >nul 2>&1
setlocal
rem 移除 WeWe-RSS 桌面与开始菜单快捷方式（不删除本地数据库、图片和配置）
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\desktop\uninstall-desktop.ps1" %*
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)
echo.
pause
exit /b 0
