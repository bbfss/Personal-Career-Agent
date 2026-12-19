import { useSyncExternalStore } from "react";
import {
  DOMAIN_CHALLENGE,
  DOMAIN_DENY,
  DOMAIN_ENDPOINT_RENAME,
  DOMAIN_ENDPOINT_REPORT,
  DOMAIN_LAN_GUEST_REVOKE,
  DOMAIN_REJECT_PIN,
  jcsDumps,
  type CloudAccount,
  type CloudIdentity,
  type CloudDevice,
  type CloudEndpoint,
  type ProviderInfo,
  type ProviderId,
  type EnrollRequest,
  type FleetEntryBody,
  type FleetHead,
  type FleetLogRecord,
  type CloudScope,
  type ProvidersResponse,
  type DeviceCodeLookup,
} from "./cp-types";
import { localBase, localTokenHeaders } from "./api";
import { getHostConn, mergeDirectory, setTunnelFactory, syncDirectoryPresence, syncEndpointNames } from "./devices";
import { resetScope } from "./store";
import { platform, isControlOnly, setControlOnly } from "./platform";
import { b64, deleteIdentity, fingerprint, generateKey, hex, loadIdentity, raw, readIdentity, saveIdentity, sha, sign, type Identity } from "./tunnel/crypto";
import { computePin6Tag, pin6SigParts, verifyPin6Response, enrollment, signEntry, verifyEnrollment, verifyFleet } from "./tunnel/fleet";
import { AccountRoom, type RoomTicket } from "./tunnel/room";
import { connectBestTunnel } from "./tunnel/transport";

/** 会话判定：unknown 尚未校验；ok 已登录；unauthorized 明确 401（未登录）；error 网络或 5xx（不清除既有登录态） */
export type SessionStatus = "unknown" | "ok" | "unauthorized" | "error";
export interface AccountMember {
  public_key: string;
  device_id?: string | null;
  scopes: CloudScope[];
  targets: "*" | string[];
  kind?: "device" | "client";
  label?: string;
  platform?: string;
}
export interface AccountState {
  presenceReady: boolean;
  session: SessionStatus;
  revoked: boolean;
  desktopDownloadUrl: string | null;
  requireApproval: boolean;
  pinRejected?: { requestId: string; attemptsLeft: number; seq: number } | null;
  account: CloudAccount | null;
  identities: CloudIdentity[];
  providers: ProviderInfo[];
  devices: CloudDevice[];
  endpoints: CloudEndpoint[];
  requests: EnrollRequest[];
  members: AccountMember[];
  fleetHead: FleetHead;
  error: string | null;
}
const empty: AccountState = {
  presenceReady: false,
  session: "unknown",
  revoked: false,
  desktopDownloadUrl: null,
  requireApproval: true,
  pinRejected: null,
  account: null,
  identities: [],
  providers: [],
  devices: [],
  endpoints: [],
  requests: [],
  members: [],
  fleetHead: { seq: -1, hash: "" },
  error: null,
};
let state = empty,
  sessionEpoch = 0;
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
  requestTimeoutMs?: number;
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
const cp = () => runtime.controlPlaneUrl ?? platform().origin ?? "https://serviceagent.bbfss.net";
function endpoint(path: string) {
  if (path.startsWith("/api/account/") || path.startsWith("/api/fleet/"))
    return (runtime.desktopBase ?? localBase()) + path;
  return isControlOnly()
    ? cp().replace(/\/$/, "") + path
    : (runtime.desktopBase ?? localBase()) + "/api/account/" + path.replace(/^\/api\/(?:cp|auth)\//, "");
}
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (mock) return (await mock(method, path, body)) as T;
  const hostTok = desktop() && !runtime.desktopBase ? getHostConn().token : null;
  const reqHeaders: Record<string, string> = desktop()
    ? { ...localTokenHeaders(runtime.desktopBase ?? localBase()) }
    : {};
  if (body !== undefined) reqHeaders["content-type"] = "application/json";
  if (hostTok) reqHeaders.authorization = "Bearer " + hostTok;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), runtime.requestTimeoutMs ?? 15000);
  try {
    const res = await fetch(endpoint(path), {
      method,
      signal: controller.signal,
      credentials: "include",
      redirect: "error",
      headers: reqHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    controller.signal.throwIfAborted();
    if (!res.ok)
      throw Object.assign(Error(data?.detail ?? data?.error ?? res.statusText), { status: res.status });
    return data;
  } catch (e) {
    if (controller.signal.aborted) throw Object.assign(Error("账号请求超时"), { status: 0 });
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
export async function loadProviders() {
  const result = await api<ProvidersResponse>("GET", "/api/cp/providers");
  patch({ providers: result.providers, desktopDownloadUrl: result.desktop_download_url || null });
  return result;
}
export async function sendEmailOtp(email: string, intent: "login" | "link" = "login") {
  const res = await api<{ challenge_id?: string; expires_in?: number; cooldown?: number; direct_login?: boolean }>(
    "POST",
    "/api/auth/email/send",
    {
      email,
      intent,
      client_kind: isControlOnly() ? "web" : "desktop",
    },
  );
  if (res.direct_login) {
    await refreshDirectory();
  }
  return res;
}
export async function verifyEmailOtp(email: string, challenge_id: string, code: string) {
  await api("POST", "/api/auth/email/verify", {
    email,
    challenge_id,
    code,
    client_kind: isControlOnly() ? "web" : "desktop",
  });
  return refreshDirectory();
}
export interface PushLoginSession {
  request_id: string;
  poll_token: string;
  expires_at: number;
  head_seq: number;
  head_hash: string;
  approvers_online?: number | null;
}
export interface PushLoginStatus {
  status: "pending" | "approved" | "denied" | "expired";
  expires_at: number;
  head_seq: number;
  head_hash: string;
  challenge_nonce: string | null;
  challenge_mode: "pin6" | "qr" | null;
  approver_public_key: string | null;
  verify_attempts: number;
  response_pending: boolean;
  approvers_online?: number | null;
}
const pendingPushKeys = new Map<string, Identity>();
const pendingPushKeyName = (id: string) => `pending:${id}`;
async function loadPendingPushKey(id: string): Promise<Identity | null> {
  const mem = pendingPushKeys.get(id);
  if (mem) return mem;
  const saved = await readIdentity(pendingPushKeyName(id)).catch(() => null);
  if (saved) pendingPushKeys.set(id, saved);
  return saved;
}
export async function startPushLogin(email: string, name?: string): Promise<PushLoginSession> {
  if (desktop()) {
    return api<PushLoginSession>("POST", "/api/account/push/start", { email });
  }
  const candidate = await generateKey("Ed25519");
  const res = await api<PushLoginSession>("POST", "/api/auth/push/start", {
    email,
    public_key: candidate.pub,
    kind: "client",
    name: name || detectWebLabel(),
    platform: "web",
  });
  pendingPushKeys.set(res.request_id, candidate);
  void saveIdentity(pendingPushKeyName(res.request_id), candidate).catch(() => {});
  return res;
}
export async function pollPushLogin(request_id: string, poll_token: string): Promise<PushLoginStatus> {
  const path = desktop() ? "/api/account/push/status" : "/api/auth/push/status";
  return api<PushLoginStatus>("POST", path, { request_id, poll_token });
}
export async function cancelPushLogin(
  sessionInfo: Pick<PushLoginSession, "request_id" | "poll_token">,
  options: { beacon?: boolean } = {},
): Promise<void> {
  pendingPushKeys.delete(sessionInfo.request_id);
  void deleteIdentity(pendingPushKeyName(sessionInfo.request_id)).catch(() => {});
  const payload = { request_id: sessionInfo.request_id, poll_token: sessionInfo.poll_token };
  if (options.beacon && !desktop() && !mock && typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
    try {
      navigator.sendBeacon(
        endpoint("/api/auth/push/cancel"),
        new Blob([JSON.stringify(payload)], { type: "application/json" }),
      );
      return;
    } catch {
      /* fallback below */
    }
  }
  const path = desktop() ? "/api/account/push/cancel" : "/api/auth/push/cancel";
  await api("POST", path, payload).catch(() => {});
}
export async function respondPushLogin(
  sessionInfo: Pick<PushLoginSession, "request_id" | "poll_token">,
  pin: string,
  status: PushLoginStatus,
): Promise<{ ok: boolean; attempt: number }> {
  if (!/^[0-9]{6}$/.test(pin)) throw Error("请输入 6 位数字");
  if (desktop()) {
    return api<{ ok: boolean; attempt: number }>("POST", "/api/account/push/respond", {
      request_id: sessionInfo.request_id,
      poll_token: sessionInfo.poll_token,
      pin,
    });
  }
  const candidate = await loadPendingPushKey(sessionInfo.request_id);
  if (
    !candidate ||
    !status.challenge_nonce ||
    !status.approver_public_key ||
    status.challenge_mode !== "pin6"
  ) {
    throw Error("No trusted enrollment challenge");
  }
  const attempt = (status.verify_attempts ?? 0) + 1;
  const tag = await computePin6Tag(
    sessionInfo.request_id,
    candidate.pub,
    status.approver_public_key,
    { seq: status.head_seq, hash: status.head_hash },
    status.challenge_nonce,
    pin,
  );
  return api<{ ok: boolean; attempt: number }>("POST", "/api/auth/push/respond", {
    request_id: sessionInfo.request_id,
    poll_token: sessionInfo.poll_token,
    pin_tag: b64(tag),
    attempt,
    sig: await sign(candidate.privateKey, ...pin6SigParts(sessionInfo.request_id, status.challenge_nonce, attempt, tag)),
  });
}
export async function claimPushLogin(sessionInfo: Pick<PushLoginSession, "request_id" | "poll_token">) {
  if (desktop()) {
    await api("POST", "/api/account/push/claim", {
      request_id: sessionInfo.request_id,
      poll_token: sessionInfo.poll_token,
    });
    return refreshDirectory();
  }
  const candidate = await loadPendingPushKey(sessionInfo.request_id);
  if (!candidate) throw Error("INVALID_PUSH_SESSION");
  const sig = await sign(candidate.privateKey, `pca-push-claim-v1:${sessionInfo.request_id}`);
  const res = await api<{ ok: boolean; account: CloudAccount }>("POST", "/api/auth/push/claim", {
    request_id: sessionInfo.request_id,
    poll_token: sessionInfo.poll_token,
    sig,
  });
  await saveIdentity(res.account.id, candidate);
  pendingPushKeys.delete(sessionInfo.request_id);
  void deleteIdentity(pendingPushKeyName(sessionInfo.request_id)).catch(() => {});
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
/** 无界面服务器的设备码：规范化为 8 位大写字母数字 */
export const normalizeUserCode = (raw: string) => raw.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 8);
/** 批准前展示被批准的服务器；未知或过期为 404 INVALID_CODE */
export const lookupDeviceCode = (user_code: string) =>
  api<DeviceCodeLookup>("GET", "/api/auth/device/lookup?user_code=" + encodeURIComponent(normalizeUserCode(user_code)));
const isUnauthorized = (e: unknown) => (e as { status?: number } | null)?.status === 401;
let currentTabId: string | undefined;
const enrollmentTab = () => currentTabId ??= crypto.randomUUID();
let room: AccountRoom | undefined, trusted: Awaited<ReturnType<typeof verifyFleet>> | undefined;
let reportedSelfFor: string | undefined;
const liveTabsByKey = new Map<string, Set<string>>();
const presenceHintsByFp = new Map<string, CloudDevice["route_hints"]>();
const commitments = new Map<string, { request: EnrollRequest; nonce: string }>();
const pinChallenges = new Map<string, { request: EnrollRequest; pin: string; nonce: string; scopes: CloudScope[] }>();
const resolving = new Set<string>();
export function recordPinRejected(requestId: string, attemptsLeft: number) {
  patch({ pinRejected: { requestId, attemptsLeft, seq: (state.pinRejected?.seq ?? 0) + 1 } });
}
function clearSession() {
  if (state.account) resetScope();
  currentTabId = undefined;
  reportedSelfFor = undefined;
  liveTabsByKey.clear();
  presenceHintsByFp.clear();
  pinChallenges.clear();
  pendingPushKeys.clear();
  sessionEpoch++;
  commitments.clear();
  room?.close();
  room = undefined;
  trusted = undefined;
  setTunnelFactory();
  mergeDirectory([]);
  patch({ ...empty, providers: state.providers, desktopDownloadUrl: state.desktopDownloadUrl });
}
/** 会话已失效时服务端返回 401，同样视为已退出 */
export async function logout() {
  try {
    await api("POST", "/api/auth/logout", {});
  } catch (e) {
    if (!isUnauthorized(e)) throw e;
  }
  clearSession();
  patch({ session: "unauthorized" });
}
function currentAccount() {
  if (!state.account) throw Error("Login required");
  return state.account.id;
}
async function fetchFleet(account: string) {
  const base = trusted?.account === account && trusted.head.seq >= 0 ? trusted : undefined;
  const key = "pca.fleet.head." + account;
  async function read(since: number) {
    return api<{ entries: (FleetEntryBody | FleetLogRecord)[]; head_seq: number; head_hash: string }>(
      "GET", "/api/cp/fleet/log?since=" + since,
    );
  }
  async function verify(result: Awaited<ReturnType<typeof read>>, incremental: boolean) {
    const stored = platform().storage.get(key);
    const pin: FleetHead | undefined = stored ? JSON.parse(stored) : undefined;
    const entries = result.entries.map(e => "entry" in e ? e.entry : e);
    if (incremental && base && !entries.length && result.head_seq === base.head.seq &&
        result.head_hash === base.head.hash && (!pin || pin.seq < 0 || base.hashes[pin.seq] === pin.hash)) return base;
    const verified = await verifyFleet(account, entries, pin, incremental && entries[0]?.seq !== 0 ? base : undefined);
    if (base && verified.hashes[base.head.seq] !== base.head.hash) throw Error("Fleet fork");
    if (verified.head.seq !== result.head_seq || verified.head.hash !== result.head_hash) throw Error("Fleet head mismatch");
    return verified;
  }
  if (base) {
    const result = await read(base.head.seq);
    try {
      return { verified: await verify(result, true), key };
    } catch {
      // Retry an inconsistent delta against the full signed history and the same pin.
    }
  }
  return { verified: await verify(await read(-1), false), key };
}
function applyRoomPresenceToEndpoints(endpoints: CloudEndpoint[], devices: CloudDevice[]): CloudEndpoint[] {
  const hostOnlineByDeviceId = new Map<string, boolean>();
  for (const d of devices) {
    hostOnlineByDeviceId.set(d.device_id, d.online);
  }
  const updated = endpoints.map((ep) => {
    if (ep.kind === "lan_guest" || ep.role === "lan_guest") return ep;
    const count = liveTabsByKey.get(ep.key_fp)?.size ?? 0;
    const online = count > 0;
    if (ep.device_id) hostOnlineByDeviceId.set(ep.device_id, online);
    return {
      ...ep,
      online,
      connections: count,
      status: online ? ("online" as const) : ep.status === "signed_out" ? ("signed_out" as const) : ("offline" as const),
    };
  });
  return updated.map((ep) => {
    if (ep.kind !== "lan_guest" && ep.role !== "lan_guest") return ep;
    if (!ep.host_device_id || !hostOnlineByDeviceId.has(ep.host_device_id)) return ep;
    const guestOnline = hostOnlineByDeviceId.get(ep.host_device_id)!;
    return {
      ...ep,
      online: guestOnline,
      connections: guestOnline ? 1 : 0,
      status: guestOnline ? ("online" as const) : ("offline" as const),
    };
  });
}

async function installTunnel(account: string, epoch: number) {
  const id = await loadIdentity(account),
    tabId = enrollmentTab(),
    roomFp = hex((await sha("pca-tab:", raw(id.pub, 32), tabId)).slice(0, 16));
  if (epoch !== sessionEpoch || state.account?.id !== account) return;
  if (trusted?.members.has(id.pub) && reportedSelfFor !== `${account}:${id.pub}`) {
    reportedSelfFor = `${account}:${id.pub}`;
    void reportSelfEndpoint(detectWebLabel(), "web").catch(() => {
      if (reportedSelfFor === `${account}:${id.pub}`) reportedSelfFor = undefined;
    });
  }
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
      if (epoch !== sessionEpoch) return;
      const msg = (event as CustomEvent).detail;
      if (event.type === "presence.snapshot") {
        liveTabsByKey.clear();
        presenceHintsByFp.clear();
        const eps = (msg.endpoints ?? []) as { fp: string; key_fp?: string; route_hints?: CloudDevice["route_hints"] }[];
        for (const e of eps) {
          const kfp = e.key_fp ?? e.fp;
          let tabs = liveTabsByKey.get(kfp);
          if (!tabs) {
            tabs = new Set();
            liveTabsByKey.set(kfp, tabs);
          }
          tabs.add(e.fp);
          if (Array.isArray(e.route_hints)) presenceHintsByFp.set(kfp, e.route_hints);
        }
      } else {
        const keyFp: string = msg.key_fp ?? msg.fp;
        if (msg.online) {
          let tabs = liveTabsByKey.get(keyFp);
          if (!tabs) {
            tabs = new Set();
            liveTabsByKey.set(keyFp, tabs);
          }
          tabs.add(msg.fp);
          if (Array.isArray(msg.route_hints)) presenceHintsByFp.set(keyFp, msg.route_hints);
        } else {
          const tabs = liveTabsByKey.get(keyFp);
          if (tabs) {
            tabs.delete(msg.fp);
            if (tabs.size === 0) {
              liveTabsByKey.delete(keyFp);
              presenceHintsByFp.delete(keyFp);
            }
          }
        }
      }
      const devices = state.devices.map((d) => ({
        ...d,
        online: (liveTabsByKey.get(d.endpoint_fp)?.size ?? 0) > 0,
        route_hints: presenceHintsByFp.get(d.endpoint_fp) ?? d.route_hints,
      }));
      const endpoints = applyRoomPresenceToEndpoints(state.endpoints, devices);
      patch({ devices, endpoints, presenceReady: event.type === "presence.snapshot" || state.presenceReady });
      syncDirectoryPresence(liveTabsByKey.keys());
    };
    room.addEventListener("disconnect", () => {
      if (epoch === sessionEpoch) {
        liveTabsByKey.clear();
        patch({ presenceReady: false });
      }
    });
    room.addEventListener("presence.snapshot", updatePresence);
    room.addEventListener("presence.update", updatePresence);
    const refresh = () => {
      if (epoch === sessionEpoch) void refreshDirectory().catch(() => {});
    };
    for (const type of [
      "fleet.updated",
      "fleet.endpoint_updated",
      "fleet.lan_guest_revoked",
      "fleet.enroll_response",
      "fleet.enroll_request",
      "fleet.enroll_challenge",
      "fleet.enroll_resolved",
    ])
      room.addEventListener(type, refresh);
    room.addEventListener("evicted", () => {
      if (state.account?.id !== account) return;
      clearSession();
      patch({ session: "unauthorized", revoked: true, error: "此设备已被移出账号" });
    });
    room.addEventListener("fleet.enroll_resolved", (event) => {
      const {request_id, reason} = (event as CustomEvent).detail;
      if (reason === "TOO_MANY_ATTEMPTS") recordPinRejected(request_id, 0);
    });
    room.addEventListener("fleet.enroll_pin_rejected", (event) => {
      const {request_id, attempts_left} = (event as CustomEvent).detail;
      recordPinRejected(request_id, attempts_left);
      refresh();
    });
    void room.connect().catch((e) => {
      if (epoch === sessionEpoch) patch({ error: String(e) });
    });
    // 媒体 Service Worker 由工作台挂载时注册（prepareMedia），认证门内不注册
  }
  const connection = room;
  setTunnelFactory(async (d) => {
    const snapshot = trusted;
    if (!snapshot) throw Error("Fleet unavailable");
    const to = await fingerprint(d.public_key);
    if (to !== d.endpoint_fp) throw Error("Directory identity mismatch");
    return connectBestTunnel(
      connection,
      to,
      account,
      d.device_id,
      id,
      snapshot.head,
      async (pub, peerHead) => {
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
      },
      presenceHintsByFp.get(d.endpoint_fp) ?? d.route_hints ?? [],
      { pageOrigin: platform().origin },
    ).catch((e) => {
      if (epoch === sessionEpoch) patch({ error: String(e) });
      throw e;
    });
  });
}
let refreshFlight: { epoch: number; queued: boolean; promise: Promise<AccountState> } | undefined;
export function refreshDirectory({ followUp = true } = {}) {
  const epoch = sessionEpoch;
  if (refreshFlight?.epoch === epoch) {
    if (followUp) refreshFlight.queued = true;
    return refreshFlight.promise;
  }
  const flight: { epoch: number; queued: boolean; promise: Promise<AccountState> } = {
    epoch,
    queued: false,
    promise: Promise.resolve(state),
  };
  refreshFlight = flight;
  flight.promise = run();
  return flight.promise;
  async function run(): Promise<AccountState> {
    try {
      while (true) {
        try {
          await refreshOnce(flight.epoch);
        } catch (err) {
          if (flight.epoch === sessionEpoch && flight.queued) {
            flight.queued = false;
            continue;
          }
          throw err;
        }
        if (flight.epoch !== sessionEpoch || !flight.queued) return state;
        flight.queued = false;
      }
    } finally {
      if (refreshFlight === flight) refreshFlight = undefined;
    }
  }
}
function switchSession() {
  const flight = refreshFlight;
  clearSession();
  if (flight) {
    flight.epoch = sessionEpoch;
    flight.queued = false;
  }
  return sessionEpoch;
}
async function refreshOnce(epoch: number) {
  try {
    if (desktop()) {
      const hostTok = !runtime.desktopBase ? getHostConn().token : null;
      if (hostTok) {
        // 升级版临时局域网访客：通过宿主节点代理同步全账号设备目录与实时在线状态（即使本机断外网也能看到所有设备）
        const [devicesRes, endpointsRes] = await Promise.all([
          api<{ devices: CloudDevice[] }>("GET", "/api/fleet/directory").catch(() => null),
          api<{ endpoints: CloudEndpoint[] }>("GET", "/api/fleet/endpoints").catch(() => null),
        ]);
        if (epoch !== sessionEpoch) return state;
        const devs = devicesRes?.devices ?? [];
        const eps = endpointsRes?.endpoints ?? [];
        patch({
          devices: devs,
          endpoints: eps,
          session: "unauthorized",
          revoked: false,
          error: null,
        });
        mergeDirectory(devs, false);
        if (eps.length) syncEndpointNames(eps);
        return state;
      }
      const status = await api<{
        logged_in: boolean;
        revoked?: boolean;
        require_approval?: boolean;
        account: CloudAccount;
        identities: CloudIdentity[];
        fleet_head: FleetHead;
        members: AccountState["members"];
      }>("GET", "/api/account/status");
      if (epoch !== sessionEpoch) return state;
      if (!status.logged_in) {
        clearSession();
        patch({
          session: "unauthorized",
          revoked: Boolean(status.revoked),
          error: status.revoked ? "此设备已被移出账号" : null,
        });
        return state;
      }
      const [devices, requests, endpointsRes] = await Promise.all([
        api<{ devices: CloudDevice[] }>("GET", "/api/fleet/directory"),
        api<{ requests: EnrollRequest[] }>("GET", "/api/fleet/requests"),
        api<{ endpoints: CloudEndpoint[] }>("GET", "/api/fleet/endpoints").catch(() => null),
      ]);
      if (epoch !== sessionEpoch) return state;
      const sameAccount = state.account?.id === status.account.id;
      const trustChanged = !sameAccount || state.fleetHead.hash !== status.fleet_head.hash;
      const endpoints = endpointsRes?.endpoints ?? (sameAccount ? state.endpoints : []);
      if (state.account && !sameAccount) epoch = switchSession();
      patch({
        account: status.account,
        revoked: false,
        requireApproval: status.require_approval ?? true,
        identities: status.identities,
        devices: devices.devices,
        endpoints,
        requests: requests.requests,
        members: status.members ?? [],
        fleetHead: status.fleet_head,
        session: "ok",
        error: null,
      });
      mergeDirectory(devices.devices, trustChanged);
      if (endpointsRes?.endpoints) syncEndpointNames(endpointsRes.endpoints);
      return state;
    }
    const previousAccount = state.account?.id;
    const meRequest = api<{ account: CloudAccount; identities: CloudIdentity[] }>("GET", "/api/cp/me");
    const directory = (account: string) => Promise.all([
      api<{ devices: CloudDevice[] }>("GET", "/api/cp/devices"),
      api<{ requests: EnrollRequest[] }>("GET", "/api/cp/fleet/requests"),
      fetchFleet(account),
      api<{ endpoints: CloudEndpoint[] }>("GET", "/api/cp/endpoints").catch(() => null),
    ]);
    const early = previousAccount ? directory(previousAccount) : undefined;
    // The old account's fleet may fail verification while /me reports an account switch.
    void early?.catch(() => {});
    const me = await meRequest;
    if (epoch !== sessionEpoch) return state;
    if (previousAccount && previousAccount !== me.account.id) {
      epoch = switchSession();
    }
    const [devices, requests, fleet, endpointsRes] = await (early && previousAccount === me.account.id ? early : directory(me.account.id));
    if (epoch !== sessionEpoch) return state;
    const trustChanged = state.fleetHead.hash !== fleet.verified.head.hash;
    trusted = fleet.verified;
    platform().storage.set(fleet.key, JSON.stringify(trusted.head));
    const nextDevices = room?.hasPresence
      ? devices.devices.map(d => ({ ...d, online: (liveTabsByKey.get(d.endpoint_fp)?.size ?? 0) > 0 || room!.isPeerOnline(d.endpoint_fp) }))
      : devices.devices;
    const endpoints = room?.hasPresence
      ? applyRoomPresenceToEndpoints(endpointsRes?.endpoints ?? [], nextDevices)
      : (endpointsRes?.endpoints ?? []);
    patch({
      ...me,
      requireApproval: trusted.policy.require_approval,
      devices: nextDevices,
      endpoints,
      requests: requests.requests,
      members: [...trusted.members.values()].map((m) => ({
        public_key: m.subject.public_key,
        device_id: m.subject.device_id,
        scopes: m.scopes,
        targets: m.targets,
        kind: m.subject.kind,
        label: m.subject.label,
        platform: m.subject.platform,
      })),
      fleetHead: trusted.head,
      session: "ok",
      error: null,
    });
    await processEnrollments(requests.requests).catch((error) => {
      if (epoch === sessionEpoch) patch({ error: String(error) });
    });
    if (epoch !== sessionEpoch) return state;
    if (isControlOnly() && !mock) await installTunnel(me.account.id, epoch);
    if (epoch === sessionEpoch) {
      mergeDirectory(nextDevices, trustChanged);
      if (endpointsRes?.endpoints) syncEndpointNames(endpointsRes.endpoints);
    }
    return state;
  } catch (e) {
    if (epoch !== sessionEpoch) return state;
    // 只有 401 代表未登录；网络抖动或 5xx 保留已有登录态，由调用方稍后重试
    if (isUnauthorized(e)) {
      clearSession();
      patch({ session: "unauthorized", error: String(e) });
    } else patch({ session: "error", error: String(e) });
    throw e;
  }
}
export async function submitEnrollRequest(name: string, platformName = "web") {
  if (desktop()) {
    await api("POST", "/api/fleet/join-phase2", {name, platform: platformName});
    return refreshDirectory();
  }
  const account = currentAccount(), id = await loadIdentity(account), head = state.fleetHead;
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
        policy: { require_approval: false },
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
      tab_id: enrollmentTab(),
      name,
      platform: platformName,
      head_seq: head.seq,
      head_hash: head.hash,
      supports_pin6: true,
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
  const approver_sig = await sign(approver.privateKey, `${DOMAIN_CHALLENGE}${requestId}:qr:${nonce}`);
  commitments.set(requestId, { request: { ...request, account_id: account }, nonce });
  try {
    await api("POST", "/api/cp/fleet/requests/" + encodeURIComponent(requestId) + "/challenge", {
      challenge_nonce: nonce,
      approver_public_key: approver.pub,
      approver_sig,
      mode: "qr",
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
  await resolveGrant(r, proof.scopes ?? ["read"], proof.targets);
  commitments.delete(id);
  return refreshDirectory();
}
async function resolveGrant(r: EnrollRequest, scopes: CloudScope[], requestedTargets?: "*" | string[]) {
  const account = currentAccount(), a = await loadIdentity(account), head = state.fleetHead;
  if (account !== r.account_id || head.seq !== r.head_seq || head.hash !== r.head_hash ||
      r.expires_at <= Date.now() / 1000) throw Error("Enrollment expired or stale");
  const allowed = trusted?.members.get(a.pub),
    targets = requestedTargets ?? allowed?.targets;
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
  await api("POST", "/api/cp/fleet/requests/" + encodeURIComponent(r.id) + "/resolve", {
    status: "approved",
    fleet_entry: entry,
  });
}
export async function setRequireApproval(enabled: boolean) {
  if (desktop()) {
    await api("POST", "/api/fleet/policy", { require_approval: enabled });
  } else {
    const account = currentAccount(),
      a = await loadIdentity(account),
      head = state.fleetHead;
    const grant = trusted?.members.get(a.pub);
    if (!grant?.scopes.includes("operate") || grant.targets !== "*") throw Error("Unauthorized grant");
    const entry = await signEntry(
      {
        v: 1,
        account_id: account,
        seq: head.seq + 1,
        prev_hash: head.hash,
        op: "set-policy",
        policy: { require_approval: enabled },
        signer: a.pub,
        ts: Math.floor(Date.now() / 1000),
      },
      a.privateKey,
    );
    await api("POST", "/api/cp/fleet/log", entry);
  }
  return refreshDirectory();
}
export async function resumeEnrollPinChallenge(
  id: string,
): Promise<{ pin: string; scopes: CloudScope[]; expires_at: number } | null> {
  if (desktop()) {
    try {
      return await api<{ pin: string; scopes: CloudScope[]; expires_at: number }>(
        "POST",
        "/api/fleet/requests/" + encodeURIComponent(id) + "/pin-challenge",
        { resume: true },
      );
    } catch (e) {
      if ((e as { status?: number }).status === 404) return null;
      throw e;
    }
  }
  const ch = pinChallenges.get(id);
  const request = state.requests.find((r) => r.id === id);
  if (!ch || !request || request.challenge_nonce !== ch.nonce) return null;
  return { pin: ch.pin, scopes: ch.scopes, expires_at: request.expires_at };
}
export async function issueEnrollPinChallenge(id: string, scopes: CloudScope[]) {
  if (desktop()) {
    const result = await api<{ pin: string; scopes?: CloudScope[]; expires_at: number }>(
      "POST",
      "/api/fleet/requests/" + encodeURIComponent(id) + "/pin-challenge",
      { scopes },
    );
    void refreshDirectory().catch(() => {});
    return result;
  }
  const a = await loadIdentity(currentAccount()),
    grant = trusted?.members.get(a.pub);
  const request = state.requests.find((r) => r.id === id);
  if (
    !grant?.scopes.includes("operate") ||
    grant.targets !== "*" ||
    !scopes.includes("read") ||
    scopes.some((s) => !grant.scopes.includes(s))
  )
    throw Error("Unauthorized grant");
  if (!request || request.head_hash !== state.fleetHead.hash || request.head_seq !== state.fleetHead.seq)
    throw Error("Enrollment head or approver mismatch");
  const previous = pinChallenges.get(id);
  if (previous) {
    if (String(previous.scopes) !== String(scopes)) throw Error("权限已锁定，请使用原先选择的权限");
    return { pin: previous.pin, scopes: previous.scopes, expires_at: request.expires_at };
  }
  const nonce = b64(crypto.getRandomValues(new Uint8Array(16)));
  let value: number;
  do {
    value = crypto.getRandomValues(new Uint32Array(1))[0];
  } while (value >= 4294000000);
  const pin = String(value % 1000000).padStart(6, "0");
  const approver_sig = await sign(a.privateKey, `${DOMAIN_CHALLENGE}${id}:pin6:${nonce}`);
  await api("POST", "/api/cp/fleet/requests/" + encodeURIComponent(id) + "/challenge", {
    challenge_nonce: nonce,
    approver_public_key: a.pub,
    approver_sig,
    mode: "pin6",
  });
  pinChallenges.set(id, { request: { ...request }, pin, nonce, scopes });
  void refreshDirectory().catch(() => {});
  return { pin, scopes, expires_at: request.expires_at };
}
export async function submitEnrollPin(id: string, pin: string) {
  if (!/^[0-9]{6}$/.test(pin)) throw Error("请输入 6 位数字");
  if (desktop())
    return api<{ attempt: number }>(
      "POST",
      "/api/fleet/requests/" + encodeURIComponent(id) + "/respond-pin",
      { pin },
    );
  const n = await loadIdentity(currentAccount()),
    r = state.requests.find((r) => r.id === id);
  if (
    !r ||
    n.pub !== r.public_key ||
    !r.approver_public_key ||
    !r.challenge_nonce ||
    r.head_hash !== state.fleetHead.hash ||
    r.head_seq !== state.fleetHead.seq ||
    !trusted?.members.get(r.approver_public_key)?.scopes.includes("operate")
  )
    throw Error("No trusted enrollment challenge");
  const attempt = (r.verify_attempts ?? 0) + 1;
  const tag = await computePin6Tag(id, n.pub, r.approver_public_key, state.fleetHead, r.challenge_nonce, pin);
  return api<{ attempt: number }>("POST", "/api/cp/fleet/requests/" + encodeURIComponent(id) + "/respond", {
    pin_tag: b64(tag),
    attempt,
    sig: await sign(n.privateKey, ...pin6SigParts(id, r.challenge_nonce, attempt, tag)),
  });
}
async function processEnrollments(rows: EnrollRequest[]) {
  for (const id of pinChallenges.keys()) if (!rows.some((r) => r.id === id)) pinChallenges.delete(id);
  if (!rows.length || (state.requireApproval && !pinChallenges.size)) return;
  const a = await loadIdentity(currentAccount()),
    grant = trusted?.members.get(a.pub);
  if (!grant?.scopes.includes("operate") || grant.targets !== "*") return;
  for (const r of rows) {
    if (
      resolving.has(r.id) ||
      trusted?.members.has(r.public_key) ||
      r.head_hash !== state.fleetHead.hash ||
      r.head_seq !== state.fleetHead.seq
    )
      continue;
    const ch = pinChallenges.get(r.id);
    resolving.add(r.id);
    try {
      if (ch && r.response_proof && r.challenge_nonce === ch.nonce && r.approver_public_key === a.pub) {
        if (
          await verifyPin6Response(
            r.id,
            ch.request.public_key,
            a.pub,
            state.fleetHead,
            ch.nonce,
            ch.pin,
            r.response_proof,
          )
        ) {
          await resolveGrant(ch.request, ch.scopes, "*");
          pinChallenges.delete(r.id);
        } else {
          const approver_sig = await sign(
            a.privateKey,
            `${DOMAIN_REJECT_PIN}${r.id}:${r.response_proof.attempt}`,
          );
          await api("POST", "/api/cp/fleet/requests/" + encodeURIComponent(r.id) + "/reject-pin", {
            approver_public_key: a.pub,
            approver_sig,
            attempt: r.response_proof.attempt,
          });
        }
      } else if (
        !state.requireApproval &&
        r.auto_eligible === true &&
        grant.scopes.includes("read") &&
        !r.approver_public_key &&
        !r.join_mac
      ) {
        await resolveGrant(r, ["read", "operate"], "*");
      }
    } catch (e) {
      if ((e as { status?: number }).status !== 409) throw e;
    } finally {
      resolving.delete(r.id);
    }
  }
}
export async function denyEnrollRequest(id: string) {
  if (desktop()) {
    await api("POST", "/api/fleet/requests/" + encodeURIComponent(id) + "/deny", {});
    return refreshDirectory();
  }
  const a = await loadIdentity(currentAccount());
  if (!trusted?.members.get(a.pub)?.scopes.includes("operate")) throw Error("Unauthorized grant");
  const approver_sig = await sign(a.privateKey, `${DOMAIN_DENY}${id}`);
  await api("POST", "/api/cp/fleet/requests/" + encodeURIComponent(id) + "/resolve", {
    status: "denied",
    approver_public_key: a.pub,
    approver_sig,
  });
  commitments.delete(id);
  pinChallenges.delete(id);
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
export async function revokeLanGuest(
  hostDeviceId: string,
  sessionId: string,
): Promise<{ delivery: "pushed" | "queued" }> {
  if (desktop()) {
    const res = await api<{ ok?: boolean; delivery?: "pushed" | "queued" }>(
      "POST",
      "/api/fleet/lan-guests/" + encodeURIComponent(hostDeviceId) + "/" + encodeURIComponent(sessionId) + "/revoke",
      {},
    );
    await refreshDirectory();
    return { delivery: res?.delivery ?? "pushed" };
  }
  const account = currentAccount();
  const a = await loadIdentity(account);
  if (!trusted?.members.get(a.pub)?.scopes.includes("operate") || trusted.members.get(a.pub)?.targets !== "*") {
    throw Error("Unauthorized removal");
  }
  const ts = Math.floor(Date.now() / 1000);
  const sig = await sign(
    a.privateKey,
    DOMAIN_LAN_GUEST_REVOKE + jcsDumps({ account_id: account, host_device_id: hostDeviceId, session_id: sessionId, ts }),
  );
  const res = await api<{ ok?: boolean; delivery?: "pushed" | "queued" }>(
    "POST",
    "/api/cp/lan-guests/" + encodeURIComponent(hostDeviceId) + "/" + encodeURIComponent(sessionId) + "/revoke",
    { signer: a.pub, ts, sig },
  );
  await refreshDirectory();
  return { delivery: res?.delivery ?? "queued" };
}
const BIDI_AND_CTRL = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
export function sanitizeEndpointName(raw: string): string {
  return raw.normalize("NFC").replace(BIDI_AND_CTRL, "").trim().slice(0, 40).trim();
}
function detectWebLabel(): string {
  if (typeof navigator === "undefined") return "浏览器";
  const ua = navigator.userAgent || "";
  const isIpad = /iPad/.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints ?? 0) > 1);
  const os = /iPhone/.test(ua)
    ? "iPhone"
    : isIpad
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Mac OS X/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows"
            : /Linux/.test(ua)
              ? "Linux"
              : "设备";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "浏览器";
  return `${os} · ${browser}`;
}

export async function reportSelfEndpoint(reportedName: string, platformName = "web") {
  if (desktop() || mock) return;
  const account = currentAccount();
  const id = await loadIdentity(account);
  const fp = await fingerprint(id.pub);
  const clean = sanitizeEndpointName(reportedName);
  if (!clean) return;
  const ts = Math.floor(Date.now() / 1000);
  const sig = await sign(
    id.privateKey,
    DOMAIN_ENDPOINT_REPORT + jcsDumps({ account_id: account, fp, platform: platformName, reported_name: clean, ts }),
  );
  await api("PUT", "/api/cp/endpoints/" + encodeURIComponent(fp) + "/report", {
    public_key: id.pub,
    reported_name: clean,
    platform: platformName,
    ts,
    sig,
  });
}

export async function renameEndpoint(fp: string, customName: string, baseRev: number) {
  const trimmed = customName.trim();
  const normalized = trimmed ? sanitizeEndpointName(trimmed) : "";
  if (trimmed && !normalized) throw Error("INVALID_NAME");
  let res: { ok: boolean; key_fp: string; custom_name: string | null; name_rev: number; name: string };
  if (desktop()) {
    res = await api("PATCH", "/api/fleet/endpoints/" + encodeURIComponent(fp) + "/name", {
      custom_name: normalized,
      base_rev: baseRev,
    });
  } else {
    const account = currentAccount();
    const id = await loadIdentity(account);
    const ts = Math.floor(Date.now() / 1000);
    const sig = await sign(
      id.privateKey,
      DOMAIN_ENDPOINT_RENAME + jcsDumps({ account_id: account, base_rev: baseRev, custom_name: normalized, fp, ts }),
    );
    res = await api("PATCH", "/api/cp/endpoints/" + encodeURIComponent(fp) + "/name", {
      custom_name: normalized,
      base_rev: baseRev,
      signer: id.pub,
      ts,
      sig,
    });
  }
  const endpoints = state.endpoints.map((ep) =>
    ep.key_fp === fp ? { ...ep, name: res.name, custom_name: res.custom_name, name_rev: res.name_rev } : ep,
  );
  const devices = state.devices.map((d) => (d.endpoint_fp === fp ? { ...d, name: res.name } : d));
  patch({ endpoints, devices });
  syncEndpointNames(endpoints);
  void refreshDirectory().catch(() => {});
  return res;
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
