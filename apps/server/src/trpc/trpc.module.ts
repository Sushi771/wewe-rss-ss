import * as path from 'node:path';
import { XhsScheduledService } from '../collection/xhs-scheduled.service';
import { XhsBrowserSource } from '../collection/xhs-browser-source';
import { XhsSourceRouter } from '../collection/xhs-source-router';
import {
  bindXhsFullHistoryRuntime,
  bindXhsSourceTotalBudget,
} from '../collection/xhs-source-request-policy';
import { XhsSourceRiskStore } from '../collection/xhs-source-risk-store';
import { XhsLimitedRecoveryStore } from '../collection/xhs-limited-recovery-store';
import { XhsBatchSubscriptionService } from '../collection/xhs-batch-subscription.service';
import { Module } from '@nestjs/common';
import { TrpcService } from '@server/trpc/trpc.service';
import { TrpcRouter } from '@server/trpc/trpc.router';
import { PrismaModule } from '@server/prisma/prisma.module';
import { CollectionService } from '../collection/collection.service';
import { PrismaService } from '../prisma/prisma.service';
import { XiaohongshuService } from '../collection/xiaohongshu.service';
import { XhsEngagementService } from '../collection/xhs-engagement.service';
import {
  XHS_SUBSCRIPTION_SOURCE,
  XhsSubscriptionService,
} from '../collection/xhs-subscription.service';
import {
  createLocalXhsSubscriptionRuntime,
  XhsSubscriptionRuntime,
} from '../collection/xhs-subscription-runtime';

function resolveXhsDataDir(): string {
  const raw = process.env.DATABASE_URL ?? '';
  const database = raw.startsWith('file:')
    ? decodeURIComponent(raw.slice(5).split('?')[0])
    : '';
  if (database) {
    const resolved = path.isAbsolute(database)
      ? database
      : path.resolve(process.cwd(), 'prisma', database);
    return path.dirname(resolved);
  }
  return path.join(process.cwd(), 'data');
}

@Module({
  imports: [PrismaModule],
  controllers: [],
  providers: [
    TrpcService,
    TrpcRouter,
    CollectionService,
    XiaohongshuService,
    XhsSubscriptionService,
    XhsScheduledService,
    XhsBatchSubscriptionService,
    XhsEngagementService,
    {
      provide: XhsSubscriptionRuntime,
      inject: [PrismaService],
      useFactory: (db: PrismaService) => {
        const runtime = createLocalXhsSubscriptionRuntime();
        runtime.bindRiskStore(new XhsSourceRiskStore(db));
        runtime.bindLimitedRecoveryStore(new XhsLimitedRecoveryStore(db));
        bindXhsSourceTotalBudget(db, runtime);
        bindXhsFullHistoryRuntime(db, runtime);
        return runtime;
      },
    },
    {
      provide: XhsBrowserSource,
      useFactory: () =>
        new XhsBrowserSource({
          profileDir: path.join(resolveXhsDataDir(), 'xhs-browser-profile'),
        }),
    },
    {
      provide: XhsSourceRouter,
      inject: [XhsBrowserSource, XhsSubscriptionRuntime],
      useFactory: (
        browser: XhsBrowserSource,
        runtime: XhsSubscriptionRuntime,
      ) =>
        new XhsSourceRouter(
          browser,
          runtime,
          path.join(resolveXhsDataDir(), 'xhs-source-mode.json'),
        ),
    },
    { provide: XHS_SUBSCRIPTION_SOURCE, useExisting: XhsSourceRouter },
  ],
  exports: [
    TrpcService,
    TrpcRouter,
    XiaohongshuService,
    XhsSubscriptionService,
    XhsSubscriptionRuntime,
    XhsBrowserSource,
    XhsSourceRouter,
  ],
})
export class TrpcModule {}
