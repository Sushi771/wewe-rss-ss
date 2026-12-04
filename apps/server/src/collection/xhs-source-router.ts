import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import type { OnModuleDestroy } from '@nestjs/common';
import type { XhsOriginalLinkResult } from '@wewe-rss/shared';
import type { XhsSubscriptionSource } from './xhs-subscription.service';
import type { XhsSubscriptionRuntime } from './xhs-subscription-runtime';
import { createXhsMediaTransport } from './xhs-http-transport';
import type { XhsBrowserSource, XhsBrowserStatus } from './xhs-browser-source';

export type XhsSourceMode = 'browser' | 'protocol';

export class XhsSourceRouter implements XhsSubscriptionSource, OnModuleDestroy {
  private mode: XhsSourceMode;

  constructor(
    private readonly browser: XhsBrowserSource,
    private readonly protocol: XhsSubscriptionRuntime,
    private readonly configPath?: string,
  ) {
    this.mode = this.loadInitialMode();
  }

  private loadInitialMode(): XhsSourceMode {
    const env = process.env.XHS_SOURCE_MODE?.trim().toLowerCase();
    if (env === 'browser' || env === 'protocol') return env;
    if (this.configPath && existsSync(this.configPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.configPath, 'utf8'));
        if (parsed?.mode === 'browser' || parsed?.mode === 'protocol') {
          return parsed.mode;
        }
      } catch {
        /* fallback to default */
      }
    }
    return 'browser';
  }

  getMode(): XhsSourceMode {
    return this.mode;
  }

  isBrowserMode(): boolean {
    return this.mode === 'browser';
  }

  setMode(mode: XhsSourceMode): XhsSourceMode {
    this.mode = mode;
    if (this.configPath) {
      try {
        const dir = path.dirname(this.configPath);
        mkdirSync(dir, { recursive: true });
        const tmp = `${this.configPath}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify({ mode }, null, 2), 'utf8');
        renameSync(tmp, this.configPath);
      } catch {
        /* preserve in-memory mode even if disk write fails */
      }
    }
    return this.mode;
  }

  async status(): Promise<{
    mode: XhsSourceMode;
    browser: XhsBrowserStatus;
  }> {
    return {
      mode: this.mode,
      browser: await this.browser.browserStatus(),
    };
  }

  openBrowser(url?: string) {
    return this.browser.openBrowser(url);
  }

  closeBrowser() {
    return this.browser.closeBrowser();
  }

  resetBrowserBlockState() {
    this.browser.resetBlockState();
  }

  private active(): XhsSubscriptionSource {
    return this.mode === 'browser' ? this.browser : this.protocol;
  }

  async waitForStartupRestore() {
    if (this.mode === 'protocol') {
      await this.protocol.waitForStartupRestore();
    }
  }

  capability() {
    const base =
      this.mode === 'browser'
        ? this.browser.capability()
        : this.protocol.capability();
    return {
      ...base,
      sourceMode: this.mode,
    };
  }

  assertBatchLocalCancellationIdle() {
    if (this.mode === 'protocol') {
      this.protocol.assertBatchLocalCancellationIdle();
    }
  }

  refreshAfterHistoryHandoff() {
    return this.mode === 'protocol'
      ? this.protocol.refreshAfterHistoryHandoff()
      : Promise.resolve();
  }

  scheduledCommentAuthorization(
    input: { round: string; creatorId: string },
    tx?: any,
  ) {
    return this.mode === 'protocol'
      ? this.protocol.scheduledCommentAuthorization(input, tx)
      : Promise.resolve(undefined);
  }

  withScheduledReview<T>(
    input: {
      round: string;
      creatorId: string;
      authorId: string;
      phase: 'basic' | 'media';
      batch?: number;
    },
    work: () => Promise<T>,
  ): Promise<T> {
    return this.mode === 'protocol'
      ? this.protocol.withScheduledReview(input, work)
      : work();
  }

  withTaskScope<T>(
    scope: { taskId: string; creatorId: string },
    work: () => Promise<T>,
  ): Promise<T> {
    return this.mode === 'protocol'
      ? this.protocol.withTaskScope(scope, work)
      : work();
  }

  resetTaskDiagnostic() {
    if (this.mode === 'protocol') this.protocol.resetTaskDiagnostic();
  }

  taskDiagnostic() {
    return this.mode === 'protocol'
      ? this.protocol.taskDiagnostic()
      : undefined;
  }

  withCheckpointGroup<T>(
    phase: 'profile' | 'list' | 'detail' | 'metrics',
    authorId: string,
    noteId: string | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    return this.mode === 'protocol'
      ? this.protocol.withCheckpointGroup(phase, authorId, noteId, work)
      : work();
  }

  checkpointWholeSource(
    tx: any,
    collectedAt?: number,
    localFailure?: { code: 'XHS_DETAIL_PARSE_FAILED'; taskId: string },
  ) {
    return this.mode === 'protocol'
      ? this.protocol.checkpointWholeSource(tx, collectedAt, localFailure)
      : Promise.resolve();
  }

  sourceStorage<T>(work: () => Promise<T>): Promise<T> {
    return this.mode === 'protocol'
      ? this.protocol.sourceStorage(work)
      : work();
  }

  checkpointWholeDirectory(
    tx: any,
    taskId: string,
    creatorId: string,
    ids: string[],
  ) {
    return this.mode === 'protocol'
      ? this.protocol.checkpointWholeDirectory(tx, taskId, creatorId, ids)
      : Promise.resolve();
  }

  resolve(url: string) {
    return this.active().resolve(url);
  }

  hasAuthorContext(authorId: string) {
    return this.active().hasAuthorContext?.(authorId) ?? false;
  }

  hasNoteContext(authorId: string, noteId: string) {
    return this.active().hasNoteContext?.(authorId, noteId) ?? false;
  }

  restoreScheduledNoteContexts(
    authorId: string,
    cursors: Array<string | null>,
  ) {
    return this.mode === 'protocol'
      ? this.protocol.restoreScheduledNoteContexts(authorId, cursors)
      : Promise.resolve();
  }

  list(authorId: string, cursor: string | null, signal?: AbortSignal) {
    return this.active().list(authorId, cursor, signal);
  }

  basicDetail(authorId: string, noteId: string, signal?: AbortSignal) {
    return this.active().basicDetail!(authorId, noteId, signal);
  }

  basicDetailWithMedia(authorId: string, noteId: string, signal?: AbortSignal) {
    return this.active().basicDetailWithMedia!(authorId, noteId, signal);
  }

  getTransientMediaUrl(
    authorId: string,
    noteId: string,
    version: string,
    resourceKey: string,
  ) {
    return this.mode === 'protocol'
      ? this.protocol.getTransientMediaUrl(
          authorId,
          noteId,
          version,
          resourceKey,
        )
      : undefined;
  }

  withScheduledMediaSession<T>(
    work: (
      transport: import('./redbook-response').RedbookMediaTransport,
    ) => Promise<T>,
    noteKey?: string,
  ): Promise<T> {
    return this.mode === 'protocol'
      ? this.protocol.withScheduledMediaSession(work, noteKey)
      : work(createXhsMediaTransport());
  }

  detail(authorId: string, noteId: string, signal?: AbortSignal) {
    return this.active().detail(authorId, noteId, signal);
  }

  metrics(authorId: string, noteId?: string) {
    return this.active().metrics!(authorId, noteId);
  }

  comments(authorId: string, noteId: string, cursor: string, rootId?: string) {
    return this.active().comments!(authorId, noteId, cursor, rootId);
  }

  hasBlockingSourceState() {
    return this.active().hasBlockingSourceState?.() ?? false;
  }

  sourceRiskStatus() {
    return this.active().sourceRiskStatus!();
  }

  cachedOriginalLink(
    authorId: string,
    noteId: string,
  ): XhsOriginalLinkResult | undefined {
    return this.mode === 'browser'
      ? this.browser.cachedOriginalLink(authorId, noteId)
      : this.protocol.cachedOriginalLink(authorId, noteId);
  }

  prepareOriginalLink(
    authorId: string,
    noteId: string,
    refreshContext = false,
  ): Promise<XhsOriginalLinkResult> {
    return this.mode === 'browser'
      ? this.browser.prepareOriginalLink(authorId, noteId, refreshContext)
      : this.protocol.prepareOriginalLink(authorId, noteId, refreshContext);
  }

  async onModuleDestroy() {
    await this.browser.onModuleDestroy();
  }
}
