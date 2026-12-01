<div align="center">
<img src="https://raw.githubusercontent.com/cooderl/wewe-rss/main/assets/logo.png" width="80" alt="WeWe RSS"/>

# WeWe RSS (公众号 + 小红书本地订阅与采集版)

基于 [WeWe RSS](https://github.com/cooderl/wewe-rss) 深度定制的本地内容订阅与归档工具，支持 **微信公众号（Wechat2RSS）** 与 **小红书博主** 双渠道订阅、增量采集、本地图片落盘与 Obsidian / Markdown 批量导出。

</div>

## ✨ 核心功能

* **微信公众号订阅与同步**：对接本地运行的 `Wechat2RSS`（默认 `http://127.0.0.1:18080`），支持增量拉取、分组管理、关键词与日期筛选、原文直跳以及标准 `.rss` / `.atom` / `.json` / OPML 订阅输出。
* **小红书博主订阅与采集**：支持博主主页/笔记链接订阅、Cookie 安全本地加密保存（Windows DPAPI）、单击直开小红书原文、图文笔记采集与互动指标筛选排序。
* **本地媒体存储与 Obsidian 导出**：图片直接落盘到 `apps/server/data/media/`，SQLite 仅保存轻量正文与相对路径索引；支持一键批量导出为 `Markdown + 本地相对图片` 到本地目录或 Obsidian Vault，同时兼容 ZIP 打包导出。
* **轻量化运维**：内置可恢复熔断门禁（不再因单次超时/风控永久死锁）、每日轻量冷备（自动轮转保留最近 7 份）与一键本地启动脚本。

## 🚀 本地快速开始

### 1. 环境准备
* Node.js `>= 20.9`、`pnpm >= 8.6`
* （公众号源）Docker 运行本地 `Wechat2RSS`：复制 `.env.wechat2rss.example` 为 `.env.wechat2rss` 并填写授权信息，然后启动：
  ```bash
  docker compose -f docker-compose.wechat2rss.yml up -d
  ```

### 2. 配置环境变量
复制示例配置并在本机填写私有参数（`.env` / `.env.local` 均已加入 `.gitignore`，不会提交到仓库）：
```bash
cp apps/server/.env.local.example apps/server/.env.local
cp apps/web/.env.local.example apps/web/.env
```

常用配置项（`apps/server/.env` 或 `.env.local`）：
| 变量名 | 说明 |
| --- | --- |
| `DATABASE_URL` | SQLite 路径，例如 `file:../data/wewe-rss.db` |
| `DATABASE_TYPE` | 填写 `sqlite` |
| `PORT` / `HOST` | 服务监听端口与地址，默认 `4000` / `127.0.0.1` |
| `WECHAT2RSS_BASE_URL` | 本地 Wechat2RSS 地址，默认 `http://127.0.0.1:18080` |
| `WECHAT2RSS_TOKEN` | Wechat2RSS 接口 Token |
| `OBSIDIAN_PATH` | 本地 Obsidian / Markdown 默认保存目录 |
| `XHS_SUBSCRIPTION_LIVE_ENABLED` | 设为 `1` 启用小红书本机采集 |

### 3. 一键安装桌面端（推荐 · 类似微信的桌面启动方式）
Windows 下直接双击根目录的 **`一键安装WeWe-RSS.bat`**（或执行 `pnpm desktop:install`），会自动完成：
1. 构建前后端及单文件加速包（`apps/server/dist/server.bundle.cjs`）并预热 Node 字节码缓存；
2. 编译原生无黑框桌面启动器（`.desktop-runtime/WeWe-RSS.exe`）；
3. 自动在 **桌面** 与 **开始菜单** 创建带专属图标的 **`WeWe-RSS`** 快捷方式并立即启动。

之后每次直接双击桌面图标 **`WeWe-RSS`** 即可秒开：
* **独立桌面窗口**（无浏览器地址栏与黑框命令行窗口）
* **系统托盘常驻**（关闭窗口后服务保持后台运行，再次双击桌面图标或点击托盘图标瞬间唤起；右键托盘可打开公众号/小红书管理、重启服务、查看日志或彻底退出）
* 如需移除桌面快捷方式，双击 `卸载WeWe-RSS桌面快捷方式.bat` 即可（不会删除本地数据库、图片和配置）

管理页面地址：
* 公众号管理：`http://127.0.0.1:4000/dash/feeds`
* 小红书管理：`http://127.0.0.1:4000/dash/xiaohongshu`

### 4. 手动构建与启动（可选）
```bash
pnpm install
pnpm build:server
pnpm build:web
```
也可直接双击根目录的 `启动WeWe-RSS.bat` 启动本地服务（已安装桌面端时会自动秒开桌面应用）。

## 📚 文档

* [变更记录](docs/CHANGELOG.md)

## 📄 License

[MIT](LICENSE)
