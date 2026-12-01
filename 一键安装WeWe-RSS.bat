@echo off
chcp 65001 >nul 2>&1
setlocal
rem 一键安装 WeWe-RSS 桌面应用（自动构建加速包、预热缓存并创建桌面/开始菜单快捷方式）
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\desktop\install-desktop.ps1" %*
if errorlevel 1 (
  echo.
  echo [失败] 安装未完成，请查看上方报错信息。
  pause
  exit /b 1
)
echo.
echo [完成] 已自动创建桌面图标“WeWe-RSS”，之后直接双击桌面图标即可秒开（无黑框，带系统托盘）。
timeout /t 4 >nul
exit /b 0
