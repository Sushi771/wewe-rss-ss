import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { getAuthCode } from '@web/utils/auth';
import { privateOnlineMode, serverOriginUrl } from '@web/utils/env';
import { trpc } from '@web/utils/trpc';
import {
  savedSessionRequest,
  savedSessionStatus,
  type SavedSessionStatus,
} from '@web/utils/xhs-saved-connection';

export default function XhsSavedConnection() {
  const utils = trpc.useUtils();
  const invalidateCapabilityRef = useRef(() => {
    void utils.xiaohongshu.capability.invalidate();
  });
  invalidateCapabilityRef.current = () => {
    void utils.xiaohongshu.capability.invalidate();
  };
  const sourceModeQuery = trpc.xiaohongshu.sourceMode.useQuery(undefined, {
    retry: false,
    refetchOnWindowFocus: false,
  });
  const setSourceMode = trpc.xiaohongshu.setSourceMode.useMutation();
  const openBrowser = trpc.xiaohongshu.openBrowser.useMutation();
  const closeBrowser = trpc.xiaohongshu.closeBrowser.useMutation();
  const clearLocalFence = trpc.xiaohongshu.clearLocalFence.useMutation();
  const [channelBusy, setChannelBusy] = useState(false);
  const [channelMessage, setChannelMessage] = useState('');
  const activeMode = sourceModeQuery.data?.mode ?? 'browser';
  const browser = sourceModeQuery.data?.browser ?? null;

  const handleSwitchMode = async (mode: 'browser' | 'protocol') => {
    if (channelBusy || mode === activeMode) return;
    setChannelBusy(true);
    setChannelMessage('');
    try {
      await setSourceMode.mutateAsync({ mode });
      await Promise.all([
        sourceModeQuery.refetch(),
        utils.xiaohongshu.capability.invalidate(),
      ]);
      setChannelMessage(
        mode === 'browser'
          ? '已切换为本机浏览器模式（推荐）。'
          : '已切换为协议直连模式（备用）。',
      );
    } catch {
      setChannelMessage('切换采集模式失败，请稍后重试。');
    } finally {
      setChannelBusy(false);
    }
  };

  const handleOpenBrowser = async () => {
    if (channelBusy) return;
    setChannelBusy(true);
    setChannelMessage('');
    try {
      const next = await openBrowser.mutateAsync(undefined);
      await Promise.all([
        sourceModeQuery.refetch(),
        utils.xiaohongshu.capability.invalidate(),
      ]);
      setChannelMessage(
        next.loggedIn
          ? '已打开小红书独立浏览器窗口，并检测到有效登录态。'
          : '已打开小红书独立浏览器窗口，请在窗口中扫码登录，完成后点击「刷新状态」。',
      );
    } catch {
      setChannelMessage(
        '无法启动本机浏览器，请确认已安装 Microsoft Edge 或 Google Chrome。',
      );
    } finally {
      setChannelBusy(false);
    }
  };

  const handleCloseBrowser = async () => {
    if (channelBusy) return;
    setChannelBusy(true);
    setChannelMessage('');
    try {
      await closeBrowser.mutateAsync();
      await Promise.all([
        sourceModeQuery.refetch(),
        utils.xiaohongshu.capability.invalidate(),
      ]);
      setChannelMessage('已关闭独立浏览器窗口（登录目录已保留）。');
    } catch {
      setChannelMessage('关闭浏览器窗口失败，请重试。');
    } finally {
      setChannelBusy(false);
    }
  };

  const handleClearLocalFence = async () => {
    if (channelBusy) return;
    setChannelBusy(true);
    setChannelMessage('');
    try {
      const result = await clearLocalFence.mutateAsync();
      setStatusVersion((value) => value + 1);
      await Promise.all([
        sourceModeQuery.refetch(),
        utils.xiaohongshu.capability.invalidate(),
      ]);
      setChannelMessage(
        `已解除本地风控锁定（清理 ${result.clearedTasks} 条旧任务围栏），现在可恢复更新。`,
      );
    } catch {
      setChannelMessage('当前有进行中的同步任务，请先停止任务后再解除锁定。');
    } finally {
      setChannelBusy(false);
    }
  };
  const [status, setStatus] = useState<SavedSessionStatus>();
  const [statusError, setStatusError] = useState(false);
  const [statusVersion, setStatusVersion] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    let current = true;
    setStatusError(false);
    void savedSessionStatus(
      {
        origin: serverOriginUrl || window.location.origin,
        privateMode: privateOnlineMode,
        authCode: getAuthCode,
        send: (url, init) => window.fetch(url, init),
      },
      controller.signal,
    )
      .then((result) => {
        if (current) {
          setStatus(result);
          if (result.sessionPresent) {
            invalidateCapabilityRef.current();
          }
        }
      })
      .catch(() => {
        if (current) {
          setStatus(undefined);
          setStatusError(true);
        }
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      current = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [statusVersion]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [visible, setVisible] = useState(false);
  const [message, setMessage] = useState('');
  const first = useRef<HTMLInputElement>(null);
  const second = useRef<HTMLInputElement>(null);
  const auto = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const request = useRef<AbortController>();
  const generation = useRef(0);
  const clear = () => {
    if (first.current) first.current.value = '';
    if (second.current) second.current.value = '';
  };
  useLayoutEffect(() => {
    const fields = [first.current, second.current];
    return () => {
      generation.current += 1;
      request.current?.abort();
      for (const field of fields) if (field) field.value = '';
    };
  }, [open]);
  const close = () => {
    clear();
    setVisible(false);
    setBusy(false);
    setOpen(false);
    setMessage('');
  };
  const run = async (save: boolean) => {
    if (busy || (save && !form.current?.reportValidity())) return;
    const version = ++generation.current;
    const controller = new AbortController();
    request.current = controller;
    const timeout = setTimeout(() => controller.abort(), 15000);
    setBusy(true);
    setMessage('');
    const input = save
      ? {
          a1: first.current?.value ?? '',
          webSession: second.current?.value ?? '',
          replaceSaved: true,
          autoRestore: !!auto.current?.checked,
        }
      : undefined;
    clear();
    setVisible(false);
    let recovery = '';
    try {
      const result = await savedSessionRequest(
        {
          origin: serverOriginUrl || window.location.origin,
          privateMode: privateOnlineMode,
          authCode: getAuthCode,
          send: (url, init) => window.fetch(url, init),
          onAuthenticationRecovery: (state) => {
            recovery = state;
          },
        },
        input,
        controller.signal,
      );
      if (result) {
        if (generation.current === version) {
          if (first.current) first.current.value = result.a1;
          if (second.current) second.current.value = result.webSession;
          setVisible(true);
          setMessage('已加载已保存凭证。');
        }
        result.a1 = '';
        result.webSession = '';
      } else if (generation.current === version) {
        setStatusVersion((value) => value + 1);
        invalidateCapabilityRef.current();
        setMessage(
          recovery === 'paused'
            ? '已保存凭证，但平台暂未确认恢复，请稍后重试。'
            : '已保存并连接。',
        );
      }
    } catch {
      if (generation.current === version)
        setMessage(
          save ? '保存失败，请刷新状态后重试。' : '无法读取已保存凭证。',
        );
    } finally {
      clearTimeout(timeout);
      if (generation.current === version) setBusy(false);
    }
  };
  return (
    <section
      aria-label="小红书采集与登录设置"
      className="space-y-4 rounded-lg border p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-semibold">小红书采集通道与登录</h2>
          <p className="text-default-500 text-xs">
            推荐使用本机浏览器模式：扫码登录一次后可直接关闭窗口，日常更新全程在后台静默运行，仅需登录或官方验证时才弹出窗口。
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={channelBusy}
            className={`rounded border px-3 py-1.5 text-sm ${
              activeMode === 'browser'
                ? 'border-primary bg-primary/10 text-primary font-medium'
                : ''
            }`}
            onClick={() => void handleSwitchMode('browser')}
          >
            本机浏览器模式（推荐）
          </button>
          <button
            type="button"
            disabled={channelBusy}
            className={`rounded border px-3 py-1.5 text-sm ${
              activeMode === 'protocol'
                ? 'border-primary bg-primary/10 text-primary font-medium'
                : ''
            }`}
            onClick={() => void handleSwitchMode('protocol')}
          >
            协议直连模式（备用）
          </button>
        </div>
      </div>

      {activeMode === 'browser' ? (
        <div className="space-y-3 rounded-md border p-3">
          <p className="text-default-500 text-xs">
            独立使用本机 {browser?.browserName || 'Edge / Chrome'}{' '}
            专属目录保存登录态，不触碰日常浏览器
            Cookie；登录完成后可直接关闭浏览器窗口，后台静默采集会自动复用登录态。
          </p>
          {browser && (
            <p
              role="status"
              className={`text-sm ${
                browser.state === 'needs_verification' ||
                browser.state === 'unavailable'
                  ? 'text-red-600'
                  : browser.loggedIn
                    ? 'text-green-600'
                    : ''
              }`}
            >
              状态：
              {browser.state === 'ready'
                ? '已登录并就绪'
                : browser.state === 'needs_verification'
                  ? '等待手动完成官方安全验证'
                  : browser.state === 'needs_login'
                    ? '尚未登录'
                    : browser.state === 'unavailable'
                      ? '未检测到可用浏览器'
                      : '待启动（已有独立登录目录）'}
              {' · '}
              {browser.message}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={channelBusy}
              className="rounded border px-3 py-1.5 text-sm font-medium"
              onClick={() => void handleOpenBrowser()}
            >
              {browser?.state === 'needs_verification'
                ? '打开浏览器完成验证'
                : '打开浏览器登录'}
            </button>
            <button
              type="button"
              disabled={channelBusy}
              className="rounded border px-3 py-1.5 text-sm"
              onClick={() => {
                setChannelMessage('');
                void sourceModeQuery.refetch();
                invalidateCapabilityRef.current();
              }}
            >
              刷新状态
            </button>
            {browser?.running && (
              <button
                type="button"
                disabled={channelBusy}
                className="rounded border px-3 py-1.5 text-sm"
                onClick={() => void handleCloseBrowser()}
              >
                关闭浏览器
              </button>
            )}
            <button
              type="button"
              disabled={channelBusy}
              className="rounded border px-3 py-1.5 text-sm"
              onClick={() => void handleClearLocalFence()}
            >
              解除本地风控锁定
            </button>
          </div>
          {channelMessage && (
            <p role="status" className="text-sm">
              {channelMessage}
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-3 rounded-md border p-3">
          <p className="text-default-500 text-sm">
            凭证仅加密保存在本机，用于协议直连获取小红书内容。
          </p>
          {status?.needsReconnect && (
            <p role="alert" className="text-sm text-red-600">
              登录已失效，请更新小红书凭证。
            </p>
          )}
          {status?.restoreFailed && (
            <p role="alert" className="text-sm text-red-600">
              登录恢复失败，请重新保存凭证。
            </p>
          )}
          {status && (
            <p role="status" className="text-sm">
              {status.sessionPresent ? '已连接登录会话' : '尚未连接登录会话'}
              （自动恢复{status.autoRestore ? '已开启' : '未开启'}）
            </p>
          )}
          {statusError && (
            <p role="status" className="text-sm text-red-600">
              登录状态读取失败，请刷新重试。
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="rounded border px-3 py-1.5 text-sm"
              onClick={() => setStatusVersion((value) => value + 1)}
            >
              刷新状态
            </button>
            {!open && (
              <button
                type="button"
                className="rounded border px-3 py-1.5 text-sm"
                onClick={() => setOpen(true)}
              >
                管理凭证
              </button>
            )}
            <button
              type="button"
              disabled={channelBusy}
              className="rounded border px-3 py-1.5 text-sm"
              onClick={() => void handleClearLocalFence()}
            >
              解除本地风控锁定
            </button>
          </div>
          {open && (
            <form
              ref={form}
              autoComplete="off"
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                void run(true);
              }}
            >
              <label className="block text-sm">
                a1
                <input
                  ref={first}
                  type={visible ? 'text' : 'password'}
                  required
                  maxLength={8192}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  className="ml-2 rounded border bg-transparent p-1.5"
                />
              </label>
              <label className="block text-sm">
                web_session
                <input
                  ref={second}
                  type={visible ? 'text' : 'password'}
                  required
                  maxLength={8192}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  className="ml-2 rounded border bg-transparent p-1.5"
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy}
                  className="rounded border px-3 py-1.5 text-sm"
                  onClick={() => setVisible((value) => !value)}
                >
                  {visible ? '隐藏输入' : '显示输入'}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className="rounded border px-3 py-1.5 text-sm"
                  onClick={() => void run(false)}
                >
                  查看已保存凭证
                </button>
              </div>
              <label className="block text-sm">
                <input
                  ref={auto}
                  type="checkbox"
                  defaultChecked={status?.autoRestore ?? true}
                  disabled={busy}
                />{' '}
                重启后自动恢复登录
              </label>
              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded border px-3 py-1.5 text-sm"
                >
                  {busy ? '保存中…' : '保存并连接'}
                </button>
                <button
                  type="button"
                  className="rounded border px-3 py-1.5 text-sm"
                  onClick={close}
                >
                  取消
                </button>
              </div>
            </form>
          )}
          {(message || channelMessage) && (
            <p role="status" className="text-sm">
              {message || channelMessage}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
