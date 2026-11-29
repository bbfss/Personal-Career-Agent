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
