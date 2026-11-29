import type { DeviceKey } from "./devices";

export const PAGES = ["boss", "inbox", "contacts", "jobs", "wiki", "skills", "channels", "mcp", "plugins", "settings", "environments", "sharing", "agents", "models", "embeddings", "proposals", "personas", "progress", "account"] as const;
export type Page = (typeof PAGES)[number];
export const GLOBAL_PAGES = new Set<Page>(["settings", "environments", "progress", "account"]);
export interface Route { device: DeviceKey; page: Page; id?: string }
const channels = new Set(["web-channel", "feishu", "wecom", "qq-channel", "wechat-channel"]);
const defaultDevice = (raw: string): DeviceKey => raw || "local";
function decode(s: string) {
  try { return decodeURIComponent(s); } catch { return s; }
}
export function parseHash(hash: string, normalizeDevice = defaultDevice): Route {
  const parts = hash.replace(/^#?\/?/, "").split("/");
  let device: DeviceKey = "local";
  if (parts[0] === "d") {
    parts.shift();
    device = normalizeDevice(decode(parts.shift() || ""));
  }
  const rawName = parts.shift() || "";
  const name = rawName === "dreaming" ? "proposals" : rawName;
  const id = parts.map(decode).join("/") || undefined;
  let page: Page = PAGES.includes(name as Page) ? name as Page : "inbox";
  if (name === "tools") page = id && channels.has(id) ? "channels" : /^mcp[-_]/.test(id || "") ? "mcp" : "plugins";
  return { device: GLOBAL_PAGES.has(page) ? "local" : device, page, id };
}
export function formatHref(page: Page | string, id?: string, device?: DeviceKey | null, normalizeDevice = defaultDevice): string {
  const key = normalizeDevice(device || "local");
  const prefix = key === "local" || GLOBAL_PAGES.has(page as Page) ? "" : "/d/" + encodeURIComponent(key);
  return `#${prefix}/${page}${id ? "/" + id.split("/").map(encodeURIComponent).join("/") : ""}`;
}
