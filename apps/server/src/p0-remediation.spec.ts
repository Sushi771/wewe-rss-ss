import { ExecutionContext } from '@nestjs/common';
import { CacheSyncEngine } from './feeds/cache-sync-engine';
import { Wechat2RssSourceStoppedError } from './collection/providers/wechat2rss';
import { FeedAuthGuard, HttpAuthGuard } from './http-auth.guard';
import { privateAccessGuard, newSession } from './private-access';
import { Request, Response } from 'express';

describe('P0 remediation regressions', () => {
  const prevEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...prevEnv };
    jest.restoreAllMocks();
  });

  it('REM-04: CacheSyncEngine backs off on transient gate contention without permanently latching source-blocked', async () => {
    let now = 1_700_000_000_000;
    let calls = 0;
    const engine = new CacheSyncEngine({
      now: () => now,
      sourceStopped: async () => false,
      list: async () => {
        calls++;
        if (calls === 1) throw new Wechat2RssSourceStoppedError(true);
        return [];
      },
      localFeeds: async () => [],
      read: async () => {
        throw new Error('unused');
      },
      sync: async () => ({}),
    });

    await engine.tick();
    expect(calls).toBe(1);

    // After 5s backoff, engine recovers cleanly instead of staying dead forever.
    now += 6000;
    await engine.tick();
    expect(calls).toBe(2);
    engine.close();
  });

  it('REM-07: HttpAuthGuard enforces AUTH_CODE when configured and allows local desktop without AUTH_CODE', () => {
    const guard = new HttpAuthGuard();
    const makeCtx = (
      headers: Record<string, string> = {},
      query: Record<string, string> = {},
    ) =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({ headers, query }),
        }),
      }) as unknown as ExecutionContext;

    delete process.env.PRIVATE_ONLINE_MODE;
    delete process.env.AUTH_CODE;
    expect(guard.canActivate(makeCtx())).toBe(true);

    process.env.AUTH_CODE = 'my-secret-code';
    expect(() => guard.canActivate(makeCtx())).toThrow();
    expect(
      guard.canActivate(makeCtx({ authorization: 'my-secret-code' })),
    ).toBe(true);
    expect(guard.canActivate(makeCtx({}, { token: 'my-secret-code' }))).toBe(
      true,
    );
  });

  it('REM-07: FeedAuthGuard remains backwards compatible by default and enforces FEED_TOKEN when configured', () => {
    const guard = new FeedAuthGuard();
    const makeCtx = (
      headers: Record<string, string> = {},
      query: Record<string, string> = {},
    ) =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({ headers, query }),
        }),
      }) as unknown as ExecutionContext;

    delete process.env.PRIVATE_ONLINE_MODE;
    delete process.env.FEED_TOKEN;
    delete process.env.FEED_AUTH_REQUIRED;
    process.env.AUTH_CODE = 'my-secret-code';
    expect(guard.canActivate(makeCtx())).toBe(true);

    process.env.FEED_TOKEN = 'rss-secret-token';
    expect(() => guard.canActivate(makeCtx())).toThrow();
    expect(guard.canActivate(makeCtx({}, { token: 'rss-secret-token' }))).toBe(
      true,
    );
  });

  it('REM-07: privateAccessGuard rejects cross-origin mutations even when SERVER_ORIGIN_URL is omitted', () => {
    process.env.PRIVATE_ONLINE_MODE = '1';
    process.env.AUTH_CODE = 'correct-private-code-over-24-characters';
    delete process.env.SERVER_ORIGIN_URL;

    const req = {
      path: '/trpc/feed.delete',
      method: 'POST',
      protocol: 'https',
      headers: {
        host: 'my.example.com',
        origin: 'https://evil.example.com',
        cookie: `wewe_private_session=${newSession()}`,
      },
    } as unknown as Request;
    const res = {
      status: jest.fn().mockReturnThis(),
      send: jest.fn().mockReturnThis(),
      redirect: jest.fn().mockReturnThis(),
    } as unknown as Response;
    const next = jest.fn();

    privateAccessGuard(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});
