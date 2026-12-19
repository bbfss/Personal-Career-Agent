// Electron 桌面端：仅当 preload 注入了 window.pcaDesktop 时启用桌面宿主托管、通知、角标、下载与通知跳转；浏览器里不生效
import type {
  CloseBehavior,
  DesktopHostState,
  DesktopPermissionGuide,
  DesktopPermissionRequestResult,
  DesktopPermissionTarget,
  DesktopRole,
  DesktopWeChatBridgeStartRequest,
  DesktopWeChatBridgeState,
  DesktopWorkspaceMigrationResult,
  Platform,
  Ref,
  WindowTheme,
} from "../core";
import type { WindowChromeState } from "./chrome";

/** 与 desktop/preload.ts 暴露的 API 保持一致 */
export interface PcaDesktop {
  /** 打包版的默认服务器地址（设置页未填写时使用）；开发模式为空串，走 Vite 代理 */
  defaultApiBase: string;
  /** 安装包版本（app.getVersion()） */
  appVersion: string;
  localToken?: string;
  managedHost?: boolean;
  notify(title: string, body: string, contactId?: string, device?: string): void;
  setBadge(count: number): void;
  download(url: string, filename?: string): void;
  onOpenConversation(cb: (target: string | Ref) => void): () => void;
  getDesktopState?(): Promise<DesktopHostState>;
  setRole?(role: DesktopRole): Promise<DesktopHostState>;
  setCloseBehavior?(behavior: CloseBehavior): Promise<DesktopHostState>;
  pickWorkspaceFolder?(): Promise<{ cancelled: boolean; path?: string }>;
  migrateWorkspace?(targetDir: string): Promise<DesktopWorkspaceMigrationResult>;
  openWorkspaceFolder?(): Promise<{ ok: boolean }>;
  respondClosePrompt?(action: "minimize" | "quit" | "cancel", remember: boolean): void;
  ackClosePrompt?(): void;
  ackQuitGuard?(hasUnsaved: boolean): void;
  replyQuitGuard?(proceed: boolean): void;
  onDesktopState?(cb: (state: DesktopHostState) => void): () => void;
  onClosePrompt?(cb: () => void): () => void;
  onQuitGuard?(cb: () => void): () => void;
  getWeChatBridgeState?(): Promise<DesktopWeChatBridgeState>;
  startWeChatBridge?(req: DesktopWeChatBridgeStartRequest): Promise<DesktopWeChatBridgeState>;
  stopWeChatBridge?(accountId: string): Promise<DesktopWeChatBridgeState>;
  checkWeChatBridgePermission?(prompt?: boolean): Promise<{ granted: boolean; platform: string }>;
  setAutoLaunch?(enabled: boolean): Promise<{ enabled: boolean }>;
  onWeChatBridgeState?(cb: (state: DesktopWeChatBridgeState) => void): () => void;
  getPermissionGuide?(refresh?: boolean): Promise<DesktopPermissionGuide>;
  openPermissionSettings?(target: DesktopPermissionTarget): Promise<{ opened: boolean; message?: string }>;
  openPermissionHelper?(target?: DesktopPermissionTarget): Promise<DesktopPermissionGuide>;
  requestPermission?(target: DesktopPermissionTarget): Promise<DesktopPermissionRequestResult>;
  closePermissionHelper?(): Promise<void>;
  revealAppInFinder?(): Promise<{ ok: boolean }>;
  startDragApp?(): void;
  relaunchApp?(): Promise<void>;
  onPermissionGuide?(cb: (guide: DesktopPermissionGuide) => void): () => void;
  onOpenPermissionOnboarding?(cb: () => void): () => void;
  /** 宿主平台（darwin / win32 / linux），经 additionalArguments 首屏同步注入 */
  platform?: string;
  /** 页面缩放系数（webFrame），用于把交通灯的物理像素换算为 CSS 避让量 */
  getZoomFactor?(): number;
  getWindowChrome?(): Promise<WindowChromeState>;
  onWindowChrome?(cb: (state: WindowChromeState) => void): () => void;
  /** 外观 / 配色变化时同步窗口外壳：Windows 标题栏覆盖层图标色、窗口底色、原生深浅 */
  setWindowTheme?(theme: WindowTheme): void;
}

declare global {
  interface Window {
    pcaDesktop?: PcaDesktop;
  }
}

export const desktop: PcaDesktop | undefined = typeof window !== "undefined" ? window.pcaDesktop : undefined;
export const isDesktop = !!desktop;

/** 在浏览器实现上叠加桌面能力 */
export function withDesktop(base: Platform, d: PcaDesktop | undefined = desktop): Platform {
  if (!d) return base;
  return {
    ...base,
    defaultApiBase: d.managedHost ? (d.defaultApiBase || base.defaultApiBase) : (base.defaultApiBase || d.defaultApiBase),
    notify: (n) => d.notify(n.title, n.body, n.target?.id ?? n.contactId, n.target?.device),
    setBadge: (c) => d.setBadge(c),
    download: (url, name) => d.download(new URL(url, window.location.href).href, name),
    onOpenConversation: (cb) => d.onOpenConversation(cb),
    isDesktop: true,
    appVersion: d.appVersion,
    localToken: d.localToken,
    managedHost: !!d.managedHost,
    getDesktopState: d.getDesktopState ? () => d.getDesktopState!() : undefined,
    setRole: d.setRole ? (role) => d.setRole!(role) : undefined,
    setCloseBehavior: d.setCloseBehavior ? (behavior) => d.setCloseBehavior!(behavior) : undefined,
    pickWorkspaceFolder: d.pickWorkspaceFolder ? () => d.pickWorkspaceFolder!() : undefined,
    migrateWorkspace: d.migrateWorkspace ? (targetDir) => d.migrateWorkspace!(targetDir) : undefined,
    openWorkspaceFolder: d.openWorkspaceFolder ? () => d.openWorkspaceFolder!() : undefined,
    respondClosePrompt: d.respondClosePrompt ? (action, remember) => d.respondClosePrompt!(action, remember) : undefined,
    ackClosePrompt: d.ackClosePrompt ? () => d.ackClosePrompt!() : undefined,
    ackQuitGuard: d.ackQuitGuard ? (hasUnsaved) => d.ackQuitGuard!(hasUnsaved) : undefined,
    replyQuitGuard: d.replyQuitGuard ? (proceed) => d.replyQuitGuard!(proceed) : undefined,
    onDesktopState: d.onDesktopState ? (cb) => d.onDesktopState!(cb) : undefined,
    onClosePrompt: d.onClosePrompt ? (cb) => d.onClosePrompt!(cb) : undefined,
    onQuitGuard: d.onQuitGuard ? (cb) => d.onQuitGuard!(cb) : undefined,
    getDesktopWeChatBridgeState: d.getWeChatBridgeState ? () => d.getWeChatBridgeState!() : undefined,
    startDesktopWeChatBridge: d.startWeChatBridge ? (req) => d.startWeChatBridge!(req) : undefined,
    stopDesktopWeChatBridge: d.stopWeChatBridge ? (accountId) => d.stopWeChatBridge!(accountId) : undefined,
    checkDesktopWeChatPermission: d.checkWeChatBridgePermission ? (prompt) => d.checkWeChatBridgePermission!(prompt) : undefined,
    setDesktopAutoLaunch: d.setAutoLaunch ? (enabled) => d.setAutoLaunch!(enabled) : undefined,
    onDesktopWeChatBridgeState: d.onWeChatBridgeState ? (cb) => d.onWeChatBridgeState!(cb) : undefined,
    getDesktopPermissionGuide: d.getPermissionGuide ? (refresh) => d.getPermissionGuide!(refresh) : undefined,
    openDesktopPermissionSettings: d.openPermissionSettings ? (target) => d.openPermissionSettings!(target) : undefined,
    openDesktopPermissionHelper: d.openPermissionHelper ? (target) => d.openPermissionHelper!(target) : undefined,
    requestDesktopPermission: d.requestPermission ? (target) => d.requestPermission!(target) : undefined,
    closeDesktopPermissionHelper: d.closePermissionHelper ? () => d.closePermissionHelper!() : undefined,
    revealDesktopApp: d.revealAppInFinder ? () => d.revealAppInFinder!() : undefined,
    startDesktopAppDrag: d.startDragApp ? () => d.startDragApp!() : undefined,
    relaunchDesktopApp: d.relaunchApp ? () => d.relaunchApp!() : undefined,
    onDesktopPermissionGuide: d.onPermissionGuide ? (cb) => d.onPermissionGuide!(cb) : undefined,
    onOpenDesktopPermissionOnboarding: d.onOpenPermissionOnboarding ? (cb) => d.onOpenPermissionOnboarding!(cb) : undefined,
    setWindowTheme: d.setWindowTheme ? (theme) => d.setWindowTheme!(theme) : undefined,
    // 加载的是安装包内的静态网页，没有可比较的服务器构建
    buildId: undefined,
    fetchBuildInfo: undefined,
  };
}
