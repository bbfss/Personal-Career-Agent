# 骑手招聘客服 · 桌面端（Electron）

把 `web/` 的控制台打包成 Windows、macOS、Linux 桌面应用。界面和逻辑全部来自 `web/`，这里只放 Electron 外壳。

## 结构

| 文件 | 作用 |
| --- | --- |
| `main.ts` | 主进程：窗口、托盘、系统通知、未读角标、下载、外链、单实例 |
| `preload.ts` | 预加载脚本（sandbox），通过 `contextBridge` 暴露 `window.pcaDesktop` |
| `build/` | 应用与托盘图标，复用 `assets/logo.png` |
| `release/` | electron-builder 产物（已忽略） |

安全设置：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`。主进程只接受本应用页面发来的 IPC。

## 开发

在 `desktop/` 下运行以下命令。开发依赖需要 Node.js 22.12 或更新版本。

```bash
npm --prefix ../web install   # 首次
npm install
npm run dev                   # 同时启动 Vite（5173）和 Electron
```

开发模式加载 `http://localhost:5173`。`wait-on` 等待 Vite 就绪后启动 Electron。`/api` 由 Vite 代理到 `127.0.0.1:8787`。在仓库根目录启动后端：

```bash
.venv/bin/uvicorn core.server:app --port 8787
```

只看界面时，可用 `PCA_DEV_URL='http://localhost:5173/?mock=1' npm run dev` 启用 Vite 演示数据。

`npm start` 会先构建 web，再用打包模式启动 Electron，适合本地检查生产行为。

## 打包

```bash
npm run pack        # 只生成未打包的应用目录（release/mac-arm64/骑手招聘客服.app 等），用于快速验证
npm run dist:mac    # dmg
npm run dist:win    # nsis 安装包
npm run dist:linux  # AppImage + deb
npm run dist        # 当前系统的默认目标
```

每个打包命令都会先执行 `web` 的 `npm run build`，并把 `web/dist` 作为 `extraResources` 放进应用的 `resources/web`。

- 跨平台打包：最好在目标系统上打包。在 macOS 上打 Windows 包需要 Wine；签名 Windows 包时，需要在 Windows 或 CI 上完成。
- 签名与公证：当前没有配置。macOS 会做临时签名（ad-hoc），首次打开需要右键选择“打开”。正式分发时，需要设置 `CSC_LINK` / `CSC_KEY_PASSWORD` 和 Apple 公证所需的环境变量。
- 如需跳过 macOS 打包签名，可在 `npm run build` 后执行 `npx electron-builder --dir -c.mac.identity=null`。
- Linux deb 的 maintainer 是占位值 `PCA <noreply@pca.local>`，发布前请在 `package.json` 中改成真实信息。
- 图标：`build/icon.png` 复用 `assets/logo.png`（512×512）。macOS 的 icns 和 Windows 的 ico 由 electron-builder 自动生成。想要更清晰的效果，可以换成 1024×1024 的源图，并放入专门设计的 `icon.icns`、`icon.ico`。托盘图标是 logo 缩小后的彩色版，macOS 上没有用模板图（单色）。

## 服务器地址

服务器地址按以下顺序确定：

1. 应用内“设置 → 服务器地址”中保存的值（推荐，保存后重新加载）。
2. 构建 web 时的 `VITE_API_BASE`。
3. 桌面端默认值 `http://127.0.0.1:8787`，可以用环境变量 `PCA_API_BASE` 覆盖。开发模式默认为空，走 Vite 代理。

生产环境不会用 `file://` 加载页面。主进程会在 `127.0.0.1:47821` 开一个只供本机访问的静态服务来托管 `web/dist`，原因是：

- `file://` 页面的来源是 `null`，后端默认的 CORS 规则（`localhost` / `127.0.0.1` 任意端口）会拒绝它。改用 `http://127.0.0.1:47821` 后，无需修改后端配置。
- 端口固定，设置页保存在 localStorage 中的服务器地址就能在下次启动时保留。端口被占用时会依次尝试 47822–47831，此时设置会从空白开始。也可以用 `PCA_DESKTOP_PORT` 指定端口。

连接远程服务器时，需要在服务器上设置 `PCA_CORS_ORIGINS`，放行 `http://127.0.0.1:47821`。默认规则已经包含 127.0.0.1，所以一般不需要改动。

## 版本与更新

- 安装包版本来自 `package.json`，需与根目录 `VERSION` 一致。主进程通过启动参数把 `app.getVersion()` 传给预加载脚本，前端从 `window.pcaDesktop.appVersion` 读取。
- 界面左下角的更新图标把安装包版本与最新 GitHub Release 比较，「下载」会在系统浏览器里打开发布页，下载后覆盖安装。最新版本由在线的后端查询；没有支持更新功能的在线后端时显示「无法检查」。
- 网页随安装包发布，桌面端不检查网页构建。更新后端不会更新桌面端，反之亦然。

## 桌面能力

前端通过 `window.pcaDesktop` 判断是否运行在桌面端（`web/src/platform/desktop.ts`）。浏览器中没有这个对象，行为不变。

- **托盘**：托盘图标加菜单（显示窗口、退出）。关闭窗口时最小化到托盘，退出需要使用托盘菜单或 ⌘Q。
- **系统通知**：窗口不在前台时，收到骑手消息（`role=customer`）或新的转人工请求，会发出系统通知。点击通知会聚焦窗口，并跳到对应会话。
- **未读角标**：macOS Dock 和 Linux 使用 `app.setBadgeCount`。Windows 不支持角标，只在托盘提示中显示未读数，macOS 托盘标题也会显示未读数。
- **下载**：文件卡片和浏览器触发的 `<a download>` 都由 `will-download` 接管。Electron 打开系统保存对话框，默认定位到下载目录。
- **外部链接**：所有新窗口和跨站导航都通过 `shell.openExternal` 交给系统浏览器，应用内不会新开窗口。
- **单实例**：再次启动应用时会聚焦已有窗口。
