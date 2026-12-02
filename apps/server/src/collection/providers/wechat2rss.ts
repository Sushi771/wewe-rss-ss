import { withConfiguredChannelExecution } from '../channel-task-control';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import type { ValidatedRefreshResponse } from '../refresh-response-receipt';
import {
  readWechat2RssResponse,
  waitForWechat2RssResponse,
  Wechat2RssResponseError,
  WECHAT2RSS_CACHE_RESPONSE_LIMIT,
  WECHAT2RSS_CONTROL_RESPONSE_LIMIT,
} from './wechat2rss-response';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  defaultWechat2RssSourceGate,
  Wechat2RssSourceGate,
} from '../wechat2rss-source-gate';
import { parseWechat2RssJsonFeed } from '../provider-article';
import { ProviderPage, SubscriptionProvider } from '../subscription-provider';
import { canonicalArticleUrl } from '../collection-format';
import { selectWechat2RssSingleCache } from '../../wechat2rss-single-cache';
import { parseWechat2RssFeedAvatar } from '../wechat2rss-feed-avatar';
import {
  parseWechat2RssListMetadata,
  Wechat2RssListMetadata,
} from '../wechat2rss-list-metadata';
import {
  activeRefreshScheduleEnabled,
  automaticSubmissionAllowed,
} from '../../feeds/active-refresh-schedule';

type ListedFeed = Record<string, unknown> & {
  id: number | string;
  name: string;
  link: string;
  paused?: boolean;
};
export type Wechat2RssListedFeed = {
  feedId: string;
  name: string;
  feedUrl: string;
} & Wechat2RssListMetadata;
type IdentityRead = { deadline: number; remainingListRequests: number };
const IDENTITY_CHECK_EXPIRED = 'WECHAT2RSS_IDENTITY_CHECK_EXPIRED';

type SourceOperation = {
  token?: string;
  pending?: Promise<string>;
  closing?: boolean;
  inFlight?: boolean;
  inFlightDone?: Promise<void>;
  requestFailed: boolean;
  restriction?: 401 | 403 | 429;
  gate: Wechat2RssSourceGate;
};
const sourceOperations = new AsyncLocalStorage<SourceOperation>();

function guardedSource(
  _target: object,
  _name: string,
  descriptor: PropertyDescriptor,
) {
  const original = descriptor.value as (...args: unknown[]) => Promise<unknown>;
  descriptor.value = function (this: Wechat2RssProvider, ...args: unknown[]) {
    return (
      this as unknown as {
        runSourceOperation<T>(operation: () => Promise<T>): Promise<T>;
      }
    ).runSourceOperation(() => original.apply(this, args));
  };
}

/** Safe, bounded classification; never retain the request URL or response. */
export class Wechat2RssRestrictionError extends Error {
  constructor(readonly status: 401 | 403 | 429) {
    super('WECHAT2RSS_SOURCE_RESTRICTED');
  }
}

export class Wechat2RssSourceStoppedError extends Error {
  constructor(readonly unsent = false) {
    super('WECHAT2RSS_SOURCE_STOPPED');
  }
}

function privateHost(hostname: string): boolean {
  if (
    hostname === 'localhost' ||
    hostname === 'wechat2rss' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]'
  )
    return true;
  if (isIP(hostname) !== 4) return false;
  const parts = hostname.split('.').map(Number);
  return (
    parts[0] === 10 ||
    parts[0] === 127 ||
    (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
  );
}

export class Wechat2RssProvider implements SubscriptionProvider {
  readonly id = 'wechat2rss' as const;
  private readonly base: URL;

  constructor(
    baseUrl: string,
    private readonly token: string,
    private readonly sourceGate: Wechat2RssSourceGate = defaultWechat2RssSourceGate(),
  ) {
    const url = new URL(baseUrl);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !privateHost(url.hostname) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/' ||
      !token ||
      token.length > 512
    )
      throw new Error('WECHAT2RSS_PRIVATE_CONFIG_INVALID');
    this.base = url;
  }

  /** One intent covers nested calls until the complete business operation has
   * validated its result. An unknown outcome remains pending across restarts. */
  private async runSourceOperation<T>(operation: () => Promise<T>): Promise<T> {
    const existing = sourceOperations.getStore();
    if (existing) {
      if (existing.gate !== this.sourceGate)
        throw new Wechat2RssSourceStoppedError(true);
      return operation();
    }
    return withConfiguredChannelExecution('wechat', () =>
      sourceOperations.run(
        { requestFailed: false, gate: this.sourceGate },
        async () => {
          const context = sourceOperations.getStore()!;
          try {
            const result = await operation();
            context.closing = true;
            await context.pending?.catch(() => undefined);
            await context.inFlightDone;
            if (context.requestFailed) {
              if (context.restriction)
                throw new Wechat2RssRestrictionError(context.restriction);
              throw new Wechat2RssSourceStoppedError();
            }
            if (context.token) await this.sourceGate.finish(context.token, 200);
            return result;
          } catch (error) {
            context.closing = true;
            await context.pending?.catch(() => undefined);
            await context.inFlightDone;
            if (context.token) {
              if (context.restriction)
                await this.sourceGate
                  .finish(context.token, context.restriction)
                  .catch(() => undefined);
              else
                await this.sourceGate
                  .release(context.token)
                  .catch(() => undefined);
            }
            throw error;
          }
        },
      ),
    );
  }

  /** Never expose upstream URLs or raw responses: k is a secret query parameter. */
  private async get(
    path: string,
    params: Record<string, string> = {},
    deadline?: number,
    format: 'json' | 'text' = 'json',
  ): Promise<unknown> {
    const context = sourceOperations.getStore();
    if (!context) throw new Wechat2RssSourceStoppedError(true);
    if (context.requestFailed || context.closing)
      throw new Wechat2RssSourceStoppedError(true);
    const url = new URL(path, this.base);
    for (const [key, value] of Object.entries(params))
      url.searchParams.set(key, value);
    url.searchParams.set('k', this.token);
    const remaining = deadline === undefined ? 10000 : deadline - Date.now();
    if (remaining <= 0) throw new Error(IDENTITY_CHECK_EXPIRED);
    const signal = AbortSignal.timeout(Math.min(10000, remaining));
    const responseDeadline = Math.min(Date.now() + 10000, deadline ?? Infinity);
    let phase: 'headers' | 'body' | 'json' = 'headers';
    let httpStatus: number | undefined;
    if (!context.token) {
      context.pending ??= this.sourceGate.begin();
      try {
        context.token = await context.pending;
      } catch {
        throw new Wechat2RssSourceStoppedError(true);
      }
    }
    if (context.requestFailed || context.closing || context.inFlight) {
      context.requestFailed = true;
      throw new Wechat2RssSourceStoppedError(true);
    }
    context.inFlight = true;
    let releaseInFlight!: () => void;
    context.inFlightDone = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    try {
      const pending = fetch(url, {
        redirect: 'manual',
        signal,
      }).then((response) => {
        if (signal.aborted) void response.body?.cancel().catch(() => undefined);
        return response;
      });
      const response = await waitForWechat2RssResponse(pending, signal);
      httpStatus = response.status;
      if ([401, 403, 429].includes(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        throw new Wechat2RssRestrictionError(
          response.status as 401 | 403 | 429,
        );
      }
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => undefined);
        throw new Wechat2RssResponseError('WECHAT2RSS_HTTP_STATUS', {
          httpStatus: response.status,
        });
      }
      const limit =
        format === 'json' && /^\/feed\/[A-Za-z0-9_-]+\.json$/.test(path)
          ? WECHAT2RSS_CACHE_RESPONSE_LIMIT
          : WECHAT2RSS_CONTROL_RESPONSE_LIMIT;
      phase = 'body';
      const text = await readWechat2RssResponse(
        response,
        limit,
        signal,
        responseDeadline,
      );
      if (deadline !== undefined && Date.now() >= deadline)
        throw new Error(IDENTITY_CHECK_EXPIRED);
      if (format === 'text') return text;
      phase = 'json';
      try {
        return JSON.parse(text);
      } catch {
        throw new Wechat2RssResponseError('WECHAT2RSS_INVALID_JSON');
      }
    } catch (error) {
      context.requestFailed = true;
      if (error instanceof Wechat2RssRestrictionError) {
        context.restriction ??= error.status;
        throw error;
      }
      if ((error as Error)?.message === 'WECHAT2RSS_RATE_LIMITED') throw error;
      if (
        deadline !== undefined &&
        (Date.now() >= deadline ||
          signal.aborted ||
          (error as Error)?.message === 'WECHAT2RSS_REQUEST_TIMEOUT')
      )
        throw new Error(IDENTITY_CHECK_EXPIRED);
      if (error instanceof Wechat2RssResponseError)
        throw new Wechat2RssResponseError(
          error.message as ConstructorParameters<
            typeof Wechat2RssResponseError
          >[0],
          {
            phase,
            httpStatus: error.httpStatus ?? httpStatus,
            responseBytes: error.responseBytes,
            responseLimitBytes: error.responseLimitBytes,
          },
        );
      if (signal.aborted)
        throw new Wechat2RssResponseError('WECHAT2RSS_REQUEST_TIMEOUT', {
          phase,
          httpStatus,
        });
      throw new Wechat2RssResponseError('WECHAT2RSS_NETWORK_ERROR', {
        phase,
        httpStatus,
      });
    } finally {
      context.inFlight = false;
      releaseInFlight();
    }
  }

  private envelope(raw: unknown): Record<string, unknown> {
    if (
      !raw ||
      typeof raw !== 'object' ||
      raw['err'] !== '' ||
      !('data' in raw)
    )
      throw new Error('WECHAT2RSS_UPSTREAM_REJECTED');
    return raw as Record<string, unknown>;
  }

  /** Optional metadata from the same already-subscribed cache. Never refreshes
   * or registers a subscription, follows redirects or returns a secret URL. */
  @guardedSource
  async fetchFeedAvatar(feedId: string): Promise<string | undefined> {
    const match = /^MP_WXS_(\d{5,15})$/.exec(feedId);
    if (!match) return undefined;
    try {
      return parseWechat2RssFeedAvatar(
        await this.get(`/feed/${match[1]}.xml`, {}, undefined, 'text'),
      );
    } catch (error) {
      const context = sourceOperations.getStore();
      if (context) context.requestFailed = true;
      if (
        error instanceof Wechat2RssRestrictionError ||
        error instanceof Wechat2RssSourceStoppedError ||
        (error instanceof Error &&
          error.message.startsWith('WECHAT2RSS_SOURCE_STOP'))
      )
        throw error;
      // Avatar failures must not turn successful article imports into failures.
      return undefined;
    }
  }

  @guardedSource
  async listSubscriptions(read?: IdentityRead) {
    const feeds: Wechat2RssListedFeed[] = [];
    let total: number | null = null;
    for (let page = 1; page <= 20; page++) {
      if (
        read &&
        (Date.now() >= read.deadline || read.remainingListRequests-- <= 0)
      )
        throw new Error(IDENTITY_CHECK_EXPIRED);
      const raw = this.envelope(
        await this.get(
          '/list',
          { page: String(page), size: '50' },
          read?.deadline,
        ),
      );
      if (
        !Array.isArray(raw.data) ||
        !raw.meta ||
        typeof raw.meta !== 'object' ||
        !Number.isSafeInteger(raw.meta['total'])
      )
        throw new Error('WECHAT2RSS_LIST_INVALID');
      total = raw.meta['total'] as number;
      for (const item of raw.data as ListedFeed[]) {
        const id = String(item?.id);
        if (
          !/^\d{5,15}$/.test(id) ||
          typeof item.name !== 'string' ||
          typeof item.link !== 'string' ||
          (item.paused !== undefined && typeof item.paused !== 'boolean')
        )
          throw new Error('WECHAT2RSS_LIST_INVALID');
        const link = new URL(item.link);
        if (
          !/^\/feed\/[A-Za-z0-9_-]+\.(?:xml|json)$/.test(link.pathname) ||
          link.username ||
          link.password
        )
          throw new Error('WECHAT2RSS_FEED_LINK_INVALID');
        feeds.push({
          feedId: `MP_WXS_${id}`,
          name: item.name.trim(),
          feedUrl: link.pathname,
          ...parseWechat2RssListMetadata(item),
        });
      }
      if (feeds.length >= total) break;
      if (page === 20 || raw.data.length === 0)
        throw new Error('WECHAT2RSS_LIST_INCOMPLETE');
    }
    if (
      new Set(feeds.map((v) => v.feedId)).size !== feeds.length ||
      feeds.length !== total
    )
      throw new Error('WECHAT2RSS_LIST_CONFLICT');
    return feeds;
  }

  @guardedSource
  async checkAccountStatus(deadline?: number) {
    const raw = this.envelope(await this.get('/login/list', {}, deadline));
    if (!Array.isArray(raw.data))
      throw new Error('WECHAT2RSS_LOGIN_LIST_INVALID');
    const accounts = raw.data as Array<Record<string, unknown>>;
    return {
      available: accounts.some(
        (a) => a.available === true && a.needCheck !== true,
      ),
      challenged: accounts.some((a) => a.needCheck === true),
      retryAfter: accounts.find(
        (a) => a.needCheck === true && typeof a.waitTime === 'string',
      )?.waitTime as string | undefined,
    };
  }

  @guardedSource
  async acceptSubscription(articleUrl: string) {
    const link = new URL(articleUrl);
    if (
      link.protocol !== 'https:' ||
      link.hostname !== 'mp.weixin.qq.com' ||
      link.username ||
      link.password ||
      link.port ||
      !(link.pathname === '/s' || link.pathname.startsWith('/s/'))
    )
      throw new Error('WECHAT2RSS_ARTICLE_URL_INVALID');
    const raw = this.envelope(
      await this.get('/addurl', { url: link.toString() }),
    );
    if (typeof raw.data !== 'string')
      throw new Error('WECHAT2RSS_ADD_RESPONSE_INVALID');
    const accepted = new URL(raw.data);
    if (
      !['http:', 'https:'].includes(accepted.protocol) ||
      accepted.username ||
      accepted.password ||
      !/^\/feed\/[A-Za-z0-9_-]+\.(xml|json)$/.test(accepted.pathname)
    )
      throw new Error('WECHAT2RSS_ADD_RESPONSE_INVALID');
    // Only a path is retained; host/query may include private configuration.
    return accepted.pathname;
  }

  @guardedSource
  async resolveAcceptedSubscription(feedPath: string, read?: IdentityRead) {
    if (!/^\/feed\/[A-Za-z0-9_-]+\.(xml|json)$/.test(feedPath))
      throw new Error('WECHAT2RSS_ADD_RESPONSE_INVALID');
    const matches = (await this.listSubscriptions(read)).filter(
      (v) =>
        v.feedUrl.replace(/\.json$/, '.xml') ===
        feedPath.replace(/\.json$/, '.xml'),
    );
    if (!matches.length) {
      console.info('[WECHAT2RSS_IDENTITY_PENDING]', 'record-missing');
      return null;
    }
    if (matches.length !== 1) throw new Error('WECHAT2RSS_LIST_CONFLICT');
    // An accepted URL/ID may precede publisher metadata. Keep identity pending
    // rather than creating an unnamed subscription from an incomplete cache.
    if (!matches[0].name) {
      console.info('[WECHAT2RSS_IDENTITY_PENDING]', 'publisher-name-pending');
      return null;
    }
    return {
      feedId: matches[0].feedId,
      name: matches[0].name,
      accepted: true as const,
    };
  }

  /** One foreground add: up to three list checks, six paginated GETs and 35s total.
   * No /addurl replay, detached timer or background polling. */
  @guardedSource
  async waitForAcceptedSubscription(feedPath: string) {
    const read: IdentityRead = {
      deadline: Date.now() + 35000,
      remainingListRequests: 6,
    };
    try {
      for (const delay of [0, 3000, 27000]) {
        if (delay) {
          if (
            read.remainingListRequests <= 0 ||
            Date.now() + delay >= read.deadline
          )
            return null;
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
          const account = await this.checkAccountStatus(read.deadline);
          if (!account.available)
            throw new Error(
              account.challenged
                ? 'WECHAT2RSS_ACCOUNT_CHALLENGED'
                : 'WECHAT2RSS_ACCOUNT_UNAVAILABLE',
            );
        }
        const accepted = await this.resolveAcceptedSubscription(feedPath, read);
        if (accepted) return accepted;
      }
      return null;
    } catch (error) {
      const context = sourceOperations.getStore();
      if (context) context.requestFailed = true;
      if (error instanceof Error && error.message === IDENTITY_CHECK_EXPIRED)
        return null;
      throw error;
    }
  }

  @guardedSource
  async addSubscription(articleUrl: string) {
    const path = await this.acceptSubscription(articleUrl);
    const accepted = await this.resolveAcceptedSubscription(path);
    if (!accepted) throw new Error('WECHAT2RSS_ACCEPTED_ID_PENDING');
    return accepted;
  }

  @guardedSource
  async refreshSubscription(
    feedId: string,
    automatic = false,
    accepted?: (receipt: ValidatedRefreshResponse) => Promise<void>,
  ) {
    return (
      await this.prepareRefreshSubscription(feedId, automatic, accepted)
    )();
  }

  /** List/account preparation stays outside concurrent update requests. */
  @guardedSource
  async prepareRefreshSubscription(
    feedId: string,
    automatic = false,
    accepted?: (receipt: ValidatedRefreshResponse) => Promise<void>,
  ) {
    if (!/^MP_WXS_\d{5,15}$/.test(feedId))
      throw new Error('WECHAT2RSS_FEED_ID_INVALID');
    const subscription = (await this.listSubscriptions()).find(
      (v) => v.feedId === feedId,
    );
    if (!subscription) throw new Error('WECHAT2RSS_SUBSCRIPTION_MISSING');
    if (subscription.paused === true)
      throw new Error('WECHAT2RSS_SUBSCRIPTION_PAUSED');
    if (
      automatic &&
      (!activeRefreshScheduleEnabled(process.env) ||
        !automaticSubmissionAllowed(Date.now()))
    )
      throw new Error('WECHAT2RSS_AUTOMATIC_WINDOW_CLOSED');
    return () =>
      this.runSourceOperation(async () => {
        if (
          automatic &&
          (!activeRefreshScheduleEnabled(process.env) ||
            !automaticSubmissionAllowed(Date.now()))
        )
          throw new Error('WECHAT2RSS_AUTOMATIC_WINDOW_CLOSED');
        const raw = this.envelope(await this.get(`/add/${feedId.slice(7)}`));
        // A successful envelope must identify the exact subscribed feed. A200
        // status, empty body, cache content or scheduling metadata is not proof.
        let target: URL;
        try {
          target = new URL(String(raw.data), this.base);
        } catch {
          throw new Error('WECHAT2RSS_ADD_RESPONSE_INVALID');
        }
        if (
          typeof raw.data !== 'string' ||
          !['http:', 'https:'].includes(target.protocol) ||
          target.username ||
          target.password ||
          typeof subscription.feedUrl !== 'string' ||
          target.pathname.replace(/\.json$/, '.xml') !==
            subscription.feedUrl.replace(/\.json$/, '.xml')
        )
          throw new Error('WECHAT2RSS_ADD_RESPONSE_INVALID');
        await accepted?.({
          version: 1,
          httpStatus: 200,
          receivedAt: Date.now(),
          responseDigest: createHash('sha256')
            .update(JSON.stringify(raw))
            .digest('hex'),
        });
        return { accepted: true as const, pending: true as const };
      });
  }

  /** Read one already-subscribed cache only. No /addurl, /add or original-page fetch. */
  @guardedSource
  async fetchSingleCachedArticle(articleUrl: string, expectedFeedId?: string) {
    if (new URL(articleUrl).pathname.startsWith('/s/') && !expectedFeedId)
      // The documented aggregate feed is read-only. It can prove a short-link
      // alias only when that exact URL and its original identity share an item.
      // Never pass an undocumented URL filter to /api/query or resolve via /addurl.
      return selectWechat2RssSingleCache(
        await this.get('/feed/all.json'),
        articleUrl,
      );
    const identity = new URL(articleUrl).pathname.startsWith('/s/')
      ? null
      : canonicalArticleUrl(articleUrl);
    const feedId = expectedFeedId || identity!.mpId;
    if (
      !/^MP_WXS_\d{5,15}$/.test(feedId) ||
      (identity && identity.mpId !== feedId)
    )
      throw new Error('WECHAT2RSS_FEED_ID_INVALID');
    const matches = (await this.listSubscriptions()).filter(
      (v) => v.feedId === feedId,
    );
    if (matches.length !== 1)
      throw new Error('WECHAT2RSS_SUBSCRIPTION_MISSING');
    const raw = await this.get(matches[0].feedUrl.replace(/\.xml$/, '.json'));
    const selected = selectWechat2RssSingleCache(raw, articleUrl);
    if (selected && selected.mpId !== feedId)
      throw new Error('WECHAT2RSS_ARTICLE_IDENTITY_CONFLICT');
    return selected;
  }

  @guardedSource
  async fetchArticles(
    feedId: string,
    expectedName?: string,
  ): Promise<ProviderPage> {
    if (!/^MP_WXS_\d{5,15}$/.test(feedId))
      throw new Error('WECHAT2RSS_FEED_ID_INVALID');
    const matches = (await this.listSubscriptions()).filter(
      (v) => v.feedId === feedId,
    );
    if (matches.length !== 1)
      throw new Error('WECHAT2RSS_SUBSCRIPTION_MISSING');
    if (expectedName && matches[0].name !== expectedName)
      throw new Error('WECHAT2RSS_SUBSCRIPTION_NAME_CHANGED');
    const path = matches[0].feedUrl.replace(/\.xml$/, '.json');
    return parseWechat2RssJsonFeed(await this.get(path), feedId);
  }

  /** Read one validated cache without replaying /list or submitting work. */
  @guardedSource
  async fetchListedArticles(feed: Wechat2RssListedFeed, expectedName: string) {
    if (
      !/^MP_WXS_\d{5,15}$/.test(feed.feedId) ||
      !/^\/feed\/[A-Za-z0-9_-]+\.(?:xml|json)$/.test(feed.feedUrl) ||
      feed.name !== expectedName
    )
      throw new Error('WECHAT2RSS_SUBSCRIPTION_NAME_CHANGED');
    return parseWechat2RssJsonFeed(
      await this.get(feed.feedUrl.replace(/\.xml$/, '.json')),
      feed.feedId,
    );
  }

  /** Only a persisted accepted response may supply this path. A missing display
   * name does not invalidate its numeric publisher identity or exact cache. */
  @guardedSource
  async fetchAcceptedArticles(
    feedPath: string,
    feedId: string,
  ): Promise<ProviderPage> {
    const match = /^\/feed\/(\d{5,15})\.(?:xml|json)$/.exec(feedPath);
    if (!match || feedId !== `MP_WXS_${match[1]}`)
      throw new Error('WECHAT2RSS_FEED_ID_INVALID');
    return parseWechat2RssJsonFeed(
      await this.get(feedPath.replace(/\.xml$/, '.json')),
      feedId,
    );
  }
}
