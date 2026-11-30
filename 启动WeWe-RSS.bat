@echo off
chcp 65001 >nul 2>&1
setlocal
rem WeWe-RSS 标准本地启动：检查 Wechat2RSS(127.0.0.1:18080)，启动 apps/server 构建产物(127.0.0.1:4000)，打开浏览器
rem 首次使用或更新代码后先执行：pnpm install ^&^& pnpm build:server ^&^& pnpm build:web
cd /d "%~dp0apps\server"

set "WEWE_URL=http://127.0.0.1:4000"
set "WECHAT2RSS_URL=http://127.0.0.1:18080"
set "NODE_ENV=production"
set "HOST=127.0.0.1"
set "PORT=4000"
if not defined DATABASE_URL (
  set "WEWE_DB=%~dp0apps\server\data\wewe-rss.db"
  call set "WEWE_DB=%%WEWE_DB:\=/%%"
  call set "DATABASE_URL=file:%%WEWE_DB%%"
)

where node >nul 2>&1 || (echo [错误] 找不到 Node.js，请先安装 Node.js 20+。& goto failed)
if not exist "dist\apps\server\src\main.js" (echo [错误] 未找到构建产物，请先执行 pnpm build:server ^&^& pnpm build:web。& goto failed)

rem 1) Wechat2RSS
powershell -NoProfile -Command "try{$null=Invoke-WebRequest '%WECHAT2RSS_URL%/' -UseBasicParsing -TimeoutSec 5;exit 0}catch{exit 1}"
if errorlevel 1 (
  echo [提示] Wechat2RSS 未响应，尝试 docker compose 启动...
  pushd "%~dp0"
  docker compose -f docker-compose.wechat2rss.yml up -d >nul 2>&1
  popd
  powershell -NoProfile -Command "for($i=0;$i -lt 15;$i++){try{$null=Invoke-WebRequest '%WECHAT2RSS_URL%/' -UseBasicParsing -TimeoutSec 3;exit 0}catch{Start-Sleep 2}};exit 1"
  if errorlevel 1 echo [警告] Wechat2RSS 仍不可用，公众号同步将失败；小红书与浏览/导出不受影响。
) else (
  echo [OK] Wechat2RSS 可用：%WECHAT2RSS_URL%
)

rem 2) 已在运行则直接打开
powershell -NoProfile -Command "try{(New-Object Net.Sockets.TcpClient).Connect('127.0.0.1',%PORT%);exit 0}catch{exit 1}"
if not errorlevel 1 (
  echo [OK] WeWe-RSS 已在运行，直接打开浏览器。
  start "" "%WEWE_URL%/dash"
  exit /b 0
)

rem 3) 启动服务，就绪后打开浏览器
echo [启动] WeWe-RSS: %WEWE_URL%  （关闭此窗口即停止服务）
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for($i=0;$i -lt 60;$i++){try{(New-Object Net.Sockets.TcpClient).Connect('127.0.0.1',%PORT%);Start-Process '%WEWE_URL%/dash';exit 0}catch{Start-Sleep 1}}"
node dist\apps\server\src\main.js
echo.
echo [退出] WeWe-RSS 服务已停止（退出码 %errorlevel%）。
pause
exit /b 0

:failed
echo.
pause
exit /b 1
