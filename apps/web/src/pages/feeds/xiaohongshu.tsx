import { toast } from 'sonner';
import XhsBatchSubscription from '@web/components/XhsBatchSubscription';
import type { BatchApi } from '@web/utils/xhs-subscription-batch';
import XhsCombinedFilter from '@web/components/XhsCombinedFilter';
import {
  compileFilter,
  filterNotes,
  emptyCombinedFilter,
  conditionLabel,
} from '@web/utils/xhs-combined-filter';
import type { CombinedFilter } from '@web/utils/xhs-combined-filter';
import {
  nextMetricOrder,
  nextTimeOrder,
  orderNotes,
} from '@web/utils/xhs-metric-sort';
import type { MetricKey, MetricOrder } from '@web/utils/xhs-metric-sort';
import XhsCreatorAvatar from '@web/components/XhsCreatorAvatar';
import XhsSavedComments from '@web/components/XhsSavedComments';
import {
  ContentExportScope,
  ContentLoadMore,
  SubscriptionSearch,
  SubscriptionMore,
  SubscriptionToolbar,
  SubscriptionDialog,
  SubscriptionProgress,
} from '@web/components/SubscriptionPrimitives';
import {
  Button,
  Checkbox,
  Chip,
  Input,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Spinner,
  Switch,
} from '@nextui-org/react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import ArticleDateFilter from '@web/components/ArticleDateFilter';
import { noteArchiveStatus } from '@web/utils/xhs-note-presentation';
import XhsOriginalLink from '@web/components/XhsOriginalLink';
import type { PrepareXhsLink } from '@web/components/XhsOriginalLink';
import {
  XhsMetricLine,
  XhsNumericFilter,
  XhsNumericFilterValue,
  XhsCreatorMetricRefresh,
} from '@web/components/XhsEngagement';
import type { XhsCreatorMetric } from '@wewe-rss/shared';
import type { ArticleDateSelection } from '@web/utils/article-date-selection';
import { dateSelectionFilter } from '@web/utils/article-date-selection';
import {
  articleFilterSchema,
  formatShanghaiPublicationTime,
} from '@wewe-rss/shared';
import ManagementFolders from '@web/components/ManagementFolders';
import { trpc } from '@web/utils/trpc';
import {
  exportArchiveGroups,
  findSubscribedCreatorByInput,
  toggleLoadedSelection,
  taskFinished,
  canContinueCreatorQueue,
  withCachedExportSummary,
  mayResumeTask,
  activeRecoveredTasks,
  preferredRecoveredTask,
  canAdoptRecoveredTask,
  taskNextStep,
  taskSettling,
  taskText,
  watchSubscriptionTask,
} from '@web/utils/xiaohongshu-subscription';
import type {
  SubscriptionResolution,
  SubscriptionTask,
  TaskReceipt,
  RecoveredTask,
  RecentTasksClient,
} from '@web/utils/xiaohongshu-subscription';
import { failureMessage } from '@web/utils/operation-message';
import { localDownloadJson } from '@web/utils/local-download-api';
import {
  advancePersistentBatch,
  batchCompletedCount,
  batchProgressValue,
  createPersistentBatch,
  forgetTerminalBatch,
  formatBatchActiveStep,
  formatBatchItemStatus,
  formatBatchToolbarHint,
  inspectPersistentBatch,
  type PersistentCreatorBatch,
  parsePersistentCreatorBatch,
  parseOptionalPersistentCreatorBatch,
  reservedBatchItem,
} from '@web/utils/xiaohongshu-refresh';

type SaveSettings = { directory: string; askEveryTime: boolean };
type DirectoryChoice = SaveSettings & {
  cancelled?: boolean;
  pickToken?: string;
};
type CreatorTaskEntry = {
  taskId: string;
  creatorId: string;
  task: SubscriptionTask;
  targetDirectory?: string;
  cancelling?: boolean;
};
const localApi = <T,>(
  endpoint: string,
  payload?: object,
  signal?: AbortSignal,
): Promise<T> =>
  localDownloadJson<T>(endpoint, {
    body: payload,
    signal,
    target: 'xiaohongshu',
    fallbackErrorMessage: '本机操作未完成，请核对本地保存服务与目录。',
  });

/** Production page reads authenticated archives; incomplete videos stay unavailable. */
export default function Xiaohongshu() {
  const utils = trpc.useUtils();
  const capability = trpc.xiaohongshu.capability.useQuery(undefined, {
    retry: false,
    refetchOnWindowFocus: false,
  });
  const capabilityCheckRef = useRef<Promise<boolean> | null>(null);
  const ensureCanRefresh = async () => {
    if (capability.data?.canRefresh) return true;
    if (capabilityCheckRef.current) return capabilityCheckRef.current;
    const pending = capability
      .refetch()
      .then((latest) => latest.data?.canRefresh === true)
      .catch(() => false)
      .finally(() => {
        capabilityCheckRef.current = null;
      });
    capabilityCheckRef.current = pending;
    return pending;
  };
  const [creatorMetricFilter, setCreatorMetricFilter] = useState<
    Omit<XhsNumericFilterValue, 'metric'> & { metric?: XhsCreatorMetric }
  >({});
  const [noteConditions, setNoteConditions] =
    useState<CombinedFilter>(emptyCombinedFilter);
  const compiledConditions = useMemo(
    () => compileFilter(noteConditions),
    [noteConditions],
  );
  const validCreatorRange =
    creatorMetricFilter.min === undefined ||
    creatorMetricFilter.max === undefined ||
    creatorMetricFilter.min <= creatorMetricFilter.max;
  const validNoteRange = compiledConditions.valid;
  const creators = trpc.xiaohongshu.list.useQuery(creatorMetricFilter, {
    retry: false,
    enabled: validCreatorRange,
  });
  const allCreators = trpc.xiaohongshu.list.useQuery(undefined, {
    retry: false,
  });
  const groups = trpc.xiaohongshu.groups.useQuery(undefined, { retry: false });
  const [creatorId, setCreatorId] = useState('');
  const [commentTarget, setCommentTarget] = useState<{
    creatorId: string;
    noteId: string;
  } | null>(null);
  const queuedDownloads = useRef<
    Array<{ creatorId: string; noteIds: string[]; confirmedDirectory?: string }>
  >([]);
  const nextDownloadRef = useRef<
    (job: {
      creatorId: string;
      noteIds: string[];
      confirmedDirectory?: string;
    }) => Promise<void>
  >(async () => {});
  const [loadedCount, setLoadedCount] = useState(20);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportScope, setExportScope] = useState<
    'selected' | 'filtered' | 'all'
  >('selected');
  const zipController = useRef<AbortController | null>(null);
  const [zipProgress, setZipProgress] = useState<{
    completed: number;
    total: number;
    state: 'running' | 'completed' | 'cancelled' | 'failed';
  } | null>(null);
  useEffect(() => () => zipController.current?.abort(), []);
  const [resolution, setResolution] = useState<SubscriptionResolution | null>(
    null,
  );
  const [subscriptionGroup, setSubscriptionGroup] = useState('');
  const [creatorTasks, setCreatorTasks] = useState<
    Record<string, CreatorTaskEntry>
  >({});
  const creatorTasksRef = useRef<Record<string, CreatorTaskEntry>>({});
  creatorTasksRef.current = creatorTasks;
  const watchersRef = useRef(new Map<string, AbortController>());
  const pendingCreatorId = useRef('');
  const [progressOpen, setProgressOpen] = useState(true);
  const subscriptionApi = useMemo(
    () => utils.client.xiaohongshu,
    [utils.client],
  );
  // Adapt the in-development cache collection contract at one boundary.
  const fullCollectionApi = subscriptionApi as typeof subscriptionApi & {
    refreshFull: {
      mutate: (input: {
        id: string;
        scope?: 'recent' | 'all' | 'selected';
        mode?: 'metadata' | 'archive';
        noteIds?: string[];
      }) => Promise<TaskReceipt>;
    };
    refreshMissingBasic: {
      mutate: (input: {
        id: string;
        noteIds: string[];
      }) => Promise<TaskReceipt | { state: 'nothing-missing' }>;
    };
  };
  const prepareOriginalLink = useCallback<PrepareXhsLink>(
    (input) => {
      const client = subscriptionApi as typeof subscriptionApi & {
        prepareOriginalLink: {
          mutate: (input: {
            noteId: string;
            refreshContext?: boolean;
          }) => ReturnType<PrepareXhsLink>;
        };
      };
      return client.prepareOriginalLink.mutate({
        noteId: input.noteId,
        ...(input.refreshContext ? { refreshContext: true } : {}),
      });
    },
    [subscriptionApi],
  );
  const knownCreators = useMemo(
    () => allCreators.data?.items || creators.data?.items || [],
    [allCreators.data?.items, creators.data?.items],
  );
  const creatorsListRef = useRef<Array<{ id: string; displayName: string }>>(
    [],
  );
  creatorsListRef.current = knownCreators;
  const taskApiRef = useRef({
    subscriptionApi,
    utils,
    fullCollectionApi,
  });
  taskApiRef.current = {
    subscriptionApi,
    utils,
    fullCollectionApi,
  };
  const [profileUrl, setProfileUrl] = useState('');
  const [message, setMessage] = useState('');
  const [addingBusy, setAddingBusy] = useState(false);
  const addingActive = useRef(false);
  const [folderBusy, setFolderBusy] = useState(false);
  const [creatorMutating, setCreatorMutating] = useState(false);
  const creatorMutatingRef = useRef(false);
  const [exportBusy, setExportBusy] = useState(false);
  const exportBusyRef = useRef(false);
  const [batchStarting, setBatchStarting] = useState(false);
  const batchStartingRef = useRef(false);
  const [batchAdvancing, setBatchAdvancing] = useState(false);
  const batchAdvancingRef = useRef(false);
  const advanceCurrentBatchRef = useRef<
    (initial: PersistentCreatorBatch) => Promise<void>
  >(async () => {});
  const [stopping, setStopping] = useState(false);
  const [batch, setBatch] = useState<PersistentCreatorBatch | null>(null);
  const [batchChecked, setBatchChecked] = useState(false);
  const [activeBatchTask, setActiveBatchTask] = useState<{
    batchId: string;
    creatorId: string;
    taskId: string;
    task: SubscriptionTask;
  } | null>(null);
  const [batchProgressOpen, setBatchProgressOpen] = useState(true);
  const batchRef = useRef<PersistentCreatorBatch | null>(null);
  const [adding, setAdding] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [managing, setManaging] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [folderFilter, setFolderFilter] = useState('all');
  const [selectedCreators, setSelectedCreators] = useState<string[]>([]);
  const [metricOrder, setMetricOrder] = useState<MetricOrder>(null);
  const sortMetric = (metric: MetricKey) => {
    setMetricOrder((value) => nextMetricOrder(value, metric));
    setTimeOrder(null);
    setLoadedCount(20);
  };
  const [timeOrder, setTimeOrder] = useState<'asc' | 'desc' | null>(null);
  const direction = timeOrder ?? 'desc';
  const [search, setSearch] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [dateSelection, setDateSelection] = useState<ArticleDateSelection>({
    mode: 'day',
    start: '',
    end: '',
  });
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !adding && !exportOpen)
        setSearchOpen(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [adding, exportOpen]);
  const parsedDates = useMemo(
    () => articleFilterSchema.safeParse(dateSelectionFilter(dateSelection)),
    [dateSelection],
  );
  const dateError = parsedDates.success
    ? undefined
    : parsedDates.error.issues[0]?.message;
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [xhsExportFormat, setXhsExportFormat] = useState<'obsidian' | 'zip'>(
    'obsidian',
  );
  const [saveSettings, setSaveSettings] = useState<SaveSettings | null>(null);
  const [directory, setDirectory] = useState('');
  const [confirmDirectory, setConfirmDirectory] = useState<string | null>(null);
  const directoryConfirm = useRef<((confirmed: boolean) => void) | null>(null);
  useEffect(
    () => () => {
      directoryConfirm.current?.(false);
      directoryConfirm.current = null;
    },
    [],
  );
  const authorizeConfirmedDirectory = async (directory: string) => {
    const result = await localApi<DirectoryChoice>('/directory-confirm', {
      directory,
    });
    setSaveSettings({
      directory: result.directory,
      askEveryTime: result.askEveryTime,
    });
    setDirectory(result.directory);
    return { pickToken: result.pickToken, directory: result.directory };
  };
  const chooseConfirmedDirectory = async (): Promise<{
    cancelled?: boolean;
    pickToken?: string;
    directory?: string;
  }> => {
    const settings = await localApi<SaveSettings>('/settings');
    if (directoryConfirm.current) throw new Error('已有保存目录确认正在进行。');
    const confirmed = await new Promise<boolean>((resolve) => {
      directoryConfirm.current = resolve;
      setConfirmDirectory(settings.directory);
    });
    if (!confirmed) return { cancelled: true };
    return authorizeConfirmedDirectory(settings.directory);
  };
  const finishDirectoryConfirmation = (confirmed: boolean) => {
    const resolve = directoryConfirm.current;
    directoryConfirm.current = null;
    setConfirmDirectory(null);
    resolve?.(confirmed);
  };
  const cacheExportController = useRef<AbortController | null>(null);
  const cacheExportSummary = useRef('');
  const [cacheExporting, setCacheExporting] = useState(false);
  useEffect(() => () => cacheExportController.current?.abort(), []);
  useEffect(() => {
    const watchers = watchersRef.current;
    return () => {
      for (const controller of watchers.values()) controller.abort();
      watchers.clear();
    };
  }, []);

  const activityGeneration = useRef(0);
  const recoveryAttempted = useRef(false);
  const recoveryRequest = useRef(0);
  const adoptRecoveredTasks = useCallback(
    (records: readonly RecoveredTask[], expand = false) => {
      if (!records.length) return;
      activityGeneration.current++;
      recoveryAttempted.current = true;
      setZipProgress(null);
      setProgressOpen(expand);
      setCreatorTasks((previous) => {
        const next = { ...previous };
        for (const record of records) {
          if (
            next[record.creatorId] &&
            (!taskFinished(next[record.creatorId].task) ||
              taskSettling(next[record.creatorId].task))
          )
            continue;
          next[record.creatorId] = {
            taskId: record.taskId,
            creatorId: record.creatorId,
            task: record,
            cancelling: false,
          };
        }
        return next;
      });
    },
    [],
  );
  const readRecentTasks = useCallback(async () => {
    const request = ++recoveryRequest.current;
    const generation = activityGeneration.current;
    try {
      const client = taskApiRef.current
        .subscriptionApi as typeof subscriptionApi & RecentTasksClient;
      const result = await client.recentTasks.query({ limit: 10 });
      if (request !== recoveryRequest.current) return;
      if (
        !canAdoptRecoveredTask({
          requestedGeneration: generation,
          currentGeneration: activityGeneration.current,
          busy: false,
          alreadyRecovered: recoveryAttempted.current,
        })
      )
        return;
      const activeList = activeRecoveredTasks(result.items);
      if (activeList.length) {
        recoveryAttempted.current = true;
        adoptRecoveredTasks(activeList, true);
        return;
      }
      const chosen = preferredRecoveredTask(result.items);
      if (chosen && mayResumeTask(chosen)) {
        recoveryAttempted.current = true;
        adoptRecoveredTasks([chosen], false);
      }
    } catch {
      // Ignore background recovery check failure on mount.
    }
  }, [adoptRecoveredTasks]);
  const invalidateRecoveryRequest = useCallback(() => {
    recoveryRequest.current++;
  }, []);
  useEffect(() => {
    void readRecentTasks();
    return invalidateRecoveryRequest;
  }, [readRecentTasks, invalidateRecoveryRequest]);
  const trackTask = useCallback(
    (
      receipt: TaskReceipt,
      kind: 'list' | 'download',
      total = 0,
      collecting = false,
      collectionMode?: 'metadata' | 'basic' | 'full',
      targetDirectory?: string,
    ) => {
      if (!receipt.taskId)
        throw new Error('未收到任务编号，请重新读取页面确认操作结果。');
      const ownerId = receipt.creatorId || '';
      activityGeneration.current++;
      recoveryAttempted.current = true;
      setZipProgress(null);
      setCreatorTasks((previous) => ({
        ...previous,
        [ownerId]: {
          taskId: receipt.taskId,
          creatorId: ownerId,
          task: {
            kind,
            state: 'queued',
            total,
            completed: 0,
            skipped: 0,
            failed: 0,
            remaining: total,
            ...(collecting
              ? {
                  collectDetails: true,
                  collectionStage: 'listing' as const,
                  ...(collectionMode ? { collectionMode } : {}),
                }
              : {}),
          },
          ...(targetDirectory ? { targetDirectory } : {}),
          cancelling: false,
        },
      }));
      setProgressOpen(true);
    },
    [],
  );
  const stopRequested = useRef(false);
  useEffect(() => {
    let current = true;
    void localApi<SaveSettings>('/settings')
      .then((settings) => {
        if (current) {
          setSaveSettings(settings);
          setDirectory(settings.directory);
        }
      })
      .catch(() => {
        if (current) toast.error('保存目录设置读取失败');
      });
    return () => {
      current = false;
    };
  }, []);
  const knownCreatorsRef = useRef(
    new Map<string, NonNullable<typeof creators.data>['items'][number]>(),
  );
  if (creators.data?.items) {
    for (const item of creators.data.items) {
      knownCreatorsRef.current.set(item.id, item);
    }
  }
  const current =
    creators.data?.items.find((creator) => creator.id === creatorId) ||
    (creatorId ? knownCreatorsRef.current.get(creatorId) : undefined);
  const visibleCreators =
    creators.data?.items.filter(
      (creator) =>
        folderFilter === 'all' ||
        (folderFilter === 'ungrouped'
          ? !creator.groupId
          : creator.groupId === folderFilter),
    ) || [];
  const notesInput = {
    creatorId: creatorId || undefined,
    ...(folderFilter === 'all'
      ? {}
      : { groupId: folderFilter === 'ungrouped' ? null : folderFilter }),
    search: search.trim() || undefined,
    ...dateSelectionFilter(dateSelection),
  };
  const notes = trpc.xiaohongshu.notes.useQuery(notesInput, {
    enabled: !dateError && validNoteRange,
    retry: false,
  });
  const visibleNotes = useMemo(
    () =>
      dateError || !validNoteRange
        ? []
        : orderNotes(
            filterNotes(notes.data?.items || [], compiledConditions),
            metricOrder,
            direction,
          ),
    [
      dateError,
      validNoteRange,
      notes.data,
      metricOrder,
      direction,
      compiledConditions,
    ],
  );
  const loadedNotes = visibleNotes.slice(0, loadedCount);
  const selectableNotes = loadedNotes;
  useEffect(() => {
    const validIds = new Set(visibleNotes.map((note) => note.id));
    setSelectedIds((previous) => {
      if (previous.size === 0) return previous;
      let changed = false;
      const next = new Set<string>();
      for (const id of previous) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : previous;
    });
  }, [visibleNotes]);
  const selectedLoadedCount = selectableNotes.filter((note) =>
    selectedIds.has(note.id),
  ).length;
  const selectedArchives = visibleNotes.filter(
    (note) => selectedIds.has(note.id) && note.status === 'complete',
  );
  const allArchiveNotes = trpc.xiaohongshu.notes.useQuery(
    { creatorId: creatorId || undefined },
    { enabled: exportOpen && exportScope === 'all', retry: false },
  );
  const exportPreviewCount =
    exportScope === 'selected'
      ? selectedArchives.length
      : (exportScope === 'all'
          ? allArchiveNotes.data?.items
          : visibleNotes
        )?.filter((note) => note.status === 'complete').length;
  const savePreviewNotes = (
    exportScope === 'selected'
      ? visibleNotes.filter((note) => selectedIds.has(note.id))
      : exportScope === 'all'
        ? allArchiveNotes.data?.items
        : visibleNotes
  )?.filter((note) => note.kind === 'image-text' || note.status === 'complete');
  const savePreviewCount = savePreviewNotes?.length;
  const effectiveExportCount =
    xhsExportFormat === 'obsidian' ? savePreviewCount : exportPreviewCount;
  const allSelected =
    selectableNotes.length > 0 &&
    selectableNotes.every((note) => selectedIds.has(note.id));
  const edit = trpc.xiaohongshu.edit.useMutation();
  const remove = trpc.xiaohongshu.remove.useMutation();
  const createBatch = trpc.xiaohongshu.createRefreshBatch.useMutation();
  const advanceBatch = trpc.xiaohongshu.advanceRefreshBatch.useMutation();
  const stopBatch = trpc.xiaohongshu.stopRefreshBatch.useMutation();
  const openXhsBrowser = trpc.xiaohongshu.openBrowser.useMutation();
  const clearXhsFence = trpc.xiaohongshu.clearLocalFence.useMutation();
  const saveGroup = trpc.xiaohongshu.saveGroup.useMutation({ retry: false });
  const reorderGroups = trpc.xiaohongshu.reorderGroups.useMutation({
    retry: false,
  });
  const removeGroup = trpc.xiaohongshu.removeGroup.useMutation();
  const moveCreators = trpc.xiaohongshu.moveCreators.useMutation();
  const rememberBatch = (value: PersistentCreatorBatch | null) => {
    batchRef.current = value;
    setBatch(value);
  };
  useEffect(() => {
    let mounted = true;
    void inspectPersistentBatch(
      window.localStorage,
      (batchId) =>
        utils.xiaohongshu.refreshBatchStatus
          .fetch({ batchId })
          .then(parsePersistentCreatorBatch),
      () =>
        utils.xiaohongshu.activeRefreshBatch
          .fetch()
          .then(parseOptionalPersistentCreatorBatch),
    )
      .then((value) => {
        if (!mounted) return;
        if (
          value &&
          ['complete', 'stopped', 'cancelled'].includes(value.state)
        ) {
          forgetTerminalBatch(window.localStorage, value);
          rememberBatch(null);
        } else {
          rememberBatch(value);
        }
        setBatchChecked(true);
      })
      .catch(() => {
        if (mounted) setBatchChecked(true);
      });
    return () => {
      mounted = false;
    };
  }, [
    utils.xiaohongshu.activeRefreshBatch,
    utils.xiaohongshu.refreshBatchStatus,
  ]);
  const activeTaskEntries = useMemo(
    () =>
      Object.values(creatorTasks).filter(
        (entry) => !taskFinished(entry.task) || taskSettling(entry.task),
      ),
    [creatorTasks],
  );
  const activeTaskIdsKey = activeTaskEntries
    .map((entry) => `${entry.creatorId}:${entry.taskId}`)
    .sort()
    .join('|');
  const currentCreatorTask = creatorId ? creatorTasks[creatorId] : undefined;
  const currentCreatorBusy =
    !!currentCreatorTask &&
    (!taskFinished(currentCreatorTask.task) ||
      taskSettling(currentCreatorTask.task));
  const displayedTaskEntry = useMemo(() => {
    if (
      currentCreatorTask &&
      (!taskFinished(currentCreatorTask.task) ||
        taskSettling(currentCreatorTask.task) ||
        mayResumeTask(currentCreatorTask.task))
    )
      return currentCreatorTask;
    if (activeTaskEntries.length) return activeTaskEntries[0];
    return Object.values(creatorTasks).find((entry) =>
      mayResumeTask(entry.task),
    );
  }, [currentCreatorTask, activeTaskEntries, creatorTasks]);
  const activeBatchRunning =
    !!batch && !['complete', 'stopped', 'cancelled'].includes(batch.state);
  const activeReservedBatchItem = useMemo(
    () => reservedBatchItem(batch),
    [batch],
  );
  const activeReservedBatchKey = activeReservedBatchItem
    ? `${activeReservedBatchItem.batchId}:${activeReservedBatchItem.position}:${activeReservedBatchItem.operationId}`
    : '';
  useEffect(() => {
    if (!activeReservedBatchKey) {
      setActiveBatchTask(null);
      return;
    }
    const reserved = reservedBatchItem(batchRef.current);
    if (!reserved) {
      setActiveBatchTask(null);
      return;
    }
    setActiveBatchTask({
      batchId: reserved.batchId,
      creatorId: reserved.creatorId,
      taskId: reserved.operationId,
      task: {
        kind: 'list',
        state: 'queued',
        total: 0,
        completed: 0,
        skipped: 0,
        failed: 0,
        remaining: 0,
        pagesScanned: 0,
      },
    });
    const controller = new AbortController();
    let lastInvalidateAt = 0;
    let lastCompleted = -1;
    let lastStage: string | undefined;
    void watchSubscriptionTask({
      taskId: reserved.operationId,
      query: (input) => taskApiRef.current.subscriptionApi.task.query(input),
      signal: controller.signal,
      onTask: (next) => {
        setActiveBatchTask({
          batchId: reserved.batchId,
          creatorId: reserved.creatorId,
          taskId: reserved.operationId,
          task: next,
        });
        const now = Date.now();
        const stageChanged = next.collectionStage !== lastStage;
        if (
          !taskFinished(next) &&
          (stageChanged ||
            (next.completed !== lastCompleted &&
              now - lastInvalidateAt >= 3000))
        ) {
          lastInvalidateAt = now;
          lastCompleted = next.completed;
          lastStage = next.collectionStage;
          void taskApiRef.current.utils.xiaohongshu.list.invalidate();
          void taskApiRef.current.utils.xiaohongshu.notes.invalidate();
        }
        if (taskFinished(next) && !taskSettling(next)) {
          controller.abort();
          const latestBatch = batchRef.current;
          if (
            !stopRequested.current &&
            !batchAdvancingRef.current &&
            latestBatch &&
            latestBatch.id === reserved.batchId &&
            latestBatch.state === 'running'
          ) {
            void advanceCurrentBatchRef.current(latestBatch).catch((cause) => {
              toast.error(failureMessage(cause, '批量更新推进失败，请重试。'));
            });
          }
        }
      },
      onError: () => {
        // Keep watching across transient polling failures; user can stop anytime.
      },
    });
    return () => {
      controller.abort();
    };
  }, [activeReservedBatchKey]);
  const creatorNameOf = (id: string) =>
    creatorsListRef.current.find((item) => item.id === id)?.displayName ||
    '博主';
  const currentBatchTask =
    batch &&
    activeReservedBatchItem &&
    activeBatchTask &&
    activeBatchTask.batchId === batch.id &&
    activeBatchTask.taskId === activeReservedBatchItem.operationId
      ? activeBatchTask.task
      : null;
  useEffect(() => {
    const watchers = watchersRef.current;
    const activeMap = new Map<string, CreatorTaskEntry>();
    for (const entry of Object.values(creatorTasksRef.current)) {
      if (!taskFinished(entry.task) || taskSettling(entry.task)) {
        activeMap.set(entry.taskId, entry);
      }
    }
    for (const [watchedId, controller] of watchers) {
      if (!activeMap.has(watchedId)) {
        controller.abort();
        watchers.delete(watchedId);
      }
    }
    for (const [watchedId, entry] of activeMap) {
      if (watchers.has(watchedId)) continue;
      const controller = new AbortController();
      watchers.set(watchedId, controller);
      let lastInvalidateAt = 0;
      let lastCompleted = -1;
      let lastStage: string | undefined;
      void watchSubscriptionTask({
        taskId: watchedId,
        query: (input) => taskApiRef.current.subscriptionApi.task.query(input),
        signal: controller.signal,
        onTask: (next) => {
          const ownerId = entry.creatorId;
          setCreatorTasks((previous) => {
            const existing = previous[ownerId];
            if (!existing || existing.taskId !== watchedId) return previous;
            return {
              ...previous,
              [ownerId]: {
                ...existing,
                task: next,
                ...(taskFinished(next) && !taskSettling(next)
                  ? { cancelling: false }
                  : {}),
              },
            };
          });
          const now = Date.now();
          const progressed =
            next.completed !== lastCompleted ||
            next.collectionStage !== lastStage;
          if (
            !taskFinished(next) &&
            progressed &&
            (lastStage !== next.collectionStage ||
              now - lastInvalidateAt >= 3000)
          ) {
            lastInvalidateAt = now;
            lastCompleted = next.completed;
            lastStage = next.collectionStage;
            void taskApiRef.current.utils.xiaohongshu.list.invalidate();
            void taskApiRef.current.utils.xiaohongshu.notes.invalidate();
          }
          if (taskFinished(next) && !taskSettling(next)) {
            watchers.delete(watchedId);
            const latestEntry = creatorTasksRef.current[ownerId] ?? entry;
            const nextDownload =
              next.kind === 'download' &&
              canContinueCreatorQueue(next) &&
              next.state === 'completed'
                ? queuedDownloads.current.shift()
                : undefined;
            if (nextDownload) {
              void nextDownloadRef.current(nextDownload).catch((cause) => {
                queuedDownloads.current = [];
                toast.error(failureMessage(cause, '保存未完成，请重试。'));
                cacheExportSummary.current = '';
              });
              void taskApiRef.current.utils.xiaohongshu.notes.invalidate();
              return;
            }
            if (next.kind === 'download') queuedDownloads.current = [];
            const name = creatorNameOf(ownerId);
            const directoryNote = latestEntry.targetDirectory
              ? `，保存位置：${latestEntry.targetDirectory}`
              : '';
            const baseSummary =
              next.kind === 'download' && next.state === 'completed'
                ? `${name}：已下载 ${next.completed} 篇笔记${directoryNote}`
                : next.kind === 'download' && next.completed > 0
                  ? `${name}：${taskText(next)}${directoryNote}`
                  : next.collectionMode === 'metadata' &&
                      next.state === 'completed' &&
                      !next.code
                    ? `${name}：元数据同步完成（共 ${next.total} 篇，未自动下载正文与媒体）`
                    : `${name}：${taskText(next)}`;
            const summary = withCachedExportSummary(
              next.kind === 'download' ? cacheExportSummary.current : '',
              baseSummary,
            );
            if (next.state === 'completed') toast.success(summary);
            else if (next.state !== 'cancelled') toast.warning(summary);
            if (next.kind === 'download') cacheExportSummary.current = '';
            if (!mayResumeTask(next)) {
              setCreatorTasks((previous) => {
                const existing = previous[ownerId];
                if (!existing || existing.taskId !== watchedId) return previous;
                const rest = { ...previous };
                delete rest[ownerId];
                return rest;
              });
            }
            void taskApiRef.current.utils.xiaohongshu.list.invalidate();
            void taskApiRef.current.utils.xiaohongshu.notes.invalidate();
            void taskApiRef.current.utils.xiaohongshu.capability.invalidate();
          }
        },
        onError: () => toast.warning('进度读取暂时失败，正在重试…'),
      });
    }
  }, [activeTaskIdsKey]);
  const runScoped = async (
    lockRef: MutableRefObject<boolean>,
    setLock: (value: boolean) => void,
    operation: () => Promise<void>,
  ) => {
    if (lockRef.current) return;
    lockRef.current = true;
    setLock(true);
    setMessage('');
    try {
      await operation();
    } catch (cause) {
      const errorText = withCachedExportSummary(
        cacheExportSummary.current,
        failureMessage(cause, '操作失败，请稍后重试。'),
      );
      setMessage(errorText);
      toast.error(errorText);
      cacheExportSummary.current = '';
    } finally {
      lockRef.current = false;
      setLock(false);
    }
  };
  const handleResumeTask = (entry: CreatorTaskEntry) =>
    runScoped(creatorMutatingRef, setCreatorMutating, async () => {
      if (!mayResumeTask(entry.task) || !entry.taskId) return;
      let pickToken: string | undefined;
      let targetDirectory = entry.targetDirectory;
      if (entry.task.kind === 'download') {
        const chosen = await chooseConfirmedDirectory();
        if (chosen.cancelled) return;
        pickToken = chosen.pickToken;
        targetDirectory = chosen.directory || targetDirectory;
      }
      const receipt = await subscriptionApi.resumeTask
        .mutate({
          taskId: entry.taskId,
          ...(pickToken ? { pickToken } : {}),
        })
        .catch((cause: unknown) => {
          if (
            cause instanceof Error &&
            cause.message.includes('XHS_TASK_RECEIPT_UNCERTAIN')
          ) {
            const block = {
              state: 'blocked' as const,
              resumable: false,
              code: 'XHS_TASK_RECEIPT_UNCERTAIN',
              message: '任务状态未确认，请刷新页面。',
            };
            setCreatorTasks((previous) => {
              const existing = previous[entry.creatorId];
              if (!existing || existing.taskId !== entry.taskId)
                return previous;
              return {
                ...previous,
                [entry.creatorId]: {
                  ...existing,
                  task: { ...existing.task, ...block },
                },
              };
            });
          }
          throw cause;
        });
      trackTask(
        receipt,
        entry.task.kind,
        entry.task.total,
        entry.task.collectDetails === true || !!entry.task.collectionStage,
        entry.task.collectionMode,
        targetDirectory,
      );
    });
  const handleCancelTask = async (entry: CreatorTaskEntry) => {
    const currentEntry = creatorTasksRef.current[entry.creatorId];
    if (
      !currentEntry ||
      currentEntry.taskId !== entry.taskId ||
      taskFinished(currentEntry.task) ||
      currentEntry.cancelling
    )
      return;
    if (currentEntry.task.kind === 'download') queuedDownloads.current = [];
    setCreatorTasks((previous) => {
      const existing = previous[entry.creatorId];
      if (!existing || existing.taskId !== entry.taskId) return previous;
      return {
        ...previous,
        [entry.creatorId]: { ...existing, cancelling: true },
      };
    });
    try {
      await subscriptionApi.cancelTask.mutate({ taskId: entry.taskId });
    } catch (cause) {
      setCreatorTasks((previous) => {
        const existing = previous[entry.creatorId];
        if (!existing || existing.taskId !== entry.taskId) return previous;
        return {
          ...previous,
          [entry.creatorId]: { ...existing, cancelling: false },
        };
      });
      const latest = creatorTasksRef.current[entry.creatorId];
      if (latest && !taskFinished(latest.task))
        toast.error(failureMessage(cause, '取消失败，请重试。'));
    }
  };
  const dismissTaskEntry = (entry: CreatorTaskEntry) => {
    setCreatorTasks((previous) => {
      const existing = previous[entry.creatorId];
      if (!existing || existing.taskId !== entry.taskId) return previous;
      const rest = { ...previous };
      delete rest[entry.creatorId];
      return rest;
    });
  };
  useEffect(() => {
    if (
      pendingCreatorId.current &&
      creators.data?.items.some(
        (creator) => creator.id === pendingCreatorId.current,
      )
    ) {
      pendingCreatorId.current = '';
    }
    if (
      creatorId &&
      creatorId !== pendingCreatorId.current &&
      !creators.isFetching &&
      creators.data &&
      !creators.data.items.some((creator) => creator.id === creatorId)
    ) {
      setCreatorId('');
      setSelectedIds(new Set());
    }
  }, [creators.data, creators.isFetching, creatorId]);
  const selectCreator = (id: string) => {
    if (pendingCreatorId.current && id !== pendingCreatorId.current) {
      pendingCreatorId.current = '';
    }
    setCreatorId(id);
    setLoadedCount(20);
    setExportOpen(false);
    setZipProgress(null);
    setSearch('');
    setDateSelection({ mode: 'day', start: '', end: '' });
    setSelectedIds(new Set());
    setMessage('');
    setMobileSidebarOpen(false);
  };
  const handleSearch = (value: string) => {
    setLoadedCount(20);
    setExportOpen(false);
    setSearch(value);
    setSelectedIds(new Set());
  };
  const selectNote = (id: string, selected: boolean) => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (selected) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  const updateCreator = async (
    id: string,
    scope: 'recent' | 'all' | 'selected' = 'recent',
    noteIds?: string[],
  ) => {
    const receipt = await fullCollectionApi.refreshFull.mutate({
      id,
      scope,
      mode: 'metadata',
      ...(scope === 'selected' ? { noteIds } : {}),
    });
    trackTask(receipt, 'list', 0, true, 'metadata');
  };
  const handleStopRefresh = async () => {
    const currentBatch = batchRef.current;
    if (currentBatch && ['running', 'paused'].includes(currentBatch.state)) {
      if (stopping) return;
      stopRequested.current = true;
      setStopping(true);
      try {
        const result = await stopBatch
          .mutateAsync({
            batchId: currentBatch.id,
          })
          .then(parsePersistentCreatorBatch);
        if (['complete', 'stopped', 'cancelled'].includes(result.state)) {
          forgetTerminalBatch(window.localStorage, result);
          rememberBatch(null);
        } else {
          rememberBatch(result);
        }
        toast.info('已停止更新');
      } catch {
        toast.error('停止更新失败，请重试');
      } finally {
        setStopping(false);
      }
    }
  };
  const handleScopedUpdate = async (scope: 'all' | 'selected') => {
    if (!current || !current.enabled) {
      toast.warning('请先选择并启用博主');
      return;
    }
    if (currentCreatorBusy) {
      toast.info('该博主已有后台同步任务正在进行');
      return;
    }
    if (!(await ensureCanRefresh())) {
      toast.warning('请先在账号管理中检查小红书登录状态');
      return;
    }
    const ids = visibleNotes
      .filter(
        (note) => note.creatorId === current.id && selectedIds.has(note.id),
      )
      .map((note) => note.id);
    if (scope === 'selected' && !ids.length) {
      toast.warning('请先选择要更新的笔记');
      return;
    }
    if (ids.length > 1000) {
      toast.warning('单次最多更新 1000 篇，请缩小范围');
      return;
    }
    void runScoped(creatorMutatingRef, setCreatorMutating, async () => {
      await updateCreator(
        current.id,
        scope,
        scope === 'selected' ? ids : undefined,
      );
    });
  };
  const directExistingCreator = useMemo(
    () =>
      resolution
        ? null
        : findSubscribedCreatorByInput(profileUrl, knownCreators),
    [resolution, profileUrl, knownCreators],
  );
  const alreadySubscribed = useMemo(() => {
    const existingId =
      resolution?.existingCreatorId ?? directExistingCreator?.id ?? null;
    if (!existingId) return null;
    const localCreator =
      knownCreators.find((creator) => creator.id === existingId) ??
      directExistingCreator;
    const groupName = localCreator?.groupId
      ? groups.data?.items.find((group) => group.id === localCreator.groupId)
          ?.name || '已分组'
      : '未分组';
    return {
      creatorId: existingId,
      inputKind: resolution?.inputKind ?? ('profile' as const),
      name:
        resolution?.author.name ||
        localCreator?.displayName ||
        directExistingCreator?.displayName ||
        '已订阅博主',
      profileUrl:
        resolution?.author.profileUrl ||
        localCreator?.profileUrl ||
        directExistingCreator?.profileUrl ||
        '',
      groupId: localCreator?.groupId ?? null,
      groupName,
      enabled: localCreator?.enabled !== false,
    };
  }, [resolution, directExistingCreator, knownCreators, groups.data?.items]);
  const handleViewExistingCreator = (existingId: string) => {
    if (!creators.data?.items.some((creator) => creator.id === existingId)) {
      setCreatorMetricFilter({});
      pendingCreatorId.current = existingId;
      if (
        !allCreators.data?.items.some((creator) => creator.id === existingId)
      ) {
        void utils.xiaohongshu.list.invalidate();
      }
    }
    const target = knownCreators.find((creator) => creator.id === existingId);
    if (
      folderFilter !== 'all' &&
      (!target ||
        (folderFilter === 'ungrouped'
          ? !!target.groupId
          : target.groupId !== folderFilter))
    ) {
      setFolderFilter('all');
    }
    selectCreator(existingId);
    setProfileUrl('');
    setResolution(null);
    setMessage('');
    setAdding(false);
  };
  const handleResolve = () => {
    if (directExistingCreator) {
      toast.info(`该博主「${directExistingCreator.displayName}」已订阅`);
      return;
    }
    return runScoped(addingActive, setAddingBusy, async () => {
      setResolution(null);
      const result = await subscriptionApi.resolveSubscription.mutate({
        url: profileUrl.trim(),
      });
      setResolution(result);
      if (result.existingCreatorId) {
        toast.info(`该博主「${result.author.name}」已订阅`);
      }
    });
  };
  const handleAdd = () => {
    if (resolution?.existingCreatorId) {
      handleViewExistingCreator(resolution.existingCreatorId);
      return;
    }
    return runScoped(addingActive, setAddingBusy, async () => {
      if (!resolution) return;
      if (resolution.existingCreatorId) {
        handleViewExistingCreator(resolution.existingCreatorId);
        return;
      }
      if (new Date(resolution.expiresAt).getTime() <= Date.now()) {
        setResolution(null);
        throw new Error('确认已过期，请重新识别链接。');
      }
      const result = (await subscriptionApi.subscribe.mutate({
        resolutionId: resolution.resolutionId,
        ...(subscriptionGroup ? { groupId: subscriptionGroup } : {}),
      })) as Awaited<ReturnType<typeof subscriptionApi.subscribe.mutate>> & {
        collection?: TaskReceipt;
        collectionError?: string;
      };
      if (result.subscribed !== true)
        throw new Error('订阅未确认，请刷新后重试。');
      pendingCreatorId.current = result.creatorId;
      setCreatorId(result.creatorId);
      setSelectedIds(new Set());
      setFolderFilter('all');
      setProfileUrl('');
      setResolution(null);
      setAdding(false);
      if (result.collection?.taskId) {
        toast.success(
          '已订阅，后台正在同步博主资料与互动数据（可自由切换其他博主）',
        );
        trackTask(result.collection, 'list', 0, true, 'metadata');
      } else {
        toast.success('已订阅');
      }
      void utils.xiaohongshu.list
        .invalidate()
        .catch(() => toast.warning('博主列表刷新失败，请稍后刷新页面'));
    });
  };
  const advanceCurrentBatch = async (
    initial: PersistentCreatorBatch,
    options?: { resume?: boolean },
  ) => {
    if (batchAdvancingRef.current) return;
    batchAdvancingRef.current = true;
    setBatchAdvancing(true);
    try {
      const currentBatch = await advancePersistentBatch(
        initial,
        (batchId, resume) =>
          advanceBatch
            .mutateAsync({ batchId, ...(resume ? { resume: true } : {}) })
            .then(parsePersistentCreatorBatch),
        (batchId) =>
          utils.xiaohongshu.refreshBatchStatus
            .fetch({ batchId })
            .then(parsePersistentCreatorBatch),
        () => stopRequested.current,
        rememberBatch,
        { resume: options?.resume === true },
      );
      await Promise.all([
        utils.xiaohongshu.list.invalidate(),
        utils.xiaohongshu.notes.invalidate(),
      ]).catch(() => undefined);
      if (['complete', 'stopped', 'cancelled'].includes(currentBatch.state)) {
        forgetTerminalBatch(window.localStorage, currentBatch);
        rememberBatch(null);
        const done = currentBatch.items.filter(
          (item) => item.state === 'complete',
        ).length;
        const partial = currentBatch.items.filter(
          (item) => item.state === 'partial',
        ).length;
        if (currentBatch.state === 'complete')
          toast.success(
            partial
              ? `更新结束：完成 ${done} 位，部分完成 ${partial} 位`
              : `全部更新完成（${done} 位博主）`,
          );
      } else if (currentBatch.state === 'paused') {
        toast.warning(
          currentBatch.pauseDetail?.message ||
            '全部更新已暂停，可点击继续或停止更新。',
        );
      }
    } finally {
      batchAdvancingRef.current = false;
      setBatchAdvancing(false);
    }
  };
  advanceCurrentBatchRef.current = advanceCurrentBatch;
  const handleResumeRefresh = () => {
    const currentBatch = batchRef.current;
    if (!currentBatch) return;
    stopRequested.current = false;
    void advanceCurrentBatch(currentBatch, { resume: true }).catch((cause) => {
      toast.error(failureMessage(cause, '继续全部更新失败，请重试。'));
    });
  };
  const handleOpenXhsBrowser = () => {
    void openXhsBrowser
      .mutateAsync(undefined)
      .then(() => {
        void utils.xiaohongshu.capability.invalidate();
        toast.info(
          '已打开小红书独立浏览器窗口，请完成登录或验证后再继续更新。',
        );
      })
      .catch((cause) => {
        toast.error(
          failureMessage(
            cause,
            '无法打开小红书浏览器窗口，请检查账号管理设置。',
          ),
        );
      });
  };
  const handleClearLocalFence = () => {
    void clearXhsFence
      .mutateAsync()
      .then(async () => {
        void utils.xiaohongshu.capability.invalidate();
        const currentBatch = batchRef.current;
        if (currentBatch && currentBatch.state === 'paused') {
          const refreshed = await utils.xiaohongshu.refreshBatchStatus
            .fetch({ batchId: currentBatch.id })
            .then(parsePersistentCreatorBatch)
            .catch(() => null);
          if (refreshed) rememberBatch(refreshed);
        }
        toast.success('已解除本地风控锁定，现在可以点击继续更新。');
      })
      .catch((cause) => {
        toast.error(
          failureMessage(cause, '解除本地锁定失败，请先停止进行中的任务。'),
        );
      });
  };
  const handleRefreshAll = () =>
    runScoped(batchStartingRef, setBatchStarting, async () => {
      if (!batchChecked || !(await ensureCanRefresh())) return;
      stopRequested.current = false;
      if (
        batchRef.current &&
        ['complete', 'stopped', 'cancelled'].includes(batchRef.current.state)
      ) {
        forgetTerminalBatch(window.localStorage, batchRef.current);
        rememberBatch(null);
      }
      const ids = (creators.data?.items || [])
        .filter((creator) => creator.enabled)
        .map((creator) => creator.id);
      if (!ids.length) return;
      let created: PersistentCreatorBatch;
      try {
        created = await createPersistentBatch(
          window.localStorage,
          () => crypto.randomUUID(),
          () =>
            utils.xiaohongshu.activeRefreshBatch
              .fetch()
              .then(parseOptionalPersistentCreatorBatch),
          (batchId) =>
            createBatch
              .mutateAsync({ batchId, ids })
              .then(parsePersistentCreatorBatch),
        );
      } catch (error) {
        setBatchChecked(false);
        throw error;
      }
      rememberBatch(created);
      await advanceCurrentBatch(created);
    });
  const handleDownload = () =>
    runScoped(exportBusyRef, setExportBusy, async () => {
      const controller = new AbortController();
      zipController.current = controller;
      const scopeName = current?.displayName || '全部笔记';
      const allScope = { creatorId: creatorId || undefined };
      const scope = exportScope;
      const selectedSnapshot = [...selectedArchives];
      const combinationSnapshot = compiledConditions;
      const filterSnapshot = {
        ...notesInput,
        ...(notes.data?.queryVersion
          ? { queryVersion: notes.data.queryVersion }
          : {}),
      };
      setExportOpen(false);
      setProgressOpen(true);
      setZipProgress({ completed: 0, total: 0, state: 'running' });
      let completed = 0;
      let total = 0;
      try {
        const exportFilter = scope === 'all' ? allScope : filterSnapshot;
        const freshScope =
          scope === 'selected'
            ? undefined
            : await utils.client.xiaohongshu.notes.query(exportFilter);
        const exportSnapshot = {
          ...exportFilter,
          ...(freshScope?.queryVersion
            ? { queryVersion: freshScope.queryVersion }
            : {}),
        };
        const candidates =
          scope === 'selected'
            ? selectedSnapshot
            : scope === 'filtered'
              ? filterNotes(freshScope!.items, combinationSnapshot)
              : freshScope!.items;
        if (controller.signal.aborted) {
          setZipProgress({ completed, total, state: 'cancelled' });
          return;
        }
        const ids = candidates
          .filter((note) => note.status === 'complete')
          .map((note) => note.id);
        total = ids.length;
        if (!ids.length) throw new Error('此范围暂无已保存完整的笔记。');
        setZipProgress({ completed, total, state: 'running' });
        const result = await exportArchiveGroups({
          notes: candidates.filter((note) => note.status === 'complete'),
          signal: controller.signal,
          // The owner partitions filenames; the query version belongs to the
          // entire confirmed scope, including a mixed-author selection.
          send: (_creatorId, noteIds) =>
            utils.client.xiaohongshu.export.mutate(
              { ...exportSnapshot, noteIds },
              { signal: controller.signal },
            ),
          save: (receipt, part, parts, authorId, authors) => {
            const bytes = Uint8Array.from(atob(receipt.base64), (char) =>
              char.charCodeAt(0),
            );
            const url = URL.createObjectURL(
              new Blob([bytes], { type: receipt.mimeType }),
            );
            const link = document.createElement('a');
            try {
              link.href = url;
              link.download =
                (authors > 1
                  ? authorId.replace(/[^a-zA-Z0-9_-]/g, '_') + '-'
                  : '') +
                (parts > 1
                  ? receipt.filename.replace(/\.zip$/i, '') +
                    `-part-${part}-of-${parts}.zip`
                  : receipt.filename);
              document.body.appendChild(link);
              link.click();
            } finally {
              link.remove();
              URL.revokeObjectURL(url);
            }
          },
          onProgress: (count, size) => {
            completed = count;
            setZipProgress({ completed, total: size, state: 'running' });
          },
        });
        setZipProgress({
          completed: result.completed,
          total: result.total,
          state: result.cancelled ? 'cancelled' : 'completed',
        });
        toast.success(
          `${scopeName}：ZIP 导出${result.cancelled ? '已取消' : '已完成'}（${result.completed}/${result.total} 篇）`,
        );
      } catch (cause) {
        setZipProgress({ completed, total, state: 'failed' });
        throw cause;
      } finally {
        if (zipController.current === controller) zipController.current = null;
      }
    });
  const startDownloadJob = async (job: {
    creatorId: string;
    noteIds: string[];
    confirmedDirectory?: string;
  }) => {
    if (!saveSettings) throw new Error('请先读取本机保存设置。');
    const chosen = job.confirmedDirectory
      ? await authorizeConfirmedDirectory(job.confirmedDirectory)
      : await chooseConfirmedDirectory();
    if ('cancelled' in chosen && chosen.cancelled) {
      queuedDownloads.current = [];
      toast.info('已取消保存，未开始下载。');
      return;
    }
    const pickToken = chosen.pickToken;
    const resolvedDirectory =
      chosen.directory || job.confirmedDirectory || saveSettings.directory;
    const receipt = await subscriptionApi.downloadNotes.mutate({
      creatorId: job.creatorId,
      noteIds: job.noteIds,
      ...(pickToken ? { pickToken } : {}),
    });
    trackTask(
      receipt,
      'download',
      job.noteIds.length,
      false,
      undefined,
      resolvedDirectory,
    );
  };
  nextDownloadRef.current = startDownloadJob;
  const handleLocalSave = (
    archivedOnly = false,
    scope: 'selected' | 'filtered' | 'all' = 'selected',
    confirmedDirectory?: string,
    confirmedIds?: string[],
  ) =>
    runScoped(exportBusyRef, setExportBusy, async () => {
      cacheExportSummary.current = '';
      let targets = archivedOnly
        ? selectedArchives
        : visibleNotes.filter(
            (note) =>
              selectedIds.has(note.id) &&
              (note.kind === 'image-text' || note.status === 'complete'),
          );
      if (!archivedOnly && scope !== 'selected') {
        const result = await utils.client.xiaohongshu.notes.query(
          scope === 'all' ? { creatorId: creatorId || undefined } : notesInput,
        );
        const matching =
          scope === 'filtered'
            ? filterNotes(result.items, compiledConditions)
            : result.items;
        targets = matching.filter(
          (note) => note.kind === 'image-text' || note.status === 'complete',
        );
      }
      if (
        confirmedIds &&
        (targets.length !== confirmedIds.length ||
          targets.some((note) => !confirmedIds.includes(note.id)))
      )
        throw Error('导出范围已变化，请重新确认。');
      if (!saveSettings || !targets.length) return;
      let resolvedDirectory = confirmedDirectory || saveSettings.directory;
      if (archivedOnly || targets.some((note) => note.status === 'complete')) {
        const cachedTargets = archivedOnly
          ? targets
          : targets.filter((note) => note.status === 'complete');
        let cacheFailed = false;
        const items = cachedTargets.map((note) => ({
          id: note.id,
          creatorId: note.creatorId,
        }));
        if (items.length > 5000)
          throw Error('单次最多导出 5000 篇，请缩小所选范围。');
        const chosen = confirmedDirectory
          ? await authorizeConfirmedDirectory(confirmedDirectory)
          : await chooseConfirmedDirectory();
        if ('cancelled' in chosen && chosen.cancelled) {
          toast.info('已取消保存，未开始导出。');
          return;
        }
        resolvedDirectory = chosen.directory || resolvedDirectory;
        const controller = new AbortController();
        cacheExportController.current = controller;
        setCacheExporting(true);
        toast.info(
          `正在保存 ${items.length} 篇已选归档到 ${resolvedDirectory}，仅使用缓存。`,
        );
        try {
          const receipt = await localApi<{
            results: Array<{
              id: string;
              saved?: { alreadySaved: boolean; status?: string };
              error?: string;
            }>;
            cancelled: boolean;
          }>(
            '/xiaohongshu/cache-export',
            { items, pickToken: chosen.pickToken },
            controller.signal,
          );
          if (
            !receipt ||
            typeof receipt.cancelled !== 'boolean' ||
            !Array.isArray(receipt.results) ||
            receipt.results.length > items.length ||
            receipt.results.some(
              (result, index) =>
                result.id !== items[index].id ||
                (!result.saved && !result.error) ||
                Boolean(result.saved && result.error) ||
                (result.error && typeof result.error !== 'string') ||
                (result.saved &&
                  (typeof result.saved.alreadySaved !== 'boolean' ||
                    (result.saved.status !== undefined &&
                      !['new', 'skipped', 'repaired'].includes(
                        result.saved.status,
                      )))),
            ) ||
            (!receipt.cancelled && receipt.results.length !== items.length)
          )
            throw Error('缓存保存回执不完整，请先检查目录；不会自动重试。');
          const saved = receipt.results.filter(
            (result) => result.saved && !result.error,
          );
          const failed = receipt.results.filter((result) => result.error);
          cacheFailed = receipt.cancelled || failed.length > 0;
          if (
            !cacheFailed &&
            !archivedOnly &&
            targets.length > cachedTargets.length
          )
            cacheExportSummary.current = `已导出 ${saved.length}/${items.length} 篇。`;
          const missing = failed.filter((result) =>
            [
              'XHS_CACHED_ARTICLE_UNAVAILABLE',
              'VERIFIED_ARTICLE_UNAVAILABLE',
              'XHS_CACHED_VIDEO_UNAVAILABLE',
              'XHS_CACHED_VIDEO_INVALID',
            ].includes(result.error!),
          ).length;
          const summary = `${receipt.cancelled ? '已取消：' : ''}新增 ${saved.filter((result) => !result.saved!.alreadySaved && result.saved!.status !== 'repaired').length} · 跳过 ${saved.filter((result) => result.saved!.alreadySaved && result.saved!.status !== 'repaired').length} · 补齐 ${saved.filter((result) => result.saved!.status === 'repaired').length} · 失败 ${failed.length}${missing ? `（${missing} 篇内容不完整）` : ''}${resolvedDirectory ? ` · 保存位置：${resolvedDirectory}` : ''}`;
          if (failed.length || receipt.cancelled) toast.warning(summary);
          else toast.success(summary);
        } catch {
          cacheFailed = true;
          toast.warning(
            controller.signal.aborted
              ? '已停止后续保存，请检查保存目录。'
              : '保存未确认，请检查保存目录。',
          );
        } finally {
          if (cacheExportController.current === controller)
            cacheExportController.current = null;
          setCacheExporting(false);
        }
        if (archivedOnly || cacheFailed) return;
        targets = targets.filter((note) => note.status !== 'complete');
        if (!targets.length) return;
      }
      const byAuthor = new Map<string, string[]>();
      for (const note of targets) {
        const ids = byAuthor.get(note.creatorId) || [];
        ids.push(note.id);
        byAuthor.set(note.creatorId, ids);
      }
      const jobs = [...byAuthor].map(([creatorId, noteIds]) => ({
        creatorId,
        noteIds,
        ...(resolvedDirectory ? { confirmedDirectory: resolvedDirectory } : {}),
      }));
      queuedDownloads.current = jobs.slice(1);
      await startDownloadJob(jobs[0]);
    });
  const handleChooseDirectory = () =>
    runScoped(creatorMutatingRef, setCreatorMutating, async () => {
      const chosen = await localApi<DirectoryChoice>('/directory', {});
      if (chosen.cancelled) return;
      setSaveSettings({
        directory: chosen.directory,
        askEveryTime: chosen.askEveryTime,
      });
      setDirectory(chosen.directory);
      toast.success(`已更新保存目录：${chosen.directory}`);
    });
  const handleSaveSettings = (
    askEveryTime = saveSettings?.askEveryTime || false,
  ) =>
    runScoped(creatorMutatingRef, setCreatorMutating, async () => {
      const settings = await localApi<SaveSettings>('/settings', {
        askEveryTime,
      });
      setSaveSettings(settings);
      setDirectory(settings.directory);
      toast.success('已保存设置');
    });
  const invalidateFolders = async () => {
    setSelectedIds(new Set());
    await Promise.all([
      utils.xiaohongshu.groups.invalidate(),
      utils.xiaohongshu.list.invalidate(),
      utils.xiaohongshu.notes.invalidate(),
    ]);
  };
  return (
    <main className="feed-workspace" aria-label="小红书博主与笔记管理">
      <div className="feed-source-controls flex shrink-0 items-center gap-2 border-b border-neutral-200 px-3 py-2 dark:border-neutral-700">
        {current && (
          <XhsCreatorAvatar
            url={
              (current as typeof current & { avatarUrl?: string | null })
                .avatarUrl
            }
            name={current.displayName}
          />
        )}
        <label className="min-w-0 flex-1 text-xs text-neutral-500">
          当前博主
          <select
            aria-label="手机选择小红书博主"
            className="bg-background mt-1 w-full min-w-0 rounded border p-2 text-sm"
            value={creatorId}
            onChange={(event) => {
              setFolderFilter('all');
              selectCreator(event.target.value);
            }}
          >
            <option value="">全部笔记</option>
            {creators.data?.items.map((creator) => (
              <option key={creator.id} value={creator.id}>
                {creator.displayName}
              </option>
            ))}
          </select>
        </label>
        <Button
          size="sm"
          variant="flat"
          aria-expanded={mobileSidebarOpen}
          aria-controls="xiaohongshu-management-sidebar"
          onPress={() => setMobileSidebarOpen(!mobileSidebarOpen)}
        >
          {mobileSidebarOpen ? '收起管理' : '管理与分组'}
        </Button>
        {folderFilter !== 'all' && (
          <span className="feed-active-group text-xs" role="status">
            分组：
            {folderFilter === 'ungrouped'
              ? '未分组'
              : groups.data?.items.find((folder) => folder.id === folderFilter)
                  ?.name}
          </span>
        )}
      </div>
      <aside
        id="xiaohongshu-management-sidebar"
        className={`mac-sidebar feed-sidebar ${mobileSidebarOpen ? 'feed-sidebar-open' : ''}`}
        aria-label="小红书博主列表"
      >
        <div className="flex items-center justify-between px-4 py-3">
          <span className="text-[13px] font-bold text-neutral-400">
            小红书 · {creators.data?.items.length || 0}
          </span>
          <div className="flex gap-1">
            <Button
              size="sm"
              variant="light"
              isDisabled={folderBusy}
              onPress={() => {
                setManaging(!managing);
                setSelectedCreators([]);
              }}
            >
              管理
            </Button>
            <Button
              size="sm"
              variant="light"
              isDisabled={addingBusy}
              onPress={() => {
                setResolution(null);
                setMessage('');
                setProfileUrl('');
                setSubscriptionGroup(
                  folderFilter !== 'all' && folderFilter !== 'ungrouped'
                    ? folderFilter
                    : '',
                );
                setAdding(true);
              }}
            >
              订阅
            </Button>
          </div>
        </div>
        <ManagementFolders
          folders={groups.data?.items || []}
          members={allCreators.data?.items.map((creator) => ({
            id: creator.id,
            name: creator.displayName,
            groupId: creator.groupId,
          }))}
          filter={folderFilter}
          selectedIds={selectedCreators}
          dragType="application/x-wewe-xiaohongshu"
          disabled={folderBusy || !groups.data}
          onFilter={(filter) => {
            setFolderFilter(filter);
            setCreatorId('');
            setLoadedCount(20);
            setSelectedIds(new Set());
            setSelectedCreators([]);
          }}
          onBusyChange={setFolderBusy}
          onReorder={async (ids, expectedIds) => {
            await utils.xiaohongshu.groups.cancel();
            const saved = await reorderGroups.mutateAsync({ ids, expectedIds });
            await utils.xiaohongshu.groups.cancel();
            const orders = new Map(saved.ids.map((id, order) => [id, order]));
            utils.xiaohongshu.groups.setData(undefined, (previous) => {
              if (!previous) return previous;
              return {
                ...previous,
                items: previous.items
                  .map((folder) => ({
                    ...folder,
                    order: orders.get(folder.id) ?? folder.order,
                  }))
                  .sort(
                    (a, b) => a.order - b.order || a.id.localeCompare(b.id),
                  ),
              };
            });
            void groups.refetch().then(
              (result) => {
                if (result.error)
                  toast.warning(
                    '文件夹排序已保存，列表刷新失败，请稍后刷新页面核对',
                  );
              },
              () =>
                toast.warning(
                  '文件夹排序已保存，列表刷新失败，请稍后刷新页面核对',
                ),
            );
          }}
          onSave={async (input) => {
            await utils.xiaohongshu.groups.cancel();
            const saved = await saveGroup.mutateAsync(input);
            await utils.xiaohongshu.groups.cancel();
            utils.xiaohongshu.groups.setData(undefined, (previous) => {
              if (!previous) return previous;
              const exists = previous.items.some(
                (folder) => folder.id === saved.id,
              );
              return {
                ...previous,
                items: exists
                  ? previous.items.map((folder) =>
                      folder.id === saved.id ? saved : folder,
                    )
                  : [...previous.items, saved].sort(
                      (a, b) => a.order - b.order || a.id.localeCompare(b.id),
                    ),
              };
            });
          }}
          onRemove={async (id) => {
            await removeGroup.mutateAsync({ id });
            if (folderFilter === id) setFolderFilter('all');
            await invalidateFolders();
          }}
          onMove={async (ids, groupId) => {
            await utils.xiaohongshu.list.cancel();
            const saved = await moveCreators.mutateAsync({ ids, groupId });
            await utils.xiaohongshu.list.cancel();
            const moved = new Set(saved.ids);
            const update = (previous: typeof creators.data) =>
              previous && {
                ...previous,
                items: previous.items.map((creator) =>
                  moved.has(creator.id)
                    ? { ...creator, groupId: saved.groupId }
                    : creator,
                ),
              };
            utils.xiaohongshu.list.setData(creatorMetricFilter, update);
            utils.xiaohongshu.list.setData(undefined, update);
            setSelectedCreators([]);
            setSelectedIds(new Set());
            void Promise.all([
              utils.xiaohongshu.groups.invalidate(undefined, undefined, {
                throwOnError: true,
              }),
              utils.xiaohongshu.list.invalidate(undefined, undefined, {
                throwOnError: true,
              }),
              utils.xiaohongshu.notes.invalidate(undefined, undefined, {
                throwOnError: true,
              }),
            ]).catch(() =>
              toast.warning('分类已保存，列表刷新失败，请稍后刷新页面核对'),
            );
          }}
        />
        {groups.error && (
          <p role="alert" className="px-4 text-xs text-red-600">
            文件夹加载失败，请刷新页面。
          </p>
        )}
        {creators.error && (
          <p role="alert" className="px-4 text-xs text-red-600">
            博主列表加载失败，请刷新页面。
          </p>
        )}
        {managing && visibleCreators.length > 0 && (
          <Checkbox
            size="sm"
            className="px-4 py-2"
            aria-label="选择当前文件夹全部博主"
            isDisabled={folderBusy}
            isSelected={visibleCreators.every((creator) =>
              selectedCreators.includes(creator.id),
            )}
            onValueChange={(value) =>
              setSelectedCreators(
                value ? visibleCreators.map((creator) => creator.id) : [],
              )
            }
          >
            全选博主
          </Checkbox>
        )}
        <XhsNumericFilter
          disabled={false}
          creator
          value={creatorMetricFilter}
          onChange={(value) => {
            setCreatorMetricFilter(value as typeof creatorMetricFilter);
            setSelectedCreators([]);
            setSelectedIds(new Set());
          }}
        />
        {current && (
          <XhsCreatorMetricRefresh
            key={current.id}
            creatorId={current.id}
            enabled={
              !currentCreatorBusy && capability.data?.canRefresh === true
            }
          />
        )}
        <ul>
          {visibleCreators.map((creator) => {
            const creatorTask = creatorTasks[creator.id];
            const creatorSyncing =
              !!creatorTask &&
              (!taskFinished(creatorTask.task) ||
                taskSettling(creatorTask.task));
            const isActive = creatorId === creator.id && !managing;
            return (
              <li
                key={creator.id}
                className={`mac-sidebar-item xhs-creator-item ${isActive ? 'active' : ''}`}
                draggable={!folderBusy}
                onDragStart={(event) => {
                  if (folderBusy) {
                    event.preventDefault();
                    return;
                  }
                  event.dataTransfer.setData(
                    'application/x-wewe-xiaohongshu',
                    creator.id,
                  );
                  event.dataTransfer.effectAllowed = 'move';
                }}
              >
                {managing && (
                  <Checkbox
                    size="sm"
                    aria-label={`选择博主 ${creator.displayName}`}
                    isDisabled={folderBusy}
                    isSelected={selectedCreators.includes(creator.id)}
                    onValueChange={(value) =>
                      setSelectedCreators((previous) =>
                        value
                          ? [...previous, creator.id]
                          : previous.filter((id) => id !== creator.id),
                      )
                    }
                  />
                )}
                <button
                  type="button"
                  title={creator.displayName}
                  aria-pressed={creatorId === creator.id}
                  className="flex min-w-0 flex-1 items-center gap-2.5 text-left text-sm"
                  onClick={() => selectCreator(creator.id)}
                >
                  <XhsCreatorAvatar
                    url={
                      (
                        creator as typeof creator & {
                          avatarUrl?: string | null;
                        }
                      ).avatarUrl
                    }
                    name={creator.displayName}
                  />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="xhs-creator-name text-[13px] font-medium">
                      {creator.displayName}
                    </span>
                    <span
                      className={`block min-w-0 ${isActive ? 'text-white/85' : 'text-neutral-500 dark:text-neutral-400'}`}
                    >
                      <XhsMetricLine
                        snapshot={creator.metrics}
                        creator
                        compact
                        showUpdatedAt={false}
                      />
                    </span>
                  </span>
                </button>
                <span className="flex shrink-0 flex-col items-end gap-0.5 text-xs">
                  {creatorSyncing && (
                    <span
                      className={`text-[11px] font-medium ${isActive ? 'text-white/90' : 'text-primary'}`}
                    >
                      {creatorTask.task.kind === 'download'
                        ? '下载中'
                        : '同步中'}
                    </span>
                  )}
                  <span
                    className={`tabular-nums ${isActive ? 'text-white/80' : 'opacity-60'}`}
                  >
                    {creator._count.notes}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
        {!creators.isLoading && !creators.error && !visibleCreators.length && (
          <p className="p-4 text-sm text-neutral-500">
            {folderFilter === 'all' ? '尚未添加博主。' : '此文件夹暂无博主。'}
          </p>
        )}
      </aside>
      <section
        className="mac-content feed-content !min-w-0 !overflow-y-auto"
        aria-label="小红书笔记列表"
      >
        {cacheExporting && (
          <div className="flex items-center justify-between border-b px-3 py-1.5 text-xs">
            <span>正在导出笔记…</span>
            <Button
              size="sm"
              variant="light"
              onPress={() => cacheExportController.current?.abort()}
            >
              停止导出
            </Button>
          </div>
        )}
        {zipProgress && zipProgress.state === 'running' && (
          <SubscriptionProgress
            ariaLabel="ZIP 导出进度"
            value={zipProgress.completed}
            total={zipProgress.total}
            progressLabel="已导出的笔记数量"
            label={`ZIP 导出 ${zipProgress.completed}/${zipProgress.total}`}
            open={progressOpen}
            onOpenChange={setProgressOpen}
            summary={progressOpen ? '收起进度' : '查看进度'}
            actions={
              <Button
                size="sm"
                variant="light"
                onPress={() => zipController.current?.abort()}
              >
                取消导出
              </Button>
            }
          >
            <p role="status" className="text-xs text-neutral-500">
              正在导出 {zipProgress.completed}/{zipProgress.total} 篇…
            </p>
          </SubscriptionProgress>
        )}
        {displayedTaskEntry && (
          <SubscriptionProgress
            ariaLabel="笔记任务进度"
            compact={
              taskFinished(displayedTaskEntry.task) &&
              !taskSettling(displayedTaskEntry.task)
            }
            value={
              displayedTaskEntry.task.completed +
              displayedTaskEntry.task.skipped
            }
            total={displayedTaskEntry.task.total}
            progressLabel="任务进度"
            label={`${creatorNameOf(displayedTaskEntry.creatorId)} · ${taskText(displayedTaskEntry.task)}${activeTaskEntries.length > 1 ? ` · 另有 ${activeTaskEntries.length - 1} 个后台任务` : ''}${displayedTaskEntry.task.kind === 'download' && queuedDownloads.current.length ? ` · 还有 ${queuedDownloads.current.length} 位博主` : ''}`}
            open={progressOpen}
            onOpenChange={setProgressOpen}
            summary={progressOpen ? '收起进度' : '查看进度'}
            actions={
              <>
                {displayedTaskEntry.creatorId &&
                  displayedTaskEntry.creatorId !== creatorId && (
                    <Button
                      size="sm"
                      variant="light"
                      onPress={() =>
                        selectCreator(displayedTaskEntry.creatorId)
                      }
                    >
                      查看该博主
                    </Button>
                  )}
                {!taskFinished(displayedTaskEntry.task) ? (
                  <Button
                    size="sm"
                    variant="light"
                    isDisabled={!!displayedTaskEntry.cancelling}
                    onPress={() => void handleCancelTask(displayedTaskEntry)}
                  >
                    {displayedTaskEntry.cancelling ? '正在取消…' : '取消'}
                  </Button>
                ) : mayResumeTask(displayedTaskEntry.task) ? (
                  <>
                    {(displayedTaskEntry.task.code ===
                      'XHS_SOURCE_HISTORY_REVIEW_REQUIRED' ||
                      displayedTaskEntry.task.code ===
                        'XHS_SOURCE_RISK_REVIEW_REQUIRED') && (
                      <Button
                        size="sm"
                        color="warning"
                        variant="flat"
                        isDisabled={clearXhsFence.isLoading}
                        onPress={handleClearLocalFence}
                      >
                        解除本地风控锁定
                      </Button>
                    )}
                    {(displayedTaskEntry.task.code ===
                      'XHS_SOURCE_VERIFICATION_BLOCKED' ||
                      displayedTaskEntry.task.code === 'XHS_SESSION_REQUIRED' ||
                      displayedTaskEntry.task.code ===
                        'XHS_SOURCE_AUTHENTICATION_BLOCKED') && (
                      <Button
                        size="sm"
                        color="primary"
                        variant="flat"
                        isDisabled={openXhsBrowser.isLoading}
                        onPress={handleOpenXhsBrowser}
                      >
                        打开小红书浏览器
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="light"
                      isDisabled={creatorMutating}
                      onPress={() => void handleResumeTask(displayedTaskEntry)}
                    >
                      继续
                    </Button>
                    <Button
                      size="sm"
                      variant="light"
                      onPress={() => dismissTaskEntry(displayedTaskEntry)}
                    >
                      关闭
                    </Button>
                  </>
                ) : null}
              </>
            }
            notice={
              taskSettling(displayedTaskEntry.task) ? (
                <p role="status" className="text-xs text-neutral-500">
                  正在结束当前任务…
                </p>
              ) : undefined
            }
          >
            <p role="status" className="py-1 text-xs">
              {taskText(displayedTaskEntry.task)}
            </p>
            {displayedTaskEntry.task.kind === 'download' &&
              displayedTaskEntry.targetDirectory && (
                <p className="break-all py-1 text-xs text-neutral-500">
                  保存位置：{displayedTaskEntry.targetDirectory}
                </p>
              )}
            {taskNextStep(displayedTaskEntry.task) && (
              <p className="py-1 text-xs text-neutral-500">
                {taskNextStep(displayedTaskEntry.task)}
              </p>
            )}
          </SubscriptionProgress>
        )}
        {batch && ['running', 'paused'].includes(batch.state) && (
          <SubscriptionProgress
            ariaLabel="小红书全部更新进度"
            value={batchProgressValue(batch, currentBatchTask)}
            total={batch.items.length}
            progressLabel="全部更新进度"
            label={
              batch.state === 'paused'
                ? `全部更新已暂停（已完成 ${batchCompletedCount(batch)}/${batch.items.length} 位博主）`
                : activeReservedBatchItem
                  ? `全部更新中（已完成 ${batchCompletedCount(batch)}/${batch.items.length} 位博主）· 正在更新：${creatorNameOf(activeReservedBatchItem.creatorId)} · ${formatBatchActiveStep(currentBatchTask)}`
                  : `全部更新中（已完成 ${batchCompletedCount(batch)}/${batch.items.length} 位博主）`
            }
            open={batchProgressOpen}
            onOpenChange={setBatchProgressOpen}
            summary={batchProgressOpen ? '收起进度' : '查看进度'}
            actions={
              <>
                {activeReservedBatchItem &&
                  activeReservedBatchItem.creatorId !== creatorId && (
                    <Button
                      size="sm"
                      variant="light"
                      onPress={() =>
                        selectCreator(activeReservedBatchItem.creatorId)
                      }
                    >
                      查看该博主
                    </Button>
                  )}
                {batch.state === 'paused' &&
                  batch.pauseDetail?.action === 'open_browser' && (
                    <Button
                      size="sm"
                      color="primary"
                      variant="flat"
                      isDisabled={openXhsBrowser.isLoading}
                      onPress={handleOpenXhsBrowser}
                    >
                      打开小红书浏览器
                    </Button>
                  )}
                {batch.state === 'paused' &&
                  batch.pauseDetail?.action === 'clear_fence' && (
                    <Button
                      size="sm"
                      color="warning"
                      variant="flat"
                      isDisabled={clearXhsFence.isLoading}
                      onPress={handleClearLocalFence}
                    >
                      解除本地风控锁定
                    </Button>
                  )}
                {(batch.state === 'paused' ||
                  (!activeReservedBatchItem && !batchAdvancing)) && (
                  <Button
                    size="sm"
                    color="primary"
                    variant="flat"
                    isDisabled={stopping || batchAdvancing}
                    onPress={handleResumeRefresh}
                  >
                    继续更新
                  </Button>
                )}
                <Button
                  size="sm"
                  color="warning"
                  variant="flat"
                  isDisabled={stopping}
                  onPress={handleStopRefresh}
                >
                  {stopping ? '正在停止…' : '停止更新'}
                </Button>
              </>
            }
          >
            {batch.state === 'paused' && batch.pauseDetail?.message && (
              <p
                role="status"
                className="text-warning-600 dark:text-warning-400 py-1 text-xs font-medium"
              >
                {batch.pauseDetail.message}
              </p>
            )}
            <p className="py-1 text-xs text-neutral-500">
              更新方式：轻量增量查新，仅同步新增笔记及其发布时间与互动数据（新博主单次最多
              100 篇，历史老帖请在单博主页按需补齐）
            </p>
            <ul className="space-y-1 py-1">
              {batch.items.map((item) => {
                const isActive =
                  item.state === 'reserved' &&
                  item.operationId === activeReservedBatchItem?.operationId;
                return (
                  <li
                    key={`${item.position}-${item.creatorId}`}
                    className={`flex flex-wrap items-center justify-between gap-2 text-xs ${isActive ? 'font-medium text-neutral-900 dark:text-neutral-100' : 'text-neutral-600 dark:text-neutral-400'}`}
                  >
                    <span className="truncate">
                      {item.position + 1}. {creatorNameOf(item.creatorId)}
                    </span>
                    <span className="shrink-0">
                      {formatBatchItemStatus(
                        item,
                        isActive ? currentBatchTask : null,
                        batch.state,
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          </SubscriptionProgress>
        )}
        <SubscriptionToolbar>
          <div className="flex min-w-0 basis-full flex-wrap items-center gap-x-3 gap-y-1 sm:flex-1 sm:basis-0">
            <h1 className="truncate text-[15px] font-semibold">
              {current?.displayName ||
                (folderFilter === 'all' ? '全部笔记' : '分组笔记')}
            </h1>
            {current && <XhsMetricLine snapshot={current.metrics} creator />}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {batch && ['running', 'paused'].includes(batch.state) && (
              <>
                <span className="text-default-500 text-xs">
                  {batch.state === 'paused' ? '已暂停 ' : '更新中 '}
                  {batchCompletedCount(batch)}/{batch.items.length}
                  {batch.state === 'running' && activeReservedBatchItem
                    ? ` · ${formatBatchToolbarHint(creatorNameOf(activeReservedBatchItem.creatorId), currentBatchTask)}`
                    : ''}
                </span>
                {(batch.state === 'paused' ||
                  (!activeReservedBatchItem && !batchAdvancing)) && (
                  <Button
                    size="sm"
                    color="primary"
                    variant="flat"
                    isDisabled={stopping || batchAdvancing}
                    onPress={handleResumeRefresh}
                  >
                    继续更新
                  </Button>
                )}
                <Button
                  size="sm"
                  color="warning"
                  variant="flat"
                  isDisabled={stopping}
                  onPress={handleStopRefresh}
                >
                  {stopping ? '正在停止…' : '停止更新'}
                </Button>
              </>
            )}
            <SubscriptionSearch
              open={searchOpen}
              label="搜索笔记"
              controls="xhs-search-panel"
              onToggle={() => setSearchOpen(!searchOpen)}
            />
            <Button
              size="sm"
              color="primary"
              variant="flat"
              isDisabled={exportBusy}
              onPress={() => {
                setExportScope(selectedIds.size ? 'selected' : 'filtered');
                setXhsExportFormat('obsidian');
                setExportOpen(true);
              }}
            >
              导出笔记
            </Button>
            <Button
              size="sm"
              className="mac-btn-outline"
              isDisabled={
                current
                  ? currentCreatorBusy ||
                    creatorMutating ||
                    !batchChecked ||
                    activeBatchRunning
                  : batchStarting ||
                    !batchChecked ||
                    activeBatchRunning ||
                    !creators.data?.items.some((creator) => creator.enabled)
              }
              onPress={async () => {
                if (
                  current
                    ? creatorMutatingRef.current || currentCreatorBusy
                    : batchStartingRef.current || activeBatchRunning
                ) {
                  return;
                }
                if (!(await ensureCanRefresh())) {
                  toast.warning('请先在账号管理中检查小红书登录状态');
                  return;
                }
                if (current) {
                  if (!current.enabled) {
                    toast.warning('该博主已停用，请先启用后再更新');
                    return;
                  }
                  if (currentCreatorBusy) return;
                  void runScoped(
                    creatorMutatingRef,
                    setCreatorMutating,
                    async () => {
                      stopRequested.current = false;
                      if (
                        batchRef.current &&
                        ['complete', 'stopped', 'cancelled'].includes(
                          batchRef.current.state,
                        )
                      ) {
                        forgetTerminalBatch(
                          window.localStorage,
                          batchRef.current,
                        );
                        rememberBatch(null);
                      }
                      await updateCreator(current.id, 'recent');
                    },
                  );
                } else void handleRefreshAll();
              }}
            >
              {current ? '更新本号' : '更新全部'}
            </Button>
            <SubscriptionMore key={creatorId}>
              {current && (
                <Button
                  size="sm"
                  variant="light"
                  isDisabled={currentCreatorBusy || creatorMutating}
                  onPress={() => handleScopedUpdate('all')}
                >
                  更新本号全部数据
                </Button>
              )}
              {current && (
                <Button
                  size="sm"
                  variant="light"
                  isDisabled={
                    currentCreatorBusy || creatorMutating || !selectedIds.size
                  }
                  onPress={() => handleScopedUpdate('selected')}
                >
                  更新所选数据
                </Button>
              )}
              <Button
                size="sm"
                variant="light"
                onPress={() => setBatchOpen(true)}
              >
                批量订阅
              </Button>
              {current && (
                <Switch
                  size="sm"
                  isSelected={current.enabled}
                  isDisabled={creatorMutating || currentCreatorBusy}
                  aria-label={`启用 ${current.displayName}`}
                  onValueChange={(enabled) =>
                    runScoped(
                      creatorMutatingRef,
                      setCreatorMutating,
                      async () => {
                        await edit.mutateAsync({ id: current.id, enabled });
                        await utils.xiaohongshu.list.invalidate();
                      },
                    )
                  }
                >
                  启用更新
                </Switch>
              )}
              {current && managing && (
                <Button
                  size="sm"
                  color="danger"
                  variant="light"
                  isDisabled={
                    creatorMutating ||
                    currentCreatorBusy ||
                    current._count.notes > 0
                  }
                  onPress={() => {
                    if (
                      window.confirm('确定移除此博主？已有归档的博主请停用。')
                    )
                      void runScoped(
                        creatorMutatingRef,
                        setCreatorMutating,
                        async () => {
                          await remove.mutateAsync({ id: current.id });
                          await utils.xiaohongshu.list.invalidate();
                        },
                      );
                  }}
                >
                  移除博主
                </Button>
              )}
              <div className="w-full space-y-2 border-t border-neutral-200 pt-3 dark:border-neutral-700">
                <p className="text-xs font-medium text-neutral-500">
                  导出保存目录
                </p>
                <p className="break-all text-xs text-neutral-600 dark:text-neutral-400">
                  {directory || '尚未设置'}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="flat"
                    isDisabled={creatorMutating || exportBusy}
                    onPress={handleChooseDirectory}
                  >
                    选择目录
                  </Button>
                  {!saveSettings && (
                    <Button
                      size="sm"
                      variant="light"
                      isDisabled={creatorMutating || exportBusy}
                      onPress={() =>
                        runScoped(
                          creatorMutatingRef,
                          setCreatorMutating,
                          async () => {
                            const settings =
                              await localApi<SaveSettings>('/settings');
                            setSaveSettings(settings);
                            setDirectory(settings.directory);
                          },
                        )
                      }
                    >
                      重试读取
                    </Button>
                  )}
                </div>
                <Switch
                  size="sm"
                  aria-label="每次保存询问目录"
                  isSelected={saveSettings?.askEveryTime || false}
                  isDisabled={creatorMutating || exportBusy || !saveSettings}
                  onValueChange={(value) => handleSaveSettings(value)}
                >
                  <span className="text-xs">每次保存询问目录</span>
                </Switch>
              </div>
            </SubscriptionMore>
          </div>
        </SubscriptionToolbar>
        <div className="xhs-filter-bar">
          {(noteConditions.conditions.length > 0 ||
            creatorMetricFilter.metric ||
            search ||
            dateSelection.start ||
            dateSelection.end) && (
            <div className="xhs-active-filters" aria-label="已选条件">
              {creatorMetricFilter.metric && (
                <span>
                  博主 ·{' '}
                  {creatorMetricFilter.metric === 'fans' ? '粉丝' : '关注'}{' '}
                  {creatorMetricFilter.min ?? '不限'}–
                  {creatorMetricFilter.max ?? '不限'}
                </span>
              )}
              {noteConditions.conditions.map((condition) => (
                <span key={condition.id}>{conditionLabel(condition)}</span>
              ))}
              <button
                type="button"
                onClick={() => {
                  setNoteConditions(emptyCombinedFilter());
                  setCreatorMetricFilter({});
                  setSearch('');
                  setDateSelection({ mode: 'day', start: '', end: '' });
                  setLoadedCount(20);
                  setSelectedIds(new Set());
                }}
              >
                清除筛选
              </button>
            </div>
          )}
          <fieldset className="disabled:opacity-60">
            <ArticleDateFilter
              value={dateSelection}
              error={dateError}
              onChange={(value) => {
                setLoadedCount(20);
                setExportOpen(false);
                setDateSelection(value);
                setSelectedIds(new Set());
              }}
            />
          </fieldset>
          {searchOpen && (
            <div id="xhs-search-panel" className="px-4 py-2">
              <Input
                autoFocus
                isClearable
                onClear={() => handleSearch('')}
                maxLength={200}
                aria-label="搜索笔记标题或正文"
                placeholder="搜索标题或已保存正文…"
                value={search}
                onValueChange={handleSearch}
              />
            </div>
          )}
          {!searchOpen && search !== '' && (
            <div className="min-w-0 shrink-0 px-4 py-2">
              <Chip
                size="sm"
                variant="flat"
                title={`搜索：${search}`}
                aria-label={`搜索：${search}；清除关键词`}
                onClose={() => handleSearch('')}
                classNames={{
                  base: 'max-w-full',
                  content: 'min-w-0 truncate',
                  closeButton: 'shrink-0',
                }}
              >
                搜索：{search}
              </Chip>
            </div>
          )}
          <XhsCombinedFilter
            disabled={false}
            value={noteConditions}
            onChange={(value) => {
              setNoteConditions(value);
              setSelectedIds(new Set());
              setLoadedCount(20);
              setExportOpen(false);
            }}
          />
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Button
              size="sm"
              variant="light"
              isDisabled={!visibleNotes.length}
              onPress={() =>
                setSelectedIds(new Set(visibleNotes.map((note) => note.id)))
              }
            >
              全选当前筛选
            </Button>
            {selectedIds.size > 0 && (
              <Button
                size="sm"
                variant="light"
                onPress={() => setSelectedIds(new Set())}
              >
                清空选择（{selectedIds.size}）
              </Button>
            )}
          </div>
          <span className="ml-auto text-xs text-neutral-500">
            共 {visibleNotes.length} 篇 · 已归档{' '}
            {visibleNotes.filter((note) => note.status === 'complete').length}{' '}
            篇
          </span>
        </div>
        {notes.error && (
          <p role="alert" className="px-4 py-2 text-sm text-red-600">
            笔记列表加载失败，请刷新重试。
          </p>
        )}
        <div
          className="feed-article-scroll mt-2 min-h-0 flex-1 overflow-y-auto"
          role="region"
          aria-label="笔记列表"
          tabIndex={0}
        >
          <div
            className="compact-list xhs-note-list"
            role="table"
            aria-label="笔记数据"
          >
            <div className="xhs-note-head xhs-note-row" role="row">
              <Checkbox
                size="sm"
                aria-label="全选已加载"
                isSelected={allSelected}
                isIndeterminate={!allSelected && selectedLoadedCount > 0}
                isDisabled={!selectableNotes.length}
                onValueChange={(value) =>
                  setSelectedIds(
                    value
                      ? toggleLoadedSelection(
                          selectedIds,
                          selectableNotes.map((note) => note.id),
                          true,
                        )
                      : toggleLoadedSelection(
                          selectedIds,
                          selectableNotes.map((note) => note.id),
                          false,
                        ),
                  )
                }
              />
              <span>笔记标题 · {visibleNotes.length} 篇</span>
              <span
                role="columnheader"
                aria-sort={
                  metricOrder || !timeOrder
                    ? 'none'
                    : timeOrder === 'asc'
                      ? 'ascending'
                      : 'descending'
                }
              >
                <button
                  type="button"
                  aria-label={`发布时间排序：${metricOrder || !timeOrder ? '从早到晚' : timeOrder === 'asc' ? '从晚到早' : '恢复默认'}`}
                  onClick={() => {
                    setMetricOrder(null);
                    setTimeOrder(nextTimeOrder(timeOrder, !!metricOrder));
                    setLoadedCount(20);
                  }}
                >
                  发布时间
                  {!metricOrder && timeOrder
                    ? timeOrder === 'asc'
                      ? ' ↑'
                      : ' ↓'
                    : ' ↕'}
                </button>
              </span>
              {(['likes', 'collects', 'shares', 'comments'] as const).map(
                (metric) => (
                  <span
                    key={metric}
                    role="columnheader"
                    aria-sort={
                      metricOrder?.metric === metric
                        ? metricOrder.direction === 'desc'
                          ? 'descending'
                          : 'ascending'
                        : 'none'
                    }
                  >
                    <button
                      type="button"
                      onClick={() => sortMetric(metric)}
                      aria-label={
                        {
                          likes: '点赞',
                          collects: '收藏',
                          shares: '分享',
                          comments: '评论',
                        }[metric] +
                        '排序：' +
                        (metricOrder?.metric !== metric
                          ? '从高到低'
                          : metricOrder.direction === 'desc'
                            ? '从低到高'
                            : '恢复时间排序')
                      }
                    >
                      {
                        {
                          likes: '点赞',
                          collects: '收藏',
                          shares: '分享',
                          comments: '评论',
                        }[metric]
                      }
                      {metricOrder?.metric === metric
                        ? metricOrder.direction === 'desc'
                          ? ' ↓'
                          : ' ↑'
                        : ' ↕'}
                    </button>
                  </span>
                ),
              )}
              <span>状态</span>
            </div>
            {loadedNotes.map((note) => (
              <div
                key={note.id}
                className="content-article-row xhs-note-row"
                role="row"
              >
                <div className="compact-col-check xhs-note-check">
                  <Checkbox
                    size="sm"
                    aria-label={`选择笔记 ${note.title}`}
                    isSelected={selectedIds.has(note.id)}
                    onValueChange={(value) => selectNote(note.id, value)}
                  />
                </div>
                <XhsOriginalLink
                  key={`original:${note.creatorId}:${note.id}`}
                  creatorId={note.creatorId}
                  noteId={note.id}
                  title={note.title}
                  author={!creatorId ? note.creatorName : undefined}
                  initialUrl={
                    (note as typeof note & { originalUrl?: string }).originalUrl
                  }
                  prepare={prepareOriginalLink}
                />
                <time
                  className="xhs-note-date"
                  title={formatShanghaiPublicationTime(note.publishTime)}
                >
                  {note.publishTime
                    ? formatShanghaiPublicationTime(note.publishTime)
                    : '时间未知'}
                </time>
                {(['likes', 'collects', 'shares', 'comments'] as const).map(
                  (metric) => {
                    const value = note.metrics?.values[metric];
                    const label = {
                      likes: '点赞',
                      collects: '收藏',
                      shares: '分享',
                      comments: '评论',
                    }[metric];
                    return (
                      <span
                        key={metric}
                        className="xhs-note-metric"
                        data-metric={metric}
                        data-label={label}
                        title={`${label}：${value == null ? '未采集' : value.toLocaleString('zh-CN')}`}
                        aria-label={`${label}：${value == null ? '未采集' : value}`}
                      >
                        {value == null
                          ? '—'
                          : new Intl.NumberFormat('zh-CN', {
                              notation: value >= 10000 ? 'compact' : 'standard',
                              maximumFractionDigits: 1,
                            }).format(value)}
                      </span>
                    );
                  },
                )}
                <span
                  className="xhs-note-status"
                  title={noteArchiveStatus(note)}
                >
                  {note.status === 'complete'
                    ? '已归档'
                    : ({
                        pending: '未下载',
                        complete: '未下载',
                        missing: '待补全',
                        skipped: '已跳过',
                        needs_review: '待更新',
                      }[note.basicStatus] ?? '未下载')}
                  <button
                    type="button"
                    className="hover:text-primary block text-xs text-neutral-400"
                    onClick={() =>
                      setCommentTarget({
                        creatorId: note.creatorId,
                        noteId: note.id,
                      })
                    }
                  >
                    评论
                  </button>
                </span>
              </div>
            ))}
            {loadedNotes.length < visibleNotes.length && (
              <ContentLoadMore
                loading={false}
                disabled={false}
                onLoad={() => setLoadedCount((count) => count + 20)}
              />
            )}
            {notes.isLoading && current && (
              <div className="flex justify-center p-4">
                <Spinner size="sm" />
              </div>
            )}
            {!notes.isLoading && !notes.error && !visibleNotes.length && (
              <p className="p-10 text-center text-sm text-neutral-400">
                {!current
                  ? '当前范围暂无笔记。'
                  : search
                    ? '没有匹配的笔记。'
                    : currentCreatorBusy
                      ? '正在后台同步该博主的笔记列表与互动数据，可先切换查看其他博主…'
                      : '暂无笔记，请更新博主数据后勾选需要下载的笔记导出。'}
              </p>
            )}
          </div>
        </div>
      </section>
      <XhsBatchSubscription
        open={batchOpen}
        onClose={() => setBatchOpen(false)}
        api={subscriptionApi as typeof subscriptionApi & BatchApi}
        groups={groups.data?.items || []}
        budget={null}
        onSubscribed={() => {
          void utils.xiaohongshu.list.invalidate();
        }}
      />
      <SubscriptionDialog
        isOpen={commentTarget !== null}
        onClose={() => setCommentTarget(null)}
      >
        <ModalContent>
          <ModalHeader>已保存评论</ModalHeader>
          <ModalBody>
            {commentTarget && (
              <XhsSavedComments key={commentTarget.noteId} {...commentTarget} />
            )}
          </ModalBody>
          <ModalFooter>
            <Button onPress={() => setCommentTarget(null)}>关闭</Button>
          </ModalFooter>
        </ModalContent>
      </SubscriptionDialog>
      <SubscriptionDialog
        isOpen={confirmDirectory !== null}
        onClose={() => finishDirectoryConfirmation(false)}
      >
        <ModalContent>
          <ModalHeader>确认保存位置</ModalHeader>
          <ModalBody>
            <p>本次内容将保存到：</p>
            <p className="break-all" aria-label="保存目录">
              {confirmDirectory}
            </p>
          </ModalBody>
          <ModalFooter>
            <Button
              variant="light"
              onPress={() => finishDirectoryConfirmation(false)}
            >
              取消
            </Button>
            <Button
              color="primary"
              onPress={() => finishDirectoryConfirmation(true)}
            >
              确认保存
            </Button>
          </ModalFooter>
        </ModalContent>
      </SubscriptionDialog>
      <SubscriptionDialog
        isOpen={exportOpen}
        onClose={() => {
          if (!exportBusyRef.current) setExportOpen(false);
        }}
      >
        <ModalContent>
          <ModalHeader>导出笔记</ModalHeader>
          <ModalBody>
            <p aria-label="导出对象" className="text-sm">
              范围：
              {current?.displayName ||
                (folderFilter === 'all' ? '全部笔记' : '当前分组')}
            </p>
            <ContentExportScope
              name="xhs-export-scope"
              value={exportScope}
              options={[
                {
                  value: 'selected',
                  label: `选中笔记（${xhsExportFormat === 'obsidian' ? (savePreviewCount ?? 0) : selectedArchives.length} 篇）`,
                  disabled: !(xhsExportFormat === 'obsidian'
                    ? (savePreviewCount ?? 0)
                    : selectedArchives.length),
                },
                {
                  value: 'filtered',
                  label: '当前筛选（含尚未加载的笔记）',
                  disabled: !!dateError,
                },
                {
                  value: 'all',
                  label: current
                    ? '本博主全部（忽略搜索及日期）'
                    : '全部笔记（忽略搜索、日期及分组）',
                },
              ]}
              onChange={setExportScope}
              disabled={exportBusy}
            />
            <label className="flex flex-col gap-2 text-sm">
              导出方式
              <select
                aria-label="导出方式"
                className="bg-background rounded border p-2"
                value={xhsExportFormat}
                onChange={(event) =>
                  setXhsExportFormat(event.target.value as 'obsidian' | 'zip')
                }
              >
                <option value="obsidian">保存到 Obsidian 目录</option>
                <option value="zip">下载 ZIP 文件</option>
              </select>
            </label>
            {xhsExportFormat === 'obsidian' ? (
              <div className="space-y-1">
                <div className="flex items-start justify-between gap-2">
                  <p className="min-w-0 flex-1 break-all text-sm">
                    保存目录：{saveSettings?.directory || '正在读取'}
                  </p>
                  <Button
                    size="sm"
                    variant="flat"
                    isDisabled={exportBusy || creatorMutating}
                    onPress={handleChooseDirectory}
                  >
                    更改目录
                  </Button>
                </div>
                <p className="text-xs text-neutral-500">
                  点击「开始导出」确认后，才会下载所选笔记正文与媒体并保存到上述目录。
                </p>
              </div>
            ) : (
              <p className="text-xs text-neutral-500">
                ZIP 仅包含已完整归档的笔记及媒体。
              </p>
            )}
            <p role="status" className="text-sm">
              共 {effectiveExportCount ?? '读取中'} 篇
            </p>
            {exportScope === 'all' && allArchiveNotes.error && (
              <p role="alert">范围读取失败，请关闭后重新打开。</p>
            )}
          </ModalBody>
          <ModalFooter>
            <Button variant="flat" onPress={() => setExportOpen(false)}>
              取消
            </Button>
            <Button
              color="primary"
              isDisabled={
                exportBusy ||
                !effectiveExportCount ||
                (xhsExportFormat === 'obsidian' && !saveSettings) ||
                (exportScope === 'filtered' && !!dateError)
              }
              onPress={() => {
                if (xhsExportFormat === 'zip') handleDownload();
                else {
                  setExportOpen(false);
                  handleLocalSave(
                    false,
                    exportScope,
                    saveSettings?.directory,
                    savePreviewNotes?.map((note) => note.id),
                  );
                }
              }}
            >
              开始导出 {effectiveExportCount ?? ''} 篇
            </Button>
          </ModalFooter>
        </ModalContent>
      </SubscriptionDialog>
      <SubscriptionDialog
        isOpen={adding}
        onClose={() => {
          if (!addingActive.current) {
            setAdding(false);
            setResolution(null);
            setMessage('');
          }
        }}
        isKeyboardDismissDisabled={addingBusy}
      >
        <ModalContent>
          <ModalHeader>订阅小红书博主</ModalHeader>
          <ModalBody>
            <p className="text-sm text-neutral-500">
              粘贴笔记链接或博主主页链接，确认作者后订阅。订阅后仅在后台同步博主资料与互动数据，不会自动下载正文和媒体。
            </p>
            <Input
              label="笔记或博主主页链接"
              value={profileUrl}
              onValueChange={(value) => {
                setProfileUrl(value);
                setResolution(null);
                setMessage('');
              }}
              isDisabled={addingBusy}
              maxLength={2000}
            />
            {alreadySubscribed ? (
              <div
                role="status"
                aria-label="已订阅博主提醒"
                className="border-warning-300 bg-warning-50 dark:border-warning-700/60 dark:bg-warning-950/30 space-y-2 rounded-lg border p-3.5 text-sm"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Chip size="sm" color="warning" variant="flat">
                    已订阅
                  </Chip>
                  <span className="text-warning-800 dark:text-warning-300 font-semibold">
                    {alreadySubscribed.enabled
                      ? '该博主已订阅，无需重复订阅'
                      : '该博主已在订阅列表中（当前已停用）'}
                  </span>
                </div>
                <p>
                  {alreadySubscribed.inputKind === 'note' ? '笔记作者' : '博主'}
                  ：{alreadySubscribed.name}
                </p>
                {alreadySubscribed.profileUrl && (
                  <p className="break-all text-xs text-neutral-500">
                    {alreadySubscribed.profileUrl}
                  </p>
                )}
                <p className="text-xs text-neutral-600 dark:text-neutral-400">
                  当前分类：{alreadySubscribed.groupName}
                </p>
              </div>
            ) : (
              resolution && (
                <div
                  className="space-y-2 rounded-lg border p-3"
                  aria-label="确认订阅作者"
                >
                  <p>
                    {resolution.inputKind === 'note' ? '笔记作者' : '博主'}：
                    {resolution.author.name}
                  </p>
                  <p className="break-all text-xs text-neutral-500">
                    {resolution.author.profileUrl}
                  </p>
                  <label className="block text-sm">
                    订阅文件夹
                    <select
                      className="mt-1 w-full rounded border bg-transparent p-2"
                      aria-label="订阅文件夹"
                      value={subscriptionGroup}
                      disabled={addingBusy}
                      onChange={(event) =>
                        setSubscriptionGroup(event.target.value)
                      }
                    >
                      <option value="">未分组</option>
                      {groups.data?.items.map((group) => (
                        <option key={group.id} value={group.id}>
                          {group.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )
            )}
            {message && <p role="status">{message}</p>}
          </ModalBody>
          <ModalFooter>
            <Button
              variant="flat"
              isDisabled={addingBusy}
              onPress={() => {
                setAdding(false);
                setResolution(null);
                setMessage('');
              }}
            >
              {alreadySubscribed ? '关闭' : '取消'}
            </Button>
            {alreadySubscribed ? (
              <Button
                color="primary"
                isDisabled={addingBusy}
                onPress={() =>
                  handleViewExistingCreator(alreadySubscribed.creatorId)
                }
              >
                前往查看
              </Button>
            ) : resolution ? (
              <Button
                color="primary"
                isDisabled={addingBusy}
                onPress={handleAdd}
              >
                确认订阅
              </Button>
            ) : (
              <Button
                color="primary"
                isDisabled={addingBusy || !profileUrl.trim()}
                onPress={handleResolve}
              >
                识别作者
              </Button>
            )}
          </ModalFooter>
        </ModalContent>
      </SubscriptionDialog>
    </main>
  );
}
