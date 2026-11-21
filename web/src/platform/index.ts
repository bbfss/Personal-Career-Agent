// 宿主平台选择：浏览器实现为底，存在 window.pcaDesktop（Electron）时叠加桌面能力
import { setPlatform } from "../core";
import { withDesktop } from "./desktop";
import { webPlatform } from "./web";

export { desktop, isDesktop } from "./desktop";

export function installPlatform() {
  setPlatform(withDesktop(webPlatform));
}
