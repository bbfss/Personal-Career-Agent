// 本机界面布局偏好（侧栏收起、会话页客户档案停靠）：设置页与各页面共用同一份状态，改动即时生效并跨标签页同步
import { useSyncExternalStore } from "react";

export const SIDEBAR_COLLAPSED_KEY = "sidebar-collapsed";
export const PROFILE_DOCK_KEY = "inbox-profile-dock";
type PrefKey = typeof SIDEBAR_COLLAPSED_KEY | typeof PROFILE_DOCK_KEY;

const subs = new Set<() => void>();
const memory = new Map<PrefKey, string>(); // 存储不可用（隐私模式）时仅在本次会话内生效

function read(key: PrefKey): string | null {
  try {
    const v = localStorage.getItem(key);
    if (v !== null) return v;
  } catch { /* 存储不可用 */ }
  return memory.get(key) ?? null;
}

function write(key: PrefKey, value: string) {
  memory.set(key, value);
  try { localStorage.setItem(key, value); } catch { /* 存储不可用 */ }
  subs.forEach((f) => f());
}

function subscribe(f: () => void) {
  subs.add(f);
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === SIDEBAR_COLLAPSED_KEY || e.key === PROFILE_DOCK_KEY) f();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    subs.delete(f);
    window.removeEventListener("storage", onStorage);
  };
}

/** null 表示未设置：窄于 1024 px 时默认收起 */
export function useSidebarCollapsedPref(): boolean | null {
  const v = useSyncExternalStore(subscribe, () => read(SIDEBAR_COLLAPSED_KEY), () => null);
  return v === null ? null : v === "1";
}
export const setSidebarCollapsedPref = (collapsed: boolean) => write(SIDEBAR_COLLAPSED_KEY, collapsed ? "1" : "0");

/** null 表示未设置：宽于 1280 px 时默认展开 */
export function useProfileDockPref(): boolean | null {
  const v = useSyncExternalStore(subscribe, () => read(PROFILE_DOCK_KEY), () => null);
  return v === null ? null : v === "open";
}
export const setProfileDockPref = (open: boolean) => write(PROFILE_DOCK_KEY, open ? "open" : "closed");
