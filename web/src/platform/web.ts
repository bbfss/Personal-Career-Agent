// 浏览器实现：localStorage、EventSource、navigator.clipboard、页面可见性
import type { Platform } from "../core";

export const webPlatform: Platform = {
  storage: {
    get: (k) => {
      try {
        return localStorage.getItem(k);
      } catch {
        return null; // 隐私模式
      }
    },
    set: (k, v) => {
      try {
        localStorage.setItem(k, v);
      } catch {
        /* 隐私模式 */
      }
    },
    remove: (k) => {
      try {
        localStorage.removeItem(k);
      } catch {
        /* 隐私模式 */
      }
    },
  },
  openEventStream(url, h) {
    if (typeof EventSource === "undefined") return null;
    const es = new EventSource(url);
    es.onopen = h.onOpen;
    es.onmessage = (m) => h.onMessage(m.data);
    es.onerror = h.onError;
    return es;
  },
  clipboard: {
    async writeText(text) {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const t = document.createElement("textarea");
        t.value = text;
        document.body.appendChild(t);
        t.select();
        document.execCommand("copy");
        t.remove();
      }
    },
  },
  isForeground: () => document.visibilityState === "visible" && document.hasFocus(),
  onForeground(cb) {
    const on = () => document.visibilityState === "visible" && cb();
    document.addEventListener("visibilitychange", on);
    window.addEventListener("focus", on);
    return () => {
      document.removeEventListener("visibilitychange", on);
      window.removeEventListener("focus", on);
    };
  },
  defaultApiBase: String(import.meta.env.VITE_API_BASE ?? ""),
  origin: typeof location !== "undefined" ? location.origin : undefined,
  isDesktop: false,
  appVersion: __PCA_APP_VERSION__,
  buildId: __PCA_BUILD_ID__ || undefined,
  async fetchBuildInfo(signal) {
    try {
      const res = await fetch("./assets/build.json", { cache: "no-store", signal });
      const info = res.ok ? await res.json() : null;
      return info && typeof info.buildId === "string" && info.buildId ? info : null;
    } catch {
      return null;
    }
  },
  // 推迟到当前事件之后：放弃修改时编辑页先解除 beforeunload 提示，不重复询问
  reload: () => void setTimeout(() => location.reload(), 0),
  // 桌面端由主进程拦截新窗口并交给系统浏览器
  openExternal: (url) => void window.open(url, "_blank", "noopener,noreferrer"),
};
