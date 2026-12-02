import { realpath } from 'node:fs/promises';
import { ensureDailySqliteBackup } from './daily-sqlite-backup';
import { resolveSqliteDatabasePath } from './sqlite-path';

/**
 * Lightweight daily backup entry point.
 * Replaces high-frequency pre-write full backups with at most one verified
 * daily cold backup (`daily-YYYY-MM-DD.db`, retaining the newest 7 copies).
 */
export async function createVerifiedSqliteBackup(
  options: { allowMysqlSkip?: boolean } = {},
) {
  const databaseUrl = process.env.DATABASE_URL || '';
  if (options.allowMysqlSkip === true && databaseUrl.startsWith('mysql://')) {
    try {
      if (!new URL(databaseUrl).hostname) throw new Error();
    } catch {
      throw new Error('MySQL 数据库连接地址无效，本次未写入');
    }
    return { skipped: true as const, databaseType: 'mysql' as const };
  }
  if (!databaseUrl.startsWith('file:')) {
    throw new Error('当前数据库不是 SQLite，无法执行每日冷备');
  }
  const resolved = resolveSqliteDatabasePath(databaseUrl);
  if (!resolved) {
    throw new Error('SQLite 数据库路径无效，本次未写入');
  }
  const database = await realpath(resolved);
  return ensureDailySqliteBackup(database);
}
