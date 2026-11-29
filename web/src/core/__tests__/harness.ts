// 多设备测试环境：每台设备一个假后端，可分别设置能力、响应和网络状态
import { vi } from "vitest";
import { platform, resetDevicesForTest, setPlatform, startDevices, type ClientSchemaPayload, type FieldSpec, type Platform, type SavedDevice, type StreamHandlers, type WorkspaceInfo } from "../index";

export const ALL_CAPS = ["pairing", "scoped_sessions", "workspace_v1", "client_schema_v1", "wiki_write_v1", "status_auto_reply_v1"];
export const field = (name: string, extra: Partial<FieldSpec> = {}): FieldSpec => ({ name, label: name, type: "string", editable: true, ...extra });
export const schemaOf = (revision: string, fields: FieldSpec[]): ClientSchemaPayload => ({ revision, fields, effective_fields: fields.filter((f) => !f.hidden) });
export const workspaceOf = (name: string, extra: Partial<WorkspaceInfo> = {}): WorkspaceInfo =>
  ({ revision: "r-" + name, name, description: "", preset: "general", modules: [], ...extra });

export interface FakeDevice {
  id: string;
  caps: string[];
  down?: boolean;
  workspaceName?: string | null;
  routes: Record<string, (init: RequestInit, url: URL) => Response | Promise<Response>>;
}
export const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

export function createHarness() {
  const devices = new Map<string, FakeDevice>();
  const kv = new Map<string, string>();
  const calls: { device: string; method: string; path: string; search: string; body: unknown }[] = [];
  const streams = new Map<string, StreamHandlers>();
  /** /api/peers/<id>/… 由本机转发给对应设备 */
  const locate = (input: string) => {
    const url = new URL(input, "http://local");
    const host = url.hostname.split(".")[0];
    const peer = /^\/api\/peers\/([^/]+)(\/.*)$/.exec(url.pathname);
    if (peer) url.pathname = peer[2];
    return { url, host, key: peer ? decodeURIComponent(peer[1]) : host };
  };
  const fetchMock = vi.fn(async (input: string, init: RequestInit = {}) => {
    const { url, host, key } = locate(input);
    const device = devices.get(key);
    if (!device || device.down || devices.get(host)?.down) throw new Error("offline");
    calls.push({ device: key, method: init.method ?? "GET", path: url.pathname, search: url.search, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const custom = device.routes[`${init.method ?? "GET"} ${url.pathname}`];
    if (custom) return custom(init, url);
    switch (url.pathname) {
      case "/api/env/info": return reply({ device_id: device.id, name: device.id.toUpperCase(), public_key: "", version: "1", epoch: "e", capabilities: device.caps, platform: "linux", workspace_name: device.workspaceName ?? null });
      case "/api/auth/session": return reply({ session_id: key, scopes: ["read", "operate"] });
      case "/api/auth/ticket": return reply({ ticket: "t-" + key });
      case "/api/auth/media": return reply({ media: "m-" + key, expires_at: Date.now() / 1000 + 3600 });
      case "/api/conversations": return reply([{ contact_id: "c1", name: key, unread: 1, updated_at: 1, status: "bot", stage: "" }]);
      case "/api/agents": return reply([{ id: "a-" + key }]);
      default: throw new Error("Unexpected endpoint " + input);
    }
  });
  return {
    devices, kv, calls, fetch: fetchMock,
    add(key: string, extra: Partial<FakeDevice> = {}): FakeDevice {
      const device: FakeDevice = { id: key === "local" ? "host-uuid" : key, caps: [], routes: {}, ...extra };
      devices.set(key, device);
      return device;
    },
    /** 断开某台设备的实时连接 */
    drop(key: string) {
      const handlers = streams.get(key);
      streams.delete(key);
      handlers?.onError();
    },
    start(extra: Partial<Platform> = {}) {
      vi.useFakeTimers();
      vi.stubGlobal("fetch", fetchMock);
      setPlatform({
        storage: { get: (k) => kv.get(k) ?? null, set: (k, v) => void kv.set(k, v), remove: (k) => void kv.delete(k) },
        isForeground: () => true, clipboard: { writeText: async () => {} }, onForeground: () => () => {},
        openEventStream: (url, handlers) => { streams.set(locate(url).key, handlers); handlers.onOpen(); return { close: vi.fn() }; },
        ...extra,
      });
    },
    /** 连接本机和其余已添加的设备 */
    async boot() {
      const saved: SavedDevice[] = [...devices.keys()].filter((k) => k !== "local")
        .map((id) => ({ id, name: id, url: `https://${id}.local`, token: "token-" + id, enabled: true, addedAt: 1 }));
      platform().storage.set("devices.v1", JSON.stringify(saved));
      startDevices();
      await vi.advanceTimersByTimeAsync(0);
    },
    stop() {
      resetDevicesForTest();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    },
    count: (path: string, device?: string) => calls.filter((c) => c.path === path && (!device || c.device === device)).length,
  };
}
