import {
  managedWechatActiveRefresh,
  readChannelState,
  runChannelSchedule,
  taskDatabaseFor,
} from '../collection/channel-task-control';
import { managedWechatRefresh } from '../collection/managed-wechat-active';
import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { PrismaService } from '@server/prisma/prisma.service';
import { Cron } from '@nestjs/schedule';
import { TrpcService } from '@server/trpc/trpc.service';
import { feedMimeTypeMap, feedTypes } from '@server/constants';
import { ConfigService } from '@nestjs/config';
import { Article, Feed as FeedInfo } from '@prisma/client';
import { ConfigurationType } from '@server/configuration';
import { Feed } from 'feed';
import got, { Got } from 'got';
import { load } from 'cheerio';
import { LRUCache } from 'lru-cache';
import pMap from '@cjs-exporter/p-map';
import { BODY_UNAVAILABLE_MESSAGE } from '../collection/article-page';
import { rewriteLocalMediaUrlsForOrigin } from '../collection/local-media-store';
import {
  ActiveRefreshScheduler,
  activeRefreshScheduleEnabled,
} from './active-refresh-schedule';
import { dailyWechat2RssCatchup } from './daily-cache-catchup';
import { databaseWritesAllowed, waitForStartupAudit } from '../startup-audit';
import { resolveSqliteDatabasePath } from '../collection/sqlite-path';

console.log('CRON_EXPRESSION: ', process.env.CRON_EXPRESSION);

const mpCache = new LRUCache<string, string>({
  max: 5000,
  ttl: 1000 * 60 * 30,
});

type RssArticle = Pick<
  Article,
  | 'id'
  | 'title'
  | 'publishTime'
  | 'picUrl'
  | 'mpId'
  | 'sourceUrl'
  | 'lastBodyStatus'
> &
  Partial<Pick<Article, 'contentHtml'>>;

const summaryArticleSelect = {
  id: true,
  title: true,
  publishTime: true,
  picUrl: true,
  mpId: true,
  sourceUrl: true,
  lastBodyStatus: true,
} as const;

@Injectable()
export class FeedsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(this.constructor.name);
  private dailyCatchupJob?: NodeJS.Immediate;
  private dailyCatchupRunning = false;
  private activeRefreshScheduler?: ActiveRefreshScheduler;

  onApplicationBootstrap() {
    if (
      process.env.WECHAT2RSS_RECOVERY_HOLD === '1' ||
      (!managedWechatActiveRefresh() &&
        !activeRefreshScheduleEnabled(process.env) &&
        !dailyWechat2RssCatchup(process.env))
    )
      return;
    // Do not hold HTTP startup behind a potentially slow cache/image read.
    this.dailyCatchupJob = setImmediate(() => {
      this.dailyCatchupJob = undefined;
      void waitForStartupAudit().then((ok) => {
        if (ok)
          return managedWechatActiveRefresh() ||
            activeRefreshScheduleEnabled(process.env)
            ? this.handleActiveRefreshSchedule()
            : this.catchUpDailyWechat2Rss();
      });
    });
  }

  onModuleDestroy() {
    if (this.dailyCatchupJob) clearImmediate(this.dailyCatchupJob);
  }

  async catchUpDailyWechat2Rss(now = Date.now()) {
    if (
      process.env.WECHAT2RSS_RECOVERY_HOLD === '1' ||
      process.env.WEWE_MANAGED_RUNTIME_MODE === 'scheduled-dual-v1' ||
      process.env.WECHAT2RSS_ACTIVE_SCHEDULE === '1' ||
      !databaseWritesAllowed()
    )
      return;
    const plan = dailyWechat2RssCatchup(process.env, now);
    if (!plan || this.dailyCatchupRunning) return;
    this.dailyCatchupRunning = true;
    try {
      const feed = await this.prismaService.feed.findUnique({
        where: { id: plan.id },
        select: {
          id: true,
          status: true,
          collectionChannel: true,
          syncTime: true,
        },
      });
      if (
        !feed ||
        feed.status !== 1 ||
        feed.collectionChannel !== 'wechat2rss' ||
        feed.syncTime >= plan.dueTime
      )
        return;
      // Reuse account checks, the per-feed lock and transactional safeguards.
      // The scheduled route reads cache without submitting /add.
      const result = await this.trpcService.refreshMpArticlesAndUpdateFeed(
        plan.id,
        1,
        'scheduled',
      );
      this.logger.log(`Daily cache catch-up: ${result.status}`);
    } catch {
      this.logger.error('Daily cache catch-up failed; no automatic retry.');
    } finally {
      this.dailyCatchupRunning = false;
    }
  }

  @Cron('* * * * *', {
    name: 'activeWechat2RssRefresh',
    timeZone: 'Asia/Shanghai',
  })
  async handleActiveRefreshSchedule(now = Date.now()) {
    if (
      process.env.WECHAT2RSS_RECOVERY_HOLD === '1' ||
      !databaseWritesAllowed() ||
      (!managedWechatActiveRefresh() &&
        !activeRefreshScheduleEnabled(process.env))
    )
      return;
    this.activeRefreshScheduler ??= new ActiveRefreshScheduler(
      () => {
        const database = resolveSqliteDatabasePath();
        if (!database) throw new Error('SQLITE_REQUIRED');
        return database;
      },
      (key, due) =>
        managedWechatActiveRefresh()
          ? this.runManagedWechatRound(key, due)
          : this.trpcService.beginScheduledRefreshAll(key),
    );
    try {
      if (managedWechatActiveRefresh()) {
        const database = await taskDatabaseFor(this.prismaService);
        const channel = await readChannelState('wechat', database);
        if (!channel.paused && channel.receipts.length)
          await this.activeRefreshScheduler.tick(
            now,
            Math.max(...channel.receipts.map((receipt) => receipt.at)) + 1,
          );
        return;
      }
      await runChannelSchedule('wechat', (notBefore) =>
        this.activeRefreshScheduler!.tick(now, notBefore),
      );
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('CHANNEL_'))
        return;
      this.logger.warn(
        'Active refresh round deferred; durable queue and existing data retained.',
      );
    }
  }

  private async runManagedWechatRound(key: string, due: number) {
    if (Date.now() - due > 15 * 60_000) return;
    const feeds = await this.prismaService.feed.findMany({
      where: { status: 1, collectionChannel: 'wechat2rss' },
      select: { id: true },
      orderBy: [{ providerRefreshAttemptTime: 'asc' }, { id: 'asc' }],
    });
    for (const { id } of feeds) {
      const outcome = await managedWechatRefresh(this.prismaService, id, {
        key,
        due,
      });
      // Start with at most one admitted provider operation per original slot.
      // A stale, paused or historically uncertain feed can be skipped locally.
      if (
        !['retained-unknown', 'target-cooldown', 'unavailable'].includes(
          outcome,
        )
      )
        break;
    }
  }

  private request: Got;
  constructor(
    private readonly prismaService: PrismaService,
    private readonly trpcService: TrpcService,
    private readonly configService: ConfigService,
  ) {
    this.request = got.extend({
      retry: {
        limit: 3,
        methods: ['GET'],
      },
      timeout: 8 * 1e3,
      headers: {
        accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.9',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'cache-control': 'max-age=0',
        'sec-ch-ua':
          '" Not A;Brand";v="99", "Chromium";v="101", "Google Chrome";v="101"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"macOS"',
        'sec-fetch-dest': 'document',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-site': 'none',
        'sec-fetch-user': '?1',
        'upgrade-insecure-requests': '1',
        'user-agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/101.0.4951.64 Safari/537.36',
      },
      hooks: {
        beforeRetry: [
          async (options, error, retryCount) => {
            this.logger.warn(`retrying ${options.url}...`);
            return new Promise((resolve) =>
              setTimeout(resolve, 2e3 * (retryCount || 1)),
            );
          },
        ],
      },
    });
  }

  private updateFeedsCronRunning = false;

  @Cron(process.env.CRON_EXPRESSION || '35 5,17 * * *', {
    name: 'updateFeeds',
    timeZone: 'Asia/Shanghai',
    disabled: process.env.DISABLE_SCHEDULED_UPDATES === '1',
  })
  async handleUpdateFeedsCron() {
    if (this.updateFeedsCronRunning) return;
    if (
      process.env.WECHAT2RSS_RECOVERY_HOLD === '1' ||
      process.env.WEWE_MANAGED_RUNTIME_MODE === 'scheduled-dual-v1' ||
      process.env.WECHAT2RSS_ACTIVE_SCHEDULE === '1' ||
      !databaseWritesAllowed()
    )
      return;
    // 隔离演练和受控切换时，不读账号、不触发任何采集或状态写入。
    if (process.env.DISABLE_SCHEDULED_UPDATES === '1') return;
    // A limited rollout can schedule one proven subscription without changing
    // the status or attempting the old channels of other saved feeds.
    const rawSelection = process.env.SCHEDULED_MP_IDS;
    const selected = rawSelection?.trim();
    const mpIds = selected
      ? [...new Set(selected.split(',').map((id) => id.trim()))]
      : [];
    if (
      (rawSelection !== undefined && !selected) ||
      mpIds.some((id) => !/^MP_WXS_\d{5,15}$/.test(id))
    ) {
      this.logger.error('SCHEDULED_MP_IDS 无效，本轮定时更新未执行');
      return;
    }
    this.updateFeedsCronRunning = true;
    try {
      this.logger.debug('Called handleUpdateFeedsCron');

      const feeds = await this.prismaService.feed.findMany({
        where: { status: 1, ...(mpIds.length ? { id: { in: mpIds } } : {}) },
        orderBy: [{ order: 'asc' } as any, { createdAt: 'asc' }],
      });
      this.logger.debug('feeds length:' + feeds.length);

      const updateDelayTime =
        this.configService.get<ConfigurationType['feed']>(
          'feed',
        )!.updateDelayTime;

      for (const feed of feeds) {
        this.logger.debug('feed', feed.id);
        try {
          const result = await this.trpcService.refreshMpArticlesAndUpdateFeed(
            feed.id,
            1,
            'scheduled',
          );
          this.logger.warn(
            `[Scheduled Update] ${feed.id}: ${result.status} (${result.coverage}); ${result.message}`,
          );

          await new Promise((resolve) =>
            setTimeout(resolve, updateDelayTime * 1e3),
          );
        } catch (err) {
          this.logger.error('handleUpdateFeedsCron error', err);
        }
      }
    } finally {
      this.updateFeedsCronRunning = false;
    }
  }

  private readonly feedUpdateTriggers = new Map<string, number>();

  private triggerUpdateFeedIfAllowed(id: string) {
    const now = Date.now();
    const last = this.feedUpdateTriggers.get(id) ?? 0;
    if (now - last < 60_000) return;
    this.feedUpdateTriggers.set(id, now);
    void this.updateFeed(id).catch((err) => {
      this.logger.error(`triggerUpdateFeed(${id}) error`, err);
    });
  }

  async cleanHtml(source: string) {
    const $ = load(source, { decodeEntities: false });
    const root = $('.rich_media_content');
    root.find('script, iframe, object, embed, form, base, meta, link').remove();
    root.find('*').each((_, el) => {
      const attribs = (el as { attribs?: Record<string, string> }).attribs;
      if (!attribs) return;
      for (const name of Object.keys(attribs)) {
        const lower = name.toLowerCase();
        const value = (attribs[name] || '').trim();
        if (lower.startsWith('on')) {
          $(el).removeAttr(name);
        } else if (
          (lower === 'href' || lower === 'src' || lower === 'xlink:href') &&
          /^(?:javascript|vbscript|data:text\/html):/i.test(value)
        ) {
          $(el).removeAttr(name);
        }
      }
    });

    const dirtyHtml = $.html(root);

    const html = dirtyHtml
      .replace(/data-src=/g, 'src=')
      .replace(/opacity: 0( !important)?;/g, '')
      .replace(/visibility: hidden;/g, '');

    const content =
      '<style> .rich_media_content {overflow: hidden;color: #222;font-size: 17px;word-wrap: break-word;-webkit-hyphens: auto;-ms-hyphens: auto;hyphens: auto;text-align: justify;position: relative;z-index: 0;}.rich_media_content {font-size: 18px;}</style>' +
      html;

    const { minify } = await import('html-minifier');
    const result = minify(content, {
      removeAttributeQuotes: true,
      collapseWhitespace: true,
    });

    return result;
  }

  async getHtmlByUrl(url: string) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new HttpException('非法的文章链接', HttpStatus.BAD_REQUEST);
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname !== 'mp.weixin.qq.com' ||
      parsed.port ||
      parsed.username ||
      parsed.password
    ) {
      throw new HttpException(
        '仅允许抓取微信公众号官方文章页面',
        HttpStatus.BAD_REQUEST,
      );
    }
    const html = await this.request(parsed.toString(), {
      responseType: 'text',
    }).text();
    if (
      this.configService.get<ConfigurationType['feed']>('feed')!.enableCleanHtml
    ) {
      const result = await this.cleanHtml(html);
      return result;
    }

    return html;
  }

  async tryGetContent(
    id: string,
    sourceUrl?: string | null,
    contentHtml?: string | null,
    lastBodyStatus?: string | null,
  ) {
    if (contentHtml) return contentHtml;
    // 已核验但无正文的条目仍输出元数据，RSS读取不隐式重试上游。
    if (lastBodyStatus === 'unavailable') return BODY_UNAVAILABLE_MESSAGE;
    let content = mpCache.get(id);
    if (content) {
      return content;
    }
    const url = sourceUrl || `https://mp.weixin.qq.com/s/${id}`;
    try {
      content = await this.getHtmlByUrl(url);
      if (content) {
        mpCache.set(id, content);
      }
      return content;
    } catch (e: any) {
      this.logger.error(`getHtmlByUrl(${url}) error: ${e?.message}`);
      return '获取全文失败，请重试~';
    }
  }

  async renderFeed({
    type,
    feedInfo,
    articles,
    mode,
  }: {
    type: string;
    feedInfo: FeedInfo;
    articles: RssArticle[];
    mode?: string;
  }) {
    const { originUrl, mode: globalMode } =
      this.configService.get<ConfigurationType['feed']>('feed')!;

    const link = `${originUrl}/feeds/${feedInfo.id}.${type}`;

    const feed = new Feed({
      title: feedInfo.mpName,
      description: feedInfo.mpIntro,
      id: link,
      link: link,
      language: 'zh-cn', // optional, used only in RSS 2.0, possible values: http://www.w3.org/TR/REC-html40/struct/dirlang.html#langcodes
      image: feedInfo.mpCover,
      favicon: feedInfo.mpCover,
      copyright: '',
      updated: new Date(feedInfo.updateTime * 1e3),
      generator: 'WeWe-RSS',
      author: { name: feedInfo.mpName },
    });

    feed.addExtension({
      name: 'generator',
      objects: `WeWe-RSS`,
    });

    /**mode 高于 globalMode。如果 mode 值存在，取 mode 值*/
    const enableFullText =
      typeof mode === 'string'
        ? mode === 'fulltext'
        : globalMode === 'fulltext';

    const showAuthor = feedInfo.id === 'all';
    const feedNameMap = showAuthor
      ? new Map(
          (
            await this.prismaService.feed.findMany({
              select: { id: true, mpName: true },
            })
          ).map((f) => [f.id, f.mpName]),
        )
      : undefined;

    const mapper = async (item) => {
      const { title, id, publishTime, picUrl, mpId } = item;
      const link = item.sourceUrl || `https://mp.weixin.qq.com/s/${id}`;

      const mpName = feedNameMap?.get(mpId) || '-';
      const published = new Date(publishTime * 1e3);

      let content = '';
      if (enableFullText) {
        content = await this.tryGetContent(
          id,
          item.sourceUrl,
          item.contentHtml,
          item.lastBodyStatus,
        );
        if (content && originUrl) {
          content = rewriteLocalMediaUrlsForOrigin(content, originUrl);
        }
      }

      feed.addItem({
        id,
        title,
        link: link,
        guid: link,
        content,
        date: published,
        image: picUrl,
        author: showAuthor ? [{ name: mpName }] : undefined,
      });
    };

    await pMap(articles, mapper, { concurrency: 2, stopOnError: false });

    return feed;
  }

  async handleGenerateFeed({
    id,
    type,
    limit,
    page,
    mode,
    title_include,
    title_exclude,
    update = false,
  }: {
    id?: string;
    type: string;
    limit: number;
    page: number;
    mode?: string;
    title_include?: string;
    title_exclude?: string;
    update?: boolean;
  }) {
    if (!feedTypes.includes(type as any)) {
      type = 'atom';
    }
    const safeLimit = Math.min(Math.max(1, Number(limit) || 10), 100);
    const safePage = Math.max(1, Number(page) || 1);

    const configuredMode =
      this.configService.get<ConfigurationType['feed']>('feed')!.mode;
    const fulltext =
      typeof mode === 'string'
        ? mode === 'fulltext'
        : configuredMode === 'fulltext';
    const select = fulltext ? undefined : summaryArticleSelect;

    const includes = (title_include || '')
      .split('|')
      .map((s) => s.trim())
      .filter(Boolean);
    const excludes = (title_exclude || '')
      .split('|')
      .map((s) => s.trim())
      .filter(Boolean);
    const titleWhere: Record<string, any> = {};
    if (includes.length) {
      titleWhere.OR = includes.map((keyword) => ({
        title: { contains: keyword },
      }));
    }
    if (excludes.length) {
      titleWhere.NOT = excludes.map((keyword) => ({
        title: { contains: keyword },
      }));
    }

    let articles: RssArticle[];
    let feedInfo: FeedInfo;
    if (id) {
      feedInfo = (await this.prismaService.feed.findFirst({
        where: { id },
      }))!;

      if (!feedInfo) {
        throw new HttpException('不存在该feed！', HttpStatus.BAD_REQUEST);
      }
      if (update) {
        this.triggerUpdateFeedIfAllowed(id);
      }

      articles = await this.prismaService.article.findMany({
        select,
        where: { mpId: id, ...titleWhere },
        orderBy: { publishTime: 'desc' },
        take: safeLimit,
        skip: (safePage - 1) * safeLimit,
      });
    } else {
      articles = await this.prismaService.article.findMany({
        select,
        ...(Object.keys(titleWhere).length ? { where: titleWhere } : {}),
        orderBy: { publishTime: 'desc' },
        take: safeLimit,
        skip: (safePage - 1) * safeLimit,
      });

      const { originUrl } =
        this.configService.get<ConfigurationType['feed']>('feed')!;
      feedInfo = {
        id: 'all',
        mpName: 'WeWe-RSS All',
        mpIntro: 'WeWe-RSS 全部文章',
        mpCover: originUrl
          ? `${originUrl}/favicon.ico`
          : 'https://r2-assets.111965.xyz/wewe-rss.png',
        status: 1,
        syncTime: 0,
        updateTime: Math.floor(Date.now() / 1e3),
        hasHistory: -1,
        order: 0,
        localDirectory: null,
        groupId: null,
        publicAlbumIds: null,
        lastCollectionResult: null,
        collectionChannel: null,
        providerRefreshAttemptTime: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    }

    this.logger.log('handleGenerateFeed articles: ' + articles.length);
    const feed = await this.renderFeed({ feedInfo, articles, type, mode });

    switch (type) {
      case 'rss':
        return { content: feed.rss2(), mimeType: feedMimeTypeMap[type] };
      case 'json':
        return { content: feed.json1(), mimeType: feedMimeTypeMap[type] };
      case 'atom':
      default:
        return { content: feed.atom1(), mimeType: feedMimeTypeMap[type] };
    }
  }

  async getFeedList() {
    const data = await this.prismaService.feed.findMany();

    return data.map((item) => {
      return {
        id: item.id,
        name: item.mpName,
        intro: item.mpIntro,
        cover: item.mpCover,
        syncTime: item.syncTime,
        updateTime: item.updateTime,
      };
    });
  }

  async updateFeed(id: string) {
    try {
      await this.trpcService.refreshMpArticlesAndUpdateFeed(id);
    } catch (err) {
      this.logger.error('updateFeed error', err);
    }
  }
}
