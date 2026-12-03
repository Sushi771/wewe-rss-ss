import { withFixtureMigrationConnection } from '../../test/fixture-migration-connection';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { splitSqliteStatements } from '../../../../scripts/sqlite-statements.cjs';
import { XhsSourceRiskStore } from './xhs-source-risk-store';
import { XhsSubscriptionRuntime } from './xhs-subscription-runtime';
import {
  bindXhsFullHistoryRuntime,
  bindXhsSourceTotalBudget,
  nextXhsSourceCooldownMs,
  XHS_DEFAULT_INTERVAL_MAX_MS,
  XHS_DEFAULT_INTERVAL_MIN_MS,
} from './xhs-source-request-policy';
import { XhsSubscriptionService } from './xhs-subscription.service';
import { XiaohongshuBatches } from './xiaohongshu-batches';
import { readLegacyXhsSourceFence } from './xhs-legacy-source-fence';
import { scheduledTaskId } from './xhs-scheduled-admission';

jest.setTimeout(30000);

describe('Xiaohongshu batch refresh, early stop and randomized cooldown', () => {
  it('randomizes default 2000ms and legacy 5000ms intervals into [2000, 3000] while preserving explicit test intervals', () => {
    expect(nextXhsSourceCooldownMs(0)).toBe(0);
    expect(nextXhsSourceCooldownMs(-100)).toBe(0);
    expect(nextXhsSourceCooldownMs(Number.NaN)).toBe(0);
    expect(nextXhsSourceCooldownMs(1000)).toBe(1000);
    expect(nextXhsSourceCooldownMs(3500)).toBe(3500);
    expect(nextXhsSourceCooldownMs(90000)).toBe(60000);

    expect(nextXhsSourceCooldownMs(2000, () => 0)).toBe(
      XHS_DEFAULT_INTERVAL_MIN_MS,
    );
    expect(nextXhsSourceCooldownMs(5000, () => 0)).toBe(
      XHS_DEFAULT_INTERVAL_MIN_MS,
    );
    expect(nextXhsSourceCooldownMs(10000, () => 0)).toBe(
      XHS_DEFAULT_INTERVAL_MIN_MS,
    );
    expect(nextXhsSourceCooldownMs(2000, () => 0.999999)).toBe(
      XHS_DEFAULT_INTERVAL_MAX_MS,
    );
    expect(nextXhsSourceCooldownMs(5000, () => 1)).toBe(
      XHS_DEFAULT_INTERVAL_MAX_MS,
    );
    expect(nextXhsSourceCooldownMs(10000, () => 1)).toBe(
      XHS_DEFAULT_INTERVAL_MAX_MS,
    );

    for (const base of [5000, 10000]) {
      const sampled = Array.from({ length: 30 }, () =>
        nextXhsSourceCooldownMs(base),
      );
      for (const ms of sampled) {
        expect(Number.isInteger(ms)).toBe(true);
        expect(ms).toBeGreaterThanOrEqual(XHS_DEFAULT_INTERVAL_MIN_MS);
        expect(ms).toBeLessThanOrEqual(XHS_DEFAULT_INTERVAL_MAX_MS);
      }
      expect(new Set(sampled).size).toBeGreaterThan(1);
    }
  });

  describe('durable batch advancement and known-page early stop', () => {
    let root: string;
    let db: PrismaClient;

    beforeAll(async () => {
      root = await fs.mkdtemp(path.join(tmpdirSafe(), 'xhs-batch-refresh-'));
      const sqliteUrl =
        'file:' + path.join(root, 'synthetic.sqlite').replace(/\\/g, '/');
      db = new PrismaClient({
        datasources: { db: { url: sqliteUrl } },
      });
      const migrations = path.resolve(__dirname, '../../prisma/migrations');
      await withFixtureMigrationConnection(sqliteUrl, async (client) => {
        for (const name of (await fs.readdir(migrations)).sort()) {
          if (!(await fs.stat(path.join(migrations, name))).isDirectory())
            continue;
          const sql = await fs.readFile(
            path.join(migrations, name, 'migration.sql'),
            'utf8',
          );
          for (const statement of splitSqliteStatements(sql)
            .map((s) => s.trim())
            .filter(Boolean))
            await client.$executeRawUnsafe(statement);
        }
      });
      await db.$executeRawUnsafe('PRAGMA synchronous = FULL');
    }, 30000);

    afterAll(async () => {
      await db?.$disconnect();
    });

    it('advances batch with bindXhsFullHistoryRuntime and stops paging once a full page is already saved', async () => {
      const c1 = 'batch-creator-1';
      const c2 = 'batch-creator-2';
      const a1 = 'author-1';
      const a2 = 'author-2';

      await db.xhsCreator.createMany({
        data: [
          {
            id: c1,
            externalAuthorId: a1,
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a1}`,
            displayName: '博主一',
            enabled: true,
          },
          {
            id: c2,
            externalAuthorId: a2,
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a2}`,
            displayName: '博主二',
            enabled: true,
          },
        ],
      });

      // Creator 1 already has page-1 notes saved; pages 2 and 3 should never be requested.
      // Creator 2 has a pinned old note + a new note on page 1, and all old notes on page 2;
      // page 3 should never be requested, and the new note after the pinned one must still be collected.
      await db.xhsNote.createMany({
        data: [
          {
            id: JSON.stringify(['xiaohongshu', 'note', 'c1-p1-n1']),
            creatorId: c1,
            title: 'c1 old 1',
            publishTime: 100,
            kind: 'image-text',
            status: 'listed',
          },
          {
            id: JSON.stringify(['xiaohongshu', 'note', 'c2-pinned-old']),
            creatorId: c2,
            title: 'c2 pinned old',
            publishTime: 90,
            kind: 'image-text',
            status: 'listed',
          },
          {
            id: JSON.stringify(['xiaohongshu', 'note', 'c2-p2-old']),
            creatorId: c2,
            title: 'c2 page 2 old',
            publishTime: 80,
            kind: 'image-text',
            status: 'listed',
          },
        ],
      });

      // Seed an obsolete scheduled-recurring-policy-v1 row that only covers c1 (missing c2),
      // mirroring real DBs after adding a new creator; manual batch refresh must still succeed for both.
      await db.$executeRaw`
        INSERT INTO xhs_unbound_owner_reviews(
          id, plan_digest, original_risk_json, original_outcome,
          old_task_ids_json, old_job_ids_json, creator_bindings_json,
          budget_snapshot_json, scope_json, backup_sha256, approved_at
        ) VALUES (
          'scheduled-policy-legacy',
          'digest-legacy',
          '{}',
          'unknown',
          '[]',
          '[]',
          ${JSON.stringify({ [c1]: a1 })},
          '[]',
          ${JSON.stringify({
            reviewKind: 'scheduled-recurring-policy-v1',
            policyId: 'scheduled-policy-legacy',
            creatorIds: [c1],
            creatorBindings: { [c1]: a1 },
            baselineDigest: 'stale-digest',
          })},
          ${'0'.repeat(64)},
          1000
        )
      `;

      // Use interval_ms = 0 in this test for fast deterministic completion;
      // legacy 5000ms cooldown jitter is verified in the dedicated test below.
      await db.$executeRaw`INSERT INTO xhs_request_budgets(id,request_limit,used,next_at,interval_ms) VALUES('xhs:source-total',100,0,0,0) ON CONFLICT(id) DO UPDATE SET request_limit=100,used=0,next_at=0,interval_ms=0`;

      const listRequests: Array<{ userId: string; cursor: string }> = [];
      const api = jest.fn(async (request: any) => {
        const url = new URL(request.url);
        if (url.pathname.endsWith('/user/otherinfo')) {
          const targetId = url.searchParams.get('target_user_id');
          return {
            status: 200,
            url: request.url,
            body: { success: true, code: 0, data: { targetId } },
          };
        }
        const userId = url.searchParams.get('user_id') ?? '';
        const cursor = url.searchParams.get('cursor') ?? '';
        listRequests.push({ userId, cursor });

        const pages: Record<
          string,
          Record<string, { notes: string[]; next: string }>
        > = {
          [a1]: {
            '': { notes: ['c1-p1-n1'], next: 'p2' },
            p2: { notes: ['c1-p2-n1'], next: 'p3' },
            p3: { notes: ['c1-p3-n1'], next: '' },
          },
          [a2]: {
            '': { notes: ['c2-pinned-old', 'c2-p1-new'], next: 'p2' },
            p2: { notes: ['c2-p2-old'], next: 'p3' },
            p3: { notes: ['c2-p3-old'], next: '' },
          },
        };
        const page = pages[userId]?.[cursor] ?? { notes: [], next: '' };
        return {
          status: 200,
          url: request.url,
          body: {
            success: true,
            code: 0,
            data: {
              notes: page.notes.map((note_id) => ({
                note_id,
                display_title: note_id,
                type: 'normal',
                user: { user_id: userId },
                xsec_token: 'synthetic-token',
              })),
              has_more: Boolean(page.next),
              cursor: page.next,
            },
          },
        };
      });

      const runtime = new XhsSubscriptionRuntime({
        enabled: () => true,
        api,
        requirePersistentRisk: true,
        profileParser: (_raw, authorId) => ({
          id: authorId,
          name: authorId,
          profileUrl: `https://www.xiaohongshu.com/user/profile/${authorId}`,
          metrics: {
            values: { fans: 10, following: null },
            collectedAt: Date.now(),
            contract: 'synthetic',
            evidence: 'source-only',
          },
        }),
      });
      runtime.bindRiskStore(new XhsSourceRiskStore(db as any));
      bindXhsSourceTotalBudget(db as any, runtime);
      bindXhsFullHistoryRuntime(db as any, runtime);
      await runtime.connectSession({
        a1: 'synthetic-a1',
        webSession: 'synthetic-session',
      });

      const service: any = new XhsSubscriptionService(db as any, runtime);
      const batches = new XiaohongshuBatches(db as any, service);

      try {
        const batchId = randomUUID();
        let current = await batches.create(batchId, [c1, c2]);
        expect(current.state).toBe('running');

        for (let step = 0; step < 20 && current.state === 'running'; step++) {
          current = await batches.advance(batchId);
          const reserved = current.items.find(
            (item) => item.state === 'reserved' && item.operationId,
          );
          if (reserved) {
            for (let poll = 0; poll < 200; poll++) {
              const t = await service.task({ taskId: reserved.operationId! });
              if (!['queued', 'running'].includes(t.state) && !t.settling) {
                break;
              }
              await new Promise((r) => setTimeout(r, 10));
            }
          }
        }

        expect(current.state).toBe('complete');
        expect(current.items.map((i) => i.state)).toEqual([
          'complete',
          'complete',
        ]);
        expect(current.items[0].outcome).toMatchObject({
          status: 'complete',
          added: 0,
        });
        expect(current.items[1].outcome).toMatchObject({
          status: 'complete',
          added: 1,
        });

        const t1 = await service.task({
          taskId: current.items[0].operationId!,
        });
        const t2 = await service.task({
          taskId: current.items[1].operationId!,
        });
        expect(t1.pagesScanned).toBe(1);
        expect(t2.pagesScanned).toBe(2);

        expect(listRequests).toEqual([
          { userId: a1, cursor: '' },
          { userId: a2, cursor: '' },
          { userId: a2, cursor: 'p2' },
        ]);

        const savedNew = await db.xhsNote.findUnique({
          where: { id: JSON.stringify(['xiaohongshu', 'note', 'c2-p1-new']) },
        });
        expect(savedNew).not.toBeNull();
      } finally {
        runtime.onModuleDestroy();
        await db.$executeRawUnsafe('DELETE FROM xhs_refresh_batch_items');
        await db.$executeRawUnsafe('DELETE FROM xhs_refresh_batches');
        await db.$executeRawUnsafe('DELETE FROM xhs_refresh_jobs');
        await db.$executeRawUnsafe('DELETE FROM xhs_subscription_tasks');
        await db.$executeRawUnsafe('DELETE FROM xhs_metric_snapshots');
        await db.$executeRawUnsafe('DELETE FROM xhs_request_budgets');
        await db.xhsNote.deleteMany();
        await db.xhsCreator.deleteMany();
      }
    });

    it('applies 2000-3000ms randomized cooldown even when xhs:source-total has legacy interval_ms=5000', async () => {
      await db.$executeRaw`INSERT INTO xhs_request_budgets(id,request_limit,used,next_at,interval_ms) VALUES('xhs:source-total',100,0,0,5000) ON CONFLICT(id) DO UPDATE SET request_limit=100,used=0,next_at=0,interval_ms=5000`;
      const api = jest.fn(async (request: any) => ({
        status: 200,
        url: request.url,
        body: { success: true, code: 0, data: {} },
      }));
      const runtime = new XhsSubscriptionRuntime({
        enabled: () => true,
        api,
        requirePersistentRisk: true,
        profileParser: (_raw, authorId) => ({
          id: authorId,
          name: 'Synth',
          profileUrl: `https://www.xiaohongshu.com/user/profile/${authorId}`,
        }),
      });
      runtime.bindRiskStore(new XhsSourceRiskStore(db as any));
      bindXhsSourceTotalBudget(db as any, runtime);
      await runtime.connectSession({
        a1: 'synthetic-a1',
        webSession: 'synthetic-session',
      });
      try {
        const before = Date.now();
        await runtime.resolve(
          'https://www.xiaohongshu.com/user/profile/a-cool',
        );
        const after = Date.now();
        const rows = await db.$queryRaw<Array<{ next_at: bigint }>>`
          SELECT next_at FROM xhs_request_budgets WHERE id='xhs:source-total'`;
        const nextAt = Number(rows[0].next_at);
        expect(nextAt).toBeGreaterThanOrEqual(
          before + XHS_DEFAULT_INTERVAL_MIN_MS - 50,
        );
        expect(nextAt).toBeLessThanOrEqual(
          after + XHS_DEFAULT_INTERVAL_MAX_MS + 50,
        );
      } finally {
        runtime.onModuleDestroy();
        await db.$executeRawUnsafe('DELETE FROM xhs_request_budgets');
      }
    });

    it('settles a completed reserved item idempotently when two concurrent advance calls race', async () => {
      const c1 = 'race-creator-1';
      const c2 = 'race-creator-2';
      const a1 = 'race-author-1';
      const a2 = 'race-author-2';

      await db.xhsCreator.createMany({
        data: [
          {
            id: c1,
            externalAuthorId: a1,
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a1}`,
            displayName: '竞态博主一',
            enabled: true,
          },
          {
            id: c2,
            externalAuthorId: a2,
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a2}`,
            displayName: '竞态博主二',
            enabled: true,
          },
        ],
      });
      await db.$executeRaw`INSERT INTO xhs_request_budgets(id,request_limit,used,next_at,interval_ms) VALUES('xhs:source-total',100,0,0,0) ON CONFLICT(id) DO UPDATE SET request_limit=100,used=0,next_at=0,interval_ms=0`;

      const api = jest.fn(async (request: any) => {
        const url = new URL(request.url);
        if (url.pathname.endsWith('/user/otherinfo')) {
          return {
            status: 200,
            url: request.url,
            body: {
              success: true,
              code: 0,
              data: { targetId: url.searchParams.get('target_user_id') },
            },
          };
        }
        return {
          status: 200,
          url: request.url,
          body: {
            success: true,
            code: 0,
            data: { notes: [], has_more: false, cursor: '' },
          },
        };
      });

      const runtime = new XhsSubscriptionRuntime({
        enabled: () => true,
        api,
        requirePersistentRisk: true,
        profileParser: (_raw, authorId) => ({
          id: authorId,
          name: authorId,
          profileUrl: `https://www.xiaohongshu.com/user/profile/${authorId}`,
        }),
      });
      runtime.bindRiskStore(new XhsSourceRiskStore(db as any));
      bindXhsSourceTotalBudget(db as any, runtime);
      bindXhsFullHistoryRuntime(db as any, runtime);
      await runtime.connectSession({
        a1: 'synthetic-a1',
        webSession: 'synthetic-session',
      });

      const service: any = new XhsSubscriptionService(db as any, runtime);
      const batches = new XiaohongshuBatches(db as any, service);

      try {
        const batchId = randomUUID();
        const created = await batches.create(batchId, [c1, c2]);
        expect(created.state).toBe('running');

        const started = await batches.advance(batchId);
        const firstReserved = started.items.find(
          (entry) => entry.position === 0 && entry.state === 'reserved',
        );
        expect(firstReserved?.operationId).toBeTruthy();

        for (let poll = 0; poll < 200; poll++) {
          const t = await service.task({ taskId: firstReserved!.operationId! });
          if (!['queued', 'running'].includes(t.state) && !t.settling) break;
          await new Promise((r) => setTimeout(r, 10));
        }

        const [resA, resB] = await Promise.all([
          batches.advance(batchId),
          batches.advance(batchId),
        ]);
        expect(resA.id).toBe(batchId);
        expect(resB.id).toBe(batchId);
        expect(resA.items[0].state).toBe('complete');
        expect(resB.items[0].state).toBe('complete');

        const jobRows = await db.$queryRaw<Array<{ n: bigint }>>`
          SELECT COUNT(*) n FROM xhs_refresh_jobs WHERE owner=${firstReserved!.operationId!}`;
        expect(Number(jobRows[0].n)).toBe(1);
      } finally {
        runtime.onModuleDestroy();
        await db.$executeRawUnsafe('DELETE FROM xhs_refresh_batch_items');
        await db.$executeRawUnsafe('DELETE FROM xhs_refresh_batches');
        await db.$executeRawUnsafe('DELETE FROM xhs_refresh_jobs');
        await db.$executeRawUnsafe('DELETE FROM xhs_subscription_tasks');
        await db.$executeRawUnsafe('DELETE FROM xhs_metric_snapshots');
        await db.$executeRawUnsafe('DELETE FROM xhs_request_budgets');
        await db.xhsNote.deleteMany();
        await db.xhsCreator.deleteMany();
      }
    });

    it('unblocks subsequent batches after stopping a non-dispatched blocked batch task while still fencing tasks with active or unknown source state', async () => {
      const c1 = randomUUID(),
        c2 = randomUUID();
      const a1 = 'author-stop-1',
        a2 = 'author-stop-2';
      await db.xhsCreator.createMany({
        data: [
          {
            id: c1,
            displayName: 'Creator Stop 1',
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a1}`,
            externalAuthorId: a1,
            enabled: true,
          },
          {
            id: c2,
            displayName: 'Creator Stop 2',
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a2}`,
            externalAuthorId: a2,
            enabled: true,
          },
        ],
      });
      await db.$executeRaw`INSERT INTO xhs_request_budgets(id,request_limit,used,next_at,interval_ms) VALUES('xhs:source-total',100,0,0,0) ON CONFLICT(id) DO UPDATE SET request_limit=100,used=0,next_at=0,interval_ms=0`;

      const api = jest.fn(async (request: any) => {
        const url = new URL(request.url);
        if (url.pathname.endsWith('/user/otherinfo')) {
          return {
            status: 200,
            url: request.url,
            body: {
              success: true,
              code: 0,
              data: { targetId: url.searchParams.get('target_user_id') },
            },
          };
        }
        return {
          status: 200,
          url: request.url,
          body: {
            success: true,
            code: 0,
            data: { notes: [], has_more: false, cursor: '' },
          },
        };
      });

      const runtime = new XhsSubscriptionRuntime({
        enabled: () => true,
        api,
        requirePersistentRisk: true,
        profileParser: (_raw, authorId) => ({
          id: authorId,
          name: authorId,
          profileUrl: `https://www.xiaohongshu.com/user/profile/${authorId}`,
        }),
      });
      runtime.bindRiskStore(new XhsSourceRiskStore(db as any));
      bindXhsSourceTotalBudget(db as any, runtime);
      bindXhsFullHistoryRuntime(db as any, runtime);
      await runtime.connectSession({
        a1: 'synthetic-a1',
        webSession: 'synthetic-session',
      });

      const service: any = new XhsSubscriptionService(db as any, runtime);
      const batches = new XiaohongshuBatches(db as any, service);

      try {
        const batch1 = randomUUID();
        const task1 = scheduledTaskId(`batch/${batch1}`, c1, 'basic');
        const blockedDoc = {
          schedule: { round: `batch/${batch1}`, phase: 'basic' },
          taskId: task1,
          creatorId: c1,
          kind: 'list',
          state: 'blocked',
          noteIds: [],
          items: {},
          total: 0,
          completed: 0,
          skipped: 0,
          failed: 0,
          remaining: 0,
          message: '任务已停止，请检查安全连接和来源数据。',
          code: 'XHS_STORAGE_FAILED',
          historyExcludedIds: [],
          taskFailure: {
            phase: 'prepare',
            code: 'XHS_STORAGE_FAILED',
            errorKind: 'Error',
            dispatched: false,
          },
        };
        await db.$executeRaw`INSERT INTO xhs_refresh_batches(id,state,created_at) VALUES(${batch1},'paused',${Date.now()})`;
        await db.$executeRaw`INSERT INTO xhs_refresh_batch_items(batch_id,position,creator_id,operation_id,state) VALUES(${batch1},0,${c1},${task1},'reserved')`;
        await db.$executeRaw`INSERT INTO xhs_refresh_batch_items(batch_id,position,creator_id,state) VALUES(${batch1},1,${c2},'queued')`;
        await db.$executeRaw`INSERT INTO xhs_subscription_tasks(id,creator_id,state,document,updated_at) VALUES(${task1},${c1},'blocked',${JSON.stringify(blockedDoc)},${BigInt(Date.now())})`;

        const stopped = await batches.stop(batch1);
        expect(stopped.state).toBe('stopped');
        expect(stopped.items[0].state).toBe('reserved');

        expect(await readLegacyXhsSourceFence(db as any)).toEqual({
          state: 'clear',
        });

        const batch2 = randomUUID();
        let current = await batches.create(batch2, [c1, c2]);
        expect(current.state).toBe('running');

        for (let step = 0; step < 20 && current.state === 'running'; step++) {
          current = await batches.advance(batch2);
          const reserved = current.items.find(
            (item) => item.state === 'reserved' && item.operationId,
          );
          if (reserved) {
            for (let poll = 0; poll < 200; poll++) {
              const t = await service.task({ taskId: reserved.operationId! });
              if (!['queued', 'running'].includes(t.state) && !t.settling) {
                break;
              }
              await new Promise((r) => setTimeout(r, 10));
            }
          }
        }
        expect(current.state).toBe('complete');
        expect(current.items.every((item) => item.state === 'complete')).toBe(
          true,
        );

        // Tasks carrying active or unknown source state must remain fenced.
        await db.$executeRaw`UPDATE xhs_subscription_tasks SET document=${JSON.stringify(
          {
            ...blockedDoc,
            sourceActive: { owner: 'synthetic-owner' },
          },
        )} WHERE id=${task1}`;
        expect(await readLegacyXhsSourceFence(db as any)).toEqual({
          state: 'blocked',
          reason: 'state',
        });

        await db.$executeRaw`UPDATE xhs_subscription_tasks SET document=${JSON.stringify(
          {
            ...blockedDoc,
            sourceUnknowns: [{ marker: 'synthetic-marker' }],
          },
        )} WHERE id=${task1}`;
        expect(await readLegacyXhsSourceFence(db as any)).toEqual({
          state: 'blocked',
          reason: 'state',
        });
      } finally {
        runtime.onModuleDestroy();
        await db.$executeRawUnsafe('DELETE FROM xhs_refresh_batch_items');
        await db.$executeRawUnsafe('DELETE FROM xhs_refresh_batches');
        await db.$executeRawUnsafe('DELETE FROM xhs_refresh_jobs');
        await db.$executeRawUnsafe('DELETE FROM xhs_subscription_tasks');
        await db.$executeRawUnsafe('DELETE FROM xhs_metric_snapshots');
        await db.$executeRawUnsafe('DELETE FROM xhs_request_budgets');
        await db.xhsNote.deleteMany();
        await db.xhsCreator.deleteMany();
      }
    });
  });
});

function tmpdirSafe() {
  return os.tmpdir();
}
