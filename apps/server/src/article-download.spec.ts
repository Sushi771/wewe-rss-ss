import {
  ArticleDownloadError,
  downloadArticleUrl,
  inertDownloadBody,
} from './article-download';

const url =
  'https://mp.weixin.qq.com/s?__biz=MTIzNDU2Nzg5MA%3D%3D&mid=2247000001&idx=1&sn=abcdef';
const shortUrl = 'https://mp.weixin.qq.com/s/abcdefghijklmnopqrstuv';

describe('article download URL validation and inert body sanitization', () => {
  it('strips sensitive query credentials while keeping canonical article identity', () => {
    const cleaned = downloadArticleUrl(
      url + '&pass_ticket=secret&key=credential',
    );
    expect(cleaned).not.toMatch(/secret|credential|pass_ticket/i);
    expect(cleaned).toContain('mid=2247000001');
    expect(cleaned).toContain('sn=abcdef');
  });

  it('normalizes valid short URLs without query parameters', () => {
    expect(downloadArticleUrl(shortUrl + '?key=secret')).toBe(shortUrl);
  });

  it.each([
    'http://mp.weixin.qq.com/s/abcdefghijklmnopqrstuv',
    'https://127.0.0.1/s',
    'https://mp.weixin.qq.com.evil.invalid/s',
    'https://user:secret@mp.weixin.qq.com/s',
    'https://mp.weixin.qq.com:444/s/abcdefghijklmnopqrstuv',
    'file:///private',
    'https://mp.weixin.qq.com/mp/verify',
    url + '&mid=999',
    url.replace('abcdef', 'invalid'),
  ])('rejects invalid links: %s', (input) => {
    expect(() => downloadArticleUrl(input)).toThrow(ArticleDownloadError);
  });

  it('sanitizes unsafe tags/attributes and blocks embedded video/audio in inertDownloadBody', () => {
    const inert = inertDownloadBody(
      '<div id="js_content" onclick="evil()"><p style="color:red">正文</p><script>alert(1)</script><a href="javascript:alert(1)">链接</a><img src="https://mmbiz.qpic.cn/a.png" onerror="evil()" alt="图"></div>',
    );
    expect(inert).toContain('正文');
    expect(inert).not.toMatch(/script|onclick|onerror|javascript:|href=/i);
    expect(inert).toContain('alt="图"');

    expect(() =>
      inertDownloadBody(
        '<div id="js_content"><video src="a.mp4"></video></div>',
      ),
    ).toThrow(ArticleDownloadError);
    expect(() => inertDownloadBody('<p>no container</p>')).toThrow(
      ArticleDownloadError,
    );
  });
});
