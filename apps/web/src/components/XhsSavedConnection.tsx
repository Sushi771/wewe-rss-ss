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
      aria-label="小红书登录凭证"
      className="space-y-3 rounded-lg border p-4"
    >
      <h2 className="font-semibold">小红书登录凭证</h2>
      <p className="text-default-500 text-sm">
        凭证仅加密保存在本机，用于获取小红书内容。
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
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
    </section>
  );
}
