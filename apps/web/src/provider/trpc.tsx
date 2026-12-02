import { FailureNotice } from '../components/OperationNotice';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink, httpLink, loggerLink, splitLink } from '@trpc/client';
import { useNavigate } from 'react-router-dom';
import { useEffect, useState } from 'react';
import { installReadingCacheBudget } from '../utils/reading-query-cache';
import { toast } from 'sonner';
import { isTRPCClientError, trpc } from '../utils/trpc';
import { getAuthCode, setAuthCode } from '../utils/auth';
import {
  isStorageFailure,
  STORAGE_DETAILS_PATH,
} from '../utils/startup-status';
import {
  enabledAuthCode,
  privateOnlineMode,
  serverOriginUrl,
} from '../utils/env';

export const TrpcProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const navigate = useNavigate();

  const handleNoAuth = () => {
    if (enabledAuthCode) {
      setAuthCode('');
      navigate('/login');
    }
  };
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            refetchOnWindowFocus: false,
            refetchOnReconnect: true,
            refetchIntervalInBackground: false,
            retryDelay: (retryCount) => Math.min(retryCount * 1000, 60 * 1000),
            retry(failureCount, error) {
              console.log('failureCount: ', failureCount);
              if (isTRPCClientError(error)) {
                if (error.data?.httpStatus === 401) {
                  return false;
                }
              }
              return failureCount < 3;
            },
            onError(error) {
              console.error('queries onError');
              if (isTRPCClientError(error)) {
                if (error.data?.httpStatus === 401) {
                  toast.error('登录已失效或无权操作，请检查账号。', {
                    id: 'wewe-auth-required',
                    description: <FailureNotice error={error} />,
                  });

                  handleNoAuth();
                } else if (isStorageFailure(error.message)) {
                  toast.error('存储空间受限，本次操作未完成。', {
                    id: 'wewe-storage-limited',
                    action: {
                      label: '查看详情',
                      onClick: () => navigate(STORAGE_DETAILS_PATH),
                    },
                  });
                } else {
                  toast.error('请求未完成，请查看状态和详情。', {
                    description: <FailureNotice error={error} />,
                  });
                }
              }
            },
          },
          mutations: {
            onError(error) {
              console.error('mutations onError');
              if (isTRPCClientError(error)) {
                if (error.data?.httpStatus === 401) {
                  toast.error('登录已失效或无权操作，请检查账号。', {
                    id: 'wewe-auth-required',
                    description: <FailureNotice error={error} />,
                  });
                  handleNoAuth();
                } else if (isStorageFailure(error.message)) {
                  toast.error('存储空间受限，本次操作未完成。', {
                    id: 'wewe-storage-limited',
                    action: {
                      label: '查看详情',
                      onClick: () => navigate(STORAGE_DETAILS_PATH),
                    },
                  });
                } else {
                  toast.error('请求未完成，请查看状态和详情。', {
                    description: <FailureNotice error={error} />,
                  });
                }
              }
            },
          },
        },
      }),
  );

  useEffect(() => installReadingCacheBudget(queryClient), [queryClient]);

  const [trpcClient] = useState(() => {
    const createTimeoutFetch =
      (timeoutMs: number) =>
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const controller = new AbortController();
        const upstream = init?.signal;
        if (upstream?.aborted) {
          controller.abort(upstream.reason);
        } else if (upstream) {
          upstream.addEventListener(
            'abort',
            () => controller.abort(upstream.reason),
            { once: true },
          );
        }
        const timer = window.setTimeout(() => controller.abort(), timeoutMs);
        try {
          return await fetch(input, { ...init, signal: controller.signal });
        } finally {
          window.clearTimeout(timer);
        }
      };
    const buildTransport = (timeoutMs: number) => ({
      url: serverOriginUrl + '/trpc',
      fetch: createTimeoutFetch(timeoutMs),
      async headers() {
        if (privateOnlineMode) return {};
        const token = getAuthCode();
        if (!token) {
          handleNoAuth();
          return {};
        }
        return { Authorization: `${token}` };
      },
    });
    const transport = buildTransport(30_000);
    const longTransport = buildTransport(180_000);
    const isLongOperation = (path: string) =>
      [
        'feed.refreshArticles',
        'feed.getHistoryArticles',
        'feed.add',
        'article.saveToObsidianBatch',
        'article.exportMarkdown',
        'article.prepareSearch',
        'xiaohongshu.export',
        'xiaohongshu.exportCachedLocal',
        'xiaohongshu.resolveSubscription',
        'xiaohongshu.recoverSingleNote',
        'xiaohongshu.startSubscriptionBatch',
        'xiaohongshu.resumeSubscriptionBatch',
        'xiaohongshu.advanceRefreshBatch',
        'collection.importDirectory',
        'collection.exportDirectory',
      ].includes(path) || path.startsWith('collection.');
    return trpc.createClient({
      links: [
        loggerLink({
          logger: (event) =>
            console.info('trpc', {
              direction: event.direction,
              type: event.type,
              outcome:
                event.direction === 'down' && event.result instanceof Error
                  ? 'failed'
                  : 'complete',
            }),
          // Signed share links and session fields must never enter console logs.
          enabled: (operation) =>
            'path' in operation &&
            typeof operation.path === 'string' &&
            ![
              'xiaohongshu.resolveSubscription',
              'xiaohongshu.recoverSingleNote',
              'xiaohongshu.startSubscriptionBatch',
              'xiaohongshu.resumeSubscriptionBatch',
              'xiaohongshu.subscriptionBatch',
              'xiaohongshu.cancelSubscriptionBatch',
              'xiaohongshu.prepareOriginalLink',
              'xiaohongshu.connectSession',
            ].includes(operation.path),
        }),
        splitLink({
          // Isolate long-running sync/export mutations on a dedicated long-timeout httpLink
          // and route reads/polling/mutations independently to prevent httpBatchLink head-of-line blocking.
          condition: (operation) => isLongOperation(operation.path),
          true: httpLink(longTransport),
          false: splitLink({
            condition: (operation) =>
              operation.type === 'mutation' ||
              [
                'article.list',
                'article.summary',
                'article.byId',
                'article.searchStatus',
                'feed.list',
                'feed.cacheRevision',
                'feed.cacheSyncStatus',
                'feed.getInProgressHistoryMp',
                'feed.isRefreshAllMpArticlesRunning',
                'feed.wechat2RssSubscriptionBatches',
                'xiaohongshu.list',
                'xiaohongshu.notes',
                'xiaohongshu.groups',
                'xiaohongshu.engagement',
                'xiaohongshu.task',
                'xiaohongshu.recentTasks',
                'xiaohongshu.capability',
                'xiaohongshu.prepareOriginalLink',
                'xiaohongshu.resolveSubscription',
                'xiaohongshu.recoverSingleNote',
                'xiaohongshu.startSubscriptionBatch',
                'xiaohongshu.resumeSubscriptionBatch',
                'xiaohongshu.subscriptionBatch',
                'xiaohongshu.cancelSubscriptionBatch',
                'xiaohongshu.connectSession',
              ].includes(operation.path),
            true: httpLink(transport),
            false: httpBatchLink(transport),
          }),
        }),
      ],
    });
  });
  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </trpc.Provider>
  );
};
