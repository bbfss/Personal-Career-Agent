// Electron 主进程：窗口、托盘、系统通知、未读角标、下载、外链、单实例。
// 生产环境把打包进来的 web/dist 挂在 127.0.0.1 的固定端口上加载：页面来源是 http://127.0.0.1:<端口>，
// 后端默认 CORS 规则即可放行；file:// 的来源是 "null"，会被拒绝。端口固定，设置页保存的服务器地址才能跨次启动保留。
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, session, shell, Tray, type IpcMainEvent } from "electron";
import { createReadStream, existsSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";

const LEGACY_APP_NAME = "骑手招聘客服";
const APP_NAME = "ServiceAgent";
const DEV = !app.isPackaged && process.argv.includes("--dev");
const DEV_URL = process.env.PCA_DEV_URL || "http://localhost:5173";
const PORT = Number(process.env.PCA_DESKTOP_PORT) || 47821;
// 设置页未填写服务器地址时的默认值；开发模式留空，走 Vite 的 /api 代理
const DEFAULT_API = process.env.PCA_API_BASE ?? (DEV ? "" : "http://127.0.0.1:8787");

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let appOrigin = "";
let unread = 0;

// ---------------------------------------------------------------- 单实例

// 改名为 ServiceAgent 时保留旧版 userData 目录，避免老用户丢失已保存的服务器连接与登录态。
const legacyUserData = path.join(app.getPath("appData"), LEGACY_APP_NAME);
const nextUserData = path.join(app.getPath("appData"), APP_NAME);
app.setName(APP_NAME);
if (existsSync(legacyUserData) && !existsSync(nextUserData)) {
  app.setPath("userData", legacyUserData);
}
if (process.platform === "win32") app.setAppUserModelId("com.pca.rider-console");

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showWindow());
  void app.whenReady().then(start).catch((err: Error) => {
    dialog.showErrorBox(APP_NAME, err.message);
    app.quit();
  });
}

// ---------------------------------------------------------------- 静态资源

const webRoot = () => (app.isPackaged ? path.join(process.resourcesPath, "web") : path.join(__dirname, "..", "..", "web", "dist"));
const resource = (name: string) => (app.isPackaged ? path.join(process.resourcesPath, name) : path.join(__dirname, "..", "build", name));

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
};

function serveStatic(dir: string): Promise<string> {
  const root = path.resolve(dir);
  if (!existsSync(path.join(root, "index.html"))) {
    return Promise.reject(new Error(`找不到已构建的网页：${root}`));
  }
  const server = http.createServer((req, res) => {
    let rel: string;
    try {
      rel = decodeURIComponent(new URL(req.url || "/", "http://x").pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const file = path.resolve(root, rel === "/" ? "index.html" : "." + rel);
    if (!file.startsWith(root + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    if (!existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: http:; connect-src 'self' https: http:; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
    });
    if (req.method === "HEAD") res.end();
    else createReadStream(file).on("error", () => res.destroy()).pipe(res);
  });
  return new Promise((resolve, reject) => {
    let port = PORT;
    server.on("error", (e: NodeJS.ErrnoException) => {
      // 端口被占用时往后顺延；换端口后本机保存的设置（按来源隔离）会从空白开始
      if (e.code === "EADDRINUSE" && port < PORT + 10) server.listen(++port, "127.0.0.1");
      else reject(e);
    });
    server.once("listening", () => resolve(`http://127.0.0.1:${port}`));
    server.listen(port, "127.0.0.1");
  });
}

// ---------------------------------------------------------------- 窗口

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

const isApp = (url: string) => {
  try {
    return new URL(url).origin === appOrigin;
  } catch {
    return false;
  }
};
const isWeb = (url: string) => /^https?:\/\//i.test(url);
const isDownload = (url: string) => isWeb(url) &&
  /^\/api\/(?:files\/.+|contacts\/[^/]+\/export|annotations\/export\.jsonl)$/.test(URL.parse(url)?.pathname ?? "");

function openOutside(url: string) {
  if (!win) return;
  if (isWeb(url) || /^(mailto|tel):/i.test(url)) {
    void shell.openExternal(url).catch((err) => console.error("打开外部链接失败", err));
  }
}

async function createWindow() {
  const url = DEV ? DEV_URL : await serveStatic(webRoot());
  if (DEV && (!isWeb(url) || !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname))) {
    throw new Error("开发服务器必须使用本机地址");
  }
  appOrigin = new URL(url).origin;

  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: APP_NAME,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#000000" : "#fafafa",
    icon: resource("icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      additionalArguments: [`--pca-api-base=${DEFAULT_API}`, `--pca-app-version=${app.getVersion()}`],
    },
  });
  win.once("ready-to-show", () => win?.show());

  // 关闭窗口时最小化到托盘；托盘菜单或系统退出才真正退出
  win.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    win?.hide();
  });

  // 新窗口一律不在应用内打开：外部链接交给系统浏览器，文件链接走下载
  win.webContents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, target) => {
    if (isApp(target)) return;
    e.preventDefault();
    openOutside(target);
  });
  win.webContents.on("will-redirect", (e) => {
    if (!e.isMainFrame || isApp(e.url)) return;
    e.preventDefault();
    openOutside(e.url);
  });
  win.webContents.on("will-attach-webview", (e) => e.preventDefault());

  await win.loadURL(url);
}

// ---------------------------------------------------------------- 下载

const pendingNames = new Map<string, string>();
function setupDownloads() {
  session.defaultSession.on("will-download", (_e, item) => {
    const requestedUrl = item.getURLChain()[0] ?? item.getURL();
    const name = pendingNames.get(requestedUrl) || item.getFilename();
    pendingNames.delete(requestedUrl);
    // 弹出系统“另存为”，默认放在下载目录
    item.setSaveDialogOptions({ title: "保存文件", defaultPath: path.join(app.getPath("downloads"), name) });
    item.once("done", (_ev, state) => {
      if (state === "completed" && Notification.isSupported())
        new Notification({ title: "下载完成", body: path.basename(item.getSavePath()) }).show();
    });
  });
}

// ---------------------------------------------------------------- 托盘、角标、通知

function trayImage() {
  const img = nativeImage.createFromPath(resource("tray.png"));
  return img.isEmpty() ? nativeImage.createFromPath(resource("icon.png")).resize({ width: 16, height: 16 }) : img;
}

function setupTray() {
  tray = new Tray(trayImage());
  tray.setToolTip(APP_NAME);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "显示窗口", click: showWindow },
      { type: "separator" },
      { label: "退出", click: () => ((quitting = true), app.quit()) },
    ]),
  );
  // macOS 点击托盘图标弹出菜单；Windows / Linux 单击直接显示窗口
  if (process.platform !== "darwin") tray.on("click", showWindow);
}

function setBadge(n: number) {
  unread = n;
  // macOS Dock 与 Linux（Unity 等）支持；Windows 不支持时返回 false，跳过
  try {
    app.setBadgeCount(n);
  } catch {
    /* 不支持 */
  }
  tray?.setToolTip(n ? `${APP_NAME} · ${n} 条未读` : APP_NAME);
  if (process.platform === "darwin") tray?.setTitle(n ? String(n) : "");
}

const live = new Set<Notification>(); // 持有引用，避免点击前被回收（Windows 上的已知问题）
function notify({ title, body, contactId, device }: { title: string; body: string; contactId?: string; device?: string }) {
  if (win?.isFocused() || !Notification.isSupported()) return;
  const n = new Notification({ title, body, silent: false });
  live.add(n);
  const drop = () => live.delete(n);
  n.on("click", () => {
    drop();
    showWindow();
    if (contactId) win?.webContents.send("pca:open", device ? { device, id: contactId } : contactId);
  });
  n.on("close", drop);
  n.show();
}

// 只接受本应用页面发来的 IPC
const trusted = (e: IpcMainEvent) =>
  e.sender === win?.webContents && e.senderFrame === e.sender.mainFrame && isApp(e.senderFrame.url);

function setupIpc() {
  ipcMain.on("pca:notify", (e, p: { title?: unknown; body?: unknown; contactId?: unknown; device?: unknown }) => {
    if (!trusted(e)) return;
    notify({
      title: String(p?.title ?? APP_NAME).slice(0, 120),
      body: String(p?.body ?? "").slice(0, 300),
      contactId: p?.contactId ? String(p.contactId) : undefined,
      device: p?.device ? String(p.device).slice(0, 128) : undefined,
    });
  });
  ipcMain.on("pca:badge", (e, n: unknown) => {
    if (!trusted(e)) return;
    const c = Math.max(0, Math.floor(Number(n) || 0));
    if (c !== unread) setBadge(c);
  });
  ipcMain.on("pca:download", (e, p: { url?: unknown; filename?: unknown }) => {
    if (!trusted(e) || !win) return;
    const url = String(p?.url ?? "");
    if (!isDownload(url)) return;
    if (p?.filename) pendingNames.set(url, path.win32.basename(String(p.filename)));
    win.webContents.downloadURL(url);
  });
}

// ---------------------------------------------------------------- 生命周期

async function start() {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  setupIpc();
  setupDownloads();
  setupTray();
  await createWindow();
}

app.on("before-quit", () => (quitting = true));
app.on("activate", () => showWindow()); // macOS 点 Dock 图标
app.on("window-all-closed", () => {
  // 窗口只会隐藏不会关闭；走到这里说明正在退出
  if (process.platform !== "darwin" || quitting) app.quit();
});
