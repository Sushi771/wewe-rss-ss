export type BatchItem = {
  index: number;
  fingerprint: string;
  state:
    | 'queued'
    | 'needs_context'
    | 'resolving'
    | 'unknown'
    | 'subscribed'
    | 'duplicate'
    | 'failed';
  code?: string;
  authorId?: string;
  creatorId?: string;
};
export type SubscriptionBatch = {
  batchId: string;
  state: 'queued' | 'running' | 'paused' | 'cancelled' | 'completed';
  items: BatchItem[];
};
export type BatchApi = {
  startSubscriptionBatch: {
    mutate: (input: {
      clientRequestId: string;
      text: string;
      groupId?: string;
    }) => Promise<SubscriptionBatch>;
  };
  subscriptionBatch: {
    query: (input: { batchId: string }) => Promise<SubscriptionBatch>;
  };
  resumeSubscriptionBatch: {
    mutate: (input: {
      batchId: string;
      text: string;
    }) => Promise<SubscriptionBatch>;
  };
  cancelSubscriptionBatch: {
    mutate: (input: { batchId: string }) => Promise<SubscriptionBatch>;
  };
};
/** Preliminary URL count only. Server verification and author deduplication are authoritative. */
export function previewBatchText(text: string) {
  const links = text.match(/https?:\/\/[^\s<>"']+/gi) || [];
  const unique = new Set(links);
  const official = [...unique].filter((raw) => {
    try {
      const standalone = links.length === 1 && text.trim() === raw;
      const value = standalone
        ? raw
        : raw.replace(/[\uFF0C\u3002\uFF01\uFF1F\uFF09\u3011,;!?)]+$/u, '');
      if (raw.includes('?') && value !== raw) return false;
      if (
        value.length > 8192 ||
        /[\\\s]/.test(value) ||
        [...value].some(
          (character) =>
            character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        ) ||
        /^https:\/\/[^/]*:\d+(?:\/|$)/i.test(value)
      )
        return false;
      const u = new URL(value);
      if (u.protocol !== 'https:' || u.username || u.password || u.port)
        return false;
      if (
        u.hash &&
        !(
          u.hash === '#comment-section' &&
          u.hostname === 'www.xiaohongshu.com' &&
          /^\/(?:explore|discovery\/item)\//.test(u.pathname)
        )
      )
        return false;
      if (u.hostname === 'xhslink.com')
        return (
          /^\/(?:a\/)?[a-zA-Z0-9_-]{1,128}\/?$/.test(u.pathname) && !u.search
        );
      if (u.hostname === 'xhslink.cn')
        return /^\/o\/[a-zA-Z0-9_-]{1,128}\/?$/.test(u.pathname) && !u.search;
      return (
        u.hostname === 'www.xiaohongshu.com' &&
        /^\/(?:user\/profile|explore|discovery\/item)\/[a-zA-Z0-9_-]{1,128}\/?$/.test(
          u.pathname,
        )
      );
    } catch {
      return false;
    }
  }).length;
  return {
    detected: links.length,
    unique: unique.size,
    duplicates: links.length - unique.size,
    official,
  };
}
export const batchStateLabels: Record<SubscriptionBatch['state'], string> = {
  queued: '排队中',
  running: '处理中',
  paused: '已暂停',
  cancelled: '已取消',
  completed: '已完成',
};
export const batchItemLabels: Record<BatchItem['state'], string> = {
  queued: '排队中',
  needs_context: '需重新粘贴链接',
  resolving: '识别中',
  unknown: '状态待确认',
  subscribed: '已订阅',
  duplicate: '已存在',
  failed: '失败',
};
export function batchCodeMessage(code?: string): string {
  switch (code) {
    case 'XHS_URL_INVALID':
      return '链接格式无效，请检查后重试。';
    case 'XHS_BATCH_INPUT_INVALID':
      return '输入内容或数量不符合要求。';
    case 'XHS_GROUP_INVALID':
      return '所选文件夹不可用。';
    case 'XHS_TASK_RECEIPT_UNCERTAIN':
      return '结果未确认，请刷新查看。';
    case 'XHS_TASK_CONFLICT':
      return '当前有任务正在执行，请稍后再试。';
    case 'XHS_TASK_CANCELLED':
      return '已取消。';
    case 'XHS_TASK_STATE_CHANGED':
      return '状态已更新，请刷新查看。';
    case 'XHS_TASK_NOT_RESUMABLE':
      return '当前批次暂不可继续。';
    case 'XHS_TASK_NOT_FOUND':
      return '未找到对应记录。';
    case 'XHS_RESOLUTION_BLOCKED':
      return '博主识别暂停，请检查账号状态。';
    case 'XHS_REQUEST_BUDGET_REQUIRED':
    case 'XHS_REQUEST_BUDGET_EXHAUSTED':
      return '请求次数已达上限，请稍后再试。';
    case 'XHS_REQUEST_RATE_PAUSED':
      return '请求过于频繁，请稍后继续。';
    case 'XHS_SESSION_REQUIRED':
    case 'XHS_SESSION_CHANGED':
      return '请先在账号管理中检查小红书登录状态。';
    case 'XHS_ACCESS_CONTEXT_EXPIRED':
    case 'XHS_ACCESS_CONTEXT_UNAVAILABLE':
      return '请重新粘贴原链接后继续。';
    default:
      return code?.startsWith('XHS_SOURCE_')
        ? '小红书访问受限，请检查账号状态。'
        : '订阅失败，请检查链接后重试。';
  }
}
export function validBatch(value: SubscriptionBatch): boolean {
  return (
    !!value &&
    typeof value.batchId === 'string' &&
    !!value.batchId &&
    value.batchId.length <= 200 &&
    Object.prototype.hasOwnProperty.call(batchStateLabels, value.state) &&
    Array.isArray(value.items) &&
    value.items.every(
      (item) =>
        Number.isInteger(item.index) &&
        item.index >= 0 &&
        typeof item.fingerprint === 'string' &&
        Object.prototype.hasOwnProperty.call(batchItemLabels, item.state),
    )
  );
}
export const batchStorageKeys = {
  id: 'wewe.xhs.subscriptionBatch.id',
  pending: 'wewe.xhs.subscriptionBatch.pending',
  pendingGroup: 'wewe.xhs.subscriptionBatch.pendingGroup',
};
