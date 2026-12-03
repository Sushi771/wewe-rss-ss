import { Prisma } from '@prisma/client';
import type {
  XhsMetricSnapshot,
  XhsSavedComment,
  XhsCommentWindow,
} from '@wewe-rss/shared';
import type { XhsDiagnosedMetrics } from './xhs-engagement-contract';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>;
const NOTE_METRIC_KEYS = ['likes', 'collects', 'shares', 'comments'] as const;

/** Normalize historical interact_info empty-string ("") diagnostics to 0 on read/merge. */
export function normalizeXhsNoteMetrics(
  snapshot: XhsDiagnosedMetrics,
): XhsDiagnosedMetrics {
  const diagnostics = snapshot.fieldDiagnostics;
  if (!diagnostics) return snapshot;
  let changed = false;
  const values = { ...snapshot.values };
  const valueCollectedAt = snapshot.valueCollectedAt
    ? { ...snapshot.valueCollectedAt }
    : undefined;
  let nextValueCollectedAt = valueCollectedAt;
  const nextDiagnostics = { ...diagnostics };
  for (const key of ['collects', 'shares'] as const) {
    const diagnostic = diagnostics[key];
    if (
      values[key] == null &&
      diagnostic &&
      diagnostic.present === true &&
      diagnostic.type === 'string' &&
      diagnostic.formatShape === ''
    ) {
      changed = true;
      values[key] = 0;
      nextDiagnostics[key] = { ...diagnostic, result: 'parsed', parsed: 0 };
      if (
        Number.isSafeInteger(snapshot.collectedAt) &&
        snapshot.collectedAt > 0
      ) {
        if (!nextValueCollectedAt) nextValueCollectedAt = {};
        if (
          !Number.isSafeInteger(nextValueCollectedAt[key]) ||
          nextValueCollectedAt[key] <= 0
        ) {
          nextValueCollectedAt[key] = snapshot.collectedAt;
        }
      }
    }
  }
  if (!changed) return snapshot;
  return {
    ...snapshot,
    values,
    fieldDiagnostics: nextDiagnostics,
    ...(nextValueCollectedAt ? { valueCollectedAt: nextValueCollectedAt } : {}),
  };
}

export function isCompleteNoteMetricSnapshot(
  snapshot: XhsDiagnosedMetrics | null | undefined,
): boolean {
  if (!snapshot) return false;
  const normalized = normalizeXhsNoteMetrics(snapshot);
  if (
    !Number.isSafeInteger(normalized.collectedAt) ||
    normalized.collectedAt <= 0 ||
    typeof normalized.contract !== 'string' ||
    !normalized.contract ||
    !['source-only', 'verified-response'].includes(normalized.evidence)
  ) {
    return false;
  }
  return NOTE_METRIC_KEYS.every((k) => {
    const at =
      normalized.valueCollectedAt &&
      Object.prototype.hasOwnProperty.call(normalized.valueCollectedAt, k)
        ? normalized.valueCollectedAt[k]
        : normalized.collectedAt;
    return (
      Number.isSafeInteger(normalized.values?.[k]) &&
      (normalized.values[k] as number) >= 0 &&
      Number.isSafeInteger(at) &&
      at > 0
    );
  });
}

export async function saveXhsMetrics(
  db: Db,
  kind: 'note' | 'creator',
  owner: string,
  snapshot?: XhsMetricSnapshot,
) {
  if (!snapshot) return;
  let document: XhsDiagnosedMetrics = snapshot;
  if (
    kind === 'creator' &&
    !(
      Number.isSafeInteger(snapshot.values.fans) &&
      (snapshot.values.fans as number) >= 0
    )
  ) {
    const rows = await db.$queryRaw<
      Array<{ document: string }>
    >`SELECT document FROM xhs_metric_snapshots WHERE owner_kind=${kind} AND owner_id=${owner}`;
    if (rows.length) {
      const previous: XhsMetricSnapshot = JSON.parse(rows[0].document);
      if (
        Number.isSafeInteger(previous.values?.fans) &&
        (previous.values.fans as number) >= 0
      )
        return;
    }
  }
  if (kind === 'note') {
    const rows = await db.$queryRaw<
      Array<{ document: string }>
    >`SELECT document FROM xhs_metric_snapshots WHERE owner_kind=${kind} AND owner_id=${owner}`;
    const previous = rows.length
      ? normalizeXhsNoteMetrics(
          JSON.parse(rows[0].document) as XhsDiagnosedMetrics,
        )
      : undefined;
    const values = { ...snapshot.values },
      valueCollectedAt: Record<string, number> = {};
    for (const key of ['likes', 'collects', 'shares', 'comments']) {
      if (Number.isSafeInteger(values[key]) && (values[key] as number) >= 0)
        valueCollectedAt[key] = snapshot.collectedAt;
      else if (
        Number.isSafeInteger(previous?.values?.[key]) &&
        (previous!.values[key] as number) >= 0
      ) {
        values[key] = previous!.values[key];
        valueCollectedAt[key] =
          previous!.valueCollectedAt?.[key] ?? previous!.collectedAt;
      }
    }
    document = { ...snapshot, values, valueCollectedAt };
  }
  await db.$executeRaw`INSERT INTO xhs_metric_snapshots(owner_kind,owner_id,document)
    VALUES(${kind},${owner},${JSON.stringify(document)})
    ON CONFLICT(owner_kind,owner_id) DO UPDATE SET document=excluded.document
    WHERE json_extract(excluded.document,'$.collectedAt') >= json_extract(xhs_metric_snapshots.document,'$.collectedAt')`;
}
export async function readXhsMetrics(
  db: Db,
  kind: 'note' | 'creator',
  ownerIds?: readonly string[],
) {
  let rows: Array<{ owner_id: string; document: string }> = [];
  if (ownerIds !== undefined) {
    const unique = [...new Set(ownerIds)];
    for (let offset = 0; offset < unique.length; offset += 500) {
      const batch = unique.slice(offset, offset + 500);
      rows.push(
        ...(await db.$queryRaw<Array<{ owner_id: string; document: string }>>`
          SELECT owner_id,document FROM xhs_metric_snapshots
          WHERE owner_kind=${kind} AND owner_id IN (${Prisma.join(batch)})`),
      );
    }
  } else {
    rows = await db.$queryRaw<Array<{ owner_id: string; document: string }>>`
      SELECT owner_id,document FROM xhs_metric_snapshots WHERE owner_kind=${kind}`;
  }
  return new Map(
    rows.map((r) => {
      const parsed = JSON.parse(r.document) as XhsDiagnosedMetrics;
      const snapshot =
        kind === 'note' ? normalizeXhsNoteMetrics(parsed) : parsed;
      if (snapshot.fieldDiagnostics) {
        for (const key of ['collects', 'shares'] as const) {
          const diagnostic = snapshot.fieldDiagnostics[key];
          if (!diagnostic) continue;
          const stored = snapshot.values?.[key];
          diagnostic.persistence =
            diagnostic.result !== 'parsed'
              ? 'not-parsed'
              : stored == null
                ? 'missing'
                : stored === diagnostic.parsed
                  ? 'stored'
                  : 'mismatch';
        }
      }
      return [r.owner_id, snapshot] as const;
    }),
  );
}
export type PrivateCommentWindow = XhsCommentWindow & {
  cursors: string[];
  pendingDispatch?: { fingerprint: string; state: 'started' };
  scheduledRound?: string;
};
export async function readCommentWindow(
  db: Db,
  note: string,
  scope: string,
): Promise<PrivateCommentWindow> {
  const rows = await db.$queryRaw<Array<{ document: string }>>`
    SELECT document FROM xhs_comment_windows WHERE note_id=${note} AND scope=${scope}`;
  return rows.length
    ? JSON.parse(rows[0].document)
    : {
        scope,
        nextCursor: '',
        pages: 0,
        state: 'partial',
        code: null,
        collectedAt: 0,
        cursors: [],
      };
}
export async function saveCommentWindow(
  db: Db,
  note: string,
  window: PrivateCommentWindow,
) {
  await db.$executeRaw`INSERT INTO xhs_comment_windows(note_id,scope,document)
    VALUES(${note},${window.scope},${JSON.stringify(window)})
    ON CONFLICT(note_id,scope) DO UPDATE SET document=excluded.document`;
}
export async function saveCommentPage(
  db: Db,
  note: string,
  comments: XhsSavedComment[],
  window: PrivateCommentWindow,
) {
  for (const c of comments) {
    const old = await db.$queryRaw<Array<{ root_id: string | null }>>`
      SELECT root_id FROM xhs_saved_comments WHERE note_id=${note} AND comment_id=${c.id}`;
    if (old.length && old[0].root_id !== c.rootId)
      throw Error('XHS_COMMENT_RELATION_CONFLICT');
    await db.$executeRaw`INSERT INTO xhs_saved_comments(note_id,comment_id,root_id,parent_id,document)
      VALUES(${note},${c.id},${c.rootId},${c.parentId},${JSON.stringify(c)})
      ON CONFLICT(note_id,comment_id) DO UPDATE SET document=excluded.document
      WHERE json_extract(excluded.document,'$.collectedAt') >= json_extract(xhs_saved_comments.document,'$.collectedAt')`;
  }
  await saveCommentWindow(db, note, window);
}
export async function readXhsComments(
  db: Db,
  note: string,
  offset = 0,
  limit = 200,
) {
  const [rows, counts, windows] = await Promise.all([
    db.$queryRaw<
      Array<{ document: string }>
    >`SELECT document FROM xhs_saved_comments
      WHERE note_id=${note} ORDER BY COALESCE(root_id,comment_id),root_id IS NOT NULL,comment_id LIMIT ${limit} OFFSET ${offset}`,
    db.$queryRaw<
      Array<{ n: bigint }>
    >`SELECT count(*) AS n FROM xhs_saved_comments WHERE note_id=${note}`,
    db.$queryRaw<
      Array<{ document: string }>
    >`SELECT document FROM xhs_comment_windows WHERE note_id=${note} ORDER BY scope`,
  ]);
  return {
    comments: rows.map((r) => JSON.parse(r.document) as XhsSavedComment),
    windows: windows.map((r) => {
      const {
        cursors: _private,
        pendingDispatch: _dispatch,
        scheduledRound: _round,
        ...view
      } = JSON.parse(r.document) as PrivateCommentWindow;
      void _dispatch;
      void _round;
      void _private;
      return view;
    }),
    totalSaved: Number(counts[0].n),
    returned: rows.length,
    offset,
  };
}
