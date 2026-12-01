import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import {
  assertImageContainer,
  decodeInlineImage,
  ImageType,
  MAX_IMAGE_BYTES,
} from './image-fetch';

export type MediaPlatform = 'wechat' | 'xhs';

export const LOCAL_MEDIA_URL_PREFIX = '/media/';

const LOCAL_MEDIA_URL_PATTERN =
  /^\/media\/(wechat|xhs)\/([a-f0-9]{2})\/([a-f0-9]{64})\.(png|jpe?g|gif|webp)$/;

const MIME_TO_EXT: Record<ImageType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const EXT_TO_MIME: Record<string, ImageType> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

function findServerRoot(): string {
  for (const candidate of [
    process.cwd(),
    path.resolve(process.cwd(), 'apps', 'server'),
    path.resolve(__dirname, '..'),
    path.resolve(__dirname, '..', '..'),
    path.resolve(__dirname, '..', '..', '..', '..'),
  ]) {
    if (fs.existsSync(path.join(candidate, 'prisma', 'schema.prisma'))) {
      return candidate;
    }
  }
  return process.cwd();
}

/**
 * Resolve the local media root directory (`apps/server/data/media`).
 * Follows DATABASE_URL when configured as a SQLite file so media lives
 * beside the active SQLite database (and isolated copies in tests).
 */
export function resolveMediaRoot(): string {
  const configured = process.env.WEWE_MEDIA_DIR?.trim();
  if (configured) return path.resolve(configured);

  const serverRoot = findServerRoot();
  const databaseUrl = process.env.DATABASE_URL || '';
  if (databaseUrl.startsWith('file:')) {
    try {
      const raw = decodeURIComponent(databaseUrl.slice(5).split('?')[0]);
      if (raw && !raw.includes('\0')) {
        const dbPath = path.isAbsolute(raw)
          ? raw
          : path.resolve(serverRoot, 'prisma', raw);
        return path.join(path.dirname(dbPath), 'media');
      }
    } catch {
      // Fall through to default server data directory.
    }
  }
  return path.join(serverRoot, 'data', 'media');
}

export function isLocalMediaUrl(src: string): boolean {
  const match = LOCAL_MEDIA_URL_PATTERN.exec(src);
  if (!match) return false;
  return match[3].startsWith(match[2]);
}

export function isArchivedImageSrc(src: string): boolean {
  return src.startsWith('data:image/') || isLocalMediaUrl(src);
}

export function localMediaExt(src: string): string | null {
  const match = LOCAL_MEDIA_URL_PATTERN.exec(src);
  if (!match || !match[3].startsWith(match[2])) return null;
  return match[4] === 'jpeg' ? 'jpg' : match[4];
}

export function resolveLocalMediaFilePath(
  src: string,
  mediaRoot = resolveMediaRoot(),
): {
  filePath: string;
  type: ImageType;
  sha256: string;
  platform: MediaPlatform;
} {
  const match = LOCAL_MEDIA_URL_PATTERN.exec(src);
  if (!match || !match[3].startsWith(match[2])) {
    throw new Error('IMAGE_RESPONSE_INVALID');
  }
  const platform = match[1] as MediaPlatform;
  const shard = match[2];
  const sha256 = match[3];
  const ext = match[4];
  const type = EXT_TO_MIME[ext];
  if (!type) throw new Error('IMAGE_RESPONSE_INVALID');
  const filePath = path.join(mediaRoot, platform, shard, `${sha256}.${ext}`);
  return { filePath, type, sha256, platform };
}

export function saveLocalMediaImageSync(
  platform: MediaPlatform,
  bytes: Buffer,
  mimeType: string,
  mediaRoot = resolveMediaRoot(),
  maxBytes = MAX_IMAGE_BYTES,
): { url: string; filePath: string; sha256: string; type: ImageType } {
  const normalizedType = assertImageContainer(
    bytes,
    mimeType.toLowerCase(),
    maxBytes,
  );
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const shard = sha256.slice(0, 2);
  const ext = MIME_TO_EXT[normalizedType];
  const dir = path.join(mediaRoot, platform, shard);
  const filePath = path.join(dir, `${sha256}.${ext}`);
  const url = `${LOCAL_MEDIA_URL_PREFIX}${platform}/${shard}/${sha256}.${ext}`;

  try {
    const existing = fs.lstatSync(filePath);
    if (
      existing.isFile() &&
      !existing.isSymbolicLink() &&
      existing.size === bytes.length
    ) {
      return { url, filePath, sha256, type: normalizedType };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, bytes, { flag: 'wx' });
    try {
      fs.renameSync(tempPath, filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'EPERM') {
        const stat = fs.lstatSync(filePath);
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          stat.size !== bytes.length
        ) {
          throw error;
        }
      } else {
        throw error;
      }
    }
  } finally {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      /* ignore temp cleanup failure */
    }
  }

  return { url, filePath, sha256, type: normalizedType };
}

export async function saveLocalMediaImage(
  platform: MediaPlatform,
  bytes: Buffer,
  mimeType: string,
  mediaRoot = resolveMediaRoot(),
  maxBytes = MAX_IMAGE_BYTES,
): Promise<{ url: string; filePath: string; sha256: string; type: ImageType }> {
  const normalizedType = assertImageContainer(
    bytes,
    mimeType.toLowerCase(),
    maxBytes,
  );
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const shard = sha256.slice(0, 2);
  const ext = MIME_TO_EXT[normalizedType];
  const dir = path.join(mediaRoot, platform, shard);
  const filePath = path.join(dir, `${sha256}.${ext}`);
  const url = `${LOCAL_MEDIA_URL_PREFIX}${platform}/${shard}/${sha256}.${ext}`;

  try {
    const existing = await fsp.lstat(filePath);
    if (
      existing.isFile() &&
      !existing.isSymbolicLink() &&
      existing.size === bytes.length
    ) {
      return { url, filePath, sha256, type: normalizedType };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  await fsp.mkdir(dir, { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await fsp.writeFile(tempPath, bytes, { flag: 'wx' });
    try {
      await fsp.rename(tempPath, filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'EPERM') {
        const stat = await fsp.lstat(filePath);
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          stat.size !== bytes.length
        ) {
          throw error;
        }
      } else {
        throw error;
      }
    }
  } finally {
    await fsp.unlink(tempPath).catch(() => undefined);
  }

  return { url, filePath, sha256, type: normalizedType };
}

export function readLocalMediaImageSync(
  src: string,
  maxBytes = MAX_IMAGE_BYTES,
  mediaRoot = resolveMediaRoot(),
): { bytes: Buffer; type: ImageType; filePath: string } {
  const { filePath, type } = resolveLocalMediaFilePath(src, mediaRoot);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    throw new Error('IMAGE_RESPONSE_INVALID');
  }
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.size <= 0 ||
    stat.size > maxBytes
  ) {
    throw new Error('IMAGE_RESPONSE_INVALID');
  }
  const bytes = fs.readFileSync(filePath);
  return {
    bytes,
    type: assertImageContainer(bytes, type, maxBytes),
    filePath,
  };
}

export async function readLocalMediaImage(
  src: string,
  maxBytes = MAX_IMAGE_BYTES,
  mediaRoot = resolveMediaRoot(),
): Promise<{ bytes: Buffer; type: ImageType; filePath: string }> {
  const { filePath, type } = resolveLocalMediaFilePath(src, mediaRoot);
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(filePath);
  } catch {
    throw new Error('IMAGE_RESPONSE_INVALID');
  }
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.size <= 0 ||
    stat.size > maxBytes
  ) {
    throw new Error('IMAGE_RESPONSE_INVALID');
  }
  const bytes = await fsp.readFile(filePath);
  return {
    bytes,
    type: assertImageContainer(bytes, type, maxBytes),
    filePath,
  };
}

export function readArchivedImageSync(
  src: string,
  maxBytes = MAX_IMAGE_BYTES,
  mediaRoot = resolveMediaRoot(),
): { bytes: Buffer; type: ImageType } {
  if (src.startsWith('data:')) return decodeInlineImage(src, maxBytes);
  if (isLocalMediaUrl(src)) {
    const { bytes, type } = readLocalMediaImageSync(src, maxBytes, mediaRoot);
    return { bytes, type };
  }
  throw new Error('IMAGE_RESPONSE_INVALID');
}

export async function readArchivedImage(
  src: string,
  maxBytes = MAX_IMAGE_BYTES,
  mediaRoot = resolveMediaRoot(),
): Promise<{ bytes: Buffer; type: ImageType }> {
  if (src.startsWith('data:')) return decodeInlineImage(src, maxBytes);
  if (isLocalMediaUrl(src)) {
    const { bytes, type } = await readLocalMediaImage(src, maxBytes, mediaRoot);
    return { bytes, type };
  }
  throw new Error('IMAGE_RESPONSE_INVALID');
}

export function rewriteLocalMediaUrlsForOrigin(
  html: string,
  originUrl?: string | null,
): string {
  const origin = (originUrl || '').trim().replace(/\/+$/, '');
  if (!origin || !html.includes(LOCAL_MEDIA_URL_PREFIX)) return html;
  return html.replace(
    /(\bsrc\s*=\s*["'])(\/media\/(?:wechat|xhs)\/[a-f0-9]{2}\/[a-f0-9]{64}\.(?:png|jpe?g|gif|webp))(["'])/gi,
    `$1${origin}$2$3`,
  );
}
