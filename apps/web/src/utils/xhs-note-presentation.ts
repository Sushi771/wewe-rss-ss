export function originalLinkMessage(code?: string): string {
  switch (code) {
    case 'XHS_SOURCE_UNKNOWN_REJECTION_BLOCKED':
    case 'XHS_SOURCE_VERIFICATION_BLOCKED':
      return '小红书暂时限制访问，请稍后再试。';
    case 'XHS_REQUEST_BUDGET_REQUIRED':
    case 'XHS_REQUEST_BUDGET_EXHAUSTED':
    case 'XHS_BUDGET_SCOPE_MISMATCH':
      return '请求次数已达上限，请稍后再试。';
    case 'XHS_REQUEST_RATE_PAUSED':
      return '操作太频繁，请稍后再试。';
    case 'XHS_NOTE_ID_INVALID':
    case 'XHS_SUBSCRIPTION_REQUIRED':
    case 'XHS_AUTHOR_MISMATCH':
      return '暂无原文链接。';
    case 'XHS_ACCESS_CONTEXT_EXPIRED':
      return '原文链接已过期，请点击重试。';
    case 'XHS_SESSION_REQUIRED':
    case 'XHS_SESSION_CHANGED':
    case 'XHS_LIVE_ACCESS_DISABLED':
      return '请先在账号管理中检查小红书登录状态。';
    default:
      return code && /^XHS_SOURCE_[A-Z_]+_BLOCKED$/.test(code)
        ? '小红书暂时限制访问，请检查账号状态。'
        : '原文暂时无法打开，请稍后重试。';
  }
}

export function noteArchiveStatus(note: {
  status: string;
  kind: 'image-text' | 'video';
}) {
  return note.status === 'complete'
    ? note.kind === 'video'
      ? '视频已归档'
      : '图文已归档'
    : note.kind === 'video' || note.status === 'video-skipped'
      ? '视频未归档'
      : '内容未归档';
}

/** Accept only the exact saved note on the official HTTPS web origin.
 * Source query parameters are preserved; never construct or log access tokens. */
export function verifiedOriginalUrl(
  noteId: string,
  value: string,
): string | undefined {
  try {
    if (
      !value ||
      value.length > 8192 ||
      /[\\\s]/.test(value) ||
      Array.from(value).some(
        (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
      ) ||
      /^https:\/\/[^/]*:\d+(?:\/|$)/i.test(value)
    )
      return undefined;
    const key: unknown = JSON.parse(noteId);
    const url = new URL(value);
    if (
      !Array.isArray(key) ||
      key.length !== 3 ||
      key[0] !== 'xiaohongshu' ||
      key[1] !== 'note' ||
      typeof key[2] !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(key[2]) ||
      JSON.stringify(key) !== noteId
    )
      return undefined;
    if (
      url.protocol !== 'https:' ||
      url.port ||
      url.username ||
      url.password ||
      (url.hash && url.hash !== '#comment-section')
    )
      return undefined;
    if (['xhslink.com', 'xhslink.cn'].includes(url.hostname)) {
      if (url.search || url.hash) return undefined;
      return (url.hostname === 'xhslink.com'
        ? /^\/(?:a\/)?[a-zA-Z0-9_-]{1,128}\/?$/
        : /^\/o\/[a-zA-Z0-9_-]{1,128}\/?$/
      ).test(url.pathname)
        ? url.href
        : undefined;
    }
    if (
      url.protocol !== 'https:' ||
      !['www.xiaohongshu.com', 'xiaohongshu.com'].includes(url.hostname) ||
      url.port ||
      url.username ||
      url.password ||
      ![`/explore/${key[2]}`, `/discovery/item/${key[2]}`].includes(
        url.pathname,
      )
    )
      return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}
