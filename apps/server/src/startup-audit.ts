import { Request, Response, NextFunction } from 'express';
import { ServiceUnavailableException } from '@nestjs/common';
import { dailyBackupPublicStatus } from './collection/daily-sqlite-backup';

type Audit = {
  status: 'verifying' | 'ready' | 'failed';
  reason?: string;
  startedAt: number;
  finishedAt: number | null;
  ready: Promise<boolean>;
  start(): void;
};
export function startupAudit(): Audit | undefined {
  return (globalThis as any).__weweStartupAudit;
}
function isSpaceBudgetFailure(audit?: Audit): boolean {
  return audit?.status === 'failed' && audit.reason === 'space-budget-exceeded';
}
/** Avoid startup-audit/periodic-snapshot races on the same bounded root. */
export async function startSnapshotsAfterStartupAudit(
  startSnapshots: () => Promise<void>,
) {
  const update = (globalThis as any)[
    Symbol.for('wewe.installed-startup-gate.v1')
  ];
  if (update && !(await update.waitUntilEnabled())) return false;
  const audit = startupAudit();
  audit?.start();
  if (audit && !(await audit.ready) && !isSpaceBudgetFailure(audit))
    return false;
  await startSnapshots();
  return true;
}
let databaseRecovery: 'ready' | 'recovering' | 'failed' = 'ready';
export function setDatabaseRecovery(status: typeof databaseRecovery) {
  databaseRecovery = status;
}
export function databaseRecoveryStatus() {
  return databaseRecovery;
}
export function startupMessage() {
  if (databaseRecovery !== 'ready')
    return databaseRecovery === 'recovering'
      ? '数据库提交失败，正在收口连接；写入和媒体请求暂缓。'
      : '数据库连接恢复未通过；写入和媒体请求已暂停，请检查运行状态。';
  const audit = startupAudit();
  if (isSpaceBudgetFailure(audit)) return '';
  return audit?.status === 'failed'
    ? '数据检查失败，更新和修改已暂停。请查看本地日志后重新启动。'
    : '正在检查已有数据，可先查看内容；检查完成后自动恢复更新和修改。';
}
export function databaseWritesAllowed() {
  const update = (globalThis as any)[
    Symbol.for('wewe.installed-startup-gate.v1')
  ];
  if (update && !update.writesAllowed()) return false;
  const audit = startupAudit();
  return (
    databaseRecovery === 'ready' &&
    (!audit || audit.status === 'ready' || isSpaceBudgetFailure(audit))
  );
}
export function assertDatabaseWritesAllowed() {
  if (!databaseWritesAllowed())
    throw new ServiceUnavailableException(startupMessage());
}
export async function waitForStartupAudit() {
  const update = (globalThis as any)[
    Symbol.for('wewe.installed-startup-gate.v1')
  ];
  if (update && !(await update.waitUntilEnabled())) return false;
  const audit = startupAudit();
  if (!audit) return true;
  const ok = await audit.ready;
  return ok || isSpaceBudgetFailure(audit);
}
export function startupAuditHttpGuard(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  if (req.path === '/startup-status' && req.method === 'GET') {
    const audit = startupAudit();
    const effectiveStatus = isSpaceBudgetFailure(audit)
      ? 'ready'
      : (audit?.status ?? 'ready');
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      status: effectiveStatus,
      writesAllowed: databaseWritesAllowed(),
      databaseRecovery,
      periodicBackup: dailyBackupPublicStatus(),
      message: databaseWritesAllowed() ? '' : startupMessage(),
    });
  }
  // tRPC checks procedure type itself (reads can be batched as POST).
  const independent =
    req.path.startsWith('/trpc/') ||
    /^\/download\/article\/(?:single-task|browser-task)\/[a-f0-9-]+\/cancel$/i.test(
      req.path,
    ) ||
    [
      '/auth/login',
      '/auth/logout',
      '/download/article/settings',
      '/download/article/directory',
    ].includes(req.path);
  if (
    !databaseWritesAllowed() &&
    !independent &&
    (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) ||
      Boolean(req.query.update))
  ) {
    res.setHeader('Retry-After', '2');
    return res.status(503).json({ message: startupMessage() });
  }
  next();
}
