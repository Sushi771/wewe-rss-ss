import { existsSync } from 'node:fs';
import * as path from 'node:path';

/**
 * Locate the `apps/server` root directory that owns `prisma/schema.prisma`.
 */
export function findServerRoot(): string {
  for (const candidate of [
    process.cwd(),
    path.resolve(process.cwd(), 'apps', 'server'),
    path.resolve(__dirname, '..'),
    path.resolve(__dirname, '..', '..'),
    path.resolve(__dirname, '..', '..', '..', '..'),
  ]) {
    if (existsSync(path.join(candidate, 'prisma', 'schema.prisma'))) {
      return candidate;
    }
  }
  return process.cwd();
}

/**
 * Resolve a Prisma SQLite `file:` DATABASE_URL into an absolute filesystem path.
 * Relative paths are resolved against `<serverRoot>/prisma` to match Prisma's schema resolution.
 */
export function resolveSqliteDatabasePath(
  databaseUrl = process.env.DATABASE_URL || '',
  options: { requireAbsolute?: boolean; serverRoot?: string } = {},
): string | null {
  if (!databaseUrl.startsWith('file:')) return null;
  const queryIndex = databaseUrl.indexOf('?');
  const rawPath =
    queryIndex === -1 ? databaseUrl.slice(5) : databaseUrl.slice(5, queryIndex);
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes('\0')) return null;
  if (path.isAbsolute(decoded)) return decoded;
  if (options.requireAbsolute) return null;
  const root = options.serverRoot ?? findServerRoot();
  return path.resolve(root, 'prisma', decoded);
}

/**
 * Normalize a relative SQLite `file:` DATABASE_URL in `process.env.DATABASE_URL`
 * into an absolute `file:` URL once during server bootstrap.
 */
export function normalizeSqliteDatabaseUrl(): void {
  const url = process.env.DATABASE_URL;
  if (!url || !url.startsWith('file:')) return;
  const queryIndex = url.indexOf('?');
  const rawPath = queryIndex === -1 ? url.slice(5) : url.slice(5, queryIndex);
  const query = queryIndex === -1 ? '' : url.slice(queryIndex);
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return;
  }
  if (!decoded || decoded.includes('\0') || path.isAbsolute(decoded)) return;
  const absolutePath = path
    .resolve(findServerRoot(), 'prisma', decoded)
    .replace(/\\/g, '/');
  process.env.DATABASE_URL = `file:${absolutePath}${query}`;
}
