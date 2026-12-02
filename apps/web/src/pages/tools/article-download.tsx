import { FailureNotice } from '@web/components/OperationNotice';
import { Button, Checkbox, Input } from '@nextui-org/react';
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { localDownloadFetch } from '@web/utils/local-download-api';
import { type TimedArticleVerification } from '@wewe-rss/shared';
import {
  ArticleDownloadRequestError,
  verificationFromDownloadError,
} from '@web/utils/article-download-error';
import ArticleVerificationNotice from './article-verification-notice';

type Settings = { directory: string; askEveryTime: boolean };
type SavedArticle = {
  directory: string;
  markdownPath: string;
  alreadySaved: boolean;
  imageCount: number;
  mediaComplete?: boolean;
  publicationDate?: string | null;
  datePendingReason?: string;
  legacyLayoutRetained?: boolean;
  contentSource?: 'wechat2rss-cache';
};
function exportResultNotice(result: Partial<SavedArticle>) {
  return [
    result.datePendingReason ? `日期待核（${result.datePendingReason}）` : '',
    result.legacyLayoutRetained ? '保留原有位置及编辑' : '',
  ]
    .filter(Boolean)
    .join('；');
}
type SingleTask = Partial<SavedArticle> & {
  taskId: string;
  revision: number;
  state: 'waiting' | 'saving' | 'saved' | 'blocked' | 'failed' | 'cancelled';
  message: string;
  feedId?: string;
  code?: string;
  destination?: string;
  selectedArticle?: { articleId: string; title: string; publishTime: number };
};
function singleTaskStatus(raw: unknown): SingleTask | null {
  if (!raw || typeof raw !== 'object') return null;
  const task = raw as SingleTask;
  if (
    !/^[a-f0-9]{64}$/.test(task.taskId) ||
    !Number.isSafeInteger(task.revision) ||
    task.revision < 1 ||
    !['waiting', 'saving', 'saved', 'blocked', 'failed', 'cancelled'].includes(
      task.state,
    ) ||
    typeof task.message !== 'string'
  )
    return null;
  if (
    task.state === 'saved' &&
    (task.contentSource !== 'wechat2rss-cache' ||
      typeof task.markdownPath !== 'string')
  )
    return null;
  return task;
}

export default function ArticleDownload({
  isActive = true,
}: {
  isActive?: boolean;
}) {
  const [url, setUrl] = useState('');
  const [settings, setSettings] = useState<Settings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [verification, setVerification] =
    useState<TimedArticleVerification | null>(null);
  const [notice, setNotice] = useState('');
  const [saved, setSaved] = useState<SavedArticle | null>(null);
  const [singleTask, setSingleTask] = useState<SingleTask | null>(null);
  const [singleStatusError, setSingleStatusError] = useState('');
  const [singleReadAttempt, setSingleReadAttempt] = useState(0);
  const [candidates, setCandidates] = useState<{
    taskId: string;
    destination: string;
    articles: Array<{ articleId: string; title: string; publishTime: number }>;
  } | null>(null);
  const singleActive =
    !!singleTask && ['waiting', 'saving'].includes(singleTask.state);
  const locked = busy || singleActive;
  const request = useRef<AbortController | null>(null);
  const dismissedSingleTasks = useRef(new Set<string>());

  const api = useCallback(
    async <T = Record<string, unknown>,>(
      endpoint: string,
      body?: unknown,
      signal?: AbortSignal,
    ): Promise<T> => {
      const { response, result } = await localDownloadFetch<
        Record<string, unknown>
      >(endpoint, {
        body,
        signal,
      });
      if (!response.ok || !result) {
        throw new ArticleDownloadRequestError(
          (typeof result?.message === 'string' && result.message) ||
            '本机保存操作失败，请检查服务或登录状态。',
          verificationFromDownloadError(
            result,
            body && typeof body === 'object'
              ? (body as { url?: unknown }).url
              : undefined,
          ),
        );
      }
      return result as T;
    },
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    void api<Settings>('/settings', undefined, controller.signal)
      .then(setSettings)
      .catch((cause) => {
        if (!controller.signal.aborted)
          setError(
            cause instanceof Error ? cause.message : '无法读取保存设置。',
          );
      });
    return () => {
      controller.abort();
      request.current?.abort();
    };
  }, [api]);

  useEffect(() => {
    if (!isActive) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let consecutiveFailures = 0;
    const scheduleNext = (delayMs: number) => {
      if (controller.signal.aborted) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (document.visibilityState === 'visible') void poll();
      }, delayMs);
    };
    const poll = async () => {
      let hasRunningTask = false;
      try {
        const response = await api<{ tasks?: unknown[] }>(
          '/single-tasks',
          undefined,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        consecutiveFailures = 0;
        setSingleStatusError('');
        const tasks: SingleTask[] = Array.isArray(response.tasks)
          ? response.tasks
              .map(singleTaskStatus)
              .filter((t: SingleTask | null): t is SingleTask => !!t)
          : [];
        hasRunningTask = tasks.some((t) =>
          ['waiting', 'saving'].includes(t.state),
        );
        setSingleTask((current) => {
          const candidate =
            tasks.find((t) => t.taskId === current?.taskId) ||
            tasks.find((t) => ['waiting', 'saving'].includes(t.state)) ||
            tasks.find((t) => !dismissedSingleTasks.current.has(t.taskId));
          if (!candidate) return current;
          if (
            candidate.taskId === current?.taskId &&
            candidate.revision < current.revision
          )
            return current;
          return candidate;
        });
      } catch (cause) {
        consecutiveFailures += 1;
        // Retain the task, but never present a stale waiting receipt as current.
        if (!controller.signal.aborted)
          setSingleStatusError(
            cause instanceof Error ? cause.message : '下载状态读取失败。',
          );
      } finally {
        if (
          !controller.signal.aborted &&
          hasRunningTask &&
          consecutiveFailures === 0
        ) {
          scheduleNext(5000);
        }
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && consecutiveFailures === 0) {
        void poll();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    void poll();
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      controller.abort();
      clearTimeout(timer);
    };
  }, [api, isActive, singleReadAttempt, singleActive]);

  useEffect(() => {
    if (verification?.status !== 'available') return;
    const timer = setTimeout(
      () => {
        setVerification({
          status: 'unavailable',
          articleUrl: verification.articleUrl,
          reason: 'expired',
        });
      },
      Math.max(0, Date.parse(verification.expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [verification]);

  const operate = async (action: (signal: AbortSignal) => Promise<void>) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    setVerification(null);
    setNotice('');
    setSaved(null);
    try {
      await action(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause instanceof Error ? cause.message : '保存失败。');
        if (cause instanceof ArticleDownloadRequestError)
          setVerification(cause.verification);
      }
    } finally {
      request.current = null;
      setBusy(false);
    }
  };

  const choose = async (signal: AbortSignal) => {
    const result = await api<
      Settings & { cancelled?: boolean; pickToken?: string }
    >('/directory', {}, signal);
    if (result.cancelled) {
      setNotice('已取消选择路径，未发起文章下载。');
      return null;
    }
    setSettings({
      directory: result.directory,
      askEveryTime: result.askEveryTime,
    });
    return result.pickToken as string;
  };

  const download = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    void operate(async (signal) => {
      let input: URL;
      try {
        input = new URL(url.trim());
        if (
          input.protocol !== 'https:' ||
          input.hostname !== 'mp.weixin.qq.com' ||
          !/^\/s(?:\/|$)/.test(input.pathname) ||
          input.username ||
          input.password ||
          input.port
        )
          throw new Error();
      } catch {
        throw new Error(
          '请粘贴有效的 HTTPS 微信公众号文章链接（mp.weixin.qq.com/s）。',
        );
      }
      let pickToken: string | undefined;
      if (settings?.askEveryTime) {
        const selected = await choose(signal);
        if (!selected) return;
        pickToken = selected;
      }
      const result = await api<
        SavedArticle & {
          pending?: boolean;
          task?: unknown;
          saved?: boolean;
        }
      >('', { url: url.trim(), ...(pickToken ? { pickToken } : {}) }, signal);
      if (result.pending === true) {
        const task = singleTaskStatus(result.task);
        if (!task) throw new Error('未收到有效的下载任务回执。');
        setSingleTask(task);
        return;
      }
      if (!result.saved || typeof result.markdownPath !== 'string')
        throw new Error('未收到有效的本机保存结果。');
      if (result.contentSource !== 'wechat2rss-cache')
        throw new Error('未收到 Wechat2RSS 来源确认，未认定为本次下载成功。');
      if (singleTask) dismissedSingleTasks.current.add(singleTask.taskId);
      setSingleTask(null);
      setSaved(result);
    });
  };

  return (
    <div className="min-w-0">
      <div className="min-w-0">
        <h2 className="text-lg font-semibold">公众号文章下载</h2>
        <form onSubmit={download} className="mt-5 space-y-4" aria-busy={busy}>
          <Input
            label="文章链接"
            labelPlacement="outside"
            type="url"
            placeholder="粘贴公众号文章链接"
            value={url}
            onValueChange={(value) => {
              if (locked || request.current) return;
              setUrl(value);
              setError('');
              setVerification(null);
              setSaved(null);
              setNotice('');
            }}
            isDisabled={locked}
            isRequired
            autoComplete="off"
          />
          <div className="border-divider rounded-lg border px-3 py-2">
            <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <p className="text-default-500 text-xs">保存到</p>
                <p className="text-default-600 break-all text-sm">
                  {settings?.directory || '正在读取本机保存设置…'}
                </p>
              </div>
              <Button
                className="shrink-0"
                aria-label="选择下载路径"
                size="sm"
                type="button"
                isDisabled={busy || singleActive || !settings}
                onPress={() => {
                  void operate(async (signal) => {
                    await choose(signal);
                  });
                }}
              >
                更改
              </Button>
            </div>
            {!settings && (
              <Button
                className="ml-2 mt-3"
                size="sm"
                type="button"
                isDisabled={busy}
                onPress={() =>
                  void operate(async (signal) => {
                    setSettings(
                      await api<Settings>('/settings', undefined, signal),
                    );
                  })
                }
              >
                重新读取保存设置
              </Button>
            )}
          </div>
          <Button
            className="w-full sm:w-auto"
            color="primary"
            type="submit"
            isLoading={busy}
            isDisabled={locked || !settings || !url.trim()}
          >
            {busy ? '正在处理…' : '下载正文和图片'}
          </Button>
          <details className="text-default-500 text-sm">
            <summary className="cursor-pointer">下载设置</summary>
            <div className="pt-2">
              <Checkbox
                isSelected={settings?.askEveryTime || false}
                isDisabled={locked || !settings}
                onValueChange={(value) => {
                  if (locked) return;
                  void operate(async (signal) => {
                    const previous = settings;
                    if (previous)
                      setSettings({ ...previous, askEveryTime: value });
                    try {
                      setSettings(
                        await api<Settings>(
                          '/settings',
                          { askEveryTime: value },
                          signal,
                        ),
                      );
                    } catch (cause) {
                      setSettings(previous);
                      throw cause;
                    }
                  });
                }}
              >
                每次下载询问路径
              </Checkbox>
            </div>
          </details>
        </form>
        {singleTask && (
          <div
            className="border-divider mt-3 rounded-lg border p-3 text-sm"
            aria-live="polite"
          >
            <p
              role={
                ['blocked', 'failed'].includes(singleTask.state)
                  ? 'alert'
                  : 'status'
              }
            >
              {
                {
                  waiting: '下载等待中',
                  saving: '正在保存',
                  saved:
                    singleTask.mediaComplete === false
                      ? '已保存（部分图片待补齐）'
                      : '已保存',
                  blocked: '下载已暂停',
                  failed: '下载未完成',
                  cancelled: '下载已取消',
                }[singleTask.state]
              }
            </p>
            {singleTask.state === 'saved' && exportResultNotice(singleTask) && (
              <p role="status" className="mt-1 text-sm">
                {exportResultNotice(singleTask)}
              </p>
            )}
            {singleTask.state === 'waiting' && (
              <>
                <p className="text-default-500 mt-1 text-xs">
                  后台处理中，关闭页面不影响下载。
                </p>
                <Button
                  size="sm"
                  className="mt-2"
                  isDisabled={busy}
                  onPress={() =>
                    void operate(async (signal) => {
                      const task = singleTaskStatus(
                        await api(
                          '/single-task/' + singleTask.taskId + '/cancel',
                          {},
                          signal,
                        ),
                      );
                      if (!task) throw new Error('未收到有效的取消结果。');
                      setSingleTask(task);
                    })
                  }
                >
                  取消下载
                </Button>
              </>
            )}
            {['blocked', 'failed'].includes(singleTask.state) &&
              singleTask.code !== 'WECHAT2RSS_SINGLE_SHORT_UNAVAILABLE' && (
                <Button
                  size="sm"
                  className="mt-2"
                  isDisabled={busy}
                  onPress={() =>
                    void operate(async (signal) => {
                      const task = singleTaskStatus(
                        await api(
                          '/single-task/' + singleTask.taskId + '/resume',
                          {},
                          signal,
                        ),
                      );
                      if (!task) throw new Error('未收到有效的接续结果。');
                      setSingleTask(task);
                    })
                  }
                >
                  继续原下载
                </Button>
              )}
            {singleTask.selectedArticle && (
              <p className="mt-1">已确认：{singleTask.selectedArticle.title}</p>
            )}
            {['blocked', 'failed'].includes(singleTask.state) &&
              /^MP_WXS_\d{5,15}$/.test(singleTask.feedId || '') && (
                <div className="mt-2">
                  <Button
                    size="sm"
                    isDisabled={busy}
                    onPress={() =>
                      void operate(async (signal) => {
                        const result = await api<{
                          taskId: string;
                          destination: string;
                          articles: Array<{
                            articleId: string;
                            title: string;
                            publishTime: number;
                          }>;
                        }>(
                          '/single-task/' + singleTask.taskId + '/candidates',
                          undefined,
                          signal,
                        );
                        if (
                          result.taskId !== singleTask.taskId ||
                          typeof result.destination !== 'string' ||
                          !Array.isArray(result.articles) ||
                          result.articles.length > 20 ||
                          result.articles.some(
                            (a: {
                              articleId?: unknown;
                              title?: unknown;
                              publishTime?: unknown;
                            }) =>
                              typeof a.articleId !== 'string' ||
                              !/^WX_\d{5,15}_\d+_[1-9]\d*$/.test(a.articleId) ||
                              typeof a.title !== 'string' ||
                              !Number.isSafeInteger(a.publishTime),
                          )
                        )
                          throw new Error('未收到有效的缓存文章列表。');
                        setCandidates(result);
                      })
                    }
                  >
                    选择已缓存文章
                  </Button>
                  {candidates?.taskId === singleTask.taskId && (
                    <div className="mt-3 space-y-2">
                      <p>无法自动判断短链接目标，请确认后点击要下载的文章。</p>
                      <p className="text-default-500 break-all">
                        保存到原任务目录：{candidates.destination}
                      </p>
                      {candidates.articles.length === 0 && (
                        <p>暂无可选文章。</p>
                      )}
                      {candidates.articles.map((a) => (
                        <Button
                          key={a.articleId}
                          className="h-auto w-full justify-start whitespace-normal py-2 text-left"
                          variant="bordered"
                          isDisabled={busy}
                          onPress={() =>
                            void operate(async (signal) => {
                              const task = singleTaskStatus(
                                await api(
                                  '/single-task/' +
                                    singleTask.taskId +
                                    '/select',
                                  { articleId: a.articleId },
                                  signal,
                                ),
                              );
                              if (!task)
                                throw new Error('未收到有效的文章选择回执。');
                              setCandidates(null);
                              setSingleTask(task);
                            })
                          }
                        >
                          <span>
                            <span className="block">{a.title}</span>
                            <span className="text-default-500 text-xs">
                              {new Date(a.publishTime * 1000).toLocaleString(
                                'zh-CN',
                                { timeZone: 'Asia/Shanghai', hour12: false },
                              )}{' '}
                              · 下载这篇
                            </span>
                          </span>
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            {singleTask.state === 'saved' && (
              <p className="text-default-600 mt-1 break-all">
                {singleTask.markdownPath}
              </p>
            )}
          </div>
        )}
        <div
          className={busy || notice || error || saved ? 'mt-3' : ''}
          aria-live="polite"
        >
          {busy && (
            <p role="status" className="text-default-500 text-sm">
              正在处理…
            </p>
          )}
          {singleStatusError && (
            <div role="alert" className="mt-3 text-sm">
              <p>下载状态刷新失败。</p>
              <Button
                size="sm"
                className="mt-2"
                onPress={() => setSingleReadAttempt((n) => n + 1)}
              >
                重试
              </Button>
            </div>
          )}
          {notice && (
            <p role="status" className="text-default-500 text-sm">
              {notice}
            </p>
          )}
          {error && (
            <div
              role="alert"
              className="bg-danger-50 text-danger rounded-xl p-4 text-sm"
            >
              <FailureNotice error={error} />
            </div>
          )}
          {error && verification && (
            <ArticleVerificationNotice verification={verification} />
          )}
          {saved && (
            <div className="border-success-200 bg-success-50 rounded-lg border p-3">
              <p role="status" className="font-medium">
                {saved.alreadySaved
                  ? '已保存（本地已有记录）'
                  : saved.mediaComplete === false
                    ? '正文已保存（部分图片待补齐）'
                    : '已保存到本机'}
              </p>
              {exportResultNotice(saved) && (
                <p role="status" className="mt-1 text-sm">
                  {exportResultNotice(saved)}
                </p>
              )}
              <p className="text-default-600 mt-2 break-all text-sm">
                {saved.markdownPath}
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
