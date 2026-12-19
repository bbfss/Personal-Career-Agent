import type { Ref } from "./devices";
// 平台适配接口：core 只通过这里接触宿主环境（浏览器、Electron、React Native）
// 启动时由宿主调用 setPlatform() 注入；core 内其他文件不得直接访问 window / document / localStorage。

/** 同步键值存储。RN 可用 react-native-mmkv，或启动前把 AsyncStorage 读进内存再包一层 */
export interface KVStorage {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export interface StreamHandlers {
  onOpen(): void;
  /** 收到一条 data（原始字符串，由 core 解析 JSON） */
  onMessage(data: string): void;
  /** 连接出错或断开；core 会 close() 后按指数退避重连 */
  onError(): void;
}

/** 服务器上当前网页构建的身份（assets/build.json） */
export interface BuildInfo { buildId: string; version: string; commit: string | null; dirty: boolean }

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
  nativePrompted: boolean;
  openedSettings: boolean;
  granted: boolean;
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
/** 桌面端窗口外壳主题：外观、深浅、窗口底色与 Windows 右上角按钮图标色（#rrggbb） */
export interface WindowTheme {
  appearance: "light" | "dark" | "system";
  dark: boolean;
  background: string;
  symbol: string;
}

export interface Platform {
  storage: KVStorage;
  /** 打开 SSE 连接；返回 null 表示当前环境不支持 */
  openEventStream(url: string, h: StreamHandlers): { close(): void } | null;
  clipboard: { writeText(text: string): Promise<void> };
  /** 应用当前是否在前台、可被用户看到（决定是否发系统通知） */
  isForeground(): boolean;
  /** 应用回到前台时回调（用于立即重连 SSE）；返回取消订阅函数 */
  onForeground(cb: () => void): () => void;
  /** 构建期配置的默认服务器地址（Vite 的 VITE_API_BASE、RN 的 app config 等） */
  defaultApiBase?: string;
  /** 浏览器页面的真实来源（用于判断空串同源地址是否处于回环网卡） */
  origin?: string;
  controlOnly?: boolean;

  // ---- 以下为可选能力，宿主不支持时留空，core 会跳过 ----
  /** 系统通知；用户点击后宿主应调用 onOpenConversation 注册的回调 */
  notify?(n: { title: string; body: string; target?: Ref; contactId?: string }): void;
  /** 应用图标未读角标；0 表示清除 */
  setBadge?(count: number): void;
  /** 宿主请求打开某会话（点击通知等） */
  onOpenConversation?(cb: (target: Ref | string) => void): () => void;
  /** 保存文件到本地；不提供时由界面层按平台默认方式处理 */
  download?(url: string, filename?: string): void;
  /** 桌面安装包：网页随安装包发布，不检查网页构建，只比较安装包版本 */
  isDesktop?: boolean;
  /** 桌面端为安装包版本，网页端为网页版本 */
  appVersion?: string;
  /** 桌面端内置 Python 宿主的随机回环令牌（经 X-PCA-Local 头鉴权） */
  localToken?: string;
  /** 桌面端是否由主进程托管内置 Python 宿主 */
  managedHost?: boolean;
  /** 读取桌面端宿主模式、端口与关闭窗口偏好 */
  getDesktopState?(): Promise<DesktopHostState>;
  /** 切换桌面端角色（agent AI 服务端 / remote 仅远程遥控） */
  setRole?(role: DesktopRole): Promise<DesktopHostState>;
  /** 设置 AI 服务端模式下的关闭窗口行为 */
  setCloseBehavior?(behavior: CloseBehavior): Promise<DesktopHostState>;
  /** 桌面端：弹出系统文件夹选择器挑选新工作区目录 */
  pickWorkspaceFolder?(): Promise<{ cancelled: boolean; path?: string }>;
  /** 桌面端：停止本地服务、完整复制校验文件、切换配置并自动重启服务 */
  migrateWorkspace?(targetDir: string): Promise<DesktopWorkspaceMigrationResult>;
  /** 桌面端：在系统文件管理器（Finder / 资源管理器）中打开工作区目录 */
  openWorkspaceFolder?(): Promise<{ ok: boolean }>;
  /** 回复主进程的关闭窗口确认请求 */
  respondClosePrompt?(action: "minimize" | "quit" | "cancel", remember: boolean): void;
  /** 通知主进程前端已弹出关闭确认框，取消原生兜底弹窗计时 */
  ackClosePrompt?(): void;
  /** 通知主进程前端已收到退出前未保存检查请求 */
  ackQuitGuard?(hasUnsaved: boolean): void;
  /** 回复主进程的退出前未保存检查结果 */
  replyQuitGuard?(proceed: boolean): void;
  /** 订阅桌面端宿主状态推送 */
  onDesktopState?(cb: (state: DesktopHostState) => void): () => void;
  /** 订阅主进程触发的关闭窗口确认事件 */
  onClosePrompt?(cb: () => void): () => void;
  /** 订阅主进程触发的退出前未保存草稿检查事件 */
  onQuitGuard?(cb: () => void): () => void;
  /** 桌面端内置本机微信纯 GUI 连接状态与控制 */
  getDesktopWeChatBridgeState?(): Promise<DesktopWeChatBridgeState>;
  startDesktopWeChatBridge?(req: DesktopWeChatBridgeStartRequest): Promise<DesktopWeChatBridgeState>;
  stopDesktopWeChatBridge?(accountId: string): Promise<DesktopWeChatBridgeState>;
  checkDesktopWeChatPermission?(prompt?: boolean): Promise<{ granted: boolean; platform: string }>;
  setDesktopAutoLaunch?(enabled: boolean): Promise<{ enabled: boolean }>;
  onDesktopWeChatBridgeState?(cb: (state: DesktopWeChatBridgeState) => void): () => void;
  /** 跨平台桌面权限检测、直达系统设置、macOS 置顶拖拽引导窗与重启生效 */
  getDesktopPermissionGuide?(refresh?: boolean): Promise<DesktopPermissionGuide>;
  openDesktopPermissionSettings?(target: DesktopPermissionTarget): Promise<{ opened: boolean; message?: string }>;
  openDesktopPermissionHelper?(target?: DesktopPermissionTarget): Promise<DesktopPermissionGuide>;
  /** 「授权」：macOS 先触发可弹窗的系统提示 / 完成首次登记，必要时再打开设置，返回结果回写状态 */
  requestDesktopPermission?(target: DesktopPermissionTarget): Promise<DesktopPermissionRequestResult>;
  closeDesktopPermissionHelper?(): Promise<void>;
  revealDesktopApp?(): Promise<{ ok: boolean }>;
  startDesktopAppDrag?(): void;
  relaunchDesktopApp?(): Promise<void>;
  onDesktopPermissionGuide?(cb: (guide: DesktopPermissionGuide) => void): () => void;
  onOpenDesktopPermissionOnboarding?(cb: () => void): () => void;
  /** 桌面端：把当前外观与配色同步给窗口外壳（标题栏覆盖层图标色、窗口底色、原生深浅） */
  setWindowTheme?(theme: WindowTheme): void;
  /** 正在运行的网页构建标识；没有构建身份的环境（开发服务器）留空 */
  buildId?: string;
  /** 读取服务器上的网页构建身份；读不到时返回 null */
  fetchBuildInfo?(signal?: AbortSignal): Promise<BuildInfo | null>;
  /** 重新加载应用 */
  reload?(): void;
  /** 用系统浏览器打开外部链接 */
  openExternal?(url: string): void;
}

const memory = new Map<string, string>();
const fallback: Platform = {
  storage: {
    get: (k) => memory.get(k) ?? null,
    set: (k, v) => void memory.set(k, v),
    remove: (k) => void memory.delete(k),
  },
  openEventStream: () => null,
  clipboard: { writeText: () => Promise.reject(new Error("剪贴板不可用")) },
  isForeground: () => true,
  onForeground: () => () => {},
};

let current: Platform = fallback;

export function setPlatform(p: Platform) {
  current = p;
}
export const platform = () => current;

let controlOverride: boolean | undefined;
export function setControlOnly(value?: boolean) { controlOverride = value; }
export function isControlOnly() { return controlOverride ?? platform().controlOnly ?? (platform().origin === "https://serviceagent.bbfss.net"); }
