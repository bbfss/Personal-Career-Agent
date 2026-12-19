// 预加载脚本（sandbox）：只通过 contextBridge 暴露最小 API，前端用 window.pcaDesktop 检测桌面端。
// 接口与 web/src/platform/desktop.ts 的 PcaDesktop 保持一致。
import { contextBridge, ipcRenderer, webFrame, type IpcRendererEvent } from "electron";

export type DesktopRole = "agent" | "remote";
export type CloseBehavior = "ask" | "minimize" | "quit";
export type DesktopWeChatBridgeTargetKind = "local" | "peer" | "direct";

export type DesktopPermissionKey =
  | "accessibility"
  | "screen_recording"
  | "automation"
  | "uia_automation"
  | "wechat_installed"
  | "display_session"
  | "atspi_accessibility"
  | "x11_tools";

export type DesktopPermissionStatus = "granted" | "missing" | "attention" | "unsupported";

export type DesktopPermissionTarget =
  | "accessibility"
  | "screen_recording"
  | "automation"
  | "windows_accessibility"
  | "windows_apps"
  | "linux_accessibility";

export interface DesktopPermissionItem {
  key: DesktopPermissionKey;
  title: string;
  description: string;
  required: boolean;
  status: DesktopPermissionStatus;
  actionLabel?: string;
  settingsTarget?: DesktopPermissionTarget;
  command?: string;
  hint?: string;
}

export interface DesktopPermissionGuide {
  platform: string;
  ready: boolean;
  needsRestart: boolean;
  appPath: string | null;
  canDragApp: boolean;
  supportsFloatingHelper: boolean;
  helperOpen: boolean;
  items: DesktopPermissionItem[];
  summary: string;
}

export interface DesktopPermissionRequestResult {
  /** 已触发系统原生提示（用户可能需要在系统弹窗里点允许） */
  nativePrompted: boolean;
  /** 已自动打开对应系统设置面板 */
  openedSettings: boolean;
  /** 请求后立即探测到的授权状态 */
  granted: boolean;
  /** 请求后的最新引导状态，前端直接回写 */
  guide: DesktopPermissionGuide;
}

export interface DesktopWeChatBridgeStartRequest {
  accountId: string;
  accountName: string;
  deviceKey: string;
  deviceName?: string;
  targetKind: DesktopWeChatBridgeTargetKind;
  directUrl?: string;
  token: string;
}

export interface DesktopWeChatBridgeEntry {
  accountId: string;
  accountName: string;
  deviceKey: string;
  deviceName: string;
  targetKind: DesktopWeChatBridgeTargetKind;
  directUrl?: string;
  running: boolean;
  connected: boolean;
  wechatStatus: "logged_in" | "waiting_login" | "not_running" | "unknown" | "starting" | "stopped";
  wechatAccount: string;
  wechatVersion?: string;
  platform: string;
  guiBackend: string;
  error: string | null;
}

export interface DesktopWeChatBridgeState {
  supported: boolean;
  platform: string;
  accessibilityGranted: boolean;
  screenCaptureGranted?: boolean;
  permissionGuide?: DesktopPermissionGuide;
  autoLaunch: boolean;
  bridges: DesktopWeChatBridgeEntry[];
}

export interface DesktopHostState {
  managed: boolean;
  role: DesktopRole | null;
  activeRole: DesktopRole;
  closeBehavior: CloseBehavior;
  hostStatus: "starting" | "ready" | "switching" | "error" | "external";
  apiBase: string;
  port: number;
  error?: string | null;
}

export interface DesktopWorkspaceMigrationResult {
  ok: boolean;
  from?: string;
  to?: string;
  trashedOld?: boolean;
  copiedFiles?: number;
  error?: string;
}

/** 沉浸式窗口外壳状态（macOS 全屏时交通灯隐藏，渲染层据此收回侧栏左侧避让） */
export interface DesktopWindowChrome {
  platform: string;
  fullscreen: boolean;
}

/** 渲染层主题同步到窗口外壳：原生深浅、窗口底色、Windows 右上角按钮图标色 */
export interface DesktopWindowTheme {
  appearance: "light" | "dark" | "system";
  dark: boolean;
  background: string;
  symbol: string;
}

const arg = (name: string) => {
  const p = `--${name}=`;
  return process.argv.find((a) => a.startsWith(p))?.slice(p.length) ?? "";
};

contextBridge.exposeInMainWorld("pcaDesktop", {
  defaultApiBase: arg("pca-api-base"),
  appVersion: arg("pca-app-version"),
  localToken: arg("pca-local-token") || undefined,
  managedHost: arg("pca-managed-host") === "1",
  platform: arg("pca-platform") || process.platform,
  getZoomFactor: () => webFrame.getZoomFactor(),
  getWindowChrome: () => ipcRenderer.invoke("pca:window-chrome") as Promise<DesktopWindowChrome>,
  onWindowChrome: (cb: (chrome: DesktopWindowChrome) => void) => {
    const h = (_e: IpcRendererEvent, chrome: DesktopWindowChrome) => cb(chrome);
    ipcRenderer.on("pca:window-chrome", h);
    return () => void ipcRenderer.removeListener("pca:window-chrome", h);
  },
  setWindowTheme: (theme: DesktopWindowTheme) =>
    ipcRenderer.send("pca:window-theme", {
      appearance: String(theme?.appearance ?? ""),
      dark: theme?.dark === true,
      background: String(theme?.background ?? ""),
      symbol: String(theme?.symbol ?? ""),
    }),
  notify: (title: string, body: string, contactId?: string, device?: string) =>
    ipcRenderer.send("pca:notify", {
      title: String(title),
      body: String(body),
      contactId: contactId ? String(contactId) : undefined,
      device: device ? String(device) : undefined,
    }),
  setBadge: (count: number) => ipcRenderer.send("pca:badge", Math.max(0, Math.floor(Number(count) || 0))),
  download: (url: string, filename?: string) =>
    ipcRenderer.send("pca:download", { url: String(url), filename: filename ? String(filename) : undefined }),
  onOpenConversation: (cb: (target: string | { device: string; id: string }) => void) => {
    const h = (_e: IpcRendererEvent, p: unknown) => {
      if (typeof p === "string") cb(p);
      else if (
        p &&
        typeof p === "object" &&
        typeof (p as { id?: unknown }).id === "string" &&
        typeof (p as { device?: unknown }).device === "string"
      ) {
        cb({ device: (p as { device: string }).device, id: (p as { id: string }).id });
      }
    };
    ipcRenderer.on("pca:open", h);
    return () => void ipcRenderer.removeListener("pca:open", h);
  },
  getDesktopState: () => ipcRenderer.invoke("pca:desktop-state") as Promise<DesktopHostState>,
  setRole: (role: DesktopRole) => ipcRenderer.invoke("pca:set-role", role) as Promise<DesktopHostState>,
  setCloseBehavior: (behavior: CloseBehavior) =>
    ipcRenderer.invoke("pca:set-close-behavior", behavior) as Promise<DesktopHostState>,
  pickWorkspaceFolder: () =>
    ipcRenderer.invoke("pca:pick-workspace-folder") as Promise<{ cancelled: boolean; path?: string }>,
  migrateWorkspace: (targetDir: string) =>
    ipcRenderer.invoke("pca:migrate-workspace", String(targetDir)) as Promise<DesktopWorkspaceMigrationResult>,
  openWorkspaceFolder: () =>
    ipcRenderer.invoke("pca:open-workspace-folder") as Promise<{ ok: boolean }>,
  respondClosePrompt: (action: "minimize" | "quit" | "cancel", remember: boolean) =>
    ipcRenderer.send("pca:close-prompt-reply", { action, remember: Boolean(remember) }),
  ackClosePrompt: () => ipcRenderer.send("pca:close-prompt-shown"),
  ackQuitGuard: (hasUnsaved: boolean) => ipcRenderer.send("pca:quit-guard-shown", { hasUnsaved: Boolean(hasUnsaved) }),
  replyQuitGuard: (proceed: boolean) => ipcRenderer.send("pca:quit-guard-reply", { proceed: Boolean(proceed) }),
  onDesktopState: (cb: (state: DesktopHostState) => void) => {
    const h = (_e: IpcRendererEvent, state: DesktopHostState) => cb(state);
    ipcRenderer.on("pca:desktop-state", h);
    return () => void ipcRenderer.removeListener("pca:desktop-state", h);
  },
  onClosePrompt: (cb: () => void) => {
    const h = () => cb();
    ipcRenderer.on("pca:close-prompt", h);
    return () => void ipcRenderer.removeListener("pca:close-prompt", h);
  },
  onQuitGuard: (cb: () => void) => {
    const h = () => cb();
    ipcRenderer.on("pca:quit-guard", h);
    return () => void ipcRenderer.removeListener("pca:quit-guard", h);
  },
  getWeChatBridgeState: () => ipcRenderer.invoke("pca:wechat-bridge-state") as Promise<DesktopWeChatBridgeState>,
  startWeChatBridge: (req: DesktopWeChatBridgeStartRequest) =>
    ipcRenderer.invoke("pca:wechat-bridge-start", req) as Promise<DesktopWeChatBridgeState>,
  stopWeChatBridge: (accountId: string) =>
    ipcRenderer.invoke("pca:wechat-bridge-stop", String(accountId)) as Promise<DesktopWeChatBridgeState>,
  checkWeChatBridgePermission: (prompt = false) =>
    ipcRenderer.invoke("pca:wechat-bridge-permission", Boolean(prompt)) as Promise<{ granted: boolean; platform: string }>,
  setAutoLaunch: (enabled: boolean) =>
    ipcRenderer.invoke("pca:set-auto-launch", Boolean(enabled)) as Promise<{ enabled: boolean }>,
  onWeChatBridgeState: (cb: (state: DesktopWeChatBridgeState) => void) => {
    const h = (_e: IpcRendererEvent, state: DesktopWeChatBridgeState) => cb(state);
    ipcRenderer.on("pca:wechat-bridge-state", h);
    return () => void ipcRenderer.removeListener("pca:wechat-bridge-state", h);
  },
  getPermissionGuide: (refresh = false) =>
    ipcRenderer.invoke("pca:perm-guide", Boolean(refresh)) as Promise<DesktopPermissionGuide>,
  openPermissionSettings: (target: DesktopPermissionTarget) =>
    ipcRenderer.invoke("pca:perm-open-settings", String(target)) as Promise<{ opened: boolean; message?: string }>,
  openPermissionHelper: (target?: DesktopPermissionTarget) =>
    ipcRenderer.invoke("pca:perm-open-helper", target ? String(target) : undefined) as Promise<DesktopPermissionGuide>,
  requestPermission: (target: DesktopPermissionTarget) =>
    ipcRenderer.invoke("pca:perm-request", String(target)) as Promise<DesktopPermissionRequestResult>,
  closePermissionHelper: () =>
    ipcRenderer.invoke("pca:perm-close-helper") as Promise<void>,
  revealAppInFinder: () =>
    ipcRenderer.invoke("pca:perm-reveal-app") as Promise<{ ok: boolean }>,
  startDragApp: () =>
    ipcRenderer.send("pca:perm-drag-app"),
  relaunchApp: () =>
    ipcRenderer.invoke("pca:perm-relaunch") as Promise<void>,
  onPermissionGuide: (cb: (guide: DesktopPermissionGuide) => void) => {
    const h = (_e: IpcRendererEvent, guide: DesktopPermissionGuide) => cb(guide);
    ipcRenderer.on("pca:permission-guide", h);
    return () => void ipcRenderer.removeListener("pca:permission-guide", h);
  },
  onOpenPermissionOnboarding: (cb: () => void) => {
    const h = () => cb();
    ipcRenderer.on("pca:open-permission-onboarding", h);
    return () => void ipcRenderer.removeListener("pca:open-permission-onboarding", h);
  },
});
