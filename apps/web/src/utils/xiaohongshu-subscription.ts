import type {
  XhsSubscriptionResolution,
  XhsSubscriptionTask,
} from '@wewe-rss/shared';

export type SubscriptionResolution = XhsSubscriptionResolution;
/** The optimistic receipt has counts before the first persisted task response. */
export type SubscriptionTask = Omit<
  XhsSubscriptionTask,
  'taskId' | 'creatorId' | 'message'
> & {
  message?: string;
  collectDetails?: boolean;
  collectionStage?: 'listing' | 'details';
  collectionScope?: 'recent' | 'all' | 'selected';
  resumable?: boolean;
  resumedFromTaskId?: string;
  supersededByTaskId?: string;
};
export type TaskReceipt = { taskId: string; creatorId?: string };
export type RecoveredTask = XhsSubscriptionTask & {
  resumedFromTaskId?: string;
  supersededByTaskId?: string;
};
export type RecentTasksClient = {
  recentTasks: {
    query(input?: {
      creatorId?: string;
      limit?: number;
    }): Promise<{ items: RecoveredTask[] }>;
  };
};

export function activeRecoveredTasks(tasks: readonly RecoveredTask[]) {
  return tasks.filter(
    (task) =>
      !task.supersededByTaskId && (!taskFinished(task) || taskSettling(task)),
  );
}

export function preferredRecoveredTask(tasks: readonly RecoveredTask[]) {
  const eligible = tasks.filter((task) => !task.supersededByTaskId);
  const active = eligible.filter(
    (task) => !taskFinished(task) || taskSettling(task),
  );
  if (active.length) return active.length === 1 ? active[0] : undefined;
  const resumable = eligible.filter((task) => mayResumeTask(task));
  return resumable.length === 1 ? resumable[0] : undefined;
}
export const mayResumeTask = (task: SubscriptionTask) =>
  task.resumable === true &&
  !task.supersededByTaskId &&
  task.code !== 'XHS_TASK_RECEIPT_UNCERTAIN';

export function canAdoptRecoveredTask(input: {
  requestedGeneration: number;
  currentGeneration: number;
  busy: boolean;
  alreadyRecovered: boolean;
}) {
  return (
    input.requestedGeneration === input.currentGeneration &&
    !input.busy &&
    !input.alreadyRecovered
  );
}

export function taskNextStep(task: SubscriptionTask) {
  if (task.state === 'completed' && task.code) return '部分内容未完成。';
  if (task.collectionStage === 'listing' && task.state === 'completed')
    return '目录已更新，部分正文或媒体待补齐。';
  if (task.code === 'XHS_VIDEO_CACHE_UNAVAILABLE') return '部分视频暂未下载。';
  if (task.code === 'XHS_VIDEO_SOURCE_UNVERIFIED')
    return '部分视频无法获取，已暂停。';
  if (task.code === 'XHS_LIST_PAGE_LIMIT_REACHED')
    return '已达到单次拉取上限，可点击继续。';
  if (task.supersededByTaskId) return '已由新任务接续。';
  if (task.code === 'XHS_TASK_RECEIPT_UNCERTAIN')
    return '任务状态未确认，请刷新页面查看。';
  if (taskSettling(task)) return '正在收尾，请稍候…';
  if (!taskFinished(task))
    return task.collectionMode === 'metadata'
      ? '仅同步博主资料、发布时间与赞藏评数据，不下载正文和媒体；可随时切换其他博主，完成后勾选需要下载的笔记。'
      : '';
  if (task.state === 'completed') return '';
  if (
    task.code?.startsWith('XHS_SOURCE_') ||
    task.code === 'XHS_SESSION_REQUIRED'
  )
    return '小红书访问受限或登录失效，请检查账号管理。';
  if (task.code === 'XHS_RESUME_DIRECTORY_CHANGED')
    return '保存目录已变更，请重新选择原目录后继续。';
  return task.resumable
    ? `任务未完成${task.remaining > 0 ? `（剩余 ${task.remaining} 项）` : ''}，可点击继续。`
    : '任务未完成，请稍后重试。';
}
export const withCachedExportSummary = (summary: string, next: string) =>
  summary ? `${summary} ${next}` : next;
export const batchVideoWarning = (count: number) =>
  count ? `${count} 位博主有视频暂未下载。` : '';

export function canContinueCreatorQueue(task: SubscriptionTask) {
  return (
    (task.state === 'completed' &&
      !task.code &&
      task.collectionStage !== 'listing') ||
    (task.state === 'partial' &&
      task.collectionStage === 'details' &&
      task.code === 'XHS_VIDEO_CACHE_UNAVAILABLE')
  );
}

export const taskFinished = (task: SubscriptionTask) =>
  task.state !== 'queued' && task.state !== 'running';

export const taskSettling = (task: SubscriptionTask) =>
  taskFinished(task) &&
  (task.settling === true ||
    (task.settling === undefined &&
      task.state !== 'completed' &&
      task.resumable === false &&
      task.code !== 'XHS_TASK_RECEIPT_UNCERTAIN' &&
      !task.supersededByTaskId));

export function selectedImageNotes<T extends { id: string; kind: string }>(
  notes: T[],
  selected: Set<string>,
): T[] {
  return notes.filter(
    (note) => note.kind === 'image-text' && selected.has(note.id),
  );
}

export function taskText(task: SubscriptionTask): string {
  if (task.state === 'completed' && task.code) return '任务已完成（部分受限）';
  if (task.collectionMode === 'metadata') {
    const states = {
      queued: '等待中',
      running: '同步中',
      completed: '已完成',
      partial: '部分完成',
      blocked: '已暂停',
      cancelled: '已取消',
      failed: '未完成',
    };
    if (task.collectionStage === 'listing') {
      if (task.state === 'completed') return '列表已同步';
      return `同步列表 · ${states[task.state]}（已发现 ${task.total} 篇${task.failed ? `，失败 ${task.failed}` : ''}）`;
    }
    return `同步互动数据 · ${states[task.state]}（${task.completed}/${task.total}${task.failed ? `，失败 ${task.failed}` : ''}）`;
  }
  if (task.collectDetails || task.collectionStage) {
    if (task.collectionStage === 'listing' && task.state === 'completed')
      return '目录已更新';
    const states = {
      queued: '等待中',
      running: '更新中',
      completed: '已完成',
      partial: '部分完成',
      blocked: '已暂停',
      cancelled: '已取消',
      failed: '未完成',
    };
    const phase = task.collectionStage === 'details' ? '下载内容' : '更新列表';
    return `${phase} · ${states[task.state]}（${task.completed}/${task.total}${task.failed ? `，失败 ${task.failed}` : ''}）`;
  }
  const states = {
    queued: '等待中',
    running: '进行中',
    completed: '已完成',
    partial: '部分完成',
    blocked: '已暂停',
    cancelled: '已取消',
    failed: '未完成',
  };
  return `${task.kind === 'list' ? '同步列表' : '下载所选笔记'} · ${states[task.state]}（${task.completed}/${task.total}${task.failed ? `，失败 ${task.failed}` : ''}）`;
}

/** Poll receipts only: a lost status response must never start another download. */
export async function watchSubscriptionTask(options: {
  taskId: string;
  query: (input: { taskId: string }) => Promise<SubscriptionTask>;
  signal: AbortSignal;
  onTask: (task: SubscriptionTask) => void;
  onError: (cause: unknown) => void;
  interval?: number;
}) {
  while (!options.signal.aborted) {
    try {
      const task = await options.query({ taskId: options.taskId });
      if (options.signal.aborted) return;
      options.onTask(task);
      if (taskFinished(task) && !taskSettling(task)) return;
    } catch (cause) {
      if (options.signal.aborted) return;
      options.onError(cause);
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        options.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, options.interval ?? 1500);
      options.signal.addEventListener('abort', done, { once: true });
      if (options.signal.aborted) done();
    });
  }
}

/** Loading another page never changes the selected IDs from earlier pages. */
export function toggleLoadedSelection(
  previous: Set<string>,
  ids: readonly string[],
  selected: boolean,
) {
  const next = new Set(previous);
  for (const id of ids) {
    if (selected) next.add(id);
    else next.delete(id);
  }
  return next;
}

/** Each ZIP is bounded; a lost response stops the operation without replay. */
export async function exportArchiveBatches<
  T extends { notes: number },
>(options: {
  ids: readonly string[];
  send: (ids: string[]) => Promise<T>;
  save: (receipt: T, part: number, parts: number) => void;
  signal: AbortSignal;
  onProgress: (completed: number, total: number) => void;
}) {
  const ids = [...new Set(options.ids)];
  let completed = 0;
  const parts = Math.ceil(ids.length / 100);
  for (let offset = 0; offset < ids.length; offset += 100) {
    if (options.signal.aborted)
      return { completed, total: ids.length, cancelled: true };
    const batch = ids.slice(offset, offset + 100);
    const receipt = await options.send(batch);
    if (receipt.notes !== batch.length)
      throw new Error('导出回执篇数与所选范围不一致，已停止后续分批。');
    // A cancellation can arrive while the current ZIP is being generated.
    if (options.signal.aborted)
      return { completed, total: ids.length, cancelled: true };
    options.save(receipt, offset / 100 + 1, parts);
    completed += batch.length;
    options.onProgress(completed, ids.length);
  }
  return { completed, total: ids.length, cancelled: false };
}

/** Keep per-author authorization and ZIP boundaries while reporting one frozen scope. */
export async function exportArchiveGroups<
  T extends { notes: number },
>(options: {
  notes: readonly { id: string; creatorId: string }[];
  send: (creatorId: string, ids: string[]) => Promise<T>;
  save: (
    receipt: T,
    part: number,
    parts: number,
    creatorId: string,
    authors: number,
  ) => void;
  signal: AbortSignal;
  onProgress: (completed: number, total: number) => void;
}) {
  const groups = new Map<string, string[]>();
  for (const note of options.notes) {
    const ids = groups.get(note.creatorId) || [];
    if (!ids.includes(note.id)) ids.push(note.id);
    groups.set(note.creatorId, ids);
  }
  const total = [...groups.values()].reduce((sum, ids) => sum + ids.length, 0);
  let completed = 0;
  for (const [creatorId, ids] of groups) {
    const offset = completed;
    const result = await exportArchiveBatches({
      ids,
      signal: options.signal,
      send: (ids) => options.send(creatorId, ids),
      save: (receipt, part, parts) =>
        options.save(receipt, part, parts, creatorId, groups.size),
      onProgress: (count) => options.onProgress(offset + count, total),
    });
    completed += result.completed;
    if (result.cancelled) return { completed, total, cancelled: true };
  }
  return { completed, total, cancelled: false };
}

export type KnownXhsCreator = {
  id: string;
  displayName: string;
  profileUrl: string;
  externalAuthorId?: string | null;
  groupId?: string | null;
  enabled?: boolean;
};

/** Extract a single unambiguous Xiaohongshu profile author ID from direct profile URL input. */
export function extractDirectXhsProfileId(raw: string): string | null {
  const matches = [
    ...raw.matchAll(
      /https?:\/\/(?:www\.)?xiaohongshu\.com\/user\/profile\/([a-zA-Z0-9_-]{1,128})(?:[/?#\s]|$)/gi,
    ),
  ];
  const ids = [...new Set(matches.map((match) => match[1]))];
  return ids.length === 1 ? ids[0] : null;
}

/** Match a direct profile URL against locally loaded subscribed creators without guessing by nickname. */
export function findSubscribedCreatorByInput<T extends KnownXhsCreator>(
  raw: string,
  creators: readonly T[],
): T | null {
  const authorId = extractDirectXhsProfileId(raw);
  if (!authorId) return null;
  const canonicalUrl = `https://www.xiaohongshu.com/user/profile/${authorId}`;
  return (
    creators.find(
      (creator) =>
        creator.externalAuthorId === authorId ||
        creator.profileUrl === canonicalUrl,
    ) ?? null
  );
}
