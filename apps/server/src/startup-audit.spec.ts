import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import {
  startupAuditHttpGuard,
  assertDatabaseWritesAllowed,
  databaseWritesAllowed,
  waitForStartupAudit,
  startupMessage,
  startSnapshotsAfterStartupAudit,
} from './startup-audit';
import { PrismaService } from './prisma/prisma.service';
import { TrpcService } from './trpc/trpc.service';
import * as dailyBackup from './collection/daily-sqlite-backup';
import { projectWriterGate } from './collection/project-writer-boundary';

describe('startup audit lifecycle', () => {
  const global = globalThis as any;
  afterEach(() => {
    delete global.__weweStartupAudit;
    jest.restoreAllMocks();
  });

  function request(reqPath: string, method = 'GET', query = {}) {
    const res: any = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      setHeader: jest.fn(),
    };
    const next = jest.fn();
    startupAuditHttpGuard({ path: reqPath, method, query } as any, res, next);
    return { res, next };
  }

  it('the status read returns dailyBackupPublicStatus without exposing private fields', () => {
    const spy = jest
      .spyOn(dailyBackup, 'dailyBackupPublicStatus')
      .mockReturnValue({
        status: 'normal',
        normalCopies: 3,
        pendingCopies: 0,
        lastGeneratedAtMs: 10,
        lastVerifiedAtMs: 20,
        coverageAtMs: 10,
        generationPaused: false,
        retentionDays: 7,
      } as any);
    const payload = request('/startup-status').res.json.mock.calls[0][0];
    expect(payload.periodicBackup).toMatchObject({
      normalCopies: 3,
      pendingCopies: 0,
    });
    spy.mockReturnValue(null);
    expect(
      request('/startup-status').res.json.mock.calls[0][0].periodicBackup,
    ).toBeNull();
  });

  it('keeps cached reads, independent settings and private login usable; blocks write-triggering HTTP before side effects', async () => {
    global.__weweStartupAudit = {
      status: 'verifying',
      ready: Promise.resolve(false),
    };
    for (const p of [
      '/dash/tools/article-download',
      '/feeds/f.rss',
      '/download/article/single-tasks',
      '/offline/feed/f.zip',
    ])
      expect(request(p).next).toHaveBeenCalled();
    for (const p of [
      '/auth/login',
      '/auth/logout',
      '/download/article/settings',
      '/download/article/directory',
      '/trpc/feed.list',
      '/download/article/single-task/abcdef-1234/cancel',
    ])
      expect(request(p, 'POST').next).toHaveBeenCalled();
    for (const req of [
      request('/download/article', 'POST'),
      request('/feeds/f.rss', 'GET', { update: '1' }),
    ]) {
      expect(req.next).not.toHaveBeenCalled();
      expect(req.res.status).toHaveBeenCalledWith(503);
    }
    expect(databaseWritesAllowed()).toBe(false);
    expect(await waitForStartupAudit()).toBe(false);
    expect(() => assertDatabaseWritesAllowed()).toThrow('正在检查');
    global.__weweStartupAudit.status = 'failed';
    expect(() => assertDatabaseWritesAllowed()).toThrow('检查失败');
    global.__weweStartupAudit.status = 'ready';
    expect(request('/download/article', 'POST').next).toHaveBeenCalled();
    expect(() => assertDatabaseWritesAllowed()).not.toThrow();
  });

  it('status never claims completion or exposes raw paths and diagnostics while verifying or failed', () => {
    for (const status of ['verifying', 'failed']) {
      global.__weweStartupAudit = {
        status,
        secret: 'private-token',
        path: 'private-path',
      };
      const { res } = request('/startup-status');
      const payload = res.json.mock.calls[0][0];
      expect(payload.status).toBe(status);
      expect(payload.writesAllowed).toBe(false);
      expect(JSON.stringify(payload)).not.toContain('private-');
    }
  });

  it('Prisma middleware protects nested/raw/background writes and restores them only after success', async () => {
    const previousUrl = process.env.DATABASE_URL;
    const directory = fs.mkdtempSync(
      path.join(tmpdir(), 'wewe-startup-middleware-'),
    );
    const database = path.join(directory, 'fixture.sqlite');
    fs.writeFileSync(database, '', { flag: 'wx' });
    const url = `file:${database.replace(/\\/g, '/')}`;
    process.env.DATABASE_URL = url;
    const lease = projectWriterGate().writerForUrl(url);
    let middleware: any;
    jest.spyOn(PrismaService.prototype, '$use').mockImplementation((fn) => {
      middleware = fn;
    });
    let client: PrismaService | undefined;
    try {
      client = new PrismaService();
      const next = jest.fn(async () => 'executed');
      global.__weweStartupAudit = { status: 'verifying' };
      expect(await middleware({ action: 'findMany' }, next)).toBe('executed');
      for (const action of [
        'create',
        'update',
        'upsert',
        'deleteMany',
        'executeRaw',
        'queryRaw',
      ])
        await expect(middleware({ action }, next)).rejects.toThrow('正在检查');
      global.__weweStartupAudit.status = 'failed';
      await expect(middleware({ action: 'update' }, next)).rejects.toThrow(
        '检查失败',
      );
      expect(next).toHaveBeenCalledTimes(1);
      global.__weweStartupAudit.status = 'ready';
      expect(await middleware({ action: 'update' }, next)).toBe('executed');
      expect(next).toHaveBeenCalledTimes(2);
    } finally {
      await client?.$disconnect();
      await lease.close();
      if (previousUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousUrl;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('tRPC batched queries remain usable and mutations/GET login-result cannot start protected work', async () => {
    const service = new TrpcService(
      {} as any,
      {
        get: (key: string) =>
          key === 'platform'
            ? { url: 'http://127.0.0.1:1' }
            : { updateDelayTime: 60 },
      } as any,
      {} as any,
    );
    const work = jest.fn(() => 'done');
    const router = service.router({
      feed: service.router({
        list: service.protectedProcedure.query(work),
        update: service.protectedProcedure.mutation(work),
        stopSubscriptionBatch: service.protectedProcedure.mutation(work),
      }),
      platform: service.router({
        getLoginResult: service.protectedProcedure.query(work),
      }),
    });
    const caller = router.createCaller({});
    global.__weweStartupAudit = { status: 'verifying' };
    expect(await caller.feed.list()).toBe('done');
    expect(await caller.feed.stopSubscriptionBatch()).toBe('done');
    await expect(caller.feed.update()).rejects.toThrow('正在检查');
    expect(work).toHaveBeenCalledTimes(2);
    global.__weweStartupAudit.status = 'ready';
    expect(await caller.feed.update()).toBe('done');
  });

  it('starts daily snapshots only after startup audit finishes cleanly', async () => {
    let finish!: (ok: boolean) => void;
    const start = jest.fn();
    global.__weweStartupAudit = {
      status: 'verifying',
      start,
      ready: new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
    };
    const startSnapshots = jest.fn(async () => undefined);
    const pending = startSnapshotsAfterStartupAudit(startSnapshots);
    expect(start).toHaveBeenCalledTimes(1);
    expect(startSnapshots).not.toHaveBeenCalled();
    global.__weweStartupAudit.status = 'ready';
    finish(true);
    await expect(pending).resolves.toBe(true);
    expect(startSnapshots).toHaveBeenCalledTimes(1);
  });

  it('treats space-budget-exceeded audit as writable and keeps UI usable', () => {
    global.__weweStartupAudit = {
      status: 'failed',
      reason: 'space-budget-exceeded',
    };
    expect(databaseWritesAllowed()).toBe(true);
    expect(startupMessage()).toBe('');
  });
});
