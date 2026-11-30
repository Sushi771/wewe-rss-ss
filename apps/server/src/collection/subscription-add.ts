/** URL shape validation for public WeChat article links. */
export function subscriptionArticleUrl(raw: string) {
  if (typeof raw !== 'string' || raw.length > 4096)
    throw new Error('请输入不超过4096字符的官方文章链接。');
  const url = new URL(raw.trim());
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'mp.weixin.qq.com' ||
    url.port ||
    url.username ||
    url.password ||
    !/^\/s(?:\/[A-Za-z0-9_-]{1,256})?$/.test(url.pathname)
  )
    throw new Error('仅接受 HTTPS 的 mp.weixin.qq.com 文章链接。');
  for (const key of url.searchParams.keys())
    if (
      url.searchParams.getAll(key).length !== 1 ||
      /token|ticket|cookie|authorization/i.test(key)
    )
      throw new Error('文章链接含重复或认证参数，请使用公开分享链接。');
  return url.toString();
}
