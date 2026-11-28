// 平台无关的核心层入口：Web、Electron、React Native 共用。边界见 README.md
export * from "./types";
export * from "./platform";
export * from "./api";
export * from "./events";
export * from "./store";
export * from "./contact";
export * from "./format";
export * from "./attention";
export * from "./devices";
export * from "./routes";

import { getHostConn, startDevices, type Ref, type EnvInfo } from "./devices";
import { localBase, type ApiClient } from "./api";
import { useDeviceHealth } from "./store";
import type { EventBus } from "./events";

// @deprecated — removed in Wave 2
export const api = new Proxy({} as ApiClient, { get: (_, k: keyof ApiClient) => getHostConn().client[k] });
export const apiBase = localBase;
export const absUrl: ApiClient["absUrl"] = (...args) => getHostConn().client.absUrl(...args);
export const fileUrl: ApiClient["fileUrl"] = (...args) => getHostConn().client.fileUrl(...args);
export const dpoExportUrl: ApiClient["dpoExportUrl"] = (...args) => getHostConn().client.dpoExportUrl(...args);
export const callTool: ApiClient["callTool"] = (...args) => getHostConn().client.callTool(...args);
export const cachedTools = () => getHostConn().client.cachedTools();
export const emit: EventBus["emit"] = e => getHostConn().events.emit(e);
export const onEvent: EventBus["onEvent"] = fn => getHostConn().events.onEvent(fn);
export const onConn: EventBus["onConn"] = fn => getHostConn().events.onConn(fn);
export const onReconnect: EventBus["onReconnect"] = fn => getHostConn().events.onReconnect(fn);
import { startAttention as startScopedAttention } from "./attention";
let legacyStartup = false;
export const startEvents = () => { legacyStartup = true; return startDevices(); };
export const startConvStore = startDevices;
// Legacy App starts events separately and routes notification clicks with a string id.
export function startAttention(open: (target: Ref & string) => void): () => void;
export function startAttention(open: (target: Ref) => void): () => void;
export function startAttention(open: ((target: Ref) => void) | ((id: Ref & string) => void)) {
  const legacy = legacyStartup;
  legacyStartup = false;
  return startScopedAttention(target => {
    if (legacy) (open as (id: string) => void)(target.id);
    else (open as (target: Ref) => void)(target);
  });
}
export const useHealth = () => useDeviceHealth("local");
export const activeDeviceId = (): string | null => null;
export const setActiveDevice = (_id: string | null) => {};
export const refreshMedia = async (_base: string) => {};
export interface FeedTarget { id: string; name: string; url: string; token: string | null }
export interface Feed<T> { items: T[] | null; error: string | null }
export const feedTargets = (_info: EnvInfo | null, _url: string): FeedTarget[] => [];
export const startFeeds = <T>(_targets: FeedTarget[], _path: string, _onChange: (s: Record<string, Feed<T>>) => void) => () => {};
