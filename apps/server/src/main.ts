import { projectWriterGate } from './collection/project-writer-boundary';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { TrpcRouter } from '@server/trpc/trpc.router';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from './prisma/prisma.service';
import { json, urlencoded } from 'express';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ConfigurationType } from './configuration';
import { join } from 'path';
import { mkdirSync, readFileSync } from 'fs';
import { assertPrivateConfig, privateAccessGuard } from './private-access';
import { isLoopbackAddress } from './local-request-guard';
import { resolveMediaRoot } from './collection/local-media-store';
import {
  startSnapshotsAfterStartupAudit,
  startupAuditHttpGuard,
} from './startup-audit';
import { recoveryHoldHttp } from './recovery-hold-http';
import {
  startDailySqliteBackup,
  stopDailySqliteBackup,
} from './collection/daily-sqlite-backup';
import { defaultWechat2RssSourceGate } from './collection/wechat2rss-source-gate';

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  try {
    stopDailySqliteBackup();
  } catch {
    // Best-effort cleanup before exiting.
  }
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 500).unref();
});

const packageJson = JSON.parse(
  readFileSync(join(process.cwd(), 'package.json'), 'utf-8'),
);

const appVersion = packageJson.version;
console.log('appVersion: v' + appVersion);

async function bootstrap() {
  assertPrivateConfig();
  projectWriterGate().writerForUrl(
    process.env.DATABASE_URL,
    join(process.cwd(), 'prisma'),
  ); // Before Nest can initialize DB or schedules.
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const configService = app.get(ConfigService);

  const { host, isProd, port } =
    configService.get<ConfigurationType['server']>('server')!;

  app.use(privateAccessGuard);
  app.use(async (req, res, next) => {
    if (req.path !== '/_local/update-health') return next();
    const update = (globalThis as any)[
      Symbol.for('wewe.installed-startup-gate.v1')
    ];
    if (!update) return next();
    if (req.method !== 'GET' || !isLoopbackAddress(req.socket.remoteAddress))
      return res.status(403).end();
    res.setHeader('Cache-Control', 'no-store');
    try {
      await app.get(PrismaService).feed.count();
      return res.json(update.health(true));
    } catch {
      return res.status(503).json({ ready: false });
    }
  });
  app.use(recoveryHoldHttp);
  app.use(startupAuditHttpGuard);
  if (process.env.WEWE_ACCEPTANCE_MODE === '1')
    app.use((req, res, next) => {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'self'",
      );
      if (req.path === '/proxy/image' || req.query.update)
        return res.status(409).send('隔离测试：在线取文图片及普通更新尚未接通');
      next();
    });
  app.use(json({ limit: '10mb' }));
  app.use(urlencoded({ extended: true, limit: '10mb' }));

  app.useStaticAssets(join(process.cwd(), 'client', 'assets'), {
    prefix: '/dash/assets/',
  });
  const mediaRoot = resolveMediaRoot();
  mkdirSync(mediaRoot, { recursive: true });
  app.useStaticAssets(mediaRoot, {
    prefix: '/media/',
    maxAge: '365d',
    immutable: true,
  });
  app.setBaseViewsDir(join(process.cwd(), 'client'));
  // Register hbs directly so esbuild bundles it and avoids slow lazy node_modules loading on first /dash request.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const hbs = require('hbs');
  app.engine('hbs', hbs.__express);
  app.setViewEngine('hbs');
  app.disable('view cache');

  if (isProd) {
    app.enable('trust proxy');
  }

  const configuredOrigin = process.env.SERVER_ORIGIN_URL?.replace(/\/$/, '');
  app.enableCors({
    origin: configuredOrigin ? [configuredOrigin] : !isProd,
    exposedHeaders: ['authorization'],
  });

  const trpc = app.get(TrpcRouter);
  trpc.applyMiddleware(app);

  await app.listen(port, host);
  let closed = false;
  app.getHttpServer().once('close', () => {
    closed = true;
    stopDailySqliteBackup();
  });
  process.once('exit', stopDailySqliteBackup);
  console.log(`Server is running at http://${host}:${port}`);

  // Run non-blocking startup housekeeping after HTTP is ready so desktop launch stays instant.
  void defaultWechat2RssSourceGate()
    .recoverOnStartup()
    .then((recovered) => {
      if (recovered) {
        console.log(
          '[Wechat2RssSourceGate] Recovered stale pending/cooldown state to idle on startup',
        );
      }
    })
    .catch((err) => {
      console.warn(
        '[Wechat2RssSourceGate] Startup recovery skipped:',
        (err as Error)?.message,
      );
    });

  await startSnapshotsAfterStartupAudit(async () => {
    if (!closed) startDailySqliteBackup();
  });
}
if (process.env.WEWE_WARMUP_ONLY !== '1') {
  bootstrap();
}
