import { InitialConversationList } from "../../pages/Inbox";
import { resolveEnrollRecovery, slowEnrollmentMessage } from "../../components/EnrollWait";
import type { DeviceConn } from "../devices";
import type { CloudDevice } from "../cp-types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureAccountRuntime, getAccountState, installAccountMock, logout, refreshDirectory } from "../account";
import { resetDevicesForTest } from "../devices";
import Gate, {
  deriveGate, detectMode, GateErrorBoundary, GateScreen, isExpiredDeviceCodeError, type GateInput, type GateState, type Mode,
} from "../../Gate";
import { Optional } from "../../ui";
import { identityError, retryEnroll, runEnrollSubmit } from "../../components/EnrollWait";
import appSource from "../../App.tsx?raw";
import contactsSource from "../../pages/Contacts.tsx?raw";
import enrollSource from "../../components/EnrollWait.tsx?raw";
import gateSource from "../../Gate.tsx?raw";
import mainSource from "../../main.tsx?raw";

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
}));

afterEach(() => {
  installAccountMock(null);
  configureAccountRuntime({});
  resetDevicesForTest();
});

const base = (over: Partial<GateInput> = {}, host: Partial<GateInput["host"]> = {}): GateInput => ({
  mode: "hosted",
  session: "unknown",
  signedIn: false,
  signedInHint: false,
  enrollPhase: "signed-out",
  deviceCount: 0,
  userCode: null,
  authError: null,
  pairError: null,
  ...over,
  host: { phase: "connecting", everOnline: false, hasToken: false, timedOut: false, ...host },
});
const s = (i: GateInput) => deriveGate(i).s;

describe("detectMode", () => {
  const env = { hostedBuild: false, controlOnlyParam: false, origin: "http://192.168.1.20:8787", protocol: "http:", hostname: "192.168.1.20", desktop: false };
  it("hosted build, control origin and ?control_only=1 are hosted", () => {
    expect(detectMode({ ...env, hostedBuild: true })).toBe("hosted");
    expect(detectMode({ ...env, controlOnlyParam: true })).toBe("hosted");
    expect(detectMode({ ...env, origin: "https://serviceagent.bbfss.net", protocol: "https:", hostname: "serviceagent.bbfss.net" })).toBe("hosted");
  });
  it("loopback, desktop shell and custom protocols are local; other http origins are lan", () => {
    expect(detectMode({ ...env, origin: "http://127.0.0.1:8787", hostname: "127.0.0.1" })).toBe("local");
    expect(detectMode({ ...env, origin: "http://localhost:5173", hostname: "localhost" })).toBe("local");
    expect(detectMode({ ...env, desktop: true })).toBe("local");
    expect(detectMode({ ...env, origin: "null", protocol: "file:", hostname: "" })).toBe("local");
    expect(detectMode({ ...env, origin: "app://pca", protocol: "app:", hostname: "pca" })).toBe("local");
    expect(detectMode(env)).toBe("lan");
  });
});

describe("deriveGate: hosted", () => {
  it("anonymous visitor sees login at once; a returning visitor waits on the splash", () => {
    expect(s(base())).toBe("signed-out");
    expect(s(base({ signedInHint: true }))).toBe("checking");
    expect(deriveGate(base({ signedInHint: true, authError: "INVALID_STATE" }))).toEqual({ s: "signed-out", authError: "INVALID_STATE" });
  });
  it("only 401 means signed out; network / 5xx without a session is unreachable", () => {
    expect(s(base({ session: "unauthorized", signedInHint: true }))).toBe("signed-out");
    expect(deriveGate(base({ session: "error" }))).toEqual({ s: "unreachable", target: "cp" });
  });
  it("a cached session survives network errors", () => {
    expect(s(base({ session: "error", signedIn: true, enrollPhase: "member", deviceCount: 2 }))).toBe("ready");
  });
  it("walks joining → waiting → empty → ready", () => {
    const signed = { session: "ok" as const, signedIn: true };
    expect(s(base({ ...signed, enrollPhase: "loading" }))).toBe("joining");
    expect(s(base({ ...signed, enrollPhase: "bootstrapping" }))).toBe("joining");
    expect(s(base({ ...signed, enrollPhase: "waiting" }))).toBe("waiting");
    expect(s(base({ ...signed, enrollPhase: "member", deviceCount: 0 }))).toBe("empty");
    expect(s(base({ ...signed, enrollPhase: "member", deviceCount: 1 }))).toBe("ready");
  });
  it("a user_code intent takes priority once signed in, even before joining the fleet", () => {
    for (const enrollPhase of ["loading", "waiting", "bootstrapping", "member"] as const) {
      expect(deriveGate(base({ session: "ok", signedIn: true, enrollPhase, userCode: "ABCD1234" }))).toEqual({ s: "approve-device", userCode: "ABCD1234" });
    }
    expect(s(base({ userCode: "ABCD1234" }))).toBe("signed-out");
  });
});

describe("deriveGate: local", () => {
  const local = (host: Partial<GateInput["host"]>) => base({ mode: "local" }, host);
  it("checking until first online, unreachable after the timeout", () => {
    expect(s(local({}))).toBe("checking");
    expect(s(local({ phase: "offline" }))).toBe("checking");
    expect(deriveGate(local({ phase: "offline", timedOut: true }))).toEqual({ s: "unreachable", target: "device", name: undefined });
    expect(s(local({ phase: "online" }))).toBe("ready");
  });
  it("stays ready after a later disconnect; account is optional", () => {
    expect(s(local({ phase: "offline", everOnline: true, timedOut: true }))).toBe("ready");
    expect(s(base({ mode: "local", session: "unauthorized" }, { phase: "online" }))).toBe("ready");
  });
  it("managed desktop enforces login first, then permissions, then mode selection", () => {
    const desk = (over: Partial<GateInput>) => base({ mode: "local", desktopNeedsLogin: true, ...over }, { phase: "online", everOnline: true });
    expect(s(desk({ session: "unknown" }))).toBe("checking");
    expect(deriveGate(desk({ session: "unauthorized" }))).toEqual({ s: "signed-out", authError: undefined });
    expect(deriveGate(desk({ session: "unauthorized", authError: "INVALID_STATE" }))).toEqual({ s: "signed-out", authError: "INVALID_STATE" });
    expect(deriveGate(desk({ session: "error" }))).toEqual({ s: "unreachable", target: "cp" });
    // 未登录时绝不能跳过登录进入授权页或模式选择页
    expect(s(desk({ session: "unauthorized", desktopNeedsPermissions: true, desktopNeedsSetup: true }))).toBe("signed-out");
    expect(s(base({ mode: "local", desktopNeedsLogin: true, session: "unauthorized" }, { phase: "connecting" }))).toBe("checking");
    // 登录后依次走：权限加载 → 权限授权 → 模式选择 → 工作台
    expect(s(desk({ session: "ok", signedIn: true, desktopPermissionsLoading: true, desktopNeedsSetup: true }))).toBe("checking");
    expect(s(desk({ session: "ok", signedIn: true, desktopNeedsPermissions: true, desktopNeedsSetup: true }))).toBe("desktop-permissions");
    expect(s(desk({ session: "ok", signedIn: true, desktopNeedsPermissions: false, desktopNeedsSetup: true }))).toBe("desktop-setup");
    expect(s(desk({ session: "ok", signedIn: true, desktopNeedsPermissions: false, desktopNeedsSetup: false }))).toBe("ready");
    // 非桌面本机浏览器访问仍免账号可用
    expect(s(base({ mode: "local", desktopNeedsLogin: false, session: "unauthorized" }, { phase: "online" }))).toBe("ready");
  });
});

describe("deriveGate: lan", () => {
  const lan = (host: Partial<GateInput["host"]>, over: Partial<GateInput> = {}) => base({ mode: "lan", ...over }, host);
  it("without a token: probe, then pair with the device name", () => {
    expect(s(lan({ probe: "pending" }))).toBe("checking");
    expect(deriveGate(lan({ probe: "ok", name: "Mac Studio", access: "token-required" }))).toEqual({ s: "pair", reason: "new", name: "Mac Studio", error: undefined });
    expect(deriveGate(lan({ probe: "ok" }))).toEqual({ s: "pair", reason: "new", name: undefined, error: undefined });
    expect(deriveGate(lan({ probe: "error", name: "Mac Studio" }))).toEqual({ s: "unreachable", target: "device", name: "Mac Studio" });
    expect(deriveGate(lan({ probe: "ok" }, { pairError: "配对码无效或已过期" }))).toMatchObject({ s: "pair", error: "配对码无效或已过期" });
  });
  it("never shows the workspace just because env/info answered", () => {
    expect(s(lan({ probe: "ok", phase: "online", access: "token-required" }))).toBe("pair");
  });
  it("with a token: revoked → pair(revoked), online → ready", () => {
    expect(deriveGate(lan({ hasToken: true, phase: "unauthorized", name: "Mac Studio" }))).toMatchObject({ s: "pair", reason: "revoked", name: "Mac Studio" });
    expect(deriveGate(lan({ hasToken: true, phase: "unauthorized", everOnline: true }))).toMatchObject({ s: "pair", reason: "revoked" });
    expect(s(lan({ hasToken: true, phase: "online" }))).toBe("ready");
    expect(s(lan({ hasToken: true, phase: "offline", timedOut: true }))).toBe("unreachable");
  });
  it("an open server needs no pairing", () => {
    expect(s(lan({ access: "open", probe: "ok", phase: "online" }))).toBe("ready");
  });
});

describe("account session: 401 vs network / 5xx", () => {
  const me = { account: { id: "acct", display_name: "Demo", contact_email: "demo@example.com", created_at: 1 }, identities: [] };
  const fail = (status: number) => Object.assign(Error(status === 401 ? "UNAUTHORIZED" : "Service Unavailable"), { status });
  const backend = (mode: { value: "ok" | 401 | 503 | 0 }) => async (_method: string, path: string) => {
    if (mode.value !== "ok") throw fail(mode.value);
    if (path === "/api/cp/me") return me;
    if (path === "/api/cp/devices") return { devices: [] };
    if (path === "/api/cp/fleet/requests") return { requests: [] };
    if (path.startsWith("/api/cp/fleet/log")) return { entries: [], head_seq: -1, head_hash: "" };
    if (path === "/api/auth/logout") return { ok: true };
    throw fail(404);
  };
  it("401 signs out", async () => {
    const mode = { value: 401 as const };
    installAccountMock(backend(mode));
    await expect(refreshDirectory()).rejects.toMatchObject({ status: 401 });
    expect(getAccountState().session).toBe("unauthorized");
    expect(getAccountState().account).toBeNull();
  });
  it("a first-time 5xx or network error is an error, not a sign-out", async () => {
    for (const status of [503, 0] as const) {
      installAccountMock(backend({ value: status }));
      await expect(refreshDirectory()).rejects.toBeTruthy();
      expect(getAccountState().session).toBe("error");
      expect(getAccountState().account).toBeNull();
      expect(s(base({ session: getAccountState().session }))).toBe("unreachable");
    }
  });
  it("5xx after a successful login keeps the account", async () => {
    const mode: { value: "ok" | 401 | 503 | 0 } = { value: "ok" };
    installAccountMock(backend(mode));
    await refreshDirectory();
    expect(getAccountState().session).toBe("ok");
    mode.value = 503;
    await expect(refreshDirectory()).rejects.toMatchObject({ status: 503 });
    expect(getAccountState().session).toBe("error");
    expect(getAccountState().account?.id).toBe("acct");
    mode.value = 401;
    await expect(refreshDirectory()).rejects.toMatchObject({ status: 401 });
    expect(getAccountState().account).toBeNull();
  });
  it("logout treats 401 as already signed out", async () => {
    const mode: { value: "ok" | 401 | 503 | 0 } = { value: "ok" };
    installAccountMock(backend(mode));
    await refreshDirectory();
    mode.value = 401;
    await logout();
    expect(getAccountState().session).toBe("unauthorized");
    expect(getAccountState().account).toBeNull();
  });
});

describe("gate screens never render the workspace shell", () => {
  const cases: [Mode, Exclude<GateState, { s: "ready" }>][] = [
    ["hosted", { s: "checking" }],
    ["hosted", { s: "joining" }],
    ["hosted", { s: "signed-out" }],
    ["hosted", { s: "signed-out", authError: "INVALID_STATE" }],
    ["hosted", { s: "unreachable", target: "cp" }],
    ["hosted", { s: "waiting" }],
    ["hosted", { s: "approve-device", userCode: "ABCD1234" }],
    ["hosted", { s: "empty" }],
    ["lan", { s: "pair", reason: "new", name: "Mac Studio" }],
    ["lan", { s: "pair", reason: "revoked" }],
    ["lan", { s: "unreachable", target: "device" }],
    ["local", { s: "unreachable", target: "device" }],
    ["local", { s: "signed-out" }],
    ["local", { s: "unreachable", target: "cp" }],
  ];
  for (const [mode, gate] of cases) {
    it(`${mode} · ${gate.s}${"reason" in gate ? ` · ${gate.reason}` : ""}`, () => {
      const html = renderToStaticMarkup(createElement(GateScreen, { gate, mode, email: "demo@example.com" }));
      expect(html).not.toContain('aria-label="主导航"');
      expect(html).not.toContain("快速跳转");
      expect(html).toContain(gate.s === "checking" || gate.s === "joining" ? 'role="status"' : "<h1");
      for (const word of ["老板台", "骑手档案", "骑手招聘", "开发进度", "离线局域网配对"]) expect(html).not.toContain(word);
    });
  }
  it("pair screen names the device and the revoked state", () => {
    expect(renderToStaticMarkup(createElement(GateScreen, { gate: { s: "pair", reason: "new", name: "Mac Studio" }, mode: "lan" }))).toContain("连接到 Mac Studio");
    const revoked = renderToStaticMarkup(createElement(GateScreen, { gate: { s: "pair", reason: "revoked" }, mode: "lan" }));
    expect(revoked).toContain("配对此浏览器");
    expect(revoked).toContain("此浏览器的配对已失效");
  });
  it("approve-device has no scope picker", () => {
    const html = renderToStaticMarkup(createElement(GateScreen, { gate: { s: "approve-device", userCode: "ABCD1234" }, mode: "hosted" }));
    expect(html).toContain("批准服务器登录");
    expect(html).not.toContain("只读");
    expect(html).not.toContain("可操作");
  });
  it("signed-out shows the pending server device code hint when present", () => {
    const html = renderToStaticMarkup(createElement(GateScreen, { gate: { s: "signed-out" }, mode: "hosted", userCode: "ABCD1234" }));
    expect(html).toContain("登录后批准服务器");
    expect(html).toContain("ABCD-1234");
  });
  it("joining with enrollError renders retryable error card with sign-out instead of infinite spinner", () => {
    const html = renderToStaticMarkup(createElement(GateScreen, {
      gate: { s: "joining" }, mode: "hosted", email: "demo@example.com", enrollError: "服务暂时不可用",
    }));
    expect(html).toContain("加入信任组失败");
    expect(html).toContain('role="alert"');
    expect(html).toContain("服务暂时不可用");
    expect(html).toContain("重试");
    expect(html).toContain("退出登录");
    expect(html).not.toContain('aria-label="主导航"');
  });
});

describe("enrollment failure recovery and error boundary", () => {
  it("releases submitted key on genesis/join failure and blocks duplicate submits while in-flight", async () => {
    retryEnroll();
    const key = "acct-1:pub-1:-1";
    let rejectFirst!: (err: Error) => void;
    const deferred = new Promise<void>((_, rej) => { rejectFirst = rej; });
    const firstSubmit = vi.fn().mockImplementationOnce(() => deferred);
    const firstPending = runEnrollSubmit(key, firstSubmit);
    expect(firstPending).not.toBeNull();
    // Clicking retry while first submit is still in-flight must NOT fire a duplicate submit
    retryEnroll();
    const dupSubmit = vi.fn().mockResolvedValue(undefined);
    expect(runEnrollSubmit(key, dupSubmit)).toBeNull();
    expect(dupSubmit).not.toHaveBeenCalled();
    // Once first submit fails, key is released and retry runs cleanly
    rejectFirst(new Error("503"));
    await expect(firstPending).rejects.toThrow("503");
    expect(firstSubmit).toHaveBeenCalledTimes(1);
    const okSubmit = vi.fn().mockResolvedValue(undefined);
    await expect(runEnrollSubmit(key, okSubmit)).resolves.toBeUndefined();
    expect(okSubmit).toHaveBeenCalledTimes(1);
    // Succeeded key stays deduplicated until explicit retryEnroll()
    expect(runEnrollSubmit(key, okSubmit)).toBeNull();
    retryEnroll();
    await expect(runEnrollSubmit(key, okSubmit)).resolves.toBeUndefined();
    expect(okSubmit).toHaveBeenCalledTimes(2);
    retryEnroll();
  });

  it("translates browser identity init errors (Ed25519 / IndexedDB) and surfaces them in EnrollWait", () => {
    expect(identityError(new DOMException("Unrecognized algorithm Ed25519", "NotSupportedError"))).toContain("不支持所需加密功能");
    expect(identityError(new DOMException("IndexedDB blocked", "SecurityError"))).toContain("本地存储");
    expect(identityError(new Error("boom"))).toContain("boom");
    expect(enrollSource).toContain("identityError(e)");
    expect(enrollSource).not.toMatch(/loadIdentity\([^)]*\)\.then\([^)]*,\s*\(\)\s*=>\s*\{\s*\}\s*\)/);
  });

  it("maps expired_token and INVALID_CODE device approval errors to expired state", () => {
    expect(isExpiredDeviceCodeError(Object.assign(new Error("INVALID_CODE"), { status: 404 }))).toBe(true);
    expect(isExpiredDeviceCodeError(Object.assign(new Error("expired_token"), { status: 400 }))).toBe(true);
    expect(isExpiredDeviceCodeError(Object.assign(new Error("INTERNAL_ERROR"), { status: 500 }))).toBe(false);
    expect(isExpiredDeviceCodeError(new TypeError("Failed to fetch"))).toBe(false);
  });

  it("GateErrorBoundary renders reload card on chunk/render failure without leaking workspace", () => {
    const okHtml = renderToStaticMarkup(createElement(GateErrorBoundary, null, createElement("span", null, "ok")));
    expect(okHtml).toContain("ok");
    expect(GateErrorBoundary.getDerivedStateFromError()).toEqual({ failed: true });
    const boundary = new GateErrorBoundary({ children: createElement("span", null, "ok") });
    boundary.state = { failed: true };
    const fallbackHtml = renderToStaticMarkup(boundary.render() as ReturnType<typeof createElement>);
    expect(fallbackHtml).toContain("加载失败");
    expect(fallbackHtml).toContain('role="alert"');
    expect(fallbackHtml).toContain("重新加载");
    expect(fallbackHtml).not.toContain('aria-label="主导航"');
    expect(gateSource).toContain("<GateErrorBoundary>");
  });
});

describe("Gate first render", () => {
  it("hosted anonymous visitor gets the login page, not the workspace", () => {
    configureAccountRuntime({ controlOnly: true });
    const html = renderToStaticMarkup(createElement(Gate, { mode: "hosted" }));
    expect(html).toContain(">登录</h1>");
    expect(html).not.toContain('aria-label="主导航"');
  });
  it("local and unpaired lan start on the splash", () => {
    for (const mode of ["local", "lan"] as const) {
      const html = renderToStaticMarkup(createElement(Gate, { mode }));
      expect(html).toContain('id="boot"');
      expect(html).not.toContain('aria-label="主导航"');
    }
  });
});

describe("bundle boundaries", () => {
  const staticImports = (src: string) => [...src.matchAll(/^import\s[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  it("the entry statically imports only the gate, never the workspace or the progress page", () => {
    expect(staticImports(mainSource)).toContain("./Gate");
    for (const src of [mainSource, gateSource]) {
      expect(staticImports(src)).not.toContain("./App");
      expect(staticImports(src).some((p) => /Progress|pages\//.test(p))).toBe(false);
    }
  });
  it("the gate binds no global shortcuts, registers no service worker, and does not prefetch App before hosted session ok", () => {
    expect(gateSource).not.toMatch(/addEventListener\(\s*["']keydown/);
    expect(gateSource).not.toContain("serviceWorker");
    expect(mainSource).not.toContain("serviceWorker");
    expect(gateSource).not.toMatch(/if\s*\(\s*hint\b[^)]*\)\s*void\s+loadApp/);
  });
  it("Optional isolates lazy chunk failures so sibling settings and navigation stay usable", () => {
    const okHtml = renderToStaticMarkup(createElement(Optional, null, createElement("span", null, "progress-entry")));
    expect(okHtml).toContain("progress-entry");
    expect(Optional.getDerivedStateFromError()).toEqual({ failed: true });
    const failed = new Optional({ children: createElement("span", null, "progress-entry") });
    failed.state = { failed: true };
    const settingsHtml = renderToStaticMarkup(
      createElement("div", null,
        createElement("section", null, "外观"),
        failed.render(),
        createElement("section", null, "健康状态"),
      ),
    );
    expect(settingsHtml).toContain("外观");
    expect(settingsHtml).toContain("健康状态");
    expect(settingsHtml).not.toContain("progress-entry");
    expect(appSource).toMatch(/<Optional>\s*<ProgressNavLink\b/);
    expect(appSource).toMatch(/<Optional>\s*<ProgressMoreDot\b/);
    expect(appSource).toMatch(/<Optional>\s*<ProgressMenuItem\b/);
    expect(contactsSource).toMatch(/<Optional>\s*<ProgressSettingsSection\b/);
  });

  it("hosted build emits the lazy progress chunk and screenshots as private assets outside public-manifest.json", async () => {
    expect(appSource).not.toContain("VITE_PCA_HOSTED");
    expect(contactsSource).not.toContain("VITE_PCA_HOSTED");
    expect(staticImports(appSource).some((p) => /Progress/.test(p))).toBe(false);
    expect(staticImports(contactsSource).some((p) => /Progress/.test(p))).toBe(false);
    expect(appSource).toContain("<ProgressNavLink");
    expect(appSource).toContain("<UpdateButton");

    vi.stubEnv("VITE_PCA_HOSTED", "1");
    try {
      const result = await build({
        configFile: "vite.config.ts",
        mode: "production",
        logLevel: "silent",
        build: { write: false },
      });
      const outputs = (Array.isArray(result) ? result : "output" in result ? [result] : []).flatMap((r) => r.output);
      const manifestAsset = outputs.find((o) => o.type === "asset" && o.fileName === "public-manifest.json");
      expect(manifestAsset).toBeDefined();
      const raw = manifestAsset && manifestAsset.type === "asset"
        ? (typeof manifestAsset.source === "string" ? manifestAsset.source : new TextDecoder().decode(manifestAsset.source))
        : "";
      const manifest = JSON.parse(raw) as { version: number; public: string[] };
      expect(manifest.version).toBe(1);
      const pub = new Set(manifest.public);

      const progressChunks = outputs.filter((o) => o.type === "chunk" && /^assets\/Progress-.*\.js$/.test(o.fileName));
      const appChunks = outputs.filter((o) => o.type === "chunk" && /^assets\/App-.*\.js$/.test(o.fileName));
      const pngAssets = outputs.filter((o) => o.type === "asset" && /^assets\/.*\.png$/.test(o.fileName));

      expect(progressChunks).toHaveLength(1);
      expect(appChunks).toHaveLength(1);
      expect(pngAssets.length).toBeGreaterThanOrEqual(19);
      for (const item of [...progressChunks, ...appChunks, ...pngAssets]) {
        expect(pub.has("/" + item.fileName)).toBe(false);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);
});

it.each([["offline", "离线"], ["unauthorized", "授权失效"], ["mismatch", "身份不匹配"]] as const)(
  "renders retry for a single %s device", (phase, label) => {
    const devices = [{ key: "dev", name: "Mac", status: { phase } } as DeviceConn];
    const html = renderToStaticMarkup(createElement(InitialConversationList, { devices }));
    for (const value of ["Mac", label, "重试连接", "前往环境"]) expect(html).toContain(value);
    expect(html).not.toContain("aria-busy");
  });

it("only shows the first-load skeleton while a scoped device can still load", () => {
  const render = (devices: DeviceConn[]) => renderToStaticMarkup(createElement(InitialConversationList, { devices }));
  expect(render([])).toContain("暂无可用设备");
  const devices = ["offline", "unauthorized"].map(phase => ({ key: phase, status: { phase } }) as DeviceConn);
  expect(render(devices).match(/重试连接/g)).toHaveLength(2);
  for (const phase of ["connecting", "online"]) {
    expect(render([...devices, { status: { phase } } as DeviceConn])).toContain("aria-busy");
  }
});

it("distinguishes slow enrollment from a confirmed lack of online devices", () => {
  const online = { kind: "device", online: true } as CloudDevice;
  expect(slowEnrollmentMessage(false, "ok", false, [])).toBe("等待已登录设备确认");
  expect(slowEnrollmentMessage(false, "ok", true, [online])).toBe("等待已登录设备确认");
  expect(slowEnrollmentMessage(false, "ok", true, [{ ...online, kind: "client" }])).toBe("没有在线的已登录设备");
  expect(slowEnrollmentMessage(false, "error", true, [])).toBe("账号状态同步失败");
  expect(slowEnrollmentMessage(true, "error", true, [])).toBe("入组请求已过期");
});

it("lets denied or PIN-locked requests resubmit immediately even when requireApproval is off", () => {
  const baseRecovery = {
    hasOwn: false,
    samePreviousRequest: true,
    needsManual: false,
    slow: false,
    expired: false,
    locked: false,
    hasSubmitError: false,
    session: "ok",
    presenceKnown: true,
    devices: [{ kind: "device", online: true } as CloudDevice],
  };
  // Admin denied an auto_eligible=false request while requireApproval=false -> own vanished.
  expect(resolveEnrollRecovery(baseRecovery)).toEqual({
    message: "请求已结束",
    action: "resubmit",
    buttonLabel: "重新发起",
  });
  // Even after the 10s slow timer fires, missing own still triggers resubmit instead of refreshDirectory.
  expect(resolveEnrollRecovery({ ...baseRecovery, slow: true })).toEqual({
    message: "请求已结束",
    action: "resubmit",
    buttonLabel: "重新发起",
  });
  // Exhausted PIN attempts remain prioritized over slow message and resubmit cleanly.
  expect(resolveEnrollRecovery({ ...baseRecovery, locked: true, slow: true })).toEqual({
    message: "验证码错误（还可重试 0 次）",
    action: "resubmit",
    buttonLabel: "重新发起",
  });
  // Only an active in-flight own request uses sync refresh when slow.
  expect(resolveEnrollRecovery({ ...baseRecovery, hasOwn: true, slow: true })).toEqual({
    message: "等待已登录设备确认",
    action: "refresh",
    buttonLabel: "重试",
  });
});

it("reports a timed out account request without clearing the verified session", async () => {
  configureAccountRuntime({ controlOnly: false, requestTimeoutMs: 25 });
  const fetch = vi.fn(async (url: string) => Response.json(url.endsWith("status")
    ? { logged_in: true, account: { id: "slow" }, fleet_head: { seq: -1, hash: "" } }
    : { devices: [], requests: [] }));
  vi.stubGlobal("fetch", fetch);
  try {
    await refreshDirectory();
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => new Promise((_, reject) =>
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason))));
    await expect(refreshDirectory()).rejects.toMatchObject({ status: 0, message: "账号请求超时" });
    expect(getAccountState()).toMatchObject({ session: "error", account: { id: "slow" } });
  } finally {
    vi.unstubAllGlobals();
  }
});
