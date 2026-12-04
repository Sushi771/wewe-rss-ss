type CreatorRefreshResult =
  | string
  | { status: string; failureScope?: string; failedCount?: number };

type RefreshStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type RefreshOutcome = { status: string };

export type PersistentCreatorBatch = {
  id: string;
  archived?: boolean;
  state: 'running' | 'paused' | 'stopped' | 'complete';
  pauseDetail?: {
    code?: string;
    message: string;
    retryAfterMs?: number;
    canResume?: boolean;
    action?: 'open_browser' | 'clear_fence';
  };
  items: Array<{
    position: number;
    creatorId: string;
    operationId: string | null;
    state: 'queued' | 'reserved' | 'complete' | 'partial' | 'cancelled';
    outcome?: unknown;
  }>;
};

/** A retained operation on a cancelled item is an audit identity, never queued work. */
function localCancellationReceipt(
  batchId: string,
  batchState: unknown,
  item: Record<string, unknown>,
) {
  const r = item.outcome as Record<string, unknown> | null;
  return (
    batchState === 'stopped' &&
    !!r &&
    typeof r === 'object' &&
    !Array.isArray(r) &&
    (r.kind === 'xhs-batch-local-cancellation-v1' ||
      (r.kind === 'xhs-batch-local-cancellation-v2' &&
        scheduledCancellationProof(r.scheduledProof, item))) &&
    r.decision === 'cancelled-not-dispatched' &&
    r.batchId === batchId &&
    r.position === item.position &&
    r.creatorId === item.creatorId &&
    r.operationId === item.operationId &&
    typeof item.operationId === 'string' &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(item.operationId) &&
    ['digest', 'taskDigest', 'backupSha256', 'auditDigest'].every(
      (k) => typeof r[k] === 'string' && /^[a-f0-9]{64}$/.test(r[k] as string),
    ) &&
    Number.isSafeInteger(r.confirmedAt) &&
    (r.confirmedAt as number) > 0
  );
}

function scheduledCancellationProof(
  value: unknown,
  item: Record<string, unknown>,
) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  const s = p.legacyStop as Record<string, unknown> | null;
  return (
    Object.keys(p).length === 6 &&
    ['scheduled-list-prepare-v1', 'scheduled-list-admission-v1'].includes(
      p.kind as string,
    ) &&
    typeof p.reviewId === 'string' &&
    p.reviewId.startsWith('scheduled-task-') &&
    typeof p.budgetId === 'string' &&
    p.budgetId.includes(item.operationId as string) &&
    ['reviewDigest', 'budgetDigest'].every(
      (k) => typeof p[k] === 'string' && /^[a-f0-9]{64}$/.test(p[k] as string),
    ) &&
    (s === null ||
      (!!s &&
        typeof s === 'object' &&
        !Array.isArray(s) &&
        s.owner === item.operationId &&
        s.creator_id === item.creatorId &&
        Number.isSafeInteger(s.generation) &&
        (s.generation as number) > 0 &&
        typeof s.started_at === 'string' &&
        /^\d+$/.test(s.started_at) &&
        s.state === 'stopped' &&
        s.outcome === null))
  );
}

/** Validate API enum values before they can drive persistent batch actions. */
export function parsePersistentCreatorBatch(
  value: unknown,
): PersistentCreatorBatch {
  if (!value || typeof value !== 'object')
    throw new Error('Invalid creator batch');
  const batch = value as Record<string, unknown>;
  const state = batch.state;
  if (
    typeof batch.id !== 'string' ||
    !batch.id ||
    (state !== 'running' &&
      state !== 'paused' &&
      state !== 'stopped' &&
      state !== 'complete') ||
    !Array.isArray(batch.items)
  )
    throw new Error('Invalid creator batch');
  const items: PersistentCreatorBatch['items'] = batch.items.map(
    (raw: unknown) => {
      if (!raw || typeof raw !== 'object')
        throw new Error('Invalid creator batch item');
      const item = raw as Record<string, unknown>;
      const state = item.state;
      if (
        typeof item.position !== 'number' ||
        !Number.isSafeInteger(item.position) ||
        item.position < 0 ||
        typeof item.creatorId !== 'string' ||
        !item.creatorId ||
        !(state === 'queued' || state === 'cancelled'
          ? item.operationId === null ||
            (state === 'cancelled' &&
              localCancellationReceipt(batch.id as string, batch.state, item))
          : typeof item.operationId === 'string' && !!item.operationId) ||
        (state !== 'queued' &&
          state !== 'reserved' &&
          state !== 'complete' &&
          state !== 'partial' &&
          state !== 'cancelled')
      )
        throw new Error('Invalid creator batch item');
      return {
        position: item.position,
        creatorId: item.creatorId,
        operationId: item.operationId as string | null,
        state,
        outcome: item.outcome,
      };
    },
  );
  if (batch.archived !== undefined && typeof batch.archived !== 'boolean')
    throw new Error('Invalid archive marker');
  let pauseDetail: PersistentCreatorBatch['pauseDetail'];
  if (batch.pauseDetail !== undefined) {
    if (
      !batch.pauseDetail ||
      typeof batch.pauseDetail !== 'object' ||
      Array.isArray(batch.pauseDetail)
    )
      throw new Error('Invalid pause detail');
    const detail = batch.pauseDetail as Record<string, unknown>;
    if (typeof detail.message !== 'string' || !detail.message.trim())
      throw new Error('Invalid pause detail');
    pauseDetail = {
      message: detail.message,
      ...(typeof detail.code === 'string' && detail.code
        ? { code: detail.code }
        : {}),
      ...(typeof detail.retryAfterMs === 'number' &&
      Number.isFinite(detail.retryAfterMs)
        ? { retryAfterMs: detail.retryAfterMs }
        : {}),
      ...(typeof detail.canResume === 'boolean'
        ? { canResume: detail.canResume }
        : {}),
      ...(detail.action === 'open_browser' || detail.action === 'clear_fence'
        ? { action: detail.action }
        : {}),
    };
  }
  return {
    id: batch.id,
    state,
    items,
    ...(batch.archived === true ? { archived: true } : {}),
    ...(pauseDetail ? { pauseDetail } : {}),
  };
}
export function parseOptionalPersistentCreatorBatch(
  value: unknown,
): PersistentCreatorBatch | null {
  return value === null ? null : parsePersistentCreatorBatch(value);
}

const batchKey = 'xhs-refresh-batch';
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Restore only by inspecting the durable batch, never by creating or advancing. */
export async function inspectPersistentBatch<T extends PersistentCreatorBatch>(
  storage: RefreshStorage,
  status: (id: string) => Promise<T>,
  active: () => Promise<T | null>,
): Promise<T | null> {
  let id: string | null;
  try {
    id = storage.getItem(batchKey);
  } catch {
    throw new Error('无法读取批次身份，已停止。');
  }
  if (id !== null) {
    if (!uuid.test(id)) throw new Error('本地批次身份无效，已停止。');
    const batch = await status(id);
    if (batch.archived === true) {
      if (batch.id !== id) throw new Error('Archived batch identity mismatch');
      storage.removeItem(batchKey);
      return null;
    }
    if (batch.id !== id) throw new Error('批次身份不一致，已停止。');
    return batch;
  }
  const batch = await active();
  if (batch) {
    if (!uuid.test(batch.id)) throw new Error('服务端批次身份无效，已停止。');
    try {
      storage.setItem(batchKey, batch.id);
      if (storage.getItem(batchKey) !== batch.id) throw new Error();
    } catch {
      throw new Error('无法保存批次身份，已停止。');
    }
  }
  return batch;
}

/** Record a client-generated identity before creation; uncertain outcomes remain
 * inspect-only after a reload. An existing or undiscoverable batch blocks create. */
export async function createPersistentBatch<T extends PersistentCreatorBatch>(
  storage: RefreshStorage,
  newId: () => string,
  active: () => Promise<T | null>,
  create: (id: string) => Promise<T>,
): Promise<T> {
  let old: string | null;
  try {
    old = storage.getItem(batchKey);
  } catch {
    throw new Error('无法读取批次身份，已停止。');
  }
  if (old !== null) throw new Error('已有批次身份，请先查看原批次。');
  if (await active()) throw new Error('已有服务端批次，请先查看。');
  const id = newId();
  if (!uuid.test(id)) throw new Error('无法创建批次身份，已停止。');
  try {
    storage.setItem(batchKey, id);
    if (storage.getItem(batchKey) !== id) throw new Error();
  } catch {
    throw new Error('无法保存批次身份，已停止。');
  }
  const batch = await create(id);
  if (batch.id !== id) throw new Error('批次身份不一致，已停止。');
  return batch;
}

/** Clearing identity is a separate user action, permitted only after terminal
 * state has been freshly inspected and still matches the locally saved ID. */
export function forgetTerminalBatch(
  storage: RefreshStorage,
  batch: PersistentCreatorBatch,
) {
  if (!['complete', 'stopped', 'cancelled'].includes(batch.state))
    throw new Error('批次尚未结束，不能清除身份。');
  try {
    const saved = storage.getItem(batchKey);
    if (saved === null) return;
    if (saved !== batch.id) throw new Error();
    storage.removeItem(batchKey);
  } catch {
    throw new Error('无法清除批次身份，已停止。');
  }
}

export function reservedBatchItem(batch: PersistentCreatorBatch | null) {
  if (!batch || batch.state !== 'running') return null;
  const item = batch.items.find(
    (entry) => entry.state === 'reserved' && Boolean(entry.operationId),
  );
  if (!item || !item.operationId) return null;
  return {
    batchId: batch.id,
    position: item.position,
    creatorId: item.creatorId,
    operationId: item.operationId,
  };
}

export type BatchTaskSnapshot = {
  state:
    | 'queued'
    | 'running'
    | 'completed'
    | 'partial'
    | 'blocked'
    | 'cancelled'
    | 'failed';
  collectionStage?: 'listing' | 'details';
  collectionMode?: 'metadata' | 'basic' | 'full';
  total: number;
  completed: number;
  skipped: number;
  failed: number;
  remaining?: number;
  pagesScanned?: number;
  code?: string;
  message?: string;
};

export function batchCompletedCount(batch: PersistentCreatorBatch): number {
  return batch.items.filter((item) =>
    ['complete', 'partial'].includes(item.state),
  ).length;
}

export function batchProgressValue(
  batch: PersistentCreatorBatch,
  activeTask?: BatchTaskSnapshot | null,
): number {
  const finished = batchCompletedCount(batch);
  if (batch.state !== 'running' || !reservedBatchItem(batch) || !activeTask)
    return finished;
  if (activeTask.state === 'queued')
    return Math.min(batch.items.length, finished + 0.1);
  if (activeTask.state === 'running') {
    if (activeTask.collectionStage === 'details') {
      const done =
        activeTask.total > 0
          ? (activeTask.completed + activeTask.failed) / activeTask.total
          : 0;
      return Math.min(
        batch.items.length,
        finished + Math.min(0.95, 0.2 + 0.75 * Math.max(0, Math.min(1, done))),
      );
    }
    const pages = Math.max(0, activeTask.pagesScanned ?? 0);
    return Math.min(
      batch.items.length,
      finished + Math.min(0.85, 0.2 + pages * 0.2),
    );
  }
  return finished;
}

export function formatBatchActiveStep(task?: BatchTaskSnapshot | null): string {
  if (!task || task.state === 'queued') return '准备开始…';
  if (task.state === 'running') {
    if (task.collectionStage === 'details') {
      if (task.total > 0) {
        return `正在同步发布时间与互动数据 ${task.completed}/${task.total} 篇${task.failed > 0 ? `，失败 ${task.failed} 篇` : ''}`;
      }
      return '正在同步发布时间与互动数据…';
    }
    const pages = task.pagesScanned ?? 0;
    if (pages <= 0) return '正在同步博主资料与第 1 页…';
    return `已扫描第 ${pages} 页（共 ${task.total} 篇，新增 ${task.completed} 篇，已收录 ${task.skipped} 篇）`;
  }
  if (task.state === 'completed')
    return task.completed > 0
      ? `已完成（新增 ${task.completed} 篇）`
      : '已是最新，无新增';
  if (task.state === 'partial') return '部分完成';
  if (task.state === 'cancelled') return '已取消';
  return '已暂停，请检查登录或网络状态';
}

export function formatBatchToolbarHint(
  creatorName: string,
  task?: BatchTaskSnapshot | null,
): string {
  if (!task || task.state === 'queued') return `${creatorName}（同步资料中）`;
  if (task.collectionStage === 'details')
    return task.total > 0
      ? `${creatorName}（数据 ${task.completed}/${task.total}）`
      : `${creatorName}（同步数据中）`;
  if ((task.pagesScanned ?? 0) <= 0) return `${creatorName}（同步资料中）`;
  return `${creatorName}（第 ${task.pagesScanned} 页${task.completed > 0 ? ` · 新增 ${task.completed}` : ''}）`;
}

export function formatBatchItemStatus(
  item: PersistentCreatorBatch['items'][number],
  activeTask?: BatchTaskSnapshot | null,
  batchState?: PersistentCreatorBatch['state'],
): string {
  if (item.state === 'queued') return '排队中';
  if (item.state === 'cancelled') return '已取消';
  if (item.state === 'reserved') {
    if (!activeTask && batchState === 'paused') return '已暂停';
    return formatBatchActiveStep(activeTask);
  }
  const outcome =
    item.outcome &&
    typeof item.outcome === 'object' &&
    !Array.isArray(item.outcome)
      ? (item.outcome as Record<string, unknown>)
      : null;
  const added =
    typeof outcome?.added === 'number' && Number.isFinite(outcome.added)
      ? outcome.added
      : undefined;
  const message =
    typeof outcome?.message === 'string' && outcome.message.trim()
      ? outcome.message.trim()
      : undefined;
  if (item.state === 'complete') {
    if (message) return `已完成（${message}）`;
    return added && added > 0
      ? `已完成（新增 ${added} 篇）`
      : '已完成（已是最新，无新增）';
  }
  const failedCount =
    outcome?.failureScope === 'article' &&
    typeof outcome?.failedCount === 'number' &&
    Number.isFinite(outcome.failedCount) &&
    outcome.failedCount > 0
      ? outcome.failedCount
      : undefined;
  if (failedCount) {
    if (
      message &&
      (message.includes('补齐') || message.includes('失败')) &&
      message !== '部分完成，请检查剩余项目。'
    ) {
      return `部分完成（${message}）`;
    }
    return added && added > 0
      ? `部分完成（新增 ${added} 篇，失败 ${failedCount} 篇）`
      : `部分完成（失败 ${failedCount} 篇）`;
  }
  return added && added > 0 ? `部分完成（新增 ${added} 篇）` : '部分完成';
}

export async function advancePersistentBatch<T extends PersistentCreatorBatch>(
  initial: T,
  advance: (id: string, resume: boolean) => Promise<T>,
  status: (id: string) => Promise<T>,
  shouldStop: () => boolean,
  onUpdate: (batch: T) => void,
  options?: { resume?: boolean },
): Promise<T> {
  let current = initial;
  for (let i = 0; i <= initial.items.length && !shouldStop(); i++) {
    const shouldResume =
      i === 0 && current.state === 'paused' && options?.resume !== false;
    if (current.state !== 'running' && !shouldResume) break;
    const previous = JSON.stringify(current);
    const next = await advance(current.id, shouldResume);
    if (next.id !== current.id) throw new Error('批次身份不一致。');
    if (shouldStop()) {
      current = await status(current.id);
      if (current.id !== initial.id) throw new Error('批次身份不一致。');
      onUpdate(current);
      break;
    }
    current = next;
    onUpdate(current);
    if (
      JSON.stringify(current) === previous ||
      current.items.some((item) => item.state === 'reserved')
    )
      break;
  }
  return current;
}

/** Persist identity before submission. An unresolved earlier operation is
 * inspected only: a missing receipt is not permission to submit again. */
export async function refreshCreatorWithReceipt<T extends RefreshOutcome>(
  creatorId: string,
  storage: RefreshStorage,
  newId: () => string,
  submit: (operationId: string) => Promise<T>,
  inspect: (operationId: string) => Promise<{ state: string; outcome?: T }>,
  onOperation?: (operationId: string) => void,
): Promise<T> {
  const key = `xhs-refresh-operation:${encodeURIComponent(creatorId)}`;
  let operationId: string | null;
  try {
    operationId = storage.getItem(key);
  } catch {
    throw new Error('无法读取本地更新回执，已停止。');
  }
  if (operationId !== null) {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        operationId,
      )
    )
      throw new Error('本地更新回执无效，已停止。');
    onOperation?.(operationId);
    const receipt = await inspect(operationId);
    if (
      receipt.state !== 'complete' ||
      !receipt.outcome ||
      !['complete', 'partial'].includes(receipt.outcome.status)
    )
      throw new Error('上次更新结果尚未确认，已停止；不会重复提交。');
    try {
      if (storage.getItem(key) !== operationId) throw new Error();
      storage.removeItem(key);
    } catch {
      throw new Error('更新已完成，但本地回执未能清除；已停止。');
    }
    return receipt.outcome;
  }
  operationId = newId();
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      operationId,
    )
  )
    throw new Error('无法创建更新身份，已停止。');
  try {
    storage.setItem(key, operationId);
    if (storage.getItem(key) !== operationId) throw new Error();
  } catch {
    throw new Error('无法保存本地更新回执，已停止。');
  }
  onOperation?.(operationId);
  const outcome = await submit(operationId);
  if (!['complete', 'partial'].includes(outcome.status))
    throw new Error('更新结果尚未确认，已停止；不会重复提交。');
  const receipt = await inspect(operationId);
  if (
    receipt.state !== 'complete' ||
    !receipt.outcome ||
    !['complete', 'partial'].includes(receipt.outcome.status)
  )
    throw new Error('更新回执尚未确认，已停止；不会重复提交。');
  try {
    if (storage.getItem(key) !== operationId) throw new Error();
    storage.removeItem(key);
  } catch {
    throw new Error('更新已完成，但本地回执未能清除；已停止。');
  }
  return receipt.outcome;
}

/** Continue only when the service explicitly identifies isolated note failures. */
export async function refreshCreatorBatch(
  ids: string[],
  refresh: (id: string) => Promise<CreatorRefreshResult>,
  shouldStop: () => boolean = () => false,
): Promise<{
  completed: number;
  partial: number;
  failedNotes: number;
  stopped?: boolean;
  remaining: number;
  failedId?: string;
  error?: string;
}> {
  let completed = 0;
  let partial = 0;
  let failedNotes = 0;
  for (const id of ids) {
    if (shouldStop())
      return {
        completed,
        partial,
        failedNotes,
        remaining: ids.length - completed - partial,
        stopped: true,
      };
    let result: CreatorRefreshResult;
    try {
      result = await refresh(id);
    } catch (cause) {
      return {
        completed,
        partial,
        failedNotes,
        remaining: ids.length - completed - partial - 1,
        failedId: id,
        error:
          cause instanceof Error ? cause.message : '更新未完成，既有归档保留。',
      };
    }
    const status = typeof result === 'string' ? result : result?.status;
    if (
      status === 'complete' &&
      (typeof result === 'string' ||
        (result.failureScope === undefined &&
          (result.failedCount === undefined || result.failedCount === 0)))
    ) {
      completed++;
    } else if (
      typeof result === 'object' &&
      result !== null &&
      status === 'partial' &&
      result.failureScope === 'article' &&
      Number.isSafeInteger(result.failedCount) &&
      (result.failedCount || 0) > 0
    ) {
      partial++;
      failedNotes += result.failedCount!;
    } else {
      return {
        completed,
        partial,
        failedNotes,
        remaining: ids.length - completed - partial - 1,
        failedId: id,
      };
    }
  }
  return { completed, partial, failedNotes, remaining: 0 };
}
