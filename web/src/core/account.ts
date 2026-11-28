import { useSyncExternalStore } from "react";
import type {
  CloudAccount,
  CloudIdentity,
  CloudDevice,
  ProviderInfo,
  ProviderId,
  EnrollRequest,
  FleetEntryBody,
  FleetHead,
  FleetLogRecord,
  CloudScope,
  ProvidersResponse,
} from "./cp-types";
import { localBase } from "./api";
import { getHostConn, mergeDirectory, setTunnelFactory } from "./devices";
import { platform, isControlOnly, setControlOnly } from "./platform";
import { b64, fingerprint, hex, loadIdentity, raw, sha, sign } from "./tunnel/crypto";
import { enrollment, signEntry, verifyEnrollment, verifyFleet } from "./tunnel/fleet";
import { AccountRoom, type RoomTicket } from "./tunnel/room";
import { connectTunnel, prepareMedia } from "./tunnel/transport";

export interface AccountState {
  account: CloudAccount | null;
  identities: CloudIdentity[];
  providers: ProviderInfo[];
  devices: CloudDevice[];
  requests: EnrollRequest[];
  members: { public_key: string; device_id?: string | null; scopes: CloudScope[]; targets: "*" | string[] }[];
  fleetHead: FleetHead;
  error: string | null;
}
const empty: AccountState = {
  account: null,
  identities: [],
  providers: [],
  devices: [],
  requests: [],
  members: [],
  fleetHead: { seq: -1, hash: "" },
  error: null,
};
let state = empty,
  revision = 0;
const subscribers = new Set<() => void>();
function patch(values: Partial<AccountState>) {
  state = { ...state, ...values };
  subscribers.forEach((f) => f());
}
export function getAccountState() {
  return state;
}
export function useAccount() {
  return useSyncExternalStore(
    (cb) => {
      subscribers.add(cb);
      return () => {
        subscribers.delete(cb);
      };
    },
    getAccountState,
    getAccountState,
  );
}
interface AccountRuntime {
  controlOnly?: boolean;
  controlPlaneUrl?: string;
  desktopBase?: string;
  navigate?: (url: string) => void;
}
let runtime: AccountRuntime = {};
let mock: ((method: string, path: string, body?: unknown) => Promise<unknown> | unknown) | null = null;
export function installAccountMock(handler: typeof mock) {
  clearSession();
  mock = handler;
}
export function configureAccountRuntime(config: AccountRuntime) {
  clearSession();
  runtime = config;
  setControlOnly(config.controlOnly);
}
const desktop = () => !mock && !isControlOnly();
const cp = () => runtime.controlPlaneUrl ?? platform().origin ?? "https://careeragent.bbfss.net";
function endpoint(path: string) {
  if (path.startsWith("/api/account/") || path.startsWith("/api/fleet/"))
    return (runtime.desktopBase ?? localBase()) + path;
  return isControlOnly()
    ? cp().replace(/\/$/, "") + path
    : (runtime.desktopBase ?? localBase()) + "/api/account/" + path.replace(/^\/api\/(?:cp|auth)\//, "");
}
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (mock) return (await mock(method, path, body)) as T;
  const res = await fetch(endpoint(path), {
    method,
    credentials: "include",
    redirect: "error",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok)
    throw Object.assign(Error(data?.detail ?? data?.error ?? res.statusText), { status: res.status });
  return data;
}
export async function loadProviders() {
  const result = await api<ProvidersResponse>("GET", "/api/cp/providers");
  patch({ providers: result.providers });
  return result;
}
export const sendEmailOtp = (email: string, intent: "login" | "link" = "login") =>
  api<{ challenge_id: string; expires_in: number; cooldown: number }>("POST", "/api/auth/email/send", {
    email,
    intent,
  });
export async function verifyEmailOtp(email: string, challenge_id: string, code: string) {
  await api("POST", "/api/auth/email/verify", {
    email,
    challenge_id,
    code,
    client_kind: isControlOnly() ? "web" : "desktop",
  });
  return refreshDirectory();
}
export async function startOAuthLogin(
  provider: Exclude<ProviderId, "email">,
  intent: "login" | "link" = "login",
) {
  const url = desktop()
    ? (await api<{ authorize_url: string }>("POST", "/api/account/oauth/start", { provider, intent }))
        .authorize_url
    : endpoint("/api/auth/oauth/" + provider + "/start?intent=" + intent);
  (runtime.navigate ?? ((s) => location.assign(s)))(url);
  return url;
}
export const approveDeviceCode = (user_code: string, decision: "approve" | "deny" = "approve") =>
  api("POST", "/api/auth/device/approve", { user_code, decision });
let room: AccountRoom | undefined, trusted: Awaited<ReturnType<typeof verifyFleet>> | undefined;
const commitments = new Map<string, { request: EnrollRequest; nonce: string }>();
function clearSession() {
  revision++;
  commitments.clear();
  room?.close();
  room = undefined;
  trusted = undefined;
  setTunnelFactory();
  mergeDirectory([]);
  patch({ ...empty, providers: state.providers });
}
export async function logout() {
  await api("POST", "/api/auth/logout", {});
  clearSession();
}
function currentAccount() {
  if (!state.account) throw Error("Login required");
  return state.account.id;
}
async function fetchFleet(account: string) {
  const result = await api<{
    entries: (FleetEntryBody | FleetLogRecord)[];
    head_seq: number;
    head_hash: string;
  }>("GET", "/api/cp/fleet/log?since=-1");
  const key = "pca.fleet.head." + account;
  const previous = platform().storage.get(key);
  const verified = await verifyFleet(
    account,
    result.entries.map((e) => ("entry" in e ? e.entry : e)),
    previous ? JSON.parse(previous) : undefined,
  );
  if (verified.head.seq !== result.head_seq || verified.head.hash !== result.head_hash)
    throw Error("Fleet head mismatch");
  return { verified, key };
}
async function installTunnel(account: string) {
  const id = await loadIdentity(account),
    tabId = crypto.randomUUID(),
    roomFp = hex((await sha("pca-tab:", raw(id.pub, 32), tabId)).slice(0, 16));
  if (state.account?.id !== account) return;
  if (!room) {
    room = new AccountRoom(
      roomFp,
      async () => {
        const ts = Math.floor(Date.now() / 1000);
        const sig = await sign(id.privateKey, `pca-room-ticket-v1:${account}:client::${tabId}:${ts}`);
        return api<RoomTicket>("POST", "/api/cp/room-ticket", {
          public_key: id.pub,
          endpoint_fp: roomFp,
          kind: "client",
          tab_id: tabId,
          ts,
          sig,
        });
      },
      cp(),
    );
    const updatePresence = (event: Event) => {
      if (state.account?.id !== account) return;
      const msg = (event as CustomEvent).detail;
      const online =
        event.type === "presence.snapshot"
          ? new Set<string>(msg.endpoints.map((e: { fp: string }) => e.fp))
          : null;
      const devices = state.devices.map((d) =>
        online
          ? { ...d, online: online.has(d.endpoint_fp) }
          : d.endpoint_fp === msg.fp
            ? { ...d, online: msg.online }
            : d,
      );
      patch({ devices });
    };
    room.addEventListener("presence.snapshot", updatePresence);
    room.addEventListener("presence.update", updatePresence);
    const refresh = () => {
      void refreshDirectory().catch((e) => patch({ error: String(e) }));
    };
    for (const type of [
      "fleet.updated",
      "fleet.enroll_request",
      "fleet.enroll_challenge",
      "fleet.enroll_resolved",
    ])
      room.addEventListener(type, refresh);
    void room.connect().catch((e) => patch({ error: String(e) }));
    void prepareMedia().catch(() => {});
  }
  const connection = room;
  setTunnelFactory(async (d) => {
    const snapshot = trusted;
    if (!snapshot) throw Error("Fleet unavailable");
    const to = await fingerprint(d.public_key);
    if (to !== d.endpoint_fp) throw Error("Directory identity mismatch");
    return connectTunnel(connection, to, account, d.device_id, id, snapshot.head, async (pub, peerHead) => {
      if (!Number.isSafeInteger(peerHead?.seq) || peerHead.seq < 0 || !/^([0-9a-f]{64})$/.test(peerHead.hash))
        throw Error("Invalid peer fleet head");
      if (peerHead.seq > snapshot.head.seq) {
        await refreshDirectory();
      }
      if (
        currentAccount() !== account ||
        !trusted ||
        trusted.hashes[peerHead.seq] !== peerHead.hash ||
        peerHead.seq < 0
      )
        throw Error("Fleet fork");
      const member = trusted.members.get(pub),
        self = trusted.members.get(id.pub);
      if (
        pub !== d.public_key ||
        member?.subject.device_id !== d.device_id ||
        !self ||
        !(self.targets === "*" || self.targets.includes(d.device_id))
      )
        throw Error("Untrusted endpoint");
      return trusted.head;
    }).catch((e) => {
      patch({ error: String(e) });
      throw e;
    });
  });
}
export async function refreshDirectory() {
  const epoch = ++revision;
  try {
    if (desktop()) {
      const status = await api<{
        logged_in: boolean;
        account: CloudAccount;
        identities: CloudIdentity[];
        fleet_head: FleetHead;
        members: AccountState["members"];
      }>("GET", "/api/account/status");
      if (epoch !== revision) return state;
      if (!status.logged_in) {
        clearSession();
        return state;
      }
      const [devices, requests] = await Promise.all([
        api<{ devices: CloudDevice[] }>("GET", "/api/fleet/directory"),
        api<{ requests: EnrollRequest[] }>("GET", "/api/fleet/requests"),
      ]);
      if (epoch !== revision) return state;
      const trustChanged =
        state.account?.id !== status.account.id || state.fleetHead.hash !== status.fleet_head.hash;
      patch({
        account: status.account,
        identities: status.identities,
        devices: devices.devices,
        requests: requests.requests,
        members: status.members ?? [],
        fleetHead: status.fleet_head,
        error: null,
      });
      mergeDirectory(devices.devices, trustChanged);
      return state;
    }
    const me = await api<{ account: CloudAccount; identities: CloudIdentity[] }>("GET", "/api/cp/me");
    const [devices, requests, fleet] = await Promise.all([
      api<{ devices: CloudDevice[] }>("GET", "/api/cp/devices"),
      api<{ requests: EnrollRequest[] }>("GET", "/api/cp/fleet/requests"),
      fetchFleet(me.account.id),
    ]);
    if (revision !== epoch) return state;
    if (state.account && state.account.id !== me.account.id) clearSession();
    const trustChanged = state.fleetHead.hash !== fleet.verified.head.hash;
    trusted = fleet.verified;
    platform().storage.set(fleet.key, JSON.stringify(trusted.head));
    patch({
      ...me,
      devices: devices.devices,
      requests: requests.requests,
      members: [...trusted.members.values()].map((m) => ({
        public_key: m.subject.public_key,
        device_id: m.subject.device_id,
        scopes: m.scopes,
        targets: m.targets,
      })),
      fleetHead: trusted.head,
      error: null,
    });
    if (isControlOnly() && !mock) await installTunnel(me.account.id);
    if (state.account?.id === me.account.id) mergeDirectory(devices.devices, trustChanged);
    return state;
  } catch (e) {
    if (epoch === revision) {
      clearSession();
      patch({ error: String(e) });
    }
    throw e;
  }
}
export async function submitEnrollRequest(name: string, platformName = "web") {
  const account = currentAccount(),
    id = await loadIdentity(account),
    head = state.fleetHead;
  if (desktop()) {
    await api("POST", "/api/fleet/join-phase2", { public_key: id.pub, name, platform: platformName });
    return refreshDirectory();
  }
  if (head.seq < 0) {
    const entry = await signEntry(
      {
        v: 1,
        account_id: account,
        seq: 0,
        prev_hash: "",
        op: "genesis",
        subject: { public_key: id.pub, kind: "client", label: name, platform: platformName },
        scopes: ["read", "operate"],
        targets: "*",
        policy: { require_approval: true },
        ts: Math.floor(Date.now() / 1000),
        signer: id.pub,
      },
      id.privateKey,
    );
    await api("POST", "/api/cp/fleet/log", entry);
  } else
    await api("POST", "/api/cp/fleet/requests", {
      public_key: id.pub,
      kind: "client",
      name,
      platform: platformName,
      head_seq: head.seq,
      head_hash: head.hash,
    });
  return refreshDirectory();
}
export async function issueEnrollChallenge(requestId: string) {
  if (desktop()) {
    const result = await api<{ qr_uri: string; short_code: string }>(
      "POST",
      "/api/fleet/requests/" + encodeURIComponent(requestId) + "/challenge",
      {},
    );
    return { qrUri: result.qr_uri, code: result.short_code };
  }
  const account = currentAccount(),
    approver = await loadIdentity(account);
  const request = state.requests.find((r) => r.id === requestId);
  if (
    !request ||
    request.head_seq !== state.fleetHead.seq ||
    request.head_hash !== state.fleetHead.hash ||
    !trusted?.members.get(approver.pub)?.scopes.includes("operate")
  )
    throw Error("Enrollment head or approver mismatch");
  const nonce = b64(crypto.getRandomValues(new Uint8Array(16)));
  commitments.set(requestId, { request: { ...request }, nonce });
  try {
    await api("POST", "/api/cp/fleet/requests/" + encodeURIComponent(requestId) + "/challenge", {
      challenge_nonce: nonce,
      approver_public_key: approver.pub,
    });
  } catch (e) {
    if (commitments.get(requestId)?.nonce === nonce) commitments.delete(requestId);
    throw e;
  }
  return enrollment(requestId, request.public_key, approver.pub, state.fleetHead, nonce);
}
export async function approveEnrollRequest(
  id: string,
  proof: { qrUri?: string; code?: string; scopes?: CloudScope[]; targets?: "*" | string[] },
) {
  if (desktop()) {
    if (proof.targets && proof.targets !== "*")
      throw Error("Desktop proxy does not support restricted target grants");
    await api("POST", "/api/fleet/requests/" + encodeURIComponent(id) + "/approve", {
      qr_uri: proof.qrUri,
      code: proof.code,
      scopes: proof.scopes ?? ["read"],
    });
    return refreshDirectory();
  }
  const commit = commitments.get(id),
    head = state.fleetHead;
  if (
    !commit ||
    commit.request.head_hash !== head.hash ||
    commit.request.head_seq !== head.seq ||
    commit.request.expires_at <= Date.now() / 1000
  )
    throw Error("Enrollment expired or stale");
  const r = commit.request,
    account = currentAccount(),
    a = await loadIdentity(account);
  verifyEnrollment(await enrollment(id, r.public_key, a.pub, head, commit.nonce), proof);
  const scopes = proof.scopes ?? ["read"],
    allowed = trusted?.members.get(a.pub),
    targets = proof.targets ?? allowed?.targets;
  if (
    !allowed?.scopes.includes("operate") ||
    !targets ||
    scopes.some((s) => !allowed.scopes.includes(s)) ||
    (allowed.targets !== "*" && (targets === "*" || targets.some((t) => !allowed.targets.includes(t))))
  )
    throw Error("Unauthorized grant");
  const entry = await signEntry(
    {
      v: 1,
      account_id: account,
      seq: head.seq + 1,
      prev_hash: head.hash,
      op: "add",
      subject: {
        public_key: r.public_key,
        kind: r.kind,
        device_id: r.device_id ?? undefined,
        label: r.name,
        platform: r.platform,
      },
      scopes,
      targets,
      ts: Math.floor(Date.now() / 1000),
      signer: a.pub,
    },
    a.privateKey,
  );
  await api("POST", "/api/cp/fleet/requests/" + encodeURIComponent(id) + "/resolve", {
    status: "approved",
    fleet_entry: entry,
  });
  commitments.delete(id);
  return refreshDirectory();
}
export async function denyEnrollRequest(id: string) {
  if (desktop()) {
    await api("POST", "/api/fleet/requests/" + encodeURIComponent(id) + "/deny", {});
    return refreshDirectory();
  }
  await api("POST", "/api/cp/fleet/requests/" + encodeURIComponent(id) + "/resolve", { status: "denied" });
  commitments.delete(id);
  return refreshDirectory();
}
export async function createVpsEnrollToken(scopes: CloudScope[] = ["read"], targets: "*" | string[] = "*") {
  if (desktop())
    return api<{ enroll_token: string; expires_at: number }>("POST", "/api/fleet/enroll-tokens", {
      scopes,
      targets,
    });
  const key = await loadIdentity(currentAccount());
  return api<{ enroll_token: string; expires_at: number }>("POST", "/api/cp/enroll-tokens", {
    approver_public_key: key.pub,
    scopes,
    targets,
  });
}
export async function revokeMember(pub: string) {
  if (desktop()) {
    const fp = /^[0-9a-f]{32}$/.test(pub) ? pub : await fingerprint(pub);
    await api("POST", "/api/fleet/members/" + fp + "/revoke", {});
    return refreshDirectory();
  }
  const subject = trusted?.members.get(pub)?.subject,
    account = currentAccount(),
    a = await loadIdentity(account);
  if (!subject || !trusted?.members.get(a.pub)?.scopes.includes("operate")) throw Error("Unauthorized removal");
  const head = state.fleetHead;
  const entry = await signEntry(
    {
      v: 1,
      account_id: account,
      seq: head.seq + 1,
      prev_hash: head.hash,
      op: "remove",
      subject,
      signer: a.pub,
      ts: Math.floor(Date.now() / 1000),
    },
    a.privateKey,
  );
  await api("POST", "/api/cp/fleet/log", entry);
  return refreshDirectory();
}
export async function unlinkIdentity(id: string) {
  await api("DELETE", "/api/auth/identities/" + encodeURIComponent(id));
  return refreshDirectory();
}

/** Confirmation displayed on the requesting endpoint after the approver commits a challenge. */
export async function getEnrollConfirmation(id: string) {
  const key = await loadIdentity(currentAccount());
  const localPub = desktop() ? getHostConn().info?.public_key : undefined;
  const r = state.requests.find(
    (item) => item.id === id && (item.public_key === key.pub || item.public_key === localPub),
  );
  if (
    !r ||
    !r.approver_public_key ||
    !r.challenge_nonce ||
    r.head_hash !== state.fleetHead.hash ||
    !state.members.some((m) => m.public_key === r.approver_public_key && m.scopes.includes("operate"))
  )
    throw Error("No trusted enrollment challenge");
  return enrollment(
    id,
    r.public_key,
    r.approver_public_key,
    { seq: r.head_seq, hash: r.head_hash },
    r.challenge_nonce,
  );
}
