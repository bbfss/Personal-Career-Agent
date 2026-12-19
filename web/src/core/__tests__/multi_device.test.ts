import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addDevice, addDeviceRoute, consumeLegacyActiveDevice, consumePairingHash, forgetDevice, formatHref, getConnections, getConn, getConvState, getHostConn, hostedPairingLink,
  inferRoute, installMock, isMuted, muteConversation, normalizeDeviceKey, parseHash, parsePairing, platform, removeDeviceRoute, reorderDeviceRoutes, resetDevicesForTest,
  retryDevice, routesOf, setDeviceEnabled, setPlatform, setQuery, startAttention, startDevices, watchDevices,
  type Platform, type SavedDevice, type StreamHandlers,
} from "../index";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const saved = (id: string, extra?: Partial<SavedDevice>): SavedDevice => ({
  id, name: id, url: `https://${id}.local`, token: "token-" + id, enabled: true, addedAt: 1, ...extra,
});
const info = (id: string) => ({ device_id: id, name: id.toUpperCase(), public_key: "", version: "1", epoch: "abc", capabilities: [], platform: "linux" });
const rows = (id: string) => [{ contact_id: "r001", name: id, unread: 2, updated_at: id === "local" ? 1 : 2, status: "bot" }];
const streams = new Map<string, StreamHandlers>();
const badge = vi.fn(), notify = vi.fn();
let foreground: () => void;
let click: Parameters<NonNullable<Platform["onOpenConversation"]>>[0];
const transport = vi.fn(async (input: string, _init?: RequestInit) => {
  const u = new URL(input, "http://local");
  const id = u.hostname.split(".")[0];
  switch (u.pathname) {
    case "/api/env/info": return json(info(id === "local" ? "host-uuid" : id));
    case "/api/auth/session": return json({ session_id: id, scopes: ["read"] });
    case "/api/auth/ticket": return json({ ticket: "once-" + id });
    case "/api/auth/media": return json({ media: "media-" + id, expires_at: Date.now() / 1000 + 3600 });
    case "/api/conversations": return json(u.search && id !== "b" ? [] : rows(id));
    case "/api/agents": return json([{ id: "employee" }]);
    case "/api/tools": return json([{ function: { name: id } }]);
    default: throw new Error("Unexpected endpoint " + input);
  }
});
const normal = transport.getMockImplementation()!;
const settle = () => vi.advanceTimersByTimeAsync(0);
async function boot(...devices: SavedDevice[]) {
  platform().storage.set("devices.v1", JSON.stringify(devices));
  startDevices();
  await settle();
}
beforeEach(() => {
  vi.useFakeTimers();
  const kv = new Map<string, string>();
  setPlatform({
    storage: { get: k => kv.get(k) ?? null, set: (k, v) => { kv.set(k, v); }, remove: k => { kv.delete(k); } },
    isForeground: () => false, clipboard: { writeText: async () => {} },
    onForeground: cb => { foreground = cb; return () => {}; },
    onOpenConversation: cb => { click = cb; return () => {}; },
    openEventStream: (url, handlers) => { streams.set(url, handlers); handlers.onOpen(); return { close: vi.fn() }; },
    setBadge: badge, notify,
  });
  transport.mockReset().mockImplementation(normal);
  streams.clear();
  badge.mockClear();
  notify.mockClear();
  vi.stubGlobal("fetch", transport);
});
afterEach(() => {
  resetDevicesForTest();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("device routes", () => {
  it("round trips scoped paths, Unicode, nested wiki paths and employee versions and tabs", () => {
    const normalize = (key: string) => key === "host-uuid" ? "local" : key;
    for (const device of ["local", "host-uuid", "remote"]) {
      for (const [page, id] of [["wiki", "a/b.md"], ["wiki", "中/%2F#?"], ["agents", "a1@v2/learn"]] as const) {
        const href = formatHref(page, id, device, normalize);
        expect(parseHash(href, normalize)).toEqual({ page, id, device: normalize(device) });
        expect(href.includes("/d/")).toBe(device === "remote");
      }
    }
    for (const [legacy, page] of [["chat/r001", "inbox"], ["tools/feishu", "channels"], ["tools/mcp-x", "mcp"], ["tools/abc", "plugins"]]) {
      for (const prefix of ["#/", "#/d/other/"]) expect(parseHash(prefix + legacy).page).toBe(page);
    }
    for (const page of ["settings", "environments", "progress"]) {
      expect(parseHash("#/d/other/" + page).device).toBe("local");
      expect(formatHref(page, undefined, "other")).toBe("#/" + page);
    }
    expect(parseHash("#/d/host-uuid/chat/r001", normalize)).toEqual({ page: "inbox", device: "local", id: "r001" });
  });
  it("classifies routes and keeps the highest-priority entry for a URL", () => {
    for (const [kind, hosts] of Object.entries({
      loopback: ["", "localhost", "api.localhost", "127.0.0.1", "127.0.0.2", "127.255.255.254", "[::1]", "[::ffff:127.0.0.1]", "[::ffff:127.0.0.2]", "0.0.0.0"],
      lan: ["10.1.2.3", "192.168.0.1", "172.16.0.1", "172.31.255.255", "169.254.0.1", "dev.local"],
      tailscale: ["100.64.0.1", "100.127.255.255", "x.ts.net"], direct: ["172.32.0.1", "100.128.0.1", "10.example.org", "site.example"],
    })) for (const host of hosts) expect(inferRoute(host && "http://" + host).kind).toBe(kind);
    expect(routesOf(saved("b", { routes: [{ kind: "ssh", url: "https://b.local/", priority: 5 }, { kind: "connect", url: "https://other", priority: 1 }] })).map(r => r.kind)).toEqual(["connect", "ssh"]);
  });
  it("consumes the legacy selected device exactly once, including excluded routes", async () => {
    await boot(saved("b"));
    const kv = platform().storage;
    for (const [route, target] of [["#/chat/r001", "#/d/b/inbox/r001"], ["#/d/c/jobs", null], ["#/settings", null]]) {
      kv.set("device-active.v1", JSON.stringify("b"));
      expect(consumeLegacyActiveDevice(route!)).toBe(target);
      expect(kv.get("device-active.v1")).toBeNull();
    }
  });
});

describe("supervisor", () => {
  it("folds a saved host UUID before dispatching remote probes", async () => {
    await boot(saved("host-uuid"), saved("b"));
    expect(getConnections().map(c => c.key)).toEqual(["local", "b"]);
    expect(normalizeDeviceKey("host-uuid")).toBe("local");
    expect(getConn("host-uuid")).toBe(getHostConn());
    expect(transport.mock.calls.some(([url]) => url.includes("host-uuid.local"))).toBe(false);
  });
  it("probes candidate routes in order and authenticates only a matched endpoint", async () => {
    await boot(saved("b", { routes: [{ kind: "direct", url: "https://wrong", priority: 1 }, { kind: "ssh", url: "https://b.local", priority: 2 }] }));
    expect(getConn("b")?.status).toMatchObject({ phase: "online", routeKind: "ssh", activeUrl: "https://b.local" });
    const wrong = transport.mock.calls.filter(([url]) => url.startsWith("https://wrong/"));
    expect(wrong).toHaveLength(1);
    expect(new Headers(wrong[0][1]?.headers).has("Authorization")).toBe(false);
    expect(getConn("b")?.scopes).toEqual(["read"]);
  });
  it("stops on identity mismatch without ever sending a credential", async () => {
    await boot(saved("b", { url: "https://wrong" }));
    expect(getConn("b")?.status.phase).toBe("mismatch");
    const off = watchDevices(1000);
    foreground();
    await vi.advanceTimersByTimeAsync(60000);
    const remote = transport.mock.calls.filter(([url]) => url.startsWith("https://"));
    expect(remote).toHaveLength(1);
    expect(new Headers(remote[0][1]?.headers).has("Authorization")).toBe(false);
    off();
  });
  it("stops retry, heartbeat and foreground recovery on 401 until explicit retry", async () => {
    transport.mockImplementation((url, init) => url.endsWith("/auth/session") ? Promise.resolve(json({}, 401)) : normal(url, init));
    await boot(saved("b"));
    expect(getConn("b")?.status.phase).toBe("unauthorized");
    const off = watchDevices(1000);
    const count = () => transport.mock.calls.filter(([url]) => url.includes("b.local")).length;
    const before = count();
    foreground();
    await vi.advanceTimersByTimeAsync(120000);
    expect(count()).toBe(before);
    transport.mockImplementation(normal);
    await retryDevice("b");
    expect(getConn("b")?.status.phase).toBe("online");
    off();
  });
  it("refreshes self-token scopes, fetches media in background, supports older sessions endpoint", async () => {
    platform().storage.set("device-self-tokens.v1", JSON.stringify({ "": "host-token" }));
    transport.mockImplementation((url, init) => {
      if (url === "https://b.local/api/auth/session") return Promise.resolve(json({}, 404));
      if (url.endsWith("/auth/sessions")) return Promise.resolve(new Headers(init?.headers).get("Authorization") ? json([]) : json({}, 401));
      return normal(url, init);
    });
    await boot(saved("b"));
    expect(getConn("b")?.canOperate).toBe(true);
    expect(getHostConn().scopes).toEqual(["read"]);
    expect(getHostConn().media.param()).toBe("media-local");
    const session = transport.mock.calls.find(([url]) => url === "/api/auth/session");
    expect(new Headers(session?.[1]?.headers).get("Authorization")).toBe("Bearer host-token");
  });
  it("resumes with the last event cursor and reloads only the device asked to resync", async () => {
    await boot(saved("b"));
    const first = streams.get("https://b.local/api/events?ticket=once-b&target_device=b")!;
    first.onMessage(JSON.stringify({ epoch: "era", seq: 17, type: "conversation", contact_id: "r001" }));
    first.onError();
    expect(getConn("b")?.status.phase).toBe("offline");
    await vi.advanceTimersByTimeAsync(1000);
    const next = streams.get("https://b.local/api/events?ticket=once-b&target_device=b&since=era%3A17")!;
    transport.mockClear();
    next.onMessage(JSON.stringify({ type: "resync" }));
    await settle();
    expect(transport.mock.calls.map(([url]) => url).sort()).toEqual(["https://b.local/api/agents", "https://b.local/api/conversations"]);
  });
  it("falls through an unreachable primary route and reconnects immediately on foreground", async () => {
    transport.mockImplementation((url, init) => {
      if (url.startsWith("https://unreachable")) return Promise.reject(new Error("offline"));
      return normal(url, init);
    });
    await boot(saved("b", { routes: [{ kind: "direct", url: "https://unreachable", priority: 0 }] }));
    expect(getConn("b")?.status.activeUrl).toBe("https://b.local");
    streams.get("https://b.local/api/events?ticket=once-b&target_device=b")!.onError();
    foreground();
    await settle();
    expect(getConn("b")?.status.phase).toBe("online");
  });
  it("stops a running stream when a protected API reports revocation", async () => {
    await boot(saved("b"));
    transport.mockImplementationOnce(async () => json({}, 401));
    await expect(getConn("b")!.client.contact("r001")).rejects.toMatchObject({ status: 401 });
    expect(getConn("b")!.status.phase).toBe("unauthorized");
    expect(getConn("b")!.media.param()).toBeNull();
    const calls = transport.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60000);
    expect(transport).toHaveBeenCalledTimes(calls);
  });
  it("starts newly paired devices and retains exchange scopes for older self-token servers", async () => {
    setPlatform({ ...platform(), origin: "https://host.local" });
    transport.mockImplementation((url, init) => {
      if (url.endsWith("/auth/pair")) return Promise.resolve(json({ token: "paired", scopes: ["read"] }));
      if (url === "/api/auth/session") return Promise.resolve(json({}, 404));
      if (url === "/api/auth/sessions") return Promise.resolve(new Headers(init?.headers).get("Authorization") ? json([]) : json({}, 401));
      return normal(url, init);
    });
    await consumePairingHash("#pair=abc", "https://host.local", "browser");
    await boot();
    expect(getHostConn().scopes).toEqual(["read"]);
    const device = await addDevice("https://b.local", "ABC", { label: "browser" });
    await settle();
    expect(device).toMatchObject({ scopes: ["read"], platform: "linux", routes: [inferRoute(device.url)] });
    expect(getConn("b")?.status.phase).toBe("online");
    const previous = getConn("b")!;
    setDeviceEnabled("b", false);
    setDeviceEnabled("b", true);
    await settle();
    expect(getConn("b")!.generation).toBeGreaterThan(previous.generation);
  });
  it("never probes saved remotes in mock mode", async () => {
    installMock(async (_method, path) => path === "/api/env/info" ? info("demo") : []);
    await boot(saved("b"));
    const off = watchDevices(100);
    foreground();
    await vi.advanceTimersByTimeAsync(15000);
    expect(getConnections().map(c => c.key)).toEqual(["local"]);
    expect(getHostConn().status.phase).toBe("online");
    expect(transport).not.toHaveBeenCalled();
    off();
  });
});

describe("scoped data", () => {
  it("isolates updates, search matches, tools, mute keys, badges and notification targets", async () => {
    await boot(saved("b"));
    const b = getConn("b")!;
    expect(getConvState().convs?.map(c => c.refKey)).toEqual(["b:r001", "local:r001"]);
    const open = vi.fn();
    const stop = startAttention(open);
    expect(badge).toHaveBeenLastCalledWith(4);
    b.events.emit({ type: "conversation", contact_id: "r001", unread: 6, status: "human" });
    expect(getHostConn().convs.convs?.[0]).toMatchObject({ unread: 2, status: "bot" });
    expect(badge).toHaveBeenLastCalledWith(8);
    b.events.emit({ type: "message", message: { id: 3, contact_id: "r001", role: "customer", kind: "text", text: "B only", meta: {}, created_at: 7 } });
    expect(b.convs.convs?.[0].last_text).toBe("B only");
    expect(getHostConn().convs.convs?.[0].last_text).toBeUndefined();
    expect(badge).toHaveBeenLastCalledWith(9);
    setQuery("remote");
    await settle();
    expect(b.convs.matchedIds).toEqual(new Set(["r001"]));
    expect(getHostConn().convs.matchedIds).toEqual(new Set());
    platform().storage.set("pca:muted:r001", "1");
    expect(isMuted("r001")).toBe(true);
    expect(isMuted("r001", "b")).toBe(false);
    b.events.emit({ type: "handoff", contact_id: "r001" });
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ title: expect.stringContaining("B"), target: { device: "b", id: "r001" }, contactId: "r001" }));
    muteConversation("r001", true, "b");
    muteConversation("r001", false);
    expect(platform().storage.get("pca:muted:r001")).toBeNull();
    expect(isMuted("r001", "b")).toBe(true);
    click({ device: "b", id: "r001" });
    click("old");
    expect(open.mock.calls).toEqual([[{ device: "b", id: "r001" }], [{ device: "local", id: "old" }]]);
    expect((await b.client.cachedTools())[0].function.name).toBe("b");
    expect((await getHostConn().client.cachedTools())[0].function.name).toBe("local");
    setDeviceEnabled("b", false);
    expect(badge).toHaveBeenLastCalledWith(2);
    stop();
  });
  it("attaches media only to the owning device's files and exports", async () => {
    await boot(saved("b"), saved("c"));
    const b = getConn("b")!.client;
    for (const url of [b.absUrl("/api/files/a"), b.fileUrl("a b"), b.exportUrl("a/b")]) {
      expect(new URL(url).searchParams.get("media")).toBe("media-b");
    }
    expect(getConn("c")!.client.fileUrl("a")).toContain("media-c");
    expect(b.absUrl("/api/contacts/a")).toBe("https://b.local/api/contacts/a");
    expect(b.absUrl("https://c.local/api/files/image")).not.toContain("media");
    expect(getHostConn().client.fileUrl("file")).not.toContain("media");
  });
  it("opens SSE without waiting for media and renews before expiry", async () => {
    let deliver!: (r: Response) => void;
    const media = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { deliver = resolve; }))
      .mockImplementation(() => Promise.resolve(json({ media: "second", expires_at: Date.now() / 1000 + 3600 })));
    transport.mockImplementation((url, init) => url.endsWith("/auth/media") ? media() : normal(url, init));
    await boot(saved("b"));
    const b = getConn("b")!;
    expect(b.connState).toBe("open");
    expect(b.media.param()).toBeNull();
    deliver(json({ media: "first", expires_at: Date.now() / 1000 + 120 }));
    await settle();
    expect(b.media.param()).toBe("first");
    await vi.advanceTimersByTimeAsync(60000);
    expect(b.media.param()).toBe("second");
    expect(media).toHaveBeenCalledTimes(2);
  });
  it("retires the generation and discards late conversation responses on removal", async () => {
    await boot(saved("b"));
    const b = getConn("b")!, original = b.convs.convs;
    let deliver!: (r: Response) => void;
    transport.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
    const pending = b.convs.load();
    const gen = b.generation;
    forgetDevice("b");
    expect(b.generation).toBeGreaterThan(gen);
    deliver(json([]));
    await pending;
    expect(b.convs.convs).toBe(original);
    expect(b.media.param()).toBeNull();
    expect(getConn("b")).toBeUndefined();
    expect(getConvState().convs?.map(c => c.device)).toEqual(["local"]);
  });
  it("blocks writes on host identity swap, binds local notifications to real UUID, and resets state on explicit retry", async () => {
    let hostId = "host-a";
    transport.mockImplementation((url, init) => {
      if (url === "/api/env/info") return Promise.resolve(json(info(hostId)));
      return normal(url, init);
    });
    await boot();
    const open = vi.fn();
    const stop = startAttention(open);
    const host = getHostConn();
    const initialKey = host.identityKey;
    host.events.emit({ type: "handoff", contact_id: "r001" });
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ target: { device: "host-a", id: "r001" }, contactId: "r001" }));

    // Before SSE onError even fires, an in-flight write sends X-Target-Device-Id and immediately triggers mismatch on HTTP 421
    let sentHeader: string | undefined;
    transport.mockImplementation((url, init) => {
      if (url === "/api/env/info") return Promise.resolve(json(info(hostId)));
      if (url === "/api/contacts/r001/messages") {
        sentHeader = (init?.headers as Record<string, string> | undefined)?.["X-Target-Device-Id"];
        if (sentHeader !== hostId) return Promise.resolve(json({ detail: "目标设备身份不匹配" }, 421));
        return Promise.resolve(json({ id: "m1", contact_id: "r001" }));
      }
      return normal(url, init);
    });
    hostId = "host-b";
    await expect(host.client.send("r001", "draft before sse error")).rejects.toThrow("目标设备身份不匹配");
    expect(sentHeader).toBe("host-a");
    expect(host.status.phase).toBe("mismatch");
    await expect(host.client.send("r001", "draft from A")).rejects.toThrow("设备未连接");
    // No auto-retry loop after mismatch
    const calls = transport.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60000);
    expect(transport).toHaveBeenCalledTimes(calls);

    // Explicit user retry resets old state and binds cleanly to host-b with a new identityKey
    await retryDevice("local");
    await settle();
    expect(host.status.phase).toBe("online");
    expect(host.info?.device_id).toBe("host-b");
    expect(host.identityKey).not.toBe(initialKey);
    // Old notification target ("host-a") no longer normalizes to "local" (won't open host-b's r001)
    expect(normalizeDeviceKey("host-a")).toBe("host-a");
    expect(normalizeDeviceKey("host-b")).toBe("local");
    // Subsequent requests now carry the new host-b X-Target-Device-Id, and local download/SSE URLs bind target_device
    expect(new URL(host.client.exportUrl("r001"), "http://local").searchParams.get("target_device")).toBe("host-b");
    expect(streams.has("/api/events?target_device=host-b")).toBe(true);
    await host.client.send("r001", "fresh message for B");
    expect(sentHeader).toBe("host-b");
    // Reconnect probe after SSE disconnect also catches host-b -> host-c swap
    hostId = "host-c";
    streams.get("/api/events?target_device=host-b")!.onError();
    await vi.advanceTimersByTimeAsync(1000);
    expect(host.status.phase).toBe("mismatch");
    stop();
  });
  it("treats auth-stage 421 after matching env/info as mismatch without auto-retry", async () => {
    transport.mockImplementation((url, init) => {
      if (url === "https://b.local/api/auth/session") return Promise.resolve(json({ detail: "目标设备身份不匹配" }, 421));
      return normal(url, init);
    });
    await boot(saved("b"));
    expect(getConn("b")?.status.phase).toBe("mismatch");
    const calls = transport.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60000);
    expect(transport).toHaveBeenCalledTimes(calls);
  });
  it("refuses legacy 404 session fallback on 127/8 loopback, IPv4-mapped IPv6, or unauthenticated sessions bypass, falling through to non-loopback route", async () => {
    transport.mockImplementation((url, init) => {
      if (url.endsWith("/api/auth/session")) return Promise.resolve(json({}, 404));
      if (url === "https://b.local/api/auth/sessions") return Promise.resolve(new Headers(init?.headers).get("Authorization") ? json([]) : json({}, 401));
      if (url.endsWith("/api/auth/sessions")) return Promise.resolve(json([])); // legacy server bypassing Bearer on loopback/alias
      if (url.endsWith("/api/env/info") && !url.startsWith("/")) return Promise.resolve(json(info("b")));
      return normal(url, init);
    });
    // Loopback-only legacy peer (including 127.0.0.2 & IPv4-mapped IPv6 & DNS alias bypassing Bearer) must fail closed
    for (const badUrl of ["http://127.0.0.1:8803", "http://127.0.0.2:8803", "http://[::ffff:127.0.0.1]:8803", "http://alias.example:8803"]) {
      resetDevicesForTest();
      await boot(saved("b", { url: badUrl, scopes: ["read"] }));
      expect(getConn("b")?.status.phase).toBe("unauthorized");
    }

    // When a non-loopback route exists alongside loopback, supervisor falls through safely to the non-loopback route
    resetDevicesForTest();
    transport.mockClear();
    await boot(saved("b", {
      url: "https://b.local",
      scopes: ["read"],
      routes: [{ kind: "loopback", url: "http://127.0.0.2:8803", priority: 0 }],
    }));
    expect(getConn("b")?.status.phase).toBe("online");
    expect(getConn("b")?.status.activeUrl).toBe("https://b.local");
  });
  it("attaches SSE ticket, target_device and since query params even when URLSearchParams.prototype.size is absent", async () => {
    const desc = Object.getOwnPropertyDescriptor(URLSearchParams.prototype, "size");
    Object.defineProperty(URLSearchParams.prototype, "size", { value: undefined, configurable: true });
    try {
      await boot(saved("b"));
      const bStream = streams.get("https://b.local/api/events?ticket=once-b&target_device=b");
      expect(bStream).toBeDefined();
      bStream!.onMessage(JSON.stringify({ type: "contact", contact_id: "r001", epoch: "era", seq: 42 }));
      bStream!.onError();
      await vi.advanceTimersByTimeAsync(1000);
      expect(streams.has("https://b.local/api/events?ticket=once-b&target_device=b&since=era%3A42")).toBe(true);

      const localStream = streams.get("/api/events?target_device=host-uuid")!;
      localStream.onMessage(JSON.stringify({ type: "contact", contact_id: "r001", epoch: "loc", seq: 7 }));
      localStream.onError();
      await vi.advanceTimersByTimeAsync(1000);
      expect(streams.has("/api/events?target_device=host-uuid&since=loc%3A7")).toBe(true);
    } finally {
      if (desc) Object.defineProperty(URLSearchParams.prototype, "size", desc);
      else delete (URLSearchParams.prototype as unknown as Record<string, unknown>).size;
    }
  });
  it("supports hosted pairing URLs, multi-route add/reorder/remove, and periodic failback to faster routes", async () => {
    expect(hostedPairingLink("http://192.168.1.2:8787", "ABCDE-12345")).toBeNull();
    const hosted = hostedPairingLink("https://mac.tail.ts.net/", "ABCDE-12345");
    expect(hosted).toBe("https://serviceagent.bbfss.net/?pair_host=https%3A%2F%2Fmac.tail.ts.net#pair=ABCDE-12345");
    expect(parsePairing(hosted!)).toEqual({ url: "https://mac.tail.ts.net", code: "ABCDE-12345" });

    // Route speed ranking without explicit priority: loopback < lan < tailscale < direct < ssh < connect
    expect(
      routesOf(
        saved("b", {
          url: "https://b.example",
          routes: [
            { kind: "connect", url: "/api/peers/b" },
            { kind: "direct", url: "https://b.example" },
            { kind: "tailscale", url: "https://b.ts.net" },
            { kind: "lan", url: "http://192.168.1.20:8787" },
          ],
        }),
      ).map((r) => r.kind),
    ).toEqual(["lan", "tailscale", "direct", "connect"]);

    // Add a second route, verify device_id mismatch rejection, reorder, remove, and failback
    let lanOnline = false;
    transport.mockImplementation((url, init) => {
      if (url.startsWith("http://192.168.1.20:8787/")) {
        if (!lanOnline) return Promise.reject(new TypeError("offline"));
        if (url.endsWith("/api/env/info")) return Promise.resolve(json(info("b")));
        if (url.endsWith("/api/auth/session")) return Promise.resolve(json({ session_id: "s", scopes: ["read", "operate"] }));
        if (url.endsWith("/api/auth/ticket")) return Promise.resolve(json({ ticket: "lan-t" }));
        if (url.endsWith("/api/auth/media")) return Promise.resolve(json({ media: "m", expires_at: Date.now() / 1000 + 3600 }));
        return Promise.resolve(json([]));
      }
      if (url.startsWith("https://b.example/")) {
        if (url.endsWith("/api/env/info")) return Promise.resolve(json(info("b")));
        if (url.endsWith("/api/auth/session")) return Promise.resolve(json({ session_id: "s", scopes: ["read", "operate"] }));
        if (url.endsWith("/api/auth/ticket")) return Promise.resolve(json({ ticket: "direct-t" }));
        if (url.endsWith("/api/auth/media")) return Promise.resolve(json({ media: "m", expires_at: Date.now() / 1000 + 3600 }));
        return Promise.resolve(json([]));
      }
      if (url.startsWith("https://wrong-host/")) {
        if (url.endsWith("/api/env/info")) return Promise.resolve(json(info("other-dev")));
      }
      return normal(url, init);
    });
    await boot(saved("b", { url: "https://b.example" }));
    expect(getConn("b")?.status).toMatchObject({ phase: "online", routeKind: "direct", activeUrl: "https://b.example" });
    await expect(addDeviceRoute("b", "https://wrong-host")).rejects.toThrow(/另一台设备/);

    lanOnline = true;
    await addDeviceRoute("b", "http://192.168.1.20:8787");
    await vi.advanceTimersByTimeAsync(0);
    expect(getConn("b")?.status).toMatchObject({ phase: "online", routeKind: "lan", activeUrl: "http://192.168.1.20:8787" });

    // Reorder to prefer https://b.example first, then back to LAN first
    reorderDeviceRoutes("b", ["https://b.example", "http://192.168.1.20:8787"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(getConn("b")?.status).toMatchObject({ phase: "online", routeKind: "direct", activeUrl: "https://b.example" });
    reorderDeviceRoutes("b", ["http://192.168.1.20:8787", "https://b.example"]);
    lanOnline = false;
    await retryDevice("b");
    await vi.advanceTimersByTimeAsync(0);
    expect(getConn("b")?.status).toMatchObject({ phase: "online", routeKind: "direct", activeUrl: "https://b.example" });

    // LAN recovers -> periodic watch probe after 60s automatically fails back to LAN!
    const stopWatch = watchDevices(61_000);
    try {
      lanOnline = true;
      await vi.advanceTimersByTimeAsync(61_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(getConn("b")?.status).toMatchObject({ phase: "online", routeKind: "lan", activeUrl: "http://192.168.1.20:8787" });
    } finally {
      stopWatch();
    }

    // Remove LAN route -> falls back to remaining https://b.example; removing sole remaining route refuses
    removeDeviceRoute("b", "http://192.168.1.20:8787");
    await vi.advanceTimersByTimeAsync(0);
    expect(getConn("b")?.status).toMatchObject({ phase: "online", routeKind: "direct", activeUrl: "https://b.example" });
    expect(() => removeDeviceRoute("b", "https://b.example")).toThrow(/唯一线路/);
  });
});
