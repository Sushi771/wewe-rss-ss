import {
  assertUnboundDispatch,
  unboundRoundContext,
} from './xhs-unbound-round';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  incrementalWrite,
  assertIncrementalWriteAdmission,
  assertIncrementalTransaction,
} from './incremental-write';
import { sqliteWrites } from './sqlite-write-coordinator';
import { XhsSubscriptionError } from './xhs-subscription-errors';

const PROCESS_STARTED_AT = Date.now();
export const XHS_RISK_PENDING_TIMEOUT_MS = 60_000;
export const XHS_RISK_BLOCKED_COOLDOWN_MS = 5 * 60_000;

const UNAVAILABLE = 'XHS_SOURCE_RISK_UNAVAILABLE';
const REVIEW = 'XHS_SOURCE_RISK_REVIEW_REQUIRED';
const allowed = new Set([
  'XHS_SOURCE_AUTHENTICATION_BLOCKED',
  'XHS_SOURCE_VERIFICATION_BLOCKED',
  'XHS_SOURCE_UNKNOWN_REJECTION_BLOCKED',
  'XHS_SOURCE_PERMISSION_BLOCKED',
  'XHS_SOURCE_SIGNATURE_BLOCKED',
  'XHS_SOURCE_RATE_LIMIT_BLOCKED',
  'XHS_SOURCE_HISTORY_REVIEW_REQUIRED',
  REVIEW,
]);

export interface XhsSourceRiskStoreOptions {
  pendingTimeoutMs?: number;
  blockedCooldownMs?: number;
  now?: () => number;
  processStartedAt?: number;
}

type Row = {
  state: string;
  code: string | null;
  owner: string | null;
  http_status: number | null;
  endpoint: string | null;
  updated_at?: string | number | bigint;
};

export class XhsSourceRiskStore {
  private readonly pendingTimeoutMs: number;
  private readonly blockedCooldownMs: number;
  private readonly now: () => number;
  private readonly processStartedAt: number;

  constructor(
    private readonly db: PrismaService,
    options: XhsSourceRiskStoreOptions = {},
  ) {
    this.pendingTimeoutMs =
      options.pendingTimeoutMs ?? XHS_RISK_PENDING_TIMEOUT_MS;
    this.blockedCooldownMs =
      options.blockedCooldownMs ?? XHS_RISK_BLOCKED_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
    this.processStartedAt = options.processStartedAt ?? PROCESS_STARTED_AT;
  }

  /** Exact clear receipt for post-commit memory refresh under the writer lock. */
  async readClearVersion(): Promise<string> {
    const rows = await this.db.$queryRawUnsafe<any[]>(
      "SELECT state,code,owner,http_status,endpoint,CAST(updated_at AS TEXT) AS updated_at FROM xhs_source_risk WHERE id='source'",
    );
    if (
      rows.length !== 1 ||
      rows[0].state !== 'clear' ||
      ['code', 'owner', 'http_status', 'endpoint'].some(
        (k) => rows[0][k] !== null,
      ) ||
      !/^\d+$/.test(rows[0].updated_at)
    )
      throw new XhsSubscriptionError(REVIEW);
    return rows[0].updated_at;
  }

  private async readRawRow(
    db: Pick<Prisma.TransactionClient, '$queryRawUnsafe'>,
  ): Promise<Row | null> {
    const rows = await db.$queryRawUnsafe<Row[]>(
      "SELECT state,code,owner,http_status,endpoint,CAST(updated_at AS TEXT) AS updated_at FROM xhs_source_risk WHERE id='source'",
    );
    return rows.length === 1 ? rows[0] : null;
  }

  private async rows(db: Pick<Prisma.TransactionClient, '$queryRaw'>) {
    const rows = await db.$queryRaw<
      Row[]
    >`SELECT state,code,owner,http_status,endpoint FROM xhs_source_risk WHERE id='source'`;
    if (
      rows.length !== 1 ||
      !['clear', 'pending', 'blocked'].includes(rows[0].state) ||
      (rows[0].state === 'clear' &&
        (rows[0].code !== null ||
          rows[0].owner !== null ||
          rows[0].http_status !== null ||
          rows[0].endpoint !== null)) ||
      (rows[0].state === 'pending' &&
        (rows[0].code !== null ||
          !rows[0].owner ||
          !/^[a-f0-9-]{36}$/.test(rows[0].owner) ||
          rows[0].http_status !== null ||
          rows[0].endpoint !== null)) ||
      (rows[0].state === 'blocked' && rows[0].owner !== null) ||
      (rows[0].state === 'blocked' &&
        rows[0].http_status !== null &&
        ![401, 403, 406, 429, 461, 471].includes(rows[0].http_status)) ||
      (rows[0].state === 'blocked' &&
        rows[0].endpoint !== null &&
        !['profile', 'list', 'detail', 'comments', 'replies'].includes(
          rows[0].endpoint,
        )) ||
      (rows[0].state === 'blocked' &&
        (!rows[0].code || !allowed.has(rows[0].code)))
    )
      throw new XhsSubscriptionError(UNAVAILABLE);
    return rows[0];
  }

  /** Automatically recover stale pending rows (startup / >60s) and expired blocked cooldowns. */
  async recoverIfStale(options?: {
    forceResetPending?: boolean;
  }): Promise<boolean> {
    const row = await this.readRawRow(this.db);
    const currentNow = this.now();
    if (!row) {
      await sqliteWrites.write(async () => {
        await this.db.$executeRaw`
          INSERT OR IGNORE INTO xhs_source_risk (id, state, code, owner, http_status, endpoint, updated_at)
          VALUES ('source', 'clear', NULL, NULL, NULL, NULL, ${BigInt(currentNow)})
        `;
      });
      return true;
    }

    const updatedAt = Number(row.updated_at);
    const hasValidTimestamp = Number.isFinite(updatedAt) && updatedAt > 0;

    if (row.state === 'pending') {
      const stale =
        options?.forceResetPending === true ||
        !hasValidTimestamp ||
        updatedAt < this.processStartedAt ||
        currentNow - updatedAt >= this.pendingTimeoutMs;
      if (!stale) return false;
      const changed = await sqliteWrites.write(
        () =>
          this.db.$executeRaw`
          UPDATE xhs_source_risk
          SET state='clear', code=NULL, owner=NULL, http_status=NULL, endpoint=NULL, updated_at=${BigInt(currentNow)}
          WHERE id='source' AND state='pending'
        `,
      );
      return changed > 0;
    }

    if (row.state === 'blocked') {
      const expired =
        !hasValidTimestamp || currentNow - updatedAt >= this.blockedCooldownMs;
      if (!expired) return false;
      const changed = await sqliteWrites.write(
        () =>
          this.db.$executeRaw`
          UPDATE xhs_source_risk
          SET state='clear', code=NULL, owner=NULL, http_status=NULL, endpoint=NULL, updated_at=${BigInt(currentNow)}
          WHERE id='source' AND state='blocked'
        `,
      );
      return changed > 0;
    }

    return false;
  }

  async recoverOnStartup(): Promise<boolean> {
    return this.recoverIfStale({ forceResetPending: true });
  }

  /** Explicitly clear any pending/blocked source risk back to clear. */
  async clear(): Promise<{
    previousState: string | null;
    previousCode: string | null;
    state: 'clear';
  }> {
    const currentNow = this.now();
    return sqliteWrites.write(async () => {
      const previous = await this.readRawRow(this.db);
      await this.db.$executeRaw`
        INSERT INTO xhs_source_risk (id, state, code, owner, http_status, endpoint, updated_at)
        VALUES ('source', 'clear', NULL, NULL, NULL, NULL, ${BigInt(currentNow)})
        ON CONFLICT(id) DO UPDATE SET
          state = 'clear',
          code = NULL,
          owner = NULL,
          http_status = NULL,
          endpoint = NULL,
          updated_at = ${BigInt(currentNow)}
      `;
      return {
        previousState: previous?.state ?? null,
        previousCode: previous?.code ?? null,
        state: 'clear' as const,
      };
    });
  }

  /** Manual reset entry point (alias for clear). */
  async reset(): Promise<{
    previousState: string | null;
    previousCode: string | null;
    state: 'clear';
  }> {
    return this.clear();
  }

  async status(): Promise<{
    state: string;
    code: string | null;
    httpStatus: number | null;
    endpoint: string | null;
    retryAfterMs: number;
  }> {
    await this.recoverIfStale();
    const row = await this.readRawRow(this.db);
    if (!row) {
      return {
        state: 'clear',
        code: null,
        httpStatus: null,
        endpoint: null,
        retryAfterMs: 0,
      };
    }
    const updatedAt = Number(row.updated_at);
    const retryAfterMs =
      row.state === 'blocked' && Number.isFinite(updatedAt) && updatedAt > 0
        ? Math.max(0, this.blockedCooldownMs - (this.now() - updatedAt))
        : row.state === 'pending' && Number.isFinite(updatedAt) && updatedAt > 0
          ? Math.max(0, this.pendingTimeoutMs - (this.now() - updatedAt))
          : 0;
    return {
      state: row.state,
      code: row.code,
      httpStatus: row.http_status,
      endpoint: row.endpoint,
      retryAfterMs,
    };
  }

  async assertUnboundRoundAdmission(tx?: Prisma.TransactionClient) {
    // Only validate unbound-round request bindings when an explicit review round
    // context is active; historical review rows must never permanently lock out
    // normal subscription refreshes.
    if (!unboundRoundContext.getStore()) return;
    try {
      await assertUnboundDispatch(tx ?? this.db);
    } catch (error) {
      const code =
        error instanceof Error &&
        [
          'APPROVED_NEW_ROUND_REQUIRED',
          'DURABLE_REQUEST_BINDING_REQUIRED',
        ].includes(error.message)
          ? REVIEW
          : UNAVAILABLE;
      throw new XhsSubscriptionError(code);
    }
  }

  async readPendingOwner(): Promise<string | null> {
    const row = await this.readRawRow(this.db);
    return row?.state === 'pending' && row.owner ? row.owner : null;
  }

  async read(_candidate?: { taskId: string; creatorId: string }) {
    void _candidate;
    try {
      await this.recoverIfStale();
      const row = await this.rows(this.db);
      return row.state === 'clear'
        ? undefined
        : row.state === 'pending'
          ? REVIEW
          : row.code!;
    } catch {
      throw new XhsSubscriptionError(UNAVAILABLE);
    }
  }

  private async write<T>(run: (tx: Prisma.TransactionClient) => Promise<T>) {
    return incrementalWrite(this.db, 8192, () =>
      sqliteWrites.write(async () => {
        await assertIncrementalWriteAdmission();
        return this.db.$transaction(
          async (tx) => {
            await assertIncrementalTransaction(tx);
            return run(tx);
          },
          { maxWait: 15_000, timeout: 15_000 },
        );
      }),
    );
  }

  async begin(_candidate?: { taskId: string; creatorId: string }) {
    void _candidate;
    await this.assertUnboundRoundAdmission();
    const owner = randomUUID();
    try {
      await this.recoverIfStale();
      await this.write(async (tx) => {
        const row = await this.rows(tx);
        if (row.state !== 'clear')
          throw new XhsSubscriptionError(
            row.state === 'pending' ? REVIEW : row.code!,
          );
        const changed =
          await tx.$executeRaw`UPDATE xhs_source_risk SET state='pending',owner=${owner},updated_at=${BigInt(this.now())} WHERE id='source' AND state='clear'`;
        if (changed !== 1) throw new XhsSubscriptionError(REVIEW);
      });
      return owner;
    } catch (error) {
      if (error instanceof XhsSubscriptionError) throw error;
      throw new XhsSubscriptionError(UNAVAILABLE);
    }
  }

  async finish(
    owner: string,
    code?: string,
    evidence?: { status?: number; endpoint?: string },
  ) {
    if (code && !allowed.has(code)) code = REVIEW;
    const status =
      code &&
      evidence?.status &&
      [401, 403, 406, 429, 461, 471].includes(evidence.status)
        ? evidence.status
        : null;
    const endpoint =
      code &&
      evidence?.endpoint &&
      ['profile', 'list', 'detail', 'comments', 'replies'].includes(
        evidence.endpoint,
      )
        ? evidence.endpoint
        : null;
    try {
      const changed = await this.write(
        (tx) =>
          tx.$executeRaw`UPDATE xhs_source_risk SET state=${code ? 'blocked' : 'clear'},code=${code ?? null},owner=NULL,http_status=${status},endpoint=${endpoint},updated_at=${BigInt(this.now())} WHERE id='source' AND state='pending' AND owner=${owner}`,
      );
      if (changed !== 1 && !code) {
        // Pending owner may already have been cleared/recovered; do not fail a clean completion.
        return;
      }
      if (changed !== 1) throw Error();
    } catch {
      throw new XhsSubscriptionError(UNAVAILABLE);
    }
  }
}
