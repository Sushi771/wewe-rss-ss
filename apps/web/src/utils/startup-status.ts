export type PeriodicBackupStatus = {
  generationPaused: boolean;
  generationPauseReason: 'pending-confirmation' | 'lifecycle-held' | null;
  normalCopies: number | null;
  pendingCopies: number | null;
  maxCopies?: number | null;
  automaticDeletion?: boolean;
  lastGeneratedAtMs: number | null;
  lastVerifiedAtMs: number | null;
  coverageAtMs: number | null;
  verificationBasis: string;
  coverageBasis: string;
  observedAtMs?: number;
};
export type StartupStatus = {
  status: 'verifying' | 'ready' | 'failed';
  writesAllowed: boolean;
  message: string;
  periodicBackup?: PeriodicBackupStatus | null;
};

/** Display labels never grant backup freshness or write permission. */
export function periodicBackupLines(value?: PeriodicBackupStatus | null) {
  if (!value)
    return ['每日冷备待运行（服务启动后自动创建当日备份，最多保留 7 份）。'];
  const time = (ms: number | null | undefined) =>
    typeof ms === 'number' &&
    Number.isFinite(ms) &&
    ms >= 0 &&
    ms <= 8640000000000000
      ? new Date(ms).toLocaleString()
      : '未知';
  const maxCopies = value.maxCopies ?? 7;
  return [
    `每日冷备已启用（每日最多生成 1 份，自动轮换保留最近 ${maxCopies} 份）。`,
    `当前保留份数：${value.normalCopies ?? '未知'} / ${maxCopies} 份。`,
    `最近备份：${time(value.lastGeneratedAtMs)}`,
    `最近校验：${time(value.lastVerifiedAtMs)}`,
    `状态记录时间：${time(value.observedAtMs)}`,
  ];
}

import { serverOriginUrl } from './env';

export const STORAGE_DETAILS_PATH = '/tools/article-download#storage-backup';

export async function readStartupStatus(
  signal: AbortSignal,
): Promise<StartupStatus> {
  const response = await fetch(`${serverOriginUrl || ''}/startup-status`, {
    cache: 'no-store',
    signal,
  });
  if (!response.ok) throw new Error('STARTUP_STATUS_UNAVAILABLE');
  const state = await response.json();
  if (
    !['verifying', 'ready', 'failed'].includes(state?.status) ||
    typeof state.writesAllowed !== 'boolean' ||
    typeof state.message !== 'string'
  )
    throw new Error('STARTUP_STATUS_INVALID');
  return state;
}

/** A capacity forecast is not a write failure or proof that the disk is full. */
export function startupBlockingMessage(state: StartupStatus) {
  if (state.writesAllowed) return '';
  if (state.status === 'verifying') return '正在检查数据，更新暂不可用。';
  return state.message.includes('空间')
    ? '存储空间受限，更新和修改已暂停。'
    : '数据检查未通过，更新和修改已暂停。';
}

/** Only concrete storage failures from an unsuccessful request use this copy. */
export function isStorageFailure(message: string) {
  return /INCREMENTAL_DISK_SPACE_INSUFFICIENT|SQLITE_SPACE_BUDGET_EXCEEDED|SQLITE_FULL|备份空间预算不足|磁盘空间不足/.test(
    message,
  );
}
