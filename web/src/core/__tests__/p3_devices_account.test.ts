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
  notifyPresenceOnline,
  retryDevice,
  setTunnelFactory,
  syncDirectoryPresence,
  resetDevicesForTest,
  routesOf,
  startDevices,
  useClient,
  watchDevices,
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
  setPlatform({ ...original, origin: "https://serviceagent.bbfss.net" });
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
  let finishSession!: () => void;
  const sessionGate = new Promise<void>(resolve => { finishSession = resolve; });
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith("/info"))
      return Response.json({ device_id: url.startsWith(remote) ? id : "host", name: "device" });
    if (url.endsWith("/session")) { await sessionGate; return Response.json({ scopes: ["read"] }); }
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
  await vi.waitFor(() => expect(fetch.mock.calls.map(([url]) => url)).toContain(remote + "/api/auth/ticket"));
  finishSession();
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

it("auto-approves auto_eligible logins even on legacy require_approval=true logs and verifies PIN for manual requests", async () => {
  const { generateKey, loadIdentity, hex, sha, json, sign, b64, verify } = await import("../tunnel/crypto");
  const { signEntry, computePin6Tag, pin6SigParts } = await import("../tunnel/fleet");
  const { DOMAIN_CHALLENGE, DOMAIN_DENY, DOMAIN_REJECT_PIN } = await import("../cp-types");
  const { denyEnrollRequest, issueEnrollPinChallenge, resumeEnrollPinChallenge } = await import("../account");
  const account = "policy-pin-flow",
    owner = await loadIdentity(account),
    candidate = await generateKey("Ed25519"),
    autoCandidate = await generateKey("Ed25519");
  const genesis = await signEntry(
    {
      v: 1,
      account_id: account,
      seq: 0,
      prev_hash: "",
      op: "genesis",
      subject: { kind: "client", label: "owner", platform: "web", public_key: owner.pub },
      scopes: ["read", "operate"],
      targets: "*",
      policy: { require_approval: true },
      ts: 1,
      signer: owner.pub,
    },
    owner.privateKey,
  );
  const entries = [genesis];
  let hash = hex(await sha(json(genesis)));
  const requests: import("../cp-types").EnrollRequest[] = [];
  let rejected = 0;
  let deniedCalls = 0;
  installAccountMock(async (method, path, data) => {
    if (path.endsWith("/me")) return { account: { id: account }, identities: [] };
    if (path.endsWith("/devices")) return { devices: [] };
    if (path.endsWith("/requests")) return { requests };
    if (path.includes("/log") && method === "GET")
      return { entries, head_hash: hash, head_seq: entries.length - 1 };
    if (path.endsWith("/challenge")) {
      const b = data as { approver_public_key: string; approver_sig: string; challenge_nonce: string; mode: string };
      expect(Object.keys(b).sort()).toEqual(["approver_public_key", "approver_sig", "challenge_nonce", "mode"]);
      expect(b.mode).toBe("pin6");
      await verify(b.approver_public_key, b.approver_sig, `${DOMAIN_CHALLENGE}${requests[0].id}:pin6:${b.challenge_nonce}`);
      Object.assign(requests[0], {
        approver_public_key: b.approver_public_key,
        challenge_nonce: b.challenge_nonce,
        challenge_mode: b.mode,
      });
    } else if (path.endsWith("/reject-pin")) {
      const b = data as { approver_public_key: string; approver_sig: string; attempt: number };
      await verify(b.approver_public_key, b.approver_sig, `${DOMAIN_REJECT_PIN}${requests[0].id}:${b.attempt}`);
      rejected++;
      requests[0].response_proof = null;
    } else if (path.endsWith("/resolve") && (data as { status: string }).status === "denied") {
      const b = data as { approver_public_key: string; approver_sig: string };
      const id = path.split("/").slice(-2)[0];
      await verify(b.approver_public_key, b.approver_sig, `${DOMAIN_DENY}${id}`);
      deniedCalls++;
      requests.splice(0, requests.length);
    } else {
      const entry = path.endsWith("/log")
        ? (data as typeof genesis)
        : (data as { fleet_entry: typeof genesis }).fleet_entry;
      entries.push(entry);
      hash = hex(await sha(json(entry)));
      if (entry.op === "add") requests.pop();
    }
    return {};
  });
  await refreshDirectory();
  // Request with auto_eligible: false MUST NOT be auto-approved
  requests.push({
    id: "blocked-auto",
    account_id: account,
    kind: "device",
    public_key: candidate.pub,
    endpoint_fp: "",
    name: "ro-vps",
    platform: "linux",
    head_seq: 0,
    head_hash: hash,
    auto_eligible: false,
    created_at: 1,
    status: "pending",
    expires_at: Date.now() / 1000 + 300,
  });
  await refreshDirectory();
  expect(requests).toHaveLength(1);
  await denyEnrollRequest("blocked-auto");
  expect(deniedCalls).toBe(1);
  // Request with auto_eligible: true MUST auto-approve even when legacy genesis had require_approval: true
  requests.push({
    id: "legacy-auto",
    account_id: account,
    kind: "client",
    public_key: autoCandidate.pub,
    endpoint_fp: "",
    name: "auto-browser",
    platform: "web",
    head_seq: 0,
    head_hash: hash,
    auto_eligible: true,
    created_at: 1,
    status: "pending",
    expires_at: Date.now() / 1000 + 300,
  });
  await refreshDirectory();
  await refreshDirectory();
  expect(requests).toHaveLength(0);
  expect(getAccountState().members.some((m) => m.public_key === autoCandidate.pub)).toBe(true);
  const r: (typeof requests)[number] = {
    id: "pin-flow",
    account_id: account,
    kind: "client",
    public_key: candidate.pub,
    endpoint_fp: "",
    name: "candidate",
    platform: "web",
    head_seq: 1,
    head_hash: hash,
    auto_eligible: false,
    supports_pin6: true,
    created_at: 1,
    status: "pending",
    expires_at: Date.now() / 1000 + 300,
  };
  requests.push(r);
  await refreshDirectory();
  const { pin } = await issueEnrollPinChallenge(r.id, ["read"]);
  expect(pin).toMatch(/^[0-9]{6}$/);
  expect(await resumeEnrollPinChallenge(r.id)).toMatchObject({ pin, scopes: ["read"] });
  for (const [i, input] of [pin === "000000" ? "000001" : "000000", pin].entries()) {
    const tag = await computePin6Tag(
      r.id,
      candidate.pub,
      owner.pub,
      { seq: 1, hash },
      r.challenge_nonce!,
      input,
    );
    r.response_proof = {
      pin_tag: b64(tag),
      sig: await sign(candidate.privateKey, ...pin6SigParts(r.id, r.challenge_nonce!, i + 1, tag)),
      attempt: i + 1,
    };
    await refreshDirectory();
    expect(rejected).toBe(1);
  }
  await refreshDirectory();
  const added = getAccountState().members.find((m) => m.public_key === candidate.pub);
  expect(added?.scopes).toEqual(["read"]);
  expect(added?.label).toBe("candidate");
  expect(added?.kind).toBe("client");
  expect(added?.platform).toBe("web");
});

it("submits only a signed PIN tag for the browser's own request and a verified approver", async () => {
  const { generateKey, loadIdentity, hex, sha, json, b64 } = await import("../tunnel/crypto");
  const { signEntry, verifyPin6Response } = await import("../tunnel/fleet");
  const { submitEnrollPin } = await import("../account");
  const account = "respond-pin",
    owner = await generateKey("Ed25519"),
    candidate = await loadIdentity(account);
  const genesis = await signEntry(
    {
      v: 1,
      account_id: account,
      seq: 0,
      prev_hash: "",
      op: "genesis",
      subject: { kind: "client", label: "owner", platform: "web", public_key: owner.pub },
      scopes: ["read", "operate"],
      targets: "*",
      ts: 1,
      signer: owner.pub,
    },
    owner.privateKey,
  );
  const head = { seq: 0, hash: hex(await sha(json(genesis))) };
  const nonce = b64(new Uint8Array(16));
  const row = {
    id: "r",
    account_id: account,
    public_key: candidate.pub,
    approver_public_key: owner.pub,
    challenge_nonce: nonce,
    head_seq: 0,
    head_hash: head.hash,
  };
  const respond = vi.fn(async (body: unknown) => {
    const proof = body as { pin_tag: string; sig: string; attempt: number };
    expect(Object.keys(proof).sort()).toEqual(["attempt", "pin_tag", "sig"]);
    expect(proof.attempt).toBe(1);
    expect(await verifyPin6Response("r", candidate.pub, owner.pub, head, nonce, "012345", proof)).toBe(true);
    // Replaying the same signature on attempt 2 MUST fail verification
    expect(await verifyPin6Response("r", candidate.pub, owner.pub, head, nonce, "012345", { ...proof, attempt: 2 })).toBe(false);
    return { ok: true, attempt: 1 };
  });
  installAccountMock((_method, path, data) => {
    if (path.endsWith("/me")) return { account: { id: account }, identities: [] };
    if (path.endsWith("/devices")) return { devices: [] };
    if (path.endsWith("/endpoints")) return { endpoints: [] };
    if (path.endsWith("/requests")) return { requests: [row] };
    if (path.includes("/log")) return { entries: [genesis], head_hash: head.hash, head_seq: 0 };
    return respond(data);
  });
  await refreshDirectory();
  expect(await submitEnrollPin("r", "012345")).toMatchObject({ attempt: 1 });
  row.approver_public_key = candidate.pub;
  await expect(submitEnrollPin("r", "012345")).rejects.toThrow("trusted enrollment");
  expect(respond).toHaveBeenCalledOnce();
});

it("updates directory device name in place without reconnecting and signs endpoint renames", async () => {
  setPlatform({ ...original, origin: "https://serviceagent.bbfss.net" });
  const { loadIdentity, hex, sha, json, verify, fingerprint } = await import("../tunnel/crypto");
  const { signEntry } = await import("../tunnel/fleet");
  const { renameEndpoint } = await import("../account");
  const { DOMAIN_ENDPOINT_RENAME, jcsDumps } = await import("../cp-types");
  const { getConn, mergeDirectory } = await import("../devices");
  const account = "rename-acct",
    owner = await loadIdentity(account),
    ownerFp = await fingerprint(owner.pub);
  const genesis = await signEntry(
    {
      v: 1,
      account_id: account,
      seq: 0,
      prev_hash: "",
      op: "genesis",
      subject: { kind: "client", label: "Mac · Chrome", platform: "web", public_key: owner.pub },
      scopes: ["read", "operate"],
      targets: "*",
      ts: 1,
      signer: owner.pub,
    },
    owner.privateKey,
  );
  const head = { seq: 0, hash: hex(await sha(json(genesis))) };
  const baseDev = {
    device_id: "dev-vps",
    kind: "device" as const,
    name: "greencloud.vps.bbfss.net",
    platform: "linux",
    public_key: owner.pub,
    endpoint_fp: ownerFp,
    capabilities: [] as string[],
    route_hints: [],
    online: true,
    last_seen_at: 100,
  };
  mergeDirectory([baseDev]);
  const connBefore = getConn("dev-vps");
  expect(connBefore?.name).toBe("greencloud.vps.bbfss.net");
  const genBefore = connBefore?.generation;
  // Pure name change must NOT destroy or bump generation on existing Connection
  mergeDirectory([{ ...baseDev, name: "香港客服机" }]);
  const connAfter = getConn("dev-vps");
  expect(connAfter).toBe(connBefore);
  expect(connAfter?.generation).toBe(genBefore);
  expect(connAfter?.name).toBe("香港客服机");

  let verifiedSig = false;
  let endpoints = [
    {
      key_fp: ownerFp,
      public_key: owner.pub,
      device_id: "dev-vps",
      role: "server" as const,
      name: "香港客服机",
      reported_name: "greencloud.vps.bbfss.net",
      custom_name: "香港客服机",
      name_rev: 1,
      platform: "linux",
      scopes: ["read", "operate"] as const,
      targets: "*" as const,
      online: true,
      connections: 1,
      status: "online" as const,
      last_seen_at: 100,
    },
  ];
  installAccountMock(async (method, path, data) => {
    if (path.endsWith("/me")) return { account: { id: account }, identities: [] };
    if (path.endsWith("/devices")) return { devices: [{ ...baseDev, name: endpoints[0].name }] };
    if (path.endsWith("/requests")) return { requests: [] };
    if (path.includes("/log")) return { entries: [genesis], head_hash: head.hash, head_seq: 0 };
    if (path.endsWith("/endpoints")) return { endpoints };
    if (method === "PATCH" && path.endsWith(`/endpoints/${ownerFp}/name`)) {
      const body = data as { custom_name: string; base_rev: number; signer: string; ts: number; sig: string };
      const msg =
        DOMAIN_ENDPOINT_RENAME +
        jcsDumps({ account_id: account, base_rev: body.base_rev, custom_name: body.custom_name, fp: ownerFp, ts: body.ts });
      await verify(owner.pub, body.sig, msg);
      verifiedSig = true;
      endpoints = [{ ...endpoints[0], name: body.custom_name, custom_name: body.custom_name, name_rev: 2 }];
      return { ok: true, key_fp: ownerFp, custom_name: body.custom_name, name_rev: 2, name: body.custom_name };
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
  await refreshDirectory();
  const res = await renameEndpoint(ownerFp, "深圳主客服机", 1);
  expect(verifiedSig).toBe(true);
  expect(res.name).toBe("深圳主客服机");
  expect(res.name_rev).toBe(2);
  expect(getAccountState().endpoints[0]?.name).toBe("深圳主客服机");
  expect(getConn("dev-vps")?.name).toBe("深圳主客服机");
});

it("stops AccountRoom reconnect on 4003 eviction and signs LAN guest revocation", async () => {
  setPlatform({ ...original, origin: "https://serviceagent.bbfss.net" });
  const { AccountRoom } = await import("../tunnel/room");
  const { loadIdentity, hex, sha, json, verify } = await import("../tunnel/crypto");
  const { signEntry } = await import("../tunnel/fleet");
  const { revokeLanGuest } = await import("../account");
  const { DOMAIN_LAN_GUEST_REVOKE, jcsDumps } = await import("../cp-types");

  // 1. AccountRoom MUST stop reconnecting on close code 4003 and dispatch "evicted"
  let created = 0;
  let lastWs: { onopen?: () => void; onclose?: (e: { code: number; reason: string }) => void; close: () => void } | null = null;
  class FakeWebSocket {
    readyState = 1;
    binaryType = "arraybuffer";
    onopen?: () => void;
    onerror?: () => void;
    onclose?: (e: { code: number; reason: string }) => void;
    onmessage?: (e: { data: unknown }) => void;
    constructor() {
      created++;
      lastWs = this;
      queueMicrotask(() => this.onopen?.());
    }
    send() {}
    close() {}
  }
  vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
  const ticketFn = vi.fn(async () => ({ ticket: "t", room_url: "wss://example.org/room" }));
  const r = new AccountRoom("a".repeat(32), ticketFn, "https://example.org");
  let evictedCode = 0;
  r.addEventListener("evicted", (e) => {
    evictedCode = (e as CustomEvent).detail.code;
  });
  await r.connect();
  expect(created).toBe(1);
  lastWs!.onclose?.({ code: 4003, reason: "revoked" });
  expect(evictedCode).toBe(4003);
  await expect(r.connect()).rejects.toThrow("Room closed");
  expect(ticketFn).toHaveBeenCalledOnce();

  // 2. revokeLanGuest signs DOMAIN_LAN_GUEST_REVOKE with full-member key
  const account = "lan-kick-acct";
  const owner = await loadIdentity(account);
  const genesis = await signEntry(
    {
      v: 1,
      account_id: account,
      seq: 0,
      prev_hash: "",
      op: "genesis",
      subject: { kind: "client", label: "Mac · Chrome", platform: "web", public_key: owner.pub },
      scopes: ["read", "operate"],
      targets: "*",
      ts: 1,
      signer: owner.pub,
    },
    owner.privateKey,
  );
  const head = { seq: 0, hash: hex(await sha(json(genesis))) };
  let verifiedRevoke = false;
  installAccountMock(async (method, path, data) => {
    if (path.endsWith("/me")) return { account: { id: account }, identities: [] };
    if (path.endsWith("/devices")) return { devices: [] };
    if (path.endsWith("/requests")) return { requests: [] };
    if (path.includes("/log")) return { entries: [genesis], head_hash: head.hash, head_seq: 0 };
    if (path.endsWith("/endpoints")) return { endpoints: [] };
    if (method === "POST" && path.endsWith("/lan-guests/dev-a/sid-9/revoke")) {
      const b = data as { signer: string; ts: number; sig: string };
      const msg =
        DOMAIN_LAN_GUEST_REVOKE +
        jcsDumps({ account_id: account, host_device_id: "dev-a", session_id: "sid-9", ts: b.ts });
      await verify(owner.pub, b.sig, msg);
      verifiedRevoke = true;
      return { ok: true };
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
  await refreshDirectory();
  await revokeLanGuest("dev-a", "sid-9");
  expect(verifiedRevoke).toBe(true);
});

function cloudDevice(id: string, online = true) {
  return { device_id: id, name: id, kind: "device" as const, public_key: id, endpoint_fp: id,
    platform: "linux", online, capabilities: [], route_hints: [], last_seen_at: 0 };
}

it.each(["directory first", "start first", "repeated directory"])("starts each hosted connection once: %s", order => {
  configureAccountRuntime({ controlOnly: true });
  const dial = vi.fn(() => new Promise<never>(() => {}));
  setTunnelFactory(dial);
  const devices = ["a", "b", "c"].map((id) => cloudDevice(id));
  if (order === "start first") startDevices();
  mergeDirectory(devices);
  startDevices();
  if (order === "repeated directory") mergeDirectory(devices);
  expect(dial.mock.calls).toEqual(devices.map(d => [d]));
});

it("wakes a hosted device when its factory arrives and again when its endpoint comes online", async () => {
  configureAccountRuntime({ controlOnly: true });
  mergeDirectory([cloudDevice("peer")]);
  startDevices();
  expect(getConn("peer")?.status.phase).toBe("offline");
  const dial = vi.fn().mockRejectedValue(Error("unavailable"));
  setTunnelFactory(dial);
  await vi.waitFor(() => expect(getConn("peer")?.status.phase).toBe("offline"));
  notifyPresenceOnline(["other"]);
  expect(dial).toHaveBeenCalledTimes(1);
  notifyPresenceOnline(["peer"]);
  expect(dial).toHaveBeenCalledTimes(2);
});

it.each([false, true])("coalesces overlapping directory reads, followUp=%s", async followUp => {
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  installAccountMock(async (_, path) => {
    if (path.endsWith("/me")) {
      reads++;
      if (reads === 1) await slow;
      else expect(getAccountState().session).toBe("ok");
      return { account: { id: "coalesced" }, identities: [] };
    }
    if (path.endsWith("devices")) return { devices: [] };
    if (path.endsWith("requests")) return { requests: [] };
    return { entries: [], head_seq: -1, head_hash: "" };
  });
  const first = refreshDirectory();
  for (let i = 0; i < 4; i++) expect(refreshDirectory({ followUp })).toBe(first);
  expect(reads).toBe(1);
  release();
  await first;
  expect(getAccountState().session).toBe("ok");
  expect(reads).toBe(followUp ? 2 : 1);
});

it("logout invalidates the result and queued refresh", async () => {
  let release!: (result: unknown) => void;
  const api = vi.fn((_: string, path: string) => path.endsWith("/me")
    ? new Promise(resolve => { release = resolve; }) : {});
  installAccountMock(api);
  const pending = refreshDirectory();
  refreshDirectory();
  await logout();
  release({ account: { id: "previous" } });
  await pending;
  expect(getAccountState()).toMatchObject({ account: null, session: "unauthorized" });
  expect(api).toHaveBeenCalledTimes(2);
});

it("reuses, extends and revalidates signed history including servers that ignore since", async () => {
  const { loadIdentity, hex, sha, json } = await import("../tunnel/crypto");
  const { signEntry } = await import("../tunnel/fleet");
  const account = "delta", owner = await loadIdentity(account);
  const genesis = await signEntry({ v: 1, account_id: account, seq: 0, prev_hash: "", op: "genesis",
    subject: { kind: "client", platform: "web", label: "owner", public_key: owner.pub },
    scopes: ["read", "operate"], targets: "*", ts: 1, signer: owner.pub }, owner.privateKey);
  const genesisHash = hex(await sha(json(genesis)));
  const policy = await signEntry({ v: 1, account_id: account, seq: 1, prev_hash: genesisHash, op: "set-policy",
    policy: { require_approval: false }, ts: 2, signer: owner.pub }, owner.privateKey);
  const policyHash = hex(await sha(json(policy)));
  const full = { entries: [genesis, policy], head_seq: 1, head_hash: policyHash };
  const history = [
    { entries: [genesis], head_seq: 0, head_hash: genesisHash },
    { entries: [], head_seq: 0, head_hash: genesisHash },
    { ...full, entries: [policy] }, full,
    { entries: [], head_seq: 0, head_hash: genesisHash }, full,
    { ...full, entries: [], head_hash: "fork" },
    { entries: [genesis], head_seq: 0, head_hash: genesisHash },
  ];
  const reads: string[] = [];
  installAccountMock((_, path) => {
    if (path.endsWith("/me")) return { account: { id: account }, identities: [] };
    if (path.endsWith("/devices")) return { devices: [] };
    if (path.endsWith("/endpoints")) return { endpoints: [] };
    if (path.endsWith("/requests")) return { requests: [] };
    reads.push(path.split("=")[1]);
    return history.shift();
  });
  for (let i = 0; i < 5; i++) await refreshDirectory();
  expect(getAccountState()).toMatchObject({ fleetHead: { seq: 1, hash: policyHash } });
  await expect(refreshDirectory()).rejects.toThrow(/fork/i);
  expect(reads).toEqual(["-1", "0", "0", "1", "1", "-1", "1", "-1"]);
});

it("checks me alone on first login and starts directory reads together on subsequent refreshes", async () => {
  let account = "first";
  let release!: () => void;
  const paths: string[] = [];
  installAccountMock(async (_, path) => {
    paths.push(path);
    if (path.endsWith("/me")) {
      await new Promise<void>(resolve => { release = resolve; });
      return { account: { id: account }, identities: [] };
    }
    if (path.endsWith("/devices")) return { devices: [cloudDevice(account)] };
    if (path.endsWith("/endpoints")) return { endpoints: [] };
    if (path.endsWith("/requests")) return { requests: [] };
    return { entries: [], head_seq: -1, head_hash: "" };
  });
  const first = refreshDirectory();
  expect(paths).toEqual(["/api/cp/me"]);
  release();
  await first;
  paths.length = 0;
  const second = refreshDirectory();
  expect(paths).toEqual(["/api/cp/me", "/api/cp/devices", "/api/cp/fleet/requests", "/api/cp/fleet/log?since=-1", "/api/cp/endpoints"]);
  account = "second";
  release();
  await second;
  expect(getAccountState()).toMatchObject({ account: { id: "second" }, devices: [cloudDevice("second")] });
  expect(paths.filter(p => p.endsWith("since=-1"))).toHaveLength(2);
});

it("keeps hosted presence authoritative across directory polls until the room disconnects", async () => {
  configureAccountRuntime({ controlOnly: true, controlPlaneUrl: "https://cp.example" });
  let socket!: Socket;
  class Socket {
    readyState = 0;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    constructor() {
      socket = this;
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }
    close() { this.readyState = 3; this.onclose?.(); }
  }
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", async (url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/me")) return Response.json({ account: { id: "live" }, identities: [] });
    if (path.endsWith("/devices")) return Response.json({ devices: [cloudDevice("peer")] });
    if (path.endsWith("/requests")) return Response.json({ requests: [] });
    if (path.endsWith("/room-ticket")) return Response.json({ ticket: "once", room_url: "/room" });
    return Response.json({ entries: [], head_seq: -1, head_hash: "" });
  });
  await refreshDirectory();
  expect(getAccountState().presenceReady).toBe(false);
  await vi.waitFor(() => expect(socket?.readyState).toBe(1));
  socket.onmessage?.({ data: JSON.stringify({ type: "presence.snapshot", endpoints: [{ fp: "peer" }] }) });
  await refreshDirectory();
  expect(getAccountState()).toMatchObject({ presenceReady: true, devices: [{ online: true }] });
  socket.onmessage?.({ data: JSON.stringify({ type: "presence.update", fp: "peer", online: false }) });
  expect(getAccountState().devices[0].online).toBe(false);
  socket.close();
  expect(getAccountState().presenceReady).toBe(false);
});

it.each([
  [401, 421, "unauthorized"],
  [421, 401, "mismatch"],
  [200, 200, "unauthorized"],
] as const)("prioritizes connect session %s over ticket %s and rejects missing tickets", async (session, ticket, phase) => {
  configureAccountRuntime({ controlOnly: true });
  setTunnelFactory(async () => ({
    fetch: async path => {
      if (path.endsWith("/info")) return Response.json({ device_id: "peer" });
      if (path.endsWith("/session")) return Response.json({ scopes: ["read"] }, { status: session });
      if (path.endsWith("/ticket")) return Response.json(null, { status: ticket });
      throw Error(path);
    },
    openEventStream: () => null,
  }));
  mergeDirectory([cloudDevice("peer")]);
  startDevices();
  await vi.waitFor(() => expect(getConn("peer")?.status.phase).toBe(phase));
});

it("runs a queued followUp refresh after a transient failure, but stops on 401", async () => {
  let attempt = 0;
  let releaseFirst!: () => void;
  installAccountMock(async (_, path) => {
    if (path.endsWith("/me")) {
      attempt++;
      if (attempt === 1) {
        await new Promise<void>(resolve => { releaseFirst = resolve; });
        throw Object.assign(Error("Service Unavailable"), { status: 503 });
      }
      if (attempt === 2) return { account: { id: "recovered" }, identities: [] };
      if (attempt === 3) {
        await new Promise<void>(resolve => { releaseFirst = resolve; });
        throw Object.assign(Error("UNAUTHORIZED"), { status: 401 });
      }
      return { account: { id: "should-not-run" }, identities: [] };
    }
    if (path.endsWith("/devices")) return { devices: [] };
    if (path.endsWith("/requests")) return { requests: [] };
    return { entries: [], head_seq: -1, head_hash: "" };
  });
  const bg = refreshDirectory({ followUp: false });
  const explicit = refreshDirectory({ followUp: true });
  releaseFirst();
  await expect(Promise.all([bg, explicit])).resolves.toBeTruthy();
  expect(getAccountState()).toMatchObject({ session: "ok", account: { id: "recovered" } });
  expect(attempt).toBe(2);

  const authFail = refreshDirectory({ followUp: false });
  const queuedAfter401 = refreshDirectory({ followUp: true });
  releaseFirst();
  await expect(authFail).rejects.toMatchObject({ status: 401 });
  await expect(queuedAfter401).rejects.toMatchObject({ status: 401 });
  expect(getAccountState()).toMatchObject({ session: "unauthorized", account: null });
  expect(attempt).toBe(3);
});

it("keeps lan_guest endpoints online via host presence across room events and directory polls", async () => {
  configureAccountRuntime({ controlOnly: true, controlPlaneUrl: "https://cp.example" });
  let socket!: Socket;
  class Socket {
    readyState = 0;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    constructor() {
      socket = this;
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }
    close() { this.readyState = 3; this.onclose?.(); }
  }
  vi.stubGlobal("WebSocket", Socket);
  const hostEndpoint = {
    key_fp: "host-fp",
    public_key: "host-pub",
    device_id: "host-dev",
    kind: "device" as const,
    role: "server" as const,
    name: "Host Mac",
    reported_name: "Host Mac",
    custom_name: null,
    name_rev: 0,
    platform: "mac",
    scopes: ["read", "operate"] as const,
    targets: "*" as const,
    online: true,
    connections: 1,
    status: "online" as const,
    last_seen_at: 1,
  };
  const lanGuest = {
    key_fp: "lan:host-dev:sid-1",
    public_key: "",
    device_id: null,
    kind: "lan_guest" as const,
    role: "lan_guest" as const,
    temporary: true,
    host_device_id: "host-dev",
    host_name: "Host Mac",
    session_id: "sid-1",
    name: "临时浏览器",
    reported_name: "临时浏览器",
    custom_name: null,
    name_rev: 0,
    platform: "lan",
    scopes: ["read"] as const,
    targets: "*" as const,
    online: true,
    connections: 1,
    status: "online" as const,
    last_seen_at: 1,
  };
  const orphanGuest = {
    ...lanGuest,
    key_fp: "lan:other-host:sid-2",
    host_device_id: "other-host",
    session_id: "sid-2",
  };
  vi.stubGlobal("fetch", async (url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/me")) return Response.json({ account: { id: "guest-acct" }, identities: [] });
    if (path.endsWith("/devices")) return Response.json({ devices: [{ ...cloudDevice("host-dev"), endpoint_fp: "host-fp" }] });
    if (path.endsWith("/endpoints")) return Response.json({ endpoints: [hostEndpoint, lanGuest, orphanGuest] });
    if (path.endsWith("/requests")) return Response.json({ requests: [] });
    if (path.endsWith("/room-ticket")) return Response.json({ ticket: "once", room_url: "/room" });
    return Response.json({ entries: [], head_seq: -1, head_hash: "" });
  });
  await refreshDirectory();
  await vi.waitFor(() => expect(socket?.readyState).toBe(1));
  // Room snapshot only lists the host device fp, never lan:host-dev:sid-1.
  socket.onmessage?.({ data: JSON.stringify({ type: "presence.snapshot", endpoints: [{ fp: "host-fp", key_fp: "host-fp" }] }) });
  expect(getAccountState().endpoints.find(e => e.key_fp === "lan:host-dev:sid-1")).toMatchObject({
    online: true, connections: 1, status: "online",
  });
  expect(getAccountState().endpoints.find(e => e.key_fp === "lan:other-host:sid-2")).toMatchObject({
    online: true, connections: 1, status: "online",
  });
  // Directory refresh while presenceReady=true must NOT clobber lan_guest to offline.
  await refreshDirectory();
  expect(getAccountState().endpoints.find(e => e.key_fp === "lan:host-dev:sid-1")).toMatchObject({
    online: true, connections: 1, status: "online",
  });
  expect(getAccountState().endpoints.find(e => e.key_fp === "lan:other-host:sid-2")).toMatchObject({
    online: true, connections: 1, status: "online",
  });
  // Host disconnects -> its lan_guest accurately flips to offline while orphan preserves server status.
  socket.onmessage?.({ data: JSON.stringify({ type: "presence.update", fp: "host-fp", key_fp: "host-fp", online: false }) });
  expect(getAccountState().endpoints.find(e => e.key_fp === "lan:host-dev:sid-1")).toMatchObject({
    online: false, connections: 0, status: "offline",
  });
});

it("omits remote ticket on owner /api/peers SSE URL and wakes offline peer when directory flips back online", async () => {
  const sseUrls: string[] = [];
  let peerStreamHandlers: { onOpen(): void; onError(): void } | undefined;
  let failProbe = false;
  setPlatform({
    ...original,
    isDesktop: true,
    defaultApiBase: "http://127.0.0.1:8787",
    localToken: "desk-local-tok",
    openEventStream(url, handlers) {
      sseUrls.push(url);
      if (url.includes("/api/peers/vps-1/api/events")) peerStreamHandlers = handlers;
      queueMicrotask(() => handlers.onOpen());
      return { close() {} };
    },
  });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.includes("/api/peers/vps-1/api/env/info")) {
      if (failProbe) throw new Error("transient network blip");
      return Response.json({ device_id: "vps-1", name: "VPS", platform: "linux" });
    }
    if (url.endsWith("/api/env/info")) {
      return Response.json({ device_id: "mac-1", name: "Mac mini", platform: "mac", capabilities: ["remote_only"] });
    }
    if (url.endsWith("/api/auth/session")) return Response.json({ scopes: ["read", "operate"] });
    if (url.endsWith("/api/auth/ticket")) return Response.json({ ticket: "remote-vps-ticket" });
    return Response.json([]);
  }));

  mergeDirectory([cloudDevice("vps-1")]);
  startDevices();
  await vi.waitFor(() => expect(getConn("vps-1")?.status.phase).toBe("online"));
  const peerSse = sseUrls.find((u) => u.includes("/api/peers/vps-1/api/events"));
  expect(peerSse).toBeTruthy();
  expect(peerSse).toContain("local_token=desk-local-tok");
  expect(peerSse).not.toContain("ticket=");

  // Simulate peer going offline transiently then flipping back online via directory update
  failProbe = true;
  mergeDirectory([{ ...cloudDevice("vps-1"), online: false }]);
  peerStreamHandlers!.onError();
  await vi.waitFor(() => expect(getConn("vps-1")?.status.phase).toBe("offline"));

  failProbe = false;
  mergeDirectory([{ ...cloudDevice("vps-1"), online: true }]);
  await vi.waitFor(() => expect(getConn("vps-1")?.status.phase).toBe("online"));
});

it("avoids duplicate self-aborting conversation loads while async SSE is opening and wakes backed-off offline peer when directory stays online", async () => {
  let peerHandlers: { onOpen(): void; onError(): void } | undefined;
  let abortedConvs = 0;
  let convFetches = 0;
  let failProbe = false;
  setPlatform({
    ...original,
    isDesktop: true,
    defaultApiBase: "http://127.0.0.1:8787",
    localToken: "desk-local-tok",
    openEventStream(url, handlers) {
      if (url.includes("/api/peers/win-1/api/events")) {
        peerHandlers = handlers;
      } else {
        queueMicrotask(() => handlers.onOpen());
      }
      return { close() {} };
    },
  });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("/api/peers/win-1/api/conversations")) {
      convFetches++;
      init?.signal?.addEventListener("abort", () => { abortedConvs++; });
      return Response.json([]);
    }
    if (url.includes("/api/peers/win-1/api/env/info")) {
      if (failProbe) throw new Error("blip");
      return Response.json({ device_id: "win-1", name: "Win", platform: "windows" });
    }
    if (url.endsWith("/api/env/info")) {
      return Response.json({ device_id: "mac-1", name: "Mac", platform: "mac", capabilities: ["remote_only"] });
    }
    if (url.endsWith("/api/auth/session")) return Response.json({ scopes: ["read", "operate"] });
    if (url.endsWith("/api/auth/ticket")) return Response.json({ ticket: "remote-ticket" });
    return Response.json([]);
  }));

  mergeDirectory([{ ...cloudDevice("win-1"), online: true }]);
  startDevices();
  await vi.waitFor(() => expect(peerHandlers).toBeDefined());
  // Before async SSE onOpen fires, conversations must NOT have been fetched prematurely (and then aborted on onOpen)
  expect(convFetches).toBe(0);
  peerHandlers!.onOpen();
  await vi.waitFor(() => expect(convFetches).toBe(1));
  expect(abortedConvs).toBe(0);

  // If peer enters backoff while directory still reports online=true, next directory refresh wakes it
  vi.useFakeTimers();
  try {
    failProbe = true;
    peerHandlers!.onError();
    expect(getConn("win-1")?.status.phase).toBe("offline");
    await vi.advanceTimersByTimeAsync(1000); // delay becomes 2000 -> fails -> delay becomes 4000
    await vi.advanceTimersByTimeAsync(2000); // delay becomes 4000 -> fails -> delay becomes 8000
    expect(getConn("win-1")?.status.phase).toBe("offline");

    failProbe = false;
    mergeDirectory([{ ...cloudDevice("win-1"), online: true }]);
    await vi.waitFor(() => expect(getConn("win-1")?.status.phase).toBe("online"));
  } finally {
    vi.useRealTimers();
  }
});

it("keeps offline cloud-only devices quiet without blind dialing, timers, watch probes, or foreground wakes until online or manual retry", async () => {
  let onForeground: (() => void) | undefined;
  let peerProbeCount = 0;
  setPlatform({
    ...original,
    isDesktop: true,
    defaultApiBase: "http://127.0.0.1:8787",
    localToken: "desk-local-tok",
    onForeground(cb) {
      onForeground = cb;
      return () => { onForeground = undefined; };
    },
    openEventStream(_url, handlers) {
      queueMicrotask(() => handlers.onOpen());
      return { close() {} };
    },
  });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.includes("/api/peers/sleeping-win/api/env/info")) {
      peerProbeCount++;
      return new Response(JSON.stringify({ detail: "Peer offline" }), { status: 503 });
    }
    if (url.endsWith("/api/env/info")) {
      return Response.json({ device_id: "mac-local", name: "Mac mini", platform: "mac" });
    }
    if (url.endsWith("/api/auth/session")) return Response.json({ scopes: ["read", "operate"] });
    if (url.endsWith("/api/auth/ticket")) return Response.json({ ticket: "tok" });
    return Response.json([]);
  }));

  vi.useFakeTimers();
  const stopWatch = watchDevices(5000);
  try {
    mergeDirectory([{ ...cloudDevice("sleeping-win", false), name: "黄十七联想拯救者", last_seen_at: 1795933841 }]);
    startDevices();
    await vi.advanceTimersByTimeAsync(100);
    expect(getConn("local")?.status.phase).toBe("online");
    expect(getConn("sleeping-win")?.status.phase).toBe("offline");
    expect(getConn("sleeping-win")?.status.lastSeen).toBe(1795933841 * 1000);
    expect(peerProbeCount).toBe(0);

    // Foreground resume and periodic watchDevices probes must NEVER dial a known-offline cloud peer
    onForeground?.();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(peerProbeCount).toBe(0);
    expect(getConn("sleeping-win")?.status.phase).toBe("offline");

    // Explicit manual retry does one on-demand check and does NOT arm a repeating retry loop
    await retryDevice("sleeping-win");
    expect(peerProbeCount).toBe(1);
    expect(getConn("sleeping-win")?.status.phase).toBe("offline");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(peerProbeCount).toBe(1);

    // Presence flipping online wakes it immediately
    syncDirectoryPresence(["sleeping-win"]);
    await vi.advanceTimersByTimeAsync(50);
    expect(peerProbeCount).toBe(2);

    // Presence flipping back offline stops retrying and clears any backoff timer
    syncDirectoryPresence([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(peerProbeCount).toBe(2);
    expect(getConn("sleeping-win")?.status.phase).toBe("offline");
  } finally {
    stopWatch();
    vi.useRealTimers();
  }
});
