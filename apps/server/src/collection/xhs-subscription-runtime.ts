import { withChannelExecution } from './channel-task-control';
import { knownAuthProfileRecoveryPermit } from './xhs-known-auth-profile-probe';
import {
  fullHistoryContext,
  dispatchFullHistoryRequest,
  fullHistoryNextDelay,
  type FullHistoryWriter,
} from './xhs-full-history-scope';
import {
  prepareScheduledTaskReview,
  readScheduledCommentOmission,
} from './xhs-scheduled-review-scope';
import { scheduledTaskId } from './xhs-scheduled-admission';
import {
  unboundRoundContext,
  type Phase as RoundPhase,
  type RoundTx,
} from './xhs-unbound-round';
import { roundSourceReceiptContext } from './round-source-receipt';
import { projectWriterGate } from './project-writer-boundary';
import {
  safeSourceFailure,
  type SafeSourceReceipt,
  type SafeSourceStage,
  type SourceReceiptScope,
} from './xhs-source-receipt';
import {
  consumeReviewedTransportPermit,
  consumeReviewedContextPermit,
  type ContextBinding,
} from './xhs-reviewed-dispatch';
import type { AttemptScope } from './xhs-reviewed-attempt';
import { createDispatchOwner } from './xhs-dispatch-owner';
import {
  taskSourceFingerprint,
  type TaskSourceScope,
} from './xhs-task-source-fence';
import { Prisma } from '@prisma/client';
import { setTimeout as waitForRate } from 'node:timers/promises';
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { XhsRequestBudget } from './xhs-request-budget';
import { OnModuleDestroy } from '@nestjs/common';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { privateOnlineMode } from '../private-access';
import {
  RedbookClient,
  redbookResponseReason,
  RedbookPauseError,
  RedbookPreDispatchError,
  RedbookTransportDiagnosticError,
  RedbookTransportFailureKind,
  RedbookTransport,
} from './redbook-client';
import {
  allowedRedbookMediaUrl,
  RedbookMediaTransport,
} from './redbook-response';
import { XhsMediaError } from './xhs-media-error';
import type { XhsMediaManifest } from './xhs-native-media';
import {
  RedbookSubscriptionAdapter,
  XhsProfileParser,
} from './xhs-redbook-subscription';
import {
  fetchXhsShortLink,
  XhsShortLinkResolver,
  XhsShortLinkTransport,
  xhsPublicInputUrl,
} from './xhs-short-link';
import {
  XhsSubscriptionError,
  XhsSourceParseError,
  XhsTaskSourceUnknownError,
  XhsPreDispatchError,
  XhsDetailIdentityMismatchError,
} from './xhs-subscription-errors';
import {
  sourceTransactionDiagnostic,
  type SourceTransactionDiagnostic,
} from './xhs-source-request-policy';
import { XhsSubscriptionSource } from './xhs-subscription.service';
import {
  checkedXhsCookies,
  XhsDpapiSessionVault,
  XhsSessionCookies,
  XhsSessionVault,
} from './xhs-session-vault';
import {
  createRedbookHttpTransport,
  createXhsMediaTransport,
} from './xhs-http-transport';
import type { XhsConnectionStatus } from '@wewe-rss/shared';
import { parseXhsProfile } from './xhs-profile';
import { XhsSourceRiskStore } from './xhs-source-risk-store';
import { XhsLimitedRecoveryStore } from './xhs-limited-recovery-store';
import { inspectLimitedRecovery } from './xhs-limited-recovery-inspect';
import { sourceOriginalLink } from './xhs-source-original-link';
import {
  commitWholeSourceCheckpoint,
  commitWholeMediaCheckpoint,
  prepareWholeSourceFence,
  type WholeSourceGroup,
  type Phase,
  type Charge,
} from './xhs-whole-source-fence';

type RequestAdmission = {
  budget?: XhsRequestBudget;
  id: string;
  failure?: unknown;
  failureBeforeDispatch?: boolean;
  receivedFullDetail?: {
    operationId: string;
    reviewId: string;
    taskId: string;
    creatorId: string;
    target: string;
  };
  parent?: RequestAdmission;
  sourceTotalCovered?: boolean;
};
type RuntimeOptions = {
  commentsEnabled?: () => boolean;
  enabled: () => boolean;
  vault?: XhsSessionVault;
  api?: RedbookTransport;
  media?: RedbookMediaTransport;
  shortLinks?: XhsShortLinkTransport;
  profileParser?: XhsProfileParser;
  requirePersistentRisk?: boolean;
  deferStartupRestore?: boolean;
};
const failure = (code: string): never => {
  throw new XhsSubscriptionError(code);
};

/** Default-off native source. Construction/status while disabled never reads a
 * credential file. No browser extraction, ambient cookies, auto-restore or
 * persistent author/note access tokens are introduced. */
export class XhsSubscriptionRuntime
  implements XhsSubscriptionSource, OnModuleDestroy
{
  private activeSourceSessions = 0;
  hasActiveSourceSessions() {
    return this.activeSourceSessions > 0;
  }
  /** Local metadata cancellation grants no session, source budget or retry. */
  assertBatchLocalCancellationIdle() {
    if (
      this.destroyed ||
      this.changing ||
      this.hasActiveSourceSessions() ||
      [this.stopCode, this.persistedRisk].some(
        (code) =>
          code &&
          ![
            'XHS_SOURCE_HISTORY_REVIEW_REQUIRED',
            'XHS_SOURCE_RISK_REVIEW_REQUIRED',
          ].includes(code),
      )
    )
      return failure('XHS_BATCH_LOCAL_REVIEW_REQUIRED');
  }
  hasBlockingSourceState() {
    return (
      !!this.stopCode && this.stopCode !== 'XHS_SOURCE_RISK_REVIEW_REQUIRED'
    );
  }
  private readonly taskSourceContext = new AsyncLocalStorage<{
    taskId: string;
    creatorId: string;
    batchHistoryVerified?: boolean;
    owner?: string;
    current?: TaskSourceScope;
    mediaNoteKey?: string;
    contextRestore?: boolean;
    diagnostic?: {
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
    } & Partial<SourceTransactionDiagnostic>;
  }>();
  async withTaskScope<T>(
    scope: { taskId: string; creatorId: string },
    work: () => Promise<T>,
  ): Promise<T> {
    const batchHistoryVerified =
      this.stopCode === 'XHS_SOURCE_HISTORY_REVIEW_REQUIRED' &&
      !!this.riskStore &&
      !(await this.riskStore.read(scope));
    return this.taskSourceContext.run({ ...scope, batchHistoryVerified }, work);
  }
  resetTaskDiagnostic() {
    const scope = this.taskSourceContext.getStore();
    if (scope) scope.diagnostic = { dispatched: false };
  }
  taskDiagnostic() {
    const scope = this.taskSourceContext.getStore();
    return scope?.diagnostic ? { ...scope.diagnostic } : undefined;
  }
  private scopedMediaFailure?: (scope: TaskSourceScope) => Promise<void>;
  bindScopedMediaFailure(fn: (scope: TaskSourceScope) => Promise<void>) {
    this.scopedMediaFailure ??= fn;
  }
  private scopedLocalAdmissionFailure?: (
    scope: TaskSourceScope,
  ) => Promise<void>;
  bindScopedLocalAdmissionFailure(
    fn: (scope: TaskSourceScope) => Promise<void>,
  ) {
    this.scopedLocalAdmissionFailure ??= fn;
  }
  private readonly reviewedSingle = new AsyncLocalStorage<{
    scope: AttemptScope;
    started: boolean;
    dispatch: <T>(operation: () => Promise<T>) => Promise<T>;
  }>();
  private readonly reviewedContext = new AsyncLocalStorage<{
    binding: ContextBinding;
    started: boolean;
    dispatch: <T>(operation: () => Promise<T>) => Promise<T>;
  }>();
  private readonly budgetScope = new AsyncLocalStorage<RequestAdmission>();
  private readonly wholeSourceGroup = new AsyncLocalStorage<
    WholeSourceGroup & {
      checkpointed: boolean;
      noteId?: string;
      sessionGeneration: number;
      receipt?: SafeSourceReceipt;
      receiptTail?: Promise<unknown>;
      persistReceipt?: (receipt: SafeSourceReceipt) => Promise<unknown>;
      dispatchFailureCode?: string;
      closed: boolean;
    }
  >();
  private receiptWriter?: (
    scope: SourceReceiptScope,
    receipt: SafeSourceReceipt,
  ) => Promise<unknown>;
  bindWholeReceipt(
    writer: (
      scope: SourceReceiptScope,
      receipt: SafeSourceReceipt,
    ) => Promise<unknown>,
  ) {
    this.receiptWriter ??= writer;
  }
  markDispatchPersistenceFailure() {
    const group = this.wholeSourceGroup.getStore();
    if (group?.generationId) {
      group.dispatchFailureCode = 'XHS_STORAGE_FAILED';
      const admission = this.budgetScope.getStore();
      if (admission)
        admission.failure = new XhsSubscriptionError('XHS_STORAGE_FAILED');
    }
  }
  observeSourceStage(stage: SafeSourceStage, status?: number, notSent = false) {
    roundSourceReceiptContext.getStore()?.observe(stage, status, notSent);
    const g = this.wholeSourceGroup.getStore();
    if (!g?.generationId || g.closed || !this.receiptWriter) return;
    if (
      stage !== 'transport' &&
      g.receipt?.stage === stage &&
      g.receipt.status === status
    )
      return;
    g.receipt = {
      ...(g.receipt ?? {}),
      generationId: g.generationId,
      marker: g.marker,
      owner: g.owner,
      phase: g.phase,
      stage,
      sequence:
        (g.receipt?.sequence ?? 0) +
        (stage === 'transport' && !notSent ? 1 : 0),
      outcome: notSent
        ? 'not-sent'
        : status
          ? 'response-received'
          : (g.receipt?.outcome ?? 'in-progress'),
      settled: false,
      ...(status ? { status } : {}),
    } as SafeSourceReceipt;
    if (stage === 'transport' && !notSent) {
      delete g.receipt.status;
      delete g.receipt.code;
      g.receipt.outcome = 'in-progress';
    }
    const value = { ...g.receipt };
    g.receiptTail = (g.receiptTail ?? Promise.resolve()).then(() =>
      g.persistReceipt!(value),
    );
    void g.receiptTail.catch(() => {});
  }
  async sourceStorage<T>(work: () => Promise<T>): Promise<T> {
    this.observeSourceStage('storage');
    // Drain before opening the business write, never inside its transaction.
    // Otherwise the checkpoint can remove the fence before any receipt is saved.
    await this.wholeSourceGroup.getStore()?.receiptTail;
    return work();
  }
  private readonly wholeAuthorization = new AsyncLocalStorage<{
    jobId: string;
    creatorId: string;
    authorId: string;
    generationId?: string;
  }>();
  withWholeAuthorization<T>(
    scope: {
      jobId: string;
      creatorId: string;
      authorId: string;
      generationId?: string;
    },
    work: () => Promise<T>,
  ): Promise<T> {
    if (this.wholeAuthorization.getStore())
      return Promise.reject(
        new XhsSubscriptionError('XHS_WHOLE_SOURCE_FENCE_BLOCKED'),
      );
    return this.wholeAuthorization.run(scope, work);
  }
  withCheckpointGroup<T>(
    phase: Phase,
    authorId: string,
    noteId: string | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    const scope = this.wholeAuthorization.getStore();
    const full = fullHistoryContext.getStore();
    if (!scope && full && noteId) {
      if (full.authorId !== authorId) return failure('XHS_AUTHOR_MISMATCH');
      return this.fullHistoryNote.run(noteId, work);
    }
    if (!scope) return work();
    if (scope.authorId !== authorId)
      return Promise.reject(
        new XhsSubscriptionError('XHS_WHOLE_SOURCE_FENCE_BLOCKED'),
      );
    return this.withWholeSourceGroup({ ...scope, phase, noteId }, work);
  }

  async withWholeSourceGroup<T>(
    scope: {
      jobId: string;
      creatorId: string;
      authorId: string;
      phase: Phase;
      noteId?: string;
      generationId?: string;
      mediaAttempt?: WholeSourceGroup['mediaAttempt'];
    },
    work: () => Promise<T>,
  ): Promise<T> {
    if (this.wholeSourceGroup.getStore())
      return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
    const owner = createDispatchOwner();
    if (!owner) return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
    const group: WholeSourceGroup & {
      checkpointed: boolean;
      sessionGeneration: number;
      receipt?: SafeSourceReceipt;
      receiptTail?: Promise<unknown>;
      persistReceipt?: (receipt: SafeSourceReceipt) => Promise<unknown>;
      dispatchFailureCode?: string;
      closed: boolean;
    } = {
      ...scope,
      owner,
      marker: 'xhs:dispatch-pending:whole:' + randomUUID(),
      acquired: false,
      started: false,
      checkpointed: false,
      closed: false,
      sessionGeneration: this.generation,
    };
    return this.wholeSourceGroup.run(group, async () => {
      // Native callbacks can inherit an expired dispatch transaction admission.
      // Capture the group entry, so each receipt obtains its own guarded write.
      group.persistReceipt = AsyncResource.bind((receipt: SafeSourceReceipt) =>
        this.receiptWriter!(group, receipt),
      );
      try {
        const result = await work();
        if (group.acquired && !group.checkpointed)
          return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
        group.closed = true;
        await group.receiptTail;
        return result;
      } catch (error) {
        group.closed = true;
        if (scope.generationId && this.receiptWriter) {
          const receipt =
            group.receipt ??
            ({
              generationId: scope.generationId,
              marker: group.marker,
              owner,
              phase: scope.phase,
              stage: 'admitted',
              outcome: 'in-progress',
              settled: false,
            } as SafeSourceReceipt);
          const classified = safeSourceFailure(error, receipt.stage);
          if (group.dispatchFailureCode)
            classified.code = group.dispatchFailureCode;
          const restriction = this.reviewedFailureCode();
          if (restriction) classified.code = restriction;
          const terminal = {
            ...receipt,
            ...classified,
            outcome:
              classified.outcome === 'local-failure'
                ? 'local-failure'
                : receipt.status
                  ? 'response-received'
                  : receipt.outcome === 'not-sent'
                    ? 'not-sent'
                    : classified.outcome,
            settled: !group.dispatchFailureCode,
          } as SafeSourceReceipt;
          try {
            await group.receiptTail;
          } catch {
            /* terminal attempts its own durable write */
          }
          try {
            await group.persistReceipt!(terminal);
          } catch {
            /* original unknown remains conservative */
          }
        }
        throw error;
      }
    });
  }
  /** One media resource uses its own source fence and resource receipt. */
  withWholeMediaAttempt<T>(
    scope: {
      jobId: string;
      creatorId: string;
      authorId: string;
      noteId: string;
      generationId?: string;
      mediaAttempt: NonNullable<WholeSourceGroup['mediaAttempt']>;
    },
    work: (hooks: {
      reserve: (tx: Prisma.TransactionClient) => Promise<void>;
      reserved: () => void;
      dispatch: (
        start: (
          tx: Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>,
        ) => Promise<void>,
      ) => void;
      checkpoint: (tx: Prisma.TransactionClient) => Promise<void>;
      storage: <R>(operation: () => Promise<R>) => Promise<R>;
      transport: RedbookMediaTransport;
    }) => Promise<T>,
  ): Promise<T> {
    return this.withWholeSourceGroup(
      { ...scope, phase: 'detail' },
      async () => {
        const group = this.wholeSourceGroup.getStore();
        if (
          !group ||
          !group.mediaAttempt ||
          !this.sourceAdmission ||
          !this.sourceDispatch
        )
          return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
        return this.withSession(() =>
          work({
            reserve: async (tx) => {
              this.requireSession();
              await prepareWholeSourceFence(tx, group);
            },
            reserved: () => {
              group.acquired = true;
            },
            dispatch: (start) => {
              if (group.mediaDispatch || group.mediaDispatched)
                return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
              group.mediaDispatch = start;
            },
            checkpoint: async (tx) => {
              this.requireSession();
              if (
                !group.acquired ||
                !group.started ||
                group.sessionGeneration !== this.generation ||
                this.sessionAbort.signal.aborted
              )
                return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
              await commitWholeMediaCheckpoint(
                tx,
                group.jobId,
                group.marker,
                group.owner,
                group.generationId,
              );
              group.checkpointed = true;
            },
            storage: (operation) => this.sourceStorage(operation),
            transport: this.mediaTransport,
          }),
        );
      },
    );
  }
  async checkpointWholeDirectory(
    tx: Prisma.TransactionClient,
    taskId: string,
    creatorId: string,
    ids: string[],
  ) {
    const scope = this.wholeAuthorization.getStore();
    if (!scope?.generationId) return;
    if (scope.creatorId !== creatorId)
      return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
    const tasks = await tx.$queryRaw<
      Array<{ document: string }>
    >`SELECT document FROM xhs_subscription_tasks WHERE id=${taskId} AND creator_id=${creatorId} AND state='running'`;
    const rows = await tx.$queryRaw<
      Array<{ document: string }>
    >`SELECT document FROM xhs_whole_creator_jobs WHERE id=${scope.jobId} AND creator_id=${creatorId} AND state='running'`;
    if (tasks.length !== 1 || rows.length !== 1)
      return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
    const task = JSON.parse(tasks[0].document),
      job = JSON.parse(rows[0].document);
    const sameIds = (a: unknown, b: unknown) =>
      Array.isArray(a) &&
      Array.isArray(b) &&
      JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    const repair =
      job.generation?.basicRepair?.taskId === taskId
        ? job.generation.basicRepair
        : undefined;
    const selected = repair?.noteIds ?? job.generation?.selectedIds;
    const directoryMatches = selected
      ? task.collectionScope === 'selected' &&
        (task.selectionComplete === true || task.listFinished === true) &&
        sameIds(task.selectedIds, selected) &&
        sameIds(ids, selected)
      : task.listFinished === true &&
        JSON.stringify(task.listedIds) === JSON.stringify(ids);
    if (
      task.collectionStage !== 'details' ||
      !directoryMatches ||
      (!repair && job.listTask !== taskId) ||
      job.generation?.id !== scope.generationId ||
      job.generation?.activeFence ||
      job.sourceGrant?.authorId !== scope.authorId
    )
      return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
    job.listEnd = true;
    if (!repair) job.generation.directoryIds = ids;
    const changed =
      await tx.$executeRaw`UPDATE xhs_whole_creator_jobs SET document=${JSON.stringify(job)} WHERE id=${scope.jobId} AND state='running' AND document=${rows[0].document}`;
    if (changed !== 1) return failure('XHS_TASK_STATE_CHANGED');
  }

  async checkpointWholeSource(
    tx: Prisma.TransactionClient,
    collectedAt?: number,
    localFailure?: { code: 'XHS_DETAIL_PARSE_FAILED'; taskId: string },
  ) {
    const group = this.wholeSourceGroup.getStore();
    if (group?.acquired) {
      this.observeSourceStage('checkpoint');
      this.requireSession();
      if (
        group.sessionGeneration !== this.generation ||
        this.sessionAbort.signal.aborted
      )
        return failure('XHS_SESSION_CHANGED');
      if (!group.started) return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
      await commitWholeSourceCheckpoint(
        tx,
        group.jobId,
        group.marker,
        group.owner,
        collectedAt,
        group.generationId,
        localFailure,
      );
      group.checkpointed = true;
    }
  }
  private checkWholeAuthor(authorId: string, noteId?: string) {
    const group = this.wholeSourceGroup.getStore();
    if (
      group &&
      (group.authorId !== authorId ||
        (noteId !== undefined && group.noteId !== noteId))
    )
      return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
  }

  private readonly limitedRecoveryScope = new AsyncLocalStorage<{
    noteId: string;
    owner: string;
    started: boolean;
    isCancelled?: () => boolean;
  }>();
  private limitedRecoveryStore?: XhsLimitedRecoveryStore;
  bindLimitedRecoveryStore(store: XhsLimitedRecoveryStore) {
    this.limitedRecoveryStore ??= store;
  }
  withRequestBudget<T>(
    budget: XhsRequestBudget,
    id: string,
    work: () => Promise<T>,
    sourceTotalCovered = false,
  ) {
    const parent = this.budgetScope.getStore();
    // Preserve an enclosing test/operator cap; the same budget object/ID is one gate.
    for (let scope = parent; scope; scope = scope.parent)
      if (scope.id === id && scope.budget === budget) return work();
    return this.budgetScope.run(
      { budget, id, parent, sourceTotalCovered },
      work,
    );
  }
  private readonly batchDispatchScope = new AsyncLocalStorage<{
    assertReady: (tx?: Prisma.TransactionClient) => Promise<void>;
    isCancelled: () => boolean;
    onDispatch: () => void;
    onReceipt: () => void;
  }>();
  withBatchDispatch<T>(
    guard: {
      assertReady: (tx?: Prisma.TransactionClient) => Promise<void>;
      isCancelled: () => boolean;
      onDispatch: () => void;
      onReceipt: () => void;
    },
    work: () => Promise<T>,
  ) {
    return this.batchDispatchScope.run(guard, work);
  }
  private readonly originalLinks = new Map<
    string,
    Promise<import('@wewe-rss/shared').XhsOriginalLinkResult>
  >();
  private sourceAdmission?: (
    alreadyBudgeted: boolean,
    group?: WholeSourceGroup,
    ready?: (tx?: Prisma.TransactionClient) => Promise<void>,
    scoped?: TaskSourceScope,
  ) => Promise<(() => Promise<void>) | void>;
  private sourceDispatch?: <T>(
    operation: () => Promise<T>,
    ready: (tx?: Prisma.TransactionClient) => Promise<void>,
    group?: WholeSourceGroup,
    charge?: Charge,
    scoped?: TaskSourceScope,
  ) => Promise<T>;
  private readonly activeRiskOwners = new Set<string>();
  private sourceCooldown?: () => Promise<number>;
  private foregroundWaiters = 0;
  private activeForegroundCount = 0;
  private foregroundIdleResolvers: Array<() => void> = [];
  private readonly activeBackgroundSessions = new Set<Promise<void>>();
  bindSourceCooldown(readDelayMs: () => Promise<number>) {
    this.sourceCooldown ??= readDelayMs;
  }
  private waitForForegroundIdle(): Promise<void> {
    if (this.foregroundWaiters === 0 && this.activeForegroundCount === 0)
      return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        this.sessionAbort.signal.removeEventListener('abort', done);
        const index = this.foregroundIdleResolvers.indexOf(done);
        if (index >= 0) this.foregroundIdleResolvers.splice(index, 1);
        resolve();
      };
      this.foregroundIdleResolvers.push(done);
      this.sessionAbort.signal.addEventListener('abort', done, { once: true });
      if (this.sessionAbort.signal.aborted) done();
    });
  }
  private notifyForegroundIdle() {
    if (this.foregroundWaiters > 0 || this.activeForegroundCount > 0) return;
    const waiters = this.foregroundIdleResolvers.splice(0);
    for (const resolve of waiters) resolve();
  }
  private async waitForCooldownBeforeRisk(isBackground: boolean) {
    for (;;) {
      if (isBackground) {
        while (this.foregroundWaiters > 0 || this.activeForegroundCount > 0) {
          await this.waitForForegroundIdle();
          this.requireSession();
        }
      }
      if (!this.sourceCooldown) return;
      let delay = 0;
      try {
        delay = await this.sourceCooldown();
      } catch {
        return;
      }
      if (!Number.isFinite(delay) || delay <= 0) {
        if (
          isBackground &&
          (this.foregroundWaiters > 0 || this.activeForegroundCount > 0)
        )
          continue;
        return;
      }
      await this.waitForSourceRate(Math.min(250, delay));
    }
  }
  bindSourceAdmission(
    admit: (
      alreadyBudgeted: boolean,
      group?: WholeSourceGroup,
      ready?: (tx?: Prisma.TransactionClient) => Promise<void>,
      scoped?: TaskSourceScope,
    ) => Promise<(() => Promise<void>) | void>,
    dispatch?: XhsSubscriptionRuntime['sourceDispatch'],
  ) {
    this.sourceAdmission ??= admit;
    this.sourceDispatch ??= dispatch;
  }
  private readonly fullHistoryNote = new AsyncLocalStorage<string>();
  private fullHistoryWriter?: FullHistoryWriter;
  private fullHistoryReader?: FullHistoryWriter;
  bindFullHistoryReader(reader: FullHistoryWriter) {
    this.fullHistoryReader ??= reader;
  }
  private fullHistoryLegacyGuard?: (candidate?: {
    taskId: string;
    creatorId: string;
  }) => Promise<void>;
  bindFullHistoryLegacyGuard(
    guard: (candidate?: { taskId: string; creatorId: string }) => Promise<void>,
  ) {
    this.fullHistoryLegacyGuard ??= guard;
  }
  private readonly fullHistoryInstance = randomUUID();
  bindFullHistoryWriter(writer: FullHistoryWriter) {
    this.fullHistoryWriter ??= writer;
  }
  /** Read-only identity for a known AUTH check, not permission to dispatch. */
  knownAuthTransportBinding() {
    this.knownAuthSessionForReview(true);
    return createHash('sha256')
      .update(this.fullHistoryInstance + ':' + this.generation)
      .digest('hex');
  }
  private knownAuthProfilePermitted() {
    if (this.changing || this.destroyed || this.sessionAbort.signal.aborted)
      return false;
    const context = this.reviewedContext.getStore();
    return (
      knownAuthProfileRecoveryPermit(
        this.replacementSession?.binding ?? this.restoredKnownSession?.binding,
        context?.binding.authorId,
      ) &&
      (!context || context.binding.phase === 'profile')
    );
  }
  fullScopeSessionBinding() {
    // The one-profile exception never becomes a recurring/full-scope grant.
    if (this.stopCode === 'XHS_SOURCE_AUTHENTICATION_BLOCKED')
      return failure(this.stopCode);
    this.requireSession();
    if (this.changing) return failure('XHS_SESSION_CHANGED');
    return createHash('sha256')
      .update(this.fullHistoryInstance + ':' + this.generation)
      .digest('hex');
  }
  assertFullScopeSession(binding: string) {
    if (binding !== this.fullScopeSessionBinding())
      return failure('XHS_SESSION_CHANGED');
  }
  /** A persistent recurring policy is separate from one-shot history approval.
   * Capture the committed round/task scope before enqueue; the serial lane
   * inherits it, while each physical request still obtains its own receipt.
   */
  async withScheduledReview<T>(
    input: {
      round: string;
      creatorId: string;
      authorId: string;
      phase: 'basic' | 'media';
      batch?: number;
    },
    work: () => Promise<T>,
  ): Promise<T> {
    if (fullHistoryContext.getStore() || !this.fullHistoryWriter)
      return failure('XHS_SOURCE_RISK_REVIEW_REQUIRED');
    const sessionBinding = this.fullScopeSessionBinding();
    const context = await this.fullHistoryWriter((tx) =>
      prepareScheduledTaskReview(
        tx,
        {
          ...input,
          taskId: scheduledTaskId(
            input.round,
            input.creatorId,
            input.phase,
            input.batch ?? 0,
          ),
          sessionBinding,
        },
        BigInt(Date.now()),
      ),
    );
    if (!context) return work();
    this.assertFullScopeSession(sessionBinding);
    return fullHistoryContext.run(context, work);
  }
  async scheduledCommentAuthorization(
    input: { round: string; creatorId: string },
    tx?: Prisma.TransactionClient,
  ): Promise<'not-authorized' | undefined> {
    const sessionBinding = this.fullScopeSessionBinding();
    if (!tx && !this.fullHistoryReader)
      return failure('XHS_SOURCE_RISK_REVIEW_REQUIRED');
    const read = (reader: RoundTx) =>
      readScheduledCommentOmission(reader, { ...input, sessionBinding });
    const result = tx ? await read(tx) : await this.fullHistoryReader!(read);
    this.assertFullScopeSession(sessionBinding);
    return result;
  }
  private cookies?: XhsSessionCookies;
  private generation = 0;
  private sessionAbort = new AbortController();
  private readonly transientMedia = new Map<
    string,
    {
      generation: number;
      expiresAt: number;
      version: string;
      getUrl: (key: string) => string | undefined;
    }
  >();
  private readonly scheduledContextRebuild = new Map<
    string,
    { digest: string; next: number; stopped: boolean; running: boolean }
  >();
  private replacementSession?: {
    binding: string;
    connectedAt: number;
    persisted: boolean;
    autoRestore?: boolean;
  };
  private restoredKnownSession?: {
    binding: string;
    connectedAt: number;
    restorePolicy: { autoRestore: boolean; needsReconnect: boolean };
  };
  /** Known-response review only. A restore is not evidence of a new login. */
  knownAuthSessionForReview(ownedProfileActive = false) {
    if (!this.enabled() || this.changing || !this.cookies || this.destroyed)
      return failure('XHS_SESSION_CHANGED');
    if (
      [this.stopCode, this.persistedRisk].some(
        (code) =>
          code &&
          ![
            'XHS_SOURCE_AUTHENTICATION_BLOCKED',
            'XHS_SOURCE_RISK_REVIEW_REQUIRED',
          ].includes(code),
      )
    )
      return failure('XHS_SOURCE_RISK_REVIEW_REQUIRED');
    if (this.replacementSession)
      return {
        ...(ownedProfileActive
          ? this.replacementSession
          : this.replacementSessionForReview()),
        origin: 'fresh-replacement' as const,
      };
    if (
      !this.enabled() ||
      this.changing ||
      !this.cookies ||
      !this.restoredKnownSession ||
      (!ownedProfileActive && this.hasActiveSourceSessions()) ||
      this.destroyed
    )
      return failure('XHS_SESSION_CHANGED');
    if (
      [this.stopCode, this.persistedRisk].some(
        (code) =>
          code &&
          ![
            'XHS_SOURCE_AUTHENTICATION_BLOCKED',
            'XHS_SOURCE_RISK_REVIEW_REQUIRED',
          ].includes(code),
      )
    )
      return failure('XHS_SOURCE_RISK_REVIEW_REQUIRED');
    return {
      ...this.restoredKnownSession,
      restorePolicy: { ...this.restoredKnownSession.restorePolicy },
      origin: 'user-confirmed-restored-saved-session' as const,
    };
  }
  async assertSafeKnownAuthSession(
    binding: string,
    ownedProfileActive = false,
  ) {
    const current = this.knownAuthSessionForReview(ownedProfileActive);
    if (current.binding !== binding) return failure('XHS_SESSION_CHANGED');
    if (current.origin === 'fresh-replacement')
      await this.assertSafeAuthSessionRestore(binding);
    else {
      const vault = this.options.vault;
      if (!vault?.policy || !(await vault.status()).stored)
        return failure('XHS_SESSION_CHANGED');
      const policy = await vault.policy();
      if (
        policy.needsReconnect ||
        policy.needsReconnect !== current.restorePolicy.needsReconnect ||
        policy.autoRestore !== current.restorePolicy.autoRestore
      )
        return failure('XHS_SESSION_CHANGED');
    }
    const after = this.knownAuthSessionForReview(ownedProfileActive);
    if (after.binding !== binding || after.origin !== current.origin)
      return failure('XHS_SESSION_CHANGED');
  }
  /** Conservative memory mirror of the exact durable AUTH selected by the service. */
  holdKnownAuthPause(binding: string) {
    if (this.knownAuthSessionForReview().binding !== binding)
      return failure('XHS_SESSION_CHANGED');
    this.stopCode = 'XHS_SOURCE_AUTHENTICATION_BLOCKED';
    this.verified = false;
  }
  /** Caller holds knownAuthMetadataWrite through this final, fail-closed step. */
  async refreshKnownAuthSession(
    binding: string,
    expectedClearVersion: string,
    profileCheckpointVerified = false,
  ) {
    if (this.knownAuthSessionForReview().binding !== binding || !this.riskStore)
      return failure('XHS_SESSION_CHANGED');
    if ((await this.riskStore.readClearVersion()) !== expectedClearVersion)
      return failure('XHS_SOURCE_RISK_REVIEW_REQUIRED');
    if (this.knownAuthSessionForReview().binding !== binding)
      return failure('XHS_SESSION_CHANGED');
    this.persistedRisk = undefined;
    if (profileCheckpointVerified) this.verified = true;
    if (
      this.stopCode === 'XHS_SOURCE_AUTHENTICATION_BLOCKED' ||
      this.stopCode === 'XHS_SOURCE_RISK_REVIEW_REQUIRED'
    )
      this.stopCode = undefined;
  }
  replacementSessionForReview() {
    if (
      !this.enabled() ||
      this.changing ||
      !this.cookies ||
      !this.replacementSession ||
      this.hasActiveSourceSessions()
    )
      return failure('XHS_SESSION_CHANGED');
    if (
      [this.stopCode, this.persistedRisk].some(
        (code) =>
          code &&
          ![
            'XHS_SOURCE_AUTHENTICATION_BLOCKED',
            'XHS_SOURCE_RISK_REVIEW_REQUIRED',
          ].includes(code),
      )
    )
      return failure('XHS_SOURCE_RISK_REVIEW_REQUIRED');
    return { ...this.replacementSession };
  }
  assertReplacementSession(binding: string, blockedAt?: bigint) {
    const session = this.replacementSession;
    if (!this.enabled() || this.changing || !this.cookies || !session)
      return failure('XHS_SESSION_CHANGED');
    if (
      session.binding !== binding ||
      (blockedAt !== undefined && BigInt(session.connectedAt) < blockedAt)
    )
      return failure('XHS_SESSION_CHANGED');
  }
  /** Prove restart safety without loading any credential or creating access. */
  async assertSafeAuthSessionRestore(binding: string) {
    this.assertReplacementSession(binding);
    const savedProof = { ...this.replacementSession! },
      vault = this.options.vault;
    if (!vault) {
      if (savedProof.persisted) return failure('XHS_VAULT_OPERATION_FAILED');
    } else {
      const status = await vault.status();
      if (status.stored) {
        if (!vault.policy) return failure('XHS_VAULT_OPERATION_FAILED');
        const policy = await vault.policy();
        if (
          savedProof.persisted
            ? policy.needsReconnect ||
              policy.autoRestore !== savedProof.autoRestore
            : !policy.needsReconnect
        )
          return failure('XHS_SESSION_CHANGED');
      } else if (savedProof.persisted) return failure('XHS_SESSION_CHANGED');
    }
    this.assertReplacementSession(binding);
  }
  async refreshAfterAuthSessionReview(
    binding: string,
    expectedClearVersion?: string,
  ) {
    this.assertReplacementSession(binding);
    if (!this.riskStore) return failure('XHS_SOURCE_RISK_REVIEW_REQUIRED');
    if (expectedClearVersion !== undefined) {
      if ((await this.riskStore.readClearVersion()) !== expectedClearVersion)
        return failure('XHS_SOURCE_RISK_REVIEW_REQUIRED');
    } else if (await this.riskStore.read())
      return failure('XHS_SOURCE_RISK_REVIEW_REQUIRED');
    // No await is permitted between this check and the memory mutation. The
    // known-response service keeps the SQLite writer coordinator throughout.
    if (this.replacementSessionForReview().binding !== binding)
      return failure('XHS_SESSION_CHANGED');
    this.persistedRisk = undefined;
    if (
      this.stopCode === 'XHS_SOURCE_AUTHENTICATION_BLOCKED' ||
      this.stopCode === 'XHS_SOURCE_RISK_REVIEW_REQUIRED'
    )
      this.stopCode = undefined;
  }
  private destroyed = false;
  private persistence = {
    autoRestore: false,
    needsReconnect: false,
    restoreFailed: false,
  };
  private startupSessionRestore: Promise<void> = Promise.resolve();
  onModuleInit() {
    this.startupSessionRestore = this.restoreOptedInSession();
    if (this.options.deferStartupRestore) {
      void this.startupSessionRestore.catch(() => {});
      return;
    }
    return this.startupSessionRestore;
  }
  async waitForStartupRestore() {
    await this.startupSessionRestore;
  }
  private async restoreOptedInSession() {
    if (this.riskStore) {
      try {
        await this.riskStore.recoverOnStartup();
      } catch {
        // Best-effort startup recovery for stale pending/expired blocked risk state.
      }
    }
    if (!this.enabled()) return;
    if (this.options.vault?.loadForAutoRestore) {
      try {
        await this.change(async () => {
          if (this.destroyed || !this.enabled()) return;
          const generation = this.generation;
          let restored:
            | {
                autoRestore: boolean;
                needsReconnect: boolean;
                cookies: XhsSessionCookies | null;
              }
            | undefined;
          try {
            restored = await this.options.vault!.loadForAutoRestore!();
            if (!restored.cookies) {
              this.persistence = {
                autoRestore: restored.autoRestore,
                needsReconnect: restored.needsReconnect,
                restoreFailed: false,
              };
              return;
            }
            const next = checkedXhsCookies(restored.cookies);
            try {
              await this.applyRestoredSession(
                next,
                {
                  autoRestore: restored.autoRestore,
                  needsReconnect: false,
                },
                generation,
              );
            } finally {
              next.a1 = '';
              next.web_session = '';
            }
          } finally {
            if (restored?.cookies) {
              restored.cookies.a1 = '';
              restored.cookies.web_session = '';
            }
          }
        });
      } catch {
        this.persistence.restoreFailed = true;
      }
      return;
    }
    if (!this.options.vault?.policy) return;
    try {
      const policy = await this.options.vault.policy();
      this.persistence = { ...policy, restoreFailed: false };
      if (policy.autoRestore && !policy.needsReconnect) {
        const result = await this.restoreSession();
        if (!result.sessionPresent) this.persistence.restoreFailed = true;
      }
    } catch {
      this.persistence.restoreFailed = true;
    }
  }
  async savedSession() {
    await this.startupSessionRestore;
    if (!this.enabled() || !this.options.vault)
      return failure('XHS_VAULT_UNAVAILABLE');
    return this.change(async () => {
      const value = checkedXhsCookies(await this.options.vault!.load());
      return { a1: value.a1, webSession: value.web_session };
    });
  }
  private changing = false;
  private stored: boolean | null = null;
  private verified = false;
  private stopCode?: string;
  private persistedRisk?: string;
  private riskStore?: XhsSourceRiskStore;
  bindRiskStore(store: XhsSourceRiskStore) {
    this.riskStore ??= store;
  }
  /** Called only after a committed, explicitly confirmed history handoff. */
  assertUnboundPolicyInstalled() {
    if (
      !this.riskStore ||
      typeof this.riskStore.assertUnboundRoundAdmission !== 'function'
    )
      throw new Error('SOURCE_POLICY_NOT_INSTALLED');
  }
  async refreshAfterHistoryHandoff() {
    if (!this.riskStore) return failure('XHS_SOURCE_RISK_UNAVAILABLE');
    const risk = await this.riskStore.read();
    this.persistedRisk = risk;
    if (
      !risk &&
      [
        'XHS_SOURCE_HISTORY_REVIEW_REQUIRED',
        'XHS_SOURCE_RISK_REVIEW_REQUIRED',
      ].includes(this.stopCode ?? '')
    )
      this.stopCode = undefined;
  }
  private channelDatabase?: () => string;
  bindChannelDatabase(database: () => string) {
    this.channelDatabase ??= database;
  }
  private readonly adapter: RedbookSubscriptionAdapter;
  private readonly mediaTransport: RedbookMediaTransport;
  private readonly requestAttempts = {
    instanceId: randomUUID(),
    profiles: 0,
    lists: 0,
    details: 0,
    media: 0,
    shortLinks: 0,
    comments: 0,
    replies: 0,
  };
  constructor(private readonly options: RuntimeOptions) {
    const api =
      options.api ??
      createRedbookHttpTransport(undefined, (stage, status, notSent) =>
        this.observeSourceStage(stage, status, notSent),
      );
    const media = options.media ?? createXhsMediaTransport();
    const shortLinks = options.shortLinks ?? fetchXhsShortLink;
    const signal = (other?: AbortSignal) =>
      other
        ? AbortSignal.any([this.sessionAbort.signal, other])
        : this.sessionAbort.signal;
    const client = new RedbookClient({
      cookies: () => {
        this.requireSession();
        return { ...this.cookies! };
      },
      transport: async (request) => {
        const group = this.wholeSourceGroup.getStore();
        if (group) {
          const url = new URL(request.url);
          const route = url.pathname;
          if (route === '/api/sns/web/v1/user/otherinfo') {
            if (
              (group.generationId && group.phase !== 'profile') ||
              request.method !== 'GET' ||
              url.searchParams.get('target_user_id') !== group.authorId
            )
              return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
          } else if (route === '/api/sns/web/v1/user_posted') {
            if (
              (group.generationId && group.phase !== 'list') ||
              request.method !== 'GET' ||
              url.searchParams.get('user_id') !== group.authorId
            )
              return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
          } else if (route === '/api/sns/web/v1/feed') {
            let body: any;
            try {
              body = JSON.parse(request.body || '');
            } catch {
              return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
            }
            if (
              request.method !== 'POST' ||
              !group.noteId ||
              body?.source_note_id !== group.noteId ||
              !['detail', 'metrics'].includes(group.phase)
            )
              return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
          } else return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
        }
        const reviewed = this.reviewedSingle.getStore();
        if (reviewed) {
          let body: any;
          try {
            body = JSON.parse(request.body || '');
          } catch {
            return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
          }
          if (
            request.method !== 'POST' ||
            new URL(request.url).pathname !== '/api/sns/web/v1/feed' ||
            body?.source_note_id !== reviewed.scope.noteId
          )
            return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
        }
        const context = this.reviewedContext.getStore();
        if (context) {
          const url = new URL(request.url);
          const matchesList =
            context.binding.phase === 'list' &&
            url.pathname === '/api/sns/web/v1/user_posted' &&
            url.searchParams.get('user_id') === context.binding.authorId;
          const matchesProfile =
            context.binding.phase === 'profile' &&
            url.pathname === '/api/sns/web/v1/user/otherinfo' &&
            url.searchParams.get('target_user_id') === context.binding.authorId;
          if (request.method !== 'GET' || (!matchesList && !matchesProfile))
            return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
        }
        const recovery = this.limitedRecoveryScope.getStore();
        if (recovery) {
          let body: any;
          try {
            body = JSON.parse(request.body || '');
          } catch {
            return failure('XHS_URL_INVALID');
          }
          if (
            recovery.started ||
            request.method !== 'POST' ||
            new URL(request.url).pathname !== '/api/sns/web/v1/feed' ||
            body?.source_note_id !== recovery.noteId
          )
            return failure('XHS_SOURCE_RISK_REVIEW_REQUIRED');
          await this.limitedRecoveryStore!.start(
            recovery.owner,
            recovery.noteId,
          );
          recovery.started = true;
        }
        const route = new URL(request.url).pathname;
        const charge: Charge = route.endsWith('/user/otherinfo')
          ? 'profile'
          : route.endsWith('/user_posted')
            ? 'list'
            : group?.phase === 'metrics'
              ? 'metrics'
              : 'detail';
        let scoped: TaskSourceScope | undefined;
        const task = this.taskSourceContext.getStore();
        if (
          task?.owner &&
          !group &&
          !reviewed &&
          !context &&
          !recovery &&
          this.sourceAdmission &&
          this.sourceDispatch
        ) {
          const url = new URL(request.url);
          let phase: TaskSourceScope['phase'] | undefined,
            target = '',
            cursor = '';
          if (
            request.method === 'GET' &&
            route === '/api/sns/web/v1/user/otherinfo'
          ) {
            phase = 'profile';
            target = url.searchParams.get('target_user_id') ?? '';
          } else if (
            request.method === 'GET' &&
            route === '/api/sns/web/v1/user_posted'
          ) {
            phase = 'list';
            target = url.searchParams.get('user_id') ?? '';
            cursor = url.searchParams.get('cursor') ?? '';
          } else if (
            request.method === 'POST' &&
            route === '/api/sns/web/v1/feed'
          ) {
            let body: any;
            try {
              body = JSON.parse(request.body ?? '');
            } catch {
              body = undefined;
            }
            if (typeof body?.source_note_id === 'string') {
              phase = 'detail';
              target = body.source_note_id;
            }
          } else if (
            request.method === 'GET' &&
            (route === '/api/sns/web/v2/comment/page' ||
              route === '/api/sns/web/v2/comment/sub/page')
          ) {
            phase = route.endsWith('/sub/page') ? 'replies' : 'comments';
            target = url.searchParams.get('note_id') ?? '';
            cursor = url.searchParams.get('cursor') ?? '';
          }
          if (
            phase &&
            /^[a-zA-Z0-9_-]{1,128}$/.test(target) &&
            cursor.length <= 4096
          ) {
            const rootId =
              phase === 'replies'
                ? (url.searchParams.get('root_comment_id') ?? '')
                : undefined;
            const cursorHash = createHash('sha256')
              .update(
                phase === 'comments' || phase === 'replies'
                  ? JSON.stringify([rootId ?? '', cursor])
                  : cursor,
              )
              .digest('hex');
            scoped = {
              taskId: task.taskId,
              creatorId: task.creatorId,
              phase,
              target,
              cursorHash,
              ...(phase === 'comments' || phase === 'replies'
                ? { cursor, rootId }
                : task.contextRestore && phase === 'list'
                  ? { cursor, contextRestore: true }
                  : {}),
              fingerprint: taskSourceFingerprint(
                task.creatorId,
                phase,
                target,
                cursorHash,
              ),
              owner: task.owner,
            };
            task.current = scoped;
          }
        }
        return this.guardTransport(
          () =>
            (() => {
              const route = new URL(request.url).pathname;
              if (route.endsWith('/user/otherinfo'))
                this.requestAttempts.profiles++;
              else if (route.endsWith('/user_posted'))
                this.requestAttempts.lists++;
              else if (route.endsWith('/feed')) this.requestAttempts.details++;
              else if (route.endsWith('/comment/page'))
                this.requestAttempts.comments++;
              else if (route.endsWith('/comment/sub/page'))
                this.requestAttempts.replies++;
              if (task?.diagnostic)
                task.diagnostic.dispatched = 'transport-entered';
              this.observeSourceStage('transport');
              return api({ ...request, signal: signal(request.signal) }).then(
                (value) => {
                  this.observeSourceStage('response', value.status);
                  if (group?.generationId) {
                    const reason = redbookResponseReason(
                      value.status,
                      value.body,
                    );
                    if (reason) {
                      this.stopCode = `XHS_SOURCE_${reason.toUpperCase()}_BLOCKED`;
                      this.verified = false;
                    }
                  }
                  return value;
                },
              );
            })(),
          charge,
          scoped,
          route.endsWith('/user/otherinfo')
            ? {
                phase: 'profile',
                target: 'profile',
                authorId:
                  new URL(request.url).searchParams.get('target_user_id') ?? '',
              }
            : route.endsWith('/user_posted')
              ? {
                  phase: 'list',
                  target:
                    'cursor:' +
                    createHash('sha256')
                      .update(
                        new URL(request.url).searchParams.get('cursor') ?? '',
                      )
                      .digest('hex'),
                  authorId:
                    new URL(request.url).searchParams.get('user_id') ?? '',
                }
              : route.endsWith('/feed')
                ? {
                    phase: 'detail',
                    target: JSON.parse(request.body || '{}').source_note_id,
                  }
                : undefined,
        );
      },
    });
    this.mediaTransport = (url, request) => {
      const task = this.taskSourceContext.getStore();
      let scoped: TaskSourceScope | undefined;
      if (
        task?.owner &&
        task.mediaNoteKey &&
        !this.wholeSourceGroup.getStore() &&
        this.sourceAdmission &&
        this.sourceDispatch
      ) {
        const target = createHash('sha256').update(url.href).digest('hex'),
          cursorHash = createHash('sha256')
            .update(task.mediaNoteKey)
            .digest('hex');
        scoped = {
          taskId: task.taskId,
          creatorId: task.creatorId,
          phase: 'media',
          target,
          cursorHash,
          noteKey: task.mediaNoteKey,
          fingerprint: taskSourceFingerprint(
            task.creatorId,
            'media',
            target,
            cursorHash,
          ),
          owner: task.owner,
        };
        task.current = scoped;
      }
      return this.guardTransport(
        () => {
          if (task?.diagnostic)
            task.diagnostic.dispatched = 'transport-entered';
          this.observeSourceStage('transport');
          this.requestAttempts.media++;
          return media(url, {
            ...request,
            signal: AbortSignal.any([
              signal(request.signal),
              AbortSignal.timeout(10_000),
            ]),
          });
        },
        'media',
        scoped,
        task?.mediaNoteKey || this.fullHistoryNote.getStore()
          ? {
              phase: 'media',
              target:
                (task?.mediaNoteKey
                  ? JSON.parse(task.mediaNoteKey)[2]
                  : this.fullHistoryNote.getStore()) +
                ':' +
                createHash('sha256').update(url.href).digest('hex'),
            }
          : undefined,
      );
    };
    this.adapter = new RedbookSubscriptionAdapter(
      client,
      {
        profileParser: options.profileParser
          ? (raw, id) => {
              this.observeSourceStage('parse');
              return options.profileParser!(raw, id);
            }
          : undefined,
        shortLinks: new XhsShortLinkResolver(async (url, request) => {
          const group = this.wholeSourceGroup.getStore();
          if (group && (!group.generationId || group.phase !== 'profile'))
            return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
          return this.guardTransport(
            () =>
              (() => {
                this.observeSourceStage('transport');
                this.requestAttempts.shortLinks++;
                return shortLinks(url, {
                  ...request,
                  signal: signal(request.signal),
                });
              })(),
            group ? 'profile' : undefined,
          );
        }),
      },
      this.mediaTransport,
    );
  }
  private async guardTransport<T>(
    operation: () => Promise<T>,
    charge?: Charge,
    scoped?: TaskSourceScope,
    physical?: { phase: RoundPhase; target: string; authorId?: string },
  ) {
    const taskId = scoped?.taskId ?? this.taskSourceContext.getStore()?.taskId;
    try {
      const execute = () =>
        this.guardTransportOwned(operation, charge, scoped, physical);
      if (!this.channelDatabase) return execute();
      return await withChannelExecution(
        'xiaohongshu',
        execute,
        fullHistoryContext.getStore()
          ? { kind: 'xhs-whole', id: fullHistoryContext.getStore()!.jobId }
          : taskId
            ? { kind: 'xhs-task', id: taskId }
            : undefined,
        this.channelDatabase(),
      );
    } catch (error) {
      if (error instanceof Error && /^CHANNEL_/.test(error.message))
        throw new XhsPreDispatchError('XHS_LIVE_ACCESS_DISABLED');
      throw error;
    }
  }
  private async guardTransportOwned<T>(
    operation: () => Promise<T>,
    charge?: Charge,
    scoped?: TaskSourceScope,
    physical?: { phase: RoundPhase; target: string; authorId?: string },
  ) {
    const full = fullHistoryContext.getStore();
    if (full) {
      if (
        !physical ||
        !this.fullHistoryWriter ||
        !this.fullHistoryReader ||
        !this.fullHistoryLegacyGuard ||
        unboundRoundContext.getStore()
      )
        return failure('XHS_SOURCE_RISK_REVIEW_REQUIRED');
      this.assertFullScopeSession(full.sessionBinding);
      if (
        ['profile', 'list'].includes(physical.phase) &&
        physical.authorId !== full.authorId
      )
        return failure('XHS_AUTHOR_MISMATCH');
      const request = {
        operationId: randomUUID(),
        taskId: full.jobId,
        creatorId: full.creatorId,
        phase: physical.phase,
        target: physical.target,
      };
      for (;;) {
        this.assertFullScopeSession(full.sessionBinding);
        const delay = await this.fullHistoryReader((tx) =>
          fullHistoryNextDelay(tx, full.reviewId, full.jobId, full.creatorId),
        );
        if (delay > 0) {
          await this.waitForSourceRate(delay);
          continue;
        }
        try {
          const result = await dispatchFullHistoryRequest(
            this.fullHistoryWriter,
            request,
            {
              ready: () => {
                this.assertFullScopeSession(full.sessionBinding);
              },
              send: async () => {
                try {
                  await this.riskStore?.assertUnboundRoundAdmission();
                  await this.fullHistoryLegacyGuard!({
                    taskId: full.jobId,
                    creatorId: full.creatorId,
                  });
                  this.assertFullScopeSession(full.sessionBinding);
                } catch (error) {
                  throw new XhsPreDispatchError(
                    error instanceof XhsSubscriptionError
                      ? error.code
                      : 'XHS_SOURCE_RISK_REVIEW_REQUIRED',
                  );
                }
                this.observeSourceStage('transport');
                return operation();
              },
              response: (value: any) => {
                const reason = redbookResponseReason(
                  value.status,
                  physical.phase === 'media' ? undefined : value.body,
                );
                const platformCode = reason
                  ? `XHS_SOURCE_${reason.toUpperCase()}_BLOCKED`
                  : undefined;
                if (platformCode) {
                  this.stopCode = platformCode;
                  this.verified = false;
                }
                let noteIds: string[] | undefined;
                if (physical.phase === 'list') {
                  let payload = value.body;
                  if (typeof payload === 'string')
                    payload = JSON.parse(payload);
                  noteIds = platformCode
                    ? []
                    : (payload?.data?.notes ?? []).map(
                        (n: any) => n.note_id ?? n.id,
                      );
                  if (
                    !Array.isArray(noteIds) ||
                    noteIds.length > 60 ||
                    noteIds.some(
                      (id) =>
                        typeof id !== 'string' ||
                        !/^[A-Za-z0-9_-]{1,128}$/.test(id),
                    )
                  )
                    throw new Error('XHS_DETAIL_PARSE_FAILED');
                }
                return { noteIds, platformCode, status: value.status };
              },
              notSent: (error: unknown) => error instanceof XhsPreDispatchError,
            },
          );
          if (physical.phase === 'detail') {
            const admission = this.budgetScope.getStore();
            if (admission)
              admission.receivedFullDetail = {
                operationId: request.operationId,
                reviewId: full.reviewId,
                taskId: request.taskId,
                creatorId: request.creatorId,
                target: request.target,
              };
          }
          return result;
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === 'XHS_REQUEST_RATE_PAUSED'
          ) {
            await this.waitForSourceRate(250);
            continue;
          }
          throw error;
        }
      }
    }
    try {
      this.requireSession();
    } catch (error) {
      const admission = this.budgetScope.getStore();
      if (admission) admission.failure = error;
      throw error;
    }
    const context = this.reviewedContext.getStore();
    if (context) {
      if (context.started || charge !== context.binding.phase)
        return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
      context.started = true;
      const generation = this.generation,
        signal = this.sessionAbort.signal;
      return context.dispatch(async () => {
        await this.riskStore?.assertUnboundRoundAdmission();
        this.reviewedReadyCheck()();
        if (generation !== this.generation || signal.aborted)
          return failure('XHS_SESSION_CHANGED');
        return operation();
      });
    }
    const reviewed = this.reviewedSingle.getStore();
    if (reviewed) {
      if (
        reviewed.started ||
        charge !== 'detail' ||
        !['detail', 'metrics'].includes(reviewed.scope.phase)
      )
        return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
      reviewed.started = true;
      const generation = this.generation,
        signal = this.sessionAbort.signal;
      return reviewed.dispatch(async () => {
        await this.riskStore?.assertUnboundRoundAdmission();
        this.requireSession();
        if (generation !== this.generation || signal.aborted)
          return failure('XHS_SESSION_CHANGED');
        return operation();
      });
    }
    const generation = this.generation,
      signal = this.sessionAbort.signal;
    const admission = this.budgetScope.getStore();
    const scopes: RequestAdmission[] = [];
    for (let scope = admission; scope; scope = scope.parent)
      if (scope.budget) scopes.push(scope);
    const totalCovered = scopes.some((scope) => scope.sourceTotalCovered);
    const undo: Array<() => Promise<void>> = [];
    let dispatched = false;
    let guardStage:
      | 'budget-check'
      | 'source-admission'
      | 'budget-reserve'
      | 'ready'
      | 'source-dispatch' = 'budget-check';
    const ready = async (tx?: Prisma.TransactionClient) => {
      await this.riskStore?.assertUnboundRoundAdmission(tx);
      const batch = this.batchDispatchScope.getStore();
      if (batch?.isCancelled()) return failure('XHS_TASK_CANCELLED');
      if (batch) await batch.assertReady(tx);
      const recovery = this.limitedRecoveryScope.getStore();
      if (recovery?.isCancelled?.()) return failure('XHS_TASK_CANCELLED');
      if (recovery)
        await this.limitedRecoveryStore!.assertActive(recovery.owner, tx);
      for (const scope of scopes) await scope.budget!.assertReady(tx);
      this.requireSession();
      if (generation !== this.generation || signal.aborted)
        return failure('XHS_SESSION_CHANGED');
    };
    const dispatch = () => {
      const batch = this.batchDispatchScope.getStore();
      if (batch?.isCancelled()) return failure('XHS_TASK_CANCELLED');
      if (this.limitedRecoveryScope.getStore()?.isCancelled?.())
        return failure('XHS_TASK_CANCELLED');
      this.requireSession();
      if (generation !== this.generation || signal.aborted)
        return failure('XHS_SESSION_CHANGED');
      dispatched = true;
      batch?.onDispatch();
      try {
        return operation();
      } catch (error) {
        return Promise.reject(error);
      }
    };
    let result: T;
    try {
      // Reject already-known failures before any reservation, including generic operator caps.
      for (const scope of scopes) await scope.budget!.check(scope.id);
      if (!totalCovered && this.sourceAdmission) {
        guardStage = 'source-admission';
        const release = await this.sourceAdmission(
          scopes.length > 0,
          this.wholeSourceGroup.getStore(),
          ready,
          scoped,
        );
        if (release) undo.push(release);
      }
      guardStage = 'budget-reserve';
      for (const scope of scopes)
        undo.push(await scope.budget!.reserve(scope.id));
      guardStage = 'ready';
      await ready();
      guardStage = 'source-dispatch';
      result = this.sourceDispatch
        ? await this.sourceDispatch(
            dispatch,
            ready,
            this.wholeSourceGroup.getStore(),
            charge,
            scoped,
          )
        : await dispatch();
      this.batchDispatchScope.getStore()?.onReceipt();
    } catch (error) {
      if (!dispatched) {
        const diagnostic = this.taskSourceContext.getStore()?.diagnostic;
        if (diagnostic) {
          diagnostic.guardStage = guardStage;
          diagnostic.guardErrorKind =
            error instanceof TypeError
              ? 'TypeError'
              : error instanceof RangeError
                ? 'RangeError'
                : error instanceof Error
                  ? 'Error'
                  : 'Other';
          const code =
            error && typeof error === 'object' && 'code' in error
              ? error.code
              : undefined;
          if (
            typeof code === 'string' &&
            [
              'XHS_TASK_CANCELLED',
              'XHS_SESSION_CHANGED',
              'XHS_SESSION_REQUIRED',
              'XHS_SESSION_BUSY',
              'XHS_LIVE_ACCESS_DISABLED',
              'XHS_REQUEST_BUDGET_REQUIRED',
              'XHS_REQUEST_BUDGET_EXHAUSTED',
              'XHS_REQUEST_RATE_PAUSED',
              'XHS_SOURCE_RISK_REVIEW_REQUIRED',
              'XHS_STORAGE_FAILED',
              'P2028',
              'P2034',
            ].includes(code)
          )
            diagnostic.guardCode = code;
          Object.assign(diagnostic, sourceTransactionDiagnostic(error));
        }
      }
      // Only a known non-dispatch permits reservation-specific CAS rollback.
      const group = this.wholeSourceGroup.getStore();
      if (
        group?.generationId &&
        error &&
        typeof error === 'object' &&
        'code' in error &&
        typeof error.code === 'string' &&
        /^P\d{4}$/.test(error.code)
      ) {
        group.dispatchFailureCode = 'XHS_STORAGE_FAILED';
        if (admission) admission.failure = error;
      }
      for (const release of dispatched ? [] : undo.reverse()) {
        try {
          await release();
        } catch {
          /* retain conservatively */
        }
      }
      if (!dispatched && admission) {
        admission.failure = error;
        admission.failureBeforeDispatch = true;
      }
      throw error;
    }
    if (generation !== this.generation || signal.aborted)
      return failure('XHS_SESSION_CHANGED');
    this.requireSession();
    return result;
  }
  private enabled() {
    return this.options.enabled() === true;
  }
  private requireSession() {
    if (!this.enabled()) return failure('XHS_LIVE_ACCESS_DISABLED');
    if (
      this.stopCode &&
      !(
        this.stopCode === 'XHS_SOURCE_AUTHENTICATION_BLOCKED' &&
        this.knownAuthProfilePermitted()
      ) &&
      !(
        (this.limitedRecoveryScope.getStore() ||
          this.wholeSourceGroup.getStore() ||
          this.reviewedSingle.getStore() ||
          this.reviewedContext.getStore() ||
          this.taskSourceContext.getStore()?.batchHistoryVerified) &&
        this.stopCode === 'XHS_SOURCE_HISTORY_REVIEW_REQUIRED'
      )
    )
      return failure(this.stopCode);
    if (!this.cookies) return failure('XHS_SESSION_REQUIRED');
  }
  private clearMemory() {
    this.replacementSession = undefined;
    this.restoredKnownSession = undefined;
    this.generation++;
    this.sessionAbort.abort();
    this.sessionAbort = new AbortController();
    if (this.cookies) {
      this.cookies.a1 = '';
      this.cookies.web_session = '';
    }
    this.cookies = undefined;
    this.verified = false;
    this.adapter.clearAccessContext();
    this.scheduledContextRebuild.clear();
    this.transientMedia.clear();
    this.originalLinks.clear();
  }
  private snapshot(code?: string): XhsConnectionStatus {
    const liveEnabled = this.enabled(),
      connected = liveEnabled && !!this.cookies,
      risk = this.stopCode ?? this.persistedRisk;
    return {
      requestAttempts: { ...this.requestAttempts },
      persistence: {
        ...this.persistence,
        needsReconnect:
          this.persistence.needsReconnect ||
          this.stopCode === 'XHS_SOURCE_AUTHENTICATION_BLOCKED',
      },
      liveEnabled,
      connected,
      sessionPresent: !!this.cookies,
      riskCode: risk,
      stored: liveEnabled ? this.stored : null,
      verified: connected && this.verified && !risk,
      canConnect: liveEnabled,
      canPersist: liveEnabled && !!this.options.vault,
      restartRequiresReparse: !(
        this.persistence.autoRestore &&
        !this.persistence.needsReconnect &&
        !this.persistence.restoreFailed
      ),
      code:
        code ??
        (!liveEnabled
          ? 'XHS_LIVE_ACCESS_DISABLED'
          : (risk ?? (!connected ? 'XHS_SESSION_REQUIRED' : undefined))),
      message: !liveEnabled
        ? '真实访问尚未启用；未读取凭据。'
        : risk
          ? risk === 'XHS_SOURCE_HISTORY_REVIEW_REQUIRED'
            ? '历史来源状态需要核查；未确认前不会发起来源请求。'
            : risk === 'XHS_SOURCE_RISK_REVIEW_REQUIRED'
              ? '来源操作仍在进行或结果未确认；请等待或核查后再操作。'
              : risk === 'XHS_SOURCE_RISK_UNAVAILABLE'
                ? '本机来源风险状态暂不可用；来源请求已停止。'
                : risk === 'XHS_SOURCE_UNKNOWN_REJECTION_BLOCKED'
                  ? '来源 API 拒绝了请求，原因尚不明确；采集已停止。网页可访问不代表此接口可用，请先核查来源状态。'
                  : risk === 'XHS_SOURCE_VERIFICATION_BLOCKED'
                    ? '来源明确提示需要验证；重新连接或手动重置风控状态后可重试。'
                    : '当前来源处于风控冷却或暂停状态；重新连接或手动重置可解除限制。'
          : !connected
            ? '尚未连接；请由本机页面明确提供会话或恢复受保护记录。'
            : '本机会话已就绪；不代表平台已确认登录。重启后需重新解析链接。',
    };
  }
  async connectionStatus() {
    await this.startupSessionRestore;
    const useInspect =
      this.enabled() && typeof this.options.vault?.inspect === 'function';
    if (!useInspect && this.options.vault?.policy) {
      try {
        this.persistence = {
          ...this.persistence,
          ...(await this.options.vault.policy()),
        };
      } catch {
        this.persistence.restoreFailed = true;
      }
    }
    if (this.riskStore) {
      try {
        const persisted = await this.riskStore.read();
        if (
          persisted === 'XHS_SOURCE_RISK_REVIEW_REQUIRED' &&
          this.activeRiskOwners.size > 0
        ) {
          const owner = await this.riskStore.readPendingOwner?.();
          this.persistedRisk =
            owner && this.activeRiskOwners.has(owner) ? undefined : persisted;
        } else {
          this.persistedRisk = persisted;
        }
        if (!this.persistedRisk && this.stopCode) {
          this.stopCode = undefined;
          if (this.sessionAbort.signal.aborted && this.cookies) {
            this.sessionAbort = new AbortController();
          }
        }
      } catch {
        this.stopCode ??= 'XHS_SOURCE_RISK_UNAVAILABLE';
      }
    } else if (this.options.requirePersistentRisk) {
      this.stopCode ??= 'XHS_SOURCE_RISK_UNAVAILABLE';
    }
    if (!this.enabled()) return this.snapshot();
    if (this.options.vault) {
      if (this.options.vault.inspect) {
        try {
          const inspected = await this.options.vault.inspect();
          this.persistence = {
            ...this.persistence,
            autoRestore: inspected.autoRestore,
            needsReconnect: inspected.needsReconnect,
          };
          this.stored = inspected.stored;
        } catch {
          this.persistence.restoreFailed = true;
          this.stored = null;
          return this.snapshot('XHS_VAULT_OPERATION_FAILED');
        }
      } else {
        try {
          this.stored = (await this.options.vault.status()).stored;
        } catch {
          this.stored = null;
          return this.snapshot('XHS_VAULT_OPERATION_FAILED');
        }
      }
    }
    return this.snapshot();
  }
  capability() {
    const status = this.snapshot(),
      ready =
        status.liveEnabled &&
        status.connected &&
        !this.stopCode &&
        !this.persistedRisk;
    return {
      sourceConfigured: ready,
      canSubscribe: ready,
      canRefresh: ready,
      canDownload: ready,
      canCollectComments: ready && this.options.commentsEnabled?.() === true,
      liveEnabled: status.liveEnabled,
      connected: status.connected,
      restartRequiresReparse: !(
        this.persistence.autoRestore &&
        !this.persistence.needsReconnect &&
        !this.persistence.restoreFailed
      ),
      message: status.message,
    };
  }
  private async change<T>(operation: () => Promise<T>) {
    if (this.changing) return failure('XHS_SESSION_BUSY');
    this.changing = true;
    try {
      return await operation();
    } finally {
      this.changing = false;
    }
  }
  async connectSession(input: {
    a1: string;
    webSession: string;
    persist?: boolean;
    replaceSaved?: boolean;
    autoRestore?: boolean;
  }) {
    await this.startupSessionRestore;
    if (!this.enabled()) return failure('XHS_LIVE_ACCESS_DISABLED');
    if (
      !input.persist &&
      (input.replaceSaved || input.autoRestore !== undefined)
    )
      return failure('XHS_SESSION_INPUT_INVALID');
    return this.change(async () => {
      const next = checkedXhsCookies({
        a1: input.a1,
        web_session: input.webSession,
      });
      let persisted = false;
      try {
        if (input.persist) {
          if (!this.options.vault) return failure('XHS_VAULT_UNAVAILABLE');
          try {
            if (input.replaceSaved && this.options.vault.replace) {
              await this.options.vault.replace(next);
            } else {
              await this.options.vault.store(next);
            }
            if (this.options.vault.configureRestore)
              await this.options.vault.configureRestore(
                input.autoRestore === true,
              );
            if (this.options.vault.clearNeedsReconnect)
              await this.options.vault.clearNeedsReconnect();
            if (this.options.vault.policy)
              this.persistence = {
                ...(await this.options.vault.policy()),
                needsReconnect: false,
                restoreFailed: false,
              };
            persisted =
              !!this.options.vault.configureRestore &&
              !!this.options.vault.policy &&
              !this.persistence.needsReconnect &&
              this.persistence.autoRestore === (input.autoRestore === true);
            this.stored = true;
          } catch {
            return failure('XHS_VAULT_OPERATION_FAILED');
          }
        } else if (this.options.vault?.clearNeedsReconnect) {
          await this.options.vault.clearNeedsReconnect().catch(() => undefined);
        }
        if (!this.enabled()) return failure('XHS_LIVE_ACCESS_DISABLED');
        this.clearMemory();
        this.cookies = { ...next };
        this.stopCode = undefined;
        this.persistedRisk = undefined;
        this.persistence.needsReconnect = false;
        this.persistence.restoreFailed = false;
        if (this.riskStore) {
          await this.riskStore.clear();
        }
        this.replacementSession = {
          binding: createHash('sha256').update(randomUUID()).digest('hex'),
          connectedAt: Date.now(),
          persisted,
          ...(persisted ? { autoRestore: input.autoRestore === true } : {}),
        };
        return this.snapshot();
      } finally {
        next.a1 = '';
        next.web_session = '';
      }
    });
  }
  private async applyRestoredSession(
    next: XhsSessionCookies,
    restoredPolicy: { autoRestore: boolean; needsReconnect: boolean },
    generation: number,
  ) {
    if (this.destroyed || generation !== this.generation)
      return failure('XHS_SESSION_CHANGED');
    if (!this.enabled()) return failure('XHS_LIVE_ACCESS_DISABLED');
    this.clearMemory();
    this.cookies = { ...next };
    this.stored = true;
    this.persistence = {
      autoRestore: restoredPolicy.autoRestore,
      needsReconnect: false,
      restoreFailed: false,
    };
    // Restoring previously saved cookies must never bypass persisted source risk cooldowns.
    if (this.riskStore) {
      try {
        const persisted = await this.riskStore.read();
        this.persistedRisk = persisted;
        this.stopCode = persisted;
      } catch {
        this.stopCode ??= 'XHS_SOURCE_RISK_UNAVAILABLE';
      }
    }
    this.restoredKnownSession = {
      binding: createHash('sha256').update(randomUUID()).digest('hex'),
      connectedAt: Date.now(),
      restorePolicy: {
        autoRestore: restoredPolicy.autoRestore,
        needsReconnect: false,
      },
    };
    return this.snapshot();
  }
  async restoreSession() {
    if (this.destroyed) return failure('XHS_SESSION_CHANGED');
    if (!this.enabled()) return failure('XHS_LIVE_ACCESS_DISABLED');
    return this.change(async () => {
      if (!this.options.vault) return failure('XHS_VAULT_UNAVAILABLE');
      const generation = this.generation;
      let next: XhsSessionCookies | undefined;
      let restoredPolicy: { autoRestore: boolean; needsReconnect: boolean };
      try {
        try {
          next = checkedXhsCookies(await this.options.vault.load());
          if (this.options.vault.clearNeedsReconnect)
            await this.options.vault.clearNeedsReconnect();
          restoredPolicy = this.options.vault.policy
            ? await this.options.vault.policy()
            : {
                autoRestore: this.persistence.autoRestore,
                needsReconnect: false,
              };
          restoredPolicy = { ...restoredPolicy, needsReconnect: false };
        } catch {
          return failure('XHS_VAULT_OPERATION_FAILED');
        }
        return await this.applyRestoredSession(
          next,
          restoredPolicy,
          generation,
        );
      } finally {
        if (next) {
          next.a1 = '';
          next.web_session = '';
        }
      }
    });
  }
  async sourceRiskStatus() {
    if (!this.riskStore) {
      return {
        state: this.stopCode ? 'blocked' : 'clear',
        code: this.stopCode ?? null,
        httpStatus: null,
        endpoint: null,
        retryAfterMs: 0,
      };
    }
    const status = await this.riskStore.status();
    if (status.state === 'clear') {
      this.persistedRisk = undefined;
      if (this.stopCode) {
        this.stopCode = undefined;
        if (this.sessionAbort.signal.aborted && this.cookies) {
          this.sessionAbort = new AbortController();
        }
      }
    }
    return status;
  }
  async resetSourceRisk() {
    await this.startupSessionRestore;
    this.stopCode = undefined;
    this.persistedRisk = undefined;
    this.persistence.needsReconnect = false;
    this.persistence.restoreFailed = false;
    if (this.sessionAbort.signal.aborted && this.cookies) {
      this.sessionAbort = new AbortController();
    }
    if (this.riskStore) {
      await this.riskStore.reset();
    }
    if (this.options.vault?.clearNeedsReconnect) {
      await this.options.vault.clearNeedsReconnect().catch(() => undefined);
    }
    return this.connectionStatus();
  }
  async disconnectSession() {
    await this.startupSessionRestore;
    return this.change(async () => {
      this.clearMemory();
      try {
        await this.options.vault?.disconnect();
        this.stored = false;
        return this.snapshot();
      } catch {
        this.stored = null;
        return this.snapshot('XHS_DISCONNECT_INCOMPLETE');
      }
    });
  }
  private async withSession<T>(operation: () => Promise<T>): Promise<T> {
    // This gate precedes risk.begin(), budget reservation and the adapter's
    // transport envelope. A local pause must never fabricate an unknown request.
    if (!this.channelDatabase) return this.withSessionInChannel(operation);
    const full = fullHistoryContext.getStore();
    const taskId = this.taskSourceContext.getStore()?.taskId;
    try {
      return await withChannelExecution(
        'xiaohongshu',
        () => this.withSessionInChannel(operation),
        full
          ? { kind: 'xhs-whole', id: full.jobId }
          : taskId
            ? { kind: 'xhs-task', id: taskId }
            : undefined,
        this.channelDatabase(),
      );
    } catch (error) {
      if (error instanceof Error && /^CHANNEL_/.test(error.message))
        throw new XhsPreDispatchError('XHS_LIVE_ACCESS_DISABLED');
      throw error;
    }
  }
  private async withSessionInChannel<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    await this.startupSessionRestore;
    if (!this.budgetScope.getStore())
      return this.budgetScope.run({ id: '' }, () =>
        this.withSession(operation),
      );
    this.activeSourceSessions++;
    try {
      return await this.withSessionOwned(operation);
    } finally {
      this.activeSourceSessions--;
    }
  }
  private async withSessionOwned<T>(operation: () => Promise<T>): Promise<T> {
    if (this.stopCode && this.riskStore) {
      try {
        const persisted = await this.riskStore.read();
        this.persistedRisk = persisted;
        if (!persisted) {
          this.stopCode = undefined;
          if (this.sessionAbort.signal.aborted && this.cookies) {
            this.sessionAbort = new AbortController();
          }
        }
      } catch {
        // Keep existing stopCode if risk store is unavailable.
      }
    }
    try {
      this.requireSession();
    } catch (error) {
      if (error instanceof XhsSubscriptionError)
        throw new XhsPreDispatchError(error.code);
      throw error;
    }
    const full = fullHistoryContext.getStore();
    if (full) this.assertFullScopeSession(full.sessionBinding);
    const generation = this.generation;
    const admission = this.budgetScope.getStore();
    if (admission) {
      delete admission.failure;
      delete admission.failureBeforeDispatch;
      delete admission.receivedFullDetail;
    }
    if (!this.riskStore && this.options.requirePersistentRisk)
      throw new XhsPreDispatchError('XHS_SOURCE_RISK_UNAVAILABLE');
    const taskScope = this.taskSourceContext.getStore();
    const needsRiskGate =
      !!this.riskStore &&
      !this.limitedRecoveryScope.getStore() &&
      !this.wholeSourceGroup.getStore() &&
      !this.reviewedSingle.getStore() &&
      !this.reviewedContext.getStore() &&
      !fullHistoryContext.getStore();
    const isBackground = !!taskScope;
    let releaseTurn: (() => void) | undefined;
    if (needsRiskGate) {
      if (!isBackground) {
        this.foregroundWaiters++;
        let movedToActive = false;
        try {
          while (this.activeBackgroundSessions.size > 0) {
            await Promise.all([...this.activeBackgroundSessions]);
            this.requireSession();
          }
          this.activeForegroundCount++;
          movedToActive = true;
          this.foregroundWaiters--;
          releaseTurn = () => {
            this.activeForegroundCount--;
            this.notifyForegroundIdle();
          };
          await this.waitForCooldownBeforeRisk(false);
        } catch (error) {
          if (!movedToActive) {
            this.foregroundWaiters--;
            this.notifyForegroundIdle();
          } else {
            releaseTurn?.();
          }
          if (error instanceof XhsSubscriptionError)
            throw new XhsPreDispatchError(error.code);
          throw error;
        }
      } else {
        try {
          await this.waitForCooldownBeforeRisk(true);
        } catch (error) {
          if (error instanceof XhsSubscriptionError)
            throw new XhsPreDispatchError(error.code);
          throw error;
        }
        let resolveBg!: () => void;
        const bgPromise = new Promise<void>((resolve) => {
          resolveBg = resolve;
        });
        this.activeBackgroundSessions.add(bgPromise);
        releaseTurn = () => {
          this.activeBackgroundSessions.delete(bgPromise);
          resolveBg();
        };
      }
    }
    let riskOwner: string | undefined;
    let trackedOwner: string | undefined;
    try {
      if (needsRiskGate) {
        try {
          riskOwner = await this.riskStore!.begin(taskScope);
          trackedOwner = riskOwner;
          this.activeRiskOwners.add(riskOwner);
        } catch (error) {
          const code =
            error instanceof XhsSubscriptionError
              ? error.code
              : 'XHS_SOURCE_RISK_UNAVAILABLE';
          // A live concurrent operation also owns a pending fence. Reject this
          // caller without poisoning the owner; a crash leaves the fence durable.
          if (code !== 'XHS_SOURCE_RISK_REVIEW_REQUIRED') this.stopCode = code;
          throw new XhsPreDispatchError(code);
        }
      }
      if (taskScope) {
        taskScope.owner = riskOwner;
        taskScope.current = undefined;
      }
      try {
        const result = await operation();
        if (generation !== this.generation)
          return failure('XHS_SESSION_CHANGED');
        this.requireSession();
        if (riskOwner) {
          const owner = riskOwner;
          riskOwner = undefined;
          try {
            await this.riskStore!.finish(owner);
          } catch {
            this.stopCode = 'XHS_SOURCE_RISK_UNAVAILABLE';
            return failure(this.stopCode);
          }
          this.persistedRisk = undefined;
        }
        if (
          !this.limitedRecoveryScope.getStore() &&
          !this.wholeSourceGroup.getStore() &&
          !this.reviewedSingle.getStore() &&
          !this.reviewedContext.getStore()
        )
          this.verified = true;
        return result;
      } catch (error) {
        if (
          taskScope?.diagnostic &&
          error instanceof RedbookPauseError &&
          typeof error.httpStatus === 'number' &&
          Number.isInteger(error.httpStatus) &&
          error.httpStatus >= 100 &&
          error.httpStatus <= 599
        )
          taskScope.diagnostic.httpStatus = error.httpStatus;
        if (
          taskScope?.diagnostic &&
          error instanceof RedbookTransportDiagnosticError
        ) {
          taskScope.diagnostic.transportFailure = error.transportFailure;
          if (error.nativeCode)
            taskScope.diagnostic.nativeCode = error.nativeCode;
          if (error.notSent) taskScope.diagnostic.dispatched = false;
        }
        if (
          riskOwner &&
          taskScope?.current?.owner === riskOwner &&
          taskScope.current.phase === 'media' &&
          !taskScope.current.isolatedUnknown &&
          this.scopedMediaFailure &&
          error instanceof XhsMediaError &&
          ['XHS_MEDIA_TRANSPORT_FAILED', 'XHS_MEDIA_TIMEOUT'].includes(
            error.code,
          )
        ) {
          try {
            await this.scopedMediaFailure(taskScope.current);
            taskScope.current.isolatedUnknown = true;
          } catch {
            /* unknown or unconfirmed storage remains globally fenced */
          }
        }
        if (
          error instanceof RedbookPauseError &&
          [
            'authentication',
            'verification',
            'unknown_rejection',
            'permission',
            'signature',
            'rate_limit',
          ].includes(error.reason)
        ) {
          this.platformFailureVersion++;
          this.stopCode = `XHS_SOURCE_${error.reason.toUpperCase()}_BLOCKED`;
          if (error.reason === 'authentication') {
            this.persistence.needsReconnect = true;
            try {
              await this.options.vault?.markExpired?.();
            } catch {
              this.persistence.restoreFailed = true;
            }
          }
          this.verified = false;
          this.sessionAbort.abort();
          this.transientMedia.clear();
          this.adapter.clearAccessContext();
        }
        const isolatedPhase =
          riskOwner &&
          !this.stopCode &&
          taskScope?.current?.owner === riskOwner &&
          taskScope.current.isolatedUnknown &&
          (taskScope.current.phase === 'media'
            ? error instanceof XhsMediaError &&
              ['XHS_MEDIA_TRANSPORT_FAILED', 'XHS_MEDIA_TIMEOUT'].includes(
                error.code,
              )
            : error instanceof RedbookPauseError &&
              error.reason === 'transport')
            ? taskScope.current.phase
            : undefined;
        if (isolatedPhase) {
          riskOwner = undefined;
          this.persistedRisk = undefined;
        }
        // A failed pre-dispatch Prisma transaction has no reliable commit receipt.
        // Preserve its pending owner for local review instead of recording a
        // platform restriction or releasing an unconfirmed reservation.
        const localTransactionUncertain =
          !!riskOwner &&
          admission?.failureBeforeDispatch === true &&
          admission.failure instanceof Prisma.PrismaClientKnownRequestError &&
          admission.failure.code === 'P2028' &&
          !this.stopCode;
        let localAdmissionSettled = false;
        if (
          localTransactionUncertain &&
          taskScope &&
          taskScope.current &&
          taskScope.current.owner === riskOwner &&
          taskScope.current.phase === 'detail' &&
          taskScope.current.preflightConfirmed === true &&
          taskScope.diagnostic?.guardStage === 'source-admission' &&
          this.scopedLocalAdmissionFailure
        ) {
          try {
            await this.scopedLocalAdmissionFailure(taskScope.current);
            localAdmissionSettled = true;
            riskOwner = undefined;
            this.persistedRisk = undefined;
          } catch {
            /* retain pending owner when proof or settlement fails */
          }
        }
        if (localTransactionUncertain && !localAdmissionSettled) {
          riskOwner = undefined;
          this.persistedRisk = 'XHS_SOURCE_RISK_REVIEW_REQUIRED';
        }
        let confirmedFullDetailMismatch = false;
        const fullNote = this.fullHistoryNote.getStore();
        const detailReceipt = admission?.receivedFullDetail;
        if (
          full &&
          fullNote &&
          detailReceipt &&
          detailReceipt.reviewId === full.reviewId &&
          detailReceipt.taskId === full.jobId &&
          detailReceipt.creatorId === full.creatorId &&
          detailReceipt.target === fullNote &&
          this.fullHistoryReader &&
          !this.wholeSourceGroup.getStore() &&
          !this.stopCode &&
          error instanceof XhsDetailIdentityMismatchError
        ) {
          let receivedProof = false;
          try {
            this.assertFullScopeSession(full.sessionBinding);
            receivedProof = await this.fullHistoryReader(async (tx) => {
              const received = await tx.$queryRawUnsafe<
                Array<{ operation_id: string; outcome: string }>
              >(
                "SELECT operation_id,outcome FROM xhs_unbound_owner_requests WHERE operation_id=? AND review_id=? AND task_id=? AND creator_id=? AND phase='detail' AND logical_target=?",
                detailReceipt.operationId,
                full.reviewId,
                full.jobId,
                full.creatorId,
                fullNote,
              );
              const risk = await tx.$queryRawUnsafe<
                Array<{
                  state: string;
                  owner: string | null;
                  code: string | null;
                  http_status: number | null;
                  endpoint: string | null;
                }>
              >(
                "SELECT state,owner,code,http_status,endpoint FROM xhs_source_risk WHERE id='source'",
              );
              return (
                received.length === 1 &&
                received[0].outcome === 'response-received' &&
                risk.length === 1 &&
                risk[0].state === 'clear' &&
                risk[0].owner === null &&
                risk[0].code === null &&
                risk[0].http_status === null &&
                risk[0].endpoint === null
              );
            });
          } catch {
            // No proof of this exact settled response: retain the ordinary stop.
          }
          if (generation !== this.generation)
            return failure('XHS_SESSION_CHANGED');
          if (this.stopCode) return failure(this.stopCode);
          this.assertFullScopeSession(full.sessionBinding);
          confirmedFullDetailMismatch = receivedProof;
        }
        const safeDetailMismatch =
          confirmedFullDetailMismatch ||
          (!!riskOwner &&
            !this.wholeSourceGroup.getStore() &&
            !this.stopCode &&
            error instanceof XhsDetailIdentityMismatchError &&
            taskScope?.current?.owner === riskOwner &&
            taskScope.current.phase === 'detail' &&
            taskScope.current.confirmedResponse === true);
        if (riskOwner) {
          // Only genuine platform-level stops (set on this.stopCode by RedbookPauseError
          // auth/verification/rate_limit/permission/signature/unknown_rejection) block
          // global xhs_source_risk. Single-note parse/detail/media/transport failures
          // release the source gate cleanly so remaining notes/creators continue.
          const code = this.stopCode;
          try {
            await this.riskStore!.finish(
              riskOwner,
              code,
              code && error instanceof RedbookPauseError
                ? { status: error.httpStatus, endpoint: error.endpoint }
                : undefined,
            );
            this.persistedRisk = code;
          } catch {
            this.stopCode = 'XHS_SOURCE_RISK_UNAVAILABLE';
            return failure(this.stopCode);
          }
        }
        if (generation !== this.generation)
          return failure('XHS_SESSION_CHANGED');
        if (!this.enabled()) return failure('XHS_LIVE_ACCESS_DISABLED');
        if (isolatedPhase) throw new XhsTaskSourceUnknownError(isolatedPhase);
        if (localAdmissionSettled)
          throw new XhsPreDispatchError('XHS_LOCAL_PRE_DISPATCH_FAILED');
        if (safeDetailMismatch)
          throw new XhsSourceParseError('XHS_DETAIL_PARSE_FAILED');
        if (
          error instanceof RedbookPreDispatchError ||
          (error instanceof RedbookPauseError &&
            error.reason === 'configuration')
        )
          throw new XhsPreDispatchError('XHS_LOCAL_PRE_DISPATCH_FAILED');
        // RedbookClient intentionally wraps transport failures. Preserve only the
        // local pre-dispatch admission result, never provider text or responses.
        if (!this.stopCode && admission?.failure) throw admission.failure;
        throw error;
      }
    } finally {
      if (trackedOwner) this.activeRiskOwners.delete(trackedOwner);
      releaseTurn?.();
    }
  }
  private async restoreContext(
    authorId: string,
    noteId?: string,
    signal?: AbortSignal,
  ) {
    // Existing manual workflows retain their explicit reparse boundary.
    for (let scope = this.budgetScope.getStore(); scope; scope = scope.parent) {
      if (scope.budget) {
        await this.adapter.restoreContext(authorId, noteId, signal);
        return;
      }
    }
  }
  assertSourceReady() {
    this.requireSession();
  }
  async waitForSourceRate(ms: number) {
    this.requireSession();
    try {
      await waitForRate(ms, undefined, { signal: this.sessionAbort.signal });
    } catch {
      this.requireSession();
      return failure('XHS_SESSION_CHANGED');
    }
    this.requireSession();
  }
  cachedOriginalLink(authorId: string, noteId: string) {
    this.requireSession();
    return this.adapter.cachedOriginalLink(authorId, noteId);
  }
  reviewedCachedOriginalLink(authorId: string, noteId: string) {
    this.reviewedReadyCheck()();
    return this.adapter.cachedOriginalLink(authorId, noteId);
  }
  prepareOriginalLink(
    authorId: string,
    noteId: string,
    refreshContext = false,
  ) {
    this.requireSession();
    const key = JSON.stringify([
      this.generation,
      authorId,
      noteId,
      refreshContext,
    ]);
    const active = this.originalLinks.get(key);
    if (active) return active;
    const pending = this.withSession(() =>
      this.adapter.prepareOriginalLink(authorId, noteId, refreshContext),
    ).finally(() => this.originalLinks.delete(key));
    this.originalLinks.set(key, pending);
    return pending;
  }
  resolve(url: string) {
    return this.withSession(() => this.adapter.resolve(url)).then((value) => {
      this.observeSourceStage('parse');
      return value;
    });
  }
  reviewedReadyCheck() {
    const generation = this.generation;
    return () => {
      if (!this.enabled()) return failure('XHS_LIVE_ACCESS_DISABLED');
      if (!this.cookies) return failure('XHS_SESSION_REQUIRED');
      if (
        this.stopCode &&
        this.stopCode !== 'XHS_SOURCE_HISTORY_REVIEW_REQUIRED' &&
        !(
          this.stopCode === 'XHS_SOURCE_AUTHENTICATION_BLOCKED' &&
          this.knownAuthProfilePermitted()
        )
      )
        return failure(this.stopCode);
      if (generation !== this.generation || this.sessionAbort.signal.aborted)
        return failure('XHS_SESSION_CHANGED');
    };
  }
  private platformFailureVersion = 0;
  reviewedFailureVersion() {
    return this.platformFailureVersion;
  }
  reviewedFailureCode() {
    return this.stopCode &&
      /^XHS_SOURCE_(AUTHENTICATION|VERIFICATION|UNKNOWN_REJECTION|PERMISSION|SIGNATURE|RATE_LIMIT)_BLOCKED$/.test(
        this.stopCode,
      )
      ? this.stopCode
      : undefined;
  }
  validateReviewedInput(raw: string, scope: AttemptScope) {
    const url = xhsPublicInputUrl(raw);
    const match =
      /^\/(?:explore|discovery\/item)\/([a-zA-Z0-9_-]{1,128})\/?$/.exec(
        url.pathname,
      );
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'www.xiaohongshu.com' ||
      match?.[1] !== scope.noteId ||
      !url.searchParams.get('xsec_token') ||
      !sourceOriginalLink(raw, url, scope.noteId)
    )
      return failure('XHS_URL_INVALID');
    return url;
  }
  async listReviewedContext(
    binding: ContextBinding,
    profile: { id: string; profileUrl: string; collectedAt: number },
    cursor: string | null,
    permit: unknown,
  ) {
    const capability = consumeReviewedContextPermit(permit, binding);
    if (
      binding.phase !== 'list' ||
      profile?.id !== binding.authorId ||
      profile.profileUrl !==
        `https://www.xiaohongshu.com/user/profile/${binding.authorId}` ||
      !Number.isSafeInteger(profile.collectedAt) ||
      profile.collectedAt <= 0 ||
      this.reviewedContext.getStore() ||
      this.reviewedSingle.getStore()
    )
      return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
    this.reviewedReadyCheck()();
    this.adapter.restoreDefaultAuthorAccess(binding.authorId);
    return this.reviewedContext.run(
      { binding, started: false, dispatch: capability.dispatch },
      async () => {
        const page = await this.withSession(() =>
          this.adapter.list(binding.authorId, cursor),
        );
        if (
          !this.reviewedContext.getStore()!.started ||
          page.authorId !== binding.authorId
        )
          return failure('XHS_AUTHOR_MISMATCH');
        return page;
      },
    );
  }
  async resolveReviewedContextAuthor(binding: ContextBinding, permit: unknown) {
    const capability = consumeReviewedContextPermit(permit, binding);
    if (
      binding.phase !== 'profile' ||
      this.reviewedContext.getStore() ||
      this.reviewedSingle.getStore()
    )
      return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
    this.reviewedReadyCheck()();
    return this.reviewedContext.run(
      { binding, started: false, dispatch: capability.dispatch },
      async () => {
        const resolved = await this.withSession(() =>
          this.adapter.resolve(
            `https://www.xiaohongshu.com/user/profile/${binding.authorId}`,
          ),
        );
        if (
          !this.reviewedContext.getStore()!.started ||
          resolved.inputKind !== 'profile' ||
          resolved.author.id !== binding.authorId ||
          resolved.author.profileUrl !==
            `https://www.xiaohongshu.com/user/profile/${binding.authorId}`
        )
          return failure('XHS_AUTHOR_MISMATCH');
        return { ...resolved.author, collectedAt: Date.now() };
      },
    );
  }
  async resolveReviewedNote(raw: string, scope: AttemptScope, permit: unknown) {
    const capability = consumeReviewedTransportPermit(permit, scope);
    const url = this.validateReviewedInput(raw, scope);
    if (this.reviewedSingle.getStore())
      return failure('XHS_WHOLE_SOURCE_FENCE_BLOCKED');
    this.reviewedReadyCheck()();
    return this.reviewedSingle.run(
      { scope, started: false, dispatch: capability.dispatch },
      async () => {
        let note: ReturnType<typeof inspectLimitedRecovery> | undefined;
        let media: Parameters<
          NonNullable<Parameters<RedbookSubscriptionAdapter['resolve']>[1]>
        >[1];
        const resolution = await this.withSession(() =>
          this.adapter.resolve(raw, (value, projection) => {
            note = value;
            media = projection;
          }),
        );
        if (
          !this.reviewedSingle.getStore()!.started ||
          !note ||
          resolution.inputKind !== 'note' ||
          note.noteId !== scope.noteId ||
          note.authorId !== scope.authorId ||
          resolution.author.id !== scope.authorId
        )
          return failure('XHS_AUTHOR_MISMATCH');
        if (
          JSON.stringify({ author: resolution.author, note }).includes(
            url.searchParams.get('xsec_token')!,
          )
        )
          return failure('XHS_DETAIL_INCOMPLETE');
        if (
          media &&
          !note.mediaFailure &&
          media.manifest.images.length === note.media.length &&
          media.manifest.images.every(
            (image, i) =>
              image.ordinal === note!.media[i].ordinal &&
              image.resourceKey === note!.media[i].sourceFingerprint,
          )
        ) {
          const id = JSON.stringify([scope.authorId, scope.noteId]);
          if (this.transientMedia.size >= 1000 && !this.transientMedia.has(id))
            this.transientMedia.delete(
              this.transientMedia.keys().next().value!,
            );
          this.transientMedia.set(id, {
            generation: this.generation,
            expiresAt: Date.now() + 600000,
            version: media.manifest.version,
            getUrl: media.getUrl,
          });
        }
        return { author: resolution.author, note };
      },
    );
  }
  async resolveLimitedRecovery(
    raw: string,
    expectedAuthorId: string,
    isCancelled?: () => boolean,
    appendUnknownAttempt = false,
  ) {
    const url = xhsPublicInputUrl(raw);
    const match =
      /^\/(?:explore|discovery\/item)\/([a-zA-Z0-9_-]{1,128})\/?$/.exec(
        url.pathname,
      );
    if (
      url.hostname !== 'www.xiaohongshu.com' ||
      !match ||
      !url.searchParams.get('xsec_token')
    )
      return failure('XHS_URL_INVALID');
    if (!this.enabled()) return failure('XHS_LIVE_ACCESS_DISABLED');
    if (!this.cookies) return failure('XHS_SESSION_REQUIRED');
    if (!this.limitedRecoveryStore)
      return failure('XHS_SOURCE_RISK_UNAVAILABLE');
    if (!this.sourceAdmission || !this.sourceDispatch)
      return failure('XHS_REQUEST_BUDGET_REQUIRED');
    if (this.stopCode && this.stopCode !== 'XHS_SOURCE_HISTORY_REVIEW_REQUIRED')
      return failure(this.stopCode);
    const noteId = match[1];
    if (!sourceOriginalLink(raw, url, noteId))
      return failure('XHS_ORIGINAL_LINK_SOURCE_UNAVAILABLE');
    if (isCancelled?.()) return failure('XHS_TASK_CANCELLED');
    const owner = await (appendUnknownAttempt
      ? this.limitedRecoveryStore.armAppend(noteId, expectedAuthorId)
      : this.limitedRecoveryStore.arm(noteId, expectedAuthorId));
    const scope = { noteId, owner, started: false, isCancelled };
    return this.limitedRecoveryScope.run(scope, async () => {
      let projection: ReturnType<typeof inspectLimitedRecovery> | undefined;
      try {
        const resolution = await this.withSession(() =>
          this.adapter.resolve(raw, (value) => {
            projection = value;
          }),
        );
        if (
          !scope.started ||
          !projection ||
          resolution.inputKind !== 'note' ||
          resolution.author.id !== projection.authorId ||
          projection.authorId !== expectedAuthorId
        )
          return failure('XHS_AUTHOR_MISMATCH');
        const transientToken = url.searchParams.get('xsec_token')!;
        if (
          JSON.stringify({
            author: resolution.author,
            note: projection,
          }).includes(transientToken)
        )
          return failure('XHS_DETAIL_INCOMPLETE');
        const original = this.adapter.cachedOriginalLink(
          expectedAuthorId,
          noteId,
        );
        if (original?.state !== 'ready')
          return failure('XHS_ORIGINAL_LINK_SOURCE_UNAVAILABLE');
        return {
          owner,
          author: resolution.author,
          note: projection,
          originalUrl: original.url,
        };
      } catch (error) {
        try {
          if (
            error instanceof RedbookPauseError &&
            [
              'authentication',
              'verification',
              'unknown_rejection',
              'permission',
              'signature',
              'rate_limit',
            ].includes(error.reason)
          )
            await this.limitedRecoveryStore!.recordRefusal(
              owner,
              `XHS_SOURCE_${error.reason.toUpperCase()}_BLOCKED`,
            );
          else await this.limitedRecoveryStore!.finish(owner, 'unknown');
        } catch {
          /* retain a durable uncertainty fence */
        }
        throw error;
      }
    });
  }
  hasAuthorContext(authorId: string): boolean {
    return this.adapter.hasAuthorContext(authorId);
  }
  hasNoteContext(authorId: string, noteId: string): boolean {
    return this.adapter.hasNoteContext(authorId, noteId);
  }
  /** Rebuild only pages already checkpointed by this scheduled basic task.
   * Each list request still passes the task/source owner and global budget. */
  async restoreScheduledNoteContexts(
    authorId: string,
    cursors: Array<string | null>,
  ) {
    const task = this.taskSourceContext.getStore();
    if (
      !task ||
      !this.sourceAdmission ||
      !this.sourceDispatch ||
      !Array.isArray(cursors) ||
      !cursors.length ||
      cursors.length > 1000 ||
      cursors.some(
        (c) => c !== null && (typeof c !== 'string' || c.length > 4096),
      ) ||
      new Set(cursors.map((c) => c ?? '')).size !== cursors.length
    )
      return failure('XHS_ACCESS_CONTEXT_UNAVAILABLE');
    const digest = createHash('sha256')
      .update(JSON.stringify([authorId, cursors]))
      .digest('hex');
    const existing = this.scheduledContextRebuild.get(task.taskId);
    if (existing && (existing.digest !== digest || existing.stopped))
      return failure('XHS_ACCESS_CONTEXT_UNAVAILABLE');
    const progress = existing ?? {
      digest,
      next: 0,
      stopped: false,
      running: false,
    };
    this.scheduledContextRebuild.set(task.taskId, progress);
    if (progress.next === cursors.length) return;
    if (progress.running)
      throw new XhsSubscriptionError('XHS_REQUEST_RATE_PAUSED');
    progress.running = true;
    try {
      return await this.taskSourceContext.run(
        { ...task, contextRestore: true },
        () =>
          this.withSession(async () => {
            this.adapter.restoreDefaultAuthorAccess(authorId);
            for (; progress.next < cursors.length; progress.next++)
              await this.adapter.list(authorId, cursors[progress.next]);
          }),
      );
    } catch (error) {
      if (
        !(
          error instanceof XhsSubscriptionError &&
          error.code === 'XHS_REQUEST_RATE_PAUSED'
        )
      )
        progress.stopped = true;
      throw error;
    } finally {
      progress.running = false;
    }
  }
  restoreCheckpointAuthorContext(profile: {
    id: string;
    profileUrl: string;
    collectedAt: number;
  }) {
    const scope = this.wholeAuthorization.getStore();
    if (
      !scope?.generationId ||
      scope.authorId !== profile?.id ||
      profile.profileUrl !==
        `https://www.xiaohongshu.com/user/profile/${scope.authorId}` ||
      !Number.isSafeInteger(profile.collectedAt) ||
      profile.collectedAt <= 0
    )
      return failure('XHS_AUTHOR_MISMATCH');
    this.reviewedReadyCheck()();
    this.adapter.restoreDefaultAuthorAccess(profile.id);
  }
  list(authorId: string, cursor: string | null, signal?: AbortSignal) {
    this.checkWholeAuthor(authorId);
    return this.withSession(async () => {
      await this.restoreContext(authorId, undefined, signal);
      return this.adapter.list(authorId, cursor, signal);
    });
  }
  basicDetail(authorId: string, noteId: string, signal?: AbortSignal) {
    this.checkWholeAuthor(authorId, noteId);
    return this.withSession(() =>
      this.restoreContext(authorId, noteId, signal).then(() =>
        this.adapter.basicDetail(authorId, noteId, signal),
      ),
    );
  }
  async basicDetailWithMedia(
    authorId: string,
    noteId: string,
    signal?: AbortSignal,
  ) {
    this.checkWholeAuthor(authorId, noteId);
    const result = await this.withSession(() =>
      this.restoreContext(authorId, noteId, signal).then(() =>
        this.adapter.basicDetailWithMedia(authorId, noteId, signal),
      ),
    );
    if (result.media) {
      const id = JSON.stringify([authorId, noteId]);
      if (this.transientMedia.size >= 1000 && !this.transientMedia.has(id))
        this.transientMedia.delete(this.transientMedia.keys().next().value!);
      this.transientMedia.set(id, {
        generation: this.generation,
        expiresAt: Date.now() + 600000,
        version: result.media.manifest.version,
        getUrl: result.media.getUrl,
      });
    }
    return result;
  }
  withScheduledMediaSession<T>(
    work: (transport: RedbookMediaTransport) => Promise<T>,
    noteKey?: string,
  ) {
    const task = this.taskSourceContext.getStore();
    return task && noteKey
      ? this.taskSourceContext.run({ ...task, mediaNoteKey: noteKey }, () =>
          this.withSession(() => work(this.mediaTransport)),
        )
      : this.withSession(() => work(this.mediaTransport));
  }
  /** Rehydrate only a confirmed receipt's query-free URLs; never infer a signature. */
  restoreReviewedMediaUrls(manifest: XhsMediaManifest, entries: unknown) {
    if (
      !Array.isArray(entries) ||
      entries.length !== manifest.images.length ||
      entries.length > 60
    )
      return;
    const version = createHash('sha256')
      .update(
        JSON.stringify([manifest.authorId, manifest.noteId, manifest.images]),
      )
      .digest('hex');
    if (version !== manifest.version) return;
    const urls = new Map<string, string>();
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i],
        image = manifest.images[i];
      if (
        !e ||
        e.ordinal !== i + 1 ||
        image.ordinal !== i + 1 ||
        e.sourceFingerprint !== image.resourceKey ||
        e.sourceQueryOmitted !== false ||
        typeof e.sourceUrl !== 'string' ||
        e.sourceUrl.length > 8192
      )
        continue;
      try {
        const url = allowedRedbookMediaUrl(e.sourceUrl);
        if (
          url.search ||
          url.hash ||
          createHash('sha256').update(url.href).digest('hex') !==
            image.resourceKey
        )
          continue;
        urls.set(image.resourceKey!, url.href);
      } catch {
        /* unsafe or stale addresses stay pending */
      }
    }
    if (!urls.size) return;
    const id = JSON.stringify([manifest.authorId, manifest.noteId]),
      old = this.transientMedia.get(id),
      now = Date.now();
    const prior =
      old &&
      old.generation === this.generation &&
      old.expiresAt > now &&
      old.version === version
        ? old
        : undefined;
    if (this.transientMedia.size >= 1000 && !this.transientMedia.has(id))
      this.transientMedia.delete(this.transientMedia.keys().next().value!);
    this.transientMedia.set(id, {
      generation: this.generation,
      expiresAt: prior?.expiresAt ?? now + 600000,
      version,
      getUrl: (key) => prior?.getUrl(key) ?? urls.get(key),
    });
  }
  getTransientMediaUrl(
    authorId: string,
    noteId: string,
    version: string,
    resourceKey: string,
  ) {
    if (
      !this.cookies ||
      this.sessionAbort.signal.aborted ||
      (this.stopCode && this.stopCode !== 'XHS_SOURCE_HISTORY_REVIEW_REQUIRED')
    )
      return undefined;
    const id = JSON.stringify([authorId, noteId]),
      entry = this.transientMedia.get(id);
    if (
      !entry ||
      entry.generation !== this.generation ||
      entry.expiresAt <= Date.now() ||
      entry.version !== version
    ) {
      this.transientMedia.delete(id);
      return undefined;
    }
    return entry.getUrl(resourceKey);
  }
  detail(authorId: string, noteId: string, signal?: AbortSignal) {
    this.checkWholeAuthor(authorId, noteId);
    return this.withSession(() =>
      this.restoreContext(authorId, noteId, signal).then(() =>
        this.adapter.detail(authorId, noteId, signal),
      ),
    );
  }
  metrics(authorId: string, noteId?: string) {
    this.checkWholeAuthor(authorId, noteId);
    return this.withSession(async () => {
      await this.restoreContext(authorId, noteId);
      return this.adapter.metrics(authorId, noteId);
    });
  }
  comments(authorId: string, noteId: string, cursor: string, rootId?: string) {
    if (this.options.commentsEnabled?.() !== true)
      return failure('XHS_COMMENT_COLLECTION_DISABLED');
    return this.withSession(() =>
      this.restoreContext(authorId, noteId).then(() =>
        this.adapter.comments(authorId, noteId, cursor, rootId),
      ),
    );
  }
  onModuleDestroy() {
    this.destroyed = true;
    this.clearMemory();
  }
}

export function createLocalXhsSubscriptionRuntime() {
  let vault: XhsSessionVault | undefined;
  const raw = process.env.DATABASE_URL ?? '';
  const writerLease = projectWriterGate().writerForUrl(
    raw,
    path.join(process.cwd(), 'prisma'),
  );
  const database = raw.startsWith('file:')
    ? decodeURIComponent(raw.slice(5).split('?')[0])
    : '';
  const resolvedDatabase = database
    ? path.isAbsolute(database)
      ? database
      : path.resolve(process.cwd(), 'prisma', database)
    : '';
  if (process.platform === 'win32' && resolvedDatabase)
    vault = new XhsDpapiSessionVault(path.dirname(resolvedDatabase));
  const runtime = new XhsSubscriptionRuntime({
    commentsEnabled: () => process.env.XHS_COMMENT_COLLECTION_ENABLED !== '0',
    enabled: () => {
      writerLease?.check();
      return (
        process.env.XHS_SUBSCRIPTION_LIVE_ENABLED === '1' &&
        !privateOnlineMode() &&
        process.env.WEWE_ACCEPTANCE_MODE !== '1'
      );
    },
    vault,
    profileParser: parseXhsProfile,
    requirePersistentRisk: true,
    deferStartupRestore: true,
  });
  if (resolvedDatabase) runtime.bindChannelDatabase(() => resolvedDatabase);
  return runtime;
}
