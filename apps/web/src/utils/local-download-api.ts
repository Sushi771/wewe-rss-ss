import { getAuthCode } from './auth';
import { serverOriginUrl } from './env';

export type LocalDownloadRequestOptions = {
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  target?: 'wechat' | 'xiaohongshu';
  fallbackErrorMessage?: string;
};

export async function localDownloadFetch<T = unknown>(
  endpoint: string,
  options: LocalDownloadRequestOptions = {},
): Promise<{ response: Response; result: T | null }> {
  const {
    body,
    signal,
    timeoutMs = 60_000,
    target,
    fallbackErrorMessage: _fallback,
  } = options;
  void _fallback;
  const authCode = getAuthCode();
  const suffix =
    target === 'xiaohongshu' &&
    (endpoint === '/settings' ||
      endpoint === '/directory' ||
      endpoint === '/directory-confirm')
      ? '?target=xiaohongshu'
      : '';
  const controller = new AbortController();
  if (signal?.aborted) {
    controller.abort(signal.reason);
  } else if (signal) {
    signal.addEventListener('abort', () => controller.abort(signal.reason), {
      once: true,
    });
  }
  const timer =
    typeof setTimeout === 'function' && timeoutMs > 0
      ? setTimeout(() => controller.abort(), timeoutMs)
      : undefined;
  try {
    const response = await fetch(
      `${serverOriginUrl || ''}/download/article${endpoint}${suffix}`,
      {
        method: body === undefined ? 'GET' : 'POST',
        credentials: 'include',
        signal: controller.signal,
        headers: {
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(authCode ? { authorization: authCode } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    const result = (await response.json().catch(() => null)) as T | null;
    return { response, result };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function localDownloadJson<T = unknown>(
  endpoint: string,
  options: LocalDownloadRequestOptions = {},
): Promise<T> {
  const { response, result } = await localDownloadFetch<T>(endpoint, options);
  if (!response.ok || !result) {
    const message =
      result &&
      typeof result === 'object' &&
      'message' in result &&
      typeof (result as { message?: unknown }).message === 'string'
        ? (result as { message: string }).message
        : options.fallbackErrorMessage || '操作失败，请稍后重试。';
    throw new Error(message);
  }
  return result;
}
