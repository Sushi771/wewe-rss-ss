import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  createLocalXhsSubscriptionRuntime,
  XhsSubscriptionRuntime,
} from './xhs-subscription-runtime';
import { XhsDpapiSessionVault } from './xhs-session-vault';

describe('XHS deferred startup restore synchronization', () => {
  it('waits for deferred startup restore before exposing capability', async () => {
    let releaseRestore!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    const vault = {
      status: jest.fn(async () => ({ stored: true })),
      load: jest.fn(async () => ({
        a1: 'synthetic-a1',
        web_session: 'synthetic-session',
      })),
      store: jest.fn(async () => {}),
      disconnect: jest.fn(async () => {}),
      inspect: jest.fn(async () => ({
        stored: true,
        autoRestore: true,
        needsReconnect: false,
      })),
      loadForAutoRestore: jest.fn(async () => {
        await gate;
        return {
          autoRestore: true,
          needsReconnect: false,
          cookies: {
            a1: 'synthetic-a1',
            web_session: 'synthetic-session',
          },
        };
      }),
    };
    const runtime = new XhsSubscriptionRuntime({
      enabled: () => true,
      vault,
      deferStartupRestore: true,
    });

    runtime.onModuleInit();
    // Before startup restore completes, synchronous capability reflects not-yet-connected state.
    expect(runtime.capability()).toMatchObject({
      connected: false,
      canRefresh: false,
    });

    const waitPromise = runtime.waitForStartupRestore();
    releaseRestore();
    await waitPromise;

    expect(runtime.capability()).toMatchObject({
      connected: true,
      canRefresh: true,
      canSubscribe: true,
      restartRequiresReparse: false,
    });
    expect(vault.loadForAutoRestore).toHaveBeenCalledTimes(1);
    expect(vault.load).not.toHaveBeenCalled();

    const status = await runtime.connectionStatus();
    expect(status).toMatchObject({
      connected: true,
      sessionPresent: true,
      stored: true,
      persistence: {
        autoRestore: true,
        needsReconnect: false,
        restoreFailed: false,
      },
    });
    expect(vault.inspect).toHaveBeenCalledTimes(1);
    expect(vault.status).not.toHaveBeenCalled();

    runtime.onModuleDestroy();
  });

  it('still enforces persisted source risk cooldowns when restoring via loadForAutoRestore', async () => {
    const vault = {
      status: jest.fn(async () => ({ stored: true })),
      load: jest.fn(async () => ({
        a1: 'synthetic-a1',
        web_session: 'synthetic-session',
      })),
      store: jest.fn(async () => {}),
      disconnect: jest.fn(async () => {}),
      loadForAutoRestore: jest.fn(async () => ({
        autoRestore: true,
        needsReconnect: false,
        cookies: {
          a1: 'synthetic-a1',
          web_session: 'synthetic-session',
        },
      })),
    };
    const riskStore = {
      recoverOnStartup: jest.fn(async () => false),
      read: jest.fn(async () => 'XHS_SOURCE_VERIFICATION_BLOCKED'),
      status: jest.fn(async () => ({
        state: 'blocked',
        code: 'XHS_SOURCE_VERIFICATION_BLOCKED',
        httpStatus: 461,
        endpoint: 'list',
        retryAfterMs: 60000,
      })),
      reset: jest.fn(async () => ({
        previousState: 'blocked',
        previousCode: 'XHS_SOURCE_VERIFICATION_BLOCKED',
        state: 'clear' as const,
      })),
      clear: jest.fn(async () => ({
        previousState: 'blocked',
        previousCode: 'XHS_SOURCE_VERIFICATION_BLOCKED',
        state: 'clear' as const,
      })),
      begin: jest.fn(),
      finish: jest.fn(),
      recordFailure: jest.fn(),
    };
    const runtime = new XhsSubscriptionRuntime({
      enabled: () => true,
      vault,
      requirePersistentRisk: true,
      deferStartupRestore: true,
    });
    runtime.bindRiskStore(riskStore as any);

    runtime.onModuleInit();
    await runtime.waitForStartupRestore();

    expect(runtime.capability()).toMatchObject({
      connected: true,
      canRefresh: false,
    });
    expect(riskStore.recoverOnStartup).toHaveBeenCalledTimes(1);
    expect(riskStore.read).toHaveBeenCalledTimes(1);

    runtime.onModuleDestroy();
  });

  it('resolves relative DATABASE_URL when creating local DPAPI vault', async () => {
    if (process.platform !== 'win32') return;
    const tempDir = await fs.mkdtemp(path.join(tmpdir(), 'wewe-xhs-rel-db-'));
    const dbPath = path.join(tempDir, 'test.db');
    await fs.writeFile(dbPath, '');
    const rel = path
      .relative(path.join(process.cwd(), 'prisma'), dbPath)
      .replace(/\\/g, '/');

    const prevDb = process.env.DATABASE_URL;
    const prevLive = process.env.XHS_SUBSCRIPTION_LIVE_ENABLED;
    process.env.DATABASE_URL = `file:${rel}`;
    process.env.XHS_SUBSCRIPTION_LIVE_ENABLED = '1';

    let runtime: XhsSubscriptionRuntime | undefined;
    try {
      runtime = createLocalXhsSubscriptionRuntime();
      const options = (runtime as any).options;
      expect(options.vault).toBeInstanceOf(XhsDpapiSessionVault);
      expect(options.vault.file).toBe(
        path.join(tempDir, '.wewe-xhs-session', 'session.dpapi'),
      );
    } finally {
      runtime?.onModuleDestroy();
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
      if (prevLive === undefined)
        delete process.env.XHS_SUBSCRIPTION_LIVE_ENABLED;
      else process.env.XHS_SUBSCRIPTION_LIVE_ENABLED = prevLive;
      const leases: Map<string, { autoClose?: () => void }> | undefined = (
        globalThis as any
      )[Symbol.for('wewe.project-writer-leases.v1')];
      if (leases) {
        for (const [k, lease] of leases.entries()) {
          if (k.toLowerCase().includes(tempDir.toLowerCase())) {
            try {
              lease.autoClose?.();
            } catch {
              // ignore
            }
            leases.delete(k);
          }
        }
      }
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
