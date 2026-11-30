import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';

const PROCESS_BOOT_ID = randomUUID();
export const WECHAT2RSS_GATE_PENDING_TIMEOUT_MS = 60_000;
export const WECHAT2RSS_GATE_COOLDOWN_MS: Record<401 | 403 | 429, number> = {
  401: 2 * 60_000,
  403: 2 * 60_000,
  429: 5 * 60_000,
};

export interface Wechat2RssSourceGateOptions {
  pendingTimeoutMs?: number;
  cooldownMs?: number | Partial<Record<401 | 403 | 429, number>>;
  now?: () => number;
  bootId?: string;
}

type GateRow = {
  state: string;
  token: string | null;
  status: number | null;
};

function formatGateToken(timestampMs: number, bootId: string): string {
  return `${timestampMs}:${bootId}:${randomUUID()}`;
}

function parseGateToken(token: string | null): {
  timestampMs: number | null;
  bootId: string | null;
} {
  if (!token) return { timestampMs: null, bootId: null };
  const parts = token.split(':');
  if (parts.length >= 3) {
    const timestampMs = Number(parts[0]);
    if (Number.isFinite(timestampMs) && timestampMs > 0) {
      return { timestampMs, bootId: parts[1] || null };
    }
  }
  return { timestampMs: null, bootId: null };
}

/** Shared SQLite gate with startup recovery, 60s pending timeout, finite
 * cooldown for 401/403/429, and explicit manual reset. */
export class Wechat2RssSourceGate {
  private readonly pendingTimeoutMs: number;
  private readonly cooldownMs: Record<401 | 403 | 429, number>;
  private readonly now: () => number;
  private readonly bootId: string;

  constructor(
    private readonly db: PrismaClient,
    private readonly verify: () => boolean = () => true,
    options: Wechat2RssSourceGateOptions = {},
  ) {
    this.pendingTimeoutMs =
      options.pendingTimeoutMs ?? WECHAT2RSS_GATE_PENDING_TIMEOUT_MS;
    this.cooldownMs =
      typeof options.cooldownMs === 'number'
        ? {
            401: options.cooldownMs,
            403: options.cooldownMs,
            429: options.cooldownMs,
          }
        : {
            ...WECHAT2RSS_GATE_COOLDOWN_MS,
            ...options.cooldownMs,
          };
    this.now = options.now ?? (() => Date.now());
    this.bootId = options.bootId ?? PROCESS_BOOT_ID;
  }

  private cooldownForStatus(status: number | null): number {
    if (status === 401 || status === 403 || status === 429) {
      return this.cooldownMs[status];
    }
    return this.cooldownMs[403];
  }

  async recoverIfStale(options?: {
    forceResetPending?: boolean;
  }): Promise<boolean> {
    if (!this.verify()) throw new Error('database configuration changed');
    const rows = await this.db.$queryRaw<GateRow[]>`
      SELECT state, token, status FROM Wechat2RssSourceGate WHERE id = 1
    `;
    const row = rows[0];
    if (!row) {
      await this.db.$executeRaw`
        INSERT OR IGNORE INTO Wechat2RssSourceGate (id, state, token, status)
        VALUES (1, 'idle', NULL, NULL)
      `;
      return true;
    }

    const currentNow = this.now();
    if (row.state === 'pending') {
      const parsed = parseGateToken(row.token);
      const stale =
        options?.forceResetPending === true ||
        parsed.bootId !== this.bootId ||
        parsed.timestampMs === null ||
        currentNow - parsed.timestampMs >= this.pendingTimeoutMs;
      if (!stale) return false;
      const changed = row.token
        ? await this.db.$executeRaw`
            UPDATE Wechat2RssSourceGate
            SET state = 'idle', token = NULL, status = NULL
            WHERE id = 1 AND state = 'pending' AND token = ${row.token}
          `
        : await this.db.$executeRaw`
            UPDATE Wechat2RssSourceGate
            SET state = 'idle', token = NULL, status = NULL
            WHERE id = 1 AND state = 'pending'
          `;
      return changed > 0;
    }

    if (row.state === 'stopped') {
      const parsed = parseGateToken(row.token);
      const cooldown = this.cooldownForStatus(row.status);
      const expired =
        parsed.timestampMs === null ||
        currentNow - parsed.timestampMs >= cooldown;
      if (!expired) return false;
      const changed = row.token
        ? await this.db.$executeRaw`
            UPDATE Wechat2RssSourceGate
            SET state = 'idle', token = NULL, status = NULL
            WHERE id = 1 AND state = 'stopped' AND token = ${row.token}
          `
        : await this.db.$executeRaw`
            UPDATE Wechat2RssSourceGate
            SET state = 'idle', token = NULL, status = NULL
            WHERE id = 1 AND state = 'stopped'
          `;
      return changed > 0;
    }

    return false;
  }

  async recoverOnStartup(): Promise<boolean> {
    return this.recoverIfStale({ forceResetPending: true });
  }

  async reset(): Promise<{
    previousState: string | null;
    previousStatus: number | null;
    state: 'idle';
  }> {
    if (!this.verify()) throw new Error('database configuration changed');
    const rows = await this.db.$queryRaw<GateRow[]>`
      SELECT state, token, status FROM Wechat2RssSourceGate WHERE id = 1
    `;
    const previous = rows[0] ?? null;
    await this.db.$executeRaw`
      INSERT INTO Wechat2RssSourceGate (id, state, token, status)
      VALUES (1, 'idle', NULL, NULL)
      ON CONFLICT(id) DO UPDATE SET state = 'idle', token = NULL, status = NULL
    `;
    return {
      previousState: previous?.state ?? null,
      previousStatus: previous?.status ?? null,
      state: 'idle',
    };
  }

  async status(): Promise<{
    state: string;
    status: number | null;
    retryAfterMs: number;
  }> {
    await this.recoverIfStale();
    const rows = await this.db.$queryRaw<GateRow[]>`
      SELECT state, token, status FROM Wechat2RssSourceGate WHERE id = 1
    `;
    const row = rows[0] ?? { state: 'idle', token: null, status: null };
    if (row.state === 'stopped') {
      const parsed = parseGateToken(row.token);
      const cooldown = this.cooldownForStatus(row.status);
      const retryAfterMs =
        parsed.timestampMs === null
          ? 0
          : Math.max(0, cooldown - (this.now() - parsed.timestampMs));
      return { state: row.state, status: row.status, retryAfterMs };
    }
    return { state: row.state, status: row.status, retryAfterMs: 0 };
  }

  async begin(): Promise<string> {
    try {
      if (!this.verify()) throw new Error('database configuration changed');
      await this.recoverIfStale();
      const token = formatGateToken(this.now(), this.bootId);
      const changed = await this.db
        .$executeRaw`UPDATE Wechat2RssSourceGate SET state = 'pending', token = ${token}, status = NULL WHERE id = 1 AND state = 'idle'`;
      if (changed !== 1) throw new Error('closed');
      return token;
    } catch {
      throw new Error('WECHAT2RSS_SOURCE_STOPPED');
    }
  }

  async finish(token: string, status: 200 | 401 | 403 | 429): Promise<void> {
    try {
      if (!this.verify()) throw new Error('database configuration changed');
      const changed =
        status === 200
          ? await this.db
              .$executeRaw`UPDATE Wechat2RssSourceGate SET state = 'idle', token = NULL, status = NULL WHERE id = 1 AND state = 'pending' AND token = ${token}`
          : await this.db
              .$executeRaw`UPDATE Wechat2RssSourceGate SET state = 'stopped', token = ${formatGateToken(this.now(), this.bootId)}, status = ${status} WHERE id = 1 AND state = 'pending' AND token = ${token}`;
      if (changed !== 1 && status === 200) {
        // Pending token may have already been recovered after timeout; do not fail a completed 200.
        return;
      }
      if (changed !== 1) throw new Error('changed');
    } catch {
      throw new Error('WECHAT2RSS_SOURCE_STOP_PERSIST_FAILED');
    }
  }

  async release(token: string): Promise<void> {
    try {
      if (!this.verify()) return;
      await this.db
        .$executeRaw`UPDATE Wechat2RssSourceGate SET state = 'idle', token = NULL, status = NULL WHERE id = 1 AND state = 'pending' AND token = ${token}`;
    } catch {
      // Best-effort release; 60s timeout and startup recovery remain as backstop.
    }
  }
}

let defaultGate: Wechat2RssSourceGate | undefined;
export function defaultWechat2RssSourceGate(): Wechat2RssSourceGate {
  const url = process.env.DATABASE_URL;
  if (!url?.startsWith('file:')) throw new Error('WECHAT2RSS_SOURCE_STOPPED');
  return (defaultGate ??= new Wechat2RssSourceGate(
    new PrismaClient({ datasources: { db: { url } } }),
    () => process.env.DATABASE_URL === url,
  ));
}
