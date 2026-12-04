import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { withFixtureMigrationConnection } from '../../test/fixture-migration-connection';
import { splitSqliteStatements } from '../../../../scripts/sqlite-statements.cjs';
import {
  type BrowserCandidate,
  type BrowserCookie,
  type CapturedNetworkJson,
  type XhsBrowserLauncher,
  type XhsBrowserTab,
} from './xhs-browser-cdp';
import { XhsBrowserSource } from './xhs-browser-source';
import { XhsSourceRouter } from './xhs-source-router';
import { XhsSubscriptionService } from './xhs-subscription.service';
import { readLegacyXhsSourceFence } from './xhs-legacy-source-fence';
import { scheduledTaskId } from './xhs-scheduled-admission';

class FakeBrowserTab implements XhsBrowserTab {
  connected = true;
  broughtToFront = 0;
  navigatedUrls: string[] = [];
  cookies: BrowserCookie[] = [
    {
      name: 'web_session',
      value: 'synthetic-web-session',
      domain: '.xiaohongshu.com',
    },
    { name: 'a1', value: 'synthetic-a1', domain: '.xiaohongshu.com' },
  ];
  guardState: { href: string; hasCaptcha: boolean; hasLoginModal: boolean } = {
    href: 'https://www.xiaohongshu.com/',
    hasCaptcha: false,
    hasLoginModal: false,
  };
  onNavigate?: (url: string, emit: (item: CapturedNetworkJson) => void) => void;
  onScroll?: (emit: (item: CapturedNetworkJson) => void) => void;
  initialStateValues: Record<string, unknown> = {};

  private readonly watchers = new Set<{
    predicate: (url: string) => boolean;
    onCapture: (item: CapturedNetworkJson) => void;
  }>();

  isConnected(): boolean {
    return this.connected;
  }

  async currentUrl(): Promise<string> {
    return this.guardState.href;
  }

  private emit(item: CapturedNetworkJson) {
    for (const watcher of [...this.watchers]) {
      if (watcher.predicate(item.url)) {
        watcher.onCapture(item);
      }
    }
  }

  async navigate(url: string): Promise<void> {
    this.navigatedUrls.push(url);
    this.guardState.href = url;
    this.onNavigate?.(url, (item) => this.emit(item));
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    if (expression.includes('hasCaptcha')) {
      return { ...this.guardState } as T;
    }
    if (expression.includes('window.scroll')) {
      this.onScroll?.((item) => this.emit(item));
      return undefined as T;
    }
    if (expression.includes('userPageData')) {
      return (this.initialStateValues.profile ?? null) as T;
    }
    if (expression.includes('noteDetailMap')) {
      return (this.initialStateValues.noteDetail ?? null) as T;
    }
    if (expression.includes('noteHasMore')) {
      return (this.initialStateValues.notes ?? null) as T;
    }
    return undefined as T;
  }

  async bringToFront(): Promise<void> {
    this.broughtToFront++;
  }

  async getCookies(): Promise<BrowserCookie[]> {
    return [...this.cookies];
  }

  watchNetworkJson(
    predicate: (url: string) => boolean,
    onCapture: (item: CapturedNetworkJson) => void,
  ): () => void {
    const entry = { predicate, onCapture };
    this.watchers.add(entry);
    return () => {
      this.watchers.delete(entry);
    };
  }

  async close(): Promise<void> {
    this.connected = false;
  }
}

class FakeBrowserLauncher implements XhsBrowserLauncher {
  readonly profileDir = path.join(os.tmpdir(), 'xhs-browser-test-profile');
  browser: BrowserCandidate | null = {
    name: 'Microsoft Edge',
    executablePath:
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  };
  running = false;
  headless = false;
  closeCalls = 0;
  ensureTabCalls: Array<{
    openUrl?: string;
    bringToFront?: boolean;
    headless?: boolean;
  }> = [];
  tab = new FakeBrowserTab();
  private readonly exitListeners = new Set<() => void>();

  detectBrowser(): BrowserCandidate | null {
    return this.browser;
  }

  async ensureTab(options?: {
    openUrl?: string;
    bringToFront?: boolean;
    headless?: boolean;
  }): Promise<XhsBrowserTab> {
    this.ensureTabCalls.push({ ...(options ?? {}) });
    this.running = true;
    this.headless =
      options?.bringToFront === true ? false : (options?.headless ?? true);
    this.tab.connected = true;
    if (options?.bringToFront) await this.tab.bringToFront();
    return this.tab;
  }

  getActiveTab(): XhsBrowserTab | null {
    return this.running && this.tab.isConnected() ? this.tab : null;
  }

  isRunning(): boolean {
    return this.running;
  }

  isHeadless(): boolean {
    return this.running && this.headless;
  }

  onExit(listener: () => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  simulateExternalClose() {
    this.running = false;
    this.headless = false;
    this.tab.connected = false;
    for (const listener of [...this.exitListeners]) {
      listener();
    }
  }

  async close(): Promise<void> {
    this.closeCalls++;
    this.running = false;
    this.headless = false;
    await this.tab.close();
  }
}

describe('XhsBrowserSource, XhsSourceRouter and clearStaleLocalFence', () => {
  it('resolves profile, reuses captured first page without re-navigating, scrolls for page 2, and captures note detail', async () => {
    const launcher = new FakeBrowserLauncher();
    const authorId = 'author_cdp_1';
    launcher.tab.onNavigate = (url, emit) => {
      if (url.includes(`/user/profile/${authorId}`)) {
        emit({
          url: `https://edith.xiaohongshu.com/api/sns/web/v1/user/otherinfo?target_user_id=${authorId}`,
          status: 200,
          body: {
            success: true,
            code: 0,
            data: {
              result: { success: true, code: 0 },
              basic_info: {
                nickname: 'CDP博主',
                red_id: 'red123',
                images: 'https://sns-avatar-qc.xhscdn.com/avatar/demo.jpg',
              },
              interactions: [
                { type: 'fans', count: '1200' },
                { type: 'follows', count: '30' },
                { type: 'interaction', count: '5600' },
              ],
            },
          },
        });
        emit({
          url: `https://edith.xiaohongshu.com/api/sns/web/v1/user_posted?user_id=${authorId}&cursor=`,
          status: 200,
          body: {
            success: true,
            code: 0,
            data: {
              notes: [
                {
                  note_id: 'n1',
                  display_title: 'Note One',
                  type: 'normal',
                  xsec_token: 'tok-n1',
                  user: { user_id: authorId },
                  interact_info: { liked_count: '42' },
                },
              ],
              has_more: true,
              cursor: 'cursor-p2',
            },
          },
        });
      } else if (url.includes('/explore/n1')) {
        emit({
          url: 'https://edith.xiaohongshu.com/api/sns/web/v1/feed',
          status: 200,
          body: {
            success: true,
            code: 0,
            data: {
              items: [
                {
                  id: 'n1',
                  note_card: {
                    note_id: 'n1',
                    type: 'normal',
                    title: 'Note One',
                    desc: 'Body text',
                    time: 1700000500000,
                    user: { user_id: authorId, nickname: 'CDP博主' },
                    interact_info: {
                      liked_count: '42',
                      collected_count: '8',
                      share_count: '3',
                      comment_count: '5',
                    },
                  },
                },
              ],
            },
          },
        });
      }
    };
    launcher.tab.onScroll = (emit) => {
      emit({
        url: `https://edith.xiaohongshu.com/api/sns/web/v1/user_posted?user_id=${authorId}&cursor=cursor-p2`,
        status: 200,
        body: {
          success: true,
          code: 0,
          data: {
            notes: [
              {
                note_id: 'n2',
                display_title: 'Note Two',
                type: 'normal',
                xsec_token: 'tok-n2',
                user: { user_id: authorId },
              },
            ],
            has_more: false,
            cursor: '',
          },
        },
      });
    };

    const source = new XhsBrowserSource({
      launcher,
      minIntervalMs: 0,
      maxIntervalMs: 0,
    });

    const resolved = await source.resolve(
      `https://www.xiaohongshu.com/user/profile/${authorId}`,
    );
    expect(resolved.inputKind).toBe('profile');
    expect(resolved.author.name).toBe('CDP博主');
    expect(launcher.tab.navigatedUrls).toHaveLength(1);

    // Page 1 must reuse the captured user_posted response without re-navigating.
    const page1 = await source.list(authorId, null);
    expect(page1.notes.map((n) => n.noteId)).toEqual(['n1']);
    expect(page1.nextCursor).toBe('cursor-p2');
    expect(launcher.tab.navigatedUrls).toHaveLength(1);

    // Page 2 scrolls the already open profile page.
    const page2 = await source.list(authorId, 'cursor-p2');
    expect(page2.notes.map((n) => n.noteId)).toEqual(['n2']);
    expect(page2.nextCursor).toBeNull();
    expect(launcher.tab.navigatedUrls).toHaveLength(1);

    // Cached original link carries the real xsec_token from list capture.
    expect(source.cachedOriginalLink(authorId, 'n1')).toEqual({
      state: 'ready',
      url: 'https://www.xiaohongshu.com/explore/n1?xsec_token=tok-n1&xsec_source=pc_user',
    });

    // Basic detail navigates to the note URL and parses engagement + publishTime.
    const detail = await source.basicDetail(authorId, 'n1');
    expect(detail.publishedAt).toBe(1700000500);
    expect(detail.metrics.values).toEqual({
      likes: 42,
      collects: 8,
      shares: 3,
      comments: 5,
    });
  });

  it('pauses and brings browser window to front on missing login or official verification without bypassing', async () => {
    const launcher = new FakeBrowserLauncher();
    launcher.tab.cookies = [];
    const source = new XhsBrowserSource({
      launcher,
      minIntervalMs: 0,
      maxIntervalMs: 0,
    });

    await expect(source.list('author_unauth', null)).rejects.toThrow(
      'XHS_SESSION_REQUIRED',
    );
    expect(launcher.tab.broughtToFront).toBeGreaterThanOrEqual(1);
    expect((await source.sourceRiskStatus()).code).toBe(
      'XHS_SOURCE_AUTHENTICATION_BLOCKED',
    );

    // User logs in manually in the visible browser window.
    launcher.tab.cookies = [
      {
        name: 'web_session',
        value: 'user-session',
        domain: '.xiaohongshu.com',
      },
      { name: 'a1', value: 'user-a1', domain: '.xiaohongshu.com' },
    ];
    expect((await source.sourceRiskStatus()).state).toBe('clear');

    // Official verification (HTTP 461 / captcha) triggers verification pause and brings window forward.
    launcher.tab.onNavigate = (_url, emit) => {
      emit({
        url: 'https://edith.xiaohongshu.com/api/sns/web/v1/user_posted?user_id=author_cap',
        status: 461,
        body: { success: false, code: -1, msg: 'captcha required' },
      });
    };
    await expect(source.list('author_cap', null)).rejects.toThrow(
      'XHS_SOURCE_VERIFICATION_BLOCKED',
    );
    expect(source.hasBlockingSourceState()).toBe(true);
    expect(
      launcher.ensureTabCalls.some(
        (call) => call.headless === false && call.bringToFront === true,
      ),
    ).toBe(true);

    // Manually closing the visible window resets transient pause state so next sync checks silently.
    launcher.simulateExternalClose();
    expect(source.hasBlockingSourceState()).toBe(false);
    expect((await source.sourceRiskStatus()).state).toBe('clear');
  });

  it('runs routine sync silently in headless mode and transparently recovers if the browser closes mid-sync', async () => {
    const launcher = new FakeBrowserLauncher();
    const authorId = 'author_recover_1';
    let navAttempt = 0;
    launcher.tab.onNavigate = (_url, emit) => {
      navAttempt++;
      if (navAttempt === 1) {
        launcher.tab.connected = false;
        throw new Error('CDP connection closed');
      }
      emit({
        url: `https://edith.xiaohongshu.com/api/sns/web/v1/user_posted?user_id=${authorId}&cursor=`,
        status: 200,
        body: {
          success: true,
          code: 0,
          data: {
            notes: [
              {
                note_id: 'recover_n1',
                display_title: 'Recovered Note',
                type: 'normal',
                xsec_token: 'tok-recover',
                user: { user_id: authorId },
              },
            ],
            has_more: false,
            cursor: '',
          },
        },
      });
    };

    const source = new XhsBrowserSource({
      launcher,
      minIntervalMs: 0,
      maxIntervalMs: 0,
    });
    const page = await source.list(authorId, null);
    expect(page.notes.map((n) => n.noteId)).toEqual(['recover_n1']);
    expect(launcher.closeCalls).toBe(1);
    expect(launcher.ensureTabCalls).toHaveLength(2);
    expect(launcher.ensureTabCalls.every((c) => c.headless === true)).toBe(
      true,
    );
  });

  it('persists XhsSourceRouter mode and defaults to browser mode', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-mode-'));
    const configFile = path.join(dir, 'xhs-source-mode.json');
    const launcher = new FakeBrowserLauncher();
    const browser = new XhsBrowserSource({
      launcher,
      minIntervalMs: 0,
      maxIntervalMs: 0,
    });
    const fakeProtocol: any = {
      capability: () => ({
        sourceConfigured: false,
        canSubscribe: false,
        canRefresh: false,
        canDownload: false,
        message: 'protocol-disconnected',
      }),
      sourceRiskStatus: async () => ({
        state: 'clear',
        code: null,
        httpStatus: null,
        endpoint: null,
        retryAfterMs: 0,
      }),
    };

    try {
      const router1 = new XhsSourceRouter(browser, fakeProtocol, configFile);
      expect(router1.getMode()).toBe('browser');
      expect(router1.capability().sourceMode).toBe('browser');

      router1.setMode('protocol');
      expect(router1.getMode()).toBe('protocol');
      expect(router1.capability().sourceMode).toBe('protocol');

      const router2 = new XhsSourceRouter(browser, fakeProtocol, configFile);
      expect(router2.getMode()).toBe('protocol');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('clearStaleLocalFence unblocks stopped batch tasks with stale sourceActive', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xhs-fence-clear-'));
    const sqliteUrl =
      'file:' + path.join(dir, 'test.sqlite').replace(/\\/g, '/');
    const db = new PrismaClient({
      datasources: { db: { url: sqliteUrl } },
    });
    try {
      const migrationsDir = path.resolve(__dirname, '../../prisma/migrations');
      await withFixtureMigrationConnection(sqliteUrl, async (client) => {
        const entries = (await fs.readdir(migrationsDir)).sort();
        for (const entry of entries) {
          if (!(await fs.stat(path.join(migrationsDir, entry))).isDirectory())
            continue;
          const sqlPath = path.join(migrationsDir, entry, 'migration.sql');
          const sql = await fs.readFile(sqlPath, 'utf8');
          for (const stmt of splitSqliteStatements(sql)
            .map((s) => s.trim())
            .filter(Boolean)) {
            await client.$executeRawUnsafe(stmt);
          }
        }
      });
      await db.$connect();
      {
        const c1 = randomUUID();
        const batchId = randomUUID();
        const taskId = scheduledTaskId(`batch/${batchId}`, c1, 'basic');
        await db.xhsCreator.create({
          data: {
            id: c1,
            displayName: 'Stale Fence Creator',
            profileUrl: 'https://www.xiaohongshu.com/user/profile/a_stale',
            externalAuthorId: 'a_stale',
            enabled: true,
          },
        });
        const stuckDoc = {
          taskId,
          creatorId: c1,
          kind: 'list',
          state: 'partial',
          noteIds: [],
          items: {},
          total: 10,
          completed: 5,
          skipped: 0,
          failed: 5,
          remaining: 0,
          message: '部分完成，请检查剩余项目。',
          sourceActive: {
            fingerprint: 'a'.repeat(64),
            phase: 'detail',
            targetHash: 'b'.repeat(64),
            cursorHash: 'c'.repeat(64),
            owner: randomUUID(),
            outcome: 'started',
          },
        };
        await db.$executeRaw`INSERT INTO xhs_refresh_batches(id,state,created_at) VALUES(${batchId},'stopped',${Date.now()})`;
        await db.$executeRaw`INSERT INTO xhs_refresh_batch_items(batch_id,position,creator_id,operation_id,state) VALUES(${batchId},0,${c1},${taskId},'reserved')`;
        await db.$executeRaw`INSERT INTO xhs_subscription_tasks(id,creator_id,state,document,updated_at) VALUES(${taskId},${c1},'partial',${JSON.stringify(stuckDoc)},${BigInt(Date.now())})`;

        expect(await readLegacyXhsSourceFence(db as any)).toEqual({
          state: 'blocked',
          reason: 'state',
        });

        const service = new XhsSubscriptionService(db as any);
        const cleared = await service.clearStaleLocalFence();
        expect(cleared.clearedTasks).toBe(1);
        expect(cleared.riskReset).toBe(true);
        expect(await readLegacyXhsSourceFence(db as any)).toEqual({
          state: 'clear',
        });
      }
    } finally {
      await db.$disconnect();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
