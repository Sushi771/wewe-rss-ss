import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

/**
 * Prisma resolves relative SQLite `file:` URLs against `prisma/schema.prisma`,
 * while several runtime modules (media latch, XHS DPAPI vault, schedulers)
 * expect an absolute path in `DATABASE_URL`. Normalize once during bootstrap.
 */
function normalizeSqliteDatabaseUrl() {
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
  if (!decoded || decoded.includes('\0') || isAbsolute(decoded)) return;
  const baseDir = [
    process.cwd(),
    resolve(process.cwd(), 'apps', 'server'),
  ].find((dir) => existsSync(join(dir, 'prisma', 'schema.prisma')));
  const absolutePath = resolve(
    baseDir ?? process.cwd(),
    'prisma',
    decoded,
  ).replace(/\\/g, '/');
  process.env.DATABASE_URL = `file:${absolutePath}${query}`;
}

const configuration = () => {
  normalizeSqliteDatabaseUrl();
  const isProd = process.env.NODE_ENV === 'production';
  const port = process.env.PORT || 4000;
  const host = process.env.HOST || '0.0.0.0';

  const maxRequestPerMinute = parseInt(
    process.env.MAX_REQUEST_PER_MINUTE || '60',
  );

  const authCode = process.env.AUTH_CODE;
  const platformUrl = process.env.PLATFORM_URL || 'https://weread.111965.xyz';
  const originUrl = process.env.SERVER_ORIGIN_URL || '';

  const feedMode = process.env.FEED_MODE as 'fulltext' | '';

  const databaseType = process.env.DATABASE_TYPE || 'mysql';

  const updateDelayTime = parseInt(process.env.UPDATE_DELAY_TIME || '3');

  const enableCleanHtml = process.env.ENABLE_CLEAN_HTML === 'true';
  return {
    server: { isProd, port, host },
    throttler: { maxRequestPerMinute },
    auth: { code: authCode },
    platform: { url: platformUrl },
    feed: {
      originUrl,
      mode: feedMode,
      updateDelayTime,
      enableCleanHtml,
      obsidianPath:
        process.env.OBSIDIAN_PATH ||
        'C:\\Users\\ss\\Documents\\Obsidian Vault\\公众号的文章（待分类）',
    },
    database: {
      type: databaseType,
    },
  };
};

export default configuration;

export type ConfigurationType = ReturnType<typeof configuration>;
