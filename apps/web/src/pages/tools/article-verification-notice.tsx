import type { TimedArticleVerification } from '@wewe-rss/shared';
import {
  articleVerificationLocation,
  verificationArticleUrl,
} from '@wewe-rss/shared';

export default function ArticleVerificationNotice({
  verification,
  operation = 'download',
}: {
  verification: TimedArticleVerification;
  operation?: 'download' | 'subscription';
}) {
  let current = verification;
  try {
    const articleUrl = verificationArticleUrl(verification.articleUrl);
    current = { ...verification, articleUrl };
    if (current.status === 'available') {
      const checked = articleVerificationLocation(current.url, articleUrl);
      if (checked.status !== 'available') current = checked;
      else if (
        !Number.isFinite(Date.parse(current.expiresAt)) ||
        Date.parse(current.expiresAt) <= Date.now()
      )
        current = { status: 'unavailable', articleUrl, reason: 'expired' };
    }
  } catch {
    return (
      <p className="mt-3 text-sm">本次文章地址无法核对，未提供验证链接。</p>
    );
  }
  return (
    <div className="bg-warning-50 mt-3 rounded-xl p-4 text-sm">
      <p className="break-all">本次待验证文章：{current.articleUrl}</p>
      {current.status === 'available' ? (
        <>
          <a
            href={current.url}
            target="_blank"
            rel="noopener noreferrer"
            referrerPolicy="no-referrer"
            onClick={(event) => {
              // Suspended tabs can delay the expiry timer; never open a stale link.
              if (
                verification.status !== 'available' ||
                Date.parse(verification.expiresAt) <= Date.now()
              )
                event.preventDefault();
            }}
            className="bg-warning mt-3 inline-block rounded-lg px-4 py-2 font-medium text-black"
          >
            打开本次官方验证
          </a>
          <p className="text-default-600 mt-3">
            {operation === 'subscription'
              ? '请先完成微信官方验证，完成后请回到本页重新操作。'
              : '请先完成微信官方验证，完成后请回到本页重新下载。'}
          </p>
        </>
      ) : (
        <p className="text-default-600 mt-2">
          {current.reason === 'expired'
            ? '验证链接已过期，请重新操作。'
            : '暂未获取到有效的官方验证链接，请稍后重试。'}
        </p>
      )}
    </div>
  );
}
