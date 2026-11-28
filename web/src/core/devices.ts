// 设备（Environment）目录：这台客户端能连哪些设备、各自凭据与在线状态，以及配对。
// 参照 T3 Code 的 connection catalog：路线只是提示，连上后先核对 device_id 再发凭据。
import { useSyncExternalStore } from "react";
import { platform } from "./platform";

export interface EnvInfo {
  device_id: string;
  name: string;
  public_key: string;
  version: string;
  capabilities: string[];
  epoch: string;
}

export interface SavedDevice {
  id: string;
  name: string;
  url: string;
  token: string;
  enabled: boolean;
  addedAt: number;
}

export type DevicePhase = "connecting" | "online" | "offline" | "unauthorized" | "mismatch" | "disabled";
export interface DeviceStatus {
  phase: DevicePhase;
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

// ---------------------------------------------------------------- 订阅
let devices: SavedDevice[] | null = null;
let statuses: Record<string, DeviceStatus> = {};
let snapshot: { devices: SavedDevice[]; statuses: Record<string, DeviceStatus> } | null = null;
const subs = new Set<() => void>();
const list = () => (devices ??= read<SavedDevice[]>(LIST_KEY, []));
function changed() {
  snapshot = null;
  subs.forEach((fn) => fn());
}
function save(next: SavedDevice[]) {
  devices = next;
  write(LIST_KEY, next);
  changed();
}
function setStatus(id: string, s: DeviceStatus) {
  statuses = { ...statuses, [id]: s };
  changed();
}
const getSnapshot = () => (snapshot ??= { devices: list(), statuses });
const subscribe = (fn: () => void) => {
  subs.add(fn);
  return () => void subs.delete(fn);
};
export const useDevices = () => useSyncExternalStore(subscribe, getSnapshot);

// ---------------------------------------------------------------- 凭据
/** 某地址应带的 Bearer token：已保存设备优先，其次是本页经配对链接拿到的 token */
export function tokenFor(base: string): string | null {
  const b = norm(base);
  const saved = list().find((d) => norm(d.url) === b);
  if (saved) return saved.token;
  return read<Record<string, string>>(SELF_KEY, {})[b] ?? null;
}
export const authHeaders = (base: string): Record<string, string> => {
  const t = tokenFor(base);
  return t ? { Authorization: `Bearer ${t}` } : {};
};

// ---------------------------------------------------------------- 请求
async function call<T>(base: string, path: string, init: RequestInit = {}, timeoutMs = 8000): Promise<T> {
  const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = setTimeout(() => ctl?.abort(), timeoutMs);
  try {
    const res = await fetch(norm(base) + path, {
      ...init,
      signal: ctl?.signal,
      headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers as Record<string, string>) },
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new DeviceError(res.status, (data && typeof data.detail === "string" && data.detail) || `${res.status}`);
    return data as T;
  } catch (e) {
    if (e instanceof DeviceError) throw e;
    throw new DeviceError(0, (e as Error)?.name === "AbortError" ? "连接超时" : "无法连接");
  } finally {
    clearTimeout(timer);
  }
}
export class DeviceError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
export const envInfo = (base: string) => call<EnvInfo>(base, "/api/env/info");

// ---------------------------------------------------------------- 配对
/** 配对链接：设备地址 + #pair=配对码。配对码放在 # 之后，不会随请求发给任何服务器 */
export const pairingLink = (base: string, code: string) => `${norm(base)}/#pair=${encodeURIComponent(code)}`;

/** 解析粘贴内容：完整配对链接，或「地址」+ 单独的配对码 */
export function parsePairing(address: string, code = ""): { url: string; code: string } | null {
  const raw = address.trim();
  if (!raw) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const u = new URL(withScheme);
    const fromHash = new URLSearchParams(u.hash.replace(/^#\/?/, "")).get("pair") ?? "";
    const c = (code.trim() || fromHash).toUpperCase();
    return c ? { url: u.origin, code: c } : null;
  } catch {
    return null;
  }
}

async function exchange(base: string, code: string, label: string) {
  return call<{ session_id: string; token: string; scopes: string[] }>(base, "/api/auth/pair", {
    method: "POST",
    body: JSON.stringify({ code, client_label: label }),
  });
}

/** 添加设备：先认出对方是谁，再用配对码换取会话 token */
export async function addDevice(url: string, code: string, opts: { localId?: string; label: string }): Promise<SavedDevice> {
  const base = norm(url);
  const info = await envInfo(base);
  if (opts.localId && info.device_id === opts.localId) throw new DeviceError(0, "这是本机，无需添加");
  const { token } = await exchange(base, code, opts.label);
  const existing = list().find((d) => d.id === info.device_id);
  const device: SavedDevice = { id: info.device_id, name: info.name, url: base, token, enabled: true, addedAt: existing?.addedAt ?? Date.now() };
  save([...list().filter((d) => d.id !== info.device_id), device]);
  void probe(device);
  return device;
}

export function forgetDevice(id: string) {
  save(list().filter((d) => d.id !== id));
  const { [id]: _, ...rest } = statuses;
  statuses = rest;
  changed();
}

export function setDeviceEnabled(id: string, enabled: boolean) {
  save(list().map((d) => (d.id === id ? { ...d, enabled } : d)));
  const d = list().find((x) => x.id === id);
  if (d) void probe(d);
}

/**
 * 打开带 #pair= 的配对链接时自动配对本页所在的设备。
 * 成功返回 true；hash 由调用方清理（不留在地址栏和历史里）。
 */
export async function consumePairingHash(hash: string, origin: string, label: string): Promise<boolean> {
  const code = new URLSearchParams(hash.replace(/^#\/?/, "")).get("pair");
  if (!code) return false;
  const { token } = await exchange(origin, code.toUpperCase(), label);
  // 本页与该设备同源：请求地址为空串（同源），按空串存
  write(SELF_KEY, { ...read<Record<string, string>>(SELF_KEY, {}), "": token });
  return true;
}

// ---------------------------------------------------------------- 探活
/** 探测一台设备：地址只是提示，必须仍是同一个 device_id，且 token 仍有效 */
export async function probe(d: SavedDevice) {
  if (!d.enabled) return setStatus(d.id, { phase: "disabled", lastSeen: statuses[d.id]?.lastSeen });
  const prev = statuses[d.id];
  if (!prev) setStatus(d.id, { phase: "connecting" });
  const started = Date.now();
  try {
    const info = await envInfo(d.url);
    if (info.device_id !== d.id) return setStatus(d.id, { phase: "mismatch", lastSeen: prev?.lastSeen });
    const latencyMs = Date.now() - started;
    await call(d.url, "/api/auth/sessions", { headers: { Authorization: `Bearer ${d.token}` } });
    if (info.name !== d.name) save(list().map((x) => (x.id === d.id ? { ...x, name: info.name } : x)));
    setStatus(d.id, { phase: "online", latencyMs, lastSeen: Date.now() });
  } catch (e) {
    const phase = e instanceof DeviceError && e.status === 401 ? "unauthorized" : "offline";
    setStatus(d.id, { phase, lastSeen: prev?.lastSeen });
  }
}

/** 页面挂载期间定时探活；返回停止函数 */
export function watchDevices(intervalMs = 15000) {
  const run = () => list().forEach((d) => void probe(d));
  run();
  const t = setInterval(run, intervalMs);
  const off = platform().onForeground(run);
  return () => {
    clearInterval(t);
    off();
  };
}
