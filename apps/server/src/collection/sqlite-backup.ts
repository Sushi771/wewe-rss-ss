import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { ensureDailySqliteBackup } from './daily-sqlite-backup';

function serverRoot(): string {
  for (const candidate of [
    process.cwd(),
    path.resolve(process.cwd(), 'apps', 'server'),
  ]) {
    if (existsSync(path.join(candidate, 'prisma', 'schema.prisma'))) {
      return candidate;
    }
  }
  return process.cwd();
}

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
  let rawPath: string;
  try {
    rawPath = decodeURIComponent(databaseUrl.slice(5).split('?')[0]);
  } catch {
    throw new Error('SQLite 数据库路径无效，本次未写入');
  }
  if (!rawPath || rawPath.includes('\0')) {
    throw new Error('SQLite 数据库路径无效，本次未写入');
  }
  const root = serverRoot();
  const database = await realpath(
    path.isAbsolute(rawPath) ? rawPath : path.resolve(root, 'prisma', rawPath),
  );
  return ensureDailySqliteBackup(database);
}
