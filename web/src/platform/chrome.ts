// 桌面端沉浸式窗口外壳（无原生标题栏）：平台标识、全屏状态与缩放系数写到 <html> 上，供 index.css 计算避让几何。
//
//   data-desktop="darwin|win32|linux"   桌面端平台（浏览器里不设置）
//   data-chrome="frameless"            macOS / Windows 去掉原生标题栏，侧栏与主区齐顶（Linux 保留系统装饰）
//   data-fullscreen                    macOS 全屏：交通灯隐藏，收回侧栏左侧避让
//   --chrome-zoom                      页面缩放系数：交通灯按物理像素固定，CSS 避让量需按缩放换算
//
// 首屏由 public/theme-boot.js 依据 preload 注入的 window.pcaDesktop.platform 同步写入（杜绝布局闪烁），
// 这里在启动后再次校准并订阅全屏 / 缩放变化。几何常量与 desktop/main.ts 一致。

/** 桌面端所有顶栏（侧栏顶部行、主区各栏顶栏、Windows 标题栏覆盖层）统一高度 */
export const TITLEBAR_HEIGHT = 48;
/**
 * macOS 交通灯（以 macOS 26+ 为准，本机 macOS 27 实测）：按钮帧 14×14、步距 23，trafficLightPosition {x:14, y:17}
 * → 占 14–74px、垂直中心 24px，与 48px 顶部行中线重合。更早的 macOS 帧为 14×16、步距 20，主进程按系统版本取 y=16，同样居中。
 */
export const MAC_TRAFFIC_LIGHTS = { x: 14, y: 17, width: 60, height: 14 } as const;
/** 交通灯占用的左侧宽度：左右各 14px 留白（收起态侧栏宽度） */
export const MAC_LIGHTS_INSET = 88;
/** Windows titleBarOverlay 高度；右上角三枚按钮共约 138px 宽 */
export const WIN_TITLEBAR_HEIGHT = TITLEBAR_HEIGHT;
export const WIN_CONTROLS_WIDTH = 138;

export type DesktopOS = "darwin" | "win32" | "linux";

export interface ChromeAttrs {
  desktop?: DesktopOS;
  chrome?: "frameless";
}

export interface WindowChromeState {
  platform?: string;
  fullscreen?: boolean;
}

/** 宿主暴露的最小窗口外壳接口（desktop/preload.ts 的子集） */
export interface ChromeHost {
  platform?: string;
  getZoomFactor?(): number;
  getWindowChrome?(): Promise<WindowChromeState>;
  onWindowChrome?(cb: (state: WindowChromeState) => void): () => void;
}

const OS = new Set<DesktopOS>(["darwin", "win32", "linux"]);

/** 平台标识 → <html> 属性：macOS / Windows 无边框，Linux 只标记平台，未知平台与浏览器不标记 */
export function chromeAttrs(platform?: string | null): ChromeAttrs {
  if (!platform || !OS.has(platform as DesktopOS)) return {};
  const desktop = platform as DesktopOS;
  return desktop === "linux" ? { desktop } : { desktop, chrome: "frameless" };
}

/** 把外壳状态写到根元素；重复调用幂等，浏览器端清理残留属性 */
export function applyWindowChrome(root: HTMLElement, state: WindowChromeState, zoom = 1) {
  const { desktop, chrome } = chromeAttrs(state.platform);
  if (desktop) root.dataset.desktop = desktop;
  else delete root.dataset.desktop;
  if (chrome) root.dataset.chrome = chrome;
  else delete root.dataset.chrome;
  if (desktop && state.fullscreen) root.dataset.fullscreen = "";
  else delete root.dataset.fullscreen;
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  if (desktop && z !== 1) root.style.setProperty("--chrome-zoom", String(Math.round(z * 1000) / 1000));
  else root.style.removeProperty("--chrome-zoom");
}

/**
 * 启动后校准外壳状态并订阅变化；返回取消订阅函数。
 * 浏览器（无宿主或宿主未提供平台）时只清理属性，不增加任何内边距或偏移。
 */
export function installWindowChrome(host: ChromeHost | undefined, root: HTMLElement = document.documentElement): () => void {
  if (!host?.platform) {
    applyWindowChrome(root, {});
    return () => {};
  }
  let state: WindowChromeState = { platform: host.platform, fullscreen: root.dataset.fullscreen !== undefined };
  const zoom = () => {
    try {
      return host.getZoomFactor?.() ?? 1;
    } catch {
      return 1;
    }
  };
  const render = () => applyWindowChrome(root, state, zoom());
  render();
  const offs: (() => void)[] = [];
  if (host.onWindowChrome) {
    offs.push(host.onWindowChrome((next) => {
      state = { platform: next.platform || state.platform, fullscreen: !!next.fullscreen };
      render();
    }));
  }
  host.getWindowChrome?.().then((next) => {
    state = { platform: next.platform || state.platform, fullscreen: !!next.fullscreen };
    render();
  }, () => {});
  // ⌘+/⌘-、Ctrl+滚轮缩放会改变 CSS 视口，借 resize 重新读取缩放系数
  if (typeof window !== "undefined" && host.getZoomFactor) {
    window.addEventListener("resize", render);
    offs.push(() => window.removeEventListener("resize", render));
  }
  return () => offs.forEach((off) => off());
}
