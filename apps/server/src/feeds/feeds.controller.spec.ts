import { Test, TestingModule } from '@nestjs/testing';
import { FeedsController } from './feeds.controller';
import { FeedsService } from './feeds.service';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '@server/prisma/prisma.service';
import { TrpcService } from '@server/trpc/trpc.service';

describe('FeedsController', () => {
  let controller: FeedsController;
  let handleGenerateFeed: jest.Mock;

  beforeEach(async () => {
    handleGenerateFeed = jest.fn().mockResolvedValue({
      content: '<feed/>',
      mimeType: 'application/atom+xml; charset=utf-8',
    });
    const module: TestingModule = await Test.createTestingModule({
      controllers: [FeedsController],
      providers: [
        {
          provide: FeedsService,
          useValue: {
            getFeedList: jest
              .fn()
              .mockResolvedValue([{ id: 'test', name: '测试号' }]),
            handleGenerateFeed,
          },
        },
      ],
    }).compile();

    controller = module.get<FeedsController>(FeedsController);
  });

  it('returns the subscription list', async () => {
    expect(await controller.getFeedList()).toEqual([
      { id: 'test', name: '测试号' },
    ]);
  });

  it('REM-09: clamps page/limit and parses update=false strictly as false', async () => {
    const res: any = { setHeader: jest.fn(), send: jest.fn() };
    await controller.getFeed(
      res,
      'MP_WXS_123456.atom',
      9999,
      -5,
      '',
      '',
      '',
      'false',
    );
    expect(handleGenerateFeed).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'MP_WXS_123456',
        type: 'atom',
        limit: 100,
        page: 1,
        update: false,
      }),
    );

    await controller.getFeed(
      res,
      'MP_WXS_123456.rss',
      0,
      0,
      '',
      '',
      '',
      'true',
    );
    expect(handleGenerateFeed).toHaveBeenLastCalledWith(
      expect.objectContaining({
        limit: 1,
        page: 1,
        update: true,
      }),
    );
  });

  it('REM-09: strips scripts/event handlers in cleanHtml and blocks non-WeChat URLs in getHtmlByUrl', async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FeedsService,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn().mockReturnValue({ enableCleanHtml: true }),
          },
        },
        { provide: PrismaService, useValue: {} },
        { provide: TrpcService, useValue: {} },
      ],
    }).compile();
    const service = module.get<FeedsService>(FeedsService);

    const cleaned = await service.cleanHtml(
      '<div class="rich_media_content"><p onclick="alert(1)">ok</p><script>evil()</script><a href="javascript:alert(1)">bad</a><iframe src="https://evil.com"></iframe></div>',
    );
    expect(cleaned).not.toContain('<script');
    expect(cleaned).not.toContain('<iframe');
    expect(cleaned).not.toContain('onclick');
    expect(cleaned).not.toContain('javascript:');

    await expect(
      service.getHtmlByUrl('http://127.0.0.1:4000/secret'),
    ).rejects.toThrow();
    await expect(
      service.getHtmlByUrl('https://evil.example.com/s/abc'),
    ).rejects.toThrow();
  });
});
