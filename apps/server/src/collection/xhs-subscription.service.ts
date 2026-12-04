import {
  assertChannelRunnable,
  historyArchived,
  visibleHistory,
  withChannelExecution,
  taskDatabaseFor,
} from './channel-task-control';
import {
  assertBatchOperationNotCancelled,
  XhsBatchOperationCancelledError,
} from './xhs-batch-local-cancellation';
import { historyReviewMessage } from './xhs-task-message';
import {
  fullHistoryContext,
  fullHistoryExcludedNoteIds,
  fullHistoryNoteExcluded,
} from './xhs-full-history-scope';
import { safeXhsAvatarUrl } from './xhs-profile';
import { preserveKnownAuthTaskAudit } from './xhs-known-auth-response-review';
import { load as loadHtml } from 'cheerio';
import { readHistoryHandoffs } from './xhs-history-handoff';
import {
  assertManualMediaBinding,
  assertScheduledMediaBinding,
} from './xhs-scheduled-media-binding';
import { resumeXhsMedia } from './xhs-native-media';
import { XhsMediaLocalResponseError } from './xhs-media-error';
import {
  hasTaskDetailUnknown,
  hasTaskDetailLocalReview,
  hasTaskMediaUnknown,
  terminalStartedDetail,
} from './xhs-task-source-fence';
import { xhsMediaTaskStore } from './xhs-media-task-store';
import { admitScheduledXhs, scheduledTaskId } from './xhs-scheduled-admission';
import { Inject, Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { TRPCError } from '@trpc/server';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma, XhsCreator } from '@prisma/client';
import {
  XhsAuthor,
  XhsSubscriptionResolution,
  XhsSubscriptionTask,
} from '@wewe-rss/shared';
import { PrismaService } from '../prisma/prisma.service';
import {
  incrementalWrite,
  assertIncrementalTransaction,
  assertIncrementalWriteAdmission,
} from './incremental-write';
import { sqliteWrites } from './sqlite-write-coordinator';
import {
  databaseWritesAllowed,
  waitForStartupAudit,
  assertDatabaseWritesAllowed,
} from '../startup-audit';
import {
  XhsNormalizedCandidate,
  xhsArchiveDraft,
} from './xiaohongshu-contract';
import { saveLocalMediaImage } from './local-media-store';
import type { mapRedbookBasicDetail } from './redbook-response';
import type { XhsMediaManifest } from './xhs-native-media';
import { verifiedDownloadBody } from '../article-verified-download';
import {
  prepareXhsVideoDownload,
  inspectCachedMp4,
} from '../xhs-video-download';
import { xhsPublicInputUrl } from './xhs-short-link';
import {
  XhsSubscriptionError,
  XhsPreDispatchError,
  XhsSourceParseError,
  XhsTaskSourceUnknownError,
  xhsPublicCode,
} from './xhs-subscription-errors';
import type { RedbookTransportFailureKind } from './redbook-client';
function safeFailureKind(
  error: unknown,
): 'TypeError' | 'RangeError' | 'SyntaxError' | 'Error' | 'Other' {
  if (error instanceof TypeError) return 'TypeError';
  if (error instanceof RangeError) return 'RangeError';
  if (error instanceof SyntaxError) return 'SyntaxError';
  return error instanceof Error ? 'Error' : 'Other';
}
import {
  isCompleteNoteMetricSnapshot,
  readXhsMetrics,
  saveXhsMetrics,
} from './xhs-engagement-store';
import { XHS_ENGAGEMENT_CONTRACT } from './xhs-engagement-contract';
import { selectMissingBasic } from './xhs-missing-basic';
import type { XhsMetricSnapshot, XhsSavedComment } from '@wewe-rss/shared';
import type { inspectLimitedRecovery } from './xhs-limited-recovery-inspect';

export const XHS_SUBSCRIPTION_SOURCE = Symbol('XHS_SUBSCRIPTION_SOURCE');
export type XhsListedNote = {
  noteId: string;
  authorId: string;
  title: string;
  publishedAt: number;
  kind: 'image-text' | 'video';
  likedCount?: number;
};
/** Trusted internal adapter only. Tokens/credentials remain inside the adapter. */
export interface XhsSubscriptionSource {
  assertBatchLocalCancellationIdle?(): void;
  refreshAfterHistoryHandoff?(): Promise<void>;
  scheduledCommentAuthorization?(
    input: { round: string; creatorId: string },
    tx?: Prisma.TransactionClient,
  ): Promise<'not-authorized' | undefined>;

  withScheduledReview?<T>(
    input: {
      round: string;
      creatorId: string;
      authorId: string;
      phase: 'basic' | 'media';
      batch?: number;
    },
    work: () => Promise<T>,
  ): Promise<T>;
  withTaskScope?<T>(
    scope: { taskId: string; creatorId: string },
    work: () => Promise<T>,
  ): Promise<T>;
  resetTaskDiagnostic?(): void;
  taskDiagnostic?():
    | ({
        dispatched: false | 'transport-entered';
        transportFailure?: RedbookTransportFailureKind;
        nativeCode?: string;
        httpStatus?: number;
        guardStage?:
          | 'budget-check'
          | 'source-admission'
          | 'budget-reserve'
          | 'ready'
          | 'source-dispatch';
        guardErrorKind?: 'TypeError' | 'RangeError' | 'Error' | 'Other';
        guardCode?: string;
      } & Partial<
        import('./xhs-source-request-policy').SourceTransactionDiagnostic
      >)
    | undefined;
  withCheckpointGroup?<T>(
    phase: 'profile' | 'list' | 'detail' | 'metrics',
    authorId: string,
    noteId: string | undefined,
    work: () => Promise<T>,
  ): Promise<T>;
  checkpointWholeSource?(
    tx: Prisma.TransactionClient,
    collectedAt?: number,
    localFailure?: { code: 'XHS_DETAIL_PARSE_FAILED'; taskId: string },
  ): Promise<void>;
  sourceStorage?<T>(work: () => Promise<T>): Promise<T>;
  checkpointWholeDirectory?(
    tx: Prisma.TransactionClient,
    taskId: string,
    creatorId: string,
    ids: string[],
  ): Promise<void>;

  metrics?(authorId: string, noteId?: string): Promise<XhsMetricSnapshot>;
  comments?(
    authorId: string,
    noteId: string,
    cursor: string,
    rootId?: string,
  ): Promise<{ comments: XhsSavedComment[]; nextCursor: string | null }>;
  waitForStartupRestore?(): Promise<void>;
  capability?(): {
    sourceConfigured: boolean;
    canSubscribe: boolean;
    canRefresh: boolean;
    canDownload: boolean;
    canCollectComments?: boolean;
    message: string;
  };
  resolve(
    url: string,
  ): Promise<{ inputKind: 'note' | 'profile'; author: XhsAuthor }>;
  hasAuthorContext?(authorId: string): boolean;
  hasNoteContext?(authorId: string, noteId: string): boolean;
  restoreScheduledNoteContexts?(
    authorId: string,
    cursors: Array<string | null>,
  ): Promise<void>;
  list(
    authorId: string,
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<{
    authorId: string;
    notes: XhsListedNote[];
    nextCursor: string | null;
  }>;
  basicDetail?(
    authorId: string,
    noteId: string,
    signal?: AbortSignal,
  ): Promise<ReturnType<typeof mapRedbookBasicDetail>>;
  basicDetailWithMedia?(
    authorId: string,
    noteId: string,
    signal?: AbortSignal,
  ): Promise<{
    basic: ReturnType<typeof mapRedbookBasicDetail>;
    media: {
      manifest: XhsMediaManifest;
      getUrl: (key: string) => string | undefined;
    } | null;
  }>;
  getTransientMediaUrl?(
    authorId: string,
    noteId: string,
    version: string,
    resourceKey: string,
  ): string | undefined;
  withScheduledMediaSession?<T>(
    work: (
      transport: import('./redbook-response').RedbookMediaTransport,
    ) => Promise<T>,
    noteKey?: string,
  ): Promise<T>;
  detail(
    authorId: string,
    noteId: string,
    signal?: AbortSignal,
  ): Promise<XhsNormalizedCandidate>;
  hasBlockingSourceState?(): boolean;
  isBrowserMode?(): boolean;
  sourceRiskStatus?(): Promise<{
    state: string;
    code: string | null;
    httpStatus: number | null;
    endpoint: string | null;
    retryAfterMs: number;
  }>;
}
type Task = XhsSubscriptionTask & {
  batchId?: string;
  incrementalOnly?: boolean;
  newlyAddedIds?: string[];
  schedule?: { round: string; phase: 'basic' | 'media'; batch?: number };
  scheduledContext?: {
    authorId: string;
    used: 1;
    state: 'started' | 'confirmed';
  };
  sourceActive?: {
    fingerprint: string;
    phase: string;
    targetHash: string;
    cursorHash: string;
    owner: string;
    outcome: 'started';
  };
  sourcePreflight?: {
    fingerprint: string;
    phase: 'detail';
    targetHash: string;
    cursorHash: string;
    owner: string;
    outcome: 'prepared';
  };
  legacyPendingReviews?: unknown[];
  knownResponseAuthReviews?: unknown[];
  sourceUnknowns?: Array<
    {
      marker: string;
      fingerprint: string;
      phase: string;
      targetHash: string;
      cursorHash: string;
      taskId: string;
      creatorId: string;
    } & (
      | { outcome: 'unknown'; classification: 'request-outcome-unknown' }
      | {
          outcome: 'not-dispatched';
          classification: 'local-pre-dispatch-review';
          owner: string;
        }
    )
  >;
  historyExcludedIds?: string[];
  scheduledMediaResults?: Record<
    string,
    'complete' | 'needs-review' | 'needs-detail-refresh'
  >;
  noteIds: string[];
  items: Record<string, 'completed' | 'skipped' | 'failed'>;
  directory?: string;
  cursor?: string | null;
  cursorHistory?: (string | null)[];
  listedIds?: string[];
  listedAdded?: number;
  metadataSynced?: number;
  listFinished?: boolean;
  pageLimit?: number;
  collectDetails?: boolean;
  collectionScope?: 'recent' | 'all' | 'selected';
  selectedIds?: string[];
  selectionComplete?: boolean;
  basicOnly?: boolean;
  metadataOnly?: boolean;
  profileChecked?: boolean;
  basicResults?: Record<string, 'complete' | 'missing'>;
  basicImageChecks?: Record<
    string,
    { count: number; otherwiseComplete: boolean }
  >;
  sourceFailures?: Record<
    string,
    | {
        phase: 'detail';
        code: 'XHS_LOCAL_PRE_DISPATCH_FAILED';
        dispatched: false;
      }
    | {
        phase: 'detail';
        code: 'XHS_DETAIL_OUTCOME_UNKNOWN';
        dispatched: false | 'transport-entered' | 'unknown';
        fenceReason?: 'prior-started';
        transportFailure?: RedbookTransportFailureKind;
        nativeCode?: string;
        httpStatus?: number;
      }
    | {
        phase: 'detail' | 'local';
        code: string;
        errorKind:
          | 'TypeError'
          | 'RangeError'
          | 'SyntaxError'
          | 'Error'
          | 'Other';
        dispatched: false | 'transport-entered' | 'unknown';
        transportFailure?: RedbookTransportFailureKind;
        nativeCode?: string;
        httpStatus?: number;
      }
  >;
  taskFailure?: {
    phase: 'prepare' | 'listing' | 'details';
    code: string;
    errorKind: 'TypeError' | 'RangeError' | 'SyntaxError' | 'Error' | 'Other';
    dispatched: false | 'transport-entered' | 'unknown';
    transportFailure?: RedbookTransportFailureKind;
    nativeCode?: string;
    httpStatus?: number;
  };
  mediaManifests?: Record<
    string,
    {
      state: 'pending' | 'none' | 'needs-review';
      manifest?: XhsMediaManifest;
      code?: string;
      items?: Record<
        string,
        { state: string; markerVersion?: string; markerOrdinal?: number }
      >;
    }
  >;
  reuseCompleteCache?: boolean;
  collectionStage?: 'listing' | 'details';
  cacheResults?: Record<string, 'completed'>;
  localReceipts?: Record<string, { savedAt: number; supplementStatus: string }>;
  localArchives?: Record<string, { savedAt: number }>;
  detailMetrics?: Record<string, number>;
  localFilesSaved?: number;
  localFilesReused?: number;
};
type Save = (
  creator: XhsCreator,
  noteId: string,
  destination: string,
) => Promise<{
  alreadySaved: boolean;
  mediaComplete?: boolean;
  supplement?: { status: string };
}>;
type Destination = (pickToken?: string) => Promise<string>;
const active = (t: XhsSubscriptionTask) =>
  t.state === 'queued' || t.state === 'running';
const finishedDownload = (t: Task) =>
  t.kind === 'download' &&
  t.failed === 0 &&
  t.remaining === 0 &&
  t.completed + t.skipped === t.total &&
  t.noteIds.length === t.total &&
  t.noteIds.every((id) => ['completed', 'skipped'].includes(t.items[id]));
const ahead = (saved: Task, t: Task) =>
  (saved.collectionStage === t.collectionStage &&
    saved.completed + saved.skipped > t.completed + t.skipped) ||
  (saved.collectionStage === 'details' && t.collectionStage !== 'details') ||
  (saved.cursorHistory?.length ?? 0) > (t.cursorHistory?.length ?? 0) ||
  (!!saved.listFinished && !t.listFinished);
const key = (id: string) => JSON.stringify(['xiaohongshu', 'note', id]);
const reject = (code: string, message = code): never => {
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
};
const esc = (s: string) =>
  s.replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!,
  );
const GLOBAL_XHS_STOP_CODES = new Set([
  'XHS_SOURCE_AUTHENTICATION_BLOCKED',
  'XHS_SOURCE_VERIFICATION_BLOCKED',
  'XHS_SOURCE_UNKNOWN_REJECTION_BLOCKED',
  'XHS_SOURCE_PERMISSION_BLOCKED',
  'XHS_SOURCE_SIGNATURE_BLOCKED',
  'XHS_SOURCE_RATE_LIMIT_BLOCKED',
  'XHS_SOURCE_TRANSPORT_BLOCKED',
  'XHS_SOURCE_RISK_UNAVAILABLE',
  'XHS_SESSION_REQUIRED',
  'XHS_SESSION_CHANGED',
  'XHS_SESSION_BUSY',
  'XHS_ACCESS_CONTEXT_EXPIRED',
  'XHS_LIVE_ACCESS_DISABLED',
  'XHS_TASK_CANCELLED',
  'XHS_TASK_SUPERSEDED',
  'XHS_SUBSCRIPTION_CHANGED',
  'XHS_REQUEST_BUDGET_REQUIRED',
  'XHS_REQUEST_BUDGET_EXHAUSTED',
  'XHS_SOURCE_UNCONFIGURED',
]);
function isGlobalXhsStopError(
  error: unknown,
  source?: XhsSubscriptionSource,
): boolean {
  if (source?.hasBlockingSourceState?.()) return true;
  const code = xhsPublicCode(error, '');
  return GLOBAL_XHS_STOP_CODES.has(code);
}
export function isGlobalXhsStopCode(code?: string): boolean {
  return Boolean(
    code &&
    (GLOBAL_XHS_STOP_CODES.has(code) || code === 'XHS_DOWNLOAD_BLOCKED'),
  );
}
export function subscriptionUrl(raw: string) {
  try {
    return xhsPublicInputUrl(raw).href;
  } catch {
    return reject('XHS_URL_INVALID');
  }
}

@Injectable()
export class XhsSubscriptionService implements OnModuleInit {
  hasLocalSourceWork() {
    return (
      this.pending.size > 0 ||
      this.uncertain.size > 0 ||
      this.reconciling.size > 0
    );
  }
  async assertBatchLocalCancellationIdle() {
    await this.readyForMutation();
    if (
      this.hasLocalSourceWork() ||
      !this.source?.assertBatchLocalCancellationIdle
    )
      throw new XhsSubscriptionError('XHS_BATCH_LOCAL_REVIEW_REQUIRED');
    this.source.assertBatchLocalCancellationIdle();
  }
  async refreshAfterBatchLocalCancellation() {
    if (!this.source?.refreshAfterHistoryHandoff) return false;
    try {
      await this.source.refreshAfterHistoryHandoff();
      return true;
    } catch {
      // The local cancellation already committed; report the status-read failure
      // without implying the cancellation needs to be repeated.
      return false;
    }
  }
  private startupRecovery: Promise<void> = Promise.resolve();
  private startupRecoveryStarted = false;
  private destroyed = false;
  private resolutions = new Map<
    string,
    {
      value: Awaited<ReturnType<XhsSubscriptionSource['resolve']>>;
      expiresAt: number;
    }
  >();
  private pending = new Map<string, Task>();
  private lane = Promise.resolve();
  private readonly creatorRuns = new Map<string, Promise<void>>();
  private controllers = new Map<string, AbortController>();
  private uncertain = new Map<string, Task>();
  private reconciling = new Map<string, Promise<void>>();
  private wholeTargets = new WeakMap<
    object,
    { creatorId: string; directory: string }
  >();
  private reserve?: Destination;
  private save?: Save;
  constructor(
    private readonly db: PrismaService,
    @Optional()
    @Inject(XHS_SUBSCRIPTION_SOURCE)
    private readonly source?: XhsSubscriptionSource,
  ) {}

  bindLocalSaver(reserve: Destination, save: Save) {
    this.reserve = reserve;
    this.save = save;
  }
  async prepareWholeTarget(
    creatorId: string,
    pickToken?: string,
    currentTaskIds: string[] = [],
  ) {
    if (!this.reserve || !this.save)
      return reject('XHS_LOCAL_SAVE_UNAVAILABLE');
    const directory = await this.reserve(pickToken);
    for (const taskId of currentTaskIds) {
      const task = await this.loadTask(taskId);
      if (
        task.kind !== 'download' ||
        task.creatorId !== creatorId ||
        task.directory !== directory
      )
        return reject('XHS_RESUME_DIRECTORY_CHANGED');
    }
    const target = Object.freeze({});
    this.wholeTargets.set(target, { creatorId, directory });
    return target;
  }
  releaseWholeTarget(target: object) {
    this.wholeTargets.delete(target);
  }
  async waitForStartupRestore() {
    await this.source?.waitForStartupRestore?.();
  }
  capability() {
    if (this.source?.capability) {
      const capability = this.source.capability();
      return {
        ...capability,
        canDownload: capability.canDownload && !!this.save,
      };
    }
    return {
      sourceConfigured: !!this.source,
      canSubscribe: !!this.source,
      canRefresh: !!this.source,
      canDownload: !!this.source && !!this.save,
      message: this.source
        ? '可识别作者并确认订阅；更新列表与图文下载分开执行。'
        : '尚未配置已核实的作者资料与安全连接，暂不可识别订阅或获取新笔记。',
    };
  }
  private write<T>(
    bytes: number,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ) {
    const work = () =>
      incrementalWrite(this.db, bytes, () =>
        sqliteWrites.write(async () => {
          await assertIncrementalWriteAdmission();
          return this.db.$transaction(
            async (tx) => {
              await assertIncrementalTransaction(tx);
              return fn(tx);
            },
            { maxWait: 15_000, timeout: 15_000 },
          );
        }),
      );
    return this.source?.sourceStorage
      ? this.source.sourceStorage(work)
      : work();
  }
  async onModuleInit() {
    if (!databaseWritesAllowed()) {
      this.startupRecovery = waitForStartupAudit().then(async (ok) => {
        if (!ok || this.destroyed)
          throw new XhsSubscriptionError('XHS_TASK_STATE_CHANGED');
        this.startupRecoveryStarted = true;
        await this.recoverInterrupted();
      });
      void this.startupRecovery.catch(() => {});
      return;
    }
    try {
      await this.recoverInterrupted();
    } catch (error) {
      // A damaged channel control closes XHS admission, without taking the
      // independent WeChat host down. Shared database failures still propagate.
      if (!(error instanceof Error && /^CHANNEL_/.test(error.message)))
        throw error;
    }
  }
  private async readyForMutation() {
    if (this.destroyed)
      throw new XhsSubscriptionError('XHS_TASK_STATE_CHANGED');
    assertDatabaseWritesAllowed();
    await this.startupRecovery;
    if (this.destroyed)
      throw new XhsSubscriptionError('XHS_TASK_STATE_CHANGED');
    assertDatabaseWritesAllowed();
  }
  async onModuleDestroy() {
    this.destroyed = true;
    if (this.startupRecoveryStarted) await this.startupRecovery.catch(() => {});
  }
  private async recoverInterrupted() {
    // A single local backend owns execution. Restart never silently replays network work.
    const rows = await this.db.$queryRaw<
      Array<{ document: string }>
    >`SELECT document FROM xhs_subscription_tasks WHERE state IN ('queued', 'running')`;
    let recoveryFailed = false;
    for (const row of rows) {
      const task = JSON.parse(row.document) as Task;
      if (
        await historyArchived(
          'xiaohongshu',
          'xhs-task',
          task.taskId,
          await taskDatabaseFor(this.db),
        )
      )
        continue;
      task.state = 'blocked';
      task.code = 'XHS_TASK_INTERRUPTED';
      task.message = '任务被中断，请重新选择剩余项目。';
      try {
        await this.persist(task);
      } catch {
        /* Expose a local receipt barrier; never start work. */
        recoveryFailed = true;
      }
    }
    if (recoveryFailed)
      throw new XhsSubscriptionError('XHS_TASK_RECEIPT_UNCERTAIN');
  }
  async resolveSubscription(
    input: {
      url: string;
    },
    options?: { fixedErrors?: boolean },
  ): Promise<XhsSubscriptionResolution> {
    await this.readyForMutation();
    const url = subscriptionUrl(input.url);
    if (!this.source) return reject('XHS_SOURCE_UNCONFIGURED');
    let value: Awaited<ReturnType<XhsSubscriptionSource['resolve']>>;
    try {
      value = await this.source.resolve(url);
    } catch (error) {
      const code = xhsPublicCode(error, 'XHS_RESOLUTION_BLOCKED');
      return reject(
        code,
        options?.fixedErrors
          ? code
          : code + '：无法核实作者信息或资料结构，请检查安全连接。',
      );
    }
    const author = value.author;
    if (
      !author ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(author.id) ||
      !author.name?.trim() ||
      author.name.length > 120 ||
      author.profileUrl !==
        `https://www.xiaohongshu.com/user/profile/${author.id}` ||
      !['profile', 'note'].includes(value.inputKind) ||
      (!['xhslink.com', 'xhslink.cn'].includes(new URL(url).hostname) &&
        value.inputKind !==
          (new URL(url).pathname.startsWith('/user/profile/')
            ? 'profile'
            : 'note'))
    )
      return reject('XHS_AUTHOR_UNVERIFIED');
    const now = Date.now();
    for (const [id, r] of this.resolutions)
      if (r.expiresAt <= now) this.resolutions.delete(id);
    if (this.resolutions.size >= 100) return reject('XHS_RESOLUTION_LIMIT');
    const resolutionId = randomUUID(),
      expiresAt = now + 10 * 60_000;
    const publicAuthor: XhsAuthor = {
      id: author.id,
      name: author.name.trim(),
      profileUrl: author.profileUrl,
      ...(author.metrics ? { metrics: author.metrics } : {}),
      ...(safeXhsAvatarUrl(author.avatarUrl)
        ? { avatarUrl: safeXhsAvatarUrl(author.avatarUrl) }
        : {}),
    };
    this.resolutions.set(resolutionId, {
      value: { inputKind: value.inputKind, author: publicAuthor },
      expiresAt,
    });
    const existing = await this.db.xhsCreator.findFirst({
      where: {
        OR: [
          { externalAuthorId: author.id },
          { profileUrl: author.profileUrl },
        ],
      },
    });
    return {
      resolutionId,
      inputKind: value.inputKind,
      author: publicAuthor,
      existingCreatorId: existing?.id ?? null,
      expiresAt,
    };
  }
  /** Internal result only; source input and transient URLs never enter this transaction. */
  async commitReviewedRecovery(
    tx: Prisma.TransactionClient,
    creatorId: string,
    input: {
      author: XhsAuthor;
      note: ReturnType<typeof inspectLimitedRecovery>;
    },
  ) {
    const { author, note } = input;
    if (
      author.id !== note.authorId ||
      author.profileUrl !==
        `https://www.xiaohongshu.com/user/profile/${author.id}` ||
      !note.text.trim()
    )
      return reject('XHS_DETAIL_INCOMPLETE');
    const creator = await tx.xhsCreator.findUnique({
      where: { id: creatorId },
    });
    if (!creator?.enabled || creator.externalAuthorId !== author.id)
      return reject('XHS_AUTHOR_MISMATCH');
    const noteId = key(note.noteId),
      old = await tx.xhsNote.findUnique({ where: { id: noteId } });
    if (old && old.creatorId !== creatorId)
      return reject('XHS_AUTHOR_CONFLICT');
    if (old?.kind && old.kind !== note.kind)
      return reject('XHS_DETAIL_INCOMPLETE');
    const html = verifiedDownloadBody(
      '<div id="js_content">' +
        note.text
          .split('\n')
          .map((p) => '<p>' + esc(p) + '</p>')
          .join('') +
        '</div>',
    );
    if (!old)
      await tx.xhsNote.create({
        data: {
          id: noteId,
          creatorId,
          title: note.title,
          publishTime: note.publishedAt,
          kind: note.kind,
          status: 'listed',
          contentHtml: html,
        },
      });
    else
      await tx.xhsNote.update({
        where: { id: noteId },
        data: {
          ...(old.publishTime > 0 || note.publishedAt <= 0
            ? {}
            : { publishTime: note.publishedAt }),
          ...(!old.contentHtml
            ? { title: note.title, kind: note.kind, contentHtml: html }
            : {}),
        },
      });
    await saveXhsMetrics(tx, 'note', noteId, note.metrics);
    return {
      creatorId,
      noteId,
      subscribed: true,
      body: old?.contentHtml ? 'retained' : 'saved',
      media: note.mediaFailure
        ? 'needs-review'
        : note.media.length
          ? 'pending'
          : 'none',
      mediaCount: note.media.length,
      mediaManifest: note.media,
      ...(note.mediaFailure ? { mediaFailure: note.mediaFailure } : {}),
    };
  }
  async commitLimitedRecovery(input: {
    owner: string;
    author: XhsAuthor;
    note: ReturnType<typeof inspectLimitedRecovery>;
  }) {
    await this.readyForMutation();
    const { owner, author, note } = input;
    if (
      author.id !== note.authorId ||
      author.profileUrl !==
        `https://www.xiaohongshu.com/user/profile/${author.id}` ||
      !note.text.trim() ||
      note.mediaFailure
    )
      return reject('XHS_DETAIL_INCOMPLETE');
    const noteId = key(note.noteId);
    const html = verifiedDownloadBody(
      '<div id="js_content">' +
        note.text
          .split('\n')
          .map((p) => '<p>' + esc(p) + '</p>')
          .join('') +
        '</div>',
    );
    return this.write(Buffer.byteLength(html) + 8192, async (tx) => {
      const claim = await tx.$queryRaw<
        Array<{ note_id: string; author_id: string; state: string }>
      >`
        SELECT note_id,author_id,state FROM xhs_limited_recovery
        WHERE id='single-round' AND owner=${owner}
        UNION ALL SELECT note_id,author_id,state FROM xhs_limited_recovery_append WHERE id='single-round' AND owner=${owner}`;
      if (
        claim.length !== 1 ||
        claim[0].state !== 'started' ||
        claim[0].note_id !== note.noteId ||
        claim[0].author_id !== author.id
      )
        return reject('XHS_SOURCE_RISK_REVIEW_REQUIRED');
      const oldCreator = await tx.xhsCreator.findFirst({
        where: {
          OR: [
            { externalAuthorId: author.id },
            { profileUrl: author.profileUrl },
          ],
        },
      });
      if (
        oldCreator?.externalAuthorId &&
        oldCreator.externalAuthorId !== author.id
      )
        return reject('XHS_AUTHOR_CONFLICT');
      if (oldCreator && !oldCreator.enabled)
        return reject('XHS_SUBSCRIPTION_CHANGED');
      const creator = oldCreator
        ? await tx.xhsCreator.update({
            where: { id: oldCreator.id },
            data: { externalAuthorId: author.id, lastStatus: 'subscribed' },
          })
        : await tx.xhsCreator.create({
            data: {
              id: randomUUID(),
              externalAuthorId: author.id,
              profileUrl: author.profileUrl,
              displayName: author.name,
              lastStatus: 'subscribed',
            },
          });
      const avatar = safeXhsAvatarUrl(author.avatarUrl);
      if (avatar)
        await tx.$executeRaw`INSERT INTO xhs_metric_snapshots(owner_kind,owner_id,document) SELECT 'creator-avatar',id,${JSON.stringify({ avatarUrl: avatar })} FROM xhs_creators WHERE id=${creator.id} ON CONFLICT(owner_kind,owner_id) DO UPDATE SET document=excluded.document`;
      const oldNote = await tx.xhsNote.findUnique({ where: { id: noteId } });
      if (oldNote && oldNote.creatorId !== creator.id)
        return reject('XHS_AUTHOR_CONFLICT');
      const retained = !!oldNote?.contentHtml;
      if (!oldNote)
        await tx.xhsNote.create({
          data: {
            id: noteId,
            creatorId: creator.id,
            title: note.title,
            publishTime: note.publishedAt,
            kind: 'image-text',
            status: 'listed',
            contentHtml: html,
          },
        });
      else if (!retained)
        await tx.xhsNote.update({
          where: { id: noteId },
          data: {
            title: note.title,
            publishTime: note.publishedAt,
            kind: 'image-text',
            status: 'listed',
            contentHtml: html,
          },
        });
      await saveXhsMetrics(tx, 'note', noteId, note.metrics);
      const manifest = JSON.stringify(note.media);
      const changed =
        await tx.$executeRaw`UPDATE xhs_limited_recovery SET state='finished',media_manifest=${manifest},updated_at=${BigInt(Date.now())}
        WHERE id='single-round' AND owner=${owner} AND state='started'`;
      const appended =
        await tx.$executeRaw`UPDATE xhs_limited_recovery_append SET state='finished',media_manifest=${manifest},updated_at=${BigInt(Date.now())} WHERE id='single-round' AND owner=${owner} AND state='started'`;
      if (changed + appended !== 1)
        return reject('XHS_SOURCE_RISK_REVIEW_REQUIRED');
      return {
        creatorId: creator.id,
        noteId,
        subscribed: true as const,
        body: retained ? ('retained' as const) : ('saved' as const),
        media: note.media.length ? ('pending' as const) : ('none' as const),
        mediaSourceEvidence: 'query-free-manifest' as const,
        mediaCount: note.media.length,
      };
    });
  }
  async subscribe(
    input: { resolutionId: string; groupId?: string },
    batchReceipt?: (
      tx: Prisma.TransactionClient,
      creatorId: string,
      authorId: string,
    ) => Promise<void>,
    startAfter?: Promise<boolean>,
  ) {
    await this.readyForMutation();
    await assertChannelRunnable(
      'xiaohongshu',
      undefined,
      await taskDatabaseFor(this.db),
    );
    const resolution = this.resolutions.get(input.resolutionId);
    if (!resolution || resolution.expiresAt <= Date.now())
      return reject('XHS_RESOLUTION_EXPIRED');
    const { author } = resolution.value;
    const subscribed = await this.write(4096, async (tx) => {
      if (
        input.groupId &&
        !(await tx.managementGroup.findFirst({
          where: { id: input.groupId, platform: 'xiaohongshu' },
        }))
      )
        return reject('XHS_GROUP_INVALID');
      const old = await tx.xhsCreator.findFirst({
        where: {
          OR: [
            { externalAuthorId: author.id },
            { profileUrl: author.profileUrl },
          ],
        },
      });
      if (old?.externalAuthorId && old.externalAuthorId !== author.id)
        return reject('XHS_AUTHOR_CONFLICT');
      const creator = old
        ? await tx.xhsCreator.update({
            where: { id: old.id },
            data: {
              externalAuthorId: author.id,
              displayName: author.name,
              enabled: true,
              lastStatus: 'subscribed',
              ...(input.groupId ? { groupId: input.groupId } : {}),
            },
          })
        : await tx.xhsCreator.create({
            data: {
              id: randomUUID(),
              externalAuthorId: author.id,
              profileUrl: author.profileUrl,
              displayName: author.name,
              lastStatus: 'subscribed',
              groupId: input.groupId,
            },
          });
      const avatar = safeXhsAvatarUrl(author.avatarUrl);
      if (avatar)
        await tx.$executeRaw`INSERT INTO xhs_metric_snapshots(owner_kind,owner_id,document) SELECT 'creator-avatar',id,${JSON.stringify({ avatarUrl: avatar })} FROM xhs_creators WHERE id=${creator.id} ON CONFLICT(owner_kind,owner_id) DO UPDATE SET document=excluded.document`;
      await saveXhsMetrics(tx, 'creator', creator.id, author.metrics);
      if (batchReceipt) await batchReceipt(tx, creator.id, author.id);
      return {
        creatorId: creator.id,
        created: !old,
        subscribed: true as const,
      };
    });
    // The creator is already committed; a failed enqueue is reported explicitly
    // rather than implying that the subscription transaction was rolled back.
    try {
      const collection = await this.refreshFull(
        {
          id: subscribed.creatorId,
          scope: 'all',
          basicOnly: true,
          metadataOnly: true,
          reuseCompleteCache: true,
        },
        startAfter,
      );
      return { ...subscribed, collection };
    } catch (error) {
      return {
        ...subscribed,
        collectionError: xhsPublicCode(error, 'XHS_TASK_BLOCKED'),
      };
    }
  }
  private async creator(id: string) {
    const c = await this.db.xhsCreator.findUnique({ where: { id } });
    if (!c?.externalAuthorId || !c.enabled)
      return reject('XHS_SUBSCRIPTION_REQUIRED');
    return c;
  }
  isBrowserMode(): boolean {
    return this.source?.isBrowserMode?.() === true;
  }
  async sourceRiskStatus() {
    if (this.source?.sourceRiskStatus) {
      return this.source.sourceRiskStatus();
    }
    return {
      state: this.source?.hasBlockingSourceState?.() ? 'blocked' : 'clear',
      code: null as string | null,
      httpStatus: null as number | null,
      endpoint: null as string | null,
      retryAfterMs: 0,
    };
  }
  async clearStaleLocalFence(): Promise<{
    clearedTasks: number;
    clearedMarkers: number;
    riskReset: boolean;
  }> {
    await this.readyForMutation();
    if (this.hasLocalSourceWork()) {
      return reject('XHS_TASK_CONFLICT');
    }
    const activeTasks = await this.db.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM xhs_subscription_tasks WHERE state IN ('queued', 'running') LIMIT 1`;
    if (activeTasks.length) {
      return reject('XHS_TASK_CONFLICT');
    }
    let clearedTasks = 0;
    let clearedMarkers = 0;
    await this.write(65536, async (tx) => {
      const now = BigInt(Date.now());
      await tx.$executeRaw`
        INSERT INTO xhs_source_risk (id, state, code, owner, http_status, endpoint, updated_at)
        VALUES ('source', 'clear', NULL, NULL, NULL, NULL, ${now})
        ON CONFLICT(id) DO UPDATE SET
          state = 'clear',
          code = NULL,
          owner = NULL,
          http_status = NULL,
          endpoint = NULL,
          updated_at = ${now}
      `;
      const stoppedReserved = await tx.$queryRaw<
        Array<{ operation_id: string }>
      >`SELECT i.operation_id FROM xhs_refresh_batch_items i JOIN xhs_refresh_batches b ON b.id=i.batch_id WHERE b.state='stopped' AND i.state='reserved' AND i.operation_id IS NOT NULL`;
      const stoppedReservedIds = new Set(
        stoppedReserved.map((row) => row.operation_id),
      );
      const staleRows = await tx.$queryRaw<
        Array<{ id: string; state: string; document: string }>
      >`SELECT id,state,document FROM xhs_subscription_tasks WHERE state IN ('partial','blocked','failed','cancelled','completed')`;
      for (const row of staleRows) {
        let doc: any;
        try {
          doc = JSON.parse(row.document);
        } catch {
          continue;
        }
        if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
        let dirty = false;
        if (doc.sourceActive !== undefined) {
          delete doc.sourceActive;
          dirty = true;
        }
        if (doc.sourcePreflight !== undefined) {
          delete doc.sourcePreflight;
          dirty = true;
        }
        if (
          Array.isArray(doc.sourceUnknowns) &&
          doc.sourceUnknowns.length > 0
        ) {
          delete doc.sourceUnknowns;
          dirty = true;
        }
        if (
          stoppedReservedIds.has(row.id) &&
          ['partial', 'blocked', 'failed'].includes(row.state) &&
          doc.taskFailure?.dispatched !== false
        ) {
          doc.taskFailure = {
            ...(doc.taskFailure && typeof doc.taskFailure === 'object'
              ? doc.taskFailure
              : {
                  phase: doc.collectionStage ?? 'details',
                  code: doc.code ?? 'XHS_TASK_CANCELLED',
                  errorKind: 'Error',
                }),
            dispatched: false,
          };
          dirty = true;
        }
        if (dirty) {
          await tx.$executeRaw`UPDATE xhs_subscription_tasks SET document=${JSON.stringify(doc)}, updated_at=${now} WHERE id=${row.id}`;
          clearedTasks++;
        }
      }
      clearedMarkers = await tx.$executeRaw`
        DELETE FROM xhs_request_budgets
        WHERE id LIKE 'xhs:dispatch-pending:unknown:%'
           OR id LIKE 'xhs:dispatch-pending:task:%'
      `;
    });
    return { clearedTasks, clearedMarkers, riskReset: true };
  }
  /** Reuse the recurring review lane; the durable batch id is the round identity. */
  async startBatchItem(input: {
    batchId: string;
    position: number;
    creatorId: string;
  }) {
    if (
      !/^[a-f0-9-]{36}$/.test(input.batchId) ||
      !Number.isSafeInteger(input.position) ||
      input.position < 0
    )
      return reject('XHS_TASK_STATE_CHANGED');
    // Observing an existing reservation never prepares a review or sends work,
    // including blocked/unknown tasks and reservations made by an older version.
    const observed = await this.db.$queryRaw<
      Array<{ operation_id: string | null; state: string }>
    >`SELECT operation_id,state FROM xhs_refresh_batch_items WHERE batch_id=${input.batchId} AND position=${input.position} AND creator_id=${input.creatorId}`;
    if (observed.length !== 1) return reject('XHS_TASK_STATE_CHANGED');
    if (observed[0].operation_id)
      return {
        taskId: observed[0].operation_id,
        creatorId: input.creatorId,
        scheduledState: 'existing' as const,
      };
    if (observed[0].state !== 'queued') return reject('XHS_TASK_STATE_CHANGED');
    await this.sourceRiskStatus();
    return this.scheduleCreatorList(
      { round: `batch/${input.batchId}`, creatorId: input.creatorId },
      input,
    );
  }
  async resumeBatchItem(input: {
    batchId: string;
    position: number;
    creatorId: string;
    taskId: string;
  }) {
    return withChannelExecution(
      'xiaohongshu',
      () => this.resumeBatchItemOwned(input),
      { kind: 'xhs-batch', id: input.batchId },
      await taskDatabaseFor(this.db),
    );
  }
  private async resumeBatchItemOwned(input: {
    batchId: string;
    position: number;
    creatorId: string;
    taskId: string;
  }) {
    if (
      !/^[a-f0-9-]{36}$/.test(input.batchId) ||
      !Number.isSafeInteger(input.position) ||
      input.position < 0 ||
      !/^[a-f0-9-]{36}$/.test(input.taskId)
    )
      return reject('XHS_TASK_STATE_CHANGED');
    await this.readyForMutation();
    await assertChannelRunnable(
      'xiaohongshu',
      { kind: 'xhs-batch', id: input.batchId },
      await taskDatabaseFor(this.db),
    );
    if (!this.source) return reject('XHS_SOURCE_UNCONFIGURED');
    await assertBatchOperationNotCancelled(this.db, input.taskId);
    if (this.pending.has(input.taskId)) return reject('XHS_TASK_SETTLING');
    await this.reconcile(input.taskId);
    if (
      this.uncertain.has(input.taskId) ||
      [...this.uncertain.values()].some((t) => t.creatorId === input.creatorId)
    )
      return reject('XHS_TASK_RECEIPT_UNCERTAIN');
    if ([...this.pending.values()].some((t) => t.creatorId === input.creatorId))
      return reject('XHS_TASK_CONFLICT');
    if ([...this.pending.values()].filter(active).length >= 20)
      return reject('XHS_TASK_QUEUE_FULL');
    const previous = await this.loadTask(input.taskId);
    if (
      previous.creatorId !== input.creatorId ||
      previous.kind !== 'list' ||
      !['cancelled', 'blocked', 'partial', 'failed'].includes(previous.state) ||
      previous.knownResponseAuthReviews ||
      previous.supersededByTaskId ||
      previous.sourceActive ||
      previous.sourcePreflight ||
      (Array.isArray(previous.sourceUnknowns) &&
        previous.sourceUnknowns.length > 0)
    )
      return reject('XHS_TASK_NOT_RESUMABLE');
    await this.creator(previous.creatorId);
    const cacheResults = {
      ...previous.cacheResults,
      ...Object.fromEntries(
        Object.entries(previous.items).filter(
          ([, state]) => state === 'completed',
        ),
      ),
    } as Record<string, 'completed'>;
    const childTask: Task = {
      taskId: randomUUID(),
      creatorId: previous.creatorId,
      kind: 'list',
      state: 'queued',
      batchId: input.batchId,
      incrementalOnly: previous.incrementalOnly,
      newlyAddedIds: previous.newlyAddedIds,
      resumedFromTaskId: previous.taskId,
      pageLimit: previous.pageLimit,
      collectDetails: previous.collectDetails,
      collectionScope: previous.collectionScope,
      selectedIds: previous.selectedIds,
      reuseCompleteCache: previous.reuseCompleteCache,
      basicOnly: previous.basicOnly,
      metadataOnly: previous.metadataOnly,
      profileChecked: false,
      basicResults: previous.basicResults,
      cacheResults,
      historyExcludedIds: previous.historyExcludedIds,
      collectionStage: previous.collectDetails ? 'listing' : undefined,
      cursor: null,
      cursorHistory: [],
      listedIds: [],
      listFinished: false,
      selectionComplete: false,
      noteIds: [],
      items: {},
      total: 0,
      completed: 0,
      skipped: 0,
      failed: 0,
      listedAdded: previous.listedAdded ?? 0,
      metadataSynced: previous.metadataSynced ?? 0,
      remaining: 0,
      message: '等待处理',
    };
    await this.write(
      Buffer.byteLength(JSON.stringify(childTask)) + 4096,
      async (tx) => {
        const batchRows = await tx.$queryRaw<
          Array<{ state: string }>
        >`SELECT state FROM xhs_refresh_batches WHERE id=${input.batchId}`;
        if (batchRows.length !== 1 || batchRows[0].state !== 'paused')
          throw new XhsSubscriptionError('XHS_TASK_STATE_CHANGED');
        const itemRows = await tx.$queryRaw<
          Array<{
            operation_id: string | null;
            state: string;
            outcome: string | null;
          }>
        >`SELECT operation_id,state,outcome FROM xhs_refresh_batch_items WHERE batch_id=${input.batchId} AND position=${input.position} AND creator_id=${input.creatorId}`;
        if (
          itemRows.length !== 1 ||
          itemRows[0].state !== 'reserved' ||
          itemRows[0].operation_id !== input.taskId ||
          itemRows[0].outcome !== null
        )
          throw new XhsSubscriptionError('XHS_TASK_STATE_CHANGED');
        await this.persistIn(tx, childTask);
        const itemChanged =
          await tx.$executeRaw`UPDATE xhs_refresh_batch_items SET operation_id=${childTask.taskId} WHERE batch_id=${input.batchId} AND position=${input.position} AND creator_id=${input.creatorId} AND state='reserved' AND operation_id=${input.taskId} AND outcome IS NULL`;
        if (itemChanged !== 1)
          throw new XhsSubscriptionError('XHS_TASK_STATE_CHANGED');
        const batchChanged =
          await tx.$executeRaw`UPDATE xhs_refresh_batches SET state='running' WHERE id=${input.batchId} AND state='paused'`;
        if (batchChanged !== 1)
          throw new XhsSubscriptionError('XHS_TASK_STATE_CHANGED');
      },
    );
    this.pending.set(childTask.taskId, childTask);
    this.schedulePendingTask(childTask);
    return { taskId: childTask.taskId, creatorId: input.creatorId };
  }
  async refresh(input: { id: string; maxPages?: number }) {
    if (
      input.maxPages !== undefined &&
      (!Number.isInteger(input.maxPages) ||
        input.maxPages < 1 ||
        input.maxPages > 10)
    )
      return reject('XHS_LIST_PAGE_LIMIT_INVALID');
    await this.creator(input.id);
    return this.enqueue(
      'list',
      input.id,
      [],
      undefined,
      undefined,
      input.maxPages,
    );
  }
  async refreshMissingBasic(input: { id: string; noteIds: string[] }) {
    const selected = await selectMissingBasic(this.db, input.id, input.noteIds);
    if (!selected.noteIds.length) return { state: 'nothing-missing' as const };
    return this.refreshFull({
      id: input.id,
      scope: 'selected',
      noteIds: selected.noteIds,
      basicOnly: true,
      reuseCompleteCache: true,
    });
  }
  async refreshFull(
    input: {
      id: string;
      scope?: 'recent' | 'all' | 'selected';
      noteIds?: string[];
      reuseCompleteCache?: boolean;
      basicOnly?: boolean;
      metadataOnly?: boolean;
      carriedBasicResults?: Record<string, 'complete' | 'missing'>;
    },
    startAfter?: Promise<boolean>,
  ) {
    await this.creator(input.id);
    const scope = input.scope ?? 'recent';
    if (!['recent', 'all', 'selected'].includes(scope))
      return reject('XHS_SELECTION_INVALID');
    const ids = [...new Set(input.noteIds ?? [])];
    if (
      (scope !== 'selected' && input.noteIds !== undefined) ||
      (scope === 'selected' &&
        (!ids.length ||
          ids.length > 1000 ||
          ids.some((id) => !id || id.length > 300)))
    )
      return reject('XHS_SELECTION_INVALID');
    if (scope === 'selected') {
      for (let offset = 0; offset < ids.length; offset += 100) {
        const batch = ids.slice(offset, offset + 100);
        if (
          (await this.db.xhsNote.count({
            where: { creatorId: input.id, id: { in: batch } },
          })) !== batch.length
        )
          return reject('XHS_SELECTION_INVALID');
      }
    }
    if (
      input.carriedBasicResults &&
      (scope !== 'selected' ||
        !input.basicOnly ||
        Object.entries(input.carriedBasicResults).some(
          ([id, state]) =>
            !ids.includes(id) || !['complete', 'missing'].includes(state),
        ))
    )
      return reject('XHS_SELECTION_INVALID');
    const basicOnly = input.basicOnly || input.metadataOnly;
    if (input.reuseCompleteCache && scope !== 'selected' && !basicOnly)
      return reject('XHS_SELECTION_INVALID');
    return this.enqueue(
      'list',
      input.id,
      [],
      undefined,
      undefined,
      undefined,
      true,
      scope,
      ids,
      startAfter,
      input.reuseCompleteCache,
      basicOnly,
      input.carriedBasicResults,
      undefined,
      undefined,
      input.metadataOnly,
    );
  }
  /** A scheduled list-only task uses the existing basic round identity. */
  async scheduleCreatorList(
    input: { round: string; creatorId: string },
    batchItem?: { batchId: string; position: number; creatorId: string },
  ) {
    const creator = await this.creator(input.creatorId);
    const enqueue = () =>
      this.enqueue(
        'list',
        input.creatorId,
        [],
        undefined,
        undefined,
        batchItem ? undefined : 1,
        Boolean(batchItem),
        batchItem ? 'all' : undefined,
        undefined,
        undefined,
        batchItem ? true : undefined,
        batchItem ? true : undefined,
        undefined,
        { round: input.round, phase: 'basic' },
        batchItem,
        batchItem ? true : undefined,
        undefined,
        batchItem ? true : undefined,
      );
    return !batchItem && this.source?.withScheduledReview
      ? this.source.withScheduledReview(
          { ...input, authorId: creator.externalAuthorId!, phase: 'basic' },
          enqueue,
        )
      : enqueue();
  }
  /** One phase per round and creator; existing task ids are never re-enqueued. */
  async scheduleCreatorPhase(input: {
    round: string;
    creatorId: string;
    phase: 'basic' | 'media';
    batch?: number;
  }) {
    const creator = await this.creator(input.creatorId);
    if (this.source?.withScheduledReview)
      return this.source.withScheduledReview(
        { ...input, authorId: creator.externalAuthorId! },
        () => this.scheduleCreatorPhaseAdmitted(input),
      );
    return this.scheduleCreatorPhaseAdmitted(input);
  }
  private async scheduleCreatorPhaseAdmitted(input: {
    round: string;
    creatorId: string;
    phase: 'basic' | 'media';
    batch?: number;
  }) {
    if (input.phase === 'basic')
      return this.enqueue(
        'list',
        input.creatorId,
        [],
        undefined,
        undefined,
        undefined,
        true,
        'all',
        undefined,
        undefined,
        false,
        true,
        undefined,
        { round: input.round, phase: 'basic' },
      );
    const basic = await this.loadTask(
      scheduledTaskId(input.round, input.creatorId, 'basic'),
    );
    if (basic.code === 'XHS_DETAIL_OUTCOME_UNKNOWN')
      return reject('XHS_SOURCE_OUTCOME_UNKNOWN');
    const batch = input.batch ?? 0;
    if (!Number.isSafeInteger(batch) || batch < 0)
      return reject('XHS_SELECTION_INVALID');
    const mediaIds =
      basic.state === 'partial' &&
      ['XHS_DETAIL_PARSE_FAILED', 'XHS_LOCAL_PRE_DISPATCH_FAILED'].includes(
        basic.code ?? '',
      ) &&
      basic.remaining === 0
        ? basic.noteIds.filter((id) => basic.items[id] === 'completed')
        : basic.noteIds;
    const ids = mediaIds.slice(batch * 1000, (batch + 1) * 1000);
    if (!ids.length) return { state: 'nothing-to-archive' as const };
    return this.enqueue(
      'list',
      input.creatorId,
      ids,
      undefined,
      undefined,
      undefined,
      false,
      'selected',
      ids,
      undefined,
      false,
      false,
      undefined,
      { round: input.round, phase: 'media', batch },
    );
  }
  /** Publish current saved data through the existing identity-protected local saver. */
  async archiveScheduled(
    round: string,
    creatorId: string,
  ): Promise<{ incomplete: boolean }> {
    return this.archiveTask(
      scheduledTaskId(round, creatorId, 'basic'),
      creatorId,
      round,
    );
  }
  private async archiveTask(
    taskId: string,
    creatorId: string,
    round?: string,
  ): Promise<{ incomplete: boolean }> {
    const creator = await this.creator(creatorId),
      basic = await this.loadTask(taskId);
    const manual = round === undefined;
    if (
      basic.creatorId !== creatorId ||
      !['completed', 'partial'].includes(basic.state) ||
      (manual
        ? !!basic.schedule ||
          basic.kind !== 'list' ||
          !basic.basicOnly ||
          !!basic.reuseCompleteCache
        : basic.schedule?.round !== round || basic.schedule?.phase !== 'basic')
    )
      return { incomplete: true };
    const itemPartial =
      basic.state === 'partial' &&
      ['XHS_DETAIL_PARSE_FAILED', 'XHS_LOCAL_PRE_DISPATCH_FAILED'].includes(
        basic.code ?? '',
      ) &&
      basic.remaining === 0;
    const historyPartial =
      basic.state === 'partial' &&
      basic.code === 'XHS_SCHEDULE_HISTORY_REVIEW_REQUIRED' &&
      !basic.failed;
    if (!manual && basic.state === 'partial' && !itemPartial && !historyPartial)
      return { incomplete: true };
    const excluded = new Set(basic.historyExcludedIds ?? []),
      ids = basic.noteIds.filter(
        (id) =>
          !excluded.has(id) &&
          (manual
            ? basic.items[id] === 'completed' &&
              basic.basicResults?.[id] === 'complete' &&
              basic.scheduledMediaResults?.[id] === 'complete'
            : !itemPartial || basic.items[id] === 'completed'),
      );
    const omitted = manual && ids.length !== basic.noteIds.length;
    if (!ids.length) return { incomplete: omitted };
    if (!this.reserve || !this.save) return { incomplete: true };
    let directory: string;
    try {
      directory = await this.reserve();
    } catch {
      return { incomplete: true };
    }
    const destinationHash = createHash('sha256')
      .update(directory)
      .digest('hex');
    let incomplete = omitted;
    for (const noteId of ids) {
      const receiptKey = createHash('sha256').update(noteId).digest('hex');
      let before: string | undefined;
      const record = async (
        state: 'saved' | 'failed' | 'conflict',
        digest: string,
      ) =>
        this.write(8192, async (tx) => {
          if (
            (await this.scheduledArchiveDigest(tx, creatorId, noteId)) !==
            digest
          )
            throw new XhsSubscriptionError('XHS_TASK_STATE_CHANGED');
          const rows = await tx.$queryRaw<
            Array<{ state: string; document: string }>
          >`SELECT state,document FROM xhs_subscription_tasks WHERE id=${taskId} AND creator_id=${creatorId}`;
          if (
            rows.length !== 1 ||
            !['completed', 'partial'].includes(rows[0].state)
          )
            return reject('XHS_TASK_STATE_CHANGED');
          const doc = JSON.parse(rows[0].document);
          if (
            doc.taskId !== taskId ||
            doc.creatorId !== creatorId ||
            (manual
              ? !!doc.schedule ||
                doc.kind !== 'list' ||
                !doc.basicOnly ||
                !!doc.reuseCompleteCache ||
                doc.items?.[noteId] !== 'completed' ||
                doc.basicResults?.[noteId] !== 'complete' ||
                doc.scheduledMediaResults?.[noteId] !== 'complete'
              : doc.schedule?.round !== round ||
                doc.schedule?.phase !== 'basic') ||
            !Array.isArray(doc.noteIds) ||
            !doc.noteIds.includes(noteId)
          )
            return reject('XHS_SCHEDULE_BINDING_MISMATCH');
          doc.scheduledArchive = {
            ...(doc.scheduledArchive ?? {}),
            [receiptKey]: { digest, state, destinationHash },
          };
          if (
            (await tx.$executeRaw`UPDATE xhs_subscription_tasks SET document=${JSON.stringify(doc)} WHERE id=${taskId} AND document=${rows[0].document}`) !==
            1
          )
            return reject('XHS_TASK_STATE_CHANGED');
        });
      try {
        before = await this.scheduledArchiveDigest(this.db, creatorId, noteId);
        const current = await this.loadTask(taskId),
          receipts = (current as any).scheduledArchive ?? {};
        const previous = receipts[receiptKey],
          same =
            previous?.digest === before &&
            previous?.destinationHash === destinationHash;
        if (same && previous.state === 'saved') continue;
        if (same && previous.state === 'conflict') {
          incomplete = true;
          continue;
        }
        const saved = await this.save(creator, noteId, directory);
        if (saved.mediaComplete === false)
          throw new XhsSubscriptionError('XHS_LOCAL_MEDIA_INCOMPLETE');
        // A failed acknowledgement is reconciled only after the existing
        // non-overwriting saver has found the matching persisted article.
        if (same && previous.state === 'failed' && saved.alreadySaved !== true)
          throw new XhsSubscriptionError('XHS_LOCAL_SAVE_UNCONFIRMED');
        if (saved.supplement?.status === 'conflict-version') {
          incomplete = true;
          await record('conflict', before);
        } else await record('saved', before);
      } catch {
        incomplete = true;
        if (before)
          try {
            await record('failed', before);
          } catch {
            /* changed snapshot or storage remains incomplete */
          }
      }
    }
    return { incomplete };
  }
  private async scheduledArchiveDigest(
    db: Pick<Prisma.TransactionClient, '$queryRaw'>,
    creatorId: string,
    noteId: string,
  ): Promise<string> {
    const note = await db.$queryRaw<
      Array<{
        id: string;
        title: string;
        publish_time: number;
        status: string;
        kind: string | null;
        content_html: string | null;
        video_sha256: string | null;
      }>
    >`SELECT id,title,publish_time,status,kind,content_html,video_sha256 FROM xhs_notes WHERE id=${noteId} AND creator_id=${creatorId}`;
    if (note.length !== 1) return reject('XHS_NOTE_NOT_FOUND');
    const creator = await db.$queryRaw<
      Array<{
        display_name: string;
        external_author_id: string | null;
        enabled: number | boolean;
      }>
    >`SELECT display_name,external_author_id,enabled FROM xhs_creators WHERE id=${creatorId}`;
    if (
      creator.length !== 1 ||
      (creator[0].enabled !== true && creator[0].enabled !== 1) ||
      !creator[0].external_author_id
    )
      return reject('XHS_SUBSCRIPTION_CHANGED');
    const comments = await db.$queryRaw<
      Array<{ comment_id: string; document: string }>
    >`SELECT comment_id,document FROM xhs_saved_comments WHERE note_id=${noteId} ORDER BY comment_id`;
    const windows = await db.$queryRaw<
      Array<{ scope: string; document: string }>
    >`SELECT scope,document FROM xhs_comment_windows WHERE note_id=${noteId} ORDER BY scope`;
    const metrics = await db.$queryRaw<
      Array<{ owner_kind: string; document: string }>
    >`SELECT owner_kind,document FROM xhs_metric_snapshots WHERE (owner_kind='note' AND owner_id=${noteId}) OR (owner_kind='creator' AND owner_id=${creatorId}) ORDER BY owner_kind`;
    return createHash('sha256')
      .update(JSON.stringify({ creator, note, comments, windows, metrics }))
      .digest('hex');
  }
  async downloadNotes(input: {
    creatorId: string;
    noteIds: string[];
    pickToken?: string;
    sameDirectoryAsTaskId?: string;
    wholeTarget?: object;
  }) {
    await this.creator(input.creatorId);
    const ids = [...new Set(input.noteIds)];
    if (!ids.length || ids.some((id) => !id || id.length > 300))
      return reject('XHS_SELECTION_INVALID');
    let allCached = true;
    for (let offset = 0; offset < ids.length; offset += 100) {
      const batch = ids.slice(offset, offset + 100);
      const rows = await this.db.xhsNote.findMany({
        where: { creatorId: input.creatorId, id: { in: batch } },
        select: { id: true, status: true, contentHtml: true },
      });
      if (rows.length !== batch.length) return reject('XHS_SELECTION_INVALID');
      if (rows.some((row) => row.status !== 'complete' || !row.contentHtml))
        allCached = false;
    }
    if (!this.reserve || !this.save)
      return reject('XHS_LOCAL_SAVE_UNAVAILABLE');
    // Freeze the existing native picker grant before any detail/network work.
    const held = input.wholeTarget && this.wholeTargets.get(input.wholeTarget);
    if (input.wholeTarget && (!held || held.creatorId !== input.creatorId))
      return reject('XHS_LOCAL_SAVE_UNAVAILABLE');
    const directory = held
      ? held.directory
      : await this.reserve(input.pickToken);
    if (input.sameDirectoryAsTaskId) {
      const previous = await this.loadTask(input.sameDirectoryAsTaskId);
      if (
        previous.kind !== 'download' ||
        previous.creatorId !== input.creatorId ||
        previous.directory !== directory
      )
        return reject('XHS_RESUME_DIRECTORY_CHANGED');
    }
    return this.enqueue(
      'download',
      input.creatorId,
      ids,
      directory,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      allCached,
    );
  }
  private async persist(t: Task) {
    const snapshot = JSON.parse(JSON.stringify(t)) as Task;
    const json = JSON.stringify(snapshot);
    try {
      await this.write(Buffer.byteLength(json) + 4096, (tx) =>
        this.persistIn(tx, snapshot),
      );
      this.uncertain.delete(t.taskId);
    } catch (error) {
      if (error instanceof XhsBatchOperationCancelledError) throw error;
      // An acknowledgement can fail after COMMIT. Read durable evidence before
      // classifying it; do not repeat a network request or local archive action.
      try {
        const saved = await this.loadTask(t.taskId);
        if (JSON.stringify(saved) === JSON.stringify(snapshot)) {
          this.uncertain.delete(t.taskId);
          return;
        }
        if (ahead(saved, snapshot))
          Object.assign(snapshot, saved, {
            state: 'blocked',
            code: 'XHS_TASK_RECEIPT_UNCERTAIN',
          });
      } catch {
        /* unknown durable state */
      }
      if (xhsPublicCode(error, '') === 'XHS_TASK_SUPERSEDED') throw error;
      this.uncertain.set(t.taskId, snapshot);
      throw new XhsSubscriptionError('XHS_TASK_RECEIPT_UNCERTAIN');
    }
  }
  private async persistIn(tx: Prisma.TransactionClient, t: Task) {
    if (t.state === 'queued' && t.resumedFromTaskId)
      await assertBatchOperationNotCancelled(tx, t.resumedFromTaskId);
    const own = await tx.$queryRaw<
      Array<{ document: string }>
    >`SELECT document FROM xhs_subscription_tasks WHERE id=${t.taskId}`;
    const saved = own.length
      ? (JSON.parse(own[0].document) as Task)
      : undefined;
    // The old blocked authentication task remains frozen, including updated_at.
    if (preserveKnownAuthTaskAudit(saved, t)) return 0;
    if (
      saved?.supersededByTaskId &&
      saved.supersededByTaskId !== t.supersededByTaskId
    )
      throw new XhsSubscriptionError('XHS_TASK_SUPERSEDED');
    if (saved && ahead(saved, t))
      throw new XhsSubscriptionError('XHS_TASK_RECEIPT_UNCERTAIN');
    if (t.resumedFromTaskId) {
      const rows = await tx.$queryRaw<
        Array<{ document: string }>
      >`SELECT document FROM xhs_subscription_tasks WHERE id=${t.resumedFromTaskId}`;
      if (!rows.length) return reject('XHS_TASK_NOT_FOUND');
      const parent = JSON.parse(rows[0].document) as Task;
      if (parent.knownResponseAuthReviews)
        return reject('XHS_TASK_NOT_RESUMABLE');
      if (
        parent.creatorId !== t.creatorId ||
        (parent.supersededByTaskId && parent.supersededByTaskId !== t.taskId)
      )
        throw new XhsSubscriptionError('XHS_TASK_SUPERSEDED');
      if (!parent.supersededByTaskId) {
        parent.supersededByTaskId = t.taskId;
        await tx.$executeRaw`UPDATE xhs_subscription_tasks SET document=${JSON.stringify(parent)}, updated_at=${BigInt(Date.now())} WHERE id=${parent.taskId}`;
      }
    }
    // Preserve a detail receipt committed before an acknowledgement failure.
    if (saved?.detailMetrics)
      t.detailMetrics = { ...saved.detailMetrics, ...t.detailMetrics };
    // A late task write must not erase already committed per-resource receipts.
    if (saved?.mediaManifests)
      t.mediaManifests = { ...t.mediaManifests, ...saved.mediaManifests };
    // Source fences are written by dispatch transactions and may never be
    // removed by a stale in-memory task snapshot.
    if (saved?.sourceActive) t.sourceActive = saved.sourceActive;
    else delete t.sourceActive;
    if (saved?.sourcePreflight) t.sourcePreflight = saved.sourcePreflight;
    else delete t.sourcePreflight;
    if (saved?.legacyPendingReviews)
      t.legacyPendingReviews = saved.legacyPendingReviews;
    else delete t.legacyPendingReviews;
    if (saved?.sourceUnknowns) t.sourceUnknowns = saved.sourceUnknowns;
    else delete t.sourceUnknowns;
    const json = JSON.stringify(t);
    return tx.$executeRaw`INSERT INTO xhs_subscription_tasks (id, creator_id, state, document, updated_at) VALUES (${t.taskId}, ${t.creatorId}, ${t.state}, ${json}, ${BigInt(Date.now())}) ON CONFLICT(id) DO UPDATE SET state=excluded.state, document=excluded.document, updated_at=excluded.updated_at`;
  }
  private async enqueue(
    ...input: Parameters<XhsSubscriptionService['enqueueOwned']>
  ) {
    return withChannelExecution(
      'xiaohongshu',
      () => this.enqueueOwned(...input),
      undefined,
      await taskDatabaseFor(this.db),
    );
  }
  private async enqueueOwned(
    kind: Task['kind'],
    creatorId: string,
    noteIds: string[],
    directory?: string,
    checkpoint?: Task,
    pageLimit?: number,
    collectDetails = false,
    collectionScope?: Task['collectionScope'],
    selectedIds?: string[],
    startAfter?: Promise<boolean>,
    reuseCompleteCache?: boolean,
    basicOnly?: boolean,
    carriedBasicResults?: Record<string, 'complete' | 'missing'>,
    scheduled?: {
      round: string;
      phase: 'basic' | 'media';
      batch?: number;
      preBlocked?:
        | 'XHS_SCHEDULE_SELECTION_LIMIT'
        | 'XHS_SCHEDULE_MEDIA_BINDING_REQUIRED';
    },
    batchItem?: { batchId: string; position: number; creatorId: string },
    metadataOnly?: boolean,
    localOnly?: boolean,
    incrementalOnly?: boolean,
  ) {
    await this.readyForMutation();
    await assertChannelRunnable(
      'xiaohongshu',
      undefined,
      await taskDatabaseFor(this.db),
    );
    if (!this.source) return reject('XHS_SOURCE_UNCONFIGURED');
    if (checkpoint?.knownResponseAuthReviews)
      return reject('XHS_TASK_NOT_RESUMABLE');
    const managedClock =
      process.env.WEWE_MANAGED_RUNTIME_MODE === 'scheduled-dual-v1' &&
      scheduled?.phase === 'basic' &&
      !scheduled.round.startsWith('batch/');
    const uncertain = [...this.uncertain.values()].some(
      (t) => t.creatorId === creatorId,
    );
    if (uncertain && !managedClock) return reject('XHS_TASK_RECEIPT_UNCERTAIN');
    if (
      !scheduled &&
      [...this.pending.values()].some((t) => t.creatorId === creatorId)
    )
      return reject('XHS_TASK_CONFLICT');
    // A batch is bounded by its existing 100-entry input contract. Its
    // children remain behind the shared batch barrier and use the same serial lane.
    if (!startAfter && [...this.pending.values()].filter(active).length >= 20)
      return reject('XHS_TASK_QUEUE_FULL');
    const t: Task = {
      ...checkpoint,
      ...(scheduled
        ? {
            schedule: {
              round: scheduled.round,
              phase: scheduled.phase,
              ...(scheduled.phase === 'media'
                ? { batch: scheduled.batch ?? 0 }
                : {}),
            },
          }
        : {}),
      pageLimit: pageLimit ?? checkpoint?.pageLimit,
      collectDetails: collectDetails || checkpoint?.collectDetails,
      collectionScope: collectionScope ?? checkpoint?.collectionScope,
      selectedIds: selectedIds ?? checkpoint?.selectedIds,
      reuseCompleteCache: reuseCompleteCache ?? checkpoint?.reuseCompleteCache,
      basicOnly: basicOnly ?? checkpoint?.basicOnly,
      metadataOnly: metadataOnly ?? checkpoint?.metadataOnly,
      incrementalOnly: incrementalOnly ?? checkpoint?.incrementalOnly,
      newlyAddedIds: checkpoint?.newlyAddedIds,
      profileChecked: checkpoint?.profileChecked,
      basicResults: carriedBasicResults ?? checkpoint?.basicResults,
      cacheResults: carriedBasicResults
        ? Object.fromEntries(
            Object.keys(carriedBasicResults).map((id) => [
              id,
              'completed' as const,
            ]),
          )
        : checkpoint?.cacheResults,
      collectionStage:
        checkpoint?.collectionStage ?? (collectDetails ? 'listing' : undefined),
      taskId: scheduled
        ? scheduledTaskId(
            scheduled.round,
            creatorId,
            scheduled.phase,
            scheduled.batch ?? 0,
          )
        : randomUUID(),
      creatorId,
      kind,
      state: 'queued',
      noteIds,
      items: checkpoint
        ? Object.fromEntries(
            Object.entries(checkpoint.items).filter(
              ([, state]) => state !== 'failed',
            ),
          )
        : {},
      total: checkpoint?.total ?? noteIds.length,
      completed: checkpoint?.completed ?? 0,
      skipped: checkpoint?.skipped ?? 0,
      failed: 0,
      listedAdded: checkpoint?.listedAdded ?? 0,
      metadataSynced: checkpoint?.metadataSynced ?? 0,
      remaining: checkpoint
        ? checkpoint.total - checkpoint.completed - checkpoint.skipped
        : noteIds.length,
      message: '等待处理',
      directory,
      code: undefined,
      resumedFromTaskId: checkpoint?.taskId,
      supersededByTaskId: undefined,
    };
    if (
      batchItem &&
      (!scheduled ||
        scheduled.round !== `batch/${batchItem.batchId}` ||
        scheduled.phase !== 'basic' ||
        batchItem.creatorId !== creatorId ||
        kind !== 'list' ||
        (collectDetails && !(basicOnly && metadataOnly)))
    )
      return reject('XHS_TASK_STATE_CHANGED');
    if (
      managedClock &&
      (uncertain ||
        [...this.pending.values()].some(
          (other) => other.creatorId === creatorId && other.taskId !== t.taskId,
        ))
    )
      return {
        taskId: t.taskId,
        creatorId,
        state: 'deferred' as const,
        code: 'XHS_SCHEDULE_TASK_ACTIVE',
      };
    if (scheduled) {
      const admitted = await this.write(
        Buffer.byteLength(JSON.stringify(t)) + 4096,
        async (tx) => {
          if (batchItem) {
            const candidate = await tx.$queryRaw<
              Array<{ state: string; operation_id: string | null }>
            >`SELECT state,operation_id FROM xhs_refresh_batch_items WHERE batch_id=${batchItem.batchId} AND position=${batchItem.position} AND creator_id=${creatorId}`;
            const reserved =
              candidate.length === 1 &&
              candidate[0].operation_id === t.taskId &&
              candidate[0].state === 'reserved';
            if (!reserved) {
              const changed =
                await tx.$executeRaw`UPDATE xhs_refresh_batch_items SET state='reserved',operation_id=${t.taskId} WHERE batch_id=${batchItem.batchId} AND position=${batchItem.position} AND creator_id=${creatorId} AND state='queued' AND operation_id IS NULL AND EXISTS(SELECT 1 FROM xhs_refresh_batches WHERE id=${batchItem.batchId} AND state='running') AND NOT EXISTS(SELECT 1 FROM xhs_refresh_batch_items WHERE batch_id=${batchItem.batchId} AND state='reserved')`;
              if (changed !== 1)
                throw new XhsSubscriptionError('XHS_TASK_STATE_CHANGED');
            } else {
              const existing = await tx.$queryRaw<
                Array<{ id: string }>
              >`SELECT id FROM xhs_subscription_tasks WHERE id=${t.taskId} AND creator_id=${creatorId}`;
              if (existing.length !== 1)
                throw new XhsSubscriptionError('XHS_TASK_STATE_CHANGED');
            }
          }
          const result = await admitScheduledXhs(tx, {
            ...scheduled,
            creatorId,
            task: t,
            now: Date.now(),
            ...(batchItem ? { batchCandidate: true as const } : {}),
          });
          if (batchItem && result.kind === 'deferred')
            await tx.$executeRaw`UPDATE xhs_refresh_batch_items SET state='queued',operation_id=NULL WHERE batch_id=${batchItem.batchId} AND position=${batchItem.position} AND state='reserved' AND operation_id=${t.taskId}`;
          if (batchItem && result.kind === 'blocked')
            await tx.$executeRaw`UPDATE xhs_refresh_batches SET state='paused' WHERE id=${batchItem.batchId} AND state='running'`;
          return result;
        },
      );
      if (admitted.kind === 'deferred')
        return {
          taskId: t.taskId,
          creatorId,
          state: 'deferred' as const,
          code: admitted.reason,
        };
      if (admitted.kind === 'blocked')
        return {
          taskId: t.taskId,
          creatorId,
          state: 'blocked' as const,
          code: admitted.reason,
          message: '本地任务记录无法核验，本轮已停止，请先检查任务状态。',
        };
      if (admitted.kind !== 'created')
        return { taskId: t.taskId, creatorId, scheduledState: admitted.kind };
      if (scheduled.phase === 'basic')
        t.historyExcludedIds = admitted.historyExcludedIds;
    }
    this.pending.set(t.taskId, t);
    try {
      if (!scheduled && !batchItem) await this.persist(t);
    } catch (e) {
      this.pending.delete(t.taskId);
      throw e;
    }
    const bypassGlobalLane =
      managedClock || (localOnly === true && !startAfter);
    this.schedulePendingTask(t, directory, startAfter, bypassGlobalLane);
    return { taskId: t.taskId, creatorId };
  }
  private schedulePendingTask(
    t: Task,
    directory?: string,
    startAfter?: Promise<boolean>,
    bypassGlobalLane = false,
  ) {
    // Do not wait for a different creator's interactive archive or batch
    // barrier. Shared source ownership and dispatch budgets still gate every call.
    // Local-only cached downloads need zero XHS network calls and can execute
    // per-creator without waiting behind another creator's background sync.
    const work = (bypassGlobalLane ? Promise.resolve() : this.lane)
      .then(async () => {
        if (startAfter && !(await startAfter)) {
          t.state = 'cancelled';
          t.message = 'XHS_TASK_CANCELLED';
          try {
            await this.persist(t);
          } finally {
            this.pending.delete(t.taskId);
          }
          return;
        }
        if (
          !bypassGlobalLane &&
          process.env.WEWE_MANAGED_RUNTIME_MODE !== 'scheduled-dual-v1'
        )
          return this.run(t, directory);
        const previous = this.creatorRuns.get(t.creatorId) ?? Promise.resolve();
        const run = previous.then(() => this.run(t, directory));
        const tail = run.then(
          () => undefined,
          () => undefined,
        );
        this.creatorRuns.set(t.creatorId, tail);
        try {
          return await run;
        } finally {
          if (this.creatorRuns.get(t.creatorId) === tail)
            this.creatorRuns.delete(t.creatorId);
        }
      })
      .catch(() => {
        /* persisted checkpoint remains recoverable; do not replay */
      });
    if (!bypassGlobalLane) this.lane = work;
  }
  private async loadTask(taskId: string): Promise<Task> {
    if (
      await historyArchived(
        'xiaohongshu',
        'xhs-task',
        taskId,
        await taskDatabaseFor(this.db),
      )
    )
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'XHS_TASK_ARCHIVED',
      });
    const rows = await this.db.$queryRaw<
      Array<{ document: string }>
    >`SELECT document FROM xhs_subscription_tasks WHERE id=${taskId}`;
    if (!rows.length) return reject('XHS_TASK_NOT_FOUND');
    return JSON.parse(rows[0].document) as Task;
  }
  async task(input: { taskId: string }): Promise<XhsSubscriptionTask> {
    if (
      await historyArchived(
        'xiaohongshu',
        'xhs-task',
        input.taskId,
        await taskDatabaseFor(this.db),
      )
    )
      throw new TRPCError({ code: 'NOT_FOUND', message: 'XHS_TASK_ARCHIVED' });
    // Do not expose the damaged document or invent counters. The protected
    // status endpoint can instead present a fixed, actionable diagnostic.
    const stored = await this.db.$queryRaw<
      Array<{ document: string }>
    >`SELECT document FROM xhs_subscription_tasks WHERE id=${input.taskId}`;
    if (stored.length) {
      let value: unknown;
      try {
        value = JSON.parse(stored[0].document);
      } catch {
        throw new TRPCError({
          code: 'CONFLICT',
          message: '本地任务记录损坏，更新已停止；请先检查本地任务状态。',
        });
      }
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new TRPCError({
          code: 'CONFLICT',
          message: '本地任务记录损坏，更新已停止；请先检查本地任务状态。',
        });
    }
    await this.reconcile(input.taskId);
    const t =
      this.uncertain.get(input.taskId) ?? (await this.loadTask(input.taskId));
    return this.view(t);
  }
  async batchTaskProgress(taskId: string) {
    const view = await this.task({ taskId });
    const t = this.uncertain.get(taskId) ?? (await this.loadTask(taskId));
    return {
      ...view,
      listedAdded: t.listedAdded,
      metadataSynced: t.metadataSynced,
      collectDetails: Boolean(t.collectDetails),
      metadataOnly: Boolean(t.metadataOnly),
      incrementalOnly: Boolean(t.incrementalOnly),
      hasTaskFailure: Boolean(t.taskFailure),
      hasSourceFenceState: Boolean(
        t.sourceActive ||
        t.sourcePreflight ||
        (Array.isArray(t.sourceUnknowns) && t.sourceUnknowns.length > 0),
      ),
      hasKnownAuthReviews: Boolean(t.knownResponseAuthReviews),
      supersededByTaskId: t.supersededByTaskId,
      sourceBlocked: Boolean(this.source?.hasBlockingSourceState?.()),
    };
  }
  async isBasicTask(input: { taskId: string; creatorId: string }) {
    const t = await this.loadTask(input.taskId);
    return (
      t.creatorId === input.creatorId &&
      t.collectDetails === true &&
      t.basicOnly === true
    );
  }
  async matchesSelectedTask(input: {
    taskId: string;
    creatorId: string;
    noteIds: string[];
    basicOnly?: boolean;
  }) {
    const task = await this.loadTask(input.taskId);
    return (
      task.creatorId === input.creatorId &&
      task.collectDetails === true &&
      task.reuseCompleteCache === true &&
      (input.basicOnly === undefined || task.basicOnly === input.basicOnly) &&
      task.collectionScope === 'selected' &&
      Array.isArray(task.selectedIds) &&
      JSON.stringify([...task.selectedIds].sort()) ===
        JSON.stringify([...input.noteIds].sort())
    );
  }
  private confirmedLocalPartial(task: Task): boolean {
    const failed = task.noteIds.filter((id) => task.items[id] === 'failed');
    return (
      task.state === 'partial' &&
      task.code === 'XHS_LOCAL_PRE_DISPATCH_FAILED' &&
      task.remaining === 0 &&
      failed.length === task.failed &&
      failed.length > 0 &&
      !task.sourceActive &&
      !task.sourceUnknowns?.length &&
      failed.every(
        (id) =>
          task.sourceFailures?.[id]?.code === 'XHS_LOCAL_PRE_DISPATCH_FAILED' &&
          task.sourceFailures[id].dispatched === false,
      ) &&
      task.noteIds.every((id) =>
        ['completed', 'failed'].includes(task.items[id]),
      )
    );
  }
  async confirmedSelection(input: {
    taskId: string;
    creatorId: string;
    noteIds: string[];
    basicOnly?: boolean;
    allowLocalPartial?: boolean;
  }) {
    await this.reconcile(input.taskId);
    if (
      this.uncertain.has(input.taskId) ||
      !(await this.matchesSelectedTask(input))
    )
      return reject('XHS_TASK_RECEIPT_UNCERTAIN');
    const task = await this.loadTask(input.taskId);
    const partial =
      input.allowLocalPartial === true && this.confirmedLocalPartial(task);
    if (
      (task.state !== 'completed' && !partial) ||
      task.collectionStage !== 'details' ||
      !input.noteIds.every(
        (id) =>
          task.items[id] === 'completed' ||
          (partial && task.items[id] === 'failed'),
      )
    )
      return reject('XHS_LIST_INCOMPLETE');
    return [...input.noteIds];
  }
  /** Exact membership of a positively checkpointed directory, including pre-existing notes. */
  async confirmedDirectory(input: {
    taskId: string;
    allowLocalPartial?: boolean;
  }) {
    await this.reconcile(input.taskId);
    if (this.uncertain.has(input.taskId))
      return reject('XHS_TASK_RECEIPT_UNCERTAIN');
    const task = await this.loadTask(input.taskId);
    if (
      (task.state !== 'completed' &&
        !(
          input.allowLocalPartial === true && this.confirmedLocalPartial(task)
        )) ||
      !task.listFinished ||
      !Array.isArray(task.listedIds)
    )
      return reject('XHS_LIST_INCOMPLETE');
    return [...task.listedIds];
  }
  /** Confirmed native full-archive saves, independently of an optional interaction companion. */
  async confirmedLocalArchives(input: { taskId: string }) {
    await this.reconcile(input.taskId);
    if (this.uncertain.has(input.taskId))
      return reject('XHS_TASK_RECEIPT_UNCERTAIN');
    const task = await this.loadTask(input.taskId);
    return Object.entries(task.localArchives ?? {})
      .filter(
        ([id, receipt]) =>
          ['completed', 'skipped'].includes(task.items[id]) &&
          Number.isSafeInteger(receipt.savedAt) &&
          receipt.savedAt > 0,
      )
      .map(([noteId, receipt]) => ({
        noteId,
        ...receipt,
        ...(task.detailMetrics?.[noteId]
          ? { metricsCollectedAt: task.detailMetrics[noteId] }
          : {}),
      }));
  }
  /** Durable positive saver receipts only; cache completeness and video skips are not evidence. */
  async confirmedLocalSaves(input: { taskId: string }) {
    await this.reconcile(input.taskId);
    if (this.uncertain.has(input.taskId))
      return reject('XHS_TASK_RECEIPT_UNCERTAIN');
    const task = await this.loadTask(input.taskId);
    return Object.entries(task.localReceipts ?? {})
      .filter(
        ([id, receipt]) =>
          ['completed', 'skipped'].includes(task.items[id]) &&
          Number.isSafeInteger(receipt.savedAt) &&
          receipt.savedAt > 0 &&
          ['new', 'retained', 'conflict-version'].includes(
            receipt.supplementStatus,
          ),
      )
      .map(([noteId, receipt]) => ({ noteId, ...receipt }));
  }
  private view(t: Task): XhsSubscriptionTask {
    const uncertain = this.uncertain.has(t.taskId);
    // Only a durable, settled receipt can close an old all-finished checkpoint.
    // Counter equality alone is not proof: every selected item must be recorded.
    const reconciledComplete =
      !uncertain &&
      !this.pending.has(t.taskId) &&
      t.state === 'blocked' &&
      t.code === 'XHS_TASK_RECEIPT_UNCERTAIN' &&
      finishedDownload(t);
    const state = uncertain
      ? 'blocked'
      : reconciledComplete
        ? 'completed'
        : t.state;
    const mediaEntries = Object.values(t.mediaManifests ?? {});
    const mediaSummary = mediaEntries.length
      ? {
          manifestNotes: mediaEntries.filter((entry) => !!entry.manifest)
            .length,
          declaredImages: 0,
          recordedSavedImages: 0,
          pendingImages: 0,
          needsReviewNotes: 0,
          blockedNotes: 0,
          needsDetailRefreshNotes: 0,
        }
      : undefined;
    if (mediaSummary)
      for (const entry of mediaEntries) {
        if (entry.state === 'needs-review') mediaSummary.needsReviewNotes++;
        const manifest = entry.manifest;
        if (!manifest) {
          mediaSummary.needsDetailRefreshNotes++;
          continue;
        }
        mediaSummary.declaredImages += manifest.images.length;
        let refresh = false,
          blocked = false,
          itemReview = false;
        for (const image of manifest.images) {
          const item = entry.items?.[String(image.ordinal)];
          if (item?.state === 'saved') mediaSummary.recordedSavedImages++;
          else {
            mediaSummary.pendingImages++;
            if (item?.state === 'review') itemReview = true;
            else if (
              ['started', 'unknown', 'restricted'].includes(item?.state ?? '')
            )
              blocked = true;
            else if (
              !image.resourceKey ||
              !this.source?.getTransientMediaUrl?.(
                manifest.authorId,
                manifest.noteId,
                manifest.version,
                image.resourceKey,
              )
            )
              refresh = true;
          }
        }
        if (itemReview && entry.state !== 'needs-review')
          mediaSummary.needsReviewNotes++;
        if (blocked) mediaSummary.blockedNotes++;
        else if (refresh) mediaSummary.needsDetailRefreshNotes++;
      }
    return {
      taskId: t.taskId,
      creatorId: t.creatorId,
      kind: t.kind,
      collectionStage: t.collectionStage,
      collectionScope: t.collectionScope,
      collectionMode: t.collectDetails
        ? t.metadataOnly
          ? 'metadata'
          : t.basicOnly
            ? 'basic'
            : 'full'
        : undefined,
      state,
      total: t.total,
      completed: t.completed,
      skipped: t.skipped,
      failed: t.failed,
      remaining: t.remaining,
      ...(t.kind === 'list'
        ? { pagesScanned: t.cursorHistory?.length ?? 0 }
        : {}),
      snapshotsSaved: t.snapshotsSaved,
      mediaSummary,
      commentSummary: t.commentSummary,
      commentCollection: t.commentCollection,
      archiveConflicts: (t as any).scheduledArchive
        ? Object.values((t as any).scheduledArchive).filter(
            (entry: any) => entry?.state === 'conflict',
          ).length
        : undefined,
      // Keep private receipt history, but never label a reconciled public
      // checkpoint as still uncertain: the UI correctly fences that code.
      code: uncertain
        ? 'XHS_TASK_RECEIPT_UNCERTAIN'
        : reconciledComplete
          ? undefined
          : t.code === 'XHS_TASK_RECEIPT_UNCERTAIN'
            ? 'XHS_TASK_CHECKPOINT_RECONCILED'
            : t.code,
      message: uncertain
        ? '任务回执尚未核实；未重放任何动作，请重新读取状态。'
        : reconciledComplete
          ? '处理完成'
          : historyReviewMessage(t),
      resumedFromTaskId: t.resumedFromTaskId,
      supersededByTaskId: t.supersededByTaskId,
      settling: this.pending.has(t.taskId),
      resumable:
        !t.knownResponseAuthReviews &&
        !uncertain &&
        !t.sourceActive &&
        !t.sourceUnknowns?.length &&
        t.code !== 'XHS_DETAIL_OUTCOME_UNKNOWN' &&
        !t.supersededByTaskId &&
        !this.pending.has(t.taskId) &&
        (t.kind === 'list' || t.total > t.completed + t.skipped) &&
        ['cancelled', 'blocked', 'partial', 'failed'].includes(state),
    };
  }
  private async reconcile(taskId: string) {
    if (!this.uncertain.has(taskId) || this.pending.has(taskId)) return;
    const current = this.reconciling.get(taskId);
    if (current) return current;
    const work = (async () => {
      const snapshot = this.uncertain.get(taskId)!;
      try {
        const durable = await this.loadTask(taskId);
        if (durable.supersededByTaskId) {
          this.uncertain.delete(taskId);
          return;
        }
        if (JSON.stringify(durable) === JSON.stringify(snapshot)) {
          this.uncertain.delete(taskId);
          return;
        }
        if (ahead(durable, snapshot)) Object.assign(snapshot, durable);
      } catch {
        /* Receipt may not have been inserted; repair only local state. */
      }
      snapshot.state = 'blocked';
      snapshot.code = 'XHS_TASK_RECEIPT_UNCERTAIN';
      snapshot.message = '已核对本地检查点；请明确续跑，系统不会自动重放。';
      try {
        await this.persist(snapshot);
      } catch {
        /* retain the creator barrier */
      }
    })();
    this.reconciling.set(taskId, work);
    try {
      await work;
    } finally {
      this.reconciling.delete(taskId);
    }
  }
  async recentTasks(
    input: { creatorId?: string; limit?: number } = {},
  ): Promise<{ items: XhsSubscriptionTask[] }> {
    const limit = input.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 20)
      return reject('XHS_TASK_LIMIT_INVALID');
    for (const t of [...this.uncertain.values()])
      if (!input.creatorId || t.creatorId === input.creatorId)
        await this.reconcile(t.taskId);
    const creatorClause = input.creatorId
      ? Prisma.sql`AND t.creator_id=${input.creatorId}`
      : Prisma.empty;
    const rows = await this.db.$queryRaw<Array<{ document: string }>>(
      Prisma.sql`SELECT t.document FROM xhs_subscription_tasks t JOIN xhs_creators c ON c.id=t.creator_id WHERE t.state IN ('queued','running','blocked','partial','cancelled','failed') ${creatorClause} AND json_extract(t.document,'$.supersededByTaskId') IS NULL ORDER BY CASE WHEN t.state IN ('queued','running') THEN 0 ELSE 1 END,t.updated_at DESC,t.id DESC LIMIT ${limit}`,
    );
    // A receipt barrier must remain discoverable even when older recoverable
    // tasks fill the requested page. Never expose its private checkpoint.
    const tasks = new Map<string, Task>();
    for (const t of this.uncertain.values())
      if (
        (!input.creatorId || t.creatorId === input.creatorId) &&
        !t.supersededByTaskId
      )
        tasks.set(t.taskId, t);
    for (const row of rows) {
      const t = JSON.parse(row.document) as Task;
      if (!tasks.has(t.taskId)) tasks.set(t.taskId, t);
    }
    return {
      items: (
        await visibleHistory(
          'xiaohongshu',
          'xhs-task',
          [...tasks.values()],
          (t) => t.taskId,
          await taskDatabaseFor(this.db),
        )
      )
        .slice(0, limit)
        .map((t) => this.view(t)),
    };
  }
  async resumeTask(
    input: { taskId: string; pickToken?: string },
    startAfter?: Promise<boolean>,
  ) {
    await this.readyForMutation();
    await assertBatchOperationNotCancelled(this.db, input.taskId);
    if (this.pending.has(input.taskId)) return reject('XHS_TASK_SETTLING');
    await this.reconcile(input.taskId);
    if (this.uncertain.has(input.taskId))
      return reject('XHS_TASK_RECEIPT_UNCERTAIN');
    const previous = await this.loadTask(input.taskId);
    if (previous.knownResponseAuthReviews)
      return reject('XHS_TASK_NOT_RESUMABLE');
    if (previous.supersededByTaskId) return reject('XHS_TASK_SUPERSEDED');
    if (
      previous.kind === 'download' &&
      previous.total <= previous.completed + previous.skipped
    )
      return reject('XHS_TASK_NOT_RESUMABLE');
    if (!['cancelled', 'blocked', 'partial', 'failed'].includes(previous.state))
      return reject('XHS_TASK_NOT_RESUMABLE');
    await this.creator(previous.creatorId);
    let directory: string | undefined;
    if (previous.kind === 'download') {
      if (!this.reserve || !this.save || !previous.directory)
        return reject('XHS_LOCAL_SAVE_UNAVAILABLE');
      directory = await this.reserve(input.pickToken);
      if (directory !== previous.directory)
        return reject('XHS_RESUME_DIRECTORY_CHANGED');
    }
    // Access contexts live in memory. Re-enumerate the directory after an
    // explicit resume, but preserve proven completed details and never replay
    // them. Existing unknown-source fences still gate each request.
    const checkpoint: Task = previous.collectDetails
      ? {
          ...previous,
          collectionStage: 'listing',
          cursor: null,
          cursorHistory: [],
          listedIds: [],
          listFinished: false,
          selectionComplete: false,
          noteIds: [],
          total: 0,
          completed: 0,
          skipped: 0,
          failed: 0,
          remaining: 0,
          items: {},
          cacheResults: {
            ...previous.cacheResults,
            ...Object.fromEntries(
              Object.entries(previous.items).filter(
                ([, state]) => state === 'completed',
              ),
            ),
          } as Record<string, 'completed'>,
        }
      : previous;
    return this.enqueue(
      previous.kind,
      previous.creatorId,
      checkpoint.noteIds,
      directory,
      checkpoint,
      undefined,
      false,
      undefined,
      undefined,
      startAfter,
    );
  }
  async cancelTask(input: { taskId: string }) {
    await this.readyForMutation();
    const t = this.pending.get(input.taskId);
    if (t && active(t)) {
      t.state = 'cancelled';
      this.controllers.get(t.taskId)?.abort();
      t.message = '已取消；当前原子保存结束后停止。';
      await this.persist(t);
    }
    return this.task(input);
  }
  /** One durable author-context attempt per scheduled round or explicit refresh task. */
  private async prepareScheduledContext(t: Task, authorId: string) {
    if (
      !this.source?.hasAuthorContext ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(authorId)
    )
      return reject('XHS_ACCESS_CONTEXT_UNAVAILABLE');
    const ready = this.source.hasAuthorContext(authorId);
    const marker = await this.write(8192, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ state: string; document: string }>
      >`SELECT state,document FROM xhs_subscription_tasks WHERE id=${t.taskId} AND creator_id=${t.creatorId}`;
      if (rows.length !== 1 || rows[0].state !== 'running')
        return reject('XHS_TASK_STATE_CHANGED');
      const saved = JSON.parse(rows[0].document) as Task;
      const scheduled = t.schedule?.phase === 'basic';
      if (
        saved.taskId !== t.taskId ||
        saved.creatorId !== t.creatorId ||
        (scheduled
          ? saved.schedule?.phase !== 'basic' ||
            saved.schedule.round !== t.schedule?.round ||
            scheduledTaskId(saved.schedule.round, t.creatorId, 'basic') !==
              t.taskId
          : !!saved.schedule ||
            saved.kind !== 'list' ||
            !saved.collectDetails ||
            !!saved.reuseCompleteCache)
      )
        return reject('XHS_SCHEDULE_BINDING_MISMATCH');
      const old = saved.scheduledContext;
      if (
        old &&
        (old.authorId !== authorId ||
          old.used !== 1 ||
          !['started', 'confirmed'].includes(old.state))
      )
        return reject('XHS_SCHEDULE_BINDING_MISMATCH');
      if (old?.state === 'started' || (old && !ready))
        return reject('XHS_ACCESS_CONTEXT_UNAVAILABLE');
      if (old?.state === 'confirmed') return old;
      const next = { authorId, used: 1 as const, state: 'started' as const };
      saved.scheduledContext = next;
      if (
        (await tx.$executeRaw`UPDATE xhs_subscription_tasks SET document=${JSON.stringify(saved)},updated_at=${BigInt(Date.now())} WHERE id=${t.taskId} AND state='running' AND document=${rows[0].document}`) !==
        1
      )
        return reject('XHS_TASK_STATE_CHANGED');
      return next;
    });
    if (marker) t.scheduledContext = marker;
    if (marker?.state === 'confirmed') return;
    const result = await this.source.resolve(
      `https://www.xiaohongshu.com/user/profile/${authorId}`,
    );
    if (
      result.inputKind !== 'profile' ||
      result.author?.id !== authorId ||
      !this.source.hasAuthorContext(authorId)
    )
      return reject('XHS_AUTHOR_MISMATCH');
    await this.write(8192, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ state: string; document: string }>
      >`SELECT state,document FROM xhs_subscription_tasks WHERE id=${t.taskId} AND creator_id=${t.creatorId}`;
      if (rows.length !== 1 || rows[0].state !== 'running')
        return reject('XHS_TASK_STATE_CHANGED');
      const saved = JSON.parse(rows[0].document) as Task;
      if (
        saved.schedule?.round !== t.schedule?.round ||
        saved.taskId !== t.taskId ||
        saved.creatorId !== t.creatorId ||
        saved.scheduledContext?.state !== 'started' ||
        saved.scheduledContext.authorId !== authorId ||
        saved.scheduledContext.used !== 1
      )
        return reject('XHS_SCHEDULE_BINDING_MISMATCH');
      saved.scheduledContext = { authorId, used: 1, state: 'confirmed' };
      if (
        (await tx.$executeRaw`UPDATE xhs_subscription_tasks SET document=${JSON.stringify(saved)},updated_at=${BigInt(Date.now())} WHERE id=${t.taskId} AND state='running' AND document=${rows[0].document}`) !==
        1
      )
        return reject('XHS_TASK_STATE_CHANGED');
      const avatar = safeXhsAvatarUrl(result.author.avatarUrl);
      if (avatar)
        await tx.$executeRaw`INSERT INTO xhs_metric_snapshots(owner_kind,owner_id,document) SELECT 'creator-avatar',id,${JSON.stringify({ avatarUrl: avatar })} FROM xhs_creators WHERE id=${t.creatorId} AND enabled=1 AND external_author_id=${authorId} ON CONFLICT(owner_kind,owner_id) DO UPDATE SET document=excluded.document`;
      await saveXhsMetrics(tx, 'creator', t.creatorId, result.author.metrics);
      t.scheduledContext = saved.scheduledContext;
    });
  }
  private async run(t: Task, directory?: string) {
    try {
      return await withChannelExecution(
        'xiaohongshu',
        () => this.runOwned(t, directory),
        { kind: 'xhs-task', id: t.taskId },
        await taskDatabaseFor(this.db),
      );
    } catch (error) {
      // A lane rejection happens before runTask and must not leave an in-memory
      // source owner forever. The durable checkpoint stays intact and isolated.
      if (error instanceof Error && /^CHANNEL_/.test(error.message))
        this.pending.delete(t.taskId);
      throw error;
    }
  }
  private async runOwned(t: Task, directory?: string) {
    return this.source?.withTaskScope
      ? this.source.withTaskScope(
          { taskId: t.taskId, creatorId: t.creatorId },
          () => this.runTask(t, directory),
        )
      : this.runTask(t, directory);
  }
  private async ensureMetadataProfile(t: Task, creator: XhsCreator) {
    if (t.profileChecked || !creator.externalAuthorId || !this.source?.resolve)
      return;
    const snapshots = await this.db.$queryRaw<
      Array<{ owner_kind: string; document: string }>
    >`SELECT owner_kind,document FROM xhs_metric_snapshots WHERE owner_id=${creator.id} AND owner_kind IN ('creator','creator-avatar')`;
    let hasAvatar = false;
    let hasFans = false;
    for (const row of snapshots) {
      try {
        const doc = JSON.parse(row.document);
        if (
          row.owner_kind === 'creator-avatar' &&
          safeXhsAvatarUrl(doc?.avatarUrl)
        )
          hasAvatar = true;
        if (
          row.owner_kind === 'creator' &&
          Number.isSafeInteger(doc?.values?.fans) &&
          doc.values.fans >= 0
        )
          hasFans = true;
      } catch {
        /* refresh incomplete snapshot */
      }
    }
    const hasContext = this.source.hasAuthorContext
      ? this.source.hasAuthorContext(creator.externalAuthorId)
      : true;
    if (hasAvatar && hasFans && hasContext) {
      t.profileChecked = true;
      return;
    }
    try {
      const resolved = await this.source.resolve(
        `https://www.xiaohongshu.com/user/profile/${creator.externalAuthorId}`,
      );
      if (!active(t)) return;
      if (
        resolved.inputKind === 'profile' &&
        resolved.author?.id === creator.externalAuthorId
      ) {
        const name = resolved.author.name?.trim();
        const avatar = safeXhsAvatarUrl(resolved.author.avatarUrl);
        await this.write(8192, async (tx) => {
          const current = await tx.xhsCreator.findUnique({
            where: { id: creator.id },
          });
          if (
            !current?.enabled ||
            current.externalAuthorId !== creator.externalAuthorId
          )
            return reject('XHS_SUBSCRIPTION_CHANGED');
          if (name && name.length <= 120 && name !== current.displayName) {
            await tx.xhsCreator.update({
              where: { id: creator.id },
              data: { displayName: name },
            });
          }
          if (avatar) {
            await tx.$executeRaw`INSERT INTO xhs_metric_snapshots(owner_kind,owner_id,document) SELECT 'creator-avatar',id,${JSON.stringify({ avatarUrl: avatar })} FROM xhs_creators WHERE id=${creator.id} AND enabled=1 AND external_author_id=${creator.externalAuthorId} ON CONFLICT(owner_kind,owner_id) DO UPDATE SET document=excluded.document`;
          }
          await saveXhsMetrics(
            tx,
            'creator',
            creator.id,
            resolved.author.metrics,
          );
        });
      }
      t.profileChecked = true;
    } catch (error) {
      if (isGlobalXhsStopError(error, this.source) || !hasContext) throw error;
      t.profileChecked = true;
    }
  }
  private async runTask(t: Task, directory?: string) {
    this.source?.resetTaskDiagnostic?.();
    if (!active(t)) {
      this.pending.delete(t.taskId);
      return;
    }
    try {
      this.controllers.set(t.taskId, new AbortController());
      const creator = await this.creator(t.creatorId);
      if (!active(t)) return;
      t.state = 'running';
      t.message = t.metadataOnly ? '正在同步博主资料与笔记元数据' : '处理中';
      await this.persist(t);
      if (t.schedule?.phase === 'media') {
        await this.runScheduledMedia(t, creator);
        return;
      }
      const fullExclusions = await fullHistoryExcludedNoteIds(
        this.db,
        t.creatorId,
      );
      if (fullExclusions)
        t.historyExcludedIds = [
          ...new Set([...(t.historyExcludedIds ?? []), ...fullExclusions]),
        ];
      if (
        !fullHistoryContext.getStore() &&
        !t.schedule &&
        t.metadataOnly &&
        t.kind === 'list' &&
        t.collectionStage !== 'details'
      ) {
        await this.ensureMetadataProfile(t, creator);
        if (!active(t)) return;
      }
      if (
        !fullHistoryContext.getStore() &&
        !t.schedule &&
        t.collectDetails &&
        !t.reuseCompleteCache
      ) {
        const history = await readHistoryHandoffs(this.db);
        t.historyExcludedIds = history.excludedByCreator[t.creatorId] ?? [];
        await this.prepareScheduledContext(t, creator.externalAuthorId!);
      }
      if (
        fullHistoryContext.getStore() &&
        t.collectDetails &&
        !t.reuseCompleteCache
      )
        await this.prepareScheduledContext(t, creator.externalAuthorId!);
      // List-only batches need the same once-per-round, durable profile reparse
      // after restart/expiry. It remains inside the admitted task/source scope.
      if (t.schedule?.phase === 'basic')
        await this.prepareScheduledContext(t, creator.externalAuthorId!);
      if (t.kind === 'list' && t.collectionStage !== 'details') {
        await this.updateList(t, creator);
        if (
          active(t) &&
          t.collectDetails &&
          (t.listFinished || t.selectionComplete)
        ) {
          t.collectionStage = 'details';
          const discovered = t.listedIds ?? [];
          t.noteIds = t.incrementalOnly
            ? [...new Set(t.newlyAddedIds ?? [])]
                .filter((id) => discovered.includes(id))
                .slice(0, 100)
            : t.collectionScope === 'recent'
              ? discovered.slice(0, 30)
              : t.collectionScope === 'selected'
                ? discovered.filter((id) => t.selectedIds?.includes(id))
                : [...discovered];
          if (
            (t.schedule?.phase === 'basic' || Boolean(t.batchId)) &&
            t.historyExcludedIds?.length
          )
            t.noteIds = t.noteIds.filter(
              (id) => !t.historyExcludedIds!.includes(id),
            );
          if (
            t.collectionScope === 'selected' &&
            t.noteIds.length !== t.selectedIds?.length
          )
            return reject('XHS_SELECTION_CHANGED');
          t.items = Object.fromEntries(
            t.noteIds
              .filter((id) => t.cacheResults?.[id] === 'completed')
              .map((id) => [id, 'completed' as const]),
          );
          t.total = t.noteIds.length;
          t.completed = Object.keys(t.items).length;
          t.skipped = t.failed = 0;
          t.remaining = t.total - t.completed;
          await this.write(
            Buffer.byteLength(JSON.stringify(t)) + 4096,
            async (tx) => {
              await this.persistIn(tx, t);
              await this.source?.checkpointWholeDirectory?.(
                tx,
                t.taskId,
                t.creatorId,
                t.noteIds,
              );
            },
          );
        }
      }
      if (t.kind === 'download' || t.collectionStage === 'details') {
        let dirtySkipped = false;
        const flushSkipped = async () => {
          if (!dirtySkipped) return;
          dirtySkipped = false;
          await this.persist(t);
        };
        for (const id of t.noteIds) {
          if (!active(t)) {
            await flushSkipped();
            break;
          }
          if (t.items[id] === 'completed' || t.items[id] === 'skipped')
            continue;
          if (
            !t.schedule &&
            (t.historyExcludedIds?.includes(id) ||
              (await fullHistoryNoteExcluded(this.db, t.creatorId, id)))
          ) {
            await flushSkipped();
            t.failed++;
            t.items[id] = 'failed';
            t.basicResults = { ...t.basicResults, [id]: 'missing' };
            t.code = 'XHS_SOURCE_HISTORY_REVIEW_REQUIRED';
            t.remaining = t.total - t.completed - t.skipped - t.failed;
            await this.persist(t);
            continue;
          }
          this.source?.resetTaskDiagnostic?.();
          let failurePhase: 'detail' | 'local' = 'local';
          try {
            await this.creator(t.creatorId);
            const old = await this.db.xhsNote.findFirst({
              where: { id, creatorId: creator.id },
            });
            if (!old) return reject('XHS_SELECTION_CHANGED');
            // Preserve the original unknown dispatch; a terminal task alone is
            // not sufficient while its worker is still present in this process.
            if (t.collectDetails) {
              const tuple = JSON.parse(id);
              if (
                !Array.isArray(tuple) ||
                tuple[0] !== 'xiaohongshu' ||
                tuple[1] !== 'note' ||
                typeof tuple[2] !== 'string'
              )
                return reject('XHS_NOTE_ID_INVALID');
              const prior = await terminalStartedDetail(
                this.db,
                creator.id,
                tuple[2],
              );
              if (
                prior &&
                !this.pending.has(prior) &&
                !this.uncertain.has(prior)
              ) {
                await flushSkipped();
                t.failed++;
                t.items[id] = 'failed';
                if (t.basicOnly)
                  t.basicResults = { ...t.basicResults, [id]: 'missing' };
                t.sourceFailures = {
                  ...t.sourceFailures,
                  [id]: {
                    phase: 'detail',
                    code: 'XHS_DETAIL_OUTCOME_UNKNOWN',
                    dispatched: false,
                    fenceReason: 'prior-started',
                  },
                };
                t.remaining = t.total - t.completed - t.skipped - t.failed;
                await this.persist(t);
                continue;
              }
            }
            if (
              t.basicOnly &&
              t.reuseCompleteCache &&
              old.publishTime > 0 &&
              (t.metadataOnly || old.contentHtml)
            ) {
              let reusable = false;
              try {
                if (!t.metadataOnly) verifiedDownloadBody(old.contentHtml!);
                if (old.kind !== 'video' && old.kind !== 'image-text')
                  throw Error('incomplete');
                const snapshots = await this.db.$queryRaw<
                  Array<{ document: string }>
                >`SELECT document FROM xhs_metric_snapshots WHERE owner_kind='note' AND owner_id=${id}`;
                const snapshot =
                  snapshots.length === 1
                    ? JSON.parse(snapshots[0].document)
                    : null;
                reusable = isCompleteNoteMetricSnapshot(snapshot);
              } catch {
                /* incomplete evidence must be refreshed */
              }
              if (reusable) {
                t.basicResults = { ...t.basicResults, [id]: 'complete' };
                t.items[id] = 'completed';
                t.completed++;
                t.remaining = t.total - t.completed - t.skipped - t.failed;
                dirtySkipped = true;
                if (t.completed % 25 === 0 || t.remaining === 0)
                  await flushSkipped();
                continue;
              }
            }
            await flushSkipped();
            if (t.basicOnly && t.collectDetails) {
              if (
                !this.source?.basicDetail &&
                !this.source?.basicDetailWithMedia
              )
                return reject('XHS_SOURCE_UNCONFIGURED');
              const tuple = JSON.parse(id);
              if (
                !Array.isArray(tuple) ||
                tuple[0] !== 'xiaohongshu' ||
                tuple[1] !== 'note' ||
                typeof tuple[2] !== 'string'
              )
                return reject('XHS_NOTE_ID_INVALID');
              if (
                await hasTaskDetailLocalReview(this.db, creator.id, tuple[2])
              ) {
                t.failed++;
                t.items[id] = 'failed';
                t.basicResults = { ...t.basicResults, [id]: 'missing' };
                t.code = 'XHS_LOCAL_PRE_DISPATCH_FAILED';
                t.sourceFailures = {
                  ...t.sourceFailures,
                  [id]: {
                    phase: 'detail',
                    code: 'XHS_LOCAL_PRE_DISPATCH_FAILED',
                    dispatched: false,
                  },
                };
                t.remaining = t.total - t.completed - t.skipped - t.failed;
                await this.persist(t);
                continue;
              }
              if (await hasTaskDetailUnknown(this.db, creator.id, tuple[2])) {
                t.failed++;
                t.items[id] = 'failed';
                t.basicResults = { ...t.basicResults, [id]: 'missing' };
                t.sourceFailures = {
                  ...t.sourceFailures,
                  [id]: {
                    phase: 'detail',
                    code: 'XHS_DETAIL_OUTCOME_UNKNOWN',
                    dispatched: false,
                  },
                };
                t.remaining = t.total - t.completed - t.skipped - t.failed;
                await this.persist(t);
                continue;
              }
              failurePhase = 'detail';
              await this.withSourceCheckpoint(
                'detail',
                creator.externalAuthorId!,
                tuple[2],
                async () => {
                  let projection: Awaited<
                    ReturnType<
                      NonNullable<XhsSubscriptionSource['basicDetailWithMedia']>
                    >
                  >;
                  try {
                    projection =
                      t.metadataOnly && this.source!.basicDetail
                        ? {
                            basic: await this.source!.basicDetail(
                              creator.externalAuthorId!,
                              tuple[2],
                              this.controllers.get(t.taskId)?.signal,
                            ),
                            media: null,
                          }
                        : this.source!.basicDetailWithMedia
                          ? await this.source!.basicDetailWithMedia(
                              creator.externalAuthorId!,
                              tuple[2],
                              this.controllers.get(t.taskId)?.signal,
                            )
                          : {
                              basic: await this.source!.basicDetail!(
                                creator.externalAuthorId!,
                                tuple[2],
                                this.controllers.get(t.taskId)?.signal,
                              ),
                              media: null,
                            };
                  } catch (error) {
                    if (
                      !(error instanceof XhsSourceParseError) ||
                      error.code !== 'XHS_DETAIL_PARSE_FAILED' ||
                      !active(t)
                    )
                      throw error;
                    const failed = {
                      ...t,
                      failed: t.failed + 1,
                      items: { ...t.items, [id]: 'failed' as const },
                      basicResults: {
                        ...t.basicResults,
                        [id]: 'missing' as const,
                      },
                      code: error.code,
                      remaining:
                        t.total - t.completed - t.skipped - t.failed - 1,
                    };
                    // A confirmed response and its incomplete receipt settle the
                    // existing whole-source fence in the same transaction.
                    await this.write(
                      Buffer.byteLength(JSON.stringify(failed)) + 4096,
                      async (tx) => {
                        await this.persistIn(tx, failed);
                        await this.source?.checkpointWholeSource?.(
                          tx,
                          undefined,
                          { code: 'XHS_DETAIL_PARSE_FAILED', taskId: t.taskId },
                        );
                      },
                    );
                    Object.assign(t, failed);
                    return;
                  }
                  const note = projection.basic,
                    rawManifest = projection.media?.manifest;
                  let manifest: XhsMediaManifest | undefined;
                  if (
                    rawManifest &&
                    rawManifest.authorId === creator.externalAuthorId &&
                    rawManifest.noteId === tuple[2] &&
                    Array.isArray(rawManifest.images) &&
                    rawManifest.images.length <= 60 &&
                    rawManifest.images.every(
                      (image, i) =>
                        image?.ordinal === i + 1 &&
                        (image.resourceKey === null ||
                          /^[a-f0-9]{64}$/.test(image.resourceKey)),
                    )
                  ) {
                    const images = rawManifest.images.map((image) => ({
                      ordinal: image.ordinal,
                      resourceKey: image.resourceKey,
                    }));
                    const version = createHash('sha256')
                      .update(
                        JSON.stringify([
                          rawManifest.authorId,
                          rawManifest.noteId,
                          images,
                        ]),
                      )
                      .digest('hex');
                    if (version === rawManifest.version)
                      manifest = {
                        authorId: rawManifest.authorId,
                        noteId: rawManifest.noteId,
                        version,
                        images,
                      };
                  }
                  const mediaReceipt: NonNullable<
                    Task['mediaManifests']
                  >[string] = manifest
                    ? {
                        state:
                          note.kind === 'video' ||
                          manifest.images.some((image) => !image.resourceKey)
                            ? 'needs-review'
                            : manifest.images.length
                              ? 'pending'
                              : 'none',
                        manifest,
                      }
                    : {
                        state: 'needs-review',
                        code: 'XHS_MEDIA_MANIFEST_UNAVAILABLE',
                      };
                  if (!active(t)) return;
                  if (
                    note.noteId !== tuple[2] ||
                    note.authorId !== creator.externalAuthorId ||
                    (old.kind && old.kind !== note.kind)
                  )
                    return reject('XHS_DETAIL_INCOMPLETE');
                  let basicResult: 'complete' | 'missing' =
                    note.publishedAt !== null &&
                    ['likes', 'collects', 'shares', 'comments'].every(
                      (k) =>
                        Number.isSafeInteger(note.metrics.values[k]) &&
                        (note.metrics.values[k] as number) >= 0,
                    )
                      ? 'complete'
                      : 'missing';
                  const html =
                    !t.metadataOnly && note.text?.trim()
                      ? verifiedDownloadBody(
                          '<div id="js_content">' +
                            note.text
                              .split('\n')
                              .map((p) => '<p>' + esc(p) + '</p>')
                              .join('') +
                            '</div>',
                        )
                      : undefined;
                  if (!t.metadataOnly && !html) basicResult = 'missing';
                  let imageCheck:
                    | { count: number; otherwiseComplete: boolean }
                    | undefined;
                  await this.write(
                    Buffer.byteLength(html ?? '') + 8192,
                    async (tx) => {
                      const currentCreator = await tx.xhsCreator.findUnique({
                        where: { id: creator.id },
                      });
                      if (
                        !currentCreator?.enabled ||
                        currentCreator.externalAuthorId !==
                          creator.externalAuthorId
                      )
                        return reject('XHS_SUBSCRIPTION_CHANGED');
                      const current = await tx.xhsNote.findFirst({
                        where: { id, creatorId: creator.id },
                      });
                      if (!current || !active(t))
                        return reject('XHS_TASK_CANCELLED');
                      let refreshedHtml: string | undefined;
                      if (!t.metadataOnly && html && !current.contentHtml)
                        refreshedHtml = html;
                      else if (!t.metadataOnly && html && current.contentHtml) {
                        try {
                          verifiedDownloadBody(current.contentHtml);
                          const oldBody = loadHtml(current.contentHtml);
                          if (!oldBody('img').length) refreshedHtml = html;
                          else {
                            // Keep previously verified inline media and its markers while
                            // refreshing the text. Until the current manifest is fully
                            // reconciled these older images remain explicitly incomplete.
                            const priorImages = oldBody('img')
                              .toArray()
                              .map((node) => {
                                const src = oldBody(node).attr('src') ?? '';
                                const marker =
                                  oldBody(node).attr('data-xhs-media') ?? '';
                                return `<img${/^[a-f0-9]{64}:[1-9][0-9]?$/.test(marker) ? ` data-xhs-media="${marker}"` : ''} src="${esc(src)}">`;
                              })
                              .join('');
                            const merged = html.replace(
                              /<\/div>\s*$/i,
                              priorImages + '</div>',
                            );
                            verifiedDownloadBody(merged);
                            refreshedHtml = merged;
                            imageCheck = {
                              count: oldBody('img').length,
                              otherwiseComplete: basicResult === 'complete',
                            };
                            basicResult = 'missing';
                          }
                        } catch {
                          basicResult = 'missing';
                        }
                      }
                      await tx.xhsNote.update({
                        where: { id },
                        data: {
                          ...(note.title !== null ? { title: note.title } : {}),
                          ...(note.publishedAt !== null
                            ? { publishTime: note.publishedAt }
                            : {}),
                          ...(refreshedHtml
                            ? { contentHtml: refreshedHtml }
                            : {}),
                        },
                      });
                      await saveXhsMetrics(tx, 'note', id, note.metrics);
                      const metadataSynced = t.basicOnly
                        ? (t.metadataSynced ?? 0) + 1
                        : t.metadataSynced;
                      await this.persistIn(tx, {
                        ...t,
                        ...(t.basicOnly ? { metadataSynced } : {}),
                        ...(t.metadataOnly
                          ? {}
                          : {
                              mediaManifests: {
                                ...t.mediaManifests,
                                [id]: mediaReceipt,
                              },
                            }),
                        ...(imageCheck
                          ? {
                              basicImageChecks: {
                                ...t.basicImageChecks,
                                [id]: imageCheck,
                              },
                            }
                          : {}),
                        basicResults: { ...t.basicResults, [id]: basicResult },
                        items: { ...t.items, [id]: 'completed' },
                        completed: t.completed + 1,
                        remaining:
                          t.total - t.completed - 1 - t.skipped - t.failed,
                      });
                      await this.source?.checkpointWholeSource?.(tx);
                    },
                  );
                  if (!t.metadataOnly)
                    t.mediaManifests = {
                      ...t.mediaManifests,
                      [id]: mediaReceipt,
                    };
                  if (imageCheck)
                    t.basicImageChecks = {
                      ...t.basicImageChecks,
                      [id]: imageCheck,
                    };
                  t.basicResults = { ...t.basicResults, [id]: basicResult };
                  t.items[id] = 'completed';
                  t.completed++;
                  if (t.basicOnly)
                    t.metadataSynced = (t.metadataSynced ?? 0) + 1;
                  t.remaining = t.total - t.completed - t.skipped - t.failed;
                },
              );
              await this.persist(t);
              continue;
            }
            if (
              t.reuseCompleteCache &&
              t.collectionScope === 'selected' &&
              old.status === 'complete' &&
              old.publishTime > 0 &&
              old.contentHtml
            ) {
              let cacheValid = false;
              try {
                if (old.contentHtml.includes('data-wewe-image-pending'))
                  throw Error('incomplete');
                verifiedDownloadBody(old.contentHtml);
                if (old.kind === 'video') {
                  if (
                    !old.videoBytes ||
                    old.videoMimeType !== 'video/mp4' ||
                    !old.videoSha256 ||
                    !old.videoExpectedBytes
                  )
                    throw Error('incomplete');
                  const video = inspectCachedMp4(Buffer.from(old.videoBytes));
                  if (
                    video.sha256 !== old.videoSha256 ||
                    video.bytes !== old.videoExpectedBytes
                  )
                    throw Error('incomplete');
                } else if (old.kind !== 'image-text') throw Error('incomplete');
                cacheValid = true;
              } catch {
                /* incomplete cache is fetched within the approved selection */
              }
              if (cacheValid) {
                t.items[id] = 'completed';
                t.completed++;
                t.remaining = t.total - t.completed - t.skipped - t.failed;
                await this.persist(t);
                continue;
              }
            }
            if (
              old.kind === 'video' &&
              !t.collectDetails &&
              (old.status !== 'complete' || !old.contentHtml)
            ) {
              t.skipped++;
              t.items[id] = 'skipped';
            } else {
              if (
                t.collectDetails ||
                old.status !== 'complete' ||
                !old.contentHtml
              ) {
                const tuple = JSON.parse(id);
                if (tuple[0] !== 'xiaohongshu' || tuple[1] !== 'note')
                  return reject('XHS_NOTE_ID_INVALID');
                if (
                  await hasTaskDetailLocalReview(this.db, creator.id, tuple[2])
                ) {
                  t.failed++;
                  t.items[id] = 'failed';
                  t.code = 'XHS_LOCAL_PRE_DISPATCH_FAILED';
                  t.sourceFailures = {
                    ...t.sourceFailures,
                    [id]: {
                      phase: 'detail',
                      code: 'XHS_LOCAL_PRE_DISPATCH_FAILED',
                      dispatched: false,
                    },
                  };
                  t.remaining = t.total - t.completed - t.skipped - t.failed;
                  await this.persist(t);
                  continue;
                }
                if (await hasTaskDetailUnknown(this.db, creator.id, tuple[2])) {
                  t.failed++;
                  t.items[id] = 'failed';
                  t.sourceFailures = {
                    ...t.sourceFailures,
                    [id]: {
                      phase: 'detail',
                      code: 'XHS_DETAIL_OUTCOME_UNKNOWN',
                      dispatched: false,
                    },
                  };
                  t.remaining = t.total - t.completed - t.skipped - t.failed;
                  await this.persist(t);
                  continue;
                }
                failurePhase = 'detail';
                await this.withSourceCheckpoint(
                  'detail',
                  creator.externalAuthorId!,
                  tuple[2],
                  async () => {
                    let note: Awaited<
                      ReturnType<XhsSubscriptionSource['detail']>
                    >;
                    try {
                      note = await this.source!.detail(
                        creator.externalAuthorId!,
                        tuple[2],
                        this.controllers.get(t.taskId)?.signal,
                      );
                    } catch (error) {
                      // Only an identity/time-bound synchronous parse failure
                      // may settle the source fence and continue this account.
                      if (
                        !t.collectDetails ||
                        !(error instanceof XhsSourceParseError) ||
                        error.code !== 'XHS_DETAIL_PARSE_FAILED' ||
                        !active(t)
                      )
                        throw error;
                      const failed = {
                        ...t,
                        failed: t.failed + 1,
                        items: { ...t.items, [id]: 'failed' as const },
                        basicResults: {
                          ...t.basicResults,
                          [id]: 'missing' as const,
                        },
                        code: error.code,
                        remaining:
                          t.total - t.completed - t.skipped - t.failed - 1,
                      };
                      await this.write(
                        Buffer.byteLength(JSON.stringify(failed)) + 4096,
                        async (tx) => {
                          await this.persistIn(tx, failed);
                          await this.source?.checkpointWholeSource?.(
                            tx,
                            undefined,
                            {
                              code: 'XHS_DETAIL_PARSE_FAILED',
                              taskId: t.taskId,
                            },
                          );
                        },
                      );
                      Object.assign(t, failed);
                      return;
                    }
                    if (!active(t)) return;
                    if (old.kind && old.kind !== note.kind)
                      return reject('XHS_DETAIL_INCOMPLETE');
                    const video =
                      note.kind === 'video' ? note.video : undefined;
                    if (note.kind === 'video' && !video)
                      return reject('XHS_VIDEO_CACHE_UNAVAILABLE');
                    if (video)
                      prepareXhsVideoDownload({
                        evidenceVerified: true,
                        note,
                        video,
                      });
                    const draft = xhsArchiveDraft(
                      creator.externalAuthorId!,
                      video ? { ...note, kind: 'image-text' } : note,
                    );
                    if (
                      draft.noteKey !== id ||
                      draft.status !== 'candidate' ||
                      (!video && !draft.readyForEvidenceCheck)
                    )
                      return reject('XHS_DETAIL_INCOMPLETE');
                    const storedImages = await Promise.all(
                      draft.images.map((i) =>
                        saveLocalMediaImage('xhs', i.bytes, i.type),
                      ),
                    );
                    const html = verifiedDownloadBody(
                      '<div id="js_content">' +
                        draft.text
                          .split('\n')
                          .map((p) => '<p>' + esc(p) + '</p>')
                          .join('') +
                        storedImages
                          .map((img) => `<img src="${img.url}">`)
                          .join('') +
                        (video && !draft.text.trim() && !draft.images.length
                          ? '<p title="wewe-empty-video-caption">Video</p>'
                          : '') +
                        '</div>',
                    );
                    await this.write(
                      Buffer.byteLength(html) +
                        (video?.bytes.length ?? 0) +
                        4096,
                      async (tx) => {
                        const currentCreator = await tx.xhsCreator.findUnique({
                          where: { id: creator.id },
                        });
                        if (
                          !currentCreator?.enabled ||
                          currentCreator.externalAuthorId !==
                            creator.externalAuthorId
                        )
                          return reject('XHS_SUBSCRIPTION_CHANGED');
                        const current = await tx.xhsNote.findFirst({
                          where: { id, creatorId: creator.id },
                        });
                        if (!current) return reject('XHS_SELECTION_CHANGED');
                        await saveXhsMetrics(tx, 'note', id, note.metrics);
                        if (
                          note.metrics &&
                          Number.isSafeInteger(note.metrics.collectedAt) &&
                          note.metrics.collectedAt > 0
                        ) {
                          const rows = await tx.$queryRaw<
                            Array<{ document: string }>
                          >`SELECT document FROM xhs_subscription_tasks WHERE id=${t.taskId} AND state='running'`;
                          if (rows.length !== 1)
                            return reject('XHS_TASK_CANCELLED');
                          const persisted = JSON.parse(
                            rows[0].document,
                          ) as Task;
                          if (persisted.supersededByTaskId)
                            return reject('XHS_TASK_SUPERSEDED');
                          const detailMetrics = {
                            ...persisted.detailMetrics,
                            [id]: note.metrics.collectedAt,
                          };
                          const changed =
                            await tx.$executeRaw`UPDATE xhs_subscription_tasks SET document=json_set(document,'$.detailMetrics',json(${JSON.stringify(detailMetrics)})),updated_at=${BigInt(Date.now())} WHERE id=${t.taskId} AND state='running'`;
                          if (changed !== 1)
                            return reject('XHS_TASK_CANCELLED');
                        }
                        if (
                          t.collectDetails ||
                          current.status !== 'complete' ||
                          !current.contentHtml
                        )
                          await tx.xhsNote.update({
                            where: { id },
                            data: {
                              title: draft.title,
                              publishTime: note.publishedAt,
                              contentHtml: html,
                              status: 'complete',
                              kind: video ? 'video' : 'image-text',
                              ...(video
                                ? {
                                    videoBytes: video.bytes,
                                    videoMimeType: video.mimeType,
                                    videoExpectedBytes: video.expectedBytes,
                                    videoSha256: video.sha256,
                                  }
                                : {}),
                            },
                          });
                        if (t.collectDetails) {
                          await this.persistIn(tx, {
                            ...t,
                            items: { ...t.items, [id]: 'completed' },
                            completed: t.completed + 1,
                            remaining:
                              t.total - t.completed - 1 - t.skipped - t.failed,
                          });
                        }
                        await this.source?.checkpointWholeSource?.(tx);
                      },
                    );
                    if (t.collectDetails) {
                      t.items[id] = 'completed';
                      t.completed++;
                      t.remaining =
                        t.total - t.completed - t.skipped - t.failed;
                    }
                    if (
                      note.metrics &&
                      Number.isSafeInteger(note.metrics.collectedAt) &&
                      note.metrics.collectedAt > 0
                    )
                      t.detailMetrics = {
                        ...t.detailMetrics,
                        [id]: note.metrics.collectedAt,
                      };
                  },
                );
              }
              if (!active(t)) break;
              if (t.collectDetails) {
                await this.persist(t);
                continue;
              }
              failurePhase = 'local';
              const saved = await this.save!(creator, id, directory!);
              if (saved.supplement && saved.supplement.status !== 'retained')
                t.snapshotsSaved = (t.snapshotsSaved ?? 0) + 1;
              if (saved.mediaComplete === false)
                return reject('XHS_LOCAL_MEDIA_INCOMPLETE');
              // Successful native body/media publication does not require a companion.
              t.localArchives ??= {};
              t.localArchives[id] = { savedAt: Date.now() };
              if (
                saved.supplement &&
                ['new', 'retained', 'conflict-version'].includes(
                  saved.supplement.status,
                )
              ) {
                t.localReceipts ??= {};
                t.localReceipts[id] = {
                  savedAt: Date.now(),
                  supplementStatus: saved.supplement.status,
                };
              }
              if (saved.alreadySaved) {
                t.localFilesReused = (t.localFilesReused ?? 0) + 1;
                t.skipped++;
                t.items[id] = 'skipped';
              } else {
                t.localFilesSaved = (t.localFilesSaved ?? 0) + 1;
                t.completed++;
                t.items[id] = 'completed';
              }
            }
          } catch (error) {
            if (!active(t)) {
              t.sourceFailures = {
                ...t.sourceFailures,
                [id]: {
                  phase: failurePhase,
                  code: xhsPublicCode(
                    error,
                    failurePhase === 'detail'
                      ? 'XHS_SOURCE_FAILURE_UNCLASSIFIED'
                      : 'XHS_LOCAL_OPERATION_FAILED',
                  ),
                  errorKind: safeFailureKind(error),
                  dispatched: 'unknown',
                  ...this.source?.taskDiagnostic?.(),
                },
              };
              break;
            }
            if (
              error instanceof XhsPreDispatchError &&
              error.code === 'XHS_LOCAL_PRE_DISPATCH_FAILED'
            ) {
              const diagnostic = this.source?.taskDiagnostic?.();
              t.failed++;
              t.items[id] = 'failed';
              if (t.basicOnly)
                t.basicResults = { ...t.basicResults, [id]: 'missing' };
              t.sourceFailures = {
                ...t.sourceFailures,
                [id]: {
                  ...(diagnostic?.guardCode === 'P2028' ? diagnostic : {}),
                  phase: 'detail',
                  code: 'XHS_LOCAL_PRE_DISPATCH_FAILED',
                  dispatched: false,
                },
              };
              t.code = error.code;
              t.remaining = t.total - t.completed - t.skipped - t.failed;
              await this.persist(t);
              continue;
            }
            if (
              error instanceof XhsTaskSourceUnknownError &&
              error.phase === 'detail'
            ) {
              t.failed++;
              t.items[id] = 'failed';
              if (t.basicOnly)
                t.basicResults = { ...t.basicResults, [id]: 'missing' };
              t.sourceFailures = {
                ...t.sourceFailures,
                [id]: {
                  phase: 'detail',
                  code: 'XHS_DETAIL_OUTCOME_UNKNOWN',
                  dispatched: 'unknown',
                  ...this.source?.taskDiagnostic?.(),
                },
              };
              t.remaining = t.total - t.completed - t.skipped - t.failed;
              await this.persist(t);
              continue;
            }
            const failureCode = xhsPublicCode(
              error,
              failurePhase === 'detail'
                ? 'XHS_SOURCE_FAILURE_UNCLASSIFIED'
                : 'XHS_LOCAL_OPERATION_FAILED',
            );
            t.sourceFailures = {
              ...t.sourceFailures,
              [id]: {
                phase: failurePhase,
                code: failureCode,
                errorKind: safeFailureKind(error),
                dispatched: 'unknown',
                ...this.source?.taskDiagnostic?.(),
              },
            };
            t.failed++;
            t.items[id] = 'failed';
            if (t.basicOnly)
              t.basicResults = { ...t.basicResults, [id]: 'missing' };
            if (isGlobalXhsStopError(error, this.source)) {
              // Genuine platform/session/budget stop halts the current batch.
              t.state = t.completed || t.skipped ? 'partial' : 'blocked';
              t.code = xhsPublicCode(error, 'XHS_DOWNLOAD_BLOCKED');
              if (t.code === 'XHS_VIDEO_CACHE_UNAVAILABLE')
                t.code = 'XHS_VIDEO_SOURCE_UNVERIFIED';
              t.message = '下载已停止，请检查连接或本地保存状态。';
            } else {
              // Per-note parse/detail/media failure: record this note as failed and continue.
              if (
                !t.code &&
                [
                  'XHS_DETAIL_PARSE_FAILED',
                  'XHS_DETAIL_INCOMPLETE',
                  'XHS_LOCAL_PRE_DISPATCH_FAILED',
                ].includes(failureCode)
              )
                t.code = failureCode;
              t.remaining = t.total - t.completed - t.skipped - t.failed;
              await this.persist(t);
              continue;
            }
          }
          t.remaining = t.total - t.completed - t.skipped - t.failed;
          await this.persist(t);
        }
        await flushSkipped();
      }
      if (
        active(t) &&
        !t.schedule &&
        t.kind === 'list' &&
        t.collectDetails &&
        t.basicOnly &&
        !t.metadataOnly &&
        !t.reuseCompleteCache
      )
        await this.runScheduledMedia(t, creator);
      if (active(t)) {
        const mediaIncomplete =
          !!t.scheduledMediaResults &&
          Object.values(t.scheduledMediaResults).some(
            (result) => result !== 'complete',
          );
        const basicIncomplete =
          !t.schedule &&
          t.basicOnly &&
          !t.metadataOnly &&
          !t.reuseCompleteCache &&
          Object.values(t.basicResults ?? {}).some(
            (result) => result === 'missing',
          );
        t.state =
          t.failed || t.remaining || mediaIncomplete || basicIncomplete
            ? 'partial'
            : 'completed';
        if (mediaIncomplete && !t.code)
          t.code = 'XHS_MEDIA_NEEDS_DETAIL_REFRESH';
        if (basicIncomplete && !t.code) t.code = 'XHS_DETAIL_INCOMPLETE';
        const effectiveHistoryExcluded = t.incrementalOnly
          ? (t.historyExcludedIds ?? []).filter((id) =>
              (t.newlyAddedIds ?? []).includes(id),
            )
          : (t.historyExcludedIds ?? []);
        if (
          t.state === 'completed' &&
          t.schedule?.phase === 'basic' &&
          t.collectDetails &&
          effectiveHistoryExcluded.length
        ) {
          t.state = 'partial';
          t.code = 'XHS_SCHEDULE_HISTORY_REVIEW_REQUIRED';
        }
        t.message =
          t.state === 'completed' ? '处理完成' : '部分完成，请检查剩余项目。';
        if (t.code === 'XHS_SCHEDULE_HISTORY_REVIEW_REQUIRED')
          t.message = `历史待核对：${effectiveHistoryExcluded.length} 篇，其余基础采集已完成。`;
        if (t.metadataOnly && t.state === 'completed')
          t.message =
            '元数据同步完成（已更新发布时间与赞藏评数据，未自动下载正文与媒体）。';
        else if (t.basicOnly && t.state === 'completed')
          t.message = '基础信息处理完成；缺失字段仍为未知，媒体待补。';
        if (t.kind === 'download' && (t.localFilesSaved || t.localFilesReused))
          t.message += ` 已写入 ${t.localFilesSaved ?? 0} 篇本地文件，复用 ${t.localFilesReused ?? 0} 篇已有本地文件；已有正文和手工修改保留。`;
        if (t.snapshotsSaved)
          t.message += ` 已新增 ${t.snapshotsSaved} 份“互动与评论”快照附页；正文保留策略不变。`;
        if (
          !t.schedule &&
          t.kind === 'list' &&
          t.collectDetails &&
          t.basicOnly &&
          !t.metadataOnly &&
          !t.reuseCompleteCache
        ) {
          // Persist an incomplete state before any filesystem save: a process
          // exit must never turn an unfinished archive into a completed task.
          const finalState = t.state,
            finalCode = t.code;
          t.state = 'partial';
          t.code = finalCode ?? 'XHS_LOCAL_ARCHIVE_PENDING';
          await this.persist(t);
          const archive = await this.archiveTask(t.taskId, creator.id);
          Object.assign(t, await this.loadTask(t.taskId));
          t.state = archive.incomplete ? 'partial' : finalState;
          t.code = archive.incomplete
            ? (finalCode ?? 'XHS_LOCAL_ARCHIVE_INCOMPLETE')
            : finalCode;
        }
      }
    } catch (error) {
      t.taskFailure = {
        phase: t.collectionStage ?? 'prepare',
        code: xhsPublicCode(error, 'XHS_LOCAL_OPERATION_FAILED'),
        errorKind: safeFailureKind(error),
        dispatched: 'unknown',
        ...this.source?.taskDiagnostic?.(),
      };
      if (active(t)) {
        // A failed last item checkpoint must not permanently turn confirmed
        // local results into a blocked task. The final persist below still has
        // to acknowledge these exact results; uncertainty continues to fence
        // the public view if that write cannot be confirmed. Never replay saves.
        const confirmedResults =
          xhsPublicCode(error, '') === 'XHS_TASK_RECEIPT_UNCERTAIN' &&
          finishedDownload(t);
        t.state = confirmedResults ? 'completed' : 'blocked';
        t.code = confirmedResults
          ? undefined
          : xhsPublicCode(error, 'XHS_TASK_BLOCKED');
        t.message = confirmedResults
          ? '处理完成'
          : '任务已停止，请检查安全连接和来源数据。';
      }
    } finally {
      try {
        await this.persist(t);
      } finally {
        this.pending.delete(t.taskId);
        this.controllers.delete(t.taskId);
      }
    }
  }
  private async runScheduledMedia(t: Task, creator: XhsCreator) {
    const round = t.schedule?.round;
    const manual =
      !t.schedule &&
      t.kind === 'list' &&
      t.collectDetails &&
      t.basicOnly &&
      !t.reuseCompleteCache;
    if (
      (!round && !manual) ||
      !creator.externalAuthorId ||
      !this.source?.withScheduledMediaSession
    )
      return reject('XHS_SOURCE_UNCONFIGURED');
    const basicId = manual
      ? t.taskId
      : scheduledTaskId(round!, creator.id, 'basic');
    for (const id of t.noteIds) {
      if (!active(t)) return;
      if (manual && t.items[id] !== 'completed') continue;
      const rows = await this.db.$queryRaw<
        Array<{ document: string; state: string }>
      >`SELECT document,state FROM xhs_subscription_tasks WHERE id=${basicId} AND creator_id=${creator.id}`;
      if (rows.length !== 1) return reject('XHS_SCHEDULE_BASIC_INCOMPLETE');
      const basic = JSON.parse(rows[0].document) as Task,
        slot = basic.mediaManifests?.[id];
      const historyPartial =
        rows[0].state === 'partial' &&
        basic.code === 'XHS_SCHEDULE_HISTORY_REVIEW_REQUIRED';
      const itemPartial =
        rows[0].state === 'partial' &&
        ['XHS_DETAIL_PARSE_FAILED', 'XHS_LOCAL_PRE_DISPATCH_FAILED'].includes(
          basic.code ?? '',
        ) &&
        basic.remaining === 0 &&
        basic.items?.[id] === 'completed';
      if (
        !(manual && rows[0].state === 'running') &&
        rows[0].state !== 'completed' &&
        !historyPartial &&
        !itemPartial
      )
        return reject('XHS_SCHEDULE_BASIC_INCOMPLETE');
      if (!basic.noteIds.includes(id)) return reject('XHS_SELECTION_CHANGED');
      if (!slot?.manifest || slot.state === 'needs-review') {
        t.scheduledMediaResults = {
          ...t.scheduledMediaResults,
          [id]: 'needs-review',
        };
        if (!manual) {
          t.skipped++;
          t.items[id] = 'skipped';
          t.remaining--;
        }
        await this.persist(t);
        continue;
      }
      const manifest = slot.manifest;
      if (!manifest.images.length) {
        t.scheduledMediaResults = {
          ...t.scheduledMediaResults,
          [id]: 'complete',
        };
        if (!manual) {
          t.completed++;
          t.items[id] = 'completed';
          t.remaining--;
        }
        await this.persist(t);
        continue;
      }
      if (
        await hasTaskMediaUnknown(
          this.db,
          creator.id,
          id,
          manifest.images.map((image) => image.resourceKey),
        )
      ) {
        t.scheduledMediaResults = {
          ...t.scheduledMediaResults,
          [id]: 'needs-review',
        };
        t.sourceFailures = {
          ...t.sourceFailures,
          [id]: {
            phase: 'local',
            code: 'XHS_SOURCE_OUTCOME_UNKNOWN',
            errorKind: 'Error',
            dispatched: 'unknown',
          },
        };
        if (!manual) {
          t.failed++;
          t.items[id] = 'failed';
          t.remaining = t.total - t.completed - t.skipped - t.failed;
        }
        await this.persist(t);
        continue;
      }
      const gate = async (
        tx: Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>,
      ) => {
        if (manual)
          await assertManualMediaBinding(tx, {
            creatorId: creator.id,
            taskId: t.taskId,
            authorId: manifest.authorId,
            noteId: id,
          });
        else
          await assertScheduledMediaBinding(tx, {
            round: round!,
            creatorId: creator.id,
            taskId: t.taskId,
            basicId,
            authorId: manifest.authorId,
            noteId: id,
            batch: t.schedule?.batch ?? 0,
          });
      };
      const store = xhsMediaTaskStore(
        this.db,
        (fn) => this.write(20_000_000, (tx) => fn(tx)),
        { taskId: basicId, creatorId: creator.id, noteId: id },
        gate,
        undefined,
        false,
        { allowCompleteAppend: true, allowLocalReview: true },
      );
      let result: { pending: number; needsReview: boolean };
      try {
        result = await this.source.withScheduledMediaSession(
          async (transport) => {
            const adopted = await store.adoptVerified(manifest);
            if (adopted < 0) return { pending: 0, needsReview: true };
            try {
              return {
                ...(await resumeXhsMedia(
                  manifest,
                  (key) =>
                    this.source!.getTransientMediaUrl?.(
                      manifest.authorId,
                      manifest.noteId,
                      manifest.version,
                      key,
                    ),
                  store,
                  transport,
                )),
                needsReview: false,
              };
            } catch (error) {
              if (error instanceof XhsMediaLocalResponseError)
                return { pending: 0, needsReview: true };
              throw error;
            }
          },
          id,
        );
      } catch (error) {
        if (isGlobalXhsStopError(error, this.source)) throw error;
        t.sourceFailures = {
          ...t.sourceFailures,
          [id]: {
            phase: 'local',
            code: xhsPublicCode(error, 'XHS_MEDIA_FETCH_FAILED'),
            errorKind: safeFailureKind(error),
            dispatched: 'unknown',
            ...this.source?.taskDiagnostic?.(),
          },
        };
        result = { pending: 0, needsReview: true };
      }
      const check = t.basicImageChecks?.[id];
      if (
        manual &&
        check?.otherwiseComplete &&
        !result.needsReview &&
        !result.pending &&
        check.count === manifest.images.length &&
        manifest.images.length > 0
      ) {
        const saved = await this.loadTask(t.taskId),
          slot = saved.mediaManifests?.[id];
        const markers = manifest.images.map((image) => {
          const receipt = slot?.items?.[String(image.ordinal)];
          return receipt?.state === 'saved'
            ? `${receipt.markerVersion ?? manifest.version}:${receipt.markerOrdinal ?? image.ordinal}`
            : null;
        });
        const row = await this.db.xhsNote.findFirst({
          where: { id, creatorId: creator.id },
          select: { contentHtml: true },
        });
        let count = -1;
        try {
          if (row?.contentHtml) {
            verifiedDownloadBody(row.contentHtml);
            count = loadHtml(row.contentHtml)('img').length;
          }
        } catch {
          /* preserve missing status */
        }
        const verified = await Promise.all(
          manifest.images.map((image) =>
            store.readVerifiedOrdinal!(manifest, image.ordinal),
          ),
        );
        if (
          count === check.count &&
          markers.every(Boolean) &&
          new Set(markers).size === markers.length &&
          verified.every(Boolean)
        )
          t.basicResults = { ...t.basicResults, [id]: 'complete' };
      }
      if (result.needsReview) {
        t.scheduledMediaResults = {
          ...t.scheduledMediaResults,
          [id]: 'needs-review',
        };
        if (!manual) {
          t.skipped++;
          t.items[id] = 'skipped';
        }
      } else if (result.pending) {
        t.scheduledMediaResults = {
          ...t.scheduledMediaResults,
          [id]: 'needs-detail-refresh',
        };
        if (!manual) {
          t.skipped++;
          t.items[id] = 'skipped';
        }
      } else {
        t.scheduledMediaResults = {
          ...t.scheduledMediaResults,
          [id]: 'complete',
        };
        if (!manual) {
          t.completed++;
          t.items[id] = 'completed';
        }
      }
      t.remaining = t.total - t.completed - t.skipped - t.failed;
      await this.persist(t);
    }
    if (manual) return;
    t.state = t.skipped ? 'partial' : 'completed';
    t.code = t.skipped
      ? Object.values(t.scheduledMediaResults ?? {}).includes('needs-review')
        ? 'XHS_MEDIA_REVIEW_REQUIRED'
        : 'XHS_MEDIA_NEEDS_DETAIL_REFRESH'
      : undefined;
  }
  private withSourceCheckpoint<T>(
    phase: 'profile' | 'list' | 'detail' | 'metrics',
    authorId: string,
    noteId: string | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    return this.source?.withCheckpointGroup
      ? this.source.withCheckpointGroup(phase, authorId, noteId, work)
      : work();
  }
  private async creatorHasIncompleteMetadata(
    tx: Prisma.TransactionClient,
    creatorId: string,
    discoveredIds: Set<string>,
  ): Promise<boolean> {
    const existing = await tx.xhsNote.findMany({
      where: { creatorId },
      select: { id: true, publishTime: true, kind: true },
    });
    const pendingDiscovery = existing.filter(
      (row) => !discoveredIds.has(row.id),
    );
    if (!pendingDiscovery.length) return false;
    if (
      pendingDiscovery.some(
        (row) =>
          !Number.isSafeInteger(row.publishTime) ||
          row.publishTime <= 0 ||
          (row.kind !== 'video' && row.kind !== 'image-text'),
      )
    )
      return true;
    const snapshots = await readXhsMetrics(
      tx,
      'note',
      pendingDiscovery.map((row) => row.id),
    );
    return pendingDiscovery.some(
      (row) => !isCompleteNoteMetricSnapshot(snapshots.get(row.id)),
    );
  }
  private async updateList(t: Task, creator: XhsCreator) {
    const seen = new Set(t.cursorHistory ?? []);
    const notes = new Set(t.listedIds ?? []);
    let pagesThisRun = 0;
    while (!t.listFinished && !t.selectionComplete && active(t)) {
      if (t.pageLimit !== undefined && pagesThisRun >= t.pageLimit)
        throw new XhsSubscriptionError('XHS_LIST_PAGE_LIMIT_REACHED');
      pagesThisRun++;
      const cursor = t.cursor ?? null;
      if (seen.has(cursor)) throw new XhsSubscriptionError('XHS_CURSOR_CYCLE');
      await this.withSourceCheckpoint(
        'list',
        creator.externalAuthorId!,
        undefined,
        async () => {
          const page = await this.source!.list(
            creator.externalAuthorId!,
            cursor,
            this.controllers.get(t.taskId)?.signal,
          );
          if (!active(t)) return;
          if (
            page.authorId !== creator.externalAuthorId ||
            !Array.isArray(page.notes) ||
            page.notes.length > 60 ||
            (page.nextCursor !== null &&
              (typeof page.nextCursor !== 'string' ||
                !page.nextCursor ||
                page.nextCursor.length > 2048))
          )
            return reject('XHS_LIST_INVALID');
          if (
            page.nextCursor !== null &&
            (page.nextCursor === cursor || seen.has(page.nextCursor))
          )
            throw new XhsSubscriptionError('XHS_CURSOR_CYCLE');
          if (!page.notes.length && page.nextCursor !== null)
            throw new XhsSubscriptionError('XHS_LIST_NO_PROGRESS');
          const pageIds = new Set<string>();
          const pageAddedIds: string[] = [];
          let added = 0,
            skipped = 0;
          const next = await this.write(
            32768 + Buffer.byteLength(JSON.stringify(t)),
            async (tx) => {
              const current = await tx.xhsCreator.findUnique({
                where: { id: creator.id },
              });
              if (
                !current?.enabled ||
                current.externalAuthorId !== creator.externalAuthorId
              )
                return reject('XHS_SUBSCRIPTION_CHANGED');
              for (const n of page.notes) {
                if (
                  n.authorId !== creator.externalAuthorId ||
                  !/^[a-zA-Z0-9_-]{1,128}$/.test(n.noteId) ||
                  typeof n.title !== 'string' ||
                  n.title.length > 500 ||
                  !Number.isSafeInteger(n.publishedAt) ||
                  n.publishedAt < 0 ||
                  n.publishedAt > 2147483647 ||
                  !['image-text', 'video'].includes(n.kind)
                )
                  return reject('XHS_LIST_INVALID');
                const id = key(n.noteId);
                if (notes.has(id) || pageIds.has(id)) continue;
                pageIds.add(id);
                const old = await tx.xhsNote.findUnique({ where: { id } });
                if (old && old.creatorId !== creator.id)
                  return reject('XHS_NOTE_OWNER_CONFLICT');
                if (old) {
                  skipped++;
                } else {
                  await tx.xhsNote.create({
                    data: {
                      id,
                      creatorId: creator.id,
                      title: n.title,
                      publishTime: n.publishedAt,
                      kind: n.kind,
                      status: n.kind === 'video' ? 'video-skipped' : 'listed',
                    },
                  });
                  pageAddedIds.push(id);
                  added++;
                }
                if (
                  typeof n.likedCount === 'number' &&
                  Number.isSafeInteger(n.likedCount) &&
                  n.likedCount >= 0
                ) {
                  await saveXhsMetrics(tx, 'note', id, {
                    values: {
                      likes: n.likedCount,
                      collects: null,
                      shares: null,
                      comments: null,
                    },
                    collectedAt: Date.now(),
                    contract: XHS_ENGAGEMENT_CONTRACT,
                    evidence: 'source-only',
                  });
                }
              }
              if (page.nextCursor !== null && !pageIds.size)
                throw new XhsSubscriptionError('XHS_LIST_NO_PROGRESS');
              const isBatchTask = Boolean(
                t.schedule?.round.startsWith('batch/') || t.batchId,
              );
              const stopOnKnownPage =
                isBatchTask &&
                (!t.collectDetails || Boolean(t.basicOnly && t.metadataOnly));
              const discoveredIds = new Set([...notes, ...pageIds]);
              const nextNewlyAddedIds = [
                ...new Set([...(t.newlyAddedIds ?? []), ...pageAddedIds]),
              ];
              let reachedKnownPage =
                stopOnKnownPage && pageIds.size > 0 && added === 0;
              if (t.incrementalOnly) {
                if (
                  reachedKnownPage &&
                  t.resumedFromTaskId &&
                  nextNewlyAddedIds.some((id) => !discoveredIds.has(id))
                ) {
                  reachedKnownPage = false;
                }
              } else if (reachedKnownPage && t.collectDetails) {
                reachedKnownPage = !(await this.creatorHasIncompleteMetadata(
                  tx,
                  creator.id,
                  discoveredIds,
                ));
              }
              const incrementalReachedCap =
                Boolean(t.incrementalOnly) &&
                (nextNewlyAddedIds.length >= 100 || seen.size + 1 >= 5);
              const listFinished =
                page.nextCursor === null ||
                reachedKnownPage ||
                incrementalReachedCap;
              await tx.xhsCreator.update({
                where: { id: creator.id },
                data: {
                  lastCheckedAt: Math.floor(Date.now() / 1000),
                  lastStatus: listFinished ? 'listed' : 'partial',
                },
              });
              const checkpoint: Task = {
                ...t,
                total: t.total + pageIds.size,
                completed: t.completed + added,
                listedAdded: (t.listedAdded ?? 0) + added,
                ...(t.incrementalOnly
                  ? { newlyAddedIds: nextNewlyAddedIds }
                  : {}),
                skipped: t.skipped + skipped,
                remaining: 0,
                cursor: page.nextCursor,
                cursorHistory: [...seen, cursor],
                listedIds: [...notes, ...pageIds],
                listFinished,
                selectionComplete:
                  t.collectDetails &&
                  (t.collectionScope === 'recent'
                    ? notes.size + pageIds.size >= 30
                    : t.collectionScope === 'selected' &&
                      (t.selectedIds ?? []).every(
                        (id) => notes.has(id) || pageIds.has(id),
                      )),
              };
              // Page membership and continuation cursor commit together. Crashes cannot
              // advance past uncommitted metadata or erase earlier complete bodies.
              await this.persistIn(tx, checkpoint);
              await this.source?.checkpointWholeSource?.(tx);
              return checkpoint;
            },
          );
          const cancelled = !active(t);
          Object.assign(t, next);
          if (cancelled) t.state = 'cancelled';
          seen.add(cursor);
          pageIds.forEach((id) => notes.add(id));
          if (!active(t)) return;
        },
      );
      // Yield between pages, including synthetic immediate sources, so operators
      // can cancel a large job without waiting for enumeration to finish.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}
