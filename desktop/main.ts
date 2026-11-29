// Electron 主进程：内置 Python 宿主托管（agent 客服服务端 / remote 纯遥控端）、
// 角色切换、客服服务端关窗确认弹窗、优雅停服（stdin + 进程组兜底）、托盘、通知、下载与单实例。
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  powerMonitor,
  powerSaveBlocker,
  session,
  shell,
  Tray,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import { copyFileSync, cpSync, createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import type { CloseBehavior, DesktopHostState, DesktopRole } from "./preload";

const LEGACY_APP_NAME = "骑手招聘客服";
const APP_NAME = "ServiceAgent";
const DEV = !app.isPackaged && process.argv.includes("--dev");
const DEV_URL = process.env.PCA_DEV_URL || "http://localhost:5173";
const PORT = Number(process.env.PCA_DESKTOP_PORT) || 47821;
const DEFAULT_HOST_PORT = Number(process.env.PCA_HOST_PORT) || 8787;

// ---------------------------------------------------------------- 单实例 & 用户数据目录

const legacyUserData = path.join(app.getPath("appData"), LEGACY_APP_NAME);
const nextUserData = path.join(app.getPath("appData"), APP_NAME);
app.setName(APP_NAME);
if (existsSync(legacyUserData) && !existsSync(nextUserData)) {
  app.setPath("userData", legacyUserData);
}
if (process.platform === "win32") app.setAppUserModelId("com.pca.rider-console");

// ---------------------------------------------------------------- 桌面配置

interface DesktopConfig {
  role: DesktopRole | null; // null = 首次启动，等待老板在登录界面明确选择角色
  closeBehavior: CloseBehavior; // 仅在 agent（客服服务端）模式下生效
  port: number;
  legacyDataDir?: string | null;
}

const configPath = () => path.join(app.getPath("userData"), "desktop-config.json");

function loadConfig(): DesktopConfig {
  try {
    if (existsSync(configPath())) {
      const raw = JSON.parse(readFileSync(configPath(), "utf8")) as Partial<DesktopConfig>;
      return {
        role: raw.role === "agent" || raw.role === "remote" ? raw.role : null,
        closeBehavior:
          raw.closeBehavior === "minimize" || raw.closeBehavior === "quit" || raw.closeBehavior === "ask"
            ? raw.closeBehavior
            : "ask",
        port: typeof raw.port === "number" && raw.port > 0 && raw.port < 65536 ? raw.port : DEFAULT_HOST_PORT,
        legacyDataDir: typeof raw.legacyDataDir === "string" && raw.legacyDataDir ? raw.legacyDataDir : null,
      };
    }
  } catch (err) {
    console.error("读取桌面端配置失败，使用默认值", err);
  }
  return { role: null, closeBehavior: "ask", port: DEFAULT_HOST_PORT, legacyDataDir: null };
}

function saveConfig(next: DesktopConfig) {
  const target = configPath();
  mkdirSync(path.dirname(target), { recursive: true });
  const tmp = target + ".tmp";
  writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  renameSync(tmp, target);
}

// ---------------------------------------------------------------- 全局状态

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let quitDone = false;
let quitInFlight: Promise<void> | null = null;
let appOrigin = "";
let unread = 0;

let config: DesktopConfig = loadConfig();
let managedHost = false;
let localToken = "";
let hostProc: ChildProcessWithoutNullStreams | null = null;
let hostStatus: DesktopHostState["hostStatus"] = "external";
let hostError: string | null = null;
let activeRole: DesktopRole = config.role ?? "remote";
let activePort = config.port;
let activeApiBase = process.env.PCA_API_BASE ?? (DEV ? "" : `http://127.0.0.1:${DEFAULT_HOST_PORT}`);
let powerBlockerId: number | null = null;
let roleSwitchChain: Promise<DesktopHostState> = Promise.resolve(currentDesktopState());
let closePromptFallbackTimer: NodeJS.Timeout | null = null;
let quitGuardPending = false;
let quitGuardFallbackTimer: NodeJS.Timeout | null = null;

function currentDesktopState(): DesktopHostState {
  return {
    managed: managedHost,
    role: config.role,
    activeRole,
    closeBehavior: config.closeBehavior,
    hostStatus,
    apiBase: activeApiBase,
    port: activePort,
    error: hostError,
  };
}

function broadcastDesktopState() {
  refreshTrayMenu();
  win?.webContents.send("pca:desktop-state", currentDesktopState());
}

function updatePowerBlocker() {
  const need = managedHost && activeRole === "agent" && hostStatus === "ready";
  if (need && powerBlockerId === null) {
    powerBlockerId = powerSaveBlocker.start("prevent-app-suspension");
  } else if (!need && powerBlockerId !== null) {
    if (powerSaveBlocker.isStarted(powerBlockerId)) powerSaveBlocker.stop(powerBlockerId);
    powerBlockerId = null;
  }
}

// ---------------------------------------------------------------- 内置 Python 宿主托管

function resolveBundledRuntime(): { python: string; backendDir: string } | null {
  if (app.isPackaged) {
    const py = path.join(
      process.resourcesPath,
      "python",
      process.platform === "win32" ? "python.exe" : path.join("bin", "python3"),
    );
    const backendDir = path.join(process.resourcesPath, "backend");
    if (existsSync(py) && existsSync(path.join(backendDir, "core", "host.py"))) {
      return { python: py, backendDir };
    }
    return null;
  }
  if (process.env.PCA_MANAGED_HOST === "1") {
    const repoRoot = path.resolve(__dirname, "..", "..");
    const py =
      process.env.PCA_PYTHON_BIN ||
      path.join(repoRoot, ".venv", process.platform === "win32" ? "Scripts" : "bin", process.platform === "win32" ? "python.exe" : "python");
    if (existsSync(py) && existsSync(path.join(repoRoot, "core", "host.py"))) {
      return { python: py, backendDir: repoRoot };
    }
  }
  return null;
}

function agentDataDirs() {
  const root = path.join(app.getPath("userData"), "agent");
  const deviceDir = path.join(root, "device");
  const workspaceDir = config.legacyDataDir || path.join(root, "workspace");
  let dbPath = path.join(root, "console.db");
  if (config.legacyDataDir) {
    const isolated = path.join(config.legacyDataDir, ".data", "console.db");
    const legacy = path.join(path.dirname(config.legacyDataDir), "data", "console.db");
    if (existsSync(isolated)) dbPath = isolated;
    else if (existsSync(legacy)) dbPath = legacy;
  }
  mkdirSync(deviceDir, { recursive: true });
  return { root, deviceDir, workspaceDir, dbPath };
}

function readLanBindHost(deviceDir: string): string {
  try {
    const p = path.join(deviceDir, "network.json");
    if (existsSync(p) && JSON.parse(readFileSync(p, "utf8")).lan === true) return "0.0.0.0";
  } catch {
    /* ignore */
  }
  return "127.0.0.1";
}

function extendedPath(): string {
  const extra =
    process.platform === "darwin"
      ? ["/opt/homebrew/bin", "/usr/local/bin"]
      : process.platform === "linux"
        ? ["/usr/local/bin", path.join(app.getPath("home"), ".local", "bin")]
        : [];
  const cur = process.env.PATH || "";
  const parts = cur.split(path.delimiter).filter(Boolean);
  for (const dir of extra) {
    if (!parts.includes(dir)) parts.push(dir);
  }
  return parts.join(path.delimiter);
}

function killProcessTree(proc: ChildProcessWithoutNullStreams) {
  const pid = proc.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* already dead */
    }
  }
}

async function stopHost(timeoutMs = 22000): Promise<void> {
  const proc = hostProc;
  hostProc = null;
  updatePowerBlocker();
  if (!proc || proc.exitCode !== null || proc.killed) return;

  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve();
    };
    proc.once("exit", done);
    const hardTimer = setTimeout(() => {
      killProcessTree(proc);
      setTimeout(done, 1000);
    }, timeoutMs);
    try {
      proc.stdin.write(JSON.stringify({ cmd: "stop" }) + "\n");
      proc.stdin.end();
    } catch {
      try {
        proc.kill("SIGTERM");
      } catch {
        done();
      }
    }
  });
}

async function startHost(mode: DesktopRole): Promise<void> {
  const runtime = resolveBundledRuntime();
  if (!runtime) {
    managedHost = false;
    activeRole = mode;
    hostStatus = "external";
    hostError = null;
    updatePowerBlocker();
    broadcastDesktopState();
    return;
  }

  managedHost = true;
  if (!localToken) localToken = crypto.randomBytes(32).toString("hex");
  const { deviceDir, workspaceDir, dbPath } = agentDataDirs();
  const bindHost = mode === "agent" ? readLanBindHost(deviceDir) : "127.0.0.1";
  const desiredPort = config.port || DEFAULT_HOST_PORT;

  hostStatus = hostProc ? "switching" : "starting";
  hostError = null;
  broadcastDesktopState();

  await stopHost();

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: extendedPath(),
    PYTHONPATH: runtime.backendDir,
    PYTHONUTF8: "1",
    PCA_DEVICE_DIR: deviceDir,
    PCA_WORKSPACE: workspaceDir,
    PCA_DB: dbPath,
    PCA_LOCAL_TOKEN: localToken,
    PCA_BIND_HOST: bindHost,
    PORT: String(desiredPort),
  };

  const trySpawn = (port: number) =>
    new Promise<{ proc: ChildProcessWithoutNullStreams; port: number }>((resolve, reject) => {
      const child = spawn(
        runtime.python,
        ["-m", "core.host", "--mode", mode, "--host", bindHost, "--port", String(port), "--watch-stdin"],
        {
          cwd: runtime.backendDir,
          env: { ...env, PORT: String(port) },
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
        },
      );
      let settled = false;
      let buf = "";
      let stderrBuf = "";
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killProcessTree(child);
        reject(new Error("内置后台启动超时"));
      }, 20000);

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf("\n");
        while (idx >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          idx = buf.indexOf("\n");
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as { event?: string; port?: number; code?: string; message?: string };
            if (msg.event === "ready" && !settled) {
              settled = true;
              clearTimeout(timer);
              resolve({ proc: child, port: msg.port || port });
            } else if (msg.event === "error" && !settled) {
              settled = true;
              clearTimeout(timer);
              reject(new Error(msg.message || msg.code || "内置后台启动失败"));
            }
          } catch {
            /* 非 JSON 普通日志 */
          }
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderrBuf = (stderrBuf + chunk).slice(-2000);
      });
      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.once("exit", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(stderrBuf.trim() || `内置后台意外退出（code=${code}）`));
        } else if (hostProc === child && !quitting) {
          hostProc = null;
          hostStatus = "error";
          hostError = `内置后台已停止（code=${code}）`;
          updatePowerBlocker();
          broadcastDesktopState();
        }
      });
    });

  let started: { proc: ChildProcessWithoutNullStreams; port: number };
  try {
    started = await trySpawn(desiredPort);
  } catch (err) {
    // 默认端口被其他非 ServiceAgent 进程占用时自动回退到空闲端口并记住
    if (desiredPort === DEFAULT_HOST_PORT && !String(err).includes("已被其他实例占用")) {
      started = await trySpawn(0);
    } else {
      hostStatus = "error";
      hostError = err instanceof Error ? err.message : String(err);
      updatePowerBlocker();
      broadcastDesktopState();
      throw err;
    }
  }

  hostProc = started.proc;
  activeRole = mode;
  activePort = started.port;
  activeApiBase = `http://127.0.0.1:${started.port}`;
  if (config.port !== started.port) {
    config = { ...config, port: started.port };
    saveConfig(config);
  }
  hostStatus = "ready";
  hostError = null;
  updatePowerBlocker();
  broadcastDesktopState();
}

function switchRole(nextRole: DesktopRole, opts?: { forceRestart?: boolean }): Promise<DesktopHostState> {
  roleSwitchChain = roleSwitchChain
    .catch(() => currentDesktopState())
    .then(async () => {
      const prevRole = config.role;
      const prevActive = activeRole;
      if (!opts?.forceRestart && config.role === nextRole && activeRole === nextRole && (hostStatus === "ready" || !managedHost)) {
        return currentDesktopState();
      }
      if (!managedHost) {
        config = { ...config, role: nextRole };
        activeRole = nextRole;
        saveConfig(config);
        broadcastDesktopState();
        return currentDesktopState();
      }
      try {
        await startHost(nextRole);
        config = { ...config, role: nextRole };
        saveConfig(config);
        broadcastDesktopState();
        return currentDesktopState();
      } catch (err) {
        // 切换失败自动回滚到上一个可用角色
        config = { ...config, role: prevRole };
        saveConfig(config);
        try {
          await startHost(prevActive);
        } catch {
          /* 保持 error 状态 */
        }
        throw err;
      }
    });
  return roleSwitchChain;
}

function clearQuitGuard() {
  quitGuardPending = false;
  if (quitGuardFallbackTimer) {
    clearTimeout(quitGuardFallbackTimer);
    quitGuardFallbackTimer = null;
  }
}

/** 退出前先向渲染层核实是否有未保存草稿（useLeaveGuard）；无未保存内容则秒级退出，有则交由 LeaveDialog 确认 */
function requestQuitWithUnsavedGuard() {
  if (quitting || quitDone) return;
  if (!win || win.isDestroyed() || win.webContents.isLoading()) {
    void quitGracefully();
    return;
  }
  if (quitGuardPending) return;
  quitGuardPending = true;
  win.webContents.send("pca:quit-guard");
  quitGuardFallbackTimer = setTimeout(() => {
    clearQuitGuard();
    void quitGracefully();
  }, 1500);
}

async function quitGracefully(): Promise<void> {
  if (quitInFlight) return quitInFlight;
  quitting = true;
  clearQuitGuard();
  if (closePromptFallbackTimer) {
    clearTimeout(closePromptFallbackTimer);
    closePromptFallbackTimer = null;
  }
  quitInFlight = (async () => {
    try {
      await stopHost(22000);
    } finally {
      quitDone = true;
      updatePowerBlocker();
      app.exit(0);
    }
  })();
  return quitInFlight;
}

// ---------------------------------------------------------------- 单实例入口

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
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: http:; connect-src 'self' https: http: ws: wss:; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
    });
    if (req.method === "HEAD") res.end();
    else createReadStream(file).on("error", () => res.destroy()).pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "EADDRINUSE") {
        reject(new Error(`本地界面端口 ${PORT} 已被占用，请关闭占用程序后重试`));
      } else {
        reject(e);
      }
    });
    server.once("listening", () => resolve(`http://127.0.0.1:${PORT}`));
    server.listen(PORT, "127.0.0.1");
  });
}

// ---------------------------------------------------------------- 窗口与关闭行为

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
const isDownload = (url: string) =>
  isWeb(url) &&
  /^\/api\/(?:files\/.+|contacts\/[^/]+\/export|annotations\/export\.jsonl)$/.test(URL.parse(url)?.pathname ?? "");

function openOutside(url: string) {
  if (!win) return;
  if (isWeb(url) || /^(mailto|tel):/i.test(url)) {
    void shell.openExternal(url).catch((err) => console.error("打开外部链接失败", err));
  }
}

async function showNativeCloseDialog() {
  if (!win) return;
  const res = await dialog.showMessageBox(win, {
    type: "question",
    title: APP_NAME,
    message: "ServiceAgent 会在后台保持运行",
    detail: "最小化到托盘后将继续自动回复消息；完全退出会停止本机客服服务端。",
    checkboxLabel: "下次不再提示",
    checkboxChecked: false,
    buttons: ["最小化到托盘", "完全退出", "取消"],
    defaultId: 0,
    cancelId: 2,
  });
  if (res.response === 2) return;
  const action = res.response === 0 ? "minimize" : "quit";
  if (res.checkboxChecked) {
    config = { ...config, closeBehavior: action };
    saveConfig(config);
    broadcastDesktopState();
  }
  if (action === "minimize") win?.hide();
  else requestQuitWithUnsavedGuard();
}

function handleWindowClose(e: Electron.Event) {
  if (quitting) return;
  const isAgentMode = config.role === "agent" && activeRole === "agent";
  if (!isAgentMode) {
    // 纯遥控模式绝不弹后台运行确认窗：macOS 按系统习惯隐藏窗口，Windows/Linux 先核验未保存草稿后直接退出
    e.preventDefault();
    if (process.platform === "darwin") {
      win?.hide();
    } else {
      requestQuitWithUnsavedGuard();
    }
    return;
  }
  // 客服服务端模式：按用户偏好执行或弹出确认窗
  e.preventDefault();
  if (config.closeBehavior === "minimize") {
    win?.hide();
    return;
  }
  if (config.closeBehavior === "quit") {
    requestQuitWithUnsavedGuard();
    return;
  }
  if (win && !win.webContents.isDestroyed() && !win.webContents.isLoading()) {
    win.webContents.send("pca:close-prompt");
    if (closePromptFallbackTimer) clearTimeout(closePromptFallbackTimer);
    closePromptFallbackTimer = setTimeout(() => {
      closePromptFallbackTimer = null;
      void showNativeCloseDialog();
    }, 1500);
  } else {
    void showNativeCloseDialog();
  }
}

async function createWindow() {
  const url = DEV ? DEV_URL : await serveStatic(webRoot());
  if (DEV && (!isWeb(url) || !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname))) {
    throw new Error("开发服务器必须使用本机地址");
  }
  appOrigin = new URL(url).origin;

  const extraArgs = [
    `--pca-api-base=${activeApiBase}`,
    `--pca-app-version=${app.getVersion()}`,
    `--pca-managed-host=${managedHost ? "1" : "0"}`,
  ];
  if (localToken) extraArgs.push(`--pca-local-token=${localToken}`);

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
      additionalArguments: extraArgs,
    },
  });
  win.once("ready-to-show", () => win?.show());
  win.on("close", handleWindowClose);
  win.on("session-end", () => {
    void quitGracefully();
  });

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

function refreshTrayMenu() {
  if (!tray) return;
  const roleTitle =
    config.role === "agent"
      ? hostStatus === "ready"
        ? "客服服务端运行中"
        : "客服服务端启动中…"
      : "远程遥控模式";
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: roleTitle, enabled: false },
      { type: "separator" },
      { label: "显示窗口", click: showWindow },
      { type: "separator" },
      { label: "完全退出", click: () => requestQuitWithUnsavedGuard() },
    ]),
  );
}

function setupTray() {
  tray = new Tray(trayImage());
  tray.setToolTip(APP_NAME);
  refreshTrayMenu();
  if (process.platform !== "darwin") tray.on("click", showWindow);
}

function setBadge(n: number) {
  unread = n;
  try {
    app.setBadgeCount(n);
  } catch {
    /* 不支持 */
  }
  tray?.setToolTip(n ? `${APP_NAME} · ${n} 条未读` : APP_NAME);
  if (process.platform === "darwin") tray?.setTitle(n ? String(n) : "");
}

const live = new Set<Notification>();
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

const trusted = (e: IpcMainEvent | IpcMainInvokeEvent) =>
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
  ipcMain.handle("pca:desktop-state", (e) => {
    if (!trusted(e)) throw new Error("Untrusted caller");
    return currentDesktopState();
  });
  ipcMain.handle("pca:set-role", async (e, role: unknown) => {
    if (!trusted(e)) throw new Error("Untrusted caller");
    if (role !== "agent" && role !== "remote") throw new Error("Invalid role");
    return switchRole(role);
  });
  ipcMain.handle("pca:set-close-behavior", (e, behavior: unknown) => {
    if (!trusted(e)) throw new Error("Untrusted caller");
    if (behavior !== "ask" && behavior !== "minimize" && behavior !== "quit") throw new Error("Invalid behavior");
    config = { ...config, closeBehavior: behavior };
    saveConfig(config);
    broadcastDesktopState();
    return currentDesktopState();
  });
  ipcMain.on("pca:close-prompt-shown", (e) => {
    if (!trusted(e)) return;
    if (closePromptFallbackTimer) {
      clearTimeout(closePromptFallbackTimer);
      closePromptFallbackTimer = null;
    }
  });
  ipcMain.on("pca:quit-guard-shown", (e, p: { hasUnsaved?: unknown }) => {
    if (!trusted(e)) return;
    if (quitGuardFallbackTimer) {
      clearTimeout(quitGuardFallbackTimer);
      quitGuardFallbackTimer = null;
    }
    if (p?.hasUnsaved === true) showWindow();
  });
  ipcMain.on("pca:quit-guard-reply", (e, p: { proceed?: unknown }) => {
    if (!trusted(e)) return;
    clearQuitGuard();
    if (p?.proceed === true) void quitGracefully();
  });
  ipcMain.on("pca:close-prompt-reply", (e, p: { action?: unknown; remember?: unknown }) => {
    if (!trusted(e)) return;
    if (closePromptFallbackTimer) {
      clearTimeout(closePromptFallbackTimer);
      closePromptFallbackTimer = null;
    }
    const action = p?.action;
    if (action === "cancel") return;
    if (action !== "minimize" && action !== "quit") return;
    if (p?.remember === true) {
      config = { ...config, closeBehavior: action };
      saveConfig(config);
      broadcastDesktopState();
    }
    if (action === "minimize") win?.hide();
    else requestQuitWithUnsavedGuard();
  });
  ipcMain.handle("pca:adopt-legacy-data", async (e) => {
    if (!trusted(e) || !win) throw new Error("Untrusted caller");
    const picked = await dialog.showOpenDialog(win, {
      title: "选择旧版 ServiceAgent 工作区目录",
      properties: ["openDirectory"],
    });
    if (picked.canceled || !picked.filePaths[0]) return { ok: false };
    const srcDir = picked.filePaths[0];
    const managedDeviceDir = path.join(app.getPath("userData"), "agent", "device");
    const backupDir = path.join(app.getPath("userData"), "agent", "backups", String(Date.now()));
    mkdirSync(backupDir, { recursive: true });

    // 串行停服后再复制旧版 .device 身份与凭据，确保沿用原有 device_id / 密钥 / fleet 信任链
    roleSwitchChain = roleSwitchChain
      .catch(() => currentDesktopState())
      .then(async () => {
        const prevConfig = { ...config };
        const prevActive = activeRole;
        const hadPrevDevice = existsSync(managedDeviceDir);
        const prevBackup = path.join(backupDir, "previous-device");
        try {
          if (managedHost) await stopHost();
          if (hadPrevDevice) {
            cpSync(managedDeviceDir, prevBackup, { recursive: true });
          }
          const legacyDevDir = path.join(srcDir, ".device");
          if (existsSync(legacyDevDir)) {
            cpSync(legacyDevDir, path.join(backupDir, "legacy-device"), { recursive: true });
            rmSync(managedDeviceDir, { recursive: true, force: true });
            cpSync(legacyDevDir, managedDeviceDir, { recursive: true });
            rmSync(path.join(managedDeviceDir, ".host.lock"), { force: true });
          }
          for (const candidate of [path.join(srcDir, ".data", "console.db"), path.join(path.dirname(srcDir), "data", "console.db")]) {
            if (existsSync(candidate)) {
              copyFileSync(candidate, path.join(backupDir, "console.db"));
              break;
            }
          }
          config = { ...config, legacyDataDir: srcDir, role: "agent" };
          saveConfig(config);
          if (managedHost) {
            await startHost("agent");
          } else {
            activeRole = "agent";
            broadcastDesktopState();
          }
          return currentDesktopState();
        } catch (err) {
          config = prevConfig;
          saveConfig(config);
          if (hadPrevDevice && existsSync(prevBackup)) {
            rmSync(managedDeviceDir, { recursive: true, force: true });
            cpSync(prevBackup, managedDeviceDir, { recursive: true });
          }
          if (managedHost) {
            try {
              await startHost(prevActive);
            } catch {
              /* 保持 error 状态 */
            }
          }
          throw err;
        }
      });
    await roleSwitchChain;
    return { ok: true, path: srcDir };
  });
}

// ---------------------------------------------------------------- 生命周期

async function start() {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    if (
      managedHost &&
      localToken &&
      activeApiBase &&
      details.method !== "OPTIONS" &&
      win &&
      !win.isDestroyed() &&
      details.webContentsId === win.webContents.id
    ) {
      try {
        if (new URL(details.url).origin === activeApiBase) {
          callback({ requestHeaders: { ...details.requestHeaders, "X-PCA-Local": localToken } });
          return;
        }
      } catch {
        /* invalid url */
      }
    }
    callback({ requestHeaders: details.requestHeaders });
  });
  setupIpc();
  setupDownloads();
  setupTray();

  // 首次启动未选角色时先以轻量 remote 模式启动登录通道，绝不提前启动本地客服 Agent
  const bootMode: DesktopRole = config.role ?? "remote";
  try {
    await startHost(bootMode);
  } catch (err) {
    console.error("启动内置 Python 后台失败：", err);
  }
  await createWindow();

  powerMonitor.on("shutdown", () => {
    void quitGracefully();
  });
}

app.on("before-quit", (e) => {
  if (quitDone) return;
  if (quitting) {
    if (hostProc) e.preventDefault();
    return;
  }
  // ⌘Q 等系统退出请求先经过未保存草稿保护，再优雅停服
  e.preventDefault();
  requestQuitWithUnsavedGuard();
});
app.on("activate", () => showWindow());
app.on("window-all-closed", () => {
  if (process.platform !== "darwin" || quitting) {
    if (!quitDone && hostProc) void quitGracefully();
    else app.quit();
  }
});
