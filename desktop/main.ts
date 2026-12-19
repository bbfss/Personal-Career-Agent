// Electron 主进程：内置 Python 宿主托管（agent AI 服务端 / remote 纯遥控端）、
// 角色切换、AI 服务端关窗确认弹窗、优雅停服（stdin + 进程组兜底）、托盘、通知、下载与单实例。
import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  powerMonitor,
  powerSaveBlocker,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import { chmodSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type {
  CloseBehavior,
  DesktopHostState,
  DesktopPermissionGuide,
  DesktopPermissionItem,
  DesktopPermissionTarget,
  DesktopRole,
  DesktopWeChatBridgeEntry,
  DesktopWeChatBridgeStartRequest,
  DesktopWeChatBridgeState,
  DesktopWeChatBridgeTargetKind,
  DesktopWorkspaceMigrationResult,
} from "./preload";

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
if (process.platform === "win32") {
  // 开发态与正式安装包区分 AUMID，避免 node_modules\electron.exe 的临时快捷方式抢占开始菜单中的 ServiceAgent 索引项
  app.setAppUserModelId(app.isPackaged ? "com.pca.rider-console" : "com.pca.rider-console.dev");
}

// ---------------------------------------------------------------- 桌面配置

interface SavedWeChatBridge {
  accountId: string;
  accountName: string;
  deviceKey: string;
  deviceName: string;
  targetKind: DesktopWeChatBridgeTargetKind;
  directUrl?: string;
}

interface DesktopConfig {
  role: DesktopRole | null; // null = 首次启动，等待在登录界面明确选择角色
  closeBehavior: CloseBehavior; // 仅在 agent（AI 服务端）模式下生效
  port: number;
  legacyDataDir?: string | null;
  workspaceDir?: string | null; // 用户自定义迁移后的工作区目录
  wechatBridges?: SavedWeChatBridge[];
}

const ACCOUNT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_\-.]{0,63}$/;
const configPath = () => path.join(app.getPath("userData"), "desktop-config.json");
const bridgeTokensPath = () => path.join(app.getPath("userData"), "wechat-bridge-tokens.json");

function sanitizeSavedBridges(raw: unknown): SavedWeChatBridge[] {
  if (!Array.isArray(raw)) return [];
  const out: SavedWeChatBridge[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const accountId = typeof obj.accountId === "string" ? obj.accountId.trim() : "";
    const targetKind = obj.targetKind;
    if (!accountId || !ACCOUNT_ID_RE.test(accountId) || seen.has(accountId)) continue;
    if (targetKind !== "local" && targetKind !== "peer" && targetKind !== "direct") continue;
    const deviceKey = typeof obj.deviceKey === "string" ? obj.deviceKey.trim() : "local";
    const directUrl = typeof obj.directUrl === "string" && /^https?:\/\//i.test(obj.directUrl.trim()) ? obj.directUrl.trim() : undefined;
    if (targetKind === "direct" && !directUrl) continue;
    seen.add(accountId);
    out.push({
      accountId,
      accountName: typeof obj.accountName === "string" && obj.accountName.trim() ? obj.accountName.trim() : accountId,
      deviceKey: deviceKey || "local",
      deviceName: typeof obj.deviceName === "string" ? obj.deviceName.trim() : "",
      targetKind,
      ...(directUrl ? { directUrl } : {}),
    });
  }
  return out;
}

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
        workspaceDir: typeof raw.workspaceDir === "string" && raw.workspaceDir ? raw.workspaceDir : null,
        wechatBridges: sanitizeSavedBridges(raw.wechatBridges),
      };
    }
  } catch (err) {
    console.error("读取桌面端配置失败，使用默认值", err);
  }
  return { role: null, closeBehavior: "ask", port: DEFAULT_HOST_PORT, legacyDataDir: null, workspaceDir: null, wechatBridges: [] };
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
let permHelperWin: BrowserWindow | null = null;
// 浮条当前对准的权限，以及上次轮询看到的状态（null = 尚未采样）；用于「授权完一项自动跳下一项」只在状态转变时触发一次
let permHelperTarget: DesktopPermissionTarget | null = null;
let permHelperTargetStatus: DesktopPermissionItem["status"] | null = null;
let permAdvanceTimer: ReturnType<typeof setTimeout> | null = null;
let tray: Tray | null = null;
let screenGrantedAtBoot: boolean | null = null;
let lastPermissionSignature = "";
let legacyKeychainAccounts = new Set<string>();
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
  const need = (managedHost && activeRole === "agent" && hostStatus === "ready") || hasActiveWeChatBridge();
  if (need && powerBlockerId === null) {
    powerBlockerId = powerSaveBlocker.start("prevent-app-suspension");
  } else if (!need && powerBlockerId !== null) {
    if (powerSaveBlocker.isStarted(powerBlockerId)) powerSaveBlocker.stop(powerBlockerId);
    powerBlockerId = null;
  }
}

// ---------------------------------------------------------------- 内置本机微信纯 GUI 桥接托管

interface LiveWeChatBridge {
  saved: SavedWeChatBridge;
  proc: ChildProcessWithoutNullStreams | null;
  stopping: boolean;
  restartTimer: NodeJS.Timeout | null;
  backoffMs: number;
  connected: boolean;
  wechatStatus: DesktopWeChatBridgeEntry["wechatStatus"];
  wechatAccount: string;
  wechatVersion: string;
  platform: string;
  guiBackend: string;
  error: string | null;
}

const wechatBridges = new Map<string, LiveWeChatBridge>();
let notifiedBridgeHide = false;

function sanitizeBridgeError(raw: string | null | undefined, fallback = "内置微信连接暂时中断，正在自动重连…"): string | null {
  if (!raw) return null;
  const cleaned = String(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  if (/timed out/i.test(cleaned) && /(osascript|System Events|entireContents|TimeoutExpired)/i.test(cleaned)) {
    return "读取本机微信窗口超时，正在自动重试…";
  }
  if (/(Application\(["']System Events["']\)|Traceback \(most recent call last\)|subprocess\.TimeoutExpired|File "[^"]+\.py")/i.test(cleaned)) {
    return fallback;
  }
  if (cleaned.length > 160) {
    return `${cleaned.slice(0, 157)}…`;
  }
  return cleaned;
}

function hasActiveWeChatBridge(): boolean {
  for (const b of wechatBridges.values()) {
    if (!b.stopping && (b.proc !== null || b.restartTimer !== null)) return true;
  }
  return false;
}

function readBridgeTokens(): Record<string, string> {
  try {
    const file = bridgeTokensPath();
    if (!existsSync(file)) {
      legacyKeychainAccounts = new Set();
      return {};
    }
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const out: Record<string, string> = {};
    const nextLegacy = new Set<string>();
    // macOS 禁止在启动/重连期触发 safeStorage（会调起登录钥匙串 SecurityAgent 弹窗并阻塞主线程）；
    // 改用仅当前用户可读的 0600 文件保存可随时轮换的桥接令牌。
    const allowSafeStorage = process.platform !== "darwin";
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v !== "string" || !v) continue;
      if (v.startsWith("enc:")) {
        if (allowSafeStorage && safeStorage.isEncryptionAvailable()) {
          try {
            out[k] = safeStorage.decryptString(Buffer.from(v.slice(4), "base64"));
          } catch {
            /* ignore corrupted secret */
          }
        } else if (process.platform === "darwin") {
          nextLegacy.add(k);
        }
      } else if (v.startsWith("plain:")) {
        out[k] = v.slice(6);
      }
    }
    legacyKeychainAccounts = nextLegacy;
    return out;
  } catch {
    return {};
  }
}

function writeBridgeTokens(tokens: Record<string, string>) {
  const file = bridgeTokensPath();
  mkdirSync(path.dirname(file), { recursive: true });
  const encoded: Record<string, string> = {};
  const canEncrypt = process.platform !== "darwin" && safeStorage.isEncryptionAvailable();
  for (const [k, v] of Object.entries(tokens)) {
    if (!v) continue;
    encoded[k] = canEncrypt ? "enc:" + safeStorage.encryptString(v).toString("base64") : "plain:" + v;
  }
  const tmp = file + ".tmp";
  writeFileSync(tmp, JSON.stringify(encoded, null, 2), { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      chmodSync(tmp, 0o600);
    } catch {
      /* ignore */
    }
  }
  renameSync(tmp, file);
  if (process.platform === "darwin") legacyKeychainAccounts.clear();
}

function setBridgeToken(accountId: string, token: string | null) {
  const map = readBridgeTokens();
  if (token) map[accountId] = token;
  else delete map[accountId];
  writeBridgeTokens(map);
}

function resolveBridgeRuntime(): { python: string; scriptPath: string; backendDir: string } | null {
  const bundled = resolveBundledRuntime();
  if (bundled) {
    const scriptPath = path.join(bundled.backendDir, "scripts", "wechat_gui_bridge.py");
    if (existsSync(scriptPath)) {
      return { python: bundled.python, scriptPath, backendDir: bundled.backendDir };
    }
  }
  if (!app.isPackaged) {
    const repoRoot = path.resolve(__dirname, "..", "..");
    const scriptPath = path.join(repoRoot, "scripts", "wechat_gui_bridge.py");
    if (!existsSync(scriptPath)) return null;
    const candidates = [
      process.env.PCA_PYTHON_BIN || "",
      path.join(repoRoot, ".venv", process.platform === "win32" ? "Scripts" : "bin", process.platform === "win32" ? "python.exe" : "python"),
      process.platform === "win32" ? "python" : "/opt/homebrew/bin/python3",
      process.platform === "win32" ? "" : "/usr/local/bin/python3",
      process.platform === "win32" ? "" : "/usr/bin/python3",
    ].filter(Boolean);
    for (const py of candidates) {
      if (py === "python" || existsSync(py)) {
        return { python: py, scriptPath, backendDir: repoRoot };
      }
    }
  }
  return null;
}

/**
 * macOS TCC 里本应用实际申请的权限：
 * - 辅助功能、录屏与系统录音：只能由用户在系统设置里手动打开开关，没有「允许/不允许」弹窗；
 * - 自动化（Apple Events）：首次向微信 / System Events 发送 AppleEvent 时系统才弹「允许/不允许」，
 *   被拒绝后不再弹，只能去系统设置打开。
 * 首次授权顺序：先让系统按正常途径登记本应用，让它自动出现在列表里
 * （辅助功能 = AXIsProcessTrustedWithOptions 原生提示；录屏 = desktopCapturer 真发起一次屏幕采集请求；
 * 自动化 = 发送一条无副作用的查询事件），随后：能弹的系统弹窗由用户点「允许」，其余切到对应设置面板。
 */
const MAC_PERMISSION_ITEMS = [
  {
    key: "accessibility",
    title: "辅助功能",
    description: "控制微信收发",
    target: "accessibility",
    settingsTarget: "accessibility",
    settingsUrl: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    granted: () => checkAccessibilityPermission(false),
    // 无需重启即可生效
    needsRestart: false,
  },
  {
    key: "screen_recording",
    title: "录屏与系统录音",
    description: "校验当前会话",
    target: "screen_recording",
    settingsTarget: "screen_recording",
    settingsUrl: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    granted: () => checkScreenCapturePermission(),
    needsRestart: true,
  },
  {
    key: "automation",
    title: "自动化",
    description: "控制微信与系统界面",
    target: "automation",
    settingsTarget: "automation",
    settingsUrl: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
    granted: () => checkAutomationPermission(),
    needsRestart: false,
  },
] as const satisfies ReadonlyArray<{
  key: DesktopPermissionItem["key"];
  title: string;
  description: string;
  target: DesktopPermissionTarget;
  settingsTarget: DesktopPermissionTarget;
  settingsUrl: string;
  granted: () => boolean;
  needsRestart: boolean;
}>;

/**
 * 本次运行内已经请求过系统提示的项，避免同一次会话里反复点「授权」把同样的提示 / 设置页再弹一遍。
 * 注意：辅助功能的原生提示与自动化的 AppleEvent 弹窗在系统侧本身也有记忆（拒绝后不再弹），
 * 这不等于「重启后也一定不弹」——辅助功能在应用升级、签名或注册信息变化后系统会重新提示，
 * 所以真正的门控是「当前状态是否已授权」+「本次是否已请求」，重启后需要时允许再请求一次。
 */
const macNativePrompted = new Set<string>();

function checkAccessibilityPermission(prompt = false): boolean {
  if (process.platform !== "darwin") return true;
  try {
    // prompt = true：由系统弹出「ServiceAgent 想控制这台电脑」提示并登记到系统设置（不会顺带打开系统设置）
    return systemPreferences.isTrustedAccessibilityClient(prompt);
  } catch {
    return true;
  }
}

function checkScreenCapturePermission(): boolean {
  if (process.platform !== "darwin") return true;
  try {
    return systemPreferences.getMediaAccessStatus("screen") === "granted";
  } catch {
    return false;
  }
}

/** 录屏没有用户可点的授权弹窗：真正发起一次屏幕采集请求，系统会把本应用登记到录屏列表。 */
async function requestScreenCaptureRegistration(): Promise<boolean> {
  try {
    // 只用来触发系统登记，结果直接丢弃，不落盘、不外传
    await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 }, fetchWindowIcons: false });
  } catch {
    /* 未登记或不可用时忽略，以系统状态为准 */
  }
  return checkScreenCapturePermission();
}

/** 自动化（Apple Events）：对应用真正会控制的微信与 System Events 各发一条只读查询，触发系统「允许/不允许」 */
const AUTOMATION_TARGETS = [
  { bundleId: "com.tencent.xinWeChat", appleName: "WeChat", processName: "WeChat" },
  { bundleId: null, appleName: "System Events", processName: null },
] as const;

/** 只按进程名探测，不启动、不激活目标应用（未运行时跳过微信，避免 `get name` 把微信拉起来） */
function isProcessRunning(name: string): boolean {
  try {
    return spawnSync("pgrep", ["-x", name], { timeout: 1500, stdio: "ignore", windowsHide: true }).status === 0;
  } catch {
    return false;
  }
}

function runOsascript(source: string, timeoutMs = 6000): { ok: boolean; stderr?: string } {
  const res = spawnSync("osascript", ["-e", source], { timeout: timeoutMs, encoding: "utf8", windowsHide: true });
  return { ok: res.status === 0, stderr: String(res.stderr || "").trim() };
}

interface AppleEventProbe {
  /** 目标应用真正响应了查询（说明自动化已授权） */
  answered: boolean;
  /** 用户拒绝 / 尚未授权（系统弹窗已出现或不会再出现） */
  denied: boolean;
  /** 触发前目标未运行，提示不会出现，不算拒绝 */
  skipped: boolean;
  label: string;
}

function probeAppleEvent(target: (typeof AUTOMATION_TARGETS)[number]): AppleEventProbe {
  if (target.processName && !isProcessRunning(target.processName)) {
    return { answered: false, denied: false, skipped: true, label: target.appleName };
  }
  const src = target.bundleId
    ? `tell application id "${target.bundleId}" to get name`
    : `tell application "${target.appleName}" to get name`;
  const res = runOsascript(src);
  if (res.ok) return { answered: true, denied: false, skipped: false, label: target.appleName };
  const err = (res.stderr || "").toLowerCase();
  const denied = err.includes("-1743") || err.includes("not authorized") || err.includes("not authorised") || err.includes("not permitted");
  return { answered: false, denied, skipped: false, label: target.appleName };
}

/**
 * 自动化授权状态：
 * - 任一目标回复 -1743（不允许 / 未授权）→ 未授权；
 * - 否则只要有一个仍在运行的目标真实响应 → 已授权；
 * - 微信未运行、只剩 System Events 也构成授权证据；全部目标都未运行 → 无从判断，按未授权交给用户授权。
 */
function checkAutomationPermission(): boolean {
  if (process.platform !== "darwin") return true;
  const probes = AUTOMATION_TARGETS.map(probeAppleEvent);
  if (probes.some((p) => p.denied)) return false;
  return probes.some((p) => p.answered);
}

function resolveMacAppBundlePath(): string | null {
  if (process.platform !== "darwin" || !app.isPackaged) return null;
  let cur = path.dirname(process.execPath);
  for (let i = 0; i < 5; i++) {
    if (cur.endsWith(".app") && existsSync(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

let cachedDragIcon: Electron.NativeImage | null = null;
const FALLBACK_DRAG_ICON_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

function getAppDragIcon(): Electron.NativeImage {
  if (cachedDragIcon && !cachedDragIcon.isEmpty()) return cachedDragIcon;
  const img = nativeImage.createFromPath(resource("icon.png"));
  if (!img.isEmpty()) {
    cachedDragIcon = img.resize({ width: 56, height: 56, quality: "best" });
    return cachedDragIcon;
  }
  return nativeImage.createFromDataURL(FALLBACK_DRAG_ICON_DATA_URL);
}

function getAppIconDataUrl(): string {
  const img = nativeImage.createFromPath(resource("icon.png"));
  if (!img.isEmpty()) return img.resize({ width: 128, height: 128, quality: "best" }).toDataURL();
  return "";
}

function findExecutableInPath(bin: string): string | null {
  const dirs = extendedPath().split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, bin);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function detectLinuxInstallCommand(): string {
  if (findExecutableInPath("apt-get")) return "sudo apt update && sudo apt install -y python3-pyatspi xdotool xclip";
  if (findExecutableInPath("dnf")) return "sudo dnf install -y python3-pyatspi xdotool xclip";
  if (findExecutableInPath("pacman")) return "sudo pacman -S --noconfirm python-atspi xdotool xclip";
  return "sudo apt install -y python3-pyatspi xdotool xclip";
}

let probeCache: { at: number; key: string; value: boolean } | null = null;
function probePythonImport(importExpr: string, forceRefresh = false): boolean {
  const now = Date.now();
  if (!forceRefresh && probeCache && probeCache.key === importExpr && now - probeCache.at < 3000) {
    return probeCache.value;
  }
  const runtime = resolveBridgeRuntime();
  const py = runtime?.python || (process.platform === "win32" ? "python" : "python3");
  let ok = false;
  try {
    const res = spawnSync(py, ["-c", importExpr], {
      timeout: 2000,
      windowsHide: true,
      stdio: "ignore",
      env: pythonChildEnv(),
    });
    ok = res.status === 0;
  } catch {
    ok = false;
  }
  probeCache = { at: now, key: importExpr, value: ok };
  return ok;
}

function detectWindowsWeChatPath(): string | null {
  if (process.platform !== "win32") return null;
  const roots = [
    process.env.ProgramFiles || "C:\\Program Files",
    process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
    process.env.LOCALAPPDATA || "",
  ].filter(Boolean);
  const rels = [
    path.join("Tencent", "Weixin", "Weixin.exe"),
    path.join("Tencent", "WeChat", "WeChat.exe"),
  ];
  for (const root of roots) {
    for (const rel of rels) {
      const full = path.join(root, rel);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

function inspectPermissionGuide(forceRefresh = false): DesktopPermissionGuide {
  const helperOpen = Boolean(permHelperWin && !permHelperWin.isDestroyed() && permHelperWin.isVisible());

  if (process.platform === "darwin") {
    const appPath = resolveMacAppBundlePath();
    const screenGranted = checkScreenCapturePermission();
    if (screenGrantedAtBoot === null) screenGrantedAtBoot = screenGranted;
    if (!screenGranted) screenGrantedAtBoot = false;
    const needsRestart = screenGrantedAtBoot === false && screenGranted;
    const items: DesktopPermissionItem[] = MAC_PERMISSION_ITEMS.map((spec) => {
      const granted = spec.granted();
      const missingHint =
        spec.key === "accessibility"
          ? "按系统提示点「允许」，或打开设置开关"
          : spec.key === "automation"
            ? "首次点「授权」时系统会询问，点「允许」"
            : "点「授权」后在列表里打开开关";
      return {
        key: spec.key,
        title: spec.title,
        description: spec.description,
        required: true,
        status: granted ? "granted" : "missing",
        actionLabel: "授权",
        settingsTarget: spec.settingsTarget,
        hint: granted ? (spec.needsRestart ? "首次开启需重启生效" : undefined) : missingHint,
      };
    });
    const ready = items.every((i) => i.status === "granted");
    const summary = ready
      ? needsRestart
        ? "已开启，重启一次即可生效"
        : "系统权限已就绪"
      : "点「授权」后按系统提示允许，或打开设置开关";
    return {
      platform: "darwin",
      ready,
      needsRestart,
      appPath,
      canDragApp: Boolean(appPath),
      supportsFloatingHelper: true,
      helperOpen,
      items,
      summary,
    };
  }

  if (process.platform === "win32") {
    const runtime = resolveBridgeRuntime();
    const uiaOk = app.isPackaged
      ? runtime !== null
      : runtime !== null && probePythonImport("import uiautomation, win32clipboard", forceRefresh);
    const wechatExe = detectWindowsWeChatPath();
    const items: DesktopPermissionItem[] = [
      {
        key: "uia_automation",
        title: "UI 自动化",
        description: uiaOk ? "读取微信界面" : "缺少 uiautomation",
        required: true,
        status: uiaOk ? "granted" : "missing",
        actionLabel: "系统设置",
        settingsTarget: "windows_accessibility",
        hint: "请与微信以同等权限运行",
      },
      {
        key: "wechat_installed",
        title: "桌面微信",
        description: wechatExe ? `已安装 · ${path.basename(wechatExe)}` : "未检测到",
        required: false,
        status: wechatExe ? "granted" : "attention",
        actionLabel: "系统设置",
        settingsTarget: "windows_apps",
      },
    ];
    return {
      platform: "win32",
      ready: uiaOk,
      needsRestart: false,
      appPath: app.isPackaged ? process.execPath : null,
      canDragApp: false,
      supportsFloatingHelper: false,
      helperOpen: false,
      items,
      summary: uiaOk ? "请与微信以同等权限运行" : "UI 自动化组件未就绪",
    };
  }

  // Linux（AT-SPI2 无障碍 + xdotool / xclip）
  const hasX11 = Boolean(process.env.DISPLAY);
  const hasWayland = Boolean(process.env.WAYLAND_DISPLAY);
  const installCmd = detectLinuxInstallCommand();
  const pyatspiOk = probePythonImport("import pyatspi", forceRefresh);
  const hasXdotool = Boolean(findExecutableInPath("xdotool"));
  const hasXclip = Boolean(findExecutableInPath("xclip"));
  const missingTools = [
    ...(!hasXdotool ? ["xdotool"] : []),
    ...(!hasXclip ? ["xclip"] : []),
  ];
  const items: DesktopPermissionItem[] = [
    {
      key: "display_session",
      title: "图形会话",
      description: hasX11 ? (hasWayland ? "XWayland" : "X11") : hasWayland ? "需要 XWayland" : "未检测到",
      required: true,
      status: hasX11 ? "granted" : hasWayland ? "attention" : "missing",
      hint: hasWayland && !hasX11 ? "登录时切换为 X11 会话" : undefined,
    },
    {
      key: "atspi_accessibility",
      title: "AT-SPI2",
      description: pyatspiOk ? "读取微信界面" : "缺少 python3-pyatspi",
      required: true,
      status: pyatspiOk ? "granted" : "missing",
      actionLabel: "系统设置",
      settingsTarget: "linux_accessibility",
      command: pyatspiOk ? undefined : installCmd,
    },
    {
      key: "x11_tools",
      title: "xdotool · xclip",
      description: missingTools.length === 0 ? "切换窗口与粘贴" : `缺少 ${missingTools.join("、")}`,
      required: true,
      status: missingTools.length === 0 ? "granted" : "missing",
      command: missingTools.length === 0 ? undefined : installCmd,
    },
  ];
  const ready = hasX11 && pyatspiOk && missingTools.length === 0;
  return {
    platform: process.platform,
    ready,
    needsRestart: false,
    appPath: app.isPackaged ? process.execPath : null,
    canDragApp: false,
    supportsFloatingHelper: false,
    helperOpen: false,
    items,
    summary: ready ? "依赖已就绪" : "安装缺少的组件后重新检测",
  };
}

function permissionGuideSignature(guide: DesktopPermissionGuide): string {
  return JSON.stringify([
    guide.ready,
    guide.needsRestart,
    guide.helperOpen,
    guide.items.map((i) => `${i.key}:${i.status}`),
  ]);
}

function broadcastPermissionGuide(forceRefresh = false): DesktopPermissionGuide {
  const guide = inspectPermissionGuide(forceRefresh);
  const sig = permissionGuideSignature(guide);
  const changed = sig !== lastPermissionSignature;
  lastPermissionSignature = sig;
  if (win && !win.isDestroyed()) {
    win.webContents.send("pca:permission-guide", guide);
  }
  if (permHelperWin && !permHelperWin.isDestroyed()) {
    permHelperWin.webContents.send("pca:permission-guide", guide);
  }
  advancePermHelperOnGrant(guide);
  if (changed) {
    broadcastWeChatBridgeState();
  }
  return guide;
}

/** 浮条对准新的权限（打开浮条或用户点标签）：重新采样状态，并取消尚未执行的自动跳转 */
function setPermHelperTarget(target: DesktopPermissionTarget | null) {
  permHelperTarget = target;
  permHelperTargetStatus = null;
  if (permAdvanceTimer) {
    clearTimeout(permAdvanceTimer);
    permAdvanceTimer = null;
  }
}

/**
 * macOS：浮条可见时，当前对准的权限刚从未授权变为已授权，且仍有其他必需项未授权，
 * 约 600ms 后把系统设置切到下一项并让浮条同步选中。只在状态转变那一刻触发一次；全部完成时不跳。
 */
function advancePermHelperOnGrant(guide: DesktopPermissionGuide) {
  if (process.platform !== "darwin" || !permHelperTarget) return;
  if (!permHelperWin || permHelperWin.isDestroyed() || !permHelperWin.isVisible()) return;
  const current = guide.items.find((i) => i.settingsTarget === permHelperTarget);
  if (!current) return;
  const prev = permHelperTargetStatus;
  permHelperTargetStatus = current.status;
  if (prev === null || prev === "granted" || current.status !== "granted") return;
  const next = guide.items.find(
    (i) => i.required && i.status !== "granted" && i.settingsTarget && i.settingsTarget !== permHelperTarget,
  )?.settingsTarget;
  if (!next) return;
  setPermHelperTarget(next);
  permAdvanceTimer = setTimeout(() => {
    permAdvanceTimer = null;
    // 期间用户点了别的标签或关掉了浮条：以用户为准
    if (permHelperTarget !== next || !permHelperWin || permHelperWin.isDestroyed()) return;
    void openPermissionSettings(next)
      .catch(() => {})
      .then(() => {
        if (permHelperTarget !== next || !permHelperWin || permHelperWin.isDestroyed()) return;
        permHelperWin.webContents.send("pca:permission-target", next);
        permHelperWin.setAlwaysOnTop(true, "floating");
        permHelperWin.showInactive();
      });
  }, 600);
}

async function openPermissionSettings(target: DesktopPermissionTarget): Promise<{ opened: boolean; message?: string }> {
  if (process.platform === "darwin") {
    const url =
      target === "screen_recording"
        ? "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        : "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
    await shell.openExternal(url);
    return { opened: true };
  }
  if (process.platform === "win32") {
    const url = target === "windows_apps" ? "ms-settings:appsfeatures" : "ms-settings:easeofaccess";
    await shell.openExternal(url);
    return { opened: true };
  }
  if (process.platform === "linux") {
    const candidates: Array<[string, string[]]> = [
      ["gnome-control-center", ["universal-access"]],
      ["systemsettings", ["kcm_access"]],
      ["systemsettings5", ["kcm_access"]],
      ["xfce4-accessibility-settings", []],
      ["cinnamon-settings", ["universal-access"]],
    ];
    for (const [bin, args] of candidates) {
      const resolved = findExecutableInPath(bin);
      if (!resolved) continue;
      try {
        const child = spawn(resolved, args, {
          detached: true,
          stdio: "ignore",
          env: { ...process.env, PATH: extendedPath() },
        });
        child.unref();
        return { opened: true };
      } catch {
        /* try next */
      }
    }
    return { opened: false, message: "未找到无障碍设置，请执行安装命令" };
  }
  return { opened: false, message: "当前系统不支持直接跳转设置面板" };
}

function closePermissionHelperWindow() {
  if (permHelperWin && !permHelperWin.isDestroyed()) {
    permHelperWin.close();
  }
  permHelperWin = null;
  setPermHelperTarget(null);
}

interface PermissionRequestResult {
  /** 已触发系统原生提示 / 系统「允许·不允许」查询（用户可能需要在系统弹窗里点允许） */
  nativePrompted: boolean;
  /** 已自动打开对应系统设置面板 */
  openedSettings: boolean;
  /** 请求后立即探测到的授权状态 */
  granted: boolean;
}

/**
 * 「授权」按钮入口：
 * - 自动化：每个在运行的目标发一条无副作用查询 → 未拒绝时由系统弹「允许/不允许」，用户点允许即授权、可直接进入下一项；
 *   曾拒绝过（-1743，系统不再弹）→ 不再发查询，直接打开自动化设置页；
 * - 辅助功能：本次运行尚未请求 → 系统原生提示（AXIsProcessTrustedWithOptions）；曾拒绝则直接打开设置；
 * - 录屏：无弹窗可点，以 desktopCapturer 发起一次采集请求完成系统登记，再打开设置；
 * - 设置页只在需要时打开一次，避免同一次点击叠出两层提示。
 */
async function requestMacPermission(target: DesktopPermissionTarget): Promise<PermissionRequestResult> {
  const spec = MAC_PERMISSION_ITEMS.find((i) => i.settingsTarget === target);
  if (!spec) {
    const res = await openPermissionSettings(target).catch(() => ({ opened: false }));
    return { nativePrompted: false, openedSettings: res.opened, granted: false };
  }
  if (spec.granted()) return { nativePrompted: false, openedSettings: false, granted: true };

  let nativePrompted = false;
  let needSettings = true;
  if (spec.key === "automation") {
    const probes = AUTOMATION_TARGETS.map(probeAppleEvent);
    nativePrompted = probes.some((p) => p.answered || p.denied);
    // 用户点了允许：这一轮就已经是已授权，不必再开设置
    if (probes.some((p) => p.answered) && !probes.some((p) => p.denied)) needSettings = false;
    macNativePrompted.add(spec.key);
  } else if (spec.key === "accessibility") {
    if (!macNativePrompted.has(spec.key)) {
      checkAccessibilityPermission(true);
      macNativePrompted.add(spec.key);
      nativePrompted = true;
    }
    // 系统原生提示只处理一次：这次点击不再叠开设置页
    needSettings = false;
  // 录屏没有用户可点的授权弹窗：真发一次屏幕采集请求，让系统把本应用登记到录屏列表
  } else if (spec.key === "screen_recording") {
    await requestScreenCaptureRegistration();
    nativePrompted = true;
  }

  let openedSettings = false;
  if (needSettings) {
    const res = await shell.openExternal(spec.settingsUrl).catch(() => null);
    openedSettings = Boolean(res);
  }
  return { nativePrompted, openedSettings, granted: spec.granted() };
}

async function openPermissionHelperWindow(
  requestedTarget?: DesktopPermissionTarget,
): Promise<DesktopPermissionGuide> {
  const guide = inspectPermissionGuide(true);
  const firstMissing = guide.items.find((i) => i.required && i.status !== "granted");
  const effectiveTarget: DesktopPermissionTarget =
    requestedTarget ??
    firstMissing?.settingsTarget ??
    (process.platform === "darwin"
      ? "accessibility"
      : process.platform === "win32"
        ? "windows_accessibility"
        : "linux_accessibility");

  if (process.platform !== "darwin") {
    await openPermissionSettings(effectiveTarget).catch(() => {});
    return broadcastPermissionGuide(true);
  }

  // macOS：先让系统登记本应用（辅助功能原生提示 / 录屏采集请求 / 自动化查询）并打开设置面板，
  // 同时在底部居中弹出置顶浮条；应用登记后会直接出现在列表里，用户多数只需打开开关，拖动只是兜底。
  // req.nativePrompted = 系统提示可能正在显示，此时浮条等用户处理弹窗后再出现，避免两层提示叠加。
  const req = await requestMacPermission(effectiveTarget).catch(
    () => ({ nativePrompted: false, openedSettings: false, granted: false }),
  );
  setPermHelperTarget(effectiveTarget);

  const width = 532;
  const height = 110;
  const anchorPoint =
    win && !win.isDestroyed()
      ? { x: win.getBounds().x + Math.round(win.getBounds().width / 2), y: win.getBounds().y + 100 }
      : screen.getCursorScreenPoint();
  const workArea = screen.getDisplayNearestPoint(anchorPoint).workArea;
  const x = workArea.x + Math.max(16, Math.round((workArea.width - width) / 2));
  const y = workArea.y + Math.max(16, workArea.height - height - 24);

  if (!permHelperWin || permHelperWin.isDestroyed()) {
    const helperHtml = path.join(__dirname, "..", "permission-helper.html");
    permHelperWin = new BrowserWindow({
      width,
      height,
      x,
      y,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: false,
      show: false,
      title: `${APP_NAME} 授权`,
      // 无标题栏圆角浮条：空白处拖动，左侧圆形按钮返回
      frame: false,
      roundedCorners: true,
      hasShadow: true,
      // 原生毛玻璃底：页面背景半透明，深浅色随系统
      vibrancy: "popover",
      visualEffectState: "active",
      backgroundColor: "#00000000",
      webPreferences: {
        preload: path.join(__dirname, "permission-preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
      },
    });
    permHelperWin.setAlwaysOnTop(true, "floating");
    permHelperWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    permHelperWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    permHelperWin.webContents.on("will-navigate", (e) => e.preventDefault());
    permHelperWin.on("closed", () => {
      permHelperWin = null;
      setPermHelperTarget(null);
      broadcastPermissionGuide(false);
    });
    await permHelperWin.loadFile(helperHtml, { query: { target: effectiveTarget } });
  } else {
    permHelperWin.setPosition(x, y);
    permHelperWin.webContents.send("pca:permission-target", effectiveTarget);
  }

  // 稍作等待让「系统设置」完成前台弹出，再以不抢系统设置焦点的方式浮现在底部。
  // 若刚弹过系统原生提示，节流轮询等用户处理完（焦点回到本应用 / 提示消退）再浮出，
  // 只在内存里留一个轻量计时器，不做常驻监听。
  let presented = false;
  const present = () => {
    if (presented || !permHelperWin || permHelperWin.isDestroyed()) return;
    if (req.nativePrompted && nativePromptLikelyOpen()) {
      setTimeout(present, 700);
      return;
    }
    presented = true;
    permHelperWin.setAlwaysOnTop(true, "floating");
    permHelperWin.showInactive();
    broadcastPermissionGuide(true);
  };
  setTimeout(present, 320);

  return broadcastPermissionGuide(true);
}

/** 系统原生提示是否仍在前台：本应用不是最前台应用，且系统弹窗会抢焦点 */
function nativePromptLikelyOpen(): boolean {
  return Boolean(win && !win.isDestroyed() && !win.isFocused());
}

function handleStartDragApp(sender: Electron.WebContents): boolean {
  const appPath = resolveMacAppBundlePath();
  if (!appPath) return false;
  try {
    sender.startDrag({
      file: appPath,
      icon: getAppDragIcon(),
    });
    return true;
  } catch (err) {
    console.error("拖拽 ServiceAgent.app 失败", err);
    return false;
  }
}

function revealAppInFinder(): { ok: boolean } {
  const target = resolveMacAppBundlePath() || (app.isPackaged ? process.execPath : null);
  if (!target || !existsSync(target)) return { ok: false };
  shell.showItemInFolder(target);
  return { ok: true };
}

async function relaunchGracefully(): Promise<void> {
  app.relaunch();
  await quitGracefully();
}

function getAutoLaunchEnabled(): boolean {
  try {
    return Boolean(app.getLoginItemSettings().openAtLogin);
  } catch {
    return false;
  }
}

function setAutoLaunchEnabled(enabled: boolean): boolean {
  try {
    app.setLoginItemSettings({ openAtLogin: enabled });
  } catch (err) {
    console.error("设置开机自启失败", err);
  }
  return getAutoLaunchEnabled();
}

function currentWeChatBridgeState(): DesktopWeChatBridgeState {
  const runtime = resolveBridgeRuntime();
  const entries: DesktopWeChatBridgeEntry[] = [];
  for (const item of wechatBridges.values()) {
    entries.push({
      accountId: item.saved.accountId,
      accountName: item.saved.accountName,
      deviceKey: item.saved.deviceKey,
      deviceName: item.saved.deviceName,
      targetKind: item.saved.targetKind,
      ...(item.saved.directUrl ? { directUrl: item.saved.directUrl } : {}),
      running: !item.stopping && (item.proc !== null || item.restartTimer !== null),
      connected: item.connected,
      wechatStatus: item.wechatStatus,
      wechatAccount: item.wechatAccount,
      ...(item.wechatVersion ? { wechatVersion: item.wechatVersion } : {}),
      platform: item.platform,
      guiBackend: item.guiBackend,
      error: item.error,
    });
  }
  const permissionGuide = inspectPermissionGuide(false);
  return {
    supported: runtime !== null,
    platform: process.platform,
    accessibilityGranted: checkAccessibilityPermission(false),
    screenCaptureGranted: checkScreenCapturePermission(),
    permissionGuide,
    autoLaunch: getAutoLaunchEnabled(),
    bridges: entries,
  };
}

function broadcastWeChatBridgeState() {
  updatePowerBlocker();
  refreshTrayMenu();
  win?.webContents.send("pca:wechat-bridge-state", currentWeChatBridgeState());
}

function resolveBridgeTargetUrl(saved: SavedWeChatBridge): { url: string; useLocalToken: boolean } | null {
  if (saved.targetKind === "direct") {
    const url = (saved.directUrl || "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(url)) return null;
    return { url, useLocalToken: false };
  }
  const base = activeApiBase.trim().replace(/\/+$/, "");
  if (!base) return null;
  if (saved.targetKind === "local") {
    return { url: base, useLocalToken: managedHost && Boolean(localToken) };
  }
  return {
    url: `${base}/api/peers/${encodeURIComponent(saved.deviceKey)}`,
    useLocalToken: managedHost && Boolean(localToken),
  };
}

async function stopBridgeProcess(entry: LiveWeChatBridge, timeoutMs = 3000): Promise<void> {
  if (entry.restartTimer) {
    clearTimeout(entry.restartTimer);
    entry.restartTimer = null;
  }
  const proc = entry.proc;
  entry.proc = null;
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
      setTimeout(done, 400);
    }, timeoutMs);
    try {
      proc.stdin.write(JSON.stringify({ cmd: "stop" }) + "\n");
      proc.stdin.end();
    } catch {
      killProcessTree(proc);
      setTimeout(done, 200);
    }
  });
}

function spawnBridgeWorker(entry: LiveWeChatBridge, token: string): void {
  if (quitting || entry.stopping) return;
  const runtime = resolveBridgeRuntime();
  if (!runtime) {
    entry.connected = false;
    entry.wechatStatus = "stopped";
    entry.error = "当前桌面端未包含内置微信连接组件";
    broadcastWeChatBridgeState();
    return;
  }
  const target = resolveBridgeTargetUrl(entry.saved);
  if (!target) {
    entry.connected = false;
    entry.wechatStatus = "starting";
    entry.error = "正在等待桌面端后台就绪…";
    broadcastWeChatBridgeState();
    return;
  }
  const hostName = os.hostname() || "ServiceAgent-Desktop";
  const env = pythonChildEnv({
    PYTHONPATH: runtime.backendDir,
    PCA_BRIDGE_TOKEN: token,
  });
  if (target.useLocalToken && localToken) {
    env.PCA_LOCAL_TOKEN = localToken;
  } else {
    delete env.PCA_LOCAL_TOKEN;
  }
  const args = [
    runtime.scriptPath,
    "--server",
    target.url,
    "--account",
    entry.saved.accountId,
    "--host",
    hostName,
    "--poll-timeout",
    "15",
    "--status-json",
    "--watch-stdin",
  ];
  const child = spawn(runtime.python, args, {
    cwd: runtime.backendDir,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  entry.proc = child;
  entry.wechatStatus = "starting";
  entry.error = null;
  broadcastWeChatBridgeState();

  let outBuf = "";
  let errBuf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    outBuf += chunk;
    let idx = outBuf.indexOf("\n");
    while (idx >= 0) {
      const line = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      idx = outBuf.indexOf("\n");
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as {
          event?: string;
          connected?: boolean;
          wechat_status?: string;
          wechat_account?: string;
          wechat_version?: string;
          platform?: string;
          gui_backend?: string;
          error?: string | null;
        };
        if (msg.event === "bridge_state" && entry.proc === child) {
          entry.connected = Boolean(msg.connected);
          if (entry.connected) entry.backoffMs = 2000;
          const ws = msg.wechat_status;
          entry.wechatStatus =
            ws === "logged_in" || ws === "waiting_login" || ws === "not_running" || ws === "unknown"
              ? ws
              : "unknown";
          entry.wechatAccount = typeof msg.wechat_account === "string" ? msg.wechat_account : "";
          entry.wechatVersion = typeof msg.wechat_version === "string" ? msg.wechat_version : entry.wechatVersion;
          entry.platform = typeof msg.platform === "string" ? msg.platform : process.platform;
          entry.guiBackend = typeof msg.gui_backend === "string" ? msg.gui_backend : "";
          entry.error = sanitizeBridgeError(typeof msg.error === "string" ? msg.error : null);
          broadcastWeChatBridgeState();
        }
      } catch {
        /* ignore non-JSON lines */
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    errBuf = (errBuf + chunk).slice(-1500);
  });
  child.once("error", (err) => {
    if (entry.proc !== child) return;
    entry.proc = null;
    entry.connected = false;
    entry.wechatStatus = "stopped";
    entry.error = sanitizeBridgeError(`启动内置微信连接器失败：${err.message}`, "启动内置微信连接器失败");
    broadcastWeChatBridgeState();
  });
  child.once("exit", (code) => {
    if (entry.proc !== child) return;
    entry.proc = null;
    entry.connected = false;
    if (entry.stopping || quitting) {
      entry.wechatStatus = "stopped";
      broadcastWeChatBridgeState();
      return;
    }
    entry.wechatStatus = "starting";
    const tail = errBuf.trim().split("\n").slice(-1)[0] || "";
    const fallback = `内置微信连接进程意外退出（code=${code}），正在自动重连…`;
    entry.error = sanitizeBridgeError(tail, fallback) || fallback;
    broadcastWeChatBridgeState();
    const waitMs = entry.backoffMs;
    entry.backoffMs = Math.min(15000, Math.round(entry.backoffMs * 2));
    entry.restartTimer = setTimeout(() => {
      entry.restartTimer = null;
      const latestToken = readBridgeTokens()[entry.saved.accountId];
      if (!entry.stopping && !quitting && latestToken) {
        spawnBridgeWorker(entry, latestToken);
      }
    }, waitMs);
  });
}

function saveBridgesToConfig() {
  const list = [...wechatBridges.values()].filter((b) => !b.stopping).map((b) => b.saved);
  config = { ...config, wechatBridges: list };
  saveConfig(config);
}

async function startWeChatBridge(req: DesktopWeChatBridgeStartRequest): Promise<DesktopWeChatBridgeState> {
  const accountId = String(req?.accountId || "").trim();
  const token = String(req?.token || "").trim();
  const targetKind = req?.targetKind;
  if (!accountId || !ACCOUNT_ID_RE.test(accountId)) throw new Error("微信账号 ID 不合法");
  if (!token) throw new Error("缺少微信连接密钥");
  if (targetKind !== "local" && targetKind !== "peer" && targetKind !== "direct") {
    throw new Error("不支持的目标连接方式");
  }
  const directUrl =
    targetKind === "direct" && typeof req.directUrl === "string" && /^https?:\/\//i.test(req.directUrl.trim())
      ? req.directUrl.trim().replace(/\/+$/, "")
      : undefined;
  if (targetKind === "direct" && !directUrl) {
    throw new Error("直连模式缺少合法的服务端地址");
  }
  const saved: SavedWeChatBridge = {
    accountId,
    accountName: String(req.accountName || accountId).trim() || accountId,
    deviceKey: String(req.deviceKey || "local").trim() || "local",
    deviceName: String(req.deviceName || "").trim(),
    targetKind,
    ...(directUrl ? { directUrl } : {}),
  };
  const existing = wechatBridges.get(accountId);
  if (existing) {
    existing.stopping = true;
    await stopBridgeProcess(existing);
  }
  setBridgeToken(accountId, token);
  const entry: LiveWeChatBridge = {
    saved,
    proc: null,
    stopping: false,
    restartTimer: null,
    backoffMs: 2000,
    connected: false,
    wechatStatus: "starting",
    wechatAccount: "",
    wechatVersion: "",
    platform: process.platform,
    guiBackend: "",
    error: null,
  };
  wechatBridges.set(accountId, entry);
  saveBridgesToConfig();
  spawnBridgeWorker(entry, token);
  return currentWeChatBridgeState();
}

async function stopWeChatBridge(accountId: string, opts?: { forget?: boolean }): Promise<DesktopWeChatBridgeState> {
  const cleanId = String(accountId || "").trim();
  const entry = wechatBridges.get(cleanId);
  if (entry) {
    entry.stopping = true;
    await stopBridgeProcess(entry);
    if (opts?.forget !== false) {
      wechatBridges.delete(cleanId);
    }
  }
  if (opts?.forget !== false) {
    setBridgeToken(cleanId, null);
    saveBridgesToConfig();
  }
  broadcastWeChatBridgeState();
  return currentWeChatBridgeState();
}

async function stopAllWeChatBridges(): Promise<void> {
  const tasks: Promise<void>[] = [];
  for (const entry of wechatBridges.values()) {
    entry.stopping = true;
    tasks.push(stopBridgeProcess(entry));
  }
  await Promise.all(tasks);
}

async function restoreSavedWeChatBridges(): Promise<void> {
  const savedList = config.wechatBridges ?? [];
  if (!savedList.length) return;
  const tokens = readBridgeTokens();
  let hadLegacyHint = false;
  for (const saved of savedList) {
    const token = tokens[saved.accountId];
    if (!token) {
      if (legacyKeychainAccounts.has(saved.accountId)) {
        wechatBridges.set(saved.accountId, {
          saved,
          proc: null,
          stopping: true,
          restartTimer: null,
          backoffMs: 2000,
          connected: false,
          wechatStatus: "stopped",
          wechatAccount: "",
          wechatVersion: "",
          platform: process.platform,
          guiBackend: "",
          error: "已移除钥匙串弹窗依赖，请重新点击一次「一键连接」以刷新本机凭证。",
        });
        hadLegacyHint = true;
      }
      continue;
    }
    const prev = wechatBridges.get(saved.accountId);
    if (prev) {
      prev.stopping = true;
      await stopBridgeProcess(prev);
    }
    const entry: LiveWeChatBridge = {
      saved,
      proc: null,
      stopping: false,
      restartTimer: null,
      backoffMs: 2000,
      connected: false,
      wechatStatus: "starting",
      wechatAccount: "",
      wechatVersion: "",
      platform: process.platform,
      guiBackend: "",
      error: null,
    };
    wechatBridges.set(saved.accountId, entry);
    spawnBridgeWorker(entry, token);
  }
  if (hadLegacyHint) broadcastWeChatBridgeState();
}

// ---------------------------------------------------------------- 内置 Python 宿主托管

/**
 * 所有 Python 子进程（内置后台、微信桥、依赖探测）统一用这份环境启动。
 * PYTHONDONTWRITEBYTECODE=1：安装后的 Resources/backend 与 Resources/python 已被 codesign 封存，
 * Python 默认导入时会在源码旁写 __pycache__，首次运行就让 `codesign --verify --strict` 报 "file added"。
 * 字节码已在打包阶段用内置解释器预编译（scripts/stage_desktop_backend.py），运行期只读不写。
 * 子进程继承此变量，后台再起的 Python 子进程同样不写。tests/test_desktop_bundle_bytecode.py 守护。
 */
function pythonChildEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: extendedPath(),
    PYTHONUTF8: "1",
    ...extra,
    PYTHONDONTWRITEBYTECODE: "1",
  };
  if (app.isPackaged) env.PCA_BUNDLED_RUNTIME = "1";
  else delete env.PCA_BUNDLED_RUNTIME;
  return env;
}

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
  const workspaceDir = config.workspaceDir || config.legacyDataDir || path.join(root, "workspace");
  let dbPath = path.join(root, "console.db");
  if (config.workspaceDir && existsSync(path.join(config.workspaceDir, ".data", "console.db"))) {
    dbPath = path.join(config.workspaceDir, ".data", "console.db");
  } else if (config.legacyDataDir) {
    const isolated = path.join(config.legacyDataDir, ".data", "console.db");
    const legacy = path.join(path.dirname(config.legacyDataDir), "data", "console.db");
    if (existsSync(isolated)) dbPath = isolated;
    else if (existsSync(legacy)) dbPath = legacy;
  }
  mkdirSync(deviceDir, { recursive: true });
  return { root, deviceDir, workspaceDir, dbPath };
}

let migratingWorkspace = false;
const IGNORED_DIR_ENTRIES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

function isSameOrNestedPath(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function countRegularFiles(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIR_ENTRIES.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += countRegularFiles(full);
    else if (entry.isFile() || entry.isSymbolicLink()) total += 1;
  }
  return total;
}

function canonicalPath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return existsSync(resolved) ? realpathSync(resolved) : resolved;
  } catch {
    return resolved;
  }
}

async function migrateWorkspaceTo(rawTarget: string): Promise<DesktopWorkspaceMigrationResult> {
  if (migratingWorkspace) return { ok: false, error: "正在迁移工作区，请稍候" };
  if (!managedHost || activeRole !== "agent") {
    return { ok: false, error: "仅本机作为 AI 服务端运行时支持迁移工作区" };
  }
  const trimmed = rawTarget.trim();
  if (!trimmed) return { ok: false, error: "未指定目标文件夹" };

  const prevWorkspaceDir = config.workspaceDir ?? null;
  const { deviceDir, workspaceDir: rawSource } = agentDataDirs();
  const source = canonicalPath(rawSource);
  const canonDeviceDir = canonicalPath(deviceDir);
  let target = canonicalPath(trimmed);

  if (source === target) return { ok: false, error: "目标文件夹与当前工作区相同" };
  if (isSameOrNestedPath(source, target)) return { ok: false, error: "不能迁移到当前工作区的子文件夹内" };
  if (isSameOrNestedPath(target, source)) return { ok: false, error: "目标文件夹不能包含当前工作区" };
  if (isSameOrNestedPath(target, canonDeviceDir) || isSameOrNestedPath(canonDeviceDir, target)) {
    return { ok: false, error: "目标文件夹不能与设备身份目录重叠，请选择独立的文件夹" };
  }

  try {
    mkdirSync(target, { recursive: true });
    target = canonicalPath(target);
    if (source === target) return { ok: false, error: "目标文件夹与当前工作区相同" };
    if (isSameOrNestedPath(source, target)) return { ok: false, error: "不能迁移到当前工作区的子文件夹内" };
    if (isSameOrNestedPath(target, source)) return { ok: false, error: "目标文件夹不能包含当前工作区" };
    if (isSameOrNestedPath(target, canonDeviceDir) || isSameOrNestedPath(canonDeviceDir, target)) {
      return { ok: false, error: "目标文件夹不能与设备身份目录重叠，请选择独立的文件夹" };
    }
    if (!statSync(target).isDirectory()) return { ok: false, error: "所选路径不是文件夹" };
    const existing = readdirSync(target).filter((name) => !IGNORED_DIR_ENTRIES.has(name));
    if (existing.length > 0) {
      return { ok: false, error: "目标文件夹不为空，请选择空文件夹或在目录中新建子文件夹后再迁移" };
    }
    const probe = path.join(target, `.pca-write-probe-${crypto.randomBytes(4).toString("hex")}`);
    writeFileSync(probe, "ok", "utf8");
    rmSync(probe, { force: true });
  } catch (err) {
    return { ok: false, error: `目标文件夹不可写入：${err instanceof Error ? err.message : String(err)}` };
  }

  migratingWorkspace = true;
  let copiedFiles = 0;
  try {
    hostStatus = "switching";
    hostError = null;
    broadcastDesktopState();

    // 1. 优雅停止本地 Python 宿主，确保无文件写入竞争
    await stopHost();

    // 2. 跨卷安全复制并核验文件数量
    if (existsSync(source)) {
      const expected = countRegularFiles(source);
      await cp(source, target, { recursive: true, preserveTimestamps: true, force: true });
      copiedFiles = countRegularFiles(target);
      if (copiedFiles < expected) {
        throw new Error(`文件校验不一致（预期 ${expected} 项，实际复制 ${copiedFiles} 项）`);
      }
    }

    // 3. 保存新路径并重启本地服务
    config = { ...config, workspaceDir: target };
    saveConfig(config);
    await startHost(activeRole);
    const live = currentDesktopState();
    if (live.hostStatus !== "ready") {
      throw new Error(live.error || "切换到新工作区后本地服务启动失败");
    }

    // 4. 仅在新目录服务确认就绪后，将原工作区安全移入废纸篓（保留可恢复性）
    let trashedOld = false;
    if (existsSync(source)) {
      try {
        await shell.trashItem(source);
        trashedOld = true;
      } catch (trashErr) {
        console.warn("原工作区移入废纸篓失败（数据已安全保留在新目录）", trashErr);
      }
    }
    return { ok: true, from: source, to: target, trashedOld, copiedFiles };
  } catch (err) {
    // 原子回滚：恢复旧配置、清理目标目录残留并拉回原服务
    config = { ...config, workspaceDir: prevWorkspaceDir };
    saveConfig(config);
    try {
      for (const entry of readdirSync(target)) {
        if (!IGNORED_DIR_ENTRIES.has(entry)) rmSync(path.join(target, entry), { recursive: true, force: true });
      }
    } catch {
      /* ignore rollback cleanup errors */
    }
    await startHost(activeRole).catch(() => {});
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    migratingWorkspace = false;
  }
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
    void restoreSavedWeChatBridges();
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

  const env = pythonChildEnv({
    PYTHONPATH: runtime.backendDir,
    PCA_DEVICE_DIR: deviceDir,
    PCA_WORKSPACE: workspaceDir,
    PCA_DB: dbPath,
    PCA_LOCAL_TOKEN: localToken,
    PCA_BIND_HOST: bindHost,
    PORT: String(desiredPort),
  });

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

  const isPortBindError = (err: unknown): boolean => {
    const msg = err instanceof Error ? err.message : String(err);
    return /error while attempting to bind|address already in use|eaddrinuse|errno 98|errno 48|errno 10048|errno 10013|winerror 10048|winerror 10013|only one usage of each socket address/i.test(
      msg,
    );
  };

  let started: { proc: ChildProcessWithoutNullStreams; port: number };
  try {
    try {
      started = await trySpawn(desiredPort);
    } catch (err) {
      // 仅当端口被其他非 ServiceAgent 进程占用/绑定失败时自动回退到空闲端口并记住；
      // 超时、锁占用或启动异常直接报错，避免再白等 20s 或误改 config.port。
      if (isPortBindError(err) && !String(err).includes("已被其他实例占用")) {
        started = await trySpawn(0);
      } else {
        throw err;
      }
    }
  } catch (err) {
    hostStatus = "error";
    hostError = err instanceof Error ? err.message : String(err);
    updatePowerBlocker();
    broadcastDesktopState();
    throw err;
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
  void restoreSavedWeChatBridges();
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
  closePermissionHelperWindow();
  if (closePromptFallbackTimer) {
    clearTimeout(closePromptFallbackTimer);
    closePromptFallbackTimer = null;
  }
  quitInFlight = (async () => {
    try {
      await stopAllWeChatBridges();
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
    detail: "最小化到托盘后将继续自动回复消息；完全退出会停止本机 AI 服务端。",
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
    e.preventDefault();
    if (hasActiveWeChatBridge()) {
      win?.hide();
      if (!notifiedBridgeHide && Notification.isSupported()) {
        notifiedBridgeHide = true;
        new Notification({
          title: APP_NAME,
          body: "已最小化到系统托盘，本机微信继续保持在线收发；如需完全退出请在托盘右键选择「完全退出」。",
        }).show();
      }
      return;
    }
    // 纯遥控模式且未托管本机微信：macOS 隐藏窗口，Windows/Linux 先核验未保存草稿后退出
    if (process.platform === "darwin") {
      win?.hide();
    } else {
      requestQuitWithUnsavedGuard();
    }
    return;
  }
  // AI 服务端模式：按用户偏好执行或弹出确认窗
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

// ---------------------------------------------------------------- 沉浸式窗口外壳（无原生标题栏）
//
// macOS：hiddenInset 隐藏标题栏，红黄绿交通灯独占侧栏 48px 顶部行左侧（与主区各栏顶栏同高，垂直中心 y=24）。
//   Electron 把按钮帧垂直居中在高 (帧高 + 2y) 的容器里，中心 = y + 帧高/2，故 y = (48 − 帧高)/2。
//   macOS 26+ 按钮帧 14×14、步距 23（本机 macOS 27 实测），x=14 时占 14–74px；更早版本帧 14×16、步距 20，占 14–68px。
//   渲染层收起态侧栏宽 88px，交通灯左右各留 14px（见 web/src/index.css）。
// Windows：hidden + titleBarOverlay，右上角保留系统最小化/最大化/关闭（支持 Win11 贴靠布局），
//   覆盖层背景透明、图标色随应用主题同步；渲染层用 env(titlebar-area-*) 计算右上角安全区。
// Linux：保留系统窗口装饰，只隐藏无用的默认菜单栏。
// 以上几何常量与 web/src/platform/chrome.ts 保持一致。

const IS_MAC = process.platform === "darwin";
const IS_WIN = process.platform === "win32";
const TITLEBAR_HEIGHT = 48;
const MAC_LIGHT_FRAME_H = IS_MAC && Number.parseInt(os.release(), 10) >= 25 ? 14 : 16;
const MAC_TRAFFIC_LIGHTS = { x: 14, y: (TITLEBAR_HEIGHT - MAC_LIGHT_FRAME_H) / 2 } as const;
const WIN_TITLEBAR_HEIGHT = TITLEBAR_HEIGHT;
const WIN_OVERLAY_COLOR = "#00000000";
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

type WindowAppearance = "light" | "dark" | "system";
interface WindowThemeRequest {
  appearance: WindowAppearance;
  dark: boolean;
  background: string;
  symbol: string;
}

const defaultWindowTheme = (): WindowThemeRequest => {
  const dark = nativeTheme.shouldUseDarkColors;
  return { appearance: "system", dark, background: dark ? "#000000" : "#fafafa", symbol: dark ? "#f5f5f5" : "#27272a" };
};
// 延迟到首次创建窗口（app ready 之后）再读取系统深浅，避免在 ready 前访问 nativeTheme
let windowTheme: WindowThemeRequest | null = null;
const currentWindowTheme = () => (windowTheme ??= defaultWindowTheme());

function parseWindowTheme(raw: unknown): WindowThemeRequest | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  const appearance = p.appearance === "light" || p.appearance === "dark" || p.appearance === "system" ? p.appearance : null;
  const background = typeof p.background === "string" && HEX_COLOR_RE.test(p.background) ? p.background : null;
  const symbol = typeof p.symbol === "string" && HEX_COLOR_RE.test(p.symbol) ? p.symbol : null;
  if (!appearance || !background || !symbol) return null;
  return { appearance, dark: p.dark === true, background, symbol };
}

/** 渲染层切换外观 / 配色后同步：原生控件深浅、窗口底色、Windows 右上角按钮图标色 */
function applyWindowTheme(next: WindowThemeRequest) {
  windowTheme = next;
  // 让原生菜单、对话框、macOS 交通灯失焦态等跟随应用内外观；"system" 时恢复跟随系统
  if (nativeTheme.themeSource !== next.appearance) nativeTheme.themeSource = next.appearance;
  if (!win || win.isDestroyed()) return;
  win.setBackgroundColor(next.background);
  if (IS_WIN) {
    try {
      win.setTitleBarOverlay({ color: WIN_OVERLAY_COLOR, symbolColor: next.symbol, height: WIN_TITLEBAR_HEIGHT });
    } catch (err) {
      console.error("更新标题栏覆盖层失败：", err);
    }
  }
}

const currentWindowChrome = () => ({
  platform: process.platform,
  fullscreen: !!win && !win.isDestroyed() && win.isFullScreen(),
});

function broadcastWindowChrome() {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send("pca:window-chrome", currentWindowChrome());
}

/** 各平台窗口外壳参数：macOS 交通灯内嵌、Windows 覆盖层、Linux 系统装饰 */
function windowChromeOptions(): Electron.BrowserWindowConstructorOptions {
  if (IS_MAC) return { titleBarStyle: "hiddenInset", trafficLightPosition: { ...MAC_TRAFFIC_LIGHTS } };
  if (IS_WIN) {
    return {
      titleBarStyle: "hidden",
      titleBarOverlay: { color: WIN_OVERLAY_COLOR, symbolColor: currentWindowTheme().symbol, height: WIN_TITLEBAR_HEIGHT },
      autoHideMenuBar: true,
    };
  }
  return { autoHideMenuBar: true };
}

/**
 * 应用菜单：macOS 保留标准菜单以承载 ⌘C/V/X/A/Z、⌘W/Q/H/M 等系统快捷键；
 * Windows / Linux 去掉无用的 File/Edit/View/Window 菜单栏（输入框 Ctrl+C/V/X/A/Z 由 Chromium 原生处理，Ctrl+K 由页面处理）。
 */
function setupApplicationMenu() {
  if (!IS_MAC) {
    Menu.setApplicationMenu(null);
    return;
  }
  const view: Electron.MenuItemConstructorOptions[] = [
    ...(DEV ? [{ role: "reload" } as const, { role: "toggleDevTools" } as const, { type: "separator" } as const] : []),
    { role: "resetZoom" },
    { role: "zoomIn" },
    { role: "zoomOut" },
    { type: "separator" },
    { role: "togglefullscreen" },
  ];
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: "appMenu" },
      { role: "editMenu" },
      { label: "显示", submenu: view },
      { role: "windowMenu" },
    ]),
  );
}

/** Windows / Linux 去掉菜单后补回缩放快捷键（开发模式另含 F12 / Ctrl+Shift+I / Ctrl+R） */
function setupWindowShortcuts(target: BrowserWindow) {
  if (IS_MAC) return;
  target.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const wc = target.webContents;
    const key = input.key.toLowerCase();
    if (DEV && (input.key === "F12" || (input.control && input.shift && key === "i"))) {
      wc.toggleDevTools();
      event.preventDefault();
      return;
    }
    if (DEV && input.control && !input.shift && key === "r") {
      wc.reload();
      event.preventDefault();
      return;
    }
    if (!input.control || input.alt || input.meta) return;
    if (key === "=" || key === "+") {
      wc.setZoomLevel(Math.min(wc.getZoomLevel() + 0.5, 3));
    } else if (key === "-" || key === "_") {
      wc.setZoomLevel(Math.max(wc.getZoomLevel() - 0.5, -3));
    } else if (key === "0") {
      wc.setZoomLevel(0);
    } else {
      return;
    }
    event.preventDefault();
  });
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
    // 首屏同步平台标识：theme-boot.js 在 React 挂载前写入 <html data-desktop / data-chrome>，杜绝顶栏布局闪烁
    `--pca-platform=${process.platform}`,
  ];
  if (localToken) extraArgs.push(`--pca-local-token=${localToken}`);

  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: APP_NAME,
    show: false,
    backgroundColor: currentWindowTheme().background,
    icon: resource("icon.png"),
    ...windowChromeOptions(),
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
  if (!IS_MAC) win.setMenuBarVisibility(false);
  setupWindowShortcuts(win);
  win.once("ready-to-show", () => win?.show());
  win.on("enter-full-screen", broadcastWindowChrome);
  win.on("leave-full-screen", broadcastWindowChrome);
  win.on("focus", () => {
    broadcastPermissionGuide(false);
  });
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
        ? "AI 服务端运行中"
        : "AI 服务端启动中…"
      : "远程遥控模式";
  const bridgeItems: Electron.MenuItemConstructorOptions[] = [];
  for (const item of wechatBridges.values()) {
    if (item.stopping) continue;
    const statusText = item.connected
      ? item.wechatStatus === "logged_in"
        ? `已连接${item.wechatAccount ? `（${item.wechatAccount}）` : ""}`
        : item.wechatStatus === "waiting_login"
          ? "等待扫码登录微信"
          : "请先打开电脑微信"
      : "连接中…";
    bridgeItems.push({ label: `本机微信 · ${item.saved.accountName}：${statusText}`, enabled: false });
  }
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: roleTitle, enabled: false },
      ...bridgeItems,
      { type: "separator" },
      { label: "显示窗口", click: showWindow },
      {
        label: "系统权限…",
        click: () => {
          if (process.platform === "darwin") {
            void openPermissionHelperWindow();
          } else {
            showWindow();
            win?.webContents.send("pca:open-permission-onboarding");
          }
        },
      },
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

const isPermHelper = (e: IpcMainEvent | IpcMainInvokeEvent) =>
  permHelperWin !== null &&
  !permHelperWin.isDestroyed() &&
  e.sender === permHelperWin.webContents &&
  e.senderFrame === e.sender.mainFrame;

const trustedOrHelper = (e: IpcMainEvent | IpcMainInvokeEvent) => trusted(e) || isPermHelper(e);

const VALID_PERM_TARGETS = new Set<DesktopPermissionTarget>([
  "accessibility",
  "screen_recording",
  "automation",
  "windows_accessibility",
  "windows_apps",
  "linux_accessibility",
]);
function parsePermTarget(raw: unknown): DesktopPermissionTarget | undefined {
  if (typeof raw !== "string") return undefined;
  return VALID_PERM_TARGETS.has(raw as DesktopPermissionTarget) ? (raw as DesktopPermissionTarget) : undefined;
}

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
  ipcMain.handle("pca:window-chrome", (e) => {
    if (!trusted(e)) throw new Error("Untrusted caller");
    return currentWindowChrome();
  });
  ipcMain.on("pca:window-theme", (e, raw: unknown) => {
    if (!trusted(e)) return;
    const next = parseWindowTheme(raw);
    if (next) applyWindowTheme(next);
  });
  ipcMain.handle("pca:wechat-bridge-state", (e) => {
    if (!trusted(e)) throw new Error("Untrusted caller");
    return currentWeChatBridgeState();
  });
  ipcMain.handle("pca:wechat-bridge-start", async (e, req: unknown) => {
    if (!trusted(e)) throw new Error("Untrusted caller");
    return startWeChatBridge(req as DesktopWeChatBridgeStartRequest);
  });
  ipcMain.handle("pca:wechat-bridge-stop", async (e, accountId: unknown) => {
    if (!trusted(e)) throw new Error("Untrusted caller");
    return stopWeChatBridge(String(accountId ?? ""), { forget: true });
  });
  ipcMain.handle("pca:wechat-bridge-permission", (e, prompt: unknown) => {
    if (!trusted(e)) throw new Error("Untrusted caller");
    const granted = checkAccessibilityPermission(Boolean(prompt));
    broadcastPermissionGuide(true);
    broadcastWeChatBridgeState();
    return { granted, platform: process.platform };
  });
  ipcMain.handle("pca:perm-guide", (e, refresh: unknown) => {
    if (!trustedOrHelper(e)) throw new Error("Untrusted caller");
    return broadcastPermissionGuide(Boolean(refresh));
  });
  ipcMain.handle("pca:perm-app-icon", (e) => {
    if (!trustedOrHelper(e)) throw new Error("Untrusted caller");
    return getAppIconDataUrl();
  });
  ipcMain.handle("pca:perm-open-settings", async (e, target: unknown) => {
    if (!trustedOrHelper(e)) throw new Error("Untrusted caller");
    const parsed = parsePermTarget(target);
    if (!parsed) throw new Error("Invalid permission target");
    // 用户在浮条上手动点标签：以用户选择为准
    if (isPermHelper(e)) setPermHelperTarget(parsed);
    return openPermissionSettings(parsed);
  });
  ipcMain.handle("pca:perm-open-helper", async (e, target: unknown) => {
    if (!trusted(e)) throw new Error("Untrusted caller");
    return openPermissionHelperWindow(parsePermTarget(target));
  });
  // 「授权」按钮：能弹系统提示的先弹提示，再按需打开设置；返回结果供前端回写 status
  ipcMain.handle("pca:perm-request", async (e, target: unknown) => {
    if (!trusted(e)) throw new Error("Untrusted caller");
    const parsed = parsePermTarget(target);
    if (!parsed) throw new Error("Invalid permission target");
    const fallback = { nativePrompted: false, openedSettings: false, granted: false };
    const res = process.platform === "darwin"
      ? await requestMacPermission(parsed).catch(() => fallback)
      : await openPermissionSettings(parsed)
        .then((r) => ({ ...fallback, openedSettings: r.opened }))
        .catch(() => fallback);
    return { ...res, guide: broadcastPermissionGuide(true) };
  });
  ipcMain.handle("pca:perm-close-helper", (e) => {
    if (!trustedOrHelper(e)) throw new Error("Untrusted caller");
    closePermissionHelperWindow();
  });
  ipcMain.handle("pca:perm-reveal-app", (e) => {
    if (!trustedOrHelper(e)) throw new Error("Untrusted caller");
    return revealAppInFinder();
  });
  ipcMain.on("pca:perm-drag-app", (e) => {
    if (!trustedOrHelper(e)) return;
    handleStartDragApp(e.sender);
  });
  ipcMain.handle("pca:perm-relaunch", async (e) => {
    if (!trustedOrHelper(e)) throw new Error("Untrusted caller");
    await relaunchGracefully();
  });
  ipcMain.handle("pca:perm-focus-main", (e) => {
    if (!trustedOrHelper(e)) throw new Error("Untrusted caller");
    showWindow();
  });
  ipcMain.handle("pca:set-auto-launch", (e, enabled: unknown) => {
    if (!trusted(e)) throw new Error("Untrusted caller");
    const next = setAutoLaunchEnabled(Boolean(enabled));
    broadcastWeChatBridgeState();
    return { enabled: next };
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
  ipcMain.handle("pca:pick-workspace-folder", async (e) => {
    if (!trusted(e)) throw new Error("Untrusted caller");
    const opts: Electron.OpenDialogOptions = {
      title: "选择新的工作区文件夹",
      buttonLabel: "选择此文件夹",
      defaultPath: path.dirname(agentDataDirs().workspaceDir),
      properties: ["openDirectory", "createDirectory", "promptToCreate"],
    };
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || !res.filePaths[0]) return { cancelled: true };
    return { cancelled: false, path: res.filePaths[0] };
  });
  ipcMain.handle("pca:migrate-workspace", async (e, targetDir: unknown) => {
    if (!trusted(e)) throw new Error("Untrusted caller");
    return migrateWorkspaceTo(String(targetDir ?? ""));
  });
  ipcMain.handle("pca:open-workspace-folder", async (e) => {
    if (!trusted(e)) throw new Error("Untrusted caller");
    const dir = agentDataDirs().workspaceDir;
    if (!existsSync(dir)) return { ok: false };
    const err = await shell.openPath(dir);
    return { ok: !err };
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
  screenGrantedAtBoot = checkScreenCapturePermission();
  setupApplicationMenu();
  setupIpc();
  setupDownloads();
  setupTray();

  // 首次启动未选角色时先以轻量 remote 模式启动登录通道，绝不提前启动本地 AI 员工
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
    if (hostProc || hasActiveWeChatBridge()) e.preventDefault();
    return;
  }
  // ⌘Q 等系统退出请求先经过未保存草稿保护，再优雅停服
  e.preventDefault();
  requestQuitWithUnsavedGuard();
});
app.on("activate", () => showWindow());
app.on("window-all-closed", () => {
  if (process.platform !== "darwin" || quitting) {
    if (!quitDone && (hostProc || hasActiveWeChatBridge())) void quitGracefully();
    else app.quit();
  }
});
