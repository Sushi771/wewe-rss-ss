import { withFixtureMigrationConnection } from '../../test/fixture-migration-connection';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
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
import {
  xhsExactCount,
  xhsNoteMetrics,
  XHS_ENGAGEMENT_CONTRACT,
} from './xhs-engagement-contract';
import { readXhsMetrics, saveXhsMetrics } from './xhs-engagement-store';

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

      // Creator 1 already has page-1 notes + complete metrics saved; pages 2 and 3 should never be requested.
      // Creator 2 has a pinned old note + a new note on page 1, and all old notes on page 2;
      // page 3 should never be requested, and the new note after the pinned one must still be collected.
      const completeIds = [
        JSON.stringify(['xiaohongshu', 'note', 'c1-p1-n1']),
        JSON.stringify(['xiaohongshu', 'note', 'c2-pinned-old']),
        JSON.stringify(['xiaohongshu', 'note', 'c2-p2-old']),
      ];
      await db.xhsNote.createMany({
        data: [
          {
            id: completeIds[0],
            creatorId: c1,
            title: 'c1 old 1',
            publishTime: 100,
            kind: 'image-text',
            status: 'listed',
          },
          {
            id: completeIds[1],
            creatorId: c2,
            title: 'c2 pinned old',
            publishTime: 90,
            kind: 'image-text',
            status: 'listed',
          },
          {
            id: completeIds[2],
            creatorId: c2,
            title: 'c2 page 2 old',
            publishTime: 80,
            kind: 'image-text',
            status: 'listed',
          },
        ],
      });
      for (const noteId of completeIds) {
        await saveXhsMetrics(db as any, 'note', noteId, {
          values: { likes: 5, collects: 1, shares: 0, comments: 2 },
          collectedAt: 1700000000000,
          contract: XHS_ENGAGEMENT_CONTRACT,
          evidence: 'source-only',
        });
      }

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
      const detailRequests: string[] = [];
      const authorByNote: Record<string, string> = {
        'c1-p1-n1': a1,
        'c2-pinned-old': a2,
        'c2-p1-new': a2,
        'c2-p2-old': a2,
      };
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
        if (url.pathname.endsWith('/api/sns/web/v1/feed')) {
          const body =
            typeof request.body === 'string'
              ? JSON.parse(request.body)
              : request.body;
          const noteId = body?.source_note_id ?? '';
          detailRequests.push(noteId);
          return {
            status: 200,
            url: request.url,
            body: {
              success: true,
              code: 0,
              data: {
                items: [
                  {
                    id: noteId,
                    note_card: {
                      note_id: noteId,
                      type: 'normal',
                      title: noteId,
                      desc: 'body',
                      time: 1700000000000,
                      user: { user_id: authorByNote[noteId] ?? a2 },
                      interact_info: {
                        liked_count: '12',
                        collected_count: '',
                        share_count: '',
                        comment_count: '3',
                      },
                    },
                  },
                ],
              },
            },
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
        expect(detailRequests).toEqual(['c2-p1-new']);

        const newNoteKey = JSON.stringify(['xiaohongshu', 'note', 'c2-p1-new']);
        const savedNew = await db.xhsNote.findUnique({
          where: { id: newNoteKey },
        });
        expect(savedNew).not.toBeNull();
        expect(savedNew?.publishTime).toBe(1700000000);
        const savedMetrics = (
          await readXhsMetrics(db as any, 'note', [newNoteKey])
        ).get(newNoteKey);
        expect(savedMetrics?.values).toEqual({
          likes: 12,
          collects: 0,
          shares: 0,
          comments: 3,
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

    it('keeps paused batch in cooldown until expiry then resumes partial item skipping completed notes', async () => {
      const c1 = randomUUID(),
        c2 = randomUUID();
      const a1 = 'author-461-resume-1',
        a2 = 'author-461-resume-2';
      await db.xhsCreator.createMany({
        data: [
          {
            id: c1,
            displayName: 'Resume 461 Creator 1',
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a1}`,
            externalAuthorId: a1,
            enabled: true,
          },
          {
            id: c2,
            displayName: 'Resume 461 Creator 2',
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a2}`,
            externalAuthorId: a2,
            enabled: true,
          },
        ],
      });
      await db.$executeRaw`INSERT INTO xhs_request_budgets(id,request_limit,used,next_at,interval_ms) VALUES('xhs:source-total',100,0,0,0) ON CONFLICT(id) DO UPDATE SET request_limit=100,used=0,next_at=0,interval_ms=0`;

      let now = 1_700_000_000_000;
      let rejectSecondNote = true;
      const detailRequests: string[] = [];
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
        if (url.pathname.endsWith('/api/sns/web/v1/feed')) {
          const body =
            typeof request.body === 'string'
              ? JSON.parse(request.body)
              : request.body;
          const noteId = body?.source_note_id ?? '';
          detailRequests.push(noteId);
          if (noteId === 'c1-n2' && rejectSecondNote) {
            return {
              status: 461,
              url: request.url,
              body: { success: false, code: -1, msg: 'risk' },
            };
          }
          const author = noteId.startsWith('c1-') ? a1 : a2;
          return {
            status: 200,
            url: request.url,
            body: {
              success: true,
              code: 0,
              data: {
                items: [
                  {
                    id: noteId,
                    note_card: {
                      note_id: noteId,
                      type: 'normal',
                      title: noteId,
                      desc: 'ok',
                      time: 1700000300000,
                      user: { user_id: author },
                      interact_info: {
                        liked_count: '5',
                        collected_count: '2',
                        share_count: '0',
                        comment_count: '1',
                      },
                    },
                  },
                ],
              },
            },
          };
        }
        const userId = url.searchParams.get('user_id') ?? '';
        const notes =
          userId === a1
            ? [
                {
                  note_id: 'c1-n1',
                  display_title: 'c1-n1',
                  type: 'normal',
                  user: { user_id: a1 },
                  xsec_token: 'synthetic-token',
                },
                {
                  note_id: 'c1-n2',
                  display_title: 'c1-n2',
                  type: 'normal',
                  user: { user_id: a1 },
                  xsec_token: 'synthetic-token',
                },
              ]
            : [
                {
                  note_id: 'c2-n1',
                  display_title: 'c2-n1',
                  type: 'normal',
                  user: { user_id: a2 },
                  xsec_token: 'synthetic-token',
                },
              ];
        return {
          status: 200,
          url: request.url,
          body: {
            success: true,
            code: 0,
            data: { notes, has_more: false, cursor: '' },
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
      const riskStore = new XhsSourceRiskStore(db as any, {
        now: () => now,
        blockedCooldownMs: 300_000,
      });
      runtime.bindRiskStore(riskStore);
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
        current = await batches.advance(batchId);
        const initialTaskId = current.items[0].operationId!;
        for (let poll = 0; poll < 200; poll++) {
          const t = await service.task({ taskId: initialTaskId });
          if (!['queued', 'running'].includes(t.state) && !t.settling) break;
          await new Promise((r) => setTimeout(r, 10));
        }

        current = await batches.advance(batchId);
        expect(current.state).toBe('paused');
        expect((current as any).pauseDetail?.canResume).toBe(false);
        expect((current as any).pauseDetail?.retryAfterMs).toBeGreaterThan(0);

        // During cooldown, clicking resume keeps the batch paused and surfaces remaining cooldown.
        now += 60_000;
        const stillCooling = await batches.advance(batchId, { resume: true });
        expect(stillCooling.state).toBe('paused');
        expect((stillCooling as any).pauseDetail?.message).toContain(
          '风控冷却剩余约',
        );
        expect(stillCooling.items[0].operationId).toBe(initialTaskId);

        // After cooldown expires, resume clears stale risk/stopCode and completes remaining work.
        now += 300_000;
        rejectSecondNote = false;
        current = await batches.advance(batchId, { resume: true });
        expect(current.state).toBe('running');
        expect(current.items[0].operationId).not.toBe(initialTaskId);

        for (let step = 0; step < 20 && current.state === 'running'; step++) {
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
          current = await batches.advance(batchId);
        }
        expect(current.state).toBe('complete');
        expect(current.items.map((i) => i.state)).toEqual([
          'complete',
          'complete',
        ]);
        expect(detailRequests).toEqual(['c1-n1', 'c1-n2', 'c1-n2', 'c2-n1']);
      } finally {
        runtime.onModuleDestroy();
        await riskStore.reset();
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

    it('unblocks subsequent batches after stopping a 461-paused mid-details batch and resumes queued-only paused batches', async () => {
      const c1 = randomUUID(),
        c2 = randomUUID();
      const a1 = 'author-461-stop-1',
        a2 = 'author-461-stop-2';
      await db.xhsCreator.createMany({
        data: [
          {
            id: c1,
            displayName: '461 Stop 1',
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a1}`,
            externalAuthorId: a1,
            enabled: true,
          },
          {
            id: c2,
            displayName: '461 Stop 2',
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
      const riskStore = new XhsSourceRiskStore(db as any);
      runtime.bindRiskStore(riskStore);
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
        const stopped461Doc = {
          schedule: { round: `batch/${batch1}`, phase: 'basic' },
          taskId: task1,
          creatorId: c1,
          kind: 'list',
          collectDetails: true,
          basicOnly: true,
          metadataOnly: true,
          collectionScope: 'all',
          collectionStage: 'details',
          reuseCompleteCache: true,
          state: 'partial',
          noteIds: [
            JSON.stringify(['xiaohongshu', 'note', 'n1']),
            JSON.stringify(['xiaohongshu', 'note', 'n2']),
          ],
          items: {
            [JSON.stringify(['xiaohongshu', 'note', 'n1'])]: 'completed',
            [JSON.stringify(['xiaohongshu', 'note', 'n2'])]: 'failed',
          },
          total: 2,
          completed: 1,
          skipped: 0,
          failed: 1,
          remaining: 1,
          code: 'XHS_SOURCE_UNKNOWN_REJECTION_BLOCKED',
          message: '下载已停止，请检查连接或本地保存状态。',
          sourceFailures: {
            [JSON.stringify(['xiaohongshu', 'note', 'n2'])]: {
              phase: 'detail',
              code: 'XHS_SOURCE_UNKNOWN_REJECTION_BLOCKED',
              errorKind: 'Error',
              dispatched: 'transport-entered',
              httpStatus: 461,
            },
          },
          historyExcludedIds: [],
        };
        await db.$executeRaw`INSERT INTO xhs_refresh_batches(id,state,created_at) VALUES(${batch1},'paused',${Date.now()})`;
        await db.$executeRaw`INSERT INTO xhs_refresh_batch_items(batch_id,position,creator_id,operation_id,state) VALUES(${batch1},0,${c1},${task1},'reserved')`;
        await db.$executeRaw`INSERT INTO xhs_refresh_batch_items(batch_id,position,creator_id,state) VALUES(${batch1},1,${c2},'queued')`;
        await db.$executeRaw`INSERT INTO xhs_subscription_tasks(id,creator_id,state,document,updated_at) VALUES(${task1},${c1},'partial',${JSON.stringify(stopped461Doc)},${BigInt(Date.now())})`;

        const stopped = await batches.stop(batch1);
        expect(stopped.state).toBe('stopped');
        expect(await readLegacyXhsSourceFence(db as any)).toEqual({
          state: 'clear',
        });

        // A task with an unknown-outcome dispatch must still keep the fence blocked.
        await db.$executeRaw`UPDATE xhs_subscription_tasks SET document=${JSON.stringify(
          {
            ...stopped461Doc,
            sourceFailures: {
              [JSON.stringify(['xiaohongshu', 'note', 'n2'])]: {
                phase: 'detail',
                code: 'XHS_SOURCE_UNKNOWN_REJECTION_BLOCKED',
                errorKind: 'Error',
                dispatched: 'unknown',
              },
            },
          },
        )} WHERE id=${task1}`;
        expect(await readLegacyXhsSourceFence(db as any)).toEqual({
          state: 'blocked',
          reason: 'state',
        });

        // Restore confirmed receipt so batch2 can proceed.
        await db.$executeRaw`UPDATE xhs_subscription_tasks SET document=${JSON.stringify(stopped461Doc)} WHERE id=${task1}`;
        const batch2 = randomUUID();
        await db.$executeRaw`INSERT INTO xhs_refresh_batches(id,state,created_at) VALUES(${batch2},'paused',${Date.now()})`;
        await db.$executeRaw`INSERT INTO xhs_refresh_batch_items(batch_id,position,creator_id,state) VALUES(${batch2},0,${c1},'queued')`;
        await db.$executeRaw`INSERT INTO xhs_refresh_batch_items(batch_id,position,creator_id,state) VALUES(${batch2},1,${c2},'queued')`;

        let current = await batches.advance(batch2, { resume: true });
        expect(current.state).toBe('running');
        for (let step = 0; step < 20 && current.state === 'running'; step++) {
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
          current = await batches.advance(batch2);
        }
        expect(current.state).toBe('complete');
      } finally {
        runtime.onModuleDestroy();
        await riskStore.reset();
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

    it('batch refresh stays incremental on known page 1 while single-creator refreshFull still backfills older notes with publishTime=0', async () => {
      const c1 = randomUUID();
      const a1 = 'author-backfill-1';
      await db.xhsCreator.create({
        data: {
          id: c1,
          externalAuthorId: a1,
          profileUrl: `https://www.xiaohongshu.com/user/profile/${a1}`,
          displayName: 'Backfill Creator',
          enabled: true,
        },
      });
      const nComplete = JSON.stringify([
        'xiaohongshu',
        'note',
        'bf-p1-complete',
      ]);
      const nLegacyEmpty = JSON.stringify([
        'xiaohongshu',
        'note',
        'bf-p1-legacy-empty',
      ]);
      const nMissingMeta = JSON.stringify([
        'xiaohongshu',
        'note',
        'bf-p2-missing',
      ]);
      await db.xhsNote.createMany({
        data: [
          {
            id: nComplete,
            creatorId: c1,
            title: 'complete',
            publishTime: 1700000100,
            kind: 'image-text',
            status: 'listed',
          },
          {
            id: nLegacyEmpty,
            creatorId: c1,
            title: 'legacy empty string',
            publishTime: 1700000050,
            kind: 'image-text',
            status: 'listed',
          },
          {
            id: nMissingMeta,
            creatorId: c1,
            title: 'missing metadata',
            publishTime: 0,
            kind: 'image-text',
            status: 'listed',
          },
        ],
      });
      await saveXhsMetrics(db as any, 'note', nComplete, {
        values: { likes: 1, collects: 2, shares: 3, comments: 4 },
        collectedAt: 1700000100000,
        contract: XHS_ENGAGEMENT_CONTRACT,
        evidence: 'source-only',
      });
      const legacySnapshot = {
        values: { likes: 7, collects: null, shares: null, comments: 1 },
        fieldDiagnostics: {
          collects: {
            field: 'collected_count',
            present: true,
            type: 'string',
            result: 'invalid-format',
            parsed: null,
            displayShape: 'allowlisted',
            formatShape: '',
          },
          shares: {
            field: 'share_count',
            present: true,
            type: 'string',
            result: 'invalid-format',
            parsed: null,
            displayShape: 'allowlisted',
            formatShape: '',
          },
        },
        collectedAt: 1700000050000,
        contract: XHS_ENGAGEMENT_CONTRACT,
        evidence: 'source-only',
      };
      await db.$executeRaw`INSERT INTO xhs_metric_snapshots(owner_kind,owner_id,document) VALUES('note',${nLegacyEmpty},${JSON.stringify(legacySnapshot)})`;
      await db.$executeRaw`INSERT INTO xhs_request_budgets(id,request_limit,used,next_at,interval_ms) VALUES('xhs:source-total',100,0,0,0) ON CONFLICT(id) DO UPDATE SET request_limit=100,used=0,next_at=0,interval_ms=0`;

      const listRequests: string[] = [];
      const detailRequests: string[] = [];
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
        if (url.pathname.endsWith('/api/sns/web/v1/feed')) {
          const body =
            typeof request.body === 'string'
              ? JSON.parse(request.body)
              : request.body;
          const noteId = body?.source_note_id ?? '';
          detailRequests.push(noteId);
          return {
            status: 200,
            url: request.url,
            body: {
              success: true,
              code: 0,
              data: {
                items: [
                  {
                    id: noteId,
                    note_card: {
                      note_id: noteId,
                      type: 'normal',
                      title: 'missing metadata updated',
                      desc: 'desc',
                      time: 1700000200000,
                      user: { user_id: a1 },
                      interact_info: {
                        liked_count: '20',
                        collected_count: '',
                        share_count: '4',
                        comment_count: '',
                      },
                    },
                  },
                ],
              },
            },
          };
        }
        const cursor = url.searchParams.get('cursor') ?? '';
        listRequests.push(cursor);
        const page =
          cursor === ''
            ? {
                notes: ['bf-p1-complete', 'bf-p1-legacy-empty'],
                next: 'p2',
              }
            : { notes: ['bf-p2-missing'], next: '' };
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
                user: { user_id: a1 },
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
        const runBatch = async () => {
          const batchId = randomUUID();
          let current = await batches.create(batchId, [c1]);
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
          return current;
        };

        // Batch refresh is incremental-only: once page 1 has no new notes, it stops
        // immediately without paging into historical notes or backfilling old metadata.
        const first = await runBatch();
        expect(first.state).toBe('complete');
        expect(first.items[0].outcome).toMatchObject({
          status: 'complete',
          added: 0,
        });
        expect(listRequests).toEqual(['']);
        expect(detailRequests).toEqual([]);

        // Single-creator full metadata refresh still backfills older publishTime=0 notes
        // and skips normalized legacy empty-string snapshots.
        listRequests.length = 0;
        detailRequests.length = 0;
        const single = await service.refreshFull({
          id: c1,
          scope: 'all',
          metadataOnly: true,
          reuseCompleteCache: true,
        });
        for (let poll = 0; poll < 200; poll++) {
          const t = await service.task({ taskId: single.taskId });
          if (!['queued', 'running'].includes(t.state) && !t.settling) {
            expect(t.state).toBe('completed');
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(listRequests).toEqual(['', 'p2']);
        expect(detailRequests).toEqual(['bf-p2-missing']);

        const backfilledNote = await db.xhsNote.findUnique({
          where: { id: nMissingMeta },
        });
        expect(backfilledNote?.publishTime).toBe(1700000200);
        const metricsMap = await readXhsMetrics(db as any, 'note', [
          nLegacyEmpty,
          nMissingMeta,
        ]);
        expect(metricsMap.get(nMissingMeta)?.values).toEqual({
          likes: 20,
          collects: 0,
          shares: 4,
          comments: 0,
        });
        expect(metricsMap.get(nLegacyEmpty)?.values).toEqual({
          likes: 7,
          collects: 0,
          shares: 0,
          comments: 1,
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

    it('caps incremental batch refresh for a brand-new creator at 100 notes and 5 list pages', async () => {
      const c1 = randomUUID();
      const a1 = 'author-new-cap-1';
      await db.xhsCreator.create({
        data: {
          id: c1,
          externalAuthorId: a1,
          profileUrl: `https://www.xiaohongshu.com/user/profile/${a1}`,
          displayName: 'Brand New Creator',
          enabled: true,
        },
      });

      const listRequests: string[] = [];
      const detailRequests: string[] = [];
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
        if (url.pathname.endsWith('/api/sns/web/v1/feed')) {
          const body =
            typeof request.body === 'string'
              ? JSON.parse(request.body)
              : request.body;
          const noteId = body?.source_note_id ?? '';
          detailRequests.push(noteId);
          return {
            status: 200,
            url: request.url,
            body: {
              success: true,
              code: 0,
              data: {
                items: [
                  {
                    id: noteId,
                    note_card: {
                      note_id: noteId,
                      type: 'normal',
                      title: noteId,
                      desc: 'desc',
                      time: 1700000300000,
                      user: { user_id: a1 },
                      interact_info: {
                        liked_count: '5',
                        collected_count: '2',
                        share_count: '1',
                        comment_count: '0',
                      },
                    },
                  },
                ],
              },
            },
          };
        }
        const cursor = url.searchParams.get('cursor') ?? '';
        listRequests.push(cursor);
        const pageIndex =
          cursor === '' ? 0 : Number(cursor.replace('p', '')) - 1;
        const start = pageIndex * 20;
        const notes = Array.from(
          { length: 20 },
          (_, idx) => `cap-note-${start + idx + 1}`,
        );
        const next = pageIndex < 5 ? `p${pageIndex + 2}` : '';
        return {
          status: 200,
          url: request.url,
          body: {
            success: true,
            code: 0,
            data: {
              notes: notes.map((note_id) => ({
                note_id,
                display_title: note_id,
                type: 'normal',
                user: { user_id: a1 },
                xsec_token: 'synthetic-token',
              })),
              has_more: Boolean(next),
              cursor: next,
            },
          },
        };
      });

      const runtime = new XhsSubscriptionRuntime({
        enabled: () => true,
        api,
        requirePersistentRisk: false,
        profileParser: (_raw, authorId) => ({
          id: authorId,
          name: authorId,
          profileUrl: `https://www.xiaohongshu.com/user/profile/${authorId}`,
        }),
      });
      await runtime.connectSession({
        a1: 'synthetic-a1',
        webSession: 'synthetic-session',
      });
      const service: any = new XhsSubscriptionService(db as any, runtime);
      const batches = new XiaohongshuBatches(db as any, service);

      try {
        const batchId = randomUUID();
        let current = await batches.create(batchId, [c1]);
        for (let step = 0; step < 20 && current.state === 'running'; step++) {
          current = await batches.advance(batchId);
          const reserved = current.items.find(
            (item) => item.state === 'reserved' && item.operationId,
          );
          if (reserved) {
            for (let poll = 0; poll < 2000; poll++) {
              const t = await service.task({ taskId: reserved.operationId! });
              if (!['queued', 'running'].includes(t.state) && !t.settling) {
                break;
              }
              await new Promise((r) => setTimeout(r, 10));
            }
          }
        }
        expect(current.state).toBe('complete');
        expect(listRequests).toEqual(['', 'p2', 'p3', 'p4', 'p5']);
        expect(detailRequests).toHaveLength(100);
        expect(current.items[0].outcome).toMatchObject({
          status: 'complete',
          added: 100,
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
    }, 60000);

    it('settles isolated per-note detail parse failure as partial item and continues batch without pausing', async () => {
      const c1 = randomUUID(),
        c2 = randomUUID();
      const a1 = 'author-partial-1',
        a2 = 'author-partial-2';
      await db.xhsCreator.createMany({
        data: [
          {
            id: c1,
            externalAuthorId: a1,
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a1}`,
            displayName: 'Partial Creator 1',
            enabled: true,
          },
          {
            id: c2,
            externalAuthorId: a2,
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a2}`,
            displayName: 'Complete Creator 2',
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
        if (url.pathname.endsWith('/api/sns/web/v1/feed')) {
          const body =
            typeof request.body === 'string'
              ? JSON.parse(request.body)
              : request.body;
          const noteId = body?.source_note_id ?? '';
          if (noteId === 'c1-bad-note') {
            return {
              status: 200,
              url: request.url,
              body: {
                success: true,
                code: 0,
                data: {
                  items: [
                    {
                      id: noteId,
                      note_card: {
                        note_id: noteId,
                        type: 'unsupported-kind',
                        user: { user_id: a1 },
                      },
                    },
                  ],
                },
              },
            };
          }
          return {
            status: 200,
            url: request.url,
            body: {
              success: true,
              code: 0,
              data: {
                items: [
                  {
                    id: noteId,
                    note_card: {
                      note_id: noteId,
                      type: 'normal',
                      title: noteId,
                      desc: 'ok',
                      time: 1700000300000,
                      user: { user_id: a2 },
                      interact_info: {
                        liked_count: '3',
                        collected_count: '1',
                        share_count: '',
                        comment_count: '0',
                      },
                    },
                  },
                ],
              },
            },
          };
        }
        const userId = url.searchParams.get('user_id') ?? '';
        const noteId = userId === a1 ? 'c1-bad-note' : 'c2-good-note';
        return {
          status: 200,
          url: request.url,
          body: {
            success: true,
            code: 0,
            data: {
              notes: [
                {
                  note_id: noteId,
                  display_title: noteId,
                  type: 'normal',
                  user: { user_id: userId },
                  xsec_token: 'synthetic-token',
                },
              ],
              has_more: false,
              cursor: '',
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
          'partial',
          'complete',
        ]);
        expect(current.items[0].outcome).toMatchObject({
          status: 'partial',
          added: 1,
          failureScope: 'article',
          failedCount: 1,
        });
        expect(current.items[1].outcome).toMatchObject({
          status: 'complete',
          added: 1,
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

    it('unblocks subsequent batches after stopping a mid-details metadata batch task', async () => {
      const c1 = randomUUID(),
        c2 = randomUUID();
      const a1 = 'author-mid-stop-1',
        a2 = 'author-mid-stop-2';
      await db.xhsCreator.createMany({
        data: [
          {
            id: c1,
            displayName: 'Mid Stop 1',
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a1}`,
            externalAuthorId: a1,
            enabled: true,
          },
          {
            id: c2,
            displayName: 'Mid Stop 2',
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
        const cancelledMidDetailsDoc = {
          schedule: { round: `batch/${batch1}`, phase: 'basic' },
          taskId: task1,
          creatorId: c1,
          kind: 'list',
          collectDetails: true,
          basicOnly: true,
          metadataOnly: true,
          collectionScope: 'all',
          collectionStage: 'details',
          reuseCompleteCache: true,
          state: 'cancelled',
          noteIds: [JSON.stringify(['xiaohongshu', 'note', 'n1'])],
          items: {},
          total: 1,
          completed: 0,
          skipped: 0,
          failed: 0,
          remaining: 1,
          message: '任务已取消',
          historyExcludedIds: [],
        };
        await db.$executeRaw`INSERT INTO xhs_refresh_batches(id,state,created_at) VALUES(${batch1},'running',${Date.now()})`;
        await db.$executeRaw`INSERT INTO xhs_refresh_batch_items(batch_id,position,creator_id,operation_id,state) VALUES(${batch1},0,${c1},${task1},'reserved')`;
        await db.$executeRaw`INSERT INTO xhs_refresh_batch_items(batch_id,position,creator_id,state) VALUES(${batch1},1,${c2},'queued')`;
        await db.$executeRaw`INSERT INTO xhs_subscription_tasks(id,creator_id,state,document,updated_at) VALUES(${task1},${c1},'cancelled',${JSON.stringify(cancelledMidDetailsDoc)},${BigInt(Date.now())})`;

        const stopped = await batches.stop(batch1);
        expect(stopped.state).toBe('stopped');
        expect(await readLegacyXhsSourceFence(db as any)).toEqual({
          state: 'clear',
        });

        const batch2 = randomUUID();
        let current = await batches.create(batch2, [c1, c2]);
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

    it('parses interact_info empty strings as 0 while keeping xhsExactCount strict and missing fields null', () => {
      const parsed = xhsNoteMetrics(
        {
          interact_info: {
            liked_count: '5',
            collected_count: '',
            share_count: '',
            comment_count: '2',
          },
        },
        1700000000000,
      );
      expect(parsed.values).toEqual({
        likes: 5,
        collects: 0,
        shares: 0,
        comments: 2,
      });
      expect(parsed.fieldDiagnostics?.collects).toMatchObject({
        present: true,
        result: 'parsed',
        parsed: 0,
      });
      expect(parsed.fieldDiagnostics?.shares).toMatchObject({
        present: true,
        result: 'parsed',
        parsed: 0,
      });

      const missing = xhsNoteMetrics(
        { interact_info: { liked_count: '5' } },
        1700000000000,
      );
      expect(missing.values).toEqual({
        likes: 5,
        collects: null,
        shares: null,
        comments: null,
      });
      expect(xhsExactCount('')).toBeNull();
    });

    it('settles per-note legacy sourceUnknowns rejection (partial without code) and continues batch', async () => {
      const c1 = randomUUID(),
        c2 = randomUUID();
      const a1 = 'author-legacy-uk-1',
        a2 = 'author-legacy-uk-2';
      await db.xhsCreator.createMany({
        data: [
          {
            id: c1,
            externalAuthorId: a1,
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a1}`,
            displayName: 'Legacy Unknown Creator 1',
            enabled: true,
          },
          {
            id: c2,
            externalAuthorId: a2,
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a2}`,
            displayName: 'Clean Creator 2',
            enabled: true,
          },
        ],
      });
      const sha256 = (v: string) =>
        createHash('sha256').update(v).digest('hex');
      const fp = sha256(
        JSON.stringify([c1, 'detail', sha256('c1-legacy-unknown'), sha256('')]),
      );
      const legacyTaskId = randomUUID();
      await db.$executeRaw`INSERT INTO xhs_subscription_tasks(id,creator_id,state,document,updated_at) VALUES(${legacyTaskId},${c1},'partial',${JSON.stringify(
        {
          taskId: legacyTaskId,
          creatorId: c1,
          kind: 'list',
          state: 'partial',
          sourceUnknowns: [
            {
              marker: `xhs:dispatch-pending:unknown:${fp}`,
              fingerprint: fp,
              phase: 'detail',
              targetHash: sha256('c1-legacy-unknown'),
              cursorHash: sha256(''),
              outcome: 'unknown',
              classification: 'request-outcome-unknown',
              taskId: legacyTaskId,
              creatorId: c1,
            },
          ],
        },
      )},${BigInt(Date.now())})`;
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
        if (url.pathname.endsWith('/api/sns/web/v1/feed')) {
          const body =
            typeof request.body === 'string'
              ? JSON.parse(request.body)
              : request.body;
          const noteId = body?.source_note_id ?? '';
          const authorId = noteId.startsWith('c1-') ? a1 : a2;
          return {
            status: 200,
            url: request.url,
            body: {
              success: true,
              code: 0,
              data: {
                items: [
                  {
                    id: noteId,
                    note_card: {
                      note_id: noteId,
                      type: 'normal',
                      title: noteId,
                      desc: 'ok',
                      time: 1700000400000,
                      user: { user_id: authorId },
                      interact_info: {
                        liked_count: '4',
                        collected_count: '1',
                        share_count: '',
                        comment_count: '0',
                      },
                    },
                  },
                ],
              },
            },
          };
        }
        const userId = url.searchParams.get('user_id') ?? '';
        const notes =
          userId === a1 ? ['c1-legacy-unknown', 'c1-ok-note'] : ['c2-ok-note'];
        return {
          status: 200,
          url: request.url,
          body: {
            success: true,
            code: 0,
            data: {
              notes: notes.map((note_id) => ({
                note_id,
                display_title: note_id,
                type: 'normal',
                user: { user_id: userId },
                xsec_token: 'synthetic-token',
              })),
              has_more: false,
              cursor: '',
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
          'partial',
          'complete',
        ]);
        expect(current.items[0].outcome).toMatchObject({
          status: 'partial',
          added: 2,
          failureScope: 'article',
          failedCount: 1,
          message: '新增 2 篇，补齐 1 篇数据，1 篇失败',
        });
        expect(current.items[1].outcome).toMatchObject({
          status: 'complete',
          added: 1,
        });
        const okNote = await db.xhsNote.findUnique({
          where: { id: JSON.stringify(['xiaohongshu', 'note', 'c1-ok-note']) },
        });
        expect(okNote?.publishTime).toBe(1700000400);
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

    it('unblocks subsequent batches after stopping a paused batch whose reserved task is terminal partial', async () => {
      const c1 = randomUUID(),
        c2 = randomUUID();
      const a1 = 'author-partial-stop-1',
        a2 = 'author-partial-stop-2';
      await db.xhsCreator.createMany({
        data: [
          {
            id: c1,
            displayName: 'Partial Stop 1',
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a1}`,
            externalAuthorId: a1,
            enabled: true,
          },
          {
            id: c2,
            displayName: 'Partial Stop 2',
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
        const partialDoc = {
          schedule: { round: `batch/${batch1}`, phase: 'basic' },
          taskId: task1,
          creatorId: c1,
          kind: 'list',
          collectDetails: true,
          basicOnly: true,
          metadataOnly: true,
          collectionScope: 'all',
          collectionStage: 'details',
          reuseCompleteCache: true,
          state: 'partial',
          noteIds: [JSON.stringify(['xiaohongshu', 'note', 'n1'])],
          items: { [JSON.stringify(['xiaohongshu', 'note', 'n1'])]: 'failed' },
          total: 1,
          completed: 0,
          skipped: 0,
          failed: 1,
          remaining: 0,
          message: '部分完成，请检查剩余项目。',
          historyExcludedIds: [],
        };
        await db.$executeRaw`INSERT INTO xhs_refresh_batches(id,state,created_at) VALUES(${batch1},'paused',${Date.now()})`;
        await db.$executeRaw`INSERT INTO xhs_refresh_batch_items(batch_id,position,creator_id,operation_id,state) VALUES(${batch1},0,${c1},${task1},'reserved')`;
        await db.$executeRaw`INSERT INTO xhs_refresh_batch_items(batch_id,position,creator_id,state) VALUES(${batch1},1,${c2},'queued')`;
        await db.$executeRaw`INSERT INTO xhs_subscription_tasks(id,creator_id,state,document,updated_at) VALUES(${task1},${c1},'partial',${JSON.stringify(partialDoc)},${BigInt(Date.now())})`;

        const stopped = await batches.stop(batch1);
        expect(stopped.state).toBe('stopped');
        expect(await readLegacyXhsSourceFence(db as any)).toEqual({
          state: 'clear',
        });

        const batch2 = randomUUID();
        let current = await batches.create(batch2, [c1, c2]);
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

    it('settles paused incremental batch item that only had stale XHS_SCHEDULE_HISTORY_REVIEW_REQUIRED and advances to remaining creators', async () => {
      const c1 = randomUUID(),
        c2 = randomUUID();
      const a1 = 'author-hist-inc-1',
        a2 = 'author-hist-inc-2';
      await db.xhsCreator.createMany({
        data: [
          {
            id: c1,
            externalAuthorId: a1,
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a1}`,
            displayName: 'Creator With Old Exclusion',
            enabled: true,
          },
          {
            id: c2,
            externalAuthorId: a2,
            profileUrl: `https://www.xiaohongshu.com/user/profile/${a2}`,
            displayName: 'Next Creator',
            enabled: true,
          },
        ],
      });
      const oldNoteId = JSON.stringify(['xiaohongshu', 'note', 'c2-existing']);
      await db.xhsNote.create({
        data: {
          id: oldNoteId,
          creatorId: c2,
          title: 'Existing',
          publishTime: 1700000100,
          kind: 'image-text',
          status: 'listed',
        },
      });
      const fakeSource: any = {
        isBrowserMode: () => true,
        hasBlockingSourceState: () => false,
        hasAuthorContext: () => true,
        hasNoteContext: () => true,
        resolve: async (raw: string) => {
          const aid = raw.endsWith(a1) ? a1 : a2;
          return {
            inputKind: 'profile',
            author: {
              id: aid,
              name: aid,
              profileUrl: `https://www.xiaohongshu.com/user/profile/${aid}`,
            },
          };
        },
        list: async (authorId: string) => ({
          authorId,
          notes:
            authorId === a2
              ? [
                  {
                    authorId: a2,
                    noteId: 'c2-existing',
                    title: 'Existing',
                    publishedAt: 0,
                    kind: 'image-text',
                  },
                ]
              : [],
          nextCursor: null,
        }),
      };
      const service: any = new XhsSubscriptionService(db as any, fakeSource);
      const batches = new XiaohongshuBatches(db as any, service);

      try {
        const batchId = randomUUID();
        const taskId = scheduledTaskId(`batch/${batchId}`, c1, 'basic');
        const pausedDoc = {
          taskId,
          creatorId: c1,
          kind: 'list',
          state: 'partial',
          code: 'XHS_SCHEDULE_HISTORY_REVIEW_REQUIRED',
          batchId,
          incrementalOnly: true,
          newlyAddedIds: [],
          schedule: { round: `batch/${batchId}`, phase: 'basic' },
          collectDetails: true,
          basicOnly: true,
          metadataOnly: true,
          listFinished: true,
          total: 0,
          completed: 0,
          listedAdded: 0,
          metadataSynced: 0,
          skipped: 0,
          failed: 0,
          remaining: 0,
          items: {},
          noteIds: [],
          historyExcludedIds: [
            JSON.stringify(['xiaohongshu', 'note', 'ancient-excluded-note']),
          ],
          message: '历史待核对：1 篇，其余基础采集已完成。',
        };
        await db.$executeRaw`INSERT INTO xhs_refresh_batches(id,state,created_at) VALUES(${batchId},'paused',${Date.now()})`;
        await db.$executeRaw`INSERT INTO xhs_refresh_batch_items(batch_id,position,creator_id,operation_id,state) VALUES(${batchId},0,${c1},${taskId},'reserved')`;
        await db.$executeRaw`INSERT INTO xhs_refresh_batch_items(batch_id,position,creator_id,state) VALUES(${batchId},1,${c2},'queued')`;
        await db.$executeRaw`INSERT INTO xhs_subscription_tasks(id,creator_id,state,document,updated_at) VALUES(${taskId},${c1},'partial',${JSON.stringify(pausedDoc)},${BigInt(Date.now())})`;

        let current = await batches.advance(batchId, { resume: true });
        for (let step = 0; step < 20 && current.state === 'running'; step++) {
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
          current = await batches.advance(batchId);
        }
        expect(current.state).toBe('complete');
        expect(current.items.map((item) => item.state)).toEqual([
          'complete',
          'complete',
        ]);
      } finally {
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
