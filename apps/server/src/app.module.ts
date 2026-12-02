import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { TrpcModule } from '@server/trpc/trpc.module';
import { ConfigModule, ConfigService } from '@nestjs/config';
import configuration, { ConfigurationType } from './configuration';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ScheduleModule } from '@nestjs/schedule';
import { FeedsModule } from './feeds/feeds.module';
import { PrivateAccessController } from './private-access.controller';
import { OfflineExportController } from './offline-export.controller';
import { ArticleDownloadController } from './article-download.controller';
import { PrismaModule } from './prisma/prisma.module';

@Module({
  imports: [
    PrismaModule,
    TrpcModule,
    FeedsModule,
    ScheduleModule.forRoot(),
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env'],
      load: [configuration],
    }),
    ThrottlerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory(config: ConfigService) {
        const throttler =
          config.get<ConfigurationType['throttler']>('throttler');
        return [
          {
            ttl: 60_000,
            limit: throttler?.maxRequestPerMinute || 60,
            skipIf: (context) => {
              const req = context.switchToHttp().getRequest();
              const pathname: string = req?.path || '';
              return (
                pathname === '/favicon.ico' ||
                pathname === '/robots.txt' ||
                pathname.startsWith('/dash')
              );
            },
          },
        ];
      },
    }),
  ],
  controllers: [
    AppController,
    PrivateAccessController,
    OfflineExportController,
    ArticleDownloadController,
  ],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
