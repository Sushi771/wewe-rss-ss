import axios from 'axios';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Wechat2RssProvider } from './collection/providers/wechat2rss';
jest.mock('./collection/wechat2rss-source-gate', () => ({
  defaultWechat2RssSourceGate: () => ({
    begin: async () => 'fixture',
    finish: async () => undefined,
    release: async () => undefined,
  }),
}));
import * as registry from './collection/provider-registry';
import * as images from './collection/image-fetch';
import { prepareWechat2RssSingleDownload } from './wechat2rss-single-download';
import { readWechat2RssSingleCandidates } from './wechat2rss-single-candidates';

const number = '1234567890';
const url =
  'https://mp.weixin.qq.com/s?__biz=MTIzNDU2Nzg5MA%3D%3D&mid=2247000001&idx=1&sn=abcdef';
const shortUrl = 'https://mp.weixin.qq.com/s/abcdefghijklmnopqrstuv';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS9sAAAAASUVORK5CYII=',
  'base64',
);
const item = (patch = {}) => ({
  id: url,
  url,
  title: '缓存单篇',
  date_published: '2026-09-28T12:34:56+08:00',
  content_html: '<p>缓存全文</p><img src="https://mmbiz.qpic.cn/fixture.png">',
  ...patch,
});
const response = (raw: unknown, status = 200) =>
  new Response(JSON.stringify(raw), { status });

describe('Wechat2RSS-only single download; synthetic private cache and media', () => {
  let folder: string;
  let listed: unknown;
  let feed: unknown;
  let calls: string[];
  async function expectNoSavedContent() {
    expect(
      (await readdir(folder)).filter((name) => name !== 'fixture.db'),
    ).toEqual(['.collection-channel-control']);
    expect(await readdir(join(folder, '.collection-channel-control'))).toEqual([
      'wechat',
    ]);
    expect(
      await readdir(join(folder, '.collection-channel-control', 'wechat')),
    ).toEqual([]);
  }
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'wewe-single-w2r-'));
    await writeFile(join(folder, 'fixture.db'), '');
    process.env.DATABASE_URL = `file:${join(folder, 'fixture.db')}`;
    calls = [];
    listed = {
      err: '',
      data: [
        {
          id: number,
          name: '合成号',
          link: `http://127.0.0.1:18080/feed/${number}.xml`,
        },
      ],
      meta: { total: 1 },
    };
    feed = { items: [item()] };
    jest
      .spyOn(axios, 'get')
      .mockRejectedValue(new Error('NO_PLATFORM_REQUESTS'));
    jest
      .spyOn(images, 'fetchAllowedImage')
      .mockResolvedValue({ bytes: png, type: 'image/png' });
    jest
      .spyOn(registry, 'wechat2RssProvider')
      .mockImplementation(
        () =>
          new Wechat2RssProvider('http://127.0.0.1:18080/', 'synthetic-token'),
      );
    jest.spyOn(global, 'fetch').mockImplementation(async (raw, options) => {
      const target = new URL(String(raw));
      expect(target.origin).toBe('http://127.0.0.1:18080');
      expect(options?.redirect).toBe('manual');
      calls.push(target.pathname);
      if (target.pathname === '/login/list')
        return response({
          err: '',
          data: [{ available: true, needCheck: false }],
        });
      if (target.pathname === '/list') return response(listed);
      if (target.pathname === `/feed/${number}.json`) return response(feed);
      if (target.pathname === '/feed/all.json') return response(feed);
      throw new Error('UNEXPECTED_ENDPOINT');
    });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(folder, { recursive: true, force: true });
  });

  it('actual observed feed shape: empty id and only long url cannot resolve a short input, but the explicitly chosen long url saves', async () => {
    // Structure observed in the user cache on 2026-10-10. All values below are
    // synthetic; the real cache had 20 items, no short alias anywhere and no guid.
    feed = {
      version: 'https://jsonfeed.org/version/1',
      items: [
        item({
          id: '',
          summary: '合成摘要',
          date_modified: '2026-09-28T12:34:56+08:00',
        }),
      ],
    };
    await expect(
      prepareWechat2RssSingleDownload(shortUrl, 'MP_WXS_' + number),
    ).rejects.toMatchObject({
      diagnostic: { code: 'WECHAT2RSS_SINGLE_SHORT_UNAVAILABLE' },
    });
    expect(images.fetchAllowedImage).not.toHaveBeenCalled();
    const prepared = await prepareWechat2RssSingleDownload(
      url,
      'MP_WXS_' + number,
    );
    expect(await prepared(folder)).toMatchObject({
      articleId: 'WX_1234567890_2247000001_1',
      imageCount: 1,
      source: 'wechat2rss',
    });
    expect(calls).toEqual([
      '/list',
      '/feed/' + number + '.json',
      '/list',
      '/feed/' + number + '.json',
    ]);
    expect(axios.get).not.toHaveBeenCalled();
  });

  it('candidate cache is read-only, bounded to 20 stable identities and never matched by duplicate titles', async () => {
    feed = {
      items: Array.from({ length: 24 }, (_, i) =>
        item({
          id: '',
          url: url.replace('2247000001', String(2247000001 + i)),
          title: '相同标题',
          ...(i === 0 ? { content_html: '' } : {}),
        }),
      ),
    };
    const choices = await readWechat2RssSingleCandidates('MP_WXS_' + number);
    expect(choices).toHaveLength(20);
    expect(new Set(choices.map((a) => a.articleId)).size).toBe(20);
    expect(choices.every((a) => a.title === '相同标题')).toBe(true);
    expect(
      choices.some((a) => a.articleId === 'WX_1234567890_2247000001_1'),
    ).toBe(false);
    expect(calls).toEqual(['/list', '/feed/' + number + '.json']);
    expect(images.fetchAllowedImage).not.toHaveBeenCalled();
    expect(axios.get).not.toHaveBeenCalled();
  });
  it('unverified cache cannot become selectable candidates', async () => {
    feed = { items: [item({ url: shortUrl, id: shortUrl })] };
    await expect(
      readWechat2RssSingleCandidates('MP_WXS_' + number),
    ).rejects.toMatchObject({
      diagnostic: { code: 'SINGLE_CANDIDATES_UNAVAILABLE' },
    });
    expect(images.fetchAllowedImage).not.toHaveBeenCalled();
  });
  it('reads only subscribed cache and saves actual selected Markdown and image bytes', async () => {
    feed = {
      items: [
        item({
          id: url.replace('2247000001', '2247000002'),
          url: url.replace('2247000001', '2247000002'),
          title: '同名',
          content_html: '<p>其他文章</p>',
        }),
        item(),
      ],
    };
    const prepare = await prepareWechat2RssSingleDownload(
      url + '&pass_ticket=discard',
    );
    expect(await prepare(folder)).toMatchObject({
      articleId: 'WX_1234567890_2247000001_1',
      imageCount: 1,
    });
    const markdown = await readFile(join(folder, 'index.md'), 'utf8');
    expect(markdown).toContain('缓存全文');
    expect(markdown).not.toContain('其他文章');
    const saved = await readdir(join(folder, 'image'));
    expect(saved).toHaveLength(1);
    expect(await readFile(join(folder, 'image', saved[0]))).toEqual(png);
    expect(calls).toEqual(['/list', `/feed/${number}.json`]);
    expect(axios.get).not.toHaveBeenCalled();
    expect(images.fetchAllowedImage).toHaveBeenCalledWith(
      'https://mmbiz.qpic.cn/fixture.png',
      30_000_000,
    );
  });

  it('saves known text and one actual image when raw cache also contains source-less media', async () => {
    feed = {
      items: [
        item({
          content_html:
            '<p>可靠正文</p><img class="rich_pages wxw-img"><img src="https://mmbiz.qpic.cn/fixture.png">',
        }),
      ],
    };
    const prepare = await prepareWechat2RssSingleDownload(url);
    expect(await prepare(folder)).toMatchObject({
      imageCount: 1,
      mediaComplete: false,
      source: 'wechat2rss',
    });
    const markdown = await readFile(join(folder, 'index.md'), 'utf8');
    expect(markdown).toContain('可靠正文');
    expect(markdown).not.toContain('媒体完整性未确认');
    const saved = await readdir(join(folder, 'image'));
    expect(saved).toHaveLength(1);
    expect(await readFile(join(folder, 'image', saved[0]))).toEqual(png);
    expect(calls).toEqual(['/list', `/feed/${number}.json`]);
    expect(axios.get).not.toHaveBeenCalled();
  });

  it('reports a missing short-link mapping from the aggregate cache without asking for long parameters', async () => {
    await expect(
      prepareWechat2RssSingleDownload(shortUrl),
    ).rejects.toMatchObject({
      diagnostic: { code: 'WECHAT2RSS_SINGLE_SHORT_UNAVAILABLE' },
    });
    expect(calls).toEqual(['/feed/all.json']);
    expect(images.fetchAllowedImage).not.toHaveBeenCalled();
    expect(axios.get).not.toHaveBeenCalled();
  });

  it.each(['url', 'external_url', 'id'])(
    'saves a short link only with its exact %s alias and stable original in the same cache item',
    async (field) => {
      feed = {
        items: [
          item({
            title: '同名',
            url: url.replace('2247000001', '2247000002'),
            id: url.replace('2247000001', '2247000002'),
          }),
          item({
            [field]: shortUrl,
            ...(field === 'url' ? { external_url: url } : {}),
          }),
        ],
      };
      const prepare = await prepareWechat2RssSingleDownload(
        shortUrl + '?scene=1#rd',
      );
      expect(await prepare(folder)).toMatchObject({
        articleId: 'WX_1234567890_2247000001_1',
        source: 'wechat2rss',
        imageCount: 1,
      });
      expect(await readFile(join(folder, 'index.md'), 'utf8')).toContain(
        '缓存全文',
      );
      const saved = await readdir(join(folder, 'image'));
      expect(await readFile(join(folder, 'image', saved[0]))).toEqual(png);
      expect(calls).toEqual(['/feed/all.json']);
      expect(axios.get).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'short URL without original identity',
      { items: [item({ id: shortUrl, url: shortUrl })] },
      'WECHAT2RSS_SINGLE_SHORT_UNAVAILABLE',
    ],
    [
      'duplicate short alias',
      {
        items: [
          item({ external_url: shortUrl }),
          item({ external_url: shortUrl }),
        ],
      },
      'WECHAT2RSS_SINGLE_CACHE_READ_FAILED',
    ],
    [
      'conflicting original identities',
      {
        items: [
          item({
            url: shortUrl,
            external_url: url.replace('2247000001', '2247000002'),
          }),
        ],
      },
      'WECHAT2RSS_SINGLE_CACHE_READ_FAILED',
    ],
    [
      'short URL only in body text',
      { items: [item({ content_html: `<p>${shortUrl}</p>` })] },
      'WECHAT2RSS_SINGLE_SHORT_UNAVAILABLE',
    ],
  ])(
    'rejects %s without media requests or subscription writes',
    async (_name, raw, code) => {
      feed = raw;
      await expect(
        prepareWechat2RssSingleDownload(shortUrl),
      ).rejects.toMatchObject({ diagnostic: { code } });
      expect(calls).toEqual(['/feed/all.json']);
      expect(images.fetchAllowedImage).not.toHaveBeenCalled();
      expect(axios.get).not.toHaveBeenCalled();
      await expectNoSavedContent();
    },
  );

  it('never adds a missing subscription or falls back to original-page requests', async () => {
    listed = { err: '', data: [], meta: { total: 0 } };
    await expect(prepareWechat2RssSingleDownload(url)).rejects.toMatchObject({
      diagnostic: { code: 'WECHAT2RSS_SINGLE_NOT_SUBSCRIBED' },
    });
    expect(calls).toEqual(['/list']);
    expect(axios.get).not.toHaveBeenCalled();
    expect(images.fetchAllowedImage).not.toHaveBeenCalled();
  });

  it.each([
    ['missing article', { items: [] }, 'WECHAT2RSS_SINGLE_CACHE_MISS'],
    [
      'missing body',
      { items: [item({ content_html: '' })] },
      'WECHAT2RSS_SINGLE_BODY_MISSING',
    ],
    [
      'duplicate identity',
      { items: [item(), item()] },
      'WECHAT2RSS_SINGLE_CACHE_READ_FAILED',
    ],
    [
      'conflicting original',
      {
        items: [
          item({ external_url: url.replace('2247000001', '2247000002') }),
        ],
      },
      'WECHAT2RSS_SINGLE_CACHE_READ_FAILED',
    ],
    [
      'different signature',
      {
        items: [
          item({
            id: url.replace('abcdef', 'fedcba'),
            url: url.replace('abcdef', 'fedcba'),
          }),
        ],
      },
      'WECHAT2RSS_SINGLE_IDENTITY_MISMATCH',
    ],
    [
      'blocked image',
      {
        items: [
          item({
            content_html:
              '<p>正文</p><img src="https://example.invalid/a.png">',
          }),
        ],
      },
      'WECHAT2RSS_SINGLE_IMAGES_UNAVAILABLE',
    ],
    [
      'embedded video',
      {
        items: [
          item({
            content_html:
              '<p>正文</p><iframe class="video_iframe" src="https://video.qq.com/player"></iframe>',
          }),
        ],
      },
      'ARTICLE_MEDIA_UNAVAILABLE',
    ],
    [
      'article page disguised as an image',
      { items: [item({ content_html: `<p>正文</p><img src="${url}">` })] },
      'WECHAT2RSS_SINGLE_IMAGES_UNAVAILABLE',
    ],
  ])(
    'reports %s before saving or fetching any media',
    async (_name, raw, code) => {
      feed = raw;
      await expect(prepareWechat2RssSingleDownload(url)).rejects.toMatchObject({
        diagnostic: { code },
      });
      expect(images.fetchAllowedImage).not.toHaveBeenCalled();
      expect(axios.get).not.toHaveBeenCalled();
      await expectNoSavedContent();
      expect(calls).toEqual(['/list', `/feed/${number}.json`]);
    },
  );

  it('stops on failed cache reads without leaking raw errors or trying another channel', async () => {
    jest
      .mocked(global.fetch)
      .mockRejectedValue(new Error('private-url?secret=synthetic-token'));
    const error = await prepareWechat2RssSingleDownload(url).catch(
      (error) => error,
    );
    expect(error.diagnostic.code).toBe('WECHAT2RSS_SINGLE_CACHE_READ_FAILED');
    expect(error.message).not.toMatch(/secret|synthetic-token|private-url/);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(axios.get).not.toHaveBeenCalled();
  });

  it('reports disabled/config-invalid sources before a request', async () => {
    jest.mocked(registry.wechat2RssProvider).mockImplementation(() => {
      throw new Error('WECHAT2RSS_DISABLED');
    });
    await expect(prepareWechat2RssSingleDownload(url)).rejects.toMatchObject({
      diagnostic: { code: 'WECHAT2RSS_SINGLE_UNCONFIGURED' },
    });
    expect(calls).toEqual([]);
  });

  it('retains source cache but publishes no Markdown when strict single-download media fails', async () => {
    jest
      .mocked(images.fetchAllowedImage)
      .mockRejectedValue(new Error('unsafe upstream detail'));
    const snapshot = JSON.stringify(feed);
    const prepare = await prepareWechat2RssSingleDownload(url);
    expect(images.fetchAllowedImage).not.toHaveBeenCalled();
    const error = await prepare(folder).catch((error) => error);
    expect(error).toMatchObject({
      diagnostic: {
        code: 'WECHAT2RSS_SINGLE_IMAGES_UNAVAILABLE',
        stage: 'article',
      },
    });
    expect(error.message).not.toContain('unsafe upstream detail');
    expect(
      (await readdir(folder)).filter((name) => name.endsWith('.md')),
    ).toEqual([]);
    expect(JSON.stringify(feed)).toBe(snapshot);
    expect(images.fetchAllowedImage).toHaveBeenCalledTimes(1);
    expect(axios.get).not.toHaveBeenCalled();
  });
  it('does not invent absent engagement metrics from arbitrary feed fields', async () => {
    feed = { items: [item({ readCount: 999, likeCount: 888, favorite: 777 })] };
    const selected = await registry
      .wechat2RssProvider()
      .fetchSingleCachedArticle(url);
    expect(selected).not.toHaveProperty('readCount');
    expect(selected).not.toHaveProperty('likeCount');
    expect(selected).not.toHaveProperty('metrics');
  });
});
