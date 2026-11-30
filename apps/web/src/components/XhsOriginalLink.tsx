import { useEffect, useRef, useState } from 'react';
import {
  originalLinkMessage,
  verifiedOriginalUrl,
} from '../utils/xhs-note-presentation';

export type PreparedXhsLink =
  | { state: 'ready'; url: string }
  | { state: 'not_ready'; code: string };
export type PrepareXhsLink = (input: {
  creatorId: string;
  noteId: string;
  refreshContext?: boolean;
}) => Promise<PreparedXhsLink>;

/** Open the original XHS note directly in one click; fetch a fresh xsec_token on demand when uncached. */
export default function XhsOriginalLink({
  creatorId,
  noteId,
  title,
  author,
  initialUrl,
  prepare,
  onConfigure,
}: {
  creatorId: string;
  noteId: string;
  title: string;
  author?: string;
  initialUrl?: string;
  prepare: PrepareXhsLink;
  onConfigure?: (creatorId: string) => void;
}) {
  const verifiedInitial = initialUrl
    ? verifiedOriginalUrl(noteId, initialUrl)
    : undefined;
  const [url, setUrl] = useState<string | undefined>(verifiedInitial);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [needsBudget, setNeedsBudget] = useState(false);
  const [popupBlocked, setPopupBlocked] = useState(false);
  const [errorMessage, setErrorMessage] = useState(originalLinkMessage());
  const current = useRef(0),
    pending = useRef(false),
    mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (verifiedInitial) {
      setUrl((prev) => prev ?? verifiedInitial);
    }
  }, [verifiedInitial]);

  const start = async (refreshContext = false, autoOpen = true) => {
    if (pending.current || !mounted.current) return;
    pending.current = true;
    const request = ++current.current;
    setBusy(true);
    setFailed(false);
    setNeedsBudget(false);
    setPopupBlocked(false);
    setErrorMessage(originalLinkMessage());
    if (refreshContext) setUrl(undefined);

    let popup: Window | null = null;
    if (autoOpen && typeof window !== 'undefined') {
      try {
        popup = window.open('about:blank', '_blank');
        if (popup) {
          popup.document.title = '正在打开小红书原文…';
          popup.document.body.innerHTML =
            '<p style="font-family:sans-serif;padding:24px;color:#555;">正在获取小红书原文链接，请稍候…</p>';
        }
      } catch {
        popup = null;
      }
    }

    const closePopup = () => {
      try {
        if (popup && !popup.closed) popup.close();
      } catch {
        // Ignore cross-origin/closed window errors.
      }
    };

    try {
      const result = await prepare({
        creatorId,
        noteId,
        ...(refreshContext ? { refreshContext: true } : {}),
      });
      if (!mounted.current || request !== current.current) {
        closePopup();
        return;
      }
      if (result.state !== 'ready') {
        closePopup();
        setFailed(true);
        setNeedsBudget(
          [
            'XHS_REQUEST_BUDGET_REQUIRED',
            'XHS_REQUEST_BUDGET_EXHAUSTED',
            'XHS_BUDGET_SCOPE_MISMATCH',
          ].includes(result.code),
        );
        setErrorMessage(originalLinkMessage(result.code));
        return;
      }
      const verified = verifiedOriginalUrl(noteId, result.url);
      if (!verified) {
        closePopup();
        setFailed(true);
        return;
      }
      setUrl(verified);
      if (autoOpen) {
        if (popup && !popup.closed) {
          try {
            popup.opener = null;
            popup.location.replace(verified);
          } catch {
            closePopup();
            setPopupBlocked(true);
          }
        } else {
          setPopupBlocked(true);
        }
      }
    } catch {
      closePopup();
      if (mounted.current && request === current.current) setFailed(true);
    } finally {
      if (mounted.current && request === current.current) {
        pending.current = false;
        setBusy(false);
      }
    }
  };

  return (
    <div className="xhs-note-origin">
      <div className="flex min-w-0 items-baseline gap-1.5">
        {url ? (
          <a
            className="compact-title xhs-note-title min-w-0 flex-1"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            referrerPolicy="no-referrer"
            aria-label={`打开原文 ${title}`}
            title={title}
            onClick={() => setPopupBlocked(false)}
          >
            <span className="xhs-note-title-text">{title}</span>
            <span className="xhs-note-origin-hint">打开原文 ↗</span>
          </a>
        ) : (
          <button
            type="button"
            className="compact-title xhs-note-title min-w-0 flex-1"
            aria-label={`打开原文 ${title}`}
            data-original-note-id={noteId}
            disabled={busy}
            onClick={() => void start(failed, true)}
            title="点击直接打开小红书原文"
          >
            <span className="xhs-note-title-text">{title}</span>
            <span className="xhs-note-origin-hint">
              {busy ? '打开中…' : failed ? '重试打开 ↗' : '打开原文 ↗'}
            </span>
          </button>
        )}
        {url && (
          <button
            type="button"
            className="shrink-0 text-xs text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200"
            aria-label={`刷新原文链接 ${title}`}
            title="刷新原文链接（若小红书提示过期可点此重新获取）"
            disabled={busy}
            onClick={() => void start(true, true)}
          >
            ↻
          </button>
        )}
      </div>
      {author && <span className="xhs-note-author">{author}</span>}
      {popupBlocked && url && (
        <p className="text-xs text-neutral-500">
          链接已就绪，请再点一次标题打开。
        </p>
      )}
      {failed && (
        <p role="alert" className="xhs-note-link-error">
          {errorMessage}
          {needsBudget && onConfigure && (
            <button
              type="button"
              className="ml-2 underline"
              onClick={() => onConfigure(creatorId)}
            >
              设置请求额度
            </button>
          )}
        </p>
      )}
    </div>
  );
}
