import {
  managedWechatActiveRefresh,
  managedWechatLocalCache,
  readChannelState,
  taskDatabaseFor,
  withChannelExecution,
  withChannelLease,
} from './channel-task-control';
import { mediaTransaction } from './media-transaction';
import { createHash } from 'node:crypto';
import {
  incrementalWrite,
  assertIncrementalTransaction,
} from './incremental-write';
import { Injectable, Logger } from '@nestjs/common';
import { Article } from '@prisma/client';
import {
  persistArticleFailures,
  snapshotFailureId,
} from './article-failure-ledger';
import { legacyArticleIdentityAmbiguous } from './legacy-article-identity';
import { PrismaService } from '../prisma/prisma.service';
import axios from 'axios';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { load } from 'cheerio';
import {
  canonicalArticleUrl,
  parseCsv,
  parsePublishTime,
  readMetrics,
  mergeMetrics,
  Metrics,
} from './collection-format';
import { articleIdentity } from './article-page';
import {
  archiveProviderImages,
  supplementSavedBodyImages,
} from './archive-provider-images';
import { saveLocalMediaImage } from './local-media-store';
import {
  assertSavedMediaSnapshots,
  retainUnconfirmedSavedMedia,
  SavedMediaWrite,
} from './saved-media-writeback';
import { wechat2RssProvider } from './provider-registry';
import { assertProviderPage, ProviderPage } from './subscription-provider';
import { cacheDataChanged, hintMediaArticles } from '../feeds/cache-sync-state';
import { mediaSafetyStop } from '../feeds/media-safety-stop';
import { defaultWechat2RssSourceGate } from './wechat2rss-source-gate';
import {
  assertSavedArticleIdentity,
  bodyRetryTarget,
  bodyRetryFailure,
  bodyRetryRequestFailure,
  bodyRetryMessages,
  BodyRetryResult,
  BodyRetryBlockedError,
  fetchArticleBody,
} from './article-body-retry';

async function resolvePublicArticle(shortId: string, mpId: string) {
  if (!/^[A-Za-z0-9_-]{22}$/.test(shortId))
    throw new Error('旧文章不是可验证的微信短链');
  try {
    const { data } = await axios.get(`https://mp.weixin.qq.com/s/${shortId}`, {
      timeout: 15000,
      maxRedirects: 0,
      maxContentLength: 10 * 1024 * 1024,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
      },
    });
    const identity = articleIdentity(data);
    if (
      identity.mpId !== mpId ||
      identity.canonical !== `https://mp.weixin.qq.com/s/${shortId}`
    )
      throw new Error('身份不一致');
    return identity;
  } catch {
    throw new Error(
      `无法核验旧文章 ${shortId} 的原文身份，本次未写入，避免创建重复文章`,
    );
  }
}

type CollectedArticle = ReturnType<typeof canonicalArticleUrl> & {
  title: string;
  publishTime: number;
  metrics: Metrics;
  contentHtml?: string;
};
type ImportInput = { directory: string; mpId?: string; mpName?: string };

@Injectable()
export class CollectionService {
  constructor(private readonly prisma: PrismaService) {}

  private readonly publicCollections = new Set<string>();

  private async readWechat2RssAvatar(
    feed: { id: string; mpCover: string; collectionChannel: string | null },
    provider: ReturnType<typeof wechat2RssProvider>,
  ) {
    return !feed.mpCover &&
      feed.collectionChannel === 'wechat2rss' &&
      typeof provider.fetchFeedAvatar === 'function'
      ? provider.fetchFeedAvatar(feed.id)
      : undefined;
  }

  private writeWechat2RssAvatar(
    tx: Pick<typeof this.prisma, 'feed'>,
    mpId: string,
    avatar: string | undefined,
  ) {
    return avatar
      ? tx.feed.updateMany({
          where: { id: mpId, collectionChannel: 'wechat2rss', mpCover: '' },
          data: { mpCover: avatar },
        })
      : Promise.resolve();
  }

  /** Cache-only metadata continuation. A completed body must not skip an avatar. */
  async supplementWechat2RssAvatar(mpId: string) {
    const feed = await this.prisma.feed.findUniqueOrThrow({
      where: { id: mpId },
    });
    const avatar = await this.readWechat2RssAvatar(feed, wechat2RssProvider());
    if (!avatar) return;
    await incrementalWrite(this.prisma, Buffer.byteLength(avatar), () =>
      this.prisma.$transaction(async (tx) => {
        await assertIncrementalTransaction(tx);
        await this.writeWechat2RssAvatar(tx, mpId, avatar);
      }),
    );
  }

  async collectWechat2RssRecent(
    ...input: Parameters<CollectionService['collectWechat2RssRecentOwned']>
  ) {
    const [request] = input;
    if (
      managedWechatLocalCache() &&
      request.cachedPage &&
      request.fetchMedia === false &&
      request.trigger === 'scheduled' &&
      !request.acceptedFeedPath &&
      !request.savedMedia &&
      !request.nightMediaUntil &&
      !request.failureAttempt
    ) {
      const database = await taskDatabaseFor(this.prisma);
      return withChannelLease(
        'wechat',
        async () => {
          if (
            process.env.WECHAT2RSS_RECOVERY_HOLD === '1' ||
            process.env.WECHAT2RSS_LOCAL_CACHE_SYNC !== '1' ||
            (!(await readChannelState('wechat', database)).paused &&
              !managedWechatActiveRefresh())
          )
            throw Error('CACHE_SYNC_SOURCE_PAUSE_REQUIRED');
          return this.collectWechat2RssRecentOwned(request);
        },
        database,
      );
    }
    return withChannelExecution(
      'wechat',
      () => this.collectWechat2RssRecentOwned(...input),
      undefined,
      await taskDatabaseFor(this.prisma),
    );
  }
  private async collectWechat2RssRecentOwned(input: {
    mpId: string;
    mpName: string;
    trigger: 'local-manual' | 'scheduled' | 'public';
    /** Internal, receipt-proved cache path; never accepted from public input. */
    acceptedFeedPath?: string;
    listOnly?: boolean;
    /** Internal validated existing-cache snapshot; never exposed as public input. */
    cachedPage?: ProviderPage;
    /** Hard local-only media fence, including protected-saver fallback. */
    fetchMedia?: boolean;
    /** Internal one-batch exception; public refresh keeps its normal night fence. */
    nightMediaUntil?: number;
    /** Internal exact stored-body repair; no upstream or historical feed writes. */
    savedMedia?: SavedMediaWrite;
    /** Stable, durable caller-provided identity for this attempt. */
    failureAttempt?: {
      id: string;
      feedId: string;
      stage: 'list' | 'media';
      at: number;
    };
    /** Identity-validated page before body-protection transforms. */
    failureOriginalPage?: ProviderPage;
  }) {
    const failure = input.failureAttempt && { ...input.failureAttempt };
    if (
      failure &&
      (!/^[a-f0-9]{64}$/.test(failure.id) ||
        failure.feedId !== input.mpId ||
        failure.stage !== (input.listOnly ? 'list' : 'media') ||
        !Number.isSafeInteger(failure.at) ||
        failure.at < 1)
    )
      throw new Error('FAILURE_ATTEMPT_REQUIRED');
    if (
      !input.savedMedia &&
      input.fetchMedia === undefined &&
      process.env.WECHAT2RSS_CACHE_SYNC === '1' &&
      process.env.WECHAT2RSS_ENABLED === '1' &&
      process.env.WEWE_ACCEPTANCE_MODE !== '1' &&
      !process.env.REHEARSAL_GUARD_REPORT
    ) {
      // Normal newly saved text completes before the durable media lane runs.
      input = { ...input, fetchMedia: false };
    }
    const phaseStarted = Date.now();
    if (this.publicCollections.has(input.mpId))
      throw new Error('该公众号正在更新，请等待本次结束');
    this.publicCollections.add(input.mpId);
    try {
      const feed = await this.prisma.feed.findUniqueOrThrow({
        where: { id: input.mpId },
      });
      if (feed.mpName !== input.mpName)
        throw new Error('订阅名称已变化，本次未写入');
      // A validated local page needs no provider configuration or source access.
      const provider = input.cachedPage ? undefined : wechat2RssProvider();
      // Cache reads do not submit upstream work. A collection-account state
      // cannot invalidate already cached identities/body bytes; the cache
      // endpoint still enforces its own access and response validation.
      // All ordinary refreshes only consume cache. /addurl is reserved for an
      // explicit new-subscription action; /add also updates already subscribed feeds.
      const feedAvatar = input.cachedPage
        ? undefined
        : await this.readWechat2RssAvatar(feed, provider!);
      const supplementAvatar = (tx: Pick<typeof this.prisma, 'feed'>) =>
        this.writeWechat2RssAvatar(tx, input.mpId, feedAvatar);
      const accepted = false;
      const fetched =
        input.cachedPage ||
        (input.acceptedFeedPath
          ? await provider!.fetchAcceptedArticles(
              input.acceptedFeedPath,
              input.mpId,
            )
          : await provider!.fetchArticles(input.mpId, input.mpName));
      if (
        !fetched ||
        !Array.isArray(fetched.articles) ||
        fetched.articles.length > 1000
      )
        throw new Error('PROVIDER_PAGE_INVALID');
      // The storage contract accepts only canonical HTTPS URLs. Normalize
      // upstream parameter order before validating IDs and saving any article.
      const normalized = {
        ...fetched,
        articles: fetched.articles.map((item) => {
          try {
            if (new URL(item.url).protocol !== 'https:') throw new Error();
            return { ...item, url: canonicalArticleUrl(item.url).url };
          } catch {
            throw new Error('PROVIDER_ARTICLE_IDENTITY_INVALID');
          }
        }),
      };
      const validated = assertProviderPage(normalized, input.mpId);
      const original = input.failureOriginalPage
        ? assertProviderPage(input.failureOriginalPage, input.mpId)
        : validated;
      const originals = new Map(
        original.articles.map((item) => [item.id, item]),
      );
      const originalDelta = validated.articles.map((item) => {
        const before = originals.get(item.id);
        if (
          !before ||
          before.url !== item.url ||
          before.mpId !== item.mpId ||
          before.title !== item.title ||
          before.publishTime !== item.publishTime
        )
          throw new Error('FAILURE_PAGE_IDENTITY_MISMATCH');
        return before;
      });
      const deltaIds = new Set(originalDelta.map((item) => item.id));
      if (original.bodyFailures?.some((item) => !deltaIds.has(item.id)))
        throw new Error('FAILURE_PAGE_INCOMPLETE');
      const failurePage = { ...original, articles: originalDelta };
      // The first visible list contains real identities/times, with no false body
      // readiness. Full body/image archiving follows in the durable task.
      const safety =
        input.cachedPage && !input.listOnly && input.fetchMedia !== false
          ? await mediaSafetyStop(process.env.DATABASE_URL || '')
          : undefined;
      const page = input.listOnly
        ? {
            ...validated,
            articles: validated.articles.map((item) => ({
              ...item,
              contentHtml: null,
              picUrl: '',
            })),
            bodyMissing: validated.articles.length,
          }
        : await archiveProviderImages(validated, {
            preserveTextOnImageFailure: true,
            verifiedImages: input.savedMedia?.images,
            ...(!input.cachedPage && input.fetchMedia === false
              ? { canFetchImage: () => false }
              : {}),
            imageSourceGate: defaultWechat2RssSourceGate,
            ...(input.cachedPage
              ? {
                  requestGapMs: 250,
                  canFetchImage: () =>
                    input.fetchMedia !== false &&
                    process.env.WECHAT2RSS_CACHE_MEDIA !== '0' &&
                    safety?.isBlocked() === false &&
                    (new Date(Date.now() + 8 * 3600000).getUTCHours() >= 6 ||
                      (input.nightMediaUntil !== undefined &&
                        Date.now() < input.nightMediaUntil)),
                  onMediaBlocked: () => safety!.stop(),
                }
              : {}),
          });
      if (!page.articles.length) {
        // Publisher metadata can be ready before the first article. The
        // conditional write preserves a concurrently changed avatar/source.
        if (!input.cachedPage)
          await incrementalWrite(this.prisma, 4096, () =>
            this.prisma.$transaction(async (tx) => {
              await assertIncrementalTransaction(tx);
              await supplementAvatar(tx);
            }),
          );
        return {
          source: 'wechat2rss' as const,
          status: 'pending' as const,
          complete: false as const,
          coverage: 'none' as const,
          articles: 0,
          created: 0,
          updated: 0,
          accepted,
          bodyMissing: 0,
          imageBlocked: 0,
          identitySkipped: 0,
          identitySkippedArticles: [],
          listReady: false,
          bodyReady: false,
          message:
            '订阅已保留，当前缓存尚无可核验文章；稍后使用更新读取缓存，本次未提交上游更新。',
        };
      }
      let created = 0;
      let updated = 0;
      const identitySkippedArticles: Array<{
        id: string;
        code: 'LEGACY_IDENTITY_UNVERIFIED';
      }> = [];
      const summary = () => ({
        source: 'wechat2rss' as const,
        status: 'partial' as const,
        complete: false as const,
        coverage: page.coverage,
        articles: page.articles.length - identitySkippedArticles.length,
        created,
        updated,
        accepted,
        bodyMissing: page.bodyMissing,
        identitySkipped: identitySkippedArticles.length,
        identitySkippedArticles,
        listReady: page.articles.length > identitySkippedArticles.length,
        bodyReady:
          !input.listOnly &&
          identitySkippedArticles.length === 0 &&
          page.bodyMissing === 0 &&
          page.imageBlocked === 0,
        imageBlocked: page.imageBlocked,
        mediaRequestBlocked: page.mediaRequestBlocked,
        message:
          `读取私有实例缓存 ${page.articles.length} 篇，归档新增 ${created}、补全 ${updated}。` +
          (identitySkippedArticles.length
            ? ` ${identitySkippedArticles.length} 篇与旧记录身份无法区分，已隔离；旧正文保留，其余可核验文章已同步。`
            : '') +
          (accepted ? '上游新任务仍可能进行中。' : '') +
          ` 正文缺失 ${page.bodyMissing}，图片受限 ${page.imageBlocked}；订阅前历史与非群发不保证覆盖。`,
      });
      const payloadBytes = Buffer.byteLength(JSON.stringify(page));
      const receiptId = createHash('sha256')
        .update(
          JSON.stringify([
            'cache-refresh-v1',
            input.mpId,
            !!input.listOnly,
            input.fetchMedia !== false,
            {
              ...page,
              articles: [...page.articles].sort((x, y) =>
                x.id.localeCompare(y.id),
              ),
            },
          ]),
        )
        .digest('hex');
      let committed: ReturnType<typeof summary> | undefined;
      const transactionStarted = Date.now();
      Logger.log(
        `Cache prepare: ${transactionStarted - phaseStarted}ms; articles=${page.articles.length}`,
      );
      const writeCache = () =>
        this.prisma.$transaction(
          async (tx) => {
            await assertIncrementalTransaction(tx);
            if (input.savedMedia)
              await assertSavedMediaSnapshots(tx, input.savedMedia);
            const currentFeed = await tx.feed.findUniqueOrThrow({
              where: { id: input.mpId },
            });
            if (
              currentFeed.status !== 1 ||
              currentFeed.collectionChannel !== feed.collectionChannel ||
              currentFeed.mpName !== feed.mpName
            )
              throw new Error('CACHE_SYNC_FEED_CHANGED');
            // A prior payload receipt is not authority to skip current row/CAS
            // checks: local edits or a later media repair can change eligibility.
            await supplementAvatar(tx);
            // Existing-cache batches share candidate reads inside the same write
            // transaction. Never cache these rows across imports or backups.
            const identities = page.articles.map((item) => {
              const identity = canonicalArticleUrl(item.url);
              const base = new URL(identity.url);
              base.searchParams.delete('sn');
              return {
                item,
                identity,
                base: base.toString(),
                prefix: `${base}&sn=`,
              };
            });
            const cacheCandidates:
              | Array<
                  Pick<
                    Article,
                    | 'id'
                    | 'mpId'
                    | 'title'
                    | 'publishTime'
                    | 'sourceUrl'
                    | 'verifiedSourceUrl'
                    | 'picUrl'
                    | 'lastBodyStatus'
                    | 'createdAt'
                    | 'updatedAt'
                  > & { contentHtml?: string | null }
                >
              | undefined = [];
            if (cacheCandidates) {
              // Bound SQLite expression depth for the provider's <=1000 rows.
              for (let offset = 0; offset < identities.length; offset += 40) {
                const slice = identities.slice(offset, offset + 40);
                const rows = await tx.article.findMany({
                  where: {
                    mpId: input.mpId,
                    OR: slice.flatMap(({ item, identity, base, prefix }) => [
                      { id: identity.id },
                      {
                        sourceUrl: {
                          contains: 'mid=' + identity.id.split('_')[2],
                        },
                      },
                      {
                        verifiedSourceUrl: {
                          contains: 'mid=' + identity.id.split('_')[2],
                        },
                      },
                      { sourceUrl: base },
                      { sourceUrl: { startsWith: prefix } },
                      { verifiedSourceUrl: base },
                      { verifiedSourceUrl: { startsWith: prefix } },
                      {
                        mpId: input.mpId,
                        title: item.title,
                        publishTime: item.publishTime,
                      },
                    ]),
                  },
                  select: {
                    id: true,
                    mpId: true,
                    title: true,
                    publishTime: true,
                    sourceUrl: true,
                    verifiedSourceUrl: true,
                    contentHtml:
                      !input.savedMedia &&
                      !input.listOnly &&
                      input.fetchMedia !== false,
                    picUrl: true,
                    lastBodyStatus: true,
                    createdAt: true,
                    updatedAt: true,
                  },
                });
                const foreign = await tx.article.findMany({
                  where: {
                    mpId: { not: input.mpId },
                    OR: slice.flatMap(({ identity }) => [
                      { id: identity.id },
                      {
                        sourceUrl: {
                          contains: 'mid=' + identity.id.split('_')[2],
                        },
                      },
                      {
                        verifiedSourceUrl: {
                          contains: 'mid=' + identity.id.split('_')[2],
                        },
                      },
                    ]),
                  },
                  select: {
                    id: true,
                    sourceUrl: true,
                    verifiedSourceUrl: true,
                  },
                });
                const wanted = new Set(
                  slice.map(({ identity }) => identity.id),
                );
                for (const row of foreign) {
                  if (wanted.has(row.id))
                    throw new Error('已保存文章与原文身份冲突');
                  for (const url of [row.sourceUrl, row.verifiedSourceUrl]) {
                    if (!url) continue;
                    let canonical: string | undefined;
                    try {
                      canonical = canonicalArticleUrl(url).id;
                    } catch {
                      /* Unknown sources cannot prove this collision. */
                    }
                    if (canonical && wanted.has(canonical))
                      throw new Error('已保存文章与原文身份冲突');
                  }
                }
                // Keep collision metadata checks, but media repair must never
                // load other candidates' potentially multi-MB bodies. The exact
                // selected snapshots were already rechecked in this transaction.
                cacheCandidates.push(
                  ...rows.map((row) =>
                    input.savedMedia
                      ? {
                          ...row,
                          contentHtml: [
                            ...input.savedMedia.snapshots.values(),
                          ].find((snapshot) => snapshot.id === row.id)
                            ?.contentHtml,
                        }
                      : row,
                  ),
                );
              }
            }
            Logger.log(
              `Cache candidates: ${Date.now() - transactionStarted}ms; rows=${cacheCandidates?.length || 0}`,
            );
            if (cacheCandidates && input.fetchMedia === false) {
              const flags = await tx.$queryRaw<
                Array<{ id: string; missing: number }>
              >`
              SELECT id, CASE WHEN content_html IS NULL OR content_html = '' THEN 1 ELSE 0 END AS missing
              FROM articles WHERE mp_id = ${input.mpId}`;
              const missing = new Map(
                flags.map((row) => [row.id, row.missing]),
              );
              for (const row of cacheCandidates)
                row.contentHtml = missing.get(row.id)
                  ? null
                  : '__WEWE_EXISTING_BODY__';
            }
            for (const item of page.articles) {
              // Title and time only detect a possible legacy collision; never merge by them.
              // Normalize the new URL before matching old short-ID rows. The sn
              // signature may change while biz/mid/idx still name the same article.
              const identity = canonicalArticleUrl(item.url);
              const sourceWithoutSn = new URL(identity.url);
              sourceWithoutSn.searchParams.delete('sn');
              const sourceBase = sourceWithoutSn.toString();
              const sourceWithSn = `${sourceBase}&sn=`;
              const exactSavedId = input.savedMedia?.snapshots.get(item.id)?.id;
              if (input.savedMedia && !exactSavedId)
                throw new Error('SAVED_MEDIA_SCOPE_INVALID');
              const matches = cacheCandidates
                ? [
                    ...new Map(
                      cacheCandidates
                        .filter(
                          (saved) =>
                            (!!input.savedMedia && saved.id === exactSavedId) ||
                            saved.id === item.id ||
                            [saved.sourceUrl, saved.verifiedSourceUrl].some(
                              (url) =>
                                url === sourceBase ||
                                (!!url &&
                                  url
                                    .toLowerCase()
                                    .startsWith(sourceWithSn.toLowerCase())),
                            ),
                        )
                        .map((row) => [row.id, row]),
                    ).values(),
                  ]
                : await tx.article.findMany({
                    where: {
                      OR: [
                        { id: item.id },
                        { sourceUrl: sourceBase },
                        { sourceUrl: { startsWith: sourceWithSn } },
                        { verifiedSourceUrl: sourceBase },
                        { verifiedSourceUrl: { startsWith: sourceWithSn } },
                      ],
                    },
                  });
              if (matches.length > 1)
                throw new Error('原文身份对应多条旧记录，本批未写入');
              const existing = matches[0];
              if (existing) assertSavedArticleIdentity(existing, identity);
              if (!existing) {
                if (input.savedMedia) throw new Error('SAVED_MEDIA_CONFLICT');
                const possibleLegacy = cacheCandidates
                  ? cacheCandidates.filter(
                      (saved) =>
                        saved.mpId === input.mpId &&
                        saved.title === item.title &&
                        saved.publishTime === item.publishTime,
                    )
                  : await tx.article.findMany({
                      where: {
                        mpId: input.mpId,
                        title: item.title,
                        publishTime: item.publishTime,
                      },
                    });
                const ambiguous = possibleLegacy.some((saved) =>
                  legacyArticleIdentityAmbiguous(saved, identity),
                );
                if (ambiguous) {
                  // Preserve this row and its note. Never merge by title/time or
                  // let one unverifiable legacy identity roll back proved peers.
                  identitySkippedArticles.push({
                    id: identity.id,
                    code: 'LEGACY_IDENTITY_UNVERIFIED',
                  });
                  continue;
                }
                await tx.article.create({
                  data: {
                    id: item.id,
                    mpId: input.mpId,
                    title: item.title,
                    publishTime: item.publishTime,
                    sourceUrl: identity.url,
                    verifiedSourceUrl: identity.url,
                    contentHtml: item.contentHtml,
                    picUrl: item.picUrl,
                    lastBodyStatus: item.contentHtml
                      ? item.contentHtml.includes('data-wewe-image-pending=')
                        ? 'images-pending'
                        : 'available'
                      : 'unavailable',
                  },
                });
                created++;
              } else {
                const supplementedBody =
                  input.fetchMedia !== false && existing.contentHtml
                    ? supplementSavedBodyImages(existing.contentHtml, item, {
                        preserveFragment: !!input.savedMedia,
                      })
                    : undefined;
                const supplemented =
                  supplementedBody && input.savedMedia
                    ? retainUnconfirmedSavedMedia(supplementedBody)
                    : supplementedBody;
                const canFillBody =
                  (!input.cachedPage && input.fetchMedia !== false) ||
                  (input.fetchMedia !== false &&
                    existing.lastBodyStatus === 'unavailable') ||
                  (existing.lastBodyStatus === 'unavailable' &&
                    existing.createdAt &&
                    existing.updatedAt &&
                    existing.createdAt.getTime() ===
                      existing.updatedAt.getTime());
                const data = {
                  ...(canFillBody &&
                  !existing.contentHtml &&
                  item.contentHtml?.includes('data-wewe-image-pending=')
                    ? { lastBodyStatus: 'images-pending' }
                    : {}),
                  ...(!input.savedMedia && !existing.sourceUrl
                    ? { sourceUrl: identity.url }
                    : {}),
                  ...(!input.savedMedia && !existing.verifiedSourceUrl
                    ? { verifiedSourceUrl: identity.url }
                    : {}),
                  ...(canFillBody && !existing.contentHtml && item.contentHtml
                    ? { contentHtml: item.contentHtml }
                    : {}),
                  ...(supplemented ? { contentHtml: supplemented } : {}),
                  ...(input.savedMedia &&
                  supplemented?.includes('data-wewe-image-pending=')
                    ? { lastBodyStatus: 'images-pending' }
                    : {}),
                  ...(supplemented &&
                  existing.lastBodyStatus === 'images-pending' &&
                  !supplemented.includes('data-wewe-image-pending=')
                    ? { lastBodyStatus: 'available' }
                    : {}),
                  ...(!existing.picUrl && item.picUrl
                    ? { picUrl: item.picUrl }
                    : {}),
                  ...(canFillBody && !existing.contentHtml && item.contentHtml
                    ? {
                        lastBodyStatus: item.contentHtml.includes(
                          'data-wewe-image-pending=',
                        )
                          ? 'images-pending'
                          : 'available',
                      }
                    : {}),
                };
                const changed = Object.fromEntries(
                  Object.entries(data).filter(
                    ([key, value]) => existing[key] !== value,
                  ),
                );
                if (Object.keys(changed).length) {
                  const written = await tx.article.updateMany({
                    where: {
                      id: existing.id,
                      mpId: input.mpId,
                      sourceUrl: existing.sourceUrl,
                      verifiedSourceUrl: existing.verifiedSourceUrl,
                      updatedAt: existing.updatedAt,
                      lastBodyStatus: existing.lastBodyStatus,
                      ...(input.fetchMedia === false && changed.contentHtml
                        ? { OR: [{ contentHtml: null }, { contentHtml: '' }] }
                        : input.fetchMedia !== false
                          ? { contentHtml: existing.contentHtml }
                          : {}),
                    },
                    data: changed,
                  });
                  if (input.savedMedia && written.count !== 1)
                    throw new Error('SAVED_MEDIA_CONFLICT');
                  updated += written.count;
                }
              }
            }
            const hasFailure =
              (failurePage.bodyFailures?.length || 0) > 0 ||
              (!input.listOnly &&
                page.articles.some((item) => {
                  const before = originals.get(item.id);
                  return (
                    item.contentHtml?.includes('data-wewe-image-pending=') ||
                    (before?.contentHtml && !item.contentHtml)
                  );
                }));
            if (hasFailure) {
              const attemptId =
                failure?.id ||
                snapshotFailureId(
                  input.mpId,
                  input.listOnly ? 'list' : 'media',
                  failurePage,
                  page,
                );
              await persistArticleFailures(
                tx,
                attemptId,
                input.mpId,
                failurePage,
                page,
                input.listOnly === true,
                failure?.at ?? Date.now(),
                identitySkippedArticles.map((item) => item.id),
                !failure,
              );
            }
            Logger.log(
              `Cache writes: ${Date.now() - transactionStarted}ms; created=${created}; updated=${updated}`,
            );
            if (input.savedMedia) {
              committed = summary();
              return;
            }
            const latest = await tx.article.aggregate({
              where: { mpId: input.mpId },
              _max: { publishTime: true },
            });
            await tx.feed.update({
              where: { id: input.mpId },
              data: {
                collectionChannel: 'wechat2rss',
                ...(input.listOnly ||
                identitySkippedArticles.length ||
                page.bodyMissing ||
                page.imageBlocked
                  ? {}
                  : { syncTime: Math.floor(Date.now() / 1000) }),
                updateTime: Math.max(
                  currentFeed.updateTime,
                  latest._max.publishTime || 0,
                ),
                hasHistory: -1,
                lastCollectionResult: JSON.stringify({
                  ...summary(),
                  attemptedAt: Math.floor(Date.now() / 1000),
                }),
              },
            });
            committed = summary();
            await tx.$executeRaw`INSERT INTO cache_refresh_commits(id,mp_id,result_json,committed_at_ms)
            VALUES(${receiptId},${input.mpId},${JSON.stringify(committed)},${Date.now()}) ON CONFLICT(id) DO NOTHING`;
          },
          { timeout: 60000 },
        );
      await incrementalWrite(this.prisma, payloadBytes, () =>
        input.savedMedia
          ? mediaTransaction(this.prisma, writeCache)
          : writeCache(),
      );
      Logger.log(
        `Cache transaction: ${Date.now() - transactionStarted}ms; created=${created}; updated=${updated}`,
      );
      cacheDataChanged(created + updated);
      if (created + updated > 0)
        hintMediaArticles(page.articles.map((row) => row.id));
      return committed!;
    } finally {
      this.publicCollections.delete(input.mpId);
    }
  }

  async retryArticleBody(
    ...input: Parameters<CollectionService['retryArticleBodyOwned']>
  ) {
    return withChannelExecution(
      'wechat',
      () => this.retryArticleBodyOwned(...input),
      undefined,
      await taskDatabaseFor(this.prisma),
    );
  }
  private async retryArticleBodyOwned(id: string): Promise<BodyRetryResult> {
    const initial = await this.prisma.article.findUniqueOrThrow({
      where: { id },
    });
    if (this.publicCollections.has(initial.mpId))
      throw new BodyRetryBlockedError(
        '该公众号正在采集或重试正文，请等待本次结束',
      );
    this.publicCollections.add(initial.mpId);
    try {
      bodyRetryTarget(initial);
      // Prove local write capacity before requesting the original. Do not hold
      // admission or a SQLite transaction across HTTP, and never replay HTTP.
      await incrementalWrite(this.prisma, 4096, () =>
        this.prisma.$transaction((tx) => assertIncrementalTransaction(tx)),
      );
      const article = await this.prisma.article.findUniqueOrThrow({
        where: { id },
      });
      if (article.mpId !== initial.mpId)
        throw new BodyRetryBlockedError('文章所属订阅已变更，请重新读取文章。');
      bodyRetryTarget(article);
      const attemptedAt = Math.floor(Date.now() / 1000);
      const unchangedIdentity = (current: typeof article) => {
        if (
          [
            'mpId',
            'title',
            'publishTime',
            'sourceUrl',
            'verifiedSourceUrl',
          ].some((key) => current[key] !== article[key])
        )
          throw new BodyRetryBlockedError(
            '文章信息在重试期间已变更，请重新读取文章。',
          );
      };
      let fetched: Awaited<ReturnType<typeof fetchArticleBody>>;
      try {
        fetched = await fetchArticleBody(article);
      } catch (error) {
        const code = bodyRetryFailure(error);
        // Only transport/validation errors reach here. A SQL error or an
        // interrupted commit acknowledgement must not be relabelled/retried.
        return incrementalWrite(this.prisma, 4096, () =>
          this.prisma.$transaction(async (tx) => {
            await assertIncrementalTransaction(tx);
            const current = await tx.article.findUniqueOrThrow({
              where: { id },
            });
            unchangedIdentity(current);
            const result: BodyRetryResult = {
              status: 'failed',
              code,
              requestFailure: bodyRetryRequestFailure(error),
              attemptedAt,
              cached: Boolean(current.contentHtml),
              filled: false,
              message: bodyRetryMessages[code],
            };
            await tx.article.update({
              where: { id },
              data: {
                lastBodyRetry: JSON.stringify(result),
                updatedAt: current.updatedAt,
              },
            });
            return result;
          }),
        );
      }
      return await incrementalWrite(
        this.prisma,
        Buffer.byteLength(JSON.stringify(fetched)),
        () =>
          this.prisma.$transaction(async (tx) => {
            await assertIncrementalTransaction(tx);
            const current = await tx.article.findUniqueOrThrow({
              where: { id },
            });
            unchangedIdentity(current);
            const status = fetched.contentHtml ? 'available' : 'unavailable';
            const result: BodyRetryResult = {
              status,
              code: status,
              attemptedAt,
              cached: Boolean(current.contentHtml || fetched.contentHtml),
              filled: Boolean(!current.contentHtml && fetched.contentHtml),
              message: bodyRetryMessages[status],
            };
            await tx.article.update({
              where: { id },
              data: {
                lastBodyStatus: status,
                // Only the identity-checked original ct may replace an
                // unverified album list timestamp.
                ...(!current.verifiedSourceUrl &&
                current.publishTime !== fetched.originalPublishTime
                  ? { publishTime: fetched.originalPublishTime }
                  : {}),
                verifiedSourceUrl:
                  current.verifiedSourceUrl || fetched.verifiedSourceUrl,
                lastBodyRetry: JSON.stringify(result),
                ...(!current.contentHtml && fetched.contentHtml
                  ? { contentHtml: fetched.contentHtml }
                  : {}),
              },
            });
            return result;
          }),
      );
    } finally {
      this.publicCollections.delete(initial.mpId);
    }
  }

  private async scan(input: ImportInput) {
    if (!path.isAbsolute(input.directory))
      throw new Error('请输入采集目录的完整绝对路径');
    const root = await fs.realpath(input.directory.trim());
    if (!(await fs.stat(root)).isDirectory())
      throw new Error('采集路径不是目录');
    const files: { path: string; time: string }[] = [];
    let entries = 0,
      bytes = 0;
    const visit = async (dir: string, depth: number) => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (++entries > 10000)
          throw new Error('目录超过 10000 个文件，请选择单个公众号的采集目录');
        if (entry.isSymbolicLink()) continue;
        const target = path.join(dir, entry.name);
        if (entry.isDirectory() && depth < 3) await visit(target, depth + 1);
        if (entry.isFile() && /\.(csv|html?)$/i.test(entry.name)) {
          const stat = await fs.stat(target);
          bytes += stat.size;
          if (stat.size > 10 * 1024 * 1024 || bytes > 200 * 1024 * 1024)
            throw new Error(
              '单文件超过 10 MB 或本次导入超过 200 MB，请分批导入',
            );
          files.push({ path: target, time: stat.mtime.toISOString() });
        }
      }
    };
    await visit(root, 0);
    const articles = new Map<string, CollectedArticle>();
    let bodyBytes = 0;
    const warnings: string[] = [];
    let csvFiles = 0;
    for (const file of files
      .filter((f) => /\.csv$/i.test(f.path))
      .sort(
        (a, b) => a.time.localeCompare(b.time) || a.path.localeCompare(b.path),
      )) {
      const rows = parseCsv(await fs.readFile(file.path, 'utf8'));
      if (!rows.length) continue;
      const get = (row: Record<string, string>, keys: string[]) =>
        keys.map((k) => row[k]).find((v) => v !== undefined) || '';
      if (
        !['title', '标题', '文章标题'].some((k) => k in rows[0]) ||
        !['url', '链接', '文章链接'].some((k) => k in rows[0])
      ) {
        warnings.push(`忽略非文章 CSV：${path.basename(file.path)}`);
        continue;
      }
      csvFiles++;
      for (let i = 0; i < rows.length; i++) {
        try {
          const row = rows[i];
          const identity = canonicalArticleUrl(
            get(row, ['url', '链接', '文章链接']),
          );
          if (input.mpId && identity.mpId !== input.mpId) continue;
          const title = get(row, ['title', '标题', '文章标题']);
          if (!title || title.length > 1000) throw new Error('标题为空或过长');
          const article = {
            ...identity,
            title,
            publishTime: parsePublishTime(
              get(row, ['time', '发布时间', '日期']),
            ),
            metrics: mergeMetrics(
              articles.get(identity.id)?.metrics || {},
              readMetrics(row, file.time),
            ),
          };
          articles.set(identity.id, article);
          if (articles.size > 5000)
            throw new Error('单次最多导入 5000 篇，请缩小日期范围');
        } catch (err: any) {
          throw new Error(
            `${path.basename(file.path)} 第 ${i + 2} 行：${err.message}`,
          );
        }
      }
    }
    if (!articles.size)
      throw new Error(
        '未找到匹配的文章 CSV；请在 WeChatDownload 导出文章数据到此目录',
      );
    for (const file of files.filter((f) => /\.html?$/i.test(f.path))) {
      const $ = load(await fs.readFile(file.path, 'utf8'));
      const url =
        $('meta[property="og:url"]').attr('content') ||
        $('link[rel="canonical"]').attr('href');
      if (!url) continue;
      let id: string;
      try {
        id = canonicalArticleUrl(url).id;
      } catch {
        continue;
      }
      const article = articles.get(id);
      if (!article) continue;
      const content = $('#js_content').first().length
        ? $('#js_content').first()
        : $('.rich_media_content').first();
      if (
        !content.length ||
        (!content.text().trim() && !content.find('img').length)
      ) {
        warnings.push(`正文为空：${path.basename(file.path)}`);
        continue;
      }
      content
        .find(
          'script,style,iframe,object,embed,form,input,button,link,meta,svg,base',
        )
        .remove();
      const allowed = new Set([
        'href',
        'src',
        'alt',
        'title',
        'colspan',
        'rowspan',
      ]);
      for (const element of content.find('*').toArray()) {
        const node = $(element);
        const src = node.attr('src');
        const source =
          src && !/^(?:https?:|data:|\/\/)/i.test(src)
            ? src
            : node.attr('data-src') || src;
        for (const attr of Object.keys(element['attribs'] || {}))
          if (!allowed.has(attr)) node.removeAttr(attr);
        const href = node.attr('href');
        if (href && !/^https?:\/\//i.test(href)) node.removeAttr('href');
        if (element['tagName'] === 'img') {
          node.removeAttr('src');
          if (!source) continue;
          if (/^https?:\/\//i.test(source)) {
            const imageUrl = new URL(source);
            if (
              /(^|\.)(qpic\.cn|qlogo\.cn|qq\.com)$/.test(imageUrl.hostname) &&
              !imageUrl.port &&
              !imageUrl.username
            )
              node.attr('src', source);
          } else if (!/^[a-z]+:/i.test(source) && !source.startsWith('//')) {
            try {
              const local = await fs.realpath(
                path.resolve(
                  path.dirname(file.path),
                  decodeURIComponent(source.split(/[?#]/)[0]),
                ),
              );
              const relative = path.relative(root, local);
              if (relative.startsWith('..') || path.isAbsolute(relative))
                throw new Error('图片位于采集目录之外');
              const stat = await fs.stat(local);
              if (stat.size > 5 * 1024 * 1024) throw new Error('图片超过 5 MB');
              const buffer = await fs.readFile(local);
              const mime = buffer
                .subarray(0, 8)
                .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
                ? 'png'
                : buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255
                  ? 'jpeg'
                  : ['GIF87a', 'GIF89a'].includes(
                        buffer.subarray(0, 6).toString(),
                      )
                    ? 'gif'
                    : buffer.subarray(0, 4).toString() === 'RIFF' &&
                        buffer.subarray(8, 12).toString() === 'WEBP'
                      ? 'webp'
                      : '';
              if (!mime) throw new Error('不是支持的图片格式');
              const saved = await saveLocalMediaImage(
                'wechat',
                buffer,
                `image/${mime}`,
              );
              node.attr('src', saved.url);
            } catch {
              warnings.push(`本地图片未读入：${path.basename(file.path)}`);
            }
          }
        } else node.removeAttr('src');
      }
      bodyBytes -= Buffer.byteLength(article.contentHtml || '');
      article.contentHtml = `<div class="rich_media_content" id="js_content">${content.html()}</div>`;
      bodyBytes += Buffer.byteLength(article.contentHtml);
      if (bodyBytes > 200 * 1024 * 1024)
        throw new Error('正文与图片总量超过 200 MB，请分批导入');
      if (Buffer.byteLength(article.contentHtml) > 20 * 1024 * 1024)
        throw new Error('单篇正文及图片超过 20 MB，请关闭下载图片后分批采集');
    }
    const items = [...articles.values()];
    if (
      items.reduce((n, a) => n + Buffer.byteLength(a.contentHtml || ''), 0) >
      200 * 1024 * 1024
    )
      throw new Error('正文与图片总量超过 200 MB，请分批导入');
    return { root, items, csvFiles, warnings: [...new Set(warnings)] };
  }

  async preview(input: ImportInput) {
    const scan = await this.scan(input);
    const feeds = [...new Set(scan.items.map((a) => a.mpId))];
    const existing = await this.prisma.feed.findMany({
      where: { id: { in: feeds } },
      select: { id: true, mpName: true },
    });
    return {
      directory: scan.root,
      articles: scan.items.length,
      bodies: scan.items.filter((a) => a.contentHtml).length,
      csvFiles: scan.csvFiles,
      feeds: feeds.map((id) => ({
        id,
        name: existing.find((f) => f.id === id)?.mpName || input.mpName || id,
      })),
      warnings: scan.warnings,
      sample: scan.items
        .slice(0, 5)
        .map((a) => ({ title: a.title, url: a.url, metrics: a.metrics })),
    };
  }

  async importDirectory(input: ImportInput) {
    const scan = await this.scan(input);
    // A CSV title/date is not proof that a legacy short link is this article.
    // Resolve all candidates before the transaction so a challenge leaves the DB unchanged.
    const legacy = new Map<
      string,
      { id: string; publishTime: number | null }
    >();
    for (const mpId of new Set(scan.items.map((item) => item.mpId))) {
      const items = scan.items.filter((item) => item.mpId === mpId);
      const candidates = await this.prisma.article.findMany({
        where: {
          mpId,
          sourceUrl: null,
          title: { in: items.map((item) => item.title) },
        },
        select: { id: true },
      });
      for (const candidate of candidates) {
        const identity = await resolvePublicArticle(candidate.id, mpId);
        if (!items.some((item) => item.id === identity.id)) continue;
        if (legacy.has(identity.id))
          throw new Error(
            '多条旧记录指向同一原文，需要先核对重复身份；本次未写入',
          );
        legacy.set(identity.id, {
          id: candidate.id,
          publishTime: identity.publishTime,
        });
      }
    }
    let created = 0,
      updated = 0,
      merged = 0;
    await this.prisma.$transaction(
      async (tx) => {
        const ids = [...new Set(scan.items.map((a) => a.mpId))];
        const known = await tx.feed.count({ where: { id: { in: ids } } });
        if (ids.length - known > 1)
          throw new Error('本次包含多个新公众号，请按单个公众号分别导入并命名');
        for (const mpId of new Set(scan.items.map((a) => a.mpId))) {
          const existing = await tx.feed.findUnique({ where: { id: mpId } });
          if (!existing && !input.mpName?.trim())
            throw new Error(`新公众号 ${mpId} 需要填写公众号名称`);
          const maxTime = Math.max(
            ...scan.items
              .filter((a) => a.mpId === mpId)
              .map((a) => a.publishTime),
          );
          await tx.feed.upsert({
            where: { id: mpId },
            create: {
              id: mpId,
              mpName: input.mpName?.trim() || existing?.mpName || mpId,
              mpCover: '',
              mpIntro: '历史文件一次性导入',
              updateTime: maxTime,
              hasHistory: -1,
              status: 0,
            },
            update: {
              updateTime: Math.max(existing?.updateTime || 0, maxTime),
            },
          });
        }
        for (const item of scan.items) {
          const baseUrl = item.url.split('&sn=')[0];
          let existing = await tx.article.findFirst({
            where: {
              OR: [
                { id: item.id },
                { sourceUrl: baseUrl },
                { sourceUrl: { startsWith: `${baseUrl}&sn=` } },
              ],
            },
          });
          const original = legacy.get(item.id);
          if (original) {
            const old = await tx.article.findUniqueOrThrow({
              where: { id: original.id },
            });
            if (existing && existing.id !== old.id) {
              const metrics = mergeMetrics(
                JSON.parse(existing.metrics || '{}'),
                JSON.parse(old.metrics || '{}'),
              );
              const preserved = {
                ...old,
                sourceUrl: old.sourceUrl || existing.sourceUrl,
                contentHtml: old.contentHtml || existing.contentHtml,
                metrics: JSON.stringify(metrics),
                readCount:
                  metrics.read?.value ?? old.readCount ?? existing.readCount,
                likeCount:
                  metrics.like?.value ?? old.likeCount ?? existing.likeCount,
              };
              await tx.article.delete({ where: { id: existing.id } });
              existing = preserved;
              merged++;
            } else existing = old;
          }
          const metrics = mergeMetrics(
            JSON.parse(existing?.metrics || '{}'),
            item.metrics,
          );
          const data = {
            title: item.title,
            publishTime:
              original?.publishTime ??
              existing?.publishTime ??
              item.publishTime,
            sourceUrl: item.url.includes('&sn=')
              ? item.url
              : existing?.sourceUrl || item.url,
            contentHtml: item.contentHtml || existing?.contentHtml,
            metrics: JSON.stringify(metrics),
            readCount: metrics.read?.value ?? existing?.readCount ?? null,
            likeCount: metrics.like?.value ?? existing?.likeCount ?? null,
          };
          if (existing) {
            await tx.article.update({ where: { id: existing.id }, data });
            updated++;
          } else {
            await tx.article.create({
              data: { ...data, id: item.id, mpId: item.mpId, picUrl: '' },
            });
            created++;
          }
        }
      },
      { timeout: 60000 },
    );
    return {
      created,
      updated,
      merged,
      articles: scan.items.length,
      bodies: scan.items.filter((a) => a.contentHtml).length,
      warnings: scan.warnings,
      source: 'local' as const,
      status: 'partial' as const,
      complete: false as const,
      coverage: 'imported-files' as const,
      hasHistory: -1,
      message: `一次性导入 ${scan.items.length} 篇（新增 ${created}，更新 ${updated}）。仅导入所选历史文件，不代表公众号完整更新，也不绑定目录或启用定时订阅。`,
    };
  }
}
