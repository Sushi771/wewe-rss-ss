import { createHash } from 'node:crypto';
import { XhsSubscriptionError } from './xhs-subscription-errors';

export type CancellationReader = {
  $queryRaw<T>(sql: TemplateStringsArray, ...values: any[]): Promise<T>;
  $queryRawUnsafe?: <T>(sql: string, ...values: any[]) => Promise<T>;
};

export type CancellationTx = CancellationReader & {
  $executeRaw(sql: TemplateStringsArray, ...values: any[]): Promise<number>;
};

export type CancellationBatchRow = {
  id: string;
  state: string;
  created_at: string;
};

export type CancellationItemRow = {
  batch_id: string;
  position: number;
  creator_id: string;
  operation_id: string | null;
  state: string;
  outcome: string | null;
};

export const cancellationPack = (value: unknown) =>
  JSON.stringify(value, (_, item) =>
    typeof item === 'bigint' ? String(item) : item,
  );

export const cancellationHash = (value: unknown) =>
  createHash('sha256').update(cancellationPack(value)).digest('hex');

export const isCancellationObject = (
  value: unknown,
): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export const isCancellationSha = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export const isCancellationUuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);

export const isCancellationIntegerTime = (value: unknown): value is string =>
  typeof value === 'string' && /^\d+$/.test(value);

export function assertCancellationReview(value: unknown): asserts value {
  if (!value) throw new XhsSubscriptionError('XHS_BATCH_LOCAL_REVIEW_REQUIRED');
}
