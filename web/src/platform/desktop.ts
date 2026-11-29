// Electron 桌面端：仅当 preload 注入了 window.pcaDesktop 时启用通知、角标、下载与通知跳转；浏览器里不生效
import type { Platform, Ref } from "../core";

/** 与 desktop/preload.ts 暴露的 API 保持一致 */
export interface PcaDesktop {
  /** 打包版的默认服务器地址（设置页未填写时使用）；开发模式为空串，走 Vite 代理 */
  defaultApiBase: string;
  /** 安装包版本（app.getVersion()） */
  appVersion: string;
  notify(title: string, body: string, contactId?: string, device?: string): void;
  setBadge(count: number): void;
  download(url: string, filename?: string): void;
  onOpenConversation(cb: (target: string | Ref) => void): () => void;
}

declare global {
  interface Window {
    pcaDesktop?: PcaDesktop;
  }
}

export const desktop: PcaDesktop | undefined = typeof window !== "undefined" ? window.pcaDesktop : undefined;
export const isDesktop = !!desktop;

/** 在浏览器实现上叠加桌面能力 */
export function withDesktop(base: Platform): Platform {
  const d = desktop;
  if (!d) return base;
  return {
    ...base,
    defaultApiBase: base.defaultApiBase || d.defaultApiBase,
    notify: (n) => d.notify(n.title, n.body, n.target?.id ?? n.contactId, n.target?.device),
    setBadge: (c) => d.setBadge(c),
    download: (url, name) => d.download(new URL(url, window.location.href).href, name),
    onOpenConversation: (cb) => d.onOpenConversation(cb),
    isDesktop: true,
    appVersion: d.appVersion,
    // 加载的是安装包内的静态网页，没有可比较的服务器构建
    buildId: undefined,
    fetchBuildInfo: undefined,
  };
}
