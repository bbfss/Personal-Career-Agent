import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getConnections,
  getDesktopHostSnapshot,
  getHostConn,
  isLocalHostTarget,
  localBase,
  localTokenHeaders,
  mergeDirectory,
  resetDevicesForTest,
  saveApiBase,
  setDesktopCloseBehavior,
  setDesktopRole,
  setManagedApiBase,
  setPlatform,
  startDevices,
  type DesktopHostState,
  type DesktopRole,
  type Platform,
} from "../index";
import type { CloudDevice } from "../cp-types";
import { deriveGate, GateScreen, type GateInput } from "../../Gate";

function makePlatform(over: Partial<Platform> = {}): Platform {
  const mem = new Map<string, string>();
  return {
    storage: {
      get: (k) => mem.get(k) ?? null,
      set: (k, v) => void mem.set(k, v),
      remove: (k) => void mem.delete(k),
    },
    openEventStream: () => ({ close: () => {} }),
    clipboard: { writeText: async () => {} },
    isForeground: () => true,
    onForeground: () => () => {},
    ...over,
  };
}

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
  resetDevicesForTest();
  setPlatform(makePlatform());
});

describe("desktop local token & managed apiBase", () => {
  it("attaches X-PCA-Local only to local host and local /api/peers proxy targets", () => {
    setPlatform(
      makePlatform({
        isDesktop: true,
        managedHost: true,
        defaultApiBase: "http://127.0.0.1:8787",
        localToken: "tok-secret-123",
      }),
    );
    expect(isLocalHostTarget("http://127.0.0.1:8787")).toBe(true);
    expect(isLocalHostTarget("http://127.0.0.1:8787/api/peers/dev-2")).toBe(true);
    expect(isLocalHostTarget("http://192.168.1.50:8787")).toBe(false);
    expect(isLocalHostTarget("https://serviceagent.bbfss.net")).toBe(false);
    expect(isLocalHostTarget("pca://dev-2")).toBe(false);

    expect(localTokenHeaders("http://127.0.0.1:8787")).toEqual({ "X-PCA-Local": "tok-secret-123" });
    expect(localTokenHeaders("http://127.0.0.1:8787/api/peers/dev-2")).toEqual({ "X-PCA-Local": "tok-secret-123" });
    expect(localTokenHeaders("http://192.168.1.50:8787")).toEqual({});
    expect(localTokenHeaders("pca://dev-2")).toEqual({});
  });

  it("managedHost ignores stale manual api-base stored in localStorage", () => {
    setPlatform(
      makePlatform({
        isDesktop: true,
        managedHost: true,
        defaultApiBase: "http://127.0.0.1:8787",
      }),
    );
    saveApiBase("http://192.168.1.99:9999");
    expect(localBase()).toBe("http://127.0.0.1:8787");
    setManagedApiBase("http://127.0.0.1:9123");
    expect(localBase()).toBe("http://127.0.0.1:9123");
  });

  it("non-managed hosts continue honoring manual storedApiBase", () => {
    setPlatform(
      makePlatform({
        isDesktop: false,
        managedHost: false,
        defaultApiBase: "http://127.0.0.1:8787",
      }),
    );
    saveApiBase("http://192.168.1.99:9999");
    expect(localBase()).toBe("http://192.168.1.99:9999");
  });
});

describe("desktop remote-only host mode & role switching", () => {
  it("keeps local host online for proxy/account while excluding it from enabled Agent servers and skipping agent fetches", async () => {
    let mode: DesktopRole = "remote";
    const seenUrls: string[] = [];
    const seenHeaders: Record<string, string>[] = [];
    const sseUrls: string[] = [];

    const state: DesktopHostState = {
      managed: true,
      role: "remote",
      activeRole: "remote",
      closeBehavior: "ask",
      hostStatus: "ready",
      apiBase: "http://127.0.0.1:8787",
      port: 8787,
    };

    setPlatform(
      makePlatform({
        isDesktop: true,
        managedHost: true,
        defaultApiBase: "http://127.0.0.1:8787",
        localToken: "desktop-tok",
        getDesktopState: async () => ({ ...state }),
        setRole: async (next) => {
          mode = next;
          state.role = next;
          state.activeRole = next;
          return { ...state };
        },
        setCloseBehavior: async (behavior) => {
          state.closeBehavior = behavior;
          return { ...state };
        },
        openEventStream: (url, h) => {
          sseUrls.push(url);
          queueMicrotask(() => h.onOpen());
          return { close: () => {} };
        },
      }),
    );

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seenUrls.push(url);
      seenHeaders.push((init?.headers as Record<string, string>) ?? {});
      if (url.endsWith("/api/env/info")) {
        return new Response(
          JSON.stringify({
            device_id: "dev-mac",
            name: "测试 Mac",
            public_key: "pub-mac",
            version: "0.3.0",
            capabilities: mode === "remote" ? ["remote_only"] : ["client_schema_v1"],
            epoch: "e1",
            platform: "mac",
            access: "open",
            lan_pairing: false,
            workspace_name: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const stop = startDevices();
    await new Promise((r) => setTimeout(r, 30));

    const host = getHostConn();
    expect(host.status.phase).toBe("online");
    expect(host.isRemoteOnly).toBe(true);
    expect(host.enabled).toBe(false);
    expect(seenHeaders[0]["X-PCA-Local"]).toBe("desktop-tok");
    expect(sseUrls[0]).toContain("local_token=desktop-tok");
    expect(seenUrls.some((u) => u.includes("/api/conversations") || u.includes("/api/agents") || u.includes("/api/workspace"))).toBe(false);

    // Switch role to agent -> same device_id becomes enabled Agent server
    await setDesktopRole("agent");
    await new Promise((r) => setTimeout(r, 30));
    expect(host.isRemoteOnly).toBe(false);
    expect(host.enabled).toBe(true);
    expect(getDesktopHostSnapshot().state?.activeRole).toBe("agent");

    await setDesktopCloseBehavior("minimize");
    expect(getDesktopHostSnapshot().state?.closeBehavior).toBe("minimize");
    stop();
  });
});

describe("desktop first-launch setup gate", () => {
  const localInput = (over: Partial<GateInput> = {}): GateInput => ({
    mode: "local",
    session: "unauthorized",
    signedIn: false,
    signedInHint: false,
    enrollPhase: "signed-out",
    deviceCount: 0,
    host: { phase: "online", everOnline: true, hasToken: false, timedOut: false },
    ...over,
  });

  it("enforces strict desktop order: login → permissions → mode setup → ready", () => {
    expect(deriveGate(localInput({ desktopLoading: true })).s).toBe("checking");
    // 未登录时，即使尚未选模式或未授权，也必须先停在登录页（账号探测中停启动页）
    expect(deriveGate(localInput({ desktopNeedsLogin: true, desktopNeedsPermissions: true, desktopNeedsSetup: true, session: "unknown" })).s).toBe("checking");
    expect(deriveGate(localInput({ desktopNeedsLogin: true, desktopNeedsPermissions: true, desktopNeedsSetup: true, session: "unauthorized" })).s).toBe("signed-out");
    expect(deriveGate(localInput({ desktopNeedsLogin: true, session: "error" }))).toEqual({ s: "unreachable", target: "cp" });
    // 登录后：先等权限状态 → 授权页 → 选模式页 → 正式进入工作台
    expect(deriveGate(localInput({ desktopNeedsLogin: false, signedIn: true, session: "ok", desktopPermissionsLoading: true })).s).toBe("checking");
    expect(deriveGate(localInput({ desktopNeedsLogin: false, signedIn: true, session: "ok", desktopNeedsPermissions: true, desktopNeedsSetup: true })).s).toBe("desktop-permissions");
    expect(deriveGate(localInput({ desktopNeedsLogin: false, signedIn: true, session: "ok", desktopNeedsPermissions: false, desktopNeedsSetup: true })).s).toBe("desktop-setup");
    expect(deriveGate(localInput({ desktopNeedsLogin: false, signedIn: true, session: "ok", desktopNeedsPermissions: false, desktopNeedsSetup: false })).s).toBe("ready");
  });

  it("renders role selection and permissions step cleanly with zero login-bypass buttons", () => {
    setPlatform(makePlatform({ isDesktop: true, managedHost: true, setRole: vi.fn(async () => ({}) as DesktopHostState) }));
    const signedOutHtml = renderToStaticMarkup(createElement(GateScreen, { gate: { s: "signed-out" }, mode: "local" }));
    expect(signedOutHtml).toContain("登录");
    expect(signedOutHtml).not.toContain("改在本机运行");
    expect(signedOutHtml).not.toContain("暂不登录");

    const offlineHtml = renderToStaticMarkup(createElement(GateScreen, { gate: { s: "unreachable", target: "cp" }, mode: "local" }));
    expect(offlineHtml).not.toContain("改在本机运行");

    const permHtml = renderToStaticMarkup(
      createElement(GateScreen, {
        gate: { s: "desktop-permissions" },
        mode: "local",
        email: "demo@example.com",
        signedIn: true,
        desktopNeedsSetup: true,
      }),
    );
    expect(permHtml).toContain("开启系统权限");
    expect(permHtml).toContain("退出登录");
    expect(permHtml).toContain("授权");
    expect(permHtml).toContain("模式");

    const setupHtml = renderToStaticMarkup(
      createElement(GateScreen, {
        gate: { s: "desktop-setup" },
        mode: "local",
        email: "demo@example.com",
        signedIn: true,
      }),
    );
    expect(setupHtml).toContain("选择本机模式");
    expect(setupHtml).toContain("运行 AI 服务端");
    expect(setupHtml).toContain("仅远程遥控");
    expect(setupHtml).toContain("AI 员工");
    expect(setupHtml).not.toContain("客服");
    expect(setupHtml).not.toContain("暂不登录");
    expect(setupHtml).not.toContain("改在本机运行");
  });
});

describe("remote-only peers excluded from service targets", () => {
  it("filters remote_only peers out of service targets and reconciles on role transitions", () => {
    setPlatform(makePlatform({ controlOnly: true }));
    const mk = (id: string, capabilities: string[]): CloudDevice => ({
      device_id: id,
      public_key: `pub-${id}`,
      endpoint_fp: `fp-${id}`,
      kind: "device",
      name: `设备 ${id}`,
      platform: "mac",
      capabilities,
      route_hints: [],
      online: true,
      last_seen_at: 1000,
    });

    mergeDirectory([mk("peer-remote", ["remote_only"]), mk("peer-agent", ["client_schema_v1"])]);
    expect(getConnections().filter((c) => c.enabled).map((c) => c.key)).toEqual(["peer-agent"]);

    // Peer switches from remote_only to agent -> appears as service target
    mergeDirectory([mk("peer-remote", ["client_schema_v1"]), mk("peer-agent", ["client_schema_v1"])]);
    expect(getConnections().filter((c) => c.enabled).map((c) => c.key).sort()).toEqual(["peer-agent", "peer-remote"]);

    // Peer switches back to remote_only -> removed from service targets
    mergeDirectory([mk("peer-remote", ["remote_only"]), mk("peer-agent", ["client_schema_v1"])]);
    expect(getConnections().filter((c) => c.enabled).map((c) => c.key)).toEqual(["peer-agent"]);
  });
});

describe("DeviceScopeSelect online-only visibility", () => {
  it("hides unconnected devices and collapses when only one device is online", async () => {
    const { DeviceScopeSelect } = await import("../../ui");
    setPlatform(makePlatform({
      isDesktop: true,
      defaultApiBase: "http://127.0.0.1:8787",
      localToken: "tok",
    }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/api/peers/vps-online/api/env/info")) {
        return Response.json({ device_id: "vps-online", name: "VPS", platform: "linux" });
      }
      if (url.endsWith("/api/env/info")) {
        return Response.json({ device_id: "mac-local", name: "Mac mini", platform: "mac" });
      }
      if (url.endsWith("/api/auth/session")) return Response.json({ scopes: ["read", "operate"] });
      if (url.endsWith("/api/auth/ticket")) return Response.json({ ticket: "t" });
      return Response.json([]);
    }));
    const mk = (id: string, name: string, online: boolean): CloudDevice => ({
      device_id: id,
      public_key: `pub-${id}`,
      endpoint_fp: `fp-${id}`,
      kind: "device",
      name,
      platform: "windows",
      capabilities: [],
      route_hints: [],
      online,
      last_seen_at: 1000,
    });
    const { startDevices, getConn } = await import("../devices");
    // Only local online + one offline Windows peer -> picker stays hidden completely
    mergeDirectory([mk("win-off", "黄十七联想拯救者", false)]);
    startDevices();
    await vi.waitFor(() => expect(getConn("local")?.status.phase).toBe("online"));
    expect(getConn("win-off")?.status.phase).toBe("offline");
    const singleOnlineHtml = renderToStaticMarkup(createElement(DeviceScopeSelect, { page: "channels", device: "local" }));
    expect(singleOnlineHtml).toBe("");

    // When a second device comes online, picker appears but ONLY for online devices (never offline peer)
    mergeDirectory([mk("win-off", "黄十七联想拯救者", false), mk("vps-online", "VPS", true)]);
    await vi.waitFor(() => expect(getConn("vps-online")?.status.phase).toBe("online"));
    const multiOnlineHtml = renderToStaticMarkup(createElement(DeviceScopeSelect, { page: "channels", device: "local" }));
    expect(multiOnlineHtml).toContain("Mac mini（本机）");
    expect(multiOnlineHtml).not.toContain("黄十七联想拯救者");
    expect(multiOnlineHtml).not.toContain("连接中");
    expect(multiOnlineHtml).not.toContain("离线");

    // In Settings allowAll mode, defaults to 「全部设备」 when multiple devices are online
    const allowAllHtml = renderToStaticMarkup(createElement(DeviceScopeSelect, { page: "embeddings", allowAll: true }));
    expect(allowAllHtml).toContain("全部设备");
  });
});

describe("desktop workspace path migration platform wiring", () => {
  it("exposes pickWorkspaceFolder, migrateWorkspace, and openWorkspaceFolder on desktop platform", async () => {
    const pickWorkspaceFolder = vi.fn(async () => ({ cancelled: false, path: "/Volumes/SSD/ServiceAgentWorkspace" }));
    const migrateWorkspace = vi.fn(async (targetDir: string) => ({
      ok: true,
      from: "/Users/test/Library/Application Support/app/agent/workspace",
      to: targetDir,
      trashedOld: true,
      copiedFiles: 42,
    }));
    const openWorkspaceFolder = vi.fn(async () => ({ ok: true }));

    setPlatform(
      makePlatform({
        isDesktop: true,
        managedHost: true,
        defaultApiBase: "http://127.0.0.1:8787",
        pickWorkspaceFolder,
        migrateWorkspace,
        openWorkspaceFolder,
      }),
    );

    const { platform } = await import("../platform");
    const picked = await platform().pickWorkspaceFolder!();
    expect(picked).toEqual({ cancelled: false, path: "/Volumes/SSD/ServiceAgentWorkspace" });
    const migrated = await platform().migrateWorkspace!(picked.path!);
    expect(migrated.ok).toBe(true);
    expect(migrated.to).toBe("/Volumes/SSD/ServiceAgentWorkspace");
    expect(migrated.copiedFiles).toBe(42);
    expect(await platform().openWorkspaceFolder!()).toEqual({ ok: true });
  });
});

describe("UU-remote style device code formatting and smart clipboard paste", () => {
  it("formats 9-digit device codes, 6-char passwords, and parses combined clipboard text", async () => {
    const { formatDeviceCode, formatAccessPassword, parseDeviceCodePaste } = await import("../devices");
    expect(formatDeviceCode("482910356")).toBe("482 910 356");
    expect(formatDeviceCode("482-910-356999")).toBe("482 910 356");
    expect(formatAccessPassword("k7m49p")).toBe("K7M 49P");
    expect(parseDeviceCodePaste("设备码：482 910 356\n访问密码：k7m 49p")).toEqual({
      deviceCode: "482910356",
      password: "K7M49P",
    });
    expect(parseDeviceCodePaste("482910356 K7M49P")).toEqual({
      deviceCode: "482910356",
      password: "K7M49P",
    });
    expect(parseDeviceCodePaste("not a code")).toBeNull();
  });
});
