import type { ProposalKind } from "./types";
import type { DeviceKey } from "./devices";

export const PAGES = ["home", "inbox", "contacts", "jobs", "wiki", "skills", "channels", "mcp", "plugins", "settings", "environments", "agents", "models", "embeddings", "proposals", "progress", "account"] as const;
export type Page = (typeof PAGES)[number];
/** 与设备无关的页面，地址不带 /d/:device */
export const GLOBAL_PAGES = new Set<Page>(["settings", "environments", "progress", "account"]);
/** 汇总当前范围内各设备数据的页面（统一由左上角设备范围调控，打开具体条目才按条目所属设备加载） */
export const AGGREGATE_PAGES = new Set<Page>([
  "home", "inbox", "contacts", "agents", "wiki", "jobs", "skills",
  "channels", "models", "embeddings", "proposals", "mcp", "plugins",
]);
/** 资料汇总页：自动范围不因离线设备缓存而挡住在线设备的资料 */
export const RESOURCE_PAGES = new Set<Page>(["wiki", "jobs", "skills"]);
export interface Route { device: DeviceKey; page: Page; id?: string }
/** 汇总页的列表（没有打开具体条目）：内容取决于范围，地址里的设备只是最近访问的设备 */
export const isAggregateList = (route: Pick<Route, "page" | "id">) => AGGREGATE_PAGES.has(route.page) && !route.id;
const channels = new Set(["web-channel", "feishu", "wecom", "qq-channel", "wechat-channel"]);
const defaultDevice = (raw: string): DeviceKey => raw || "local";
function decode(s: string) {
  try { return decodeURIComponent(s); } catch { return s; }
}
const split = (hash: string) => hash.replace(/^#?\/?/, "").split("/");

/** 旧地址 #/boss… 的新写法（不含设备前缀）；不是旧地址时返回 null */
function aliasOf(parts: string[]): string[] | null {
  if (parts[0] === "personas") return ["agents", ...parts.slice(1).filter(Boolean)];
  // 「客户字段」并入客户档案的表格；「工作区」设置页已取消
  if (parts[0] === "fields") return ["contacts"];
  if (parts[0] === "workspace") return ["settings"];
  if (parts[0] !== "boss") return null;
  return parts[1] === "board" ? ["contacts"] : ["home", ...parts.slice(1).filter(Boolean)];
}
/** 把旧地址改写成规范地址，原样保留设备前缀与编号编码；已是规范地址时返回 null。调用方用 replaceState 写回 */
export function canonicalHash(hash: string): string | null {
  const parts = split(hash);
  const prefix = parts[0] === "d" ? parts.splice(0, 2) : [];
  const next = aliasOf(parts);
  return next && "#/" + [...(next[0] && GLOBAL_PAGES.has(next[0] as Page) ? [] : prefix), ...next].join("/");
}
export function parseHash(hash: string, normalizeDevice = defaultDevice): Route {
  let parts = split(hash);
  let device: DeviceKey = "local";
  if (parts[0] === "d") {
    parts.shift();
    device = normalizeDevice(decode(parts.shift() || ""));
  }
  parts = aliasOf(parts) ?? parts;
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
  return `#${prefix}/${page}${id ? "/" + id.split("/").map(part => page === "agents" ? encodeURIComponent(part).replace(/%40/g, "@") : encodeURIComponent(part)).join("/") : ""}`;
}

export type AgentTab = "prompt" | "examples" | "skills" | "learn" | "setup";
export function parseAgentRoute(raw?: string): { id?: string; version?: string; tab: AgentTab } {
  const [resource, tab] = (raw || "").split("/");
  const [id, version] = resource.split("@");
  return { id: id || undefined, version, tab: tab === "examples" || tab === "skills" || tab === "learn" || tab === "setup" ? tab : "prompt" };
}
export function agentPath(id: string, { version, tab }: { version?: string; tab?: AgentTab } = {}) {
  return id + (version ? "@" + version : "") + (tab && tab !== "prompt" ? "/" + tab : "");
}
export function editKey(route: Route) {
  return [route.device, route.page, route.page === "agents" ? route.id?.split("/")[0] : route.id].join("/");
}

type HomeRoute = { view: "todo"; filter?: "take" | "approve" | "human" | "settled" | "todo" }
  | { view: "assistant" } | { view: "proposals"; kind: ProposalKind; personaId?: string };
export function parseHomeRoute(id?: string): HomeRoute {
  if (id === "assistant") return { view: "assistant" };
  if (id === "knowledge" || id === "skill" || id === "style") return { view: "proposals", kind: id };
  if (id?.startsWith("style/") && id.length > 6) return { view: "proposals", kind: "style", personaId: id.slice(6) };
  if (id === "take" || id === "approve" || id === "human" || id === "settled" || id === "todo") return { view: "todo", filter: id };
  return { view: "todo" };
}
export function homePath(kind?: ProposalKind | "assistant" | "todo" | "take" | "approve" | "human" | "settled", personaId?: string | null) {
  return kind === "style" && personaId ? kind + "/" + personaId : kind;
}
