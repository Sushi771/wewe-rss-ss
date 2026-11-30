#!/usr/bin/env node
'use strict';

/**
 * One-time migration script:
 * Extracts inline `data:image/...;base64,...` images from `articles.content_html`
 * and `xhs_notes.content_html` to local content-addressed files under
 * `apps/server/data/media/{wechat|xhs}/<2hex>/<sha256>.<ext>`, rewrites HTML
 * img src attributes to relative paths (`/media/{wechat|xhs}/...`), preserves
 * `article_search_documents`, and runs `VACUUM` to shrink `wewe-rss.db`.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex');
const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};
const DATA_URI_REGEX =
  /data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\r\n]+)/g;
const LOCAL_MEDIA_REF_REGEX =
  /\/media\/(wechat|xhs)\/([a-f0-9]{2})\/([a-f0-9]{64})\.(png|jpe?g|gif|webp)/g;

function parseArgs(argv) {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  let dbPath = path.join(repoRoot, 'apps', 'server', 'data', 'wewe-rss.db');
  let mediaDir = '';
  let dryRun = false;
  let skipBakCheck = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--db' && argv[i + 1]) {
      dbPath = path.resolve(argv[++i]);
    } else if (arg === '--media-dir' && argv[i + 1]) {
      mediaDir = path.resolve(argv[++i]);
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--skip-bak-check') {
      skipBakCheck = true;
    }
  }
  if (!mediaDir) {
    mediaDir = path.join(path.dirname(dbPath), 'media');
  }
  return { dbPath, mediaDir, dryRun, skipBakCheck };
}

function assertValidImage(bytes, mime) {
  if (!bytes.length || bytes.length > 30_000_000) {
    throw new Error(`Invalid image byte size (${bytes.length}) for ${mime}`);
  }
  const valid =
    (mime === 'image/png' &&
      bytes.length >= 45 &&
      bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
      bytes.readUInt32BE(8) === 13 &&
      bytes.subarray(12, 16).toString('ascii') === 'IHDR' &&
      bytes.subarray(-12).equals(PNG_END)) ||
    (mime === 'image/jpeg' &&
      bytes.length >= 64 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes.includes(Buffer.from([0xff, 0xda])) &&
      [
        0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce,
        0xcf,
      ].some((marker) => bytes.includes(Buffer.from([0xff, marker]))) &&
      bytes[bytes.length - 2] === 0xff &&
      bytes[bytes.length - 1] === 0xd9) ||
    (mime === 'image/gif' &&
      bytes.length >= 20 &&
      ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii')) &&
      bytes.includes(0x2c, 13) &&
      bytes[bytes.length - 1] === 0x3b) ||
    (mime === 'image/webp' &&
      bytes.length >= 16 &&
      bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.readUInt32LE(4) === bytes.length - 8 &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP' &&
      ['VP8 ', 'VP8L', 'VP8X'].includes(
        bytes.subarray(12, 16).toString('ascii'),
      ));
  if (!valid) {
    throw new Error(`Image container check failed for ${mime} (${bytes.length} bytes)`);
  }
}

function writeMediaFile(mediaDir, platform, bytes, mime, dryRun) {
  assertValidImage(bytes, mime);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const shard = sha256.slice(0, 2);
  const ext = MIME_TO_EXT[mime];
  if (!ext) throw new Error(`Unsupported MIME: ${mime}`);
  const dir = path.join(mediaDir, platform, shard);
  const filePath = path.join(dir, `${sha256}.${ext}`);
  const relUrl = `/media/${platform}/${shard}/${sha256}.${ext}`;

  let created = false;
  if (!dryRun) {
    let exists = false;
    try {
      const stat = fs.lstatSync(filePath);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size === bytes.length) {
        exists = true;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (!exists) {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(tmp, bytes, { flag: 'wx' });
        fs.renameSync(tmp, filePath);
        created = true;
      } finally {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      }
    }
    const verified = fs.lstatSync(filePath);
    if (!verified.isFile() || verified.size !== bytes.length) {
      throw new Error(`Post-write verification failed for ${filePath}`);
    }
  }
  return { relUrl, filePath, sha256, bytesLength: bytes.length, created };
}

function collectStats(db, dbPath) {
  const fileSize = fs.statSync(dbPath).size;
  const feeds = db.prepare('SELECT COUNT(*) AS n FROM feeds').get().n;
  const xhsCreators = db.prepare('SELECT COUNT(*) AS n FROM xhs_creators').get().n;
  const articles = db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN content_html IS NOT NULL AND content_html != '' THEN 1 ELSE 0 END) AS withHtml,
        SUM(CASE WHEN content_html LIKE '%data:image/%' THEN 1 ELSE 0 END) AS withBase64,
        SUM(CASE WHEN content_html LIKE '%/media/wechat/%' THEN 1 ELSE 0 END) AS withLocalMedia,
        COALESCE(SUM(LENGTH(CAST(content_html AS BLOB))), 0) AS htmlBytes
      FROM articles`,
    )
    .get();
  const xhsNotes = db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN content_html IS NOT NULL AND content_html != '' THEN 1 ELSE 0 END) AS withHtml,
        SUM(CASE WHEN content_html LIKE '%data:image/%' THEN 1 ELSE 0 END) AS withBase64,
        SUM(CASE WHEN content_html LIKE '%/media/xhs/%' THEN 1 ELSE 0 END) AS withLocalMedia,
        COALESCE(SUM(LENGTH(CAST(content_html AS BLOB))), 0) AS htmlBytes
      FROM xhs_notes`,
    )
    .get();
  const searchDocs = db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN pending = 0 THEN 1 ELSE 0 END) AS indexed,
        SUM(CASE WHEN body_cached = 1 THEN 1 ELSE 0 END) AS bodyCached
      FROM article_search_documents`,
    )
    .get();
  return {
    fileSizeBytes: fileSize,
    fileSizeMB: Number((fileSize / 1048576).toFixed(2)),
    feeds,
    xhsCreators,
    articles: {
      total: Number(articles.total),
      withHtml: Number(articles.withHtml),
      withBase64: Number(articles.withBase64),
      withLocalMedia: Number(articles.withLocalMedia),
      htmlMB: Number((Number(articles.htmlBytes) / 1048576).toFixed(2)),
    },
    xhsNotes: {
      total: Number(xhsNotes.total),
      withHtml: Number(xhsNotes.withHtml),
      withBase64: Number(xhsNotes.withBase64),
      withLocalMedia: Number(xhsNotes.withLocalMedia),
      htmlMB: Number((Number(xhsNotes.htmlBytes) / 1048576).toFixed(2)),
    },
    searchDocs: {
      total: Number(searchDocs.total),
      indexed: Number(searchDocs.indexed),
      bodyCached: Number(searchDocs.bodyCached),
    },
  };
}

function migrateTable(db, { table, platform, mediaDir, dryRun, preserveSearchDocs }) {
  const ids = db
    .prepare(`SELECT id FROM ${table} WHERE content_html LIKE '%data:image/%' ORDER BY id`)
    .all()
    .map((r) => r.id);

  const selectHtml = db.prepare(`SELECT content_html FROM ${table} WHERE id = ?`);
  const updateHtml = db.prepare(`UPDATE ${table} SET content_html = ? WHERE id = ?`);
  const selectSearchDoc = preserveSearchDocs
    ? db.prepare(
        `SELECT body_text, body_cached, pending, generation FROM article_search_documents WHERE article_id = ?`,
      )
    : null;
  const restoreSearchDoc = preserveSearchDocs
    ? db.prepare(
        `UPDATE article_search_documents SET body_text = ?, body_cached = ?, pending = ?, generation = ? WHERE article_id = ?`,
      )
    : null;

  let rowsUpdated = 0;
  let imageRefsReplaced = 0;
  const uniqueFiles = new Map();
  const BATCH_SIZE = 20;

  for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
    const batch = ids.slice(offset, offset + BATCH_SIZE);
    const prepared = [];

    for (const id of batch) {
      const row = selectHtml.get(id);
      if (!row || !row.content_html) continue;
      let countInRow = 0;
      const rewritten = row.content_html.replace(DATA_URI_REGEX, (_match, rawMime, rawB64) => {
        const mime = rawMime.toLowerCase();
        const cleaned = rawB64.replace(/\s+/g, '');
        const bytes = Buffer.from(cleaned, 'base64');
        const written = writeMediaFile(mediaDir, platform, bytes, mime, dryRun);
        if (!uniqueFiles.has(written.sha256)) {
          uniqueFiles.set(written.sha256, written.bytesLength);
        }
        countInRow++;
        imageRefsReplaced++;
        return written.relUrl;
      });
      if (countInRow > 0) {
        if (rewritten.includes('data:image/')) {
          throw new Error(`Residual data:image/ left in ${table} id=${id}`);
        }
        const searchDoc = selectSearchDoc ? selectSearchDoc.get(id) : null;
        prepared.push({ id, rewritten, searchDoc });
      }
    }

    if (!dryRun && prepared.length > 0) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const item of prepared) {
          updateHtml.run(item.rewritten, item.id);
          if (restoreSearchDoc && item.searchDoc) {
            restoreSearchDoc.run(
              item.searchDoc.body_text,
              item.searchDoc.body_cached,
              item.searchDoc.pending,
              item.searchDoc.generation,
              item.id,
            );
          }
          rowsUpdated++;
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    } else {
      rowsUpdated += prepared.length;
    }
  }

  let uniqueBytes = 0;
  for (const len of uniqueFiles.values()) uniqueBytes += len;

  return {
    table,
    platform,
    candidateRows: ids.length,
    rowsUpdated,
    imageRefsReplaced,
    uniqueFiles: uniqueFiles.size,
    uniqueMB: Number((uniqueBytes / 1048576).toFixed(2)),
  };
}

function verifyAllReferencedMediaFiles(db, mediaDir) {
  let refsChecked = 0;
  const checkedPaths = new Set();
  for (const table of ['articles', 'xhs_notes']) {
    const rows = db
      .prepare(`SELECT id, content_html FROM ${table} WHERE content_html LIKE '%/media/%'`)
      .all();
    for (const row of rows) {
      let m;
      LOCAL_MEDIA_REF_REGEX.lastIndex = 0;
      while ((m = LOCAL_MEDIA_REF_REGEX.exec(row.content_html)) !== null) {
        refsChecked++;
        const rel = m[0];
        if (checkedPaths.has(rel)) continue;
        const filePath = path.join(mediaDir, m[1], m[2], `${m[3]}.${m[4]}`);
        const stat = fs.lstatSync(filePath);
        if (!stat.isFile() || stat.size <= 0) {
          throw new Error(`Missing or empty migrated media file: ${filePath} (referenced by ${table}:${row.id})`);
        }
        checkedPaths.add(rel);
      }
    }
  }
  return { refsChecked, uniqueFilesVerified: checkedPaths.size };
}

function main() {
  const { dbPath, mediaDir, dryRun, skipBakCheck } = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database not found: ${dbPath}`);
  }
  if (!dryRun && !skipBakCheck) {
    const bakPath = path.join(path.dirname(dbPath), 'wewe-rss.db.pre-cleanup-20261129.bak');
    if (!fs.existsSync(bakPath)) {
      throw new Error(`Safety backup missing: ${bakPath}`);
    }
  }

  const db = new DatabaseSync(dbPath, { timeout: 30000 });
  try {
    const preCheck = db.prepare('PRAGMA integrity_check').get();
    if (Object.values(preCheck)[0] !== 'ok') {
      throw new Error(`Pre-migration integrity_check failed: ${JSON.stringify(preCheck)}`);
    }

    const before = collectStats(db, dbPath);
    console.log('[BEFORE]', JSON.stringify(before));

    const articlesResult = migrateTable(db, {
      table: 'articles',
      platform: 'wechat',
      mediaDir,
      dryRun,
      preserveSearchDocs: true,
    });
    console.log('[MIGRATED articles]', JSON.stringify(articlesResult));

    const xhsResult = migrateTable(db, {
      table: 'xhs_notes',
      platform: 'xhs',
      mediaDir,
      dryRun,
      preserveSearchDocs: false,
    });
    console.log('[MIGRATED xhs_notes]', JSON.stringify(xhsResult));

    if (!dryRun) {
      console.log('[VACUUM] Starting VACUUM...');
      const t0 = Date.now();
      db.exec('VACUUM');
      console.log(`[VACUUM] Completed in ${((Date.now() - t0) / 1000).toFixed(2)}s`);

      const postCheck = db.prepare('PRAGMA integrity_check').get();
      if (Object.values(postCheck)[0] !== 'ok') {
        throw new Error(`Post-migration integrity_check failed: ${JSON.stringify(postCheck)}`);
      }
    }

    const after = collectStats(db, dbPath);
    console.log('[AFTER]', JSON.stringify(after));

    if (!dryRun) {
      // Strict zero-loss assertions
      if (after.feeds !== before.feeds) {
        throw new Error(`Feed count mismatch: ${before.feeds} -> ${after.feeds}`);
      }
      if (after.xhsCreators !== before.xhsCreators) {
        throw new Error(`XHS creator count mismatch: ${before.xhsCreators} -> ${after.xhsCreators}`);
      }
      if (after.articles.total !== before.articles.total) {
        throw new Error(`Article count mismatch: ${before.articles.total} -> ${after.articles.total}`);
      }
      if (after.articles.withHtml !== before.articles.withHtml) {
        throw new Error(`Article HTML count mismatch: ${before.articles.withHtml} -> ${after.articles.withHtml}`);
      }
      if (after.xhsNotes.total !== before.xhsNotes.total) {
        throw new Error(`XHS note count mismatch: ${before.xhsNotes.total} -> ${after.xhsNotes.total}`);
      }
      if (after.xhsNotes.withHtml !== before.xhsNotes.withHtml) {
        throw new Error(`XHS note HTML count mismatch: ${before.xhsNotes.withHtml} -> ${after.xhsNotes.withHtml}`);
      }
      if (after.articles.withBase64 !== 0 || after.xhsNotes.withBase64 !== 0) {
        throw new Error(
          `Base64 images remain after migration: articles=${after.articles.withBase64}, xhs_notes=${after.xhsNotes.withBase64}`,
        );
      }
      if (
        after.searchDocs.total !== before.searchDocs.total ||
        after.searchDocs.indexed !== before.searchDocs.indexed
      ) {
        throw new Error(
          `Search doc count mismatch: before=${JSON.stringify(before.searchDocs)} after=${JSON.stringify(after.searchDocs)}`,
        );
      }
      const mediaVerify = verifyAllReferencedMediaFiles(db, mediaDir);
      console.log('[MEDIA VERIFY]', JSON.stringify(mediaVerify));
    }
  } finally {
    db.close();
  }
}

main();
