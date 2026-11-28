import { afterEach, expect, it, vi } from "vitest";
import {
  configureAccountRuntime,
  getAccountState,
  installAccountMock,
  loadProviders,
  refreshDirectory,
  logout,
} from "../account";
import {
  getConn,
  getHostConn,
  mergeDirectory,
  resetDevicesForTest,
  routesOf,
  startDevices,
  useClient,
} from "../devices";
import { platform, setPlatform } from "../platform";
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useContext: () => "local",
  useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
}));
const original = platform();
afterEach(() => {
  installAccountMock(null);
  configureAccountRuntime({});
  resetDevicesForTest();
  setPlatform(original);
  vi.unstubAllGlobals();
});
it("explicit missing remote rejects both public and private calls", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const c = useClient("missing-remote");
  expect(c).not.toBe(getHostConn().client);
  await expect(c.envInfo()).rejects.toThrow();
  await expect(c.authSessions()).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
it("control-only worker never receives a host device probe and HTTPS omits insecure LAN", async () => {
  setPlatform({ ...original, origin: "https://careeragent.bbfss.net" });
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  startDevices();
  await expect(getHostConn().client.envInfo()).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  expect(
    routesOf({
      id: "d",
      name: "test",
      url: "http://192.168.1.1",
      token: "",
      enabled: true,
      addedAt: 0,
      routes: [{ kind: "direct", url: "https://remote" }],
    }),
  ).toEqual([{ kind: "direct", url: "https://remote" }]);
});
it.each([200, 403])("reads proxy session scopes with empty token and ticket status %s", async (status) => {
  const id = "demo",
    remote = "/api/peers/demo";
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith("/info"))
      return Response.json({ device_id: url.startsWith(remote) ? id : "host", name: "device" });
    if (url.endsWith("/session")) return Response.json({ scopes: ["read"] });
    if (url.endsWith("/ticket")) return Response.json({ ticket: "once" }, { status });
    return Response.json([]);
  });
  vi.stubGlobal("fetch", fetch);
  platform().storage.set(
    "devices.v1",
    JSON.stringify([
      { id: "manual", url: "https://manual", name: "Manual", token: "manual", enabled: false, addedAt: 0 },
    ]),
  );
  mergeDirectory([
    {
      device_id: id,
      name: id,
      kind: "device",
      public_key: "",
      endpoint_fp: "",
      platform: "linux",
      online: true,
      capabilities: [],
      route_hints: [],
      last_seen_at: 0,
    },
  ]);
  startDevices();
  await vi.waitFor(() => expect(getConn(id)?.status.phase).toBe("online"));
  expect(getConn(id)?.scopes).toEqual(["read"]);
  expect(getConn(id)?.canOperate).toBe(false);
  expect(fetch.mock.calls.map(([url]) => url)).toContain(remote + "/api/auth/ticket");
  mergeDirectory([]);
  expect(getConn(id)).toBeUndefined();
  expect(getConn("manual")).toBeDefined();
  platform().storage.remove("devices.v1");
});
it("account mock uses the store and logout clears directory state", async () => {
  const account = { id: "a", display_name: "A", contact_email: null, created_at: 0 };
  installAccountMock((_method, path) => {
    if (path.endsWith("providers")) return { providers: [{ id: "email", enabled: true, mode: "otp" }] };
    if (path.endsWith("me")) return { account, identities: [] };
    if (path.endsWith("devices")) return { devices: [] };
    if (path.endsWith("requests")) return { requests: [] };
    if (path.includes("/log")) return { entries: [], head_seq: -1, head_hash: "" };
    return {};
  });
  await loadProviders();
  await refreshDirectory();
  expect(getAccountState().account).toEqual(account);
  expect(getAccountState().providers[0].enabled).toBe(true);
  await logout();
  expect(getAccountState().account).toBeNull();
});

it.each(["code", "qrUri"] as const)("approves only the locally committed request via %s", async (kind) => {
  const { loadIdentity, generateKey } = await import("../tunnel/crypto");
  const { signEntry } = await import("../tunnel/fleet");
  const { issueEnrollChallenge, approveEnrollRequest } = await import("../account");
  const acc = "approval-" + kind,
    owner = await loadIdentity(acc),
    candidate = await generateKey("Ed25519");
  const genesis = await signEntry(
    {
      v: 1,
      account_id: acc,
      seq: 0,
      prev_hash: "",
      op: "genesis",
      subject: { kind: "client", platform: "web", label: "owner", public_key: owner.pub },
      scopes: ["read", "operate"],
      targets: "*",
      ts: 1,
      signer: owner.pub,
    },
    owner.privateKey,
  );
  const { hex, sha, json } = await import("../tunnel/crypto"),
    hash = hex(await sha(json(genesis)));
  const request = {
    id: "request",
    public_key: candidate.pub,
    kind: "client",
    platform: "web",
    name: "candidate",
    head_seq: 0,
    head_hash: hash,
    expires_at: Date.now() / 1000 + 300,
  };
  let submission: unknown;
  installAccountMock((_method, path, body) => {
    if (path.endsWith("/me")) return { account: { id: acc }, identities: [] };
    if (path.endsWith("devices")) return { devices: [] };
    if (path.endsWith("requests")) return { requests: [request] };
    if (path.includes("/log")) return { entries: [genesis], head_hash: hash, head_seq: 0 };
    if (path.endsWith("/resolve")) submission = body;
    return {};
  });
  await refreshDirectory();
  const proof = await issueEnrollChallenge(request.id);
  await expect(approveEnrollRequest(request.id, { [kind]: "wrong" })).rejects.toThrow();
  expect(submission).toBeUndefined();
  await approveEnrollRequest(request.id, { [kind]: proof[kind] });
  expect(submission).toMatchObject({
    status: "approved",
    fleet_entry: { op: "add", signer: owner.pub, subject: { public_key: candidate.pub } },
  });
});

it("uses the desktop connector's verified status, local PKCE start and fleet approval", async () => {
  const { startOAuthLogin, approveEnrollRequest } = await import("../account");
  const navigate = vi.fn();
  configureAccountRuntime({ controlOnly: false, navigate });
  const call = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/account/status")
      return Response.json({
        logged_in: true,
        account: { id: "desktop" },
        identities: [],
        fleet_head: { seq: 0, hash: "verified" },
      });
    if (url === "/api/fleet/directory") return Response.json({ devices: [] });
    if (url === "/api/fleet/requests") return Response.json({ requests: [] });
    if (url === "/api/account/oauth/start") return Response.json({ authorize_url: "https://cp.example/start" });
    if (url === "/api/fleet/requests/id/approve") {
      expect(JSON.parse(String(init?.body))).toEqual({ qr_uri: "scanned", scopes: ["read"] });
      return Response.json({ ok: true });
    }
    throw Error(url);
  });
  vi.stubGlobal("fetch", call);
  await refreshDirectory();
  expect(getAccountState().account?.id).toBe("desktop");
  await startOAuthLogin("google");
  expect(navigate).toHaveBeenCalledWith("https://cp.example/start");
  await approveEnrollRequest("id", { qrUri: "scanned" });
  expect(call.mock.calls.some(([url]) => url.endsWith("/id/approve"))).toBe(true);
});
