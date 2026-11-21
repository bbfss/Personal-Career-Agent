// 主题（浅色 / 深色 / 跟随系统）：操作 DOM 的 class，属于 Web 界面层，不进 core
import { useSyncExternalStore } from "react";
import { platform } from "./core";

export type Theme = "light" | "dark" | "system";
const themeSubs = new Set<() => void>();
let theme: Theme = "system";
const mq = typeof matchMedia !== "undefined" ? matchMedia("(prefers-color-scheme: dark)") : null;
function applyTheme() {
  const dark = theme === "dark" || (theme === "system" && !!mq?.matches);
  document.documentElement.classList.toggle("dark", dark);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#141517" : "#ffffff");
}
/** 平台注入后调用：读取保存的主题并应用 */
export function initTheme() {
  theme = (platform().storage.get("theme") as Theme) || "system";
  applyTheme();
  mq?.addEventListener("change", applyTheme);
}
export function setTheme(t: Theme) {
  theme = t;
  platform().storage.set("theme", t);
  applyTheme();
  themeSubs.forEach((f) => f());
}
export const useTheme = () =>
  useSyncExternalStore(
    (f) => (themeSubs.add(f), () => void themeSubs.delete(f)),
    () => theme,
  );
