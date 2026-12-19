import type { CloudDevice } from "./cp-types";
import { HttpTransport, type DeviceTransport } from "./tunnel/transport";
import { createContext, useContext, useSyncExternalStore } from "react";
import { createApiClient, installMock, isLocalHostTarget, isMock, localBase, localTokenHeaders, setManagedApiBase, type ApiClient } from "./api";
import { createEventBus, type ConnState, type EventBus } from "./events";
import { createDeviceAgentStore, createDeviceConvStore, resetMergedState, resetScope, type DeviceAgentStore, type DeviceConvStore } from "./store";
import { createDeviceWorkspaceStore, type DeviceWorkspaceStore } from "./workspace";
import { formatHref, GLOBAL_PAGES, parseHash } from "./routes";
import { isControlOnly, platform, type CloseBehavior, type DesktopHostState, type DesktopRole } from "./platform";
import type { ServerEvent } from "./types";

export const LOCAL_DEVICE_ID = "local" as const;
export type DeviceKey = typeof LOCAL_DEVICE_ID | (string & {});
export interface Ref { device: DeviceKey; id: string }
export const refKey = (r: Ref) => `${r.device}:${r.id}`;
export const makeRef = (device: DeviceKey, id: string): Ref => ({ device, id });
export const sameRef = (a?: Ref | null, b?: Ref | null) => !!a && !!b && a.device === b.device && a.id === b.id;
export type DevicePlatform = "mac" | "windows" | "linux" | (string & {});
export type DeviceScope = "read" | "operate";
export type RouteKind = "loopback" | "lan" | "direct" | "tailscale" | "ssh" | "connect";
export interface DeviceRoute { kind: RouteKind; url: string; label?: string; priority?: number; learned?: boolean }
const ROUTE_RANK: Record<RouteKind, number> = { loopback: 0, lan: 1, tailscale: 2, direct: 3, ssh: 4, connect: 5 };
export interface EnvInfo {
  device_id: string;
  name: string;
  public_key: string;
  version: string;
  capabilities: string[];
  epoch: string;
  platform?: DevicePlatform;
  /** 按当前请求判定：受信直连回环且未带凭据为 open，其余需配对令牌 */
  access?: "open" | "token-required";
  lan_pairing?: boolean;
  /** 未命名、或未认证的非回环请求为 null */
  workspace_name?: string | null;
}

export interface SavedDevice {
  id: string;
  name: string;
  url: string;
  token: string;
  scopes?: DeviceScope[];
  platform?: DevicePlatform;
  routes?: DeviceRoute[];
  enabled: boolean;
  addedAt: number;
}

export type DevicePhase = "connecting" | "online" | "offline" | "unauthorized" | "mismatch" | "disabled";
export interface DeviceStatus {
  phase: DevicePhase;
  activeUrl?: string;
  routeKind?: RouteKind;
  latencyMs?: number;
  lastSeen?: number;
}

const LIST_KEY = "devices.v1";
const SELF_KEY = "device-self-tokens.v1"; // 通过配对链接打开别的设备网页时，那台设备签发给本页的 token（按地址存）
const norm = (u: string) => u.trim().replace(/\/+$/, "");

function read<T>(key: string, fallback: T): T {
  try {
    const raw = platform().storage.get(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function write(key: string, value: unknown) {
  try {
    platform().storage.set(key, JSON.stringify(value));
  } catch {
    /* 存储不可用 */
  }
}

async function callRaw<T>(base: string, path: string, init: RequestInit = {}, timeoutMs = 8000, transport?: DeviceTransport): Promise<{ data: T; headers: Headers }> {
  const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = setTimeout(() => ctl?.abort(), timeoutMs);
  try {
    const request = (init: RequestInit) => transport ? transport.fetch(path, init) : fetch(norm(base) + path, init);
    const res = await request({
      ...init,
      redirect: "error",
      signal: ctl?.signal,
      headers: {
        ...(transport ? {} : localTokenHeaders(base)),
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers as Record<string, string>),
      },
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new DeviceError(res.status, (data && typeof data.detail === "string" && data.detail) || `${res.status}`);
    return { data: data as T, headers: res.headers };
  } catch (e) {
    if (e instanceof DeviceError) throw e;
    throw new DeviceError(0, (e as Error)?.name === "AbortError" ? "连接超时" : "无法连接");
  } finally {
    clearTimeout(timer);
  }
}
async function call<T>(base: string, path: string, init: RequestInit = {}, timeoutMs = 8000, transport?: DeviceTransport): Promise<T> {
  return (await callRaw<T>(base, path, init, timeoutMs, transport)).data;
}
export class DeviceError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
export function envInfo(base: string): Promise<EnvInfo> {
  if (!isMock()) return call<EnvInfo>(base, "/api/env/info");
  if (norm(base) === localBase()) return getHostConn().client.envInfo();
  return Promise.reject(new DeviceError(0, "演示模式未连接远端设备"));
}

// ---------------------------------------------------------------- 配对
/** 配对链接：设备地址 + #pair=配对码。配对码放在 # 之后，不会随请求发给任何服务器 */
export const pairingLink = (base: string, code: string) => `${norm(base)}/#pair=${encodeURIComponent(code)}`;

/** 云端网页直连配对链接（仅支持 HTTPS 端点，配对码放在 # 后不会发往托管源站） */
export function hostedPairingLink(hostBase: string, code: string, controlUrl = "https://serviceagent.bbfss.net"): string | null {
  const cleanHost = norm(hostBase);
  if (!cleanHost.startsWith("https://")) return null;
  return `${norm(controlUrl)}/?pair_host=${encodeURIComponent(cleanHost)}#pair=${encodeURIComponent(code)}`;
}

/** 解析粘贴内容：完整配对链接、云端托管配对链接（?pair_host=...#pair=...），或「地址」+ 单独的配对码 */
export function parsePairing(address: string, code = ""): { url: string; code: string } | null {
  const raw = address.trim();
  if (!raw) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const u = new URL(withScheme);
    const fromHash = new URLSearchParams(u.hash.replace(/^#\/?/, "")).get("pair") ?? "";
    const c = (code.trim() || fromHash).toUpperCase();
    const pairHost = u.searchParams.get("pair_host")?.trim();
    if (pairHost) {
      const target = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(pairHost) ? pairHost : `https://${pairHost}`);
      return c ? { url: target.origin, code: c } : null;
    }
    return c ? { url: u.origin, code: c } : null;
  } catch {
    return null;
  }
}

/** 将 9 位设备码格式化为易读三段：482 910 356 */
export function formatDeviceCode(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 9);
  return digits.replace(/(\d{3})(?=\d)/g, "$1 ").trim();
}

/** 将 6 位访问密码格式化为易读两段：K7M 49P */
export function formatAccessPassword(raw: string): string {
  const clean = raw.replace(/[^0-9a-zA-Z]/g, "").toUpperCase().slice(0, 6);
  return clean.length > 3 ? `${clean.slice(0, 3)} ${clean.slice(3)}` : clean;
}

/** 智能解析剪贴板粘贴的「设备码 + 访问密码」组合文本（例如：设备码：482 910 356\n访问密码：K7M 49P） */
export function parseDeviceCodePaste(raw: string): { deviceCode: string; password: string } | null {
  const text = raw.trim();
  if (!text) return null;
  const codeMatch = text.match(/(?:设备码[^0-9]*)?([1-9]\d{2}[\s-]?\d{3}[\s-]?\d{3})/);
  if (!codeMatch) return null;
  const deviceCode = codeMatch[1].replace(/[\s-]+/g, "");
  const rest = text.slice(text.indexOf(codeMatch[0]) + codeMatch[0].length);
  const pwdMatch =
    rest.match(/(?:密码|口令|password)[^0-9a-zA-Z]*([2-9A-HJ-NP-Za-hj-np-z]{3}[\s-]?[2-9A-HJ-NP-Za-hj-np-z]{3})/i) ??
    rest.match(/\b([2-9A-HJ-NP-Za-hj-np-z]{3}[\s-]?[2-9A-HJ-NP-Za-hj-np-z]{3})\b/i);
  if (!pwdMatch) return null;
  const password = pwdMatch[1].replace(/[\s-]+/g, "").toUpperCase();
  return { deviceCode, password };
}

async function exchange(
  base: string,
  code: string,
  label: string,
  opts?: { deviceCode?: string; persistent?: boolean },
) {
  return call<{ session_id: string; token: string; scopes: DeviceScope[]; temporary?: boolean; expires_at?: number | null }>(
    base,
    "/api/auth/pair",
    {
      method: "POST",
      body: JSON.stringify({
        code,
        client_label: label,
        ...(opts?.deviceCode ? { device_code: opts.deviceCode } : {}),
        ...(opts?.persistent ? { persistent: true } : {}),
      }),
    },
  );
}

function isLoopbackHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0:0:0:0:0:0:0:1" || host === "::" || host === "0.0.0.0") return true;
  if (/^\d+(?:\.\d+){3}$/.test(host)) {
    const octets = host.split(".").map(Number);
    return octets.every(n => n >= 0 && n <= 255) && octets[0] === 127;
  }
  // IPv4-mapped IPv6（点分十进制与 WHATWG URL 归一化后的十六进制形式，均覆盖 127.0.0.0/8）
  if (/^::ffff:127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host)) {
    return host.slice(7).split(".").map(Number).every(n => n >= 0 && n <= 255);
  }
  return /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host);
}

export function inferRoute(url: string): DeviceRoute {
  const base = norm(url);
  let host = base;
  try { host = new URL(base.includes("://") ? base : "http://" + base).hostname; } catch { /* bare IPv6 */ }
  const [a, b] = /^\d+(?:\.\d+){3}$/.test(host) ? host.split(".").map(Number) : [];
  let kind: RouteKind = "direct";
  if (!base || isLoopbackHost(host)) kind = "loopback";
  else if (host.endsWith(".ts.net") || (a === 100 && b >= 64 && b <= 127)) kind = "tailscale";
  else if (host.endsWith(".local") || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254)) kind = "lan";
  return { kind, url: base };
}
export function routesOf(d: SavedDevice): DeviceRoute[] {
  const explicit = (d.routes ?? []).map(r => ({ ...r, url: norm(r.url) }));
  const fallbackUrl = norm(d.url);
  const all = explicit.some(r => r.url === fallbackUrl) ? explicit : [...explicit, inferRoute(fallbackUrl)];
  const seen = new Set<string>();
  const routeWeight = (r: DeviceRoute) => (r.priority !== undefined ? r.priority : 1000 + (ROUTE_RANK[r.kind] ?? 9));
  return all
    .sort((a, b) => routeWeight(a) - routeWeight(b))
    .filter(r => !(platform().origin?.startsWith("https:") && r.url.startsWith("http:") && inferRoute(r.url).kind !== "loopback"))
    .filter(r => { if (seen.has(r.url)) return false; seen.add(r.url); return true; });
}
function isLoopbackEndpoint(url: string): boolean {
  const base = norm(url);
  if (base) return inferRoute(base).kind === "loopback";
  const origin = norm(platform().origin ?? "");
  return !origin || inferRoute(origin).kind === "loopback";
}
export interface DeviceConn {
  readonly key: DeviceKey;
  readonly identityKey: string;
  readonly isLocal: boolean;
  readonly generation: number;
  readonly info: EnvInfo | null;
  readonly name: string;
  readonly platform: DevicePlatform | null;
  readonly base: string;
  readonly token: string | null;
  readonly scopes: DeviceScope[];
  readonly canOperate: boolean;
  readonly status: DeviceStatus;
  readonly connState: ConnState;
  readonly enabled: boolean;
  /** 桌面端处于仅远程遥控模式：本机后端只做账号代理，不作为 AI 服务端目标 */
  readonly isRemoteOnly: boolean;
  /** 经本机后端的 /api/peers 代理连接（断线重试期间按首选线路判断）：本机重启时会一起断开 */
  readonly isProxyRoute: boolean;
  readonly client: ApiClient;
  readonly events: EventBus;
  readonly convs: DeviceConvStore;
  readonly agents: DeviceAgentStore;
  readonly workspace: DeviceWorkspaceStore;
  readonly media: { param(): string | null; refresh(): Promise<void> };
}

const defaultScopes: DeviceScope[] = ["read", "operate"];
let devices: SavedDevice[] | null = null;
const list = () => devices ??= read<SavedDevice[]>(LIST_KEY, []);
function save(next: SavedDevice[]) { devices = next; write(LIST_KEY, next); }
const registry = new Map<DeviceKey, Connection>();
let directory: CloudDevice[] = [];
let openTunnel: ((d: CloudDevice) => Promise<DeviceTransport>) | undefined;
export function setTunnelFactory(factory?: typeof openTunnel) {
  const becameReady = factory && !openTunnel;
  openTunnel = factory;
  if (running && becameReady && isControlOnly()) {
    for (const d of directory) {
      const conn = registry.get(d.device_id);
      if (conn?.enabled && !conn.isKnownCloudOffline && (!conn.hasStarted || conn.status.phase === "offline")) conn.wake();
    }
  }
}
export function notifyPresenceOnline(endpointFps: Iterable<string>) {
  const online = new Set(endpointFps);
  for (const d of directory) {
    if (!online.has(d.endpoint_fp)) continue;
    d.online = true;
    const conn = registry.get(d.device_id);
    if (running && conn?.enabled && (!conn.hasStarted || conn.status.phase === "offline")) conn.wake();
  }
}
export function syncDirectoryPresence(onlineFps: Iterable<string>) {
  const online = new Set(onlineFps);
  for (const d of directory) {
    const isOnline = online.has(d.endpoint_fp);
    d.online = isOnline;
    const conn = registry.get(d.device_id);
    if (!conn || conn.isLocal || !conn.enabled) continue;
    if (isOnline) {
      if (running && (!conn.hasStarted || conn.status.phase === "offline")) conn.wake();
    } else if (conn.isKnownCloudOffline && conn.status.phase !== "online") {
      conn.markCloudOffline();
    }
  }
}
function mergedDevices(): SavedDevice[] {
  const merged = new Map(list().map((d) => [d.id, d]));
  for (const d of directory) {
    if (
      d.kind !== "device" ||
      d.capabilities?.includes("remote_only") ||
      d.device_id === "local" ||
      d.device_id === registry.get("local")?.info?.device_id
    )
      continue;
    const manual = merged.get(d.device_id);
    const route: DeviceRoute = {
      kind: "connect",
      url: isControlOnly()
        ? "pca://" + encodeURIComponent(d.device_id)
        : localBase() + "/api/peers/" + encodeURIComponent(d.device_id),
    };
    const hints: DeviceRoute[] = d.route_hints.filter((h) => {
      try {
        const url = new URL(h.url);
        return (
          url.protocol === "https:" ||
          (url.protocol === "http:" &&
            (!platform().origin?.startsWith("https:") || isLoopbackHost(url.hostname)))
        );
      } catch {
        return false;
      }
    }).map((h) => ({ kind: h.kind, url: h.url, learned: true }));
    const manualRoutes = manual ? routesOf(manual) : [];
    merged.set(d.device_id, {
      id: d.device_id,
      name: d.name,
      platform: d.platform,
      enabled: true,
      addedAt: 0,
      token: "",
      url: manual?.url || route.url,
      ...manual,
      routes: [...manualRoutes, route, ...hints],
    });
  }
  return [...merged.values()];
}
export function mergeDirectory(next: CloudDevice[], trustChanged = false) {
  const changedIds = new Set([...directory, ...next].map((d) => d.device_id));
  const old = new Map(directory.map((d) => [d.device_id, d]));
  const copied = next.map((d) => ({ ...d }));
  const fresh = new Map(copied.map((d) => [d.device_id, d]));
  directory = copied;
  let metaUpdated = false;
  for (const id of changedIds) {
    const previous = old.get(id),
      current = fresh.get(id);
    if (
      !trustChanged &&
      previous &&
      current &&
      previous.public_key === current.public_key &&
      previous.endpoint_fp === current.endpoint_fp &&
      previous.kind === current.kind &&
      previous.platform === current.platform &&
      Boolean(previous.capabilities?.includes("remote_only")) === Boolean(current.capabilities?.includes("remote_only"))
    ) {
      if (previous.name !== current.name) {
        const target =
          id === registry.get("local")?.info?.device_id ? registry.get("local") : registry.get(id);
        if (target) {
          target.setDirectoryName(current.name);
          metaUpdated = true;
        }
      }
      if (running && current.online) {
        const target = registry.get(id);
        if (target && !target.isLocal && target.enabled && (!target.hasStarted || target.status.phase === "offline")) {
          if (!previous.online || !target.hasStarted || target.isBackedOff) target.wake();
        }
      } else if (running && !current.online) {
        const target = registry.get(id);
        if (target && !target.isLocal && target.isKnownCloudOffline && target.status.phase !== "online") {
          target.markCloudOffline();
        }
      }
      continue;
    }
    const conn = registry.get(id);
    if (conn && !conn.isLocal) {
      conn.destroy();
      registry.delete(id);
    }
  }
  const localDevId = registry.get("local")?.info?.device_id;
  if (localDevId) {
    const localRow = fresh.get(localDevId);
    if (localRow && registry.get("local")?.setDirectoryName(localRow.name)) metaUpdated = true;
  }
  reconcile();
  if (metaUpdated) changed();
}

export function syncEndpointNames(endpoints: { device_id?: string | null; name: string }[]) {
  let updated = false;
  const localDevId = registry.get("local")?.info?.device_id;
  for (const ep of endpoints) {
    if (!ep.device_id || !ep.name) continue;
    const target = ep.device_id === localDevId ? registry.get("local") : registry.get(ep.device_id);
    if (target?.setDirectoryName(ep.name)) updated = true;
  }
  if (updated) changed();
}
let running = false, hostProbed = false;
let nextGeneration = 0;
let stopForeground: (() => void) | undefined;
let connections: DeviceConn[] | undefined;
let deviceSnapshot: ReturnType<typeof buildSnapshot> | undefined;
const listeners = new Set<() => void>();
function changed() {
  connections = undefined;
  deviceSnapshot = undefined;
  listeners.forEach(fn => fn());
}
export function subscribeDevices(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

class Connection implements DeviceConn {
  generation = ++nextGeneration;
  info: EnvInfo | null = null;
  status: DeviceStatus;
  readonly events = createEventBus();
  readonly client: ApiClient;
  readonly convs: DeviceConvStore;
  readonly agents: DeviceAgentStore;
  readonly workspace: DeviceWorkspaceStore;
  private transport?: DeviceTransport;
  private verified = false;
  private retired = false;
  private started = false;
  get hasStarted() { return this.started; }
  get isBackedOff() { return this.delay > 2000; }
  private cloudDirectoryEntry(): CloudDevice | undefined {
    return this.isLocal ? undefined : directory.find((d) => d.device_id === this.key);
  }
  private cloudLastSeen(): number | undefined {
    const ts = this.cloudDirectoryEntry()?.last_seen_at;
    if (!ts) return undefined;
    return ts < 1e12 ? ts * 1000 : ts;
  }
  /** 仅通过云中继连接且云端在线态明确为离线时，不盲连、不定时重连，等云端推送上线事件再建连 */
  get isKnownCloudOffline(): boolean {
    const entry = this.cloudDirectoryEntry();
    if (!entry || entry.online) return false;
    const manual = list().find((d) => d.id === this.key);
    return !manual || routesOf(manual).length === 0;
  }
  markCloudOffline() {
    const lastSeen = this.status.lastSeen ?? this.cloudLastSeen();
    if (this.status.phase === "offline" && !this.retryTimer && this.status.lastSeen === lastSeen) return;
    this.invalidate();
    this.events.setConnState("down");
    this.status = { phase: "offline", lastSeen };
    changed();
  }
  wake() {
    this.delay = 1000;
    void this.connect();
  }
  private expectedId: string | null = null;
  private identityVersion = 0;
  private delay = 1000;
  private cursor = "";
  private retryTimer?: ReturnType<typeof setTimeout>;
  private mediaTimer?: ReturnType<typeof setTimeout>;
  private stream?: { close(): void } | null;
  private ticket?: { media: string; expires_at: number };
  private route?: DeviceRoute;
  private directoryName?: string;
  private lastFailbackAt = 0;
  private badDirectRouteUntil = new Map<string, number>();
  scopes: DeviceScope[];
  constructor(readonly key: DeviceKey, private saved?: SavedDevice) {
    this.scopes = this.storedScopes() ?? (this.isLocal && !this.token ? defaultScopes : []);
    this.status = !this.enabled
      ? { phase: "disabled" }
      : this.isKnownCloudOffline
        ? { phase: "offline", lastSeen: this.cloudLastSeen() }
        : { phase: "connecting" };
    this.client = createApiClient({
      transport: () => this.transport ?? new HttpTransport(this.base), unavailable: () => this.retired || (this.isLocal ? isControlOnly() : !this.verified),
      device: key, base: () => this.base, token: () => this.token, media: () => this.media.param(),
      expectedDeviceId: () => this.isLocal ? this.expectedId : this.key,
      available: () => !this.retired && (this.verified || (this.isLocal && !this.token && !this.expectedId && this.identityVersion === 0 && this.status.phase === "connecting")),
      generation: () => this.generation, supports: cap => this.info ? !!this.info.capabilities?.includes(cap) : null, onUnauthorized: () => this.fail("unauthorized"), onMismatch: () => this.fail("mismatch"),
    });
    const gen = () => this.generation;
    const active = () => this.enabled;
    this.convs = createDeviceConvStore(this.client, this.events, gen, active);
    this.agents = createDeviceAgentStore(this.client, this.events, () => void this.convs.load(), gen, active);
    this.workspace = createDeviceWorkspaceStore(this.client, this.events, gen, () => this.info, active);
  }
  get identityKey() { return `${this.key}:${this.identityVersion}`; }
  get isLocal() { return this.key === LOCAL_DEVICE_ID; }
  get isRemoteOnly() { return this.isLocal && !!this.info?.capabilities?.includes("remote_only"); }
  get enabled() { if (this.isLocal && (isControlOnly() || this.isRemoteOnly)) return false; return this.saved?.enabled ?? true; }
  get base() { return this.route?.url ?? this.saved?.url ?? localBase(); }
  private proxyRoute(route?:DeviceRoute) {return route?.kind==="connect"&&(route.url.startsWith("pca://")||route.url===localBase()+"/api/peers/"+encodeURIComponent(this.key));}
  get isProxyRoute() {
    const route = this.route ?? (this.saved && routesOf(this.saved)[0]);
    return !!route && !route.url.startsWith("pca://") && !!this.proxyRoute(route);
  }
  private proxySelfToken(route?: DeviceRoute) {
    if (!route || !this.proxyRoute(route) || route.url.startsWith("pca://")) return null;
    return read<Record<string, string>>(SELF_KEY, {})[localBase()] ?? null;
  }
  get token() {
    if (this.proxyRoute(this.route)) return this.proxySelfToken(this.route);
    return this.saved ? this.saved.token : read<Record<string, string>>(SELF_KEY, {})[this.base] ?? null;
  }
  setDirectoryName(name?: string | null): boolean {
    const clean = name?.trim() || undefined;
    if (this.directoryName === clean) return false;
    this.directoryName = clean;
    if (this.saved && clean) this.saved = { ...this.saved, name: clean };
    return true;
  }
  get name() { return this.directoryName || this.info?.name || this.saved?.name || "本机"; }
  get platform() { return this.info?.platform ?? this.saved?.platform ?? null; }
  private storedScopes(): DeviceScope[] | undefined {
    return this.saved ? this.saved.scopes : read<Record<string, DeviceScope[]>>("device-self-scopes.v1", {})[localBase()];
  }
  get canOperate() { return this.enabled && this.scopes.includes("operate") && this.status.phase === "online"; }
  get connState() { return this.events.getConnState(); }
  private invalidate() {
    this.generation = ++nextGeneration;
    this.verified = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    clearTimeout(this.mediaTimer);
    this.mediaTimer = undefined;
    this.ticket = undefined;
    this.stream?.close();
    this.stream = null;
    this.transport?.close?.(); this.transport=undefined;
    this.client.clearToolsCache();
  }
  destroy() {
    this.retired = true;
    this.invalidate();
    this.events.setConnState("down");
    this.convs.destroy();
    this.agents.destroy();
    this.workspace.destroy();
  }
  private fail(phase: "unauthorized" | "offline" | "mismatch") {
    this.invalidate();
    this.events.setConnState("down");
    this.status = { phase, lastSeen: this.status.lastSeen ?? this.cloudLastSeen() };
    if (phase === "offline" && !this.retired && !this.isKnownCloudOffline) {
      this.retryTimer = setTimeout(() => void this.connect(), this.delay);
      this.delay = Math.min(30000, this.delay * 2);
    }
    changed();
  }
  readonly media = {
    param: () => this.ticket && this.ticket.expires_at * 1000 > Date.now() ? this.ticket.media : null,
    refresh: async () => {
      if (!this.verified || !this.token || isMock()) return;
      const gen = this.generation;
      try {
        const ticket = await this.authorized<{ media: string; expires_at: number }>("/api/auth/media");
        if (gen !== this.generation) return;
        this.ticket = ticket;
        const delay = Math.min(50 * 60000, ticket.expires_at * 1000 - Date.now() - 60000);
        clearTimeout(this.mediaTimer);
        this.mediaTimer = setTimeout(this.media.refresh, Math.max(1000, delay));
        changed();
      } catch (e) {
        if (gen !== this.generation) return;
        if (e instanceof DeviceError && e.status === 401) this.fail("unauthorized");
        else if (e instanceof DeviceError && e.status === 421) this.fail("mismatch");
        else this.mediaTimer = setTimeout(this.media.refresh, 60000);
      }
    },
  };
  private authHeaders(token: string): Record<string, string> {
    const targetId = this.isLocal ? this.expectedId : this.key;
    return { ...(token ? {Authorization: `Bearer ${token}`} : {}), ...(targetId ? {"X-Target-Device-Id": targetId} : {}) };
  }
  private authorized<T>(path: string) {
    return call<T>(this.base, path, { method: "POST", headers: this.authHeaders(this.token!) });
  }
  private async sessionScopes(route: DeviceRoute, token: string, gen: number): Promise<DeviceScope[]> {
    const headers = this.authHeaders(token);
    try {
      const {scopes}=await call<{scopes:DeviceScope[]}>(route.url,"/api/auth/session",{headers},8000,this.transport);
      if(!Array.isArray(scopes)||scopes.some(scope=>scope!=="read"&&scope!=="operate"))throw new DeviceError(401,"Invalid session scopes");
      return scopes;
    } catch (e) {
      if (route.kind === "connect" || gen !== this.generation || !(e instanceof DeviceError && e.status === 404)) throw e;
      if (isLoopbackEndpoint(route.url)) {
        throw new DeviceError(426, "回环地址上的旧版服务端不支持显式凭据鉴权，请升级服务端或改用非回环地址");
      }
      // 核验旧版服务端在该路线上确实会执行 Bearer 鉴权（防止自定义主机名映射到回环时跳过鉴权）
      let enforced = false;
      try {
        await call(route.url, "/api/auth/sessions");
      } catch (probeErr) {
        if (probeErr instanceof DeviceError && probeErr.status === 401) enforced = true;
        else throw probeErr;
      }
      if (!enforced) {
        throw new DeviceError(426, "旧版服务端在该路线未启用 Bearer 鉴权，无法确认会话权限");
      }
      await call(route.url, "/api/auth/sessions", { headers });
      return this.storedScopes() ?? defaultScopes;
    }
  }
  private async authenticate(route: DeviceRoute, token: string, gen: number) {
    const requestTicket = () => call<{ ticket?: string } | null>(route.url, "/api/auth/ticket", {
      method: "POST", headers: this.authHeaders(token),
    }, 8000, this.transport);
    const session = this.sessionScopes(route, token, gen);
    const parallel = route.kind === "connect" ? await Promise.allSettled([session, requestTicket()] as const) : undefined;
    if (parallel?.[0].status === "rejected") throw parallel[0].reason;
    const scopes = parallel ? parallel[0].value : await session;
    if (gen !== this.generation) return;
    try {
      if (parallel?.[1].status === "rejected") throw parallel[1].reason;
      const ticket = (parallel ? parallel[1].value : await requestTicket())?.ticket;
      if (!ticket) throw new DeviceError(401, "Missing session ticket");
      return { ticket, scopes };
    } catch (error) {
      // The authenticated relay can carry SSE directly when a read-only member cannot mint a ticket.
      if (this.proxyRoute(route) && scopes.includes("read") && !scopes.includes("operate") &&
          error instanceof DeviceError && error.status === 403) return { scopes, ticket: undefined };
      throw error;
    }
  }
  resetFailbackCooldown() {
    this.lastFailbackAt = 0;
    this.badDirectRouteUntil.clear();
  }
  private usableSavedRoutes(): DeviceRoute[] {
    const routes = this.saved ? routesOf(this.saved) : [inferRoute(localBase())];
    const fromDirectory = directory.some(d => d.device_id === this.key);
    const manual = fromDirectory ? list().find(d => d.id === this.key) : undefined;
    const paired = new Set(manual ? routesOf(manual).map(r => r.url) : []);
    return routes.filter(route => !(fromDirectory && !this.proxyRoute(route) && !paired.has(route.url)));
  }
  private async selectRoute(gen: number) {
    let sawMismatch = false, sawReachable = false, legacyLoopback = false;
    const routes = this.usableSavedRoutes();
    const fastProbeMs = routes.length > 1 ? 2500 : 8000;
    for (const route of routes) {
      this.transport?.close?.();
      this.transport = undefined;
      const started = Date.now();
      let authenticating = false, matchedThisRoute = false;
      try {
        if(route.url.startsWith("pca://")) {
          const entry=directory.find(d=>d.device_id===this.key);
          if(!openTunnel||!entry)continue;
          const transport=await openTunnel(entry);
          if(gen!==this.generation){transport.close?.();return;}
          transport.onMediaReady=changed;this.transport=transport;
        }
        const proxyTok = this.proxySelfToken(route);
        const probeTimeout = route.kind === "connect" ? 8000 : fastProbeMs;
        let info: EnvInfo;
        let detectedKind: RouteKind = route.kind;
        let detectedUrl = route.url;
        if (this.transport) {
          info = await call<EnvInfo>("", "/api/env/info", {}, 8000, this.transport);
          if (this.transport.routeKind) detectedKind = this.transport.routeKind;
          if (this.transport.routeUrl) detectedUrl = this.transport.routeUrl;
        } else if (this.proxyRoute(route)) {
          const res = await callRaw<EnvInfo>(
            route.url,
            "/api/env/info",
            proxyTok ? { headers: this.authHeaders(proxyTok) } : {},
            8000,
          );
          info = res.data;
          const headerKind = res.headers.get("x-pca-route-kind") as RouteKind | null;
          if (headerKind && headerKind in ROUTE_RANK) detectedKind = headerKind;
        } else if (isMock()) {
          info = await envInfo(route.url);
        } else {
          info = await call<EnvInfo>(route.url, "/api/env/info", {}, probeTimeout);
        }
        if (gen !== this.generation) return;
        if (!info?.device_id) continue;
        if (!this.isLocal && info.device_id !== this.key) { sawMismatch = true; continue; }
        if (this.isLocal && this.expectedId && info.device_id !== this.expectedId) { sawMismatch = true; continue; }
        matchedThisRoute = true;
        const latencyMs = Date.now() - started;
        if (this.isLocal) {
          this.expectedId ??= info.device_id;
          this.info = info;
          hostProbed = true;
          reconcile();
        }
        const token = this.proxyRoute(route) ? (proxyTok ?? "") : this.token;
        authenticating = !!token || route.kind === "connect";
        const session = authenticating && !isMock() ? await this.authenticate(route, token ?? "", gen) : undefined;
        if (gen !== this.generation) return;
        this.route = route;
        this.info = info;
        this.scopes = authenticating ? session?.scopes ?? [] : [...defaultScopes];
        this.verified = true;
        this.status = { phase: "online", activeUrl: detectedUrl, routeKind: detectedKind, latencyMs, lastSeen: Date.now() };
        if (this.saved) {
          this.saved = { ...this.saved, scopes: this.scopes, name: this.name, platform: this.platform ?? undefined };
          save(list().map(d => d.id === this.key ? {...d,scopes:this.scopes,name:this.name} : d));
        }
        return { ticket: session?.ticket };
      } catch (e) {
        if (gen !== this.generation) return;
        if (e instanceof DeviceError && e.status === 421) {
          sawMismatch = true;
          continue;
        }
        if (e instanceof DeviceError && e.status === 401 && authenticating) {
          this.fail("unauthorized");
          return;
        }
        if (e instanceof DeviceError && e.status === 426 && authenticating) {
          legacyLoopback = true;
          continue;
        }
        if (matchedThisRoute) sawReachable = true;
      }
    }
    this.fail(sawMismatch && !sawReachable ? "mismatch" : legacyLoopback && !sawReachable ? "unauthorized" : "offline");
  }
  async connect(opts?: { force?: boolean }) {
    if (this.retired || (!this.isLocal && !this.enabled) || (this.isLocal && isControlOnly())) return;
    if (!opts?.force && this.isKnownCloudOffline) {
      this.markCloudOffline();
      return;
    }
    this.started = true;
    this.invalidate();
    this.route = undefined;
    const gen = this.generation;
    this.events.setConnState("down");
    this.events.setConnState("connecting");
    this.status = { phase: "connecting", lastSeen: this.status.lastSeen };
    changed();
    try {
      const route = await this.selectRoute(gen);
      if (!route || gen !== this.generation) return;
      const params = new URLSearchParams();
      if (route.ticket && (!this.isProxyRoute || this.token)) params.set("ticket", route.ticket);
      if (!this.transport && isLocalHostTarget(this.base) && platform().localToken) {
        params.set("local_token", platform().localToken!);
      }
      const targetId = this.isLocal ? this.expectedId : this.key;
      if (targetId) params.set("target_device", targetId);
      if (this.cursor) params.set("since", this.cursor);
      const qs = params.toString();
      changed();
      void this.media.refresh();
      if (isMock()) { this.events.setConnState("open"); changed(); return; }
      const transport = this.transport ?? new HttpTransport(this.base);
      const stream = transport.openEventStream("/api/events" + (qs ? "?" + qs : ""), {
        onOpen: () => {
          if (gen !== this.generation) return;
          this.delay = 1000;
          this.events.setConnState("open");
          changed();
        },
        onError: () => { if (gen === this.generation) this.fail("offline"); },
        onMessage: data => {
          if (gen !== this.generation) return;
          let e;
          try { e = JSON.parse(data); } catch { return; }
          if (!e || typeof e.type !== "string") return;
          if (typeof e.epoch === "string" && typeof e.seq === "number") this.cursor = `${e.epoch}:${e.seq}`;
          if (e.type === "resync") {
            this.events.setConnState("down");
            this.events.setConnState("open");
          } else this.events.emit(e as ServerEvent);
        },
      });
      if (gen !== this.generation) { stream?.close(); return; }
      this.stream = stream;
      if (this.isRemoteOnly) {
        this.convs.reset();
        this.agents.reset();
        this.workspace.reset();
        resetScope();
        changed();
      } else if (!stream && this.connState !== "open") {
        void this.convs.load();
        void this.agents.refresh();
        void this.workspace.load();
      }
    } catch {
      if (gen === this.generation) this.fail("offline");
    } finally {
      if (running && this.isLocal && !this.retired && !hostProbed && this.status.phase !== "connecting") { hostProbed = true; reconcile(); }
    }
  }
  async probe() {
    if (this.status.phase === "offline") {
      if (this.isKnownCloudOffline) return;
      return this.connect();
    }
    if (this.status.phase !== "online" || isMock()) return;
    const gen = this.generation;
    try {
      const proxyTok = this.proxySelfToken(this.route);
      let info: EnvInfo;
      let nextRouteKind = this.status.routeKind;
      if (this.transport) {
        info = await call<EnvInfo>("", "/api/env/info", {}, 8000, this.transport);
      } else if (this.proxyRoute(this.route)) {
        const res = await callRaw<EnvInfo>(
          this.base,
          "/api/env/info",
          proxyTok ? { headers: this.authHeaders(proxyTok) } : {},
          8000,
        );
        info = res.data;
        const headerKind = res.headers.get("x-pca-route-kind") as RouteKind | null;
        if (headerKind && headerKind in ROUTE_RANK) nextRouteKind = headerKind;
      } else {
        info = await envInfo(this.base);
      }
      if (gen !== this.generation) return;
      const sameRole = Boolean(info.capabilities?.includes("remote_only")) === Boolean(this.info?.capabilities?.includes("remote_only"));
      if (info.device_id === this.info?.device_id && sameRole) {
        const token = this.token;
        const route = this.route ?? inferRoute(this.base);
        const scopes = token || route.kind === "connect" ? await this.sessionScopes(route, token ?? "", gen) : defaultScopes;
        if (gen !== this.generation) return;
        this.scopes = scopes;
        this.status = { ...this.status, ...(nextRouteKind ? { routeKind: nextRouteKind } : {}), lastSeen: Date.now() };
        changed();
        void this.maybeFailback(gen);
        return;
      }
    } catch (e) {
      if (gen !== this.generation) return;
      if (e instanceof DeviceError && e.status === 421) return this.fail("mismatch");
      if (e instanceof DeviceError && (e.status === 401 || e.status === 426)) return this.fail("unauthorized");
    }
    await this.connect();
  }
  /** 当前位于备选路线（如云中继）时，每 60s 静默预检更高优先级的直连/局域网路线，可用则自动升级切回 */
  private async maybeFailback(gen: number) {
    if (this.isLocal || !this.saved || !this.route || isMock()) return;
    const now = Date.now();
    if (now - this.lastFailbackAt < 60_000) return;
    const routes = this.usableSavedRoutes();
    const curIdx = routes.findIndex(r => r.url === this.route?.url);
    if (curIdx <= 0) return;
    this.lastFailbackAt = now;
    for (const candidate of routes.slice(0, curIdx)) {
      if (candidate.url.startsWith("pca://")) continue;
      if ((this.badDirectRouteUntil.get(candidate.url) ?? 0) > now) continue;
      try {
        const probe = await call<EnvInfo>(candidate.url, "/api/env/info", {}, 2000);
        if (gen !== this.generation) return;
        if (probe?.device_id === this.key) {
          this.badDirectRouteUntil.delete(candidate.url);
          await this.connect();
          return;
        }
      } catch {
        this.badDirectRouteUntil.set(candidate.url, now + 120_000);
      }
    }
  }
  resetIdentity() {
    this.expectedId = null;
    this.info = null;
    this.cursor = "";
    this.identityVersion++;
    this.convs.reset();
    this.agents.reset();
    this.workspace.reset();
    resetScope();
    changed();
  }
}
export function normalizeDeviceKey(raw: string | null | undefined): DeviceKey {
  return !raw || raw === registry.get("local")?.info?.device_id ? "local" : raw;
}
export function getHostConn(): DeviceConn {
  let host = registry.get("local");
  if (!host) { host = new Connection("local"); registry.set("local", host); }
  return host;
}
function reconcile() {
  const hostId = getHostConn().info?.device_id;
  if (hostId && list().some(d => d.id === hostId)) save(list().filter(d => d.id !== hostId));
  const wanted = new Map((isMock() || (!hostProbed && !isControlOnly()) ? [] : mergedDevices()).map(d => [d.id, d]));
  for (const [key, c] of registry) {
    if (key !== "local" && (!wanted.has(key) || wanted.get(key)?.enabled !== c.enabled)) {
      c.destroy(); registry.delete(key);
    }
  }
  for (const [key, d] of wanted) {
    let conn = registry.get(key);
    if (!conn) {
      conn = new Connection(key, d);
      registry.set(key, conn);
    }
    if (running && d.enabled && !conn.hasStarted && !conn.isKnownCloudOffline) void conn.connect();
  }
  changed();
}
export function getConn(key: DeviceKey): DeviceConn | undefined {
  const normalized = normalizeDeviceKey(key);
  return normalized === "local" ? getHostConn() : registry.get(normalized);
}
export function getConnections(): DeviceConn[] {
  getHostConn();
  return connections ??= [...registry.values()];
}
function buildSnapshot() {
  const connections = getConnections();
  return { local: getHostConn(), devices: mergedDevices(), statuses: Object.fromEntries(connections.map(c => [c.key, c.status])), connections };
}
const getDeviceSnapshot = () => deviceSnapshot ??= buildSnapshot();
export const useDevices = () => useSyncExternalStore(subscribeDevices, getDeviceSnapshot, getDeviceSnapshot);
export const useConnections = () => useSyncExternalStore(subscribeDevices, getConnections, getConnections);
export function useConn(key: DeviceKey) { useConnections(); return getConn(key); }
export const DeviceContext = createContext<DeviceKey>("local");
export const useDeviceKey = () => useContext(DeviceContext);
export function useDeviceConn(key?: DeviceKey) { const context = useDeviceKey(); return useConn(key ?? context); }
const unavailable = createApiClient({device:"unavailable",base:()=>"",unavailable:()=>true});
export function useClient(key?: DeviceKey) { return useDeviceConn(key)?.client ?? unavailable; }

function stopDevices() {
  running = false;
  hostProbed = false;
  stopForeground?.();
  stopForeground = undefined;
  registry.forEach(c => c.destroy());
  registry.clear();
  changed();
}
export function startDevices(): () => void {
  if (running) return stopDevices;
  running = true;
  getHostConn();
  stopForeground = platform().onForeground(() => {
    for (const c of registry.values()) {
      c.resetFailbackCooldown();
      if (c.status.phase === "offline" && !c.isKnownCloudOffline) c.wake();
      else if (c.status.phase === "online") void c.probe();
    }
  });
  const onNetOnline = () => {
    for (const c of registry.values()) {
      c.resetFailbackCooldown();
      if (c.status.phase === "offline" && !c.isKnownCloudOffline) c.wake();
      else if (c.status.phase === "online") void c.probe();
    }
  };
  if (typeof window !== "undefined") window.addEventListener("online", onNetOnline);
  const origStop = stopForeground;
  stopForeground = () => {
    origStop();
    if (typeof window !== "undefined") window.removeEventListener("online", onNetOnline);
  };
  if (isControlOnly()) reconcile(); else void registry.get("local")!.connect();
  return stopDevices;
}
export function resetDevicesForTest() {
  stopDevices();
  installMock(null);
  devices = null; directory=[];
  resetMergedState();
  resetDesktopHostState();
  changed();
}

// ---------------------------------------------------------------- 桌面端宿主角色与状态

const NON_DESKTOP_SNAPSHOT: { state: DesktopHostState | null; loaded: boolean } = { state: null, loaded: true };
let desktopSnapshot: { state: DesktopHostState | null; loaded: boolean } = { state: null, loaded: false };
let desktopSubbed = false;
let stopDesktopSub: (() => void) | undefined;
const desktopListeners = new Set<() => void>();
function emitDesktop(next: { state: DesktopHostState | null; loaded: boolean }) {
  desktopSnapshot = next;
  desktopListeners.forEach((fn) => fn());
}
function applyDesktopState(next: DesktopHostState) {
  const prev = desktopSnapshot.state;
  if (next.managed && next.apiBase) setManagedApiBase(next.apiBase);
  emitDesktop({ state: next, loaded: true });
  const roleOrBaseChanged = !!prev && (prev.activeRole !== next.activeRole || prev.apiBase !== next.apiBase);
  const becameReady = !!prev && (prev.hostStatus === "switching" || prev.hostStatus === "starting") && next.hostStatus === "ready";
  if (running && (roleOrBaseChanged || becameReady) && next.hostStatus === "ready") {
    void retryDevice("local");
  }
}
function ensureDesktopHostInit() {
  if (desktopSubbed) return;
  const p = platform();
  if (!p.isDesktop || !p.getDesktopState) {
    desktopSubbed = true;
    return;
  }
  desktopSubbed = true;
  stopDesktopSub = p.onDesktopState?.((st) => applyDesktopState(st));
  void p.getDesktopState().then(
    (st) => applyDesktopState(st),
    () => emitDesktop({ state: desktopSnapshot.state, loaded: true }),
  );
}
function resetDesktopHostState() {
  stopDesktopSub?.();
  stopDesktopSub = undefined;
  desktopSubbed = false;
  setManagedApiBase("");
  desktopSnapshot = { state: null, loaded: false };
}
export function subscribeDesktopHost(fn: () => void) {
  ensureDesktopHostInit();
  desktopListeners.add(fn);
  return () => void desktopListeners.delete(fn);
}
export function getDesktopHostSnapshot() {
  const p = platform();
  if (!p.isDesktop || !p.getDesktopState) return NON_DESKTOP_SNAPSHOT;
  return desktopSnapshot;
}
export const useDesktopHostState = () =>
  useSyncExternalStore(subscribeDesktopHost, getDesktopHostSnapshot, getDesktopHostSnapshot);
export async function setDesktopRole(role: DesktopRole): Promise<DesktopHostState> {
  const fn = platform().setRole;
  if (!fn) throw new Error("当前环境不支持切换本机角色");
  const next = await fn(role);
  applyDesktopState(next);
  if (running) await retryDevice("local");
  return next;
}
export async function setDesktopCloseBehavior(behavior: CloseBehavior): Promise<DesktopHostState> {
  const fn = platform().setCloseBehavior;
  if (!fn) throw new Error("当前环境不支持修改关闭行为");
  const next = await fn(behavior);
  applyDesktopState(next);
  return next;
}
export function completePairApproval(
  url: string,
  info: EnvInfo,
  auth: { token: string; scopes: DeviceScope[] },
  opts: { kind?: RouteKind; extraRoutes?: { kind: RouteKind; url: string }[] } = {},
): SavedDevice {
  const base = norm(url);
  const existing = list().find((d) => d.id === info.device_id);
  const addedAt = existing?.addedAt ?? Date.now();
  const nextRoute: DeviceRoute = { ...inferRoute(base), ...(opts.kind ? { kind: opts.kind } : {}) };
  const extras: DeviceRoute[] = (opts.extraRoutes ?? [])
    .map((r) => ({ ...inferRoute(norm(r.url)), kind: r.kind }))
    .filter((r) => norm(r.url) !== base);
  const seenUrls = new Set([base]);
  const deduped: DeviceRoute[] = [nextRoute];
  for (const r of [...extras, ...(existing?.routes ?? (existing ? [inferRoute(existing.url)] : []))]) {
    const u = norm(r.url);
    if (seenUrls.has(u)) continue;
    seenUrls.add(u);
    deduped.push(r);
  }
  const device: SavedDevice = {
    id: info.device_id,
    name: info.name,
    platform: info.platform,
    scopes: auth.scopes,
    url: base,
    routes: deduped,
    token: auth.token,
    enabled: true,
    addedAt,
  };
  save([...list().filter((d) => d.id !== device.id), device]);
  registry.get(device.id)?.destroy();
  registry.delete(device.id);
  reconcile();
  return device;
}

/** 附近设备免密弹窗请求：向目标设备发起连接请求，目标端自动弹出「是否允许」确认卡 */
export async function requestPairApproval(
  url: string,
  opts: { localId?: string; label: string; platform?: string; persistent?: boolean },
): Promise<{ request_id: string; poll_secret: string; verify_code: string; expires_at: number; info: EnvInfo }> {
  if (isMock()) throw new DeviceError(0, "演示模式无法配对设备");
  const base = norm(url);
  const info = await envInfo(base);
  if (info.device_id === opts.localId || info.device_id === getHostConn().info?.device_id) {
    throw new DeviceError(0, "这是本机，无需添加");
  }
  const res = await call<{ request_id: string; poll_secret: string; verify_code: string; expires_at: number }>(
    base,
    "/api/auth/pair-requests",
    {
      method: "POST",
      body: JSON.stringify({
        client_label: opts.label,
        platform: opts.platform || "unknown",
        persistent: Boolean(opts.persistent),
      }),
    },
  );
  return { ...res, info };
}

/** 轮询附近设备免密连接请求的审批状态，批准后自动单次领取会话令牌 */
export async function pollPairApproval(
  url: string,
  requestId: string,
  pollSecret: string,
): Promise<{
  status: "pending" | "denied" | "expired" | "approved";
  expires_at?: number | null;
  session_id?: string;
  token?: string;
  scopes?: DeviceScope[];
  temporary?: boolean;
}> {
  const base = norm(url);
  return call(base, `/api/auth/pair-requests/${encodeURIComponent(requestId)}/poll`, {
    method: "POST",
    body: JSON.stringify({ poll_secret: pollSecret }),
  });
}

export async function addDevice(
  url: string,
  code: string,
  opts: {
    localId?: string;
    label: string;
    kind?: RouteKind;
    deviceCode?: string;
    persistent?: boolean;
    extraRoutes?: { kind: RouteKind; url: string }[];
  },
) {
  if (isMock()) throw new DeviceError(0, "演示模式无法配对设备");
  const base = norm(url);
  const info = await envInfo(base);
  if (info.device_id === opts.localId || info.device_id === getHostConn().info?.device_id) throw new DeviceError(0, "这是本机，无需添加");
  const { token, scopes } = await exchange(base, code, opts.label, {
    deviceCode: opts.deviceCode,
    persistent: opts.persistent,
  });
  return completePairApproval(base, info, { token, scopes }, { kind: opts.kind, extraRoutes: opts.extraRoutes });
}

/** 通过 UU 远程风格「9 位设备码 + 6 位访问密码」自动定位并连接目标设备（先查云端目录，离线兜底局域网/Tailscale 自动发现） */
export async function connectByDeviceCode(
  rawDeviceCode: string,
  rawPassword: string,
  opts: {
    localId?: string;
    label: string;
    persistent?: boolean;
    localClient?: {
      resolveDeviceCode(code: string, password: string): Promise<{
        device_id: string;
        name: string;
        platform: string;
        route_hints: { kind: "lan" | "tailscale" | "direct"; url: string }[];
        online: boolean;
        same_account: boolean;
      }>;
      discoverNearby(): Promise<{
        peers: {
          device_id: string;
          name: string;
          platform: string;
          kind: "lan" | "tailscale";
          url: string;
          routes: { kind: "lan" | "tailscale" | "direct"; url: string }[];
          device_code?: string | null;
        }[];
      }>;
    };
    controlUrl?: string;
  },
): Promise<{ device: SavedDevice; temporary: boolean }> {
  if (isMock()) throw new DeviceError(0, "演示模式无法配对设备");
  const deviceCode = rawDeviceCode.replace(/[\s-]+/g, "");
  const password = rawPassword.replace(/[\s-]+/g, "").toUpperCase();
  if (!/^[1-9]\d{8}$/.test(deviceCode)) throw new DeviceError(400, "请输入 9 位数字设备码");
  if (password.length < 4) throw new DeviceError(400, "请输入对方设备上显示的访问密码");

  let resolved: {
    device_id: string;
    name: string;
    platform: string;
    route_hints: { kind: "lan" | "tailscale" | "direct"; url: string }[];
    online: boolean;
    same_account: boolean;
  } | null = null;
  let resolveErr: unknown = null;

  // 1. 优先查云端目录（带密码哈希校验 + 5 次锁定防爆破）
  try {
    if (opts.localClient) {
      resolved = await opts.localClient.resolveDeviceCode(deviceCode, password);
    } else {
      const cpBase = norm(opts.controlUrl || "https://serviceagent.bbfss.net");
      const res = await fetch(`${cpBase}/api/cp/device-code/resolve`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: deviceCode, password }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new DeviceError(
          res.status,
          (data && typeof data.message === "string" && data.message) || "设备码或访问密码不正确",
        );
      }
      resolved = data;
    }
  } catch (e) {
    resolveErr = e;
    const status = (e as { status?: number })?.status;
    // 密码明确错误或触发 429 限流时直接反馈，不再继续盲探
    if (status === 429) throw e;
  }

  // 2. 若云端未命中（例如目标设备未登录云账号、纯内网离线），回退到本机局域网 / Tailscale 自动发现匹配设备码
  const candidateRoutes: { kind: RouteKind; url: string }[] = [];
  const pushRoute = (kind: RouteKind, rawUrl: string) => {
    const u = norm(rawUrl);
    if (!u || candidateRoutes.some((r) => r.url === u)) return;
    candidateRoutes.push({ kind, url: u });
  };

  if (resolved) {
    if (resolved.device_id === opts.localId || resolved.device_id === getHostConn().info?.device_id) {
      throw new DeviceError(0, "这是本机设备码，无需添加自己");
    }
    if (resolved.same_account && resolved.online && registry.has(resolved.device_id)) {
      throw new DeviceError(0, `「${resolved.name}」已在当前账号下自动互联，无需重复添加`);
    }
    const order: Record<string, number> = { lan: 0, tailscale: 1, direct: 2 };
    for (const h of [...resolved.route_hints].sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9))) {
      pushRoute(h.kind, h.url);
    }
  }

  if (!candidateRoutes.length && opts.localClient) {
    try {
      const scan = await opts.localClient.discoverNearby();
      const hit = scan.peers.find((p) => p.device_code?.replace(/[\s-]+/g, "") === deviceCode);
      if (hit) {
        resolved = resolved ?? {
          device_id: hit.device_id,
          name: hit.name,
          platform: hit.platform,
          route_hints: hit.routes,
          online: true,
          same_account: false,
        };
        pushRoute(hit.kind, hit.url);
        for (const r of hit.routes) pushRoute(r.kind, r.url);
      }
    } catch {
      /* ignore local discovery fallback error */
    }
  }

  if (!resolved) {
    if (resolveErr instanceof Error) throw resolveErr;
    throw new DeviceError(401, "设备码或访问密码不正确");
  }

  if (!candidateRoutes.length) {
    throw new DeviceError(
      0,
      `已核验「${resolved.name}」，但两台设备当前无可达直连线路。请连同一 Wi-Fi / 同一 Tailscale，或两台设备登录同一账号自动走云中继。`,
    );
  }

  // 3. 并发探测全部候选路由，优先选通最快的一条完成配对
  let winner: { kind: RouteKind; url: string } | null = null;
  try {
    winner = await Promise.any(
      candidateRoutes.map(async (r) => {
        const info = await call<EnvInfo>(r.url, "/api/env/info", {}, 2500);
        if (resolved && info.device_id !== resolved.device_id) {
          throw new DeviceError(421, "目标设备身份不匹配");
        }
        return r;
      }),
    );
  } catch {
    throw new DeviceError(
      0,
      `已核验「${resolved.name}」，但当前网络无法直达该设备。请确认两台设备在同一局域网或同一 Tailscale，或登录同一账号自动走云中继。`,
    );
  }

  const device = await addDevice(winner.url, password, {
    localId: opts.localId,
    label: opts.label,
    kind: winner.kind,
    deviceCode,
    persistent: opts.persistent,
    extraRoutes: candidateRoutes,
  });
  return { device, temporary: !opts.persistent };
}

/** 为已有设备追加一条额外直连线路（如局域网 / Tailscale / 公网 HTTPS / SSH 本地转发）并校验目标设备身份 */
export async function addDeviceRoute(
  deviceId: string,
  rawUrl: string,
  opts?: { kind?: RouteKind; code?: string; label?: string },
): Promise<SavedDevice> {
  if (isMock()) throw new DeviceError(0, "演示模式无法添加线路");
  const trimmed = rawUrl.trim();
  const base = norm(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
  const info = await envInfo(base);
  if (info.device_id !== deviceId) throw new DeviceError(421, "该地址指向另一台设备，无法合并为同一设备的线路");
  const existing = list().find(d => d.id === deviceId);
  let token = existing?.token ?? "";
  let scopes = existing?.scopes;
  if (opts?.code?.trim()) {
    const res = await exchange(base, opts.code.trim().toUpperCase(), opts.label || "客户端");
    token = res.token;
    scopes = res.scopes;
  } else if (!token) {
    throw new DeviceError(401, "首次添加该设备的直连线路需要填写配对码");
  }
  const route: DeviceRoute = { ...inferRoute(base), ...(opts?.kind ? { kind: opts.kind } : {}), ...(opts?.label ? { label: opts.label } : {}) };
  const prevRoutes = existing ? (existing.routes ?? [inferRoute(existing.url)]).filter(r => norm(r.url) !== base) : [];
  const nextRoutes = [...prevRoutes, route].sort((a, b) => (a.priority ?? 1000 + ROUTE_RANK[a.kind]) - (b.priority ?? 1000 + ROUTE_RANK[b.kind]));
  const device: SavedDevice = {
    id: deviceId,
    name: existing?.name || info.name,
    platform: existing?.platform || info.platform,
    scopes: scopes ?? existing?.scopes,
    url: nextRoutes[0]?.url ?? base,
    routes: nextRoutes,
    token,
    enabled: existing?.enabled ?? true,
    addedAt: existing?.addedAt ?? Date.now(),
  };
  save([...list().filter(d => d.id !== deviceId), device]);
  registry.get(deviceId)?.destroy();
  registry.delete(deviceId);
  reconcile();
  return device;
}

/** 调整已保存设备的线路优先级顺序并立即生效 */
export function reorderDeviceRoutes(deviceId: string, orderedUrls: string[]) {
  const existing = list().find(d => d.id === deviceId);
  if (!existing) return;
  const rank = new Map(orderedUrls.map((u, i) => [norm(u), i + 1]));
  const current = existing.routes ?? [inferRoute(existing.url)];
  const nextRoutes = current
    .map(r => ({ ...r, url: norm(r.url), priority: rank.get(norm(r.url)) ?? 999 }))
    .sort((a, b) => a.priority - b.priority);
  const next: SavedDevice = { ...existing, url: nextRoutes[0]?.url ?? existing.url, routes: nextRoutes };
  save(list().map(d => d.id === deviceId ? next : d));
  registry.get(deviceId)?.destroy();
  registry.delete(deviceId);
  reconcile();
}

/** 删除单条已保存线路（若为非云端设备的唯一线路则拒绝，提示改为忘记设备） */
export function removeDeviceRoute(deviceId: string, targetUrl: string) {
  const existing = list().find(d => d.id === deviceId);
  if (!existing) return;
  const target = norm(targetUrl);
  const remaining = (existing.routes ?? [inferRoute(existing.url)]).filter(r => norm(r.url) !== target);
  const inCloud = directory.some(d => d.device_id === deviceId);
  if (remaining.length === 0) {
    if (!inCloud) throw new DeviceError(400, "这是该设备的唯一线路，如需移除请使用「忘记设备」");
    save(list().filter(d => d.id !== deviceId));
  } else {
    save(list().map(d => d.id === deviceId ? { ...d, url: remaining[0].url, routes: remaining } : d));
  }
  registry.get(deviceId)?.destroy();
  registry.delete(deviceId);
  reconcile();
}
export function forgetDevice(id: string) { save(list().filter(d => d.id !== id)); reconcile(); }
export function setDeviceEnabled(id: string, enabled: boolean) {
  save(list().map(d => d.id === id ? { ...d, enabled } : d));
  reconcile();
}
export function retryDevice(key: DeviceKey) {
  const conn = registry.get(normalizeDeviceKey(key));
  if (!conn) return;
  if (conn.isLocal && conn.status.phase === "mismatch") conn.resetIdentity();
  return conn.connect({ force: true });
}
export function watchDevices(intervalMs = 15000) {
  const timer = setInterval(() => { for (const c of registry.values()) void c.probe(); }, intervalMs);
  return () => clearInterval(timer);
}
export async function consumePairingHash(hash: string, origin: string, label: string) {
  const code = new URLSearchParams(hash.replace(/^#\/?/, "")).get("pair");
  if (!code || isMock()) return false;
  const { token, scopes } = await exchange(origin, code.toUpperCase(), label);
  for (const [key, value] of [[SELF_KEY, token], ["device-self-scopes.v1", scopes]] as const) {
    write(key, { ...read(key, {}), "": value, [norm(origin)]: value });
  }
  if (running) void retryDevice("local");
  return true;
}
export function consumeLegacyActiveDevice(currentHash: string): string | null {
  const key = "device-active.v1";
  const id = read<string | null>(key, null);
  platform().storage.remove(key);
  if (!id || normalizeDeviceKey(id) === "local" || !list().some(d => d.id === id && d.enabled) || /^#?\/d\//.test(currentHash)) return null;
  const route = parseHash(currentHash);
  return GLOBAL_PAGES.has(route.page) ? null : formatHref(route.page, route.id, id);
}
