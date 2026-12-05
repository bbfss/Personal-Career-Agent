// 宿主平台选择：浏览器实现为底，存在 window.pcaDesktop（Electron）时叠加桌面能力
import { setPlatform } from "../core";
import { installWindowChrome } from "./chrome";
import { desktop, withDesktop } from "./desktop";
import { webPlatform } from "./web";

export { desktop, isDesktop } from "./desktop";

export function installPlatform() {
  setPlatform(withDesktop(webPlatform));
  // 沉浸式窗口外壳：平台标识 / 全屏 / 缩放写到 <html>，浏览器端不产生任何偏移
  if (typeof document !== "undefined") installWindowChrome(desktop);
}
