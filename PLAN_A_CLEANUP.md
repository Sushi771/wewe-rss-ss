# WeWe-RSS 方案 A：拆雷止血与遗留代码清理计划

> 创建时间：2026-11-29  
> 目标：保留现有 14 个公众号（2245 篇）和 3 个小红书博主（322 篇）全部数据，解除永久死锁、给 1.1 GB 数据库瘦身、清除过度工程化遗留代码，回归标准本地构建与运行。

---

## 一、当前现场状态（接手必读）

1. **服务进程**
   - `127.0.0.1:18080`（付费 Wechat2RSS，`.wechat2rss-data/res.db`）：**正常运行中**，不要动。
   - `127.0.0.1:4000`（旧 `.local-releases/2026-11-19...` 进程 PID 30144）：**已安全停止**。
2. **数据保护**
   - 现有数据库已冷备至：`apps/server/data/wewe-rss.db.pre-cleanup-20261129.bak`（1.10 GB）。
   - 当前 `apps/server/data/wewe-rss.db` 体积 **1.10 GB**（其中 `articles.content_html` 占 974.1 MB，`xhs_notes.content_html` 占 115.5 MB，全是 Base64 内联图片）；`apps/server/data/backups` 占 **8.63 GB**（73 个文件）。
3. **Git 基线（关键！）**
   - 实际运行的 2026-11-19 发布包对应的源码提交是 **`d0ed5ed8bdfe7ab33a72377635c164b3e23f4f58`**（比旧分支 HEAD 新 8.9 万行、含最新 2 个 Prisma 迁移，且已删除 `mp2rss.ts`）。
   - 旧脏改动已暂存至 `git stash`（`backup-dirty-20261129`）。
   - 切分支前需先移除 2 个同名未跟踪旧文件：`scripts/local-release/normal-start-claim-rebind.cjs`、`scripts/local-release/preserving-process-family.cjs`，再执行：
     `git checkout -b fix/clean-subscription-collection d0ed5ed8bdfe7ab33a72377635c164b3e23f4f58`

---

## 二、已查明的 4 个核心卡点

1. **公众号永久死锁**：`wewe-rss.db` 中 `Wechat2RssSourceGate` 表锁死在 `state='pending'`；`apps/server/src/collection/wechat2rss-source-gate.ts` 无超时恢复、无启动解锁、无手动重置。
2. **小红书永久死锁**：`wewe-rss.db` 中 `xhs_source_risk` 表锁死在 `state='blocked', code='XHS_SOURCE_AUTHENTICATION_BLOCKED'`；`xhs-source-risk-store.ts` 与 `xhs-subscription-runtime.ts`（`connectSession`）全库无解锁逻辑，重贴 Cookie 也不清零；`xhs-session-vault.ts` 在 `session.dpapi` 已存在时直接 `throw 'exists'`；单篇解析/媒体异常触发 `HISTORY_REVIEW_REQUIRED` / `MEDIA_REVIEW_REQUIRED` 拖停全局。
3. **SQLite Base64 撑爆与 503 停写**：单库 1.1 GB + 写前备份导致 `backups/` 达 8.63 GB，`/startup-status` 报警剩余空间 0.01 天，触线即触发 `startup-audit.ts` 全局 503 禁写。
4. **发布套壳与代码极度臃肿**：`.local-releases` 堆了 50+ 副本，`apps/server/src/collection/` 有 130+ 文件（其中 45+ 个 `xhs-*` 围栏文件），根目录充斥大量 `output-*.private.log`、临时目录和 409 MB 旧便携压缩包。

---

## 三、分阶段执行清单（可按阶段分窗口推进）

### 阶段 1：切干净分支 + 解除双端永久死锁（优先恢复可用）
- [x] 移除撞名未跟踪文件并从 `d0ed5ed8` 创建分支 `fix/clean-subscription-collection`。
- [x] 改造 `apps/server/src/collection/wechat2rss-source-gate.ts`：
  - 进程启动时 / 超过 60 秒未完成的 `pending` 自动重置回 `idle`；
  - 401/403/429 仅做有限冷却或提供明确重置入口，不再永久封死通道。
- [x] 改造小红书风控与登录态：
  - `apps/server/src/collection/xhs-session-vault.ts`：允许直接覆盖写入 `session.dpapi`（无需先手动 disconnect）；
  - `apps/server/src/collection/xhs-source-risk-store.ts`：新增 `clear()` / `reset()` 方法，并提供手动重置与超时恢复；
  - `apps/server/src/collection/xhs-subscription-runtime.ts`：在 `connectSession` / `restoreSession` 成功后自动清空 `xhs_source_risk` 与 `restore-policy.json` 的 `needsReconnect`；
  - 单篇笔记解析或媒体失败时记录单篇失败并跳过继续，不再锁死全账号或全局。
- [x] 解锁现库 `wewe-rss.db` 中卡死的 `Wechat2RssSourceGate`（→ `idle`）与 `xhs_source_risk`（→ `clear`），验证单步拉取。
  - 实测记录（2026-11-30）：`Wechat2RssSourceGate` 已解锁回 `idle`，通过 `127.0.0.1:18080` 验证 `checkAccountStatus()` 可用并成功单步拉取「妈妈部落畅聊阁」62 篇文章，结束后闸门正常回落 `idle`；`xhs_source_risk` 已清零回 `clear`，`restoreSession()` 自动清除 `restore-policy.json` 的 `needsReconnect` 并成功放行单步上游请求（确认 11/19 旧 Cookie 已过期，触发 5 分钟有限冷却而非永久死锁，验证后已重新重置为 `clear` / `needsReconnect: false`，后续贴新 Cookie 可直接覆盖并拉取）；`prisma generate` 与 `pnpm build:server` 零报错。

### 阶段 2：图片去 Base64 落盘 + 数据库瘦身 + 精简备份
- [x] 将新采集的公众号/小红书图片落盘到 `apps/server/data/media/{wechat|xhs}/...`，后端暴露本地媒体静态路由，正文 HTML 仅保存相对路径，导出到 Obsidian 时直接复用本地图片文件。
- [x] 编写一次性迁移脚本：把 `articles.content_html`（974 MB）与 `xhs_notes.content_html`（115 MB）中的 `data:image/...;base64,...` 剥离为本地文件并回写路径，执行 `VACUUM` 将 `wewe-rss.db` 压缩至 ~20–50 MB。
- [x] 禁用高频写前全量备份与激进的 `space-budget-exceeded` 503 封锁，改为轻量每日定时冷备（保留最近 7 份）；清理 `apps/server/data/backups` 冗余旧副本（8.63 GB）。
  - 实测记录（2026-11-30）：新增 `apps/server/src/collection/local-media-store.ts` 与 `/media/` 静态路由，公众号与小红书采集写库与导出链路全部切为本地文件存储；运行 `apps/server/scripts/migrate-base64-media.cjs` 迁移完成并执行 `VACUUM`（耗时 0.61s），`feeds`（14）、`articles`（2245，含正文 850，全文检索索引 1841）、`xhs_creators`（3）、`xhs_notes`（322，含正文 187）全部零丢失，共剥离 4227 处 Base64 引用为 3276 个去重本地文件（公众号 2547 个 / 604.76 MB，小红书 729 个 / 86.57 MB），`wewe-rss.db` 由 **1,100.93 MB** 压缩至 **13.50 MB**，`PRAGMA integrity_check` 为 `ok`；实测迁移后公众号（9 图）与小红书（4 图）离线/Obsidian 导出零网络请求正确带上本地图片；新增 `daily-sqlite-backup.ts` 改为每日至多 1 份冷备（自动保留最近 7 份，当日复用不重复拷贝），解除 `space-budget-exceeded` 的 503 禁写；清空 `apps/server/data/backups` 原有 8.63 GB 冗余旧备份并生成当日冷备 `daily-2026-11-30.db`（13.50 MB），完整保留安全底牌 `apps/server/data/wewe-rss.db.pre-cleanup-20261129.bak`（1,100.93 MB）；`pnpm build:server` 与 `pnpm build:web` 均零报错。

### 阶段 3：清理历史遗留代码与仓库垃圾
- [x] 清理根目录垃圾与大体积旧物：`output-*.private.log`、`recent_files*.txt`、`%SystemDrive%/`、`a053-preserved-sogou-20261030/`、`portable-build/`、`WeWe-RSS-Portable-v2.6.1.zip`（409 MB）、`output/` 中临时演练文件。
- [x] 清理 `.local-releases/` 中 50+ 历史发布副本与 `scripts/local-release/` 过度设计的发布校验脚本。
- [x] 清理后端死代码：移除不再使用的 WeRead 抓取/搜狗/公开合集（`public-album`）/浏览器扩展任务/未注册的旧 `XHS_SOURCE` 死路径、冗余的围栏测试（`*.spec.ts` / `scripts/*.test.cjs` 仅保留核心回归测试），并精简过时的 `docs/` 交接文档。
- [x] 确认 `pnpm build:server` 与 `pnpm build:web` 零报错。
  - 实测记录（2026-11-30）：清理根目录 28 个日志与 `recent_*files*.txt`、`%SystemDrive%/`、`a053-preserved-sogou-20261030/`（43.3 MB）、`portable-build/`（357.6 MB）、`WeWe-RSS-Portable-v2.6.1.zip`（390.8 MB）、`output/` 与 `apps/output/`（15.44 GB）、`.local-releases/` 全部 281 个历史发布副本（27.46 GB，并执行 `git worktree prune`），合计释放磁盘空间约 **43.6 GB**（C 盘可用空间由 25.78 GB 增至 69.40 GB）；`scripts/local-release/` 移除 138 个过度设计发布/校验脚本，仅保留运行期依赖的 `project-writer-gate.cjs` 与 `guarded-prisma.cjs`；移除后端 `src/weread/`、`owner-*`、`weread-*`、`public-album`、`browser-task*`、`browser-article-tasks`、`article-manual-dom`、`browser-dom-adapter`、未注册旧 `XHS_SOURCE` 死路径、不可达旧维护/快照模块、前端对应死页面（`OwnerVerificationNotice` / `legacy-accounts` / `public-albums` / `prototypes/`）及 `extensions/`，精简 `scripts/`、`apps/server/scripts/`、冗余围栏测试（仅保留 29 个后端核心单测与 8 个核心脚本测试）和 `docs/`（由 216 份精简为 7 份有效文档）；完整保留 Wechat2RSS、小红书采集、本地/Obsidian 导出、全部数据库表及前端可用页面；`pnpm build:server` 与 `pnpm build:web` 均零报错通过。

### 阶段 4：标准启动脚本 + 端到端实测验证
- [x] 将 `启动WeWe-RSS.bat` 改为标准直接启动（检查 Docker/18080 Wechat2RSS → 启动当前构建的 `apps/server/dist/apps/server/src/main.js` 监听 `127.0.0.1:4000` → 打开浏览器），彻底告别 `.local-releases` 套壳。
- [x] 实测验证：
  1. 公众号增量同步（走 `127.0.0.1:18080` Wechat2RSS）与本地/Obsidian 导出（含图片）；
  2. 小红书贴新 Cookie 自动解锁、拉取博主笔记列表与图文、导出本地 Markdown + 图片；
  3. 重启服务后无死锁、无 503、数据库体积稳定。
- [x] 一切稳定后，提醒用户可手动删除 `apps/server/data/wewe-rss.db.pre-cleanup-20261129.bak` 释放 1.1 GB 空间。
  - 实测记录（2026-11-30）：
    - 改写 `启动WeWe-RSS.bat` 直接检查 `127.0.0.1:18080`（未响应时尝试 `docker compose -f docker-compose.wechat2rss.yml up -d`）并启动 `apps/server/dist/apps/server/src/main.js` 监听 `127.0.0.1:4000` 后打开 `http://127.0.0.1:4000/dash`；修复脱离 `.local-releases` 后的 3 处启动卡点：`scripts/local-release/project-writer-gate.cjs` 自动清理已退出旧进程残留的 `.project-writer-*.json` 锁文件、`package.json` 的 `build:server` / `build:web` 先行构建 `@wewe-rss/shared`、`apps/server/src/configuration.ts` 与启动脚本将相对 SQLite `DATABASE_URL` 规范为绝对路径（恢复小红书 DPAPI 会话库持久化与媒体安全闸门）。
    - `/startup-status` 返回 `200 OK`（`status: "ready"`、`writesAllowed: true`、`periodicBackup.status: "ready"`、`normalCopies: 1 / maxCopies: 7`），无 503、无空间告警；`/dash`、`/media/wechat/...`、`/media/xhs/...` 均返回 `200 OK`。
    - 公众号实测：`127.0.0.1:18080` Wechat2RSS 状态 `AVAILABLE`，`feed.refreshArticles` 同步「小笼包和生煎包的后花园」读取 60 篇缓存后 `Wechat2RssSourceGate` 保持 `idle`；后台缓存同步新增 2 篇新文（总计 2247 篇）；导出今日文章《说说CMO和小升初》至 Obsidian 生成 Markdown 与 7 张本地图片（`missingImageCount: 0`）；导出已迁移文章《819人获奖！2026年化学竞赛上海赛区一二三等奖获奖详细名单来了》`mediaComplete: true`（39 张本地图片指向 `/media/wechat/...`）。
    - 小红书实测：验证 11/13 旧 Cookie 已过期（触发有限冷却而非永久死锁）；注入新 Cookie（`connectSession`）自动覆盖 `session.dpapi` 并清零 `xhs_source_risk` 与 `needsReconnect`；清理 11/10 遗留的 2 条卡死围栏记录（旧 `blocked` 任务残留的 `sourceActive` 与 `xhs:dispatch-pending:unknown:...` 孤立标记）后，`resolveSubscription` 正常解析「上海学而优教育」，刷新「Teacher Strong聊英语」新增 2 篇笔记（总计 324 篇），实测抓取并导出新笔记《练英语写作的大忌：背模板+狂抄范文》至 Obsidian（Markdown + 90 KB 本地 `.webp` 图 + 互动快照），同步验证 `xiaohongshu.export` ZIP 导出完整含 3 张本地附件图；全库 `articles` 与 `xhs_notes` 均为 `0` 条 Base64 内联图片。
    - 服务重启验证：强杀 `127.0.0.1:4000` 进程后重新运行 `启动WeWe-RSS.bat`，自动回收旧进程锁文件并拉起新实例，重启后 `/startup-status` `200 ready`、`Wechat2RssSourceGate=idle`、`xhs_source_risk=clear`、小红书 DPAPI 会话自动恢复、`wewe-rss.db` 体积稳定在 **13.65 MB**、`PRAGMA quick_check` 为 `ok`。
