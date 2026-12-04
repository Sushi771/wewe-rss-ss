import { randomInt } from 'node:crypto';
import type { OnModuleDestroy } from '@nestjs/common';
import type { XhsAuthor, XhsOriginalLinkResult } from '@wewe-rss/shared';
import type { XhsSubscriptionSource } from './xhs-subscription.service';
import {
  LocalChromiumCdpLauncher,
  type CapturedNetworkJson,
  type XhsBrowserLauncher,
  type XhsBrowserTab,
} from './xhs-browser-cdp';
import {
  inspectRedbookDetail,
  mapRedbookBasicDetail,
  mapRedbookDetail,
  mapRedbookPage,
  type RedbookMediaTransport,
} from './redbook-response';
import { redbookResponseReason } from './redbook-client';
import {
  extractXhsMediaManifest,
  selectXhsNativeDetail,
} from './xhs-native-media';
import {
  mapXhsComments,
  xhsExactCount,
  xhsNoteMetrics,
  xhsProfileMetrics,
} from './xhs-engagement-contract';
import { parseXhsProfile } from './xhs-profile';
import { XhsShortLinkResolver } from './xhs-short-link';
import {
  sourceOriginalLink,
  sourceUserPcLink,
} from './xhs-source-original-link';
import {
  XhsDetailIdentityMismatchError,
  XhsSourceParseError,
  XhsSubscriptionError,
} from './xhs-subscription-errors';
import { createXhsMediaTransport } from './xhs-http-transport';

export type XhsBrowserSessionState =
  | 'idle'
  | 'ready'
  | 'needs_login'
  | 'needs_verification'
  | 'unavailable';

export type XhsBrowserStatus = {
  available: boolean;
  browserName: string | null;
  executablePath: string | null;
  profileDir: string;
  running: boolean;
  loggedIn: boolean;
  state: XhsBrowserSessionState;
  code: string | null;
  message: string;
};

type Access = {
  token: string;
  source: string;
  expiresAt: number;
  originalUrl?: string;
};

export interface XhsBrowserSourceOptions {
  launcher?: XhsBrowserLauncher;
  profileDir?: string;
  media?: RedbookMediaTransport;
  shortLinks?: XhsShortLinkResolver;
  minIntervalMs?: number;
  maxIntervalMs?: number;
  navigationTimeoutMs?: number;
  now?: () => number;
}

const XHS_HOME = 'https://www.xiaohongshu.com/';
const XHS_COOKIE_URLS = [
  'https://www.xiaohongshu.com',
  'https://edith.xiaohongshu.com',
];

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new XhsSubscriptionError('XHS_PROFILE_SCHEMA_UNRECOGNIZED');
  }
  return value as Record<string, unknown>;
}

function checkedId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) {
    throw new XhsSubscriptionError('XHS_AUTHOR_MISMATCH');
  }
  return value;
}

function unwrapApiData(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const envelope = body as Record<string, unknown>;
  if (
    envelope.data &&
    typeof envelope.data === 'object' &&
    !Array.isArray(envelope.data)
  ) {
    return envelope.data as Record<string, unknown>;
  }
  return envelope;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new XhsSubscriptionError('XHS_TASK_CANCELLED'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new XhsSubscriptionError('XHS_TASK_CANCELLED'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isVerificationUrl(url: string): boolean {
  return /\/website-login\/captcha|\/captcha|sec\.xiaohongshu\.com/i.test(url);
}

function isLoginUrl(url: string): boolean {
  return /\/website-login\/(?!captcha)|\/login(?:\?|$|\/)/i.test(url);
}

/** Browser-side expression to inspect login/captcha overlays without mutating the page. */
const PAGE_GUARD_EXPR = `(() => {
  const href = String(window.location.href || '');
  const title = String(document.title || '');
  const hasCaptcha = /captcha|安全验证|滑块验证|人机验证/i.test(href + ' ' + title) ||
    Boolean(document.querySelector('[class*="captcha"], [id*="captcha"], .red-captcha-modal'));
  const hasLoginModal = Boolean(document.querySelector('.login-modal, .login-container .qrcode-img'));
  return { href, hasCaptcha, hasLoginModal };
})()`;

/** Read SSR profile state when Xiaohongshu serves initial HTML without firing /user/otherinfo XHR. */
const INITIAL_PROFILE_EXPR = `(() => {
  const unwrap = (v) => (v && typeof v === 'object' && ('_rawValue' in v || '_value' in v)) ? (v._rawValue ?? v._value) : v;
  const st = window.__INITIAL_STATE__;
  const user = unwrap(st?.user);
  const pageData = unwrap(user?.userPageData);
  if (!pageData || typeof pageData !== 'object') return null;
  const basic = unwrap(pageData.basicInfo || pageData.basic_info);
  const interactions = unwrap(pageData.interactions) || [];
  if (!basic || typeof basic !== 'object') return null;
  return {
    result: { success: true, code: 0 },
    basic_info: {
      nickname: basic.nickname ?? basic.nickName ?? '',
      red_id: basic.redId ?? basic.red_id ?? '',
      images: basic.images ?? basic.imageb ?? '',
      user_id: basic.userId ?? basic.user_id,
    },
    interactions: Array.isArray(interactions) ? interactions.map((item) => ({
      type: item?.type,
      name: item?.name,
      count: item?.count,
    })) : [],
  };
})()`;

/** Read SSR first page of creator notes when Xiaohongshu embeds them in __INITIAL_STATE__. */
function initialNotesExpr(authorId: string): string {
  return `(() => {
    const unwrap = (v) => (v && typeof v === 'object' && ('_rawValue' in v || '_value' in v)) ? (v._rawValue ?? v._value) : v;
    const st = window.__INITIAL_STATE__;
    const user = unwrap(st?.user);
    const notesRaw = unwrap(user?.notes);
    if (!Array.isArray(notesRaw)) return null;
    const list = Array.isArray(notesRaw[0]) ? notesRaw[0] : notesRaw;
    const normalized = list.map((entry) => {
      const card = unwrap(entry?.noteCard || entry?.note_card || entry) || {};
      const u = unwrap(card.user) || {};
      const interact = unwrap(card.interactInfo || card.interact_info) || {};
      return {
        note_id: entry?.id || card.noteId || card.note_id || '',
        display_title: card.displayTitle ?? card.display_title ?? card.title ?? '',
        type: card.type || 'normal',
        xsec_token: entry?.xsecToken || entry?.xsec_token || card.xsecToken || card.xsec_token || '',
        user: {
          user_id: u.userId || u.user_id || ${JSON.stringify(authorId)},
          nickname: u.nickname || u.nickName || '',
        },
        interact_info: {
          liked_count: String(interact.likedCount ?? interact.liked_count ?? ''),
        },
      };
    }).filter((n) => n.note_id && n.xsec_token);
    if (!normalized.length) return null;
    const more = unwrap(user?.noteHasMore);
    const cursor = unwrap(user?.noteCursor);
    return {
      notes: normalized,
      has_more: Boolean(more && typeof cursor === 'string' && cursor),
      cursor: typeof cursor === 'string' ? cursor : '',
    };
  })()`;
}

/** Read SSR note detail when Xiaohongshu embeds noteDetailMap in __INITIAL_STATE__. */
function initialNoteDetailExpr(noteId: string): string {
  return `(() => {
    const unwrap = (v) => (v && typeof v === 'object' && ('_rawValue' in v || '_value' in v)) ? (v._rawValue ?? v._value) : v;
    const st = window.__INITIAL_STATE__;
    const noteStore = unwrap(st?.note);
    const map = unwrap(noteStore?.noteDetailMap);
    if (!map || typeof map !== 'object') return null;
    const entry = unwrap(map[${JSON.stringify(noteId)}]);
    const n = unwrap(entry?.note);
    if (!n || typeof n !== 'object') return null;
    const u = unwrap(n.user) || {};
    const interact = unwrap(n.interactInfo || n.interact_info) || {};
    const images = (unwrap(n.imageList || n.image_list) || []).map((img) => ({
      url_default: img?.urlDefault ?? img?.url_default ?? img?.url ?? '',
      url_pre: img?.urlPre ?? img?.url_pre ?? '',
      width: img?.width,
      height: img?.height,
    }));
    const id = n.noteId || n.note_id || ${JSON.stringify(noteId)};
    return {
      items: [{
        id,
        note_card: {
          note_id: id,
          type: n.type || 'normal',
          title: n.title ?? '',
          desc: n.desc ?? '',
          time: n.time ?? n.lastUpdateTime ?? 0,
          user: {
            user_id: u.userId || u.user_id || '',
            nickname: u.nickname || u.nickName || '',
            avatar: u.avatar || '',
          },
          interact_info: {
            liked_count: String(interact.likedCount ?? interact.liked_count ?? ''),
            collected_count: String(interact.collectedCount ?? interact.collected_count ?? ''),
            share_count: String(interact.shareCount ?? interact.share_count ?? ''),
            comment_count: String(interact.commentCount ?? interact.comment_count ?? ''),
          },
          image_list: images,
          video: unwrap(n.video),
        },
      }],
    };
  })()`;
}

export class XhsBrowserSource
  implements XhsSubscriptionSource, OnModuleDestroy
{
  private readonly launcher: XhsBrowserLauncher;
  private readonly media: RedbookMediaTransport;
  private readonly shortLinks: XhsShortLinkResolver;
  private readonly minIntervalMs: number;
  private readonly maxIntervalMs: number;
  private readonly navigationTimeoutMs: number;
  private readonly now: () => number;

  private lane: Promise<void> = Promise.resolve();
  private lastActionAt = 0;
  private state: XhsBrowserSessionState = 'idle';
  private lastErrorCode: string | null = null;

  private readonly tokens = new Map<string, Access>();
  private readonly authors = new Map<string, Access>();
  private readonly cachedFirstPage = new Map<
    string,
    { raw: unknown; capturedAt: number }
  >();
  private activeListAuthorId: string | null = null;

  constructor(options: XhsBrowserSourceOptions = {}) {
    this.launcher =
      options.launcher ??
      new LocalChromiumCdpLauncher(
        options.profileDir ?? 'data/xhs-browser-profile',
      );
    this.media = options.media ?? createXhsMediaTransport();
    this.shortLinks = options.shortLinks ?? new XhsShortLinkResolver();
    this.minIntervalMs = options.minIntervalMs ?? 3000;
    this.maxIntervalMs = options.maxIntervalMs ?? 5000;
    this.navigationTimeoutMs = options.navigationTimeoutMs ?? 20_000;
    this.now = options.now ?? (() => Date.now());
    this.launcher.onExit?.(() => {
      this.activeListAuthorId = null;
      this.cachedFirstPage.clear();
      if (
        this.state === 'needs_login' ||
        this.state === 'needs_verification' ||
        this.state === 'ready'
      ) {
        this.state = 'idle';
        this.lastErrorCode = null;
      }
    });
  }

  private access(token: string, source: string, originalUrl?: string): Access {
    return {
      token,
      source,
      expiresAt: this.now() + 24 * 60 * 60_000,
      ...(originalUrl ? { originalUrl } : {}),
    };
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.lane.then(work, work);
    this.lane = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async pace(signal?: AbortSignal) {
    if (this.minIntervalMs <= 0 && this.maxIntervalMs <= 0) return;
    const elapsed = this.now() - this.lastActionAt;
    const target =
      this.maxIntervalMs > this.minIntervalMs
        ? randomInt(this.minIntervalMs, this.maxIntervalMs + 1)
        : this.minIntervalMs;
    const waitMs = target - elapsed;
    if (this.lastActionAt > 0 && waitMs > 0) {
      await sleep(waitMs, signal);
    }
    this.lastActionAt = this.now();
  }

  private async inspectTabSession(tab: XhsBrowserTab): Promise<{
    loggedIn: boolean;
    needsVerification: boolean;
  }> {
    const cookies = await tab.getCookies(XHS_COOKIE_URLS);
    const hasWebSession = cookies.some(
      (c) => c.name === 'web_session' && c.value.length > 0,
    );
    const hasA1 = cookies.some((c) => c.name === 'a1' && c.value.length > 0);
    const loggedIn = hasWebSession && hasA1;
    let needsVerification = false;
    try {
      const guard = await tab.evaluate<{
        href?: string;
        hasCaptcha?: boolean;
        hasLoginModal?: boolean;
      }>(PAGE_GUARD_EXPR, 5_000);
      const href = guard?.href ?? '';
      if (isVerificationUrl(href) || guard?.hasCaptcha) {
        needsVerification = true;
      }
      if (!loggedIn && (isLoginUrl(href) || guard?.hasLoginModal)) {
        return { loggedIn: false, needsVerification };
      }
    } catch {
      /* ignore transient evaluation error during page transition */
    }
    return { loggedIn, needsVerification };
  }

  private isTabDisconnectError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    return /CDP connection|CDP session not connected|CDP timeout|Target closed|WebSocket/i.test(
      error.message,
    );
  }

  private async openInteractiveForPause(targetUrl?: string): Promise<void> {
    const url =
      targetUrl && /^https:\/\/www\.xiaohongshu\.com\//.test(targetUrl)
        ? targetUrl
        : XHS_HOME;
    const tab = await this.launcher.ensureTab({
      openUrl: url,
      headless: false,
      bringToFront: true,
    });
    const current = await tab.currentUrl().catch(() => '');
    if (
      targetUrl &&
      /^https:\/\/www\.xiaohongshu\.com\//.test(targetUrl) &&
      current !== url
    ) {
      await tab.navigate(url, this.navigationTimeoutMs).catch(() => {});
    }
    await tab.bringToFront();
  }

  private async classifyApiStatus(
    capture: CapturedNetworkJson,
    pageUrl?: string,
  ) {
    const reason = redbookResponseReason(capture.status, capture.body);
    if (!reason) return;
    if (reason === 'authentication' || reason === 'permission') {
      this.state = 'needs_login';
      this.lastErrorCode = 'XHS_SOURCE_AUTHENTICATION_BLOCKED';
      await this.openInteractiveForPause(pageUrl).catch(() => {});
      throw new XhsSubscriptionError('XHS_SOURCE_AUTHENTICATION_BLOCKED');
    }
    if (reason === 'verification' || reason === 'unknown_rejection') {
      this.state = 'needs_verification';
      this.lastErrorCode = 'XHS_SOURCE_VERIFICATION_BLOCKED';
      await this.openInteractiveForPause(pageUrl).catch(() => {});
      throw new XhsSubscriptionError('XHS_SOURCE_VERIFICATION_BLOCKED');
    }
    if (reason === 'rate_limit') {
      this.state = 'needs_verification';
      this.lastErrorCode = 'XHS_SOURCE_RATE_LIMIT_BLOCKED';
      await this.openInteractiveForPause(pageUrl).catch(() => {});
      throw new XhsSubscriptionError('XHS_SOURCE_RATE_LIMIT_BLOCKED');
    }
    throw new XhsSubscriptionError(
      `XHS_SOURCE_${reason.toUpperCase()}_BLOCKED`,
    );
  }

  private async ensureReadyTab(signal?: AbortSignal): Promise<XhsBrowserTab> {
    if (signal?.aborted) throw new XhsSubscriptionError('XHS_TASK_CANCELLED');
    const candidate = this.launcher.detectBrowser();
    if (!candidate) {
      this.state = 'unavailable';
      this.lastErrorCode = 'XHS_SOURCE_UNCONFIGURED';
      throw new XhsSubscriptionError('XHS_SOURCE_UNCONFIGURED');
    }
    const tab = await this.launcher.ensureTab({
      openUrl: XHS_HOME,
      headless: true,
    });
    const inspected = await this.inspectTabSession(tab);
    if (inspected.needsVerification) {
      this.state = 'needs_verification';
      this.lastErrorCode = 'XHS_SOURCE_VERIFICATION_BLOCKED';
      await this.openInteractiveForPause().catch(() => {});
      throw new XhsSubscriptionError('XHS_SOURCE_VERIFICATION_BLOCKED');
    }
    if (!inspected.loggedIn) {
      this.state = 'needs_login';
      this.lastErrorCode = 'XHS_SESSION_REQUIRED';
      await this.openInteractiveForPause().catch(() => {});
      throw new XhsSubscriptionError('XHS_SESSION_REQUIRED');
    }
    this.state = 'ready';
    this.lastErrorCode = null;
    return tab;
  }

  private async withTabRecovery<T>(
    signal: AbortSignal | undefined,
    run: (tab: XhsBrowserTab) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const tab = await this.ensureReadyTab(signal);
      try {
        return await run(tab);
      } catch (error) {
        if (
          attempt === 0 &&
          !signal?.aborted &&
          this.isTabDisconnectError(error)
        ) {
          this.activeListAuthorId = null;
          await this.launcher.close().catch(() => {});
          continue;
        }
        if (this.isTabDisconnectError(error)) {
          throw new XhsSubscriptionError('XHS_SOURCE_TRANSPORT_BLOCKED');
        }
        throw error;
      }
    }
    throw new XhsSubscriptionError('XHS_SOURCE_TRANSPORT_BLOCKED');
  }

  async browserStatus(): Promise<XhsBrowserStatus> {
    const candidate = this.launcher.detectBrowser();
    if (!candidate) {
      this.state = 'unavailable';
      return {
        available: false,
        browserName: null,
        executablePath: null,
        profileDir: this.launcher.profileDir,
        running: false,
        loggedIn: false,
        state: 'unavailable',
        code: 'XHS_SOURCE_UNCONFIGURED',
        message:
          '未检测到本机 Microsoft Edge 或 Google Chrome，请先安装或切换到协议模式。',
      };
    }
    const tab = this.launcher.getActiveTab();
    const running = this.launcher.isRunning() && Boolean(tab);
    if (!tab) {
      if (this.state === 'unavailable') this.state = 'idle';
      return {
        available: true,
        browserName: candidate.name,
        executablePath: candidate.executablePath,
        profileDir: this.launcher.profileDir,
        running: false,
        loggedIn: false,
        state:
          this.state === 'needs_login' || this.state === 'needs_verification'
            ? this.state
            : 'idle',
        code: this.lastErrorCode,
        message:
          this.state === 'needs_verification'
            ? '小红书需要手动完成官方安全验证，请打开浏览器窗口完成验证。'
            : this.state === 'needs_login'
              ? '尚未在独立浏览器窗口中登录小红书，请点击「打开浏览器登录」。'
              : `已检测到 ${candidate.name}；日常更新将在后台静默运行，登录一次后关闭窗口也不会中断同步。`,
      };
    }
    const inspected = await this.inspectTabSession(tab);
    if (inspected.needsVerification) {
      this.state = 'needs_verification';
      this.lastErrorCode = 'XHS_SOURCE_VERIFICATION_BLOCKED';
    } else if (!inspected.loggedIn) {
      this.state = 'needs_login';
      this.lastErrorCode = 'XHS_SESSION_REQUIRED';
    } else {
      this.state = 'ready';
      this.lastErrorCode = null;
    }
    const headless = this.launcher.isHeadless?.() ?? false;
    return {
      available: true,
      browserName: candidate.name,
      executablePath: candidate.executablePath,
      profileDir: this.launcher.profileDir,
      running,
      loggedIn: inspected.loggedIn,
      state: this.state,
      code: this.lastErrorCode,
      message:
        this.state === 'ready'
          ? headless
            ? `后台静默浏览器（${candidate.name}）已就绪并检测到有效登录态。`
            : `已连接 ${candidate.name} 窗口并检测到有效登录态（登录完成后可直接关闭窗口，后续将自动后台静默同步）。`
          : this.state === 'needs_verification'
            ? '小红书提示需要官方安全验证，请在弹出的浏览器窗口手动完成验证后刷新状态或点击继续更新。'
            : '请在弹出的小红书浏览器窗口扫码完成登录，完成后可直接关闭窗口或点击「刷新状态」。',
    };
  }

  async openBrowser(url?: string): Promise<XhsBrowserStatus> {
    const targetUrl =
      url && /^https:\/\/www\.xiaohongshu\.com\//.test(url) ? url : XHS_HOME;
    const tab = await this.launcher.ensureTab({
      openUrl: targetUrl,
      headless: false,
      bringToFront: true,
    });
    const current = await tab.currentUrl().catch(() => '');
    if (
      url &&
      /^https:\/\/www\.xiaohongshu\.com\//.test(url) &&
      current !== targetUrl
    ) {
      await tab.navigate(targetUrl, this.navigationTimeoutMs).catch(() => {});
    }
    await tab.bringToFront();
    return this.browserStatus();
  }

  async closeBrowser(): Promise<XhsBrowserStatus> {
    await this.launcher.close();
    this.activeListAuthorId = null;
    this.cachedFirstPage.clear();
    if (this.state === 'ready') this.state = 'idle';
    return this.browserStatus();
  }

  resetBlockState() {
    if (this.state === 'needs_login' || this.state === 'needs_verification') {
      this.state = this.launcher.getActiveTab() ? 'ready' : 'idle';
    }
    this.lastErrorCode = null;
  }

  isBrowserMode(): boolean {
    return true;
  }

  hasBlockingSourceState(): boolean {
    return (
      this.state === 'needs_login' ||
      this.state === 'needs_verification' ||
      this.state === 'unavailable'
    );
  }

  async sourceRiskStatus() {
    const status = await this.browserStatus();
    if (status.state === 'needs_login') {
      return {
        state: 'blocked',
        code: 'XHS_SOURCE_AUTHENTICATION_BLOCKED',
        httpStatus: 401,
        endpoint: null,
        retryAfterMs: 0,
      };
    }
    if (status.state === 'needs_verification') {
      return {
        state: 'blocked',
        code: status.code ?? 'XHS_SOURCE_VERIFICATION_BLOCKED',
        httpStatus: 461,
        endpoint: null,
        retryAfterMs: 0,
      };
    }
    if (status.state === 'unavailable') {
      return {
        state: 'blocked',
        code: 'XHS_SOURCE_UNCONFIGURED',
        httpStatus: null,
        endpoint: null,
        retryAfterMs: 0,
      };
    }
    return {
      state: 'clear',
      code: null,
      httpStatus: null,
      endpoint: null,
      retryAfterMs: 0,
    };
  }

  capability() {
    const candidate = this.launcher.detectBrowser();
    const available = Boolean(candidate);
    const blocked =
      this.state === 'needs_verification' || this.state === 'unavailable';
    const ready = available && !blocked;
    return {
      sourceConfigured: available,
      canSubscribe: ready,
      canRefresh: ready,
      canDownload: ready,
      canCollectComments: ready,
      message: !available
        ? '未检测到本机 Microsoft Edge 或 Google Chrome，请先安装或在账号管理切换为协议模式。'
        : this.state === 'needs_verification'
          ? '请在弹出的小红书浏览器窗口手动完成官方验证后继续。'
          : this.state === 'needs_login'
            ? '请在账号管理中打开小红书浏览器窗口扫码登录。'
            : `已启用本机 ${candidate!.name} 浏览器模式（独立会话目录）。`,
    };
  }

  hasAuthorContext(authorId: string): boolean {
    const access = this.authors.get(authorId);
    return Boolean(access && access.expiresAt > this.now());
  }

  hasNoteContext(authorId: string, noteId: string): boolean {
    const access = this.tokens.get(JSON.stringify([authorId, noteId]));
    return Boolean(access && access.expiresAt > this.now());
  }

  cachedOriginalLink(
    authorId: string,
    noteId: string,
  ): XhsOriginalLinkResult | undefined {
    checkedId(authorId);
    checkedId(noteId);
    const access = this.tokens.get(JSON.stringify([authorId, noteId]));
    if (!access || access.expiresAt <= this.now()) return undefined;
    if (access.originalUrl) return { state: 'ready', url: access.originalUrl };
    return undefined;
  }

  async prepareOriginalLink(
    authorId: string,
    noteId: string,
    refreshContext = false,
  ): Promise<XhsOriginalLinkResult> {
    if (!refreshContext) {
      const existing = this.cachedOriginalLink(authorId, noteId);
      if (existing) return existing;
    }
    try {
      await this.list(authorId, null);
      return (
        this.cachedOriginalLink(authorId, noteId) ?? {
          state: 'ready',
          url: `https://www.xiaohongshu.com/explore/${noteId}`,
        }
      );
    } catch {
      return {
        state: 'ready',
        url: `https://www.xiaohongshu.com/explore/${noteId}`,
      };
    }
  }

  private async checkPageAfterNavigation(tab: XhsBrowserTab, pageUrl?: string) {
    const inspected = await this.inspectTabSession(tab);
    if (inspected.needsVerification) {
      this.state = 'needs_verification';
      this.lastErrorCode = 'XHS_SOURCE_VERIFICATION_BLOCKED';
      await this.openInteractiveForPause(pageUrl).catch(() => {});
      throw new XhsSubscriptionError('XHS_SOURCE_VERIFICATION_BLOCKED');
    }
    if (!inspected.loggedIn) {
      this.state = 'needs_login';
      this.lastErrorCode = 'XHS_SESSION_REQUIRED';
      await this.openInteractiveForPause(pageUrl).catch(() => {});
      throw new XhsSubscriptionError('XHS_SESSION_REQUIRED');
    }
  }

  async resolve(
    raw: string,
  ): Promise<{ inputKind: 'note' | 'profile'; author: XhsAuthor }> {
    const url = await this.shortLinks.resolve(raw);
    const inputKind = url.pathname.startsWith('/user/profile/')
      ? ('profile' as const)
      : ('note' as const);
    const token = url.searchParams.get('xsec_token') ?? '';
    const source = url.searchParams.get('xsec_source') ?? '';

    return this.enqueue(() =>
      this.withTabRecovery(undefined, async (tab) => {
        await this.pace();

        if (inputKind === 'profile') {
          const authorId = checkedId(
            url.pathname.split('/').filter(Boolean).pop(),
          );
          let capturedProfile: CapturedNetworkJson | null = null;
          let capturedFirstList: CapturedNetworkJson | null = null;
          const off = tab.watchNetworkJson(
            (u) =>
              u.includes('/api/sns/web/v1/user/otherinfo') ||
              u.includes('/api/sns/web/v1/user_posted'),
            (item) => {
              if (item.url.includes('/api/sns/web/v1/user/otherinfo')) {
                capturedProfile = item;
              } else if (
                item.url.includes('/api/sns/web/v1/user_posted') &&
                item.url.includes(`user_id=${authorId}`) &&
                !capturedFirstList
              ) {
                capturedFirstList = item;
              }
            },
          );
          try {
            await tab.navigate(url.href, this.navigationTimeoutMs);
            if (!capturedProfile) await sleep(800);
          } finally {
            off();
          }
          if (capturedProfile) {
            await this.classifyApiStatus(capturedProfile, url.href);
          }
          await this.checkPageAfterNavigation(tab, url.href);
          this.activeListAuthorId = authorId;
          if (capturedFirstList) {
            const listCap: CapturedNetworkJson = capturedFirstList;
            const listData = unwrapApiData(listCap.body);
            if (
              listData &&
              !redbookResponseReason(listCap.status, listCap.body)
            ) {
              this.cachedFirstPage.set(authorId, {
                raw: listData,
                capturedAt: this.now(),
              });
            }
          }
          let rawProfile: unknown = capturedProfile
            ? unwrapApiData((capturedProfile as CapturedNetworkJson).body)
            : null;
          if (!rawProfile) {
            rawProfile = await tab
              .evaluate<unknown>(INITIAL_PROFILE_EXPR, 5_000)
              .catch(() => null);
          }
          if (!rawProfile) {
            throw new XhsSubscriptionError('XHS_PROFILE_SCHEMA_UNRECOGNIZED');
          }
          const author = parseXhsProfile(rawProfile, authorId);
          this.authors.set(authorId, this.access(token, source));
          return { inputKind, author };
        }

        const noteId = checkedId(url.pathname.split('/').filter(Boolean).pop());
        let capturedDetail: CapturedNetworkJson | null = null;
        const off = tab.watchNetworkJson(
          (u) => u.includes('/api/sns/web/v1/feed'),
          (item) => {
            if (!capturedDetail) capturedDetail = item;
          },
        );
        try {
          await tab.navigate(url.href, this.navigationTimeoutMs);
          if (!capturedDetail) await sleep(800);
        } finally {
          off();
        }
        if (capturedDetail) {
          await this.classifyApiStatus(capturedDetail, url.href);
        }
        await this.checkPageAfterNavigation(tab, url.href);
        let rawDetail: unknown = capturedDetail
          ? unwrapApiData((capturedDetail as CapturedNetworkJson).body)
          : null;
        if (!rawDetail) {
          rawDetail = await tab
            .evaluate<unknown>(initialNoteDetailExpr(noteId), 5_000)
            .catch(() => null);
        }
        const detailObj = record(rawDetail);
        if (!Array.isArray(detailObj.items) || detailObj.items.length < 1) {
          throw new XhsSubscriptionError('XHS_AUTHOR_MISMATCH');
        }
        const item = record(detailObj.items[0]);
        const card = record(item.note_card);
        const user = record(card.user);
        if (item.id !== noteId || card.note_id !== noteId) {
          throw new XhsSubscriptionError('XHS_AUTHOR_MISMATCH');
        }
        const authorId = checkedId(user.user_id);
        if (
          typeof user.nickname !== 'string' ||
          !user.nickname.trim() ||
          user.nickname.length > 120
        ) {
          throw new XhsSubscriptionError('XHS_AUTHOR_NAME_MISSING');
        }
        const author: XhsAuthor = {
          id: authorId,
          name: user.nickname.trim(),
          profileUrl: `https://www.xiaohongshu.com/user/profile/${authorId}`,
        };
        const origUrl = sourceOriginalLink(raw, url, noteId);
        if (token) {
          this.tokens.set(
            JSON.stringify([authorId, noteId]),
            this.access(token, source || 'pc_share', origUrl),
          );
        }
        if (!this.authors.has(authorId)) {
          this.authors.set(authorId, this.access('', ''));
        }
        return { inputKind, author };
      }),
    );
  }

  private mapListPayload(authorId: string, raw: unknown) {
    let rawObj: Record<string, unknown>;
    let page: ReturnType<typeof mapRedbookPage>;
    try {
      rawObj = record(raw);
      page = mapRedbookPage(rawObj, authorId);
    } catch (error) {
      if (error instanceof Error && error.message === 'REDBOOK_AUTHOR_MISMATCH')
        throw error;
      throw new XhsSourceParseError('XHS_LIST_PARSE_FAILED');
    }
    const notes = page.notes.map((n, i) => {
      const cacheKey = JSON.stringify([authorId, n.noteId]);
      const originalUrl = sourceUserPcLink(n.noteId, n.xsecToken);
      this.tokens.set(
        cacheKey,
        this.access(n.xsecToken, 'pc_user', originalUrl),
      );
      const source = record((rawObj.notes as unknown[])[i]);
      const card =
        source.note_card === undefined ? source : record(source.note_card);
      const title =
        typeof card.display_title === 'string'
          ? card.display_title
          : typeof card.title === 'string'
            ? card.title
            : '';
      const likedCount =
        card.interact_info &&
        typeof card.interact_info === 'object' &&
        !Array.isArray(card.interact_info)
          ? xhsExactCount(
              (card.interact_info as Record<string, unknown>).liked_count,
            )
          : null;
      return {
        authorId,
        noteId: n.noteId,
        title,
        publishedAt: 0,
        kind:
          card.type === 'video' ? ('video' as const) : ('image-text' as const),
        ...(likedCount !== null ? { likedCount } : {}),
      };
    });
    return { authorId, notes, nextCursor: page.nextCursor };
  }

  async list(authorId: string, cursor: string | null, signal?: AbortSignal) {
    checkedId(authorId);
    return this.enqueue(async () => {
      if (cursor === null) {
        const cached = this.cachedFirstPage.get(authorId);
        if (cached && this.now() - cached.capturedAt <= 30_000) {
          this.cachedFirstPage.delete(authorId);
          return this.mapListPayload(authorId, cached.raw);
        }
      }

      return this.withTabRecovery(signal, async (tab) => {
        await this.pace(signal);

        if (cursor === null) {
          const access = this.authors.get(authorId);
          const profileUrl = access?.token
            ? `https://www.xiaohongshu.com/user/profile/${authorId}?xsec_token=${encodeURIComponent(access.token)}${access.source ? `&xsec_source=${encodeURIComponent(access.source)}` : ''}`
            : `https://www.xiaohongshu.com/user/profile/${authorId}`;
          let captured: CapturedNetworkJson | null = null;
          let resolveCaptured!: () => void;
          const gotResponse = new Promise<void>((resolve) => {
            resolveCaptured = resolve;
          });
          const off = tab.watchNetworkJson(
            (u) =>
              u.includes('/api/sns/web/v1/user_posted') &&
              u.includes(`user_id=${authorId}`),
            (item) => {
              if (!captured) {
                captured = item;
                resolveCaptured();
              }
            },
          );
          try {
            await tab.navigate(profileUrl, this.navigationTimeoutMs);
            if (!captured) {
              await Promise.race([gotResponse, sleep(4_000, signal)]);
            }
          } finally {
            off();
          }
          if (captured) {
            await this.classifyApiStatus(captured, profileUrl);
          }
          await this.checkPageAfterNavigation(tab, profileUrl);
          this.activeListAuthorId = authorId;
          let rawList: unknown = captured
            ? unwrapApiData((captured as CapturedNetworkJson).body)
            : null;
          if (!rawList) {
            rawList = await tab
              .evaluate<unknown>(initialNotesExpr(authorId), 5_000)
              .catch(() => null);
          }
          if (!rawList) {
            return { authorId, notes: [], nextCursor: null };
          }
          return this.mapListPayload(authorId, rawList);
        }

        // Page 2+: scroll the open creator profile page to trigger Xiaohongshu's next-page XHR.
        const profileUrl = `https://www.xiaohongshu.com/user/profile/${authorId}`;
        if (this.activeListAuthorId !== authorId) {
          const current = await tab.currentUrl().catch(() => '');
          if (!current.includes(`/user/profile/${authorId}`)) {
            await tab.navigate(profileUrl, this.navigationTimeoutMs);
            await this.checkPageAfterNavigation(tab, profileUrl);
          }
          this.activeListAuthorId = authorId;
        }

        let captured: CapturedNetworkJson | null = null;
        let resolveCaptured!: () => void;
        const gotResponse = new Promise<void>((resolve) => {
          resolveCaptured = resolve;
        });
        const off = tab.watchNetworkJson(
          (u) =>
            u.includes('/api/sns/web/v1/user_posted') &&
            u.includes(`user_id=${authorId}`),
          (item) => {
            if (!captured) {
              captured = item;
              resolveCaptured();
            }
          },
        );
        try {
          await tab.evaluate(
            'window.scrollTo(0, document.body.scrollHeight)',
            5_000,
          );
          await Promise.race([gotResponse, sleep(4_000, signal)]);
          if (!captured) {
            await tab.evaluate('window.scrollBy(0, 1200)', 5_000);
            await Promise.race([gotResponse, sleep(3_000, signal)]);
          }
        } finally {
          off();
        }
        if (!captured) {
          await this.checkPageAfterNavigation(tab, profileUrl);
          return { authorId, notes: [], nextCursor: null };
        }
        await this.classifyApiStatus(captured, profileUrl);
        const rawList = unwrapApiData((captured as CapturedNetworkJson).body);
        if (!rawList) {
          return { authorId, notes: [], nextCursor: null };
        }
        return this.mapListPayload(authorId, rawList);
      });
    });
  }

  private async fetchRawNoteDetail(
    authorId: string,
    noteId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    checkedId(authorId);
    checkedId(noteId);
    return this.withTabRecovery(signal, async (tab) => {
      await this.pace(signal);
      const access = this.tokens.get(JSON.stringify([authorId, noteId]));
      const noteUrl =
        access?.originalUrl ||
        (access?.token
          ? sourceUserPcLink(noteId, access.token)
          : `https://www.xiaohongshu.com/explore/${noteId}`);

      let captured: CapturedNetworkJson | null = null;
      let resolveCaptured!: () => void;
      const gotResponse = new Promise<void>((resolve) => {
        resolveCaptured = resolve;
      });
      const off = tab.watchNetworkJson(
        (u) => u.includes('/api/sns/web/v1/feed'),
        (item) => {
          if (!captured) {
            captured = item;
            resolveCaptured();
          }
        },
      );
      try {
        await tab.navigate(noteUrl, this.navigationTimeoutMs);
        if (!captured) {
          await Promise.race([gotResponse, sleep(4_000, signal)]);
        }
      } finally {
        off();
      }
      if (captured) {
        await this.classifyApiStatus(captured, noteUrl);
      }
      await this.checkPageAfterNavigation(tab, noteUrl);
      this.activeListAuthorId = null;

      let raw: unknown = captured
        ? unwrapApiData((captured as CapturedNetworkJson).body)
        : null;
      if (!raw) {
        raw = await tab
          .evaluate<unknown>(initialNoteDetailExpr(noteId), 5_000)
          .catch(() => null);
      }
      if (!raw) {
        throw new XhsSourceParseError('XHS_DETAIL_PARSE_FAILED');
      }
      return raw;
    });
  }

  async basicDetailWithMedia(
    authorId: string,
    noteId: string,
    signal?: AbortSignal,
  ) {
    return this.enqueue(async () => {
      const raw = await this.fetchRawNoteDetail(authorId, noteId, signal);
      let basic: ReturnType<typeof mapRedbookBasicDetail>;
      try {
        basic = mapRedbookBasicDetail(raw, authorId, noteId);
      } catch (error) {
        const detail = raw as any;
        const item =
          Array.isArray(detail?.items) && detail.items.length === 1
            ? detail.items[0]
            : undefined;
        const card = item?.note_card;
        if (
          typeof item?.id === 'string' &&
          typeof card?.note_id === 'string' &&
          typeof card?.user?.user_id === 'string' &&
          (item.id !== noteId ||
            card.note_id !== noteId ||
            card.user.user_id !== authorId)
        ) {
          throw new XhsDetailIdentityMismatchError();
        }
        throw new XhsSourceParseError('XHS_DETAIL_PARSE_FAILED');
      }
      try {
        return { basic, media: extractXhsMediaManifest(raw, authorId, noteId) };
      } catch {
        return { basic, media: null };
      }
    });
  }

  async basicDetail(authorId: string, noteId: string, signal?: AbortSignal) {
    return (await this.basicDetailWithMedia(authorId, noteId, signal)).basic;
  }

  async detail(authorId: string, noteId: string, signal?: AbortSignal) {
    return this.enqueue(async () => {
      const raw = await this.fetchRawNoteDetail(authorId, noteId, signal);
      const basic = mapRedbookBasicDetail(raw, authorId, noteId);
      if (basic.publishedAt === null) {
        throw new XhsSourceParseError('XHS_DETAIL_PARSE_FAILED');
      }
      let selected: ReturnType<typeof selectXhsNativeDetail>;
      try {
        selected = selectXhsNativeDetail(raw, authorId, noteId);
        inspectRedbookDetail(selected, authorId, noteId);
      } catch {
        throw new XhsSourceParseError('XHS_DETAIL_PARSE_FAILED');
      }
      const media = (url: URL, options: Parameters<RedbookMediaTransport>[1]) =>
        this.media(url, {
          ...options,
          signal: signal
            ? AbortSignal.any([signal, options.signal])
            : options.signal,
        });
      return mapRedbookDetail(selected, authorId, noteId, media);
    });
  }

  async metrics(authorId: string, noteId?: string) {
    if (!noteId) {
      const resolved = await this.resolve(
        `https://www.xiaohongshu.com/user/profile/${authorId}`,
      );
      if (resolved.author.metrics) return resolved.author.metrics;
      return xhsProfileMetrics({});
    }
    return this.enqueue(async () => {
      const raw = record(await this.fetchRawNoteDetail(authorId, noteId));
      if (!Array.isArray(raw.items) || raw.items.length < 1) {
        throw new XhsSubscriptionError('XHS_AUTHOR_MISMATCH');
      }
      const item = record(raw.items[0]);
      const card = record(item.note_card);
      if (
        item.id !== noteId ||
        card.note_id !== noteId ||
        record(card.user).user_id !== authorId
      ) {
        throw new XhsSubscriptionError('XHS_AUTHOR_MISMATCH');
      }
      return xhsNoteMetrics(card);
    });
  }

  async comments(
    authorId: string,
    noteId: string,
    _cursor: string,
    rootId?: string,
  ) {
    checkedId(authorId);
    checkedId(noteId);
    return this.enqueue(() =>
      this.withTabRecovery(undefined, async (tab) => {
        await this.pace();
        const access = this.tokens.get(JSON.stringify([authorId, noteId]));
        const noteUrl =
          access?.originalUrl ||
          (access?.token
            ? sourceUserPcLink(noteId, access.token)
            : `https://www.xiaohongshu.com/explore/${noteId}`);
        const targetPath = rootId
          ? '/api/sns/web/v2/comment/sub/page'
          : '/api/sns/web/v2/comment/page';
        let captured: CapturedNetworkJson | null = null;
        let resolveCaptured!: () => void;
        const gotResponse = new Promise<void>((resolve) => {
          resolveCaptured = resolve;
        });
        const off = tab.watchNetworkJson(
          (u) => u.includes(targetPath) && u.includes(`note_id=${noteId}`),
          (item) => {
            if (!captured) {
              captured = item;
              resolveCaptured();
            }
          },
        );
        try {
          await tab.navigate(noteUrl, this.navigationTimeoutMs);
          if (!captured) {
            await Promise.race([gotResponse, sleep(4_000)]);
          }
        } finally {
          off();
        }
        if (!captured) {
          await this.checkPageAfterNavigation(tab, noteUrl);
          return { comments: [], nextCursor: null };
        }
        await this.classifyApiStatus(captured, noteUrl);
        const data = unwrapApiData((captured as CapturedNetworkJson).body);
        if (!data) return { comments: [], nextCursor: null };
        try {
          return mapXhsComments(data, rootId ?? null);
        } catch {
          throw new XhsSourceParseError('XHS_COMMENT_PARSE_FAILED');
        }
      }),
    );
  }

  async onModuleDestroy() {
    await this.launcher.close().catch(() => {});
  }
}
