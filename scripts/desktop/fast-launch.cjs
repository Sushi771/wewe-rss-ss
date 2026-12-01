'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const serverDir = path.join(repoRoot, 'apps', 'server');
const runtimeDir = path.join(repoRoot, '.desktop-runtime');
const compileCacheDir = path.join(runtimeDir, 'compile-cache');
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 4000);
const wechat2RssPort = Number(process.env.WECHAT2RSS_PORT || 18080);
const dashUrl = `http://${host}:${port}/dash`;

function probePort(targetPort, timeoutMs = 150) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: targetPort });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
    return;
  }
  const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
  spawn(cmd, [url], { detached: true, stdio: 'ignore' }).unref();
}

function ensureWechat2RssAsync() {
  const composeFile = path.join(repoRoot, 'docker-compose.wechat2rss.yml');
  if (!fs.existsSync(composeFile)) return;
  void probePort(wechat2RssPort, 150).then((up) => {
    if (up) return;
    const child = spawn(
      'docker',
      ['compose', '-f', 'docker-compose.wechat2rss.yml', 'up', '-d'],
      {
        cwd: repoRoot,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    child.on('error', () => {});
    child.unref();
  });
}

async function main() {
  ensureWechat2RssAsync();

  if (await probePort(port, 150)) {
    console.log(`[OK] WeWe-RSS 已在运行，直接打开：${dashUrl}`);
    openBrowser(dashUrl);
    return;
  }

  const bundleEntry = path.join(serverDir, 'dist', 'server.bundle.cjs');
  const legacyEntry = path.join(
    serverDir,
    'dist',
    'apps',
    'server',
    'src',
    'main.js',
  );
  const entry = fs.existsSync(bundleEntry) ? bundleEntry : legacyEntry;
  if (!fs.existsSync(entry)) {
    console.error(
      '[错误] 未找到构建产物，请先双击“一键安装WeWe-RSS.bat”或执行 pnpm build:server && pnpm build:web。',
    );
    process.exit(1);
  }

  fs.mkdirSync(compileCacheDir, { recursive: true });
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    HOST: host,
    PORT: String(port),
    NODE_COMPILE_CACHE: compileCacheDir,
  };
  if (!env.DATABASE_URL) {
    const dbPath = path
      .join(serverDir, 'data', 'wewe-rss.db')
      .replace(/\\/g, '/');
    env.DATABASE_URL = `file:${dbPath}`;
  }

  console.log(`[启动] WeWe-RSS: http://${host}:${port}  （关闭此窗口即停止服务）`);
  const startedAt = Date.now();
  const child = spawn(process.execPath, [entry], {
    cwd: serverDir,
    env,
    stdio: 'inherit',
  });

  const pollTimer = setInterval(async () => {
    if (await probePort(port, 100)) {
      clearInterval(pollTimer);
      console.log(
        `[OK] WeWe-RSS 就绪（耗时 ${Date.now() - startedAt} ms），正在打开界面...`,
      );
      openBrowser(dashUrl);
    }
  }, 50);

  child.on('exit', (code) => {
    clearInterval(pollTimer);
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error('[错误]', err);
  process.exit(1);
});
