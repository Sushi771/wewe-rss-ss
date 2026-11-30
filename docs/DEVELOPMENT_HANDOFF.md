# WeWe-RSS 开发交接摘要

> 更新时间：2026-11-30  
> 当前分支：`fix/clean-subscription-collection`  
> 执行总表：见根目录 [PLAN_A_CLEANUP.md](../PLAN_A_CLEANUP.md)

## 当前架构与保留能力

1. **微信公众号订阅与单篇下载（Wechat2RSS）**
   - 依赖本地运行的 Wechat2RSS 实例（默认 `127.0.0.1:18080`，数据目录 `.wechat2rss-data/`）。
   - 核心通道与闸门：`apps/server/src/collection/providers/wechat2rss.ts`、`apps/server/src/collection/wechat2rss-source-gate.ts`（已解除永久死锁，启动自动恢复陈旧 `pending` / 过期冷却）。
   - 账号管理与扫码登录：`apps/server/src/wechat2rss-account.ts`、前端 `/dash/accounts`。

2. **小红书博主订阅与笔记采集**
   - 核心运行时与服务：`apps/server/src/collection/xhs-subscription-runtime.ts`、`xhs-subscription.service.ts`、`xhs-session-vault.ts`、`xhs-source-risk-store.ts`、`xhs-whole-creator.service.ts`、`xhs-engagement.service.ts`、`redbook-client.ts`。
   - 前端页面：`/dash/xiaohongshu`（支持覆盖写入会话 Cookie、自动清除旧风控阻塞、刷新博主与批量导出）。

3. **本地媒体存储、轻量冷备与 Obsidian 离线导出**
   - 媒体落盘：`apps/server/src/collection/local-media-store.ts`，图片存放在 `apps/server/data/media/{wechat|xhs}/`，后端通过 `/media/` 提供静态服务；SQLite（`apps/server/data/wewe-rss.db`）已通过 `apps/server/scripts/migrate-base64-media.cjs` 完成去 Base64 瘦身（约 13.5 MB）。
   - 每日冷备：`apps/server/src/collection/daily-sqlite-backup.ts`（每日至多 1 份，自动保留最近 7 份于 `apps/server/data/backups/`）。
   - 本地 / Obsidian / ZIP 导出：`apps/server/src/article-download.controller.ts`、`offline-export.controller.ts`、`article-local-save.ts`、`article-export.ts`、`xhs-cached-local-export.ts`。

## 已清理的历史遗留（方案 A 阶段 3）

- 清理根目录残留日志/临时目录/便携构建包、`output/` 临时演练目录及 `.local-releases/` 历史发布副本。
- 清理 `scripts/local-release/` 过度设计发布与校验脚本（仅保留运行期需要的 `project-writer-gate.cjs` 与 `guarded-prisma.cjs`）。
- 移除不再使用的 WeRead 抓取/登录/续期、公开合集（`public-album`）、浏览器扩展接收任务（`browser-task` / `extensions/`）、未注册的旧 `XHS_SOURCE` 死路径、不可达旧维护模块及对应冗余围栏测试与过时交接文档。

## 构建与常用文档

- 服务端构建：`pnpm build:server`
- 前端构建：`pnpm build:web`
- 相关文档：[WECHAT2RSS_LOCAL_SETUP.md](./WECHAT2RSS_LOCAL_SETUP.md)、[XIAOHONGSHU_INTEGRATION.md](./XIAOHONGSHU_INTEGRATION.md)、[OFFLINE_ARTICLE_LAYOUT.md](./OFFLINE_ARTICLE_LAYOUT.md)、[PRIVATE_ONLINE_DEPLOYMENT.md](./PRIVATE_ONLINE_DEPLOYMENT.md)
