import { z } from 'zod';
import { articleFilterShape, orderedArticleDates } from './article-date-filter';
import {
  xhsNumericFilterShape,
  xhsNumericRange,
  XhsMetricSnapshot,
} from './xhs-engagement';

export const xhsNoteFilterSchema = z
  .object({
    ...xhsNumericFilterShape,
    creatorId: z.string().min(1).max(128).optional(),
    groupId: z.string().min(1).max(128).nullable().optional(),
    search: articleFilterShape.search,
    dateStart: articleFilterShape.dateStart,
    dateEnd: articleFilterShape.dateEnd,
  })
  .strict()
  .refine(orderedArticleDates)
  .refine(xhsNumericRange);
export type XhsNoteFilter = z.infer<typeof xhsNoteFilterSchema>;
export type XhsAuthor = {
  id: string;
  name: string;
  profileUrl: string;
  avatarUrl?: string;
  metrics?: XhsMetricSnapshot;
};
export type XhsSubscriptionResolution = {
  resolutionId: string;
  inputKind: 'note' | 'profile';
  author: XhsAuthor;
  existingCreatorId: string | null;
  expiresAt: number;
};
export type XhsSubscriptionTask = {
  taskId: string;
  creatorId: string;
  kind: 'list' | 'download';
  collectionStage?: 'listing' | 'details';
  collectionScope?: 'recent' | 'all' | 'selected';
  collectionMode?: 'metadata' | 'basic' | 'full';
  state:
    | 'queued'
    | 'running'
    | 'completed'
    | 'partial'
    | 'blocked'
    | 'cancelled'
    | 'failed';
  total: number;
  completed: number;
  skipped: number;
  failed: number;
  remaining: number;
  pagesScanned?: number;
  archiveConflicts?: number;
  commentCollection?: {
    round: string;
    state: 'not-authorized';
    notCollectedNotes: number;
  };
  commentSummary?: {
    round: string;
    eligibleNotes: number;
    completedNotes: number;
    pendingNotes: number;
    failedNotes: number;
    unknownNotes: number;
    savedComments: number;
    savedReplies: number;
    discoveredRoots: number;
    completedRoots: number;
    incompleteRoots: number;
  };
  snapshotsSaved?: number;
  mediaSummary?: {
    manifestNotes: number;
    declaredImages: number;
    recordedSavedImages: number;
    pendingImages: number;
    needsReviewNotes: number;
    blockedNotes: number;
    needsDetailRefreshNotes: number;
  };
  code?: string;
  message: string;
  resumable?: boolean;
  settling?: boolean;
  resumedFromTaskId?: string;
  supersededByTaskId?: string;
};
export type XhsConnectionStatus = {
  persistence?: {
    autoRestore: boolean;
    needsReconnect: boolean;
    restoreFailed?: boolean;
  };
  requestAttempts?: {
    instanceId: string;
    profiles: number;
    lists: number;
    details: number;
    media: number;
    shortLinks: number;
    comments?: number;
    replies?: number;
  };
  liveEnabled: boolean;
  connected: boolean;
  /** In-memory state only; this does not inspect or decrypt the stored vault. */
  sessionPresent?: boolean;
  /** Current process stop; absence is not evidence that a past risk was lifted. */
  riskCode?: string;
  stored: boolean | null;
  verified: boolean;
  canConnect: boolean;
  canPersist: boolean;
  restartRequiresReparse: boolean;
  code?: string;
  message: string;
};

export const xhsOriginalLinkCodes = [
  'XHS_ORIGINAL_LINK_SOURCE_UNAVAILABLE',
  'XHS_ORIGINAL_LINK_CONTEXT_UNAVAILABLE',
  'XHS_ORIGINAL_LINK_NOT_READY',
  'XHS_SOURCE_RISK_UNAVAILABLE',
  'XHS_SOURCE_RISK_REVIEW_REQUIRED',
  'XHS_SOURCE_HISTORY_REVIEW_REQUIRED',
  'XHS_NOTE_ID_INVALID',
  'XHS_SUBSCRIPTION_REQUIRED',
  'XHS_BUDGET_SCOPE_MISMATCH',
  'XHS_REQUEST_BUDGET_REQUIRED',
  'XHS_REQUEST_BUDGET_EXHAUSTED',
  'XHS_REQUEST_RATE_PAUSED',
  'XHS_LIVE_ACCESS_DISABLED',
  'XHS_SESSION_REQUIRED',
  'XHS_SESSION_CHANGED',
  'XHS_PROFILE_SCHEMA_UNRECOGNIZED',
  'XHS_AUTHOR_MISMATCH',
  'XHS_ACCESS_CONTEXT_EXPIRED',
  'XHS_ACCESS_CONTEXT_UNAVAILABLE',
  'XHS_CURSOR_CYCLE',
  'XHS_SOURCE_CONFIGURATION_BLOCKED',
  'XHS_SOURCE_AUTHENTICATION_BLOCKED',
  'XHS_SOURCE_VERIFICATION_BLOCKED',
  'XHS_SOURCE_UNKNOWN_REJECTION_BLOCKED',
  'XHS_SOURCE_PERMISSION_BLOCKED',
  'XHS_SOURCE_SIGNATURE_BLOCKED',
  'XHS_SOURCE_RATE_LIMIT_BLOCKED',
  'XHS_SOURCE_TRANSPORT_BLOCKED',
  'XHS_SOURCE_RESPONSE_BLOCKED',
] as const;
export type XhsOriginalLinkCode = (typeof xhsOriginalLinkCodes)[number];
/** Transient explicit-navigation result; never store a ready URL in note rows. */
export type XhsOriginalLinkResult =
  | { state: 'ready'; url: string }
  | { state: 'not_ready'; code: XhsOriginalLinkCode };
export type XhsSourceBudgetScope =
  | { purpose: 'resolution' }
  | { purpose: 'original-link'; creatorId: string };
export type XhsSourceBudgetView = {
  budgetId: string;
  limit: number;
  used: number;
  remaining: number;
  nextAt: number;
  intervalMs: number;
  scopeUsed?: number;
  /** Legacy count limits are retained for compatibility and are not enforced. */
  limitEnforced?: false;
};
