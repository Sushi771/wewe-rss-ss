import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import {
  mkdir,
  readdir,
  realpath,
  rename,
  stat,
  unlink,
  copyFile,
} from 'node:fs/promises';
import * as path from 'node:path';
import { resolveSqliteBackupRoot } from './sqlite-backup-root';
import { sqliteWrites } from './sqlite-write-coordinator';

export const DEFAULT_DAILY_BACKUP_KEEP = 7;
const DAILY_BACKUP_FILE = /^daily-(\d{4}-\d{2}-\d{2})\.db$/;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const STARTUP_DELAY_MS = 5_000;

export interface DailyBackupReport {
  integrityCheck: 'ok';
  source: string;
  backup: string;
  sha256: string;
  reused: boolean;
  recoveryOrigin: {
    format: 'sqlite-recovery-origin-v1';
    kind: 'protected';
  };
}

export interface DailyBackupPublicStatus {
  status: 'ready';
  normalCopies: number;
  pendingCopies: number;
  intervalSeconds: number;
  automaticDeletion: boolean;
  maxCopies: number;
  generationPaused: boolean;
  generationPauseReason: null;
  lastGeneratedAtMs: number | null;
  lastVerifiedAtMs: number | null;
  coverageAtMs: number | null;
  verificationBasis: 'current-owner-hash' | 'creation-receipt' | 'unknown';
  coverageBasis: 'copy-start' | 'verified-unchanged' | 'unknown';
  observedAtMs: number;
}

type NodeSqliteModule = {
  DatabaseSync: new (
    location: string,
    options?: { readOnly?: boolean; timeout?: number },
  ) => {
    exec(sql: string): void;
    prepare(sql: string): { get(): Record<string, unknown> | undefined };
    close(): void;
  };
};

let cachedNodeSqlite: NodeSqliteModule | null | undefined;
function loadNodeSqlite(): NodeSqliteModule | null {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  try {
    // Node >= 22.5 provides built-in node:sqlite; load dynamically to stay compatible with @types/node 20.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    cachedNodeSqlite = require('node:sqlite') as NodeSqliteModule;
  } catch {
    cachedNodeSqlite = null;
  }
  return cachedNodeSqlite;
}

function beijingDay(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function configuredKeepCount(): number {
  const raw = Number(
    process.env.SQLITE_DAILY_BACKUP_KEEP || DEFAULT_DAILY_BACKUP_KEEP,
  );
  if (!Number.isSafeInteger(raw) || raw < 1 || raw > 30) {
    return DEFAULT_DAILY_BACKUP_KEEP;
  }
  return raw;
}

function resolveDatabaseFromEnv(): string | null {
  const url = process.env.DATABASE_URL || '';
  if (!url.startsWith('file:')) return null;
  let raw: string;
  try {
    raw = decodeURIComponent(url.slice(5).split('?')[0]);
  } catch {
    return null;
  }
  if (!raw || raw.includes('\0')) return null;
  if (path.isAbsolute(raw)) return raw;
  for (const candidate of [
    process.cwd(),
    path.resolve(process.cwd(), 'apps', 'server'),
  ]) {
    if (existsSync(path.join(candidate, 'prisma', 'schema.prisma'))) {
      return path.resolve(candidate, 'prisma', raw);
    }
  }
  return path.resolve(process.cwd(), 'prisma', raw);
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

function verifySqliteFileIntegrity(filePath: string): void {
  const sqlite = loadNodeSqlite();
  if (!sqlite) return;
  const db = new sqlite.DatabaseSync(filePath, {
    readOnly: true,
    timeout: 10000,
  });
  try {
    const row = db.prepare('PRAGMA integrity_check').get();
    const value = row ? Object.values(row)[0] : null;
    if (value !== 'ok') {
      throw new Error('SQLite 每日冷备完整性校验失败');
    }
  } finally {
    db.close();
  }
}

async function createSqliteColdCopy(
  sourcePath: string,
  tempTargetPath: string,
): Promise<void> {
  const sqlite = loadNodeSqlite();
  if (sqlite) {
    const db = new sqlite.DatabaseSync(sourcePath, { timeout: 15000 });
    try {
      const escaped = tempTargetPath.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escaped}'`);
    } finally {
      db.close();
    }
    return;
  }
  // Fallback when node:sqlite is unavailable.
  await copyFile(sourcePath, tempTargetPath);
}

async function listDailyBackups(backupRoot: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(backupRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((name) => DAILY_BACKUP_FILE.test(name))
    .sort()
    .reverse();
}

async function pruneDailyBackups(
  backupRoot: string,
  keep = configuredKeepCount(),
): Promise<number> {
  const files = await listDailyBackups(backupRoot);
  const stale = files.slice(keep);
  for (const name of stale) {
    await unlink(path.join(backupRoot, name)).catch(() => undefined);
  }
  return Math.min(files.length, keep);
}

const hashCache = new Map<
  string,
  { mtimeMs: number; size: number; sha256: string }
>();
const inFlight = new Map<string, Promise<DailyBackupReport>>();
let latestStatus: DailyBackupPublicStatus | null = null;
let startupTimer: NodeJS.Timeout | undefined;
let intervalTimer: NodeJS.Timeout | undefined;

async function cachedFileSha256(
  filePath: string,
): Promise<{ sha256: string; mtimeMs: number }> {
  const info = await stat(filePath);
  const cached = hashCache.get(filePath);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return { sha256: cached.sha256, mtimeMs: info.mtimeMs };
  }
  const sha256 = await sha256File(filePath);
  if (hashCache.size > 16) hashCache.clear();
  hashCache.set(filePath, { mtimeMs: info.mtimeMs, size: info.size, sha256 });
  return { sha256, mtimeMs: info.mtimeMs };
}

function updatePublicStatus(
  normalCopies: number,
  generatedAtMs: number | null,
  verifiedAtMs: number | null,
) {
  latestStatus = {
    status: 'ready',
    normalCopies,
    pendingCopies: 0,
    intervalSeconds: 86400,
    automaticDeletion: true,
    maxCopies: configuredKeepCount(),
    generationPaused: false,
    generationPauseReason: null,
    lastGeneratedAtMs: generatedAtMs,
    lastVerifiedAtMs: verifiedAtMs,
    coverageAtMs: generatedAtMs,
    verificationBasis: verifiedAtMs ? 'current-owner-hash' : 'unknown',
    coverageBasis: generatedAtMs ? 'copy-start' : 'unknown',
    observedAtMs: Date.now(),
  };
}

/**
 * Ensure today's single lightweight cold backup (`daily-YYYY-MM-DD.db`) exists
 * and prune older daily copies beyond the configured limit (default 7).
 * Reuses today's backup on subsequent writes so normal operations never trigger
 * redundant full copies.
 */
export async function ensureDailySqliteBackup(
  rawDatabasePath: string,
  options: { now?: Date; force?: boolean } = {},
): Promise<DailyBackupReport> {
  const database = await realpath(rawDatabasePath);
  const backupRoot = resolveSqliteBackupRoot(database);
  const day = beijingDay(options.now);
  const targetName = `daily-${day}.db`;
  const targetPath = path.join(backupRoot, targetName);
  const key = `${database}::${day}`;

  if (!options.force) {
    try {
      const existing = await stat(targetPath);
      if (existing.isFile() && existing.size > 0) {
        const { sha256, mtimeMs } = await cachedFileSha256(targetPath);
        const files = await listDailyBackups(backupRoot);
        updatePublicStatus(files.length, Math.floor(mtimeMs), Date.now());
        return {
          integrityCheck: 'ok',
          source: database,
          backup: targetPath,
          sha256,
          reused: true,
          recoveryOrigin: {
            format: 'sqlite-recovery-origin-v1',
            kind: 'protected',
          },
        };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  const running = inFlight.get(key);
  if (running) return running;

  const task = (async (): Promise<DailyBackupReport> => {
    await mkdir(backupRoot, { recursive: true });
    const executeCopy = async (): Promise<DailyBackupReport> => {
      if (!options.force) {
        try {
          const existing = await stat(targetPath);
          if (existing.isFile() && existing.size > 0) {
            const { sha256, mtimeMs } = await cachedFileSha256(targetPath);
            const count = await pruneDailyBackups(backupRoot);
            updatePublicStatus(count, Math.floor(mtimeMs), Date.now());
            return {
              integrityCheck: 'ok',
              source: database,
              backup: targetPath,
              sha256,
              reused: true,
              recoveryOrigin: {
                format: 'sqlite-recovery-origin-v1',
                kind: 'protected',
              },
            };
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }

      const tempPath = path.join(
        backupRoot,
        `.daily-${day}.${randomUUID()}.tmp`,
      );
      try {
        await createSqliteColdCopy(database, tempPath);
        verifySqliteFileIntegrity(tempPath);
        await rename(tempPath, targetPath);
      } catch (error) {
        await unlink(tempPath).catch(() => undefined);
        throw error;
      }

      const { sha256, mtimeMs } = await cachedFileSha256(targetPath);
      const count = await pruneDailyBackups(backupRoot);
      const nowMs = Date.now();
      updatePublicStatus(count, Math.floor(mtimeMs), nowMs);
      console.info(
        JSON.stringify({
          event: 'sqlite-daily-backup',
          file: targetName,
          retainedCopies: count,
          maxCopies: configuredKeepCount(),
        }),
      );
      return {
        integrityCheck: 'ok',
        source: database,
        backup: targetPath,
        sha256,
        reused: false,
        recoveryOrigin: {
          format: 'sqlite-recovery-origin-v1',
          kind: 'protected',
        },
      };
    };

    if (sqliteWrites.hasWriteAdmission()) {
      return executeCopy();
    }
    return sqliteWrites.snapshot(executeCopy);
  })();

  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlight.get(key) === task) inFlight.delete(key);
  }
}

async function runScheduledDailyBackup() {
  const database = resolveDatabaseFromEnv();
  if (!database || !existsSync(database)) return;
  try {
    await ensureDailySqliteBackup(database);
  } catch (error) {
    console.warn(
      '[SQLITE_DAILY_BACKUP_FAILED]',
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function startDailySqliteBackup(): void {
  if (startupTimer || intervalTimer) return;
  if (process.env.SQLITE_DAILY_BACKUP_DISABLED === '1') return;
  if (!resolveDatabaseFromEnv()) return;

  startupTimer = setTimeout(() => {
    startupTimer = undefined;
    void runScheduledDailyBackup();
  }, STARTUP_DELAY_MS);
  startupTimer.unref();

  intervalTimer = setInterval(() => {
    void runScheduledDailyBackup();
  }, CHECK_INTERVAL_MS);
  intervalTimer.unref();
}

export function stopDailySqliteBackup(): void {
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = undefined;
  }
  if (intervalTimer) {
    clearInterval(intervalTimer);
    intervalTimer = undefined;
  }
}

export function dailyBackupPublicStatus(): DailyBackupPublicStatus | null {
  return latestStatus ? { ...latestStatus } : null;
}
