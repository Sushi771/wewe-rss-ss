import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { XhsSubscriptionError } from './xhs-subscription-errors';

export type BrowserCandidate = {
  name: 'Microsoft Edge' | 'Google Chrome' | 'Custom Browser';
  executablePath: string;
};

export type CapturedNetworkJson = {
  url: string;
  status: number;
  body: unknown;
};

export type BrowserCookie = {
  name: string;
  value: string;
  domain: string;
};

export interface XhsBrowserTab {
  isConnected(): boolean;
  currentUrl(): Promise<string>;
  navigate(url: string, timeoutMs?: number): Promise<void>;
  evaluate<T = unknown>(expression: string, timeoutMs?: number): Promise<T>;
  bringToFront(): Promise<void>;
  getCookies(urls: string[]): Promise<BrowserCookie[]>;
  watchNetworkJson(
    predicate: (url: string) => boolean,
    onCapture: (item: CapturedNetworkJson) => void,
  ): () => void;
  close(): Promise<void>;
}

export interface XhsBrowserLauncher {
  readonly profileDir: string;
  detectBrowser(): BrowserCandidate | null;
  ensureTab(options?: {
    openUrl?: string;
    bringToFront?: boolean;
    headless?: boolean;
  }): Promise<XhsBrowserTab>;
  getActiveTab(): XhsBrowserTab | null;
  isRunning(): boolean;
  isHeadless?(): boolean;
  onExit?(listener: () => void): () => void;
  close(): Promise<void>;
}

interface MinimalWebSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
}

type MinimalWebSocketCtor = new (url: string) => MinimalWebSocket;

function getWebSocketCtor(): MinimalWebSocketCtor {
  const ctor = (globalThis as unknown as { WebSocket?: MinimalWebSocketCtor })
    .WebSocket;
  if (typeof ctor !== 'function') {
    throw new XhsSubscriptionError('XHS_SOURCE_UNCONFIGURED');
  }
  return ctor;
}

export function detectLocalChromiumBrowser(): BrowserCandidate | null {
  const override = process.env.XHS_BROWSER_EXECUTABLE?.trim();
  if (override && existsSync(override)) {
    return { name: 'Custom Browser', executablePath: override };
  }
  const candidates: Array<{
    name: BrowserCandidate['name'];
    paths: Array<string | undefined>;
  }> =
    process.platform === 'win32'
      ? [
          {
            name: 'Microsoft Edge',
            paths: [
              process.env['ProgramFiles(x86)']
                ? path.join(
                    process.env['ProgramFiles(x86)'],
                    'Microsoft',
                    'Edge',
                    'Application',
                    'msedge.exe',
                  )
                : undefined,
              process.env.ProgramFiles
                ? path.join(
                    process.env.ProgramFiles,
                    'Microsoft',
                    'Edge',
                    'Application',
                    'msedge.exe',
                  )
                : undefined,
              process.env.LOCALAPPDATA
                ? path.join(
                    process.env.LOCALAPPDATA,
                    'Microsoft',
                    'Edge',
                    'Application',
                    'msedge.exe',
                  )
                : undefined,
            ],
          },
          {
            name: 'Google Chrome',
            paths: [
              process.env.ProgramFiles
                ? path.join(
                    process.env.ProgramFiles,
                    'Google',
                    'Chrome',
                    'Application',
                    'chrome.exe',
                  )
                : undefined,
              process.env['ProgramFiles(x86)']
                ? path.join(
                    process.env['ProgramFiles(x86)'],
                    'Google',
                    'Chrome',
                    'Application',
                    'chrome.exe',
                  )
                : undefined,
              process.env.LOCALAPPDATA
                ? path.join(
                    process.env.LOCALAPPDATA,
                    'Google',
                    'Chrome',
                    'Application',
                    'chrome.exe',
                  )
                : undefined,
            ],
          },
        ]
      : process.platform === 'darwin'
        ? [
            {
              name: 'Google Chrome',
              paths: [
                '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
              ],
            },
            {
              name: 'Microsoft Edge',
              paths: [
                '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
              ],
            },
          ]
        : [
            {
              name: 'Google Chrome',
              paths: ['/usr/bin/google-chrome', '/usr/bin/chromium-browser'],
            },
            {
              name: 'Microsoft Edge',
              paths: ['/usr/bin/microsoft-edge'],
            },
          ];

  for (const candidate of candidates) {
    for (const file of candidate.paths) {
      if (file && existsSync(file)) {
        return { name: candidate.name, executablePath: file };
      }
    }
  }
  return null;
}

function findFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => {
        if (!port) reject(new Error('Failed to allocate CDP port'));
        else resolve(port);
      });
    });
  });
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

type Watcher = {
  predicate: (url: string) => boolean;
  onCapture: (item: CapturedNetworkJson) => void;
};

type PendingResponse = {
  url: string;
  status: number;
  matched: boolean;
  emitted: boolean;
};

class CdpTabSession implements XhsBrowserTab {
  private nextId = 1;
  private connected = true;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private readonly eventListeners = new Map<
    string,
    Set<(params: any) => void>
  >();
  private readonly watchers = new Set<Watcher>();
  private readonly responses = new Map<string, PendingResponse>();

  private constructor(
    private readonly ws: MinimalWebSocket,
    private readonly onDisconnect: () => void,
  ) {
    ws.addEventListener('message', (event) => {
      this.handleMessage(String(event?.data ?? ''));
    });
    ws.addEventListener('close', () => {
      this.handleDisconnect(new Error('CDP connection closed'));
    });
    ws.addEventListener('error', () => {
      this.handleDisconnect(new Error('CDP connection error'));
    });
    this.on('Network.responseReceived', (params) => {
      const requestId = params?.requestId;
      const url = params?.response?.url;
      const status = params?.response?.status;
      if (
        typeof requestId !== 'string' ||
        typeof url !== 'string' ||
        typeof status !== 'number'
      )
        return;
      const matched = [...this.watchers].some((w) => {
        try {
          return w.predicate(url);
        } catch {
          return false;
        }
      });
      if (!matched) return;
      this.responses.set(requestId, {
        url,
        status,
        matched: true,
        emitted: false,
      });
    });
    this.on('Network.loadingFinished', (params) => {
      const requestId = params?.requestId;
      if (typeof requestId !== 'string') return;
      const entry = this.responses.get(requestId);
      if (!entry || entry.emitted) return;
      entry.emitted = true;
      this.responses.delete(requestId);
      void this.fetchAndDeliverBody(requestId, entry.url, entry.status);
    });
    this.on('Network.loadingFailed', (params) => {
      const requestId = params?.requestId;
      if (typeof requestId !== 'string') return;
      const entry = this.responses.get(requestId);
      if (!entry || entry.emitted) return;
      entry.emitted = true;
      this.responses.delete(requestId);
      if ([401, 403, 406, 429, 461, 471].includes(entry.status)) {
        this.deliver({ url: entry.url, status: entry.status, body: null });
      }
    });
  }

  static async connect(
    wsUrl: string,
    onDisconnect: () => void,
    options?: { stripHeadlessUa?: boolean },
  ): Promise<CdpTabSession> {
    const WsCtor = getWebSocketCtor();
    const ws = await new Promise<MinimalWebSocket>((resolve, reject) => {
      const socket = new WsCtor(wsUrl);
      const timer = setTimeout(() => {
        try {
          socket.close();
        } catch {
          /* ignore */
        }
        reject(new Error('CDP WebSocket connect timeout'));
      }, 10_000);
      const cleanup = () => clearTimeout(timer);
      socket.addEventListener('open', () => {
        cleanup();
        resolve(socket);
      });
      socket.addEventListener('error', () => {
        cleanup();
        reject(new Error('CDP WebSocket connect failed'));
      });
    });
    const session = new CdpTabSession(ws, onDisconnect);
    await session.send('Page.enable');
    await session.send('Network.enable', {
      maxTotalBufferSize: 16 * 1024 * 1024,
      maxResourceBufferSize: 4 * 1024 * 1024,
    });
    if (options?.stripHeadlessUa) {
      const ver = await session
        .send('Browser.getVersion', undefined, 5_000)
        .catch(() => null);
      const rawUa = typeof ver?.userAgent === 'string' ? ver.userAgent : '';
      if (/Headless/i.test(rawUa)) {
        const normalUa = rawUa
          .replace(/HeadlessChrome\//gi, 'Chrome/')
          .replace(/HeadlessEdg\//gi, 'Edg/')
          .replace(/Headless/gi, '');
        await session
          .send('Network.setUserAgentOverride', { userAgent: normalUa }, 5_000)
          .catch(() => {});
      }
    }
    return session;
  }

  isConnected(): boolean {
    return this.connected && this.ws.readyState === 1;
  }

  private handleDisconnect(error: Error) {
    if (!this.connected) return;
    this.connected = false;
    for (const [id, item] of this.pending) {
      clearTimeout(item.timer);
      item.reject(error);
      this.pending.delete(id);
    }
    this.responses.clear();
    this.onDisconnect();
  }

  private handleMessage(raw: string) {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg?.id === 'number') {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(msg.id);
      if (msg.error) {
        entry.reject(
          new Error(
            typeof msg.error?.message === 'string'
              ? msg.error.message
              : 'CDP command failed',
          ),
        );
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (typeof msg?.method === 'string') {
      const listeners = this.eventListeners.get(msg.method);
      if (!listeners?.size) return;
      for (const listener of [...listeners]) {
        try {
          listener(msg.params);
        } catch {
          /* isolate listener errors */
        }
      }
    }
  }

  private on(method: string, handler: (params: any) => void): () => void {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  private async fetchAndDeliverBody(
    requestId: string,
    url: string,
    status: number,
  ) {
    let body: unknown = null;
    try {
      const result = await this.send(
        'Network.getResponseBody',
        { requestId },
        8_000,
      );
      if (typeof result?.body === 'string') {
        const text = result.base64Encoded
          ? Buffer.from(result.body, 'base64').toString('utf8')
          : result.body;
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
    } catch {
      body = null;
    }
    this.deliver({ url, status, body });
  }

  private deliver(item: CapturedNetworkJson) {
    for (const watcher of [...this.watchers]) {
      let matches = false;
      try {
        matches = watcher.predicate(item.url);
      } catch {
        matches = false;
      }
      if (!matches) continue;
      try {
        watcher.onCapture(item);
      } catch {
        /* isolate watcher errors */
      }
    }
  }

  send(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<any> {
    if (!this.isConnected()) {
      return Promise.reject(new Error('CDP session not connected'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async currentUrl(): Promise<string> {
    const value = await this.evaluate<string>('window.location.href', 5_000);
    return typeof value === 'string' ? value : '';
  }

  async navigate(url: string, timeoutMs = 20_000): Promise<void> {
    let resolveLoad!: () => void;
    const loaded = new Promise<void>((resolve) => {
      resolveLoad = resolve;
    });
    const offLoad = this.on('Page.loadEventFired', () => resolveLoad());
    const offStop = this.on('Page.frameStoppedLoading', () => resolveLoad());
    let timer: NodeJS.Timeout | undefined;
    try {
      const navResult = await this.send('Page.navigate', { url }, timeoutMs);
      if (navResult?.errorText) {
        throw new Error(`Navigation error: ${navResult.errorText}`);
      }
      await Promise.race([
        loaded,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.min(timeoutMs, 12_000));
        }),
      ]);
    } finally {
      offLoad();
      offStop();
      if (timer) clearTimeout(timer);
    }
  }

  async evaluate<T = unknown>(
    expression: string,
    timeoutMs = 10_000,
  ): Promise<T> {
    const result = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      timeoutMs,
    );
    if (result?.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.text || 'Browser script evaluation failed',
      );
    }
    return result?.result?.value as T;
  }

  async bringToFront(): Promise<void> {
    await this.send('Page.bringToFront', undefined, 5_000).catch(() => {});
  }

  async getCookies(urls: string[]): Promise<BrowserCookie[]> {
    const result = await this.send('Network.getCookies', { urls }, 8_000);
    if (!Array.isArray(result?.cookies)) return [];
    return result.cookies
      .filter(
        (c: any) => typeof c?.name === 'string' && typeof c?.value === 'string',
      )
      .map((c: any) => ({
        name: c.name,
        value: c.value,
        domain: typeof c.domain === 'string' ? c.domain : '',
      }));
  }

  watchNetworkJson(
    predicate: (url: string) => boolean,
    onCapture: (item: CapturedNetworkJson) => void,
  ): () => void {
    const watcher: Watcher = { predicate, onCapture };
    this.watchers.add(watcher);
    return () => {
      this.watchers.delete(watcher);
    };
  }

  async close(): Promise<void> {
    this.connected = false;
    this.watchers.clear();
    this.responses.clear();
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

export class LocalChromiumCdpLauncher implements XhsBrowserLauncher {
  private child: ChildProcess | null = null;
  private debugPort: number | null = null;
  private activeTab: CdpTabSession | null = null;
  private launching: Promise<XhsBrowserTab> | null = null;
  private headlessMode = false;
  private readonly exitListeners = new Set<() => void>();

  constructor(readonly profileDir: string) {}

  detectBrowser(): BrowserCandidate | null {
    return detectLocalChromiumBrowser();
  }

  isRunning(): boolean {
    return Boolean(
      this.child && !this.child.killed && this.child.exitCode === null,
    );
  }

  isHeadless(): boolean {
    return this.isRunning() && this.headlessMode;
  }

  onExit(listener: () => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  getActiveTab(): XhsBrowserTab | null {
    return this.activeTab?.isConnected() ? this.activeTab : null;
  }

  async ensureTab(options?: {
    openUrl?: string;
    bringToFront?: boolean;
    headless?: boolean;
  }): Promise<XhsBrowserTab> {
    const wantVisible =
      options?.bringToFront === true || options?.headless === false;
    if (this.activeTab?.isConnected()) {
      if (wantVisible && this.headlessMode) {
        await this.close();
      } else {
        if (options?.bringToFront) await this.activeTab.bringToFront();
        return this.activeTab;
      }
    }
    if (this.launching) {
      const pendingTab = await this.launching;
      if (wantVisible && this.headlessMode) {
        await this.close();
      } else {
        if (options?.bringToFront) await pendingTab.bringToFront();
        return pendingTab;
      }
    }
    this.launching = this.launchOrAttach(options).finally(() => {
      this.launching = null;
    });
    return this.launching;
  }

  private async launchOrAttach(options?: {
    openUrl?: string;
    bringToFront?: boolean;
    headless?: boolean;
  }): Promise<XhsBrowserTab> {
    const openUrl = options?.openUrl || 'https://www.xiaohongshu.com/';
    const headless =
      options?.bringToFront === true ? false : (options?.headless ?? true);
    if (this.isRunning() && this.debugPort) {
      if (!headless && this.headlessMode) {
        await this.close();
      } else {
        const attached = await this.attachToPort(
          this.debugPort,
          openUrl,
          this.headlessMode,
        );
        if (attached) {
          if (options?.bringToFront) await attached.bringToFront();
          return attached;
        }
        await this.close();
      }
    }
    const candidate = this.detectBrowser();
    if (!candidate) {
      throw new XhsSubscriptionError('XHS_SOURCE_UNCONFIGURED');
    }
    mkdirSync(this.profileDir, { recursive: true });
    const port = await findFreeLocalPort();
    const args = [
      ...(headless ? ['--headless=new'] : []),
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${this.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--window-size=1280,860',
      openUrl,
    ];
    const child = spawn(candidate.executablePath, args, {
      detached: false,
      stdio: 'ignore',
      windowsHide: headless,
    });
    this.child = child;
    this.debugPort = port;
    this.headlessMode = headless;
    child.once('exit', () => {
      if (this.child === child) {
        this.child = null;
        this.debugPort = null;
        this.headlessMode = false;
        if (this.activeTab) {
          void this.activeTab.close();
          this.activeTab = null;
        }
        for (const listener of [...this.exitListeners]) {
          try {
            listener();
          } catch {
            /* isolate listener errors */
          }
        }
      }
    });

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (!this.isRunning()) {
        throw new XhsSubscriptionError('XHS_SOURCE_TRANSPORT_BLOCKED');
      }
      const tab = await this.attachToPort(port, openUrl, headless);
      if (tab) {
        if (options?.bringToFront) await tab.bringToFront();
        return tab;
      }
      await sleep(250);
    }
    await this.close();
    throw new XhsSubscriptionError('XHS_SOURCE_TRANSPORT_BLOCKED');
  }

  private async attachToPort(
    port: number,
    openUrl: string,
    stripHeadlessUa: boolean,
  ): Promise<CdpTabSession | null> {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (!response.ok) return null;
      const targets = (await response.json()) as Array<{
        type?: string;
        url?: string;
        webSocketDebuggerUrl?: string;
      }>;
      let target =
        targets.find(
          (t) =>
            t.type === 'page' &&
            typeof t.webSocketDebuggerUrl === 'string' &&
            (t.url ?? '').includes('xiaohongshu.com'),
        ) ??
        targets.find(
          (t) =>
            t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string',
        );
      if (!target) {
        const created = await fetch(
          `http://127.0.0.1:${port}/json/new?${encodeURIComponent(openUrl)}`,
          { method: 'PUT', signal: AbortSignal.timeout(3_000) },
        ).catch(() => null);
        if (created?.ok) {
          target = (await created.json()) as any;
        }
      }
      if (!target?.webSocketDebuggerUrl) return null;
      const tab = await CdpTabSession.connect(
        target.webSocketDebuggerUrl,
        () => {
          if (this.activeTab === tab) {
            this.activeTab = null;
          }
        },
        { stripHeadlessUa },
      );
      this.activeTab = tab;
      return tab;
    } catch {
      return null;
    }
  }

  async close(): Promise<void> {
    const tab = this.activeTab;
    const child = this.child;
    this.activeTab = null;
    this.child = null;
    this.debugPort = null;
    this.headlessMode = false;
    if (tab?.isConnected()) {
      await tab.send('Browser.close', undefined, 2_500).catch(() => {});
    }
    if (tab) {
      await tab.close().catch(() => {});
    }
    if (child && !child.killed && child.exitCode === null) {
      const exited = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
      await Promise.race([exited, sleep(3_000)]);
      if (!child.killed && child.exitCode === null) {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        await Promise.race([exited, sleep(600)]);
      }
    }
  }
}
