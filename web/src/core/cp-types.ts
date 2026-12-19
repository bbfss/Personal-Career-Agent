// Phase 3 frozen protocol constants, shared types, JCS serializer, and framing helpers.
// Must match core/p3_types.py and docs/sync-phase3-protocol.md byte-for-byte.

export const PROTOCOL_VERSION = 1;
export const SUITE_ID = "PCA3-SIGMA-AES256GCM-V1" as const;

export const DOMAIN_FLEET_SIGN = "pca-fleet-v1:";
export const DOMAIN_ENROLL = "pca-enroll-v1";
export const DOMAIN_CHALLENGE = "pca-challenge-v1:";
export const DOMAIN_REJECT_PIN = "pca-reject-pin-v1:";
export const DOMAIN_DENY = "pca-deny-v1:";
export const DOMAIN_VPS_JOIN = "pca-vps-join-v1";
export const DOMAIN_REGISTER = "pca-register-v1:";
export const DOMAIN_DEVICE_POLL = "pca-device-poll-v1:";
export const DOMAIN_ENDPOINT_REPORT = "pca-endpoint-report-v1:";
export const DOMAIN_ENDPOINT_RENAME = "pca-endpoint-rename-v1:";
export const DOMAIN_REMOVAL_PROOF = "pca-removal-proof-v1:";
export const DOMAIN_SESSION_REVOKE = "pca-session-revoke-v1:";
export const DOMAIN_LAN_GUEST_SYNC = "pca-lan-guest-sync-v1:";
export const DOMAIN_LAN_GUEST_REVOKE = "pca-lan-guest-revoke-v1:";
export const DOMAIN_HS_C1 = "pca-hs-v1:c1:";
export const DOMAIN_HS_S1 = "pca-hs-v1:s1:";
export const DOMAIN_HS_C2 = "pca-hs-v1:c2:";
export const DOMAIN_HS_DONE = "pca-hs-v1:done:";
export const DOMAIN_SIGMA_RESP = "pca-sigma-v1:resp:";
export const DOMAIN_SIGMA_INIT = "pca-sigma-v1:init:";

export const HKDF_INFO_HS_K_S2C = "pca-hs-v1:k_s2c";
export const HKDF_INFO_HS_IV_S2C = "pca-hs-v1:iv_s2c";
export const HKDF_INFO_HS_K_C2S = "pca-hs-v1:k_c2s";
export const HKDF_INFO_HS_IV_C2S = "pca-hs-v1:iv_c2s";
export const HKDF_INFO_APP_K_C2S = "pca-app-v1:k_c2s";
export const HKDF_INFO_APP_P_C2S = "pca-app-v1:p_c2s";
export const HKDF_INFO_APP_K_S2C = "pca-app-v1:k_s2c";
export const HKDF_INFO_APP_P_S2C = "pca-app-v1:p_s2c";

export const RECORD_DIR_C2S = 0;
export const RECORD_DIR_S2C = 1;
export const RECORD_MAX_FRAMES = 1 << 20;
export const RECORD_MAX_AGE_SEC = 3600;
export const RECORD_HEADER_SIZE = 14; // u8 ver + u8 dir + u64be seq + u32be ct_len

export const MUX_HEADER_SIZE = 9; // u8 type + u32be stream_id + u32be len
export const MUX_MAX_DATA_CHUNK = 16384;
export const MUX_INIT_STREAM_WINDOW = 65536;
export const MUX_INIT_CONN_WINDOW = 1048576;
export const MUX_MAX_STREAMS = 16;

export const MUX_OPEN = 1;
export const MUX_DATA = 2;
export const MUX_END = 3;
export const MUX_HEADERS = 4;
export const MUX_WINDOW = 5;
export const MUX_CANCEL = 6;
export const MUX_RESET = 7;
export const MUX_PING = 8;
export const MUX_PONG = 9;

export const ROOM_BIN_HANDSHAKE = 1;
export const ROOM_BIN_RECORD = 2;
export const ROOM_ENVELOPE_HEADER_SIZE = 33;
export const ROOM_MAX_FRAME_BYTES = 1048576;

export const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export type ProviderId = "wechat" | "qq" | "google" | "email";
export type EndpointKind = "device" | "client";
export type FleetOp = "genesis" | "add" | "remove" | "set-policy";
export type CloudScope = "read" | "operate";

export interface ProviderInfo {
  id: ProviderId;
  enabled: boolean;
  mode: "oauth" | "otp";
}

export interface ProvidersResponse {
  providers: ProviderInfo[];
  control_plane_url: string;
  /** 服务端配置了 DESKTOP_DOWNLOAD_URL 时才有 */
  desktop_download_url?: string;
}

/** GET /api/auth/device/lookup：待批准的无界面服务器登录 */
export interface DeviceCodeLookup {
  user_code: string;
  device_name: string;
  platform: string;
  created_at: number;
  expires_at: number;
  status: "pending";
}

export interface CloudAccount {
  id: string;
  display_name: string;
  contact_email: string | null;
  avatar?: string | null;
  /** 是否允许新设备通过已登录设备远程确认登录（默认 true） */
  push_login_enabled?: boolean;
  created_at: number;
}

export interface CloudIdentity {
  id: string;
  provider: ProviderId;
  subject_masked: string;
  email: string | null;
  created_at: number;
}

export interface RouteHint {
  kind: "lan" | "tailscale" | "direct";
  url: string;
}

export interface CloudDevice {
  device_id: string;
  public_key: string;
  endpoint_fp: string;
  kind: EndpointKind;
  name: string;
  platform: string;
  capabilities: string[];
  route_hints: RouteHint[];
  active_route?: { kind: "lan" | "tailscale" | "direct" | "connect"; url: string } | null;
  online: boolean;
  last_seen_at: number;
  key_changed_at?: number | null;
}

export interface CloudEndpoint {
  key_fp: string;
  public_key: string;
  device_id: string | null;
  kind: EndpointKind | "lan_guest";
  role: "server" | "remote" | "lan_guest";
  name: string;
  reported_name: string | null;
  custom_name: string | null;
  name_rev: number;
  platform: string;
  scopes: CloudScope[];
  targets: "*" | string[];
  online: boolean;
  connections: number;
  status: "online" | "offline" | "signed_out";
  last_seen_at: number;
  capabilities?: string[];
  route_hints?: RouteHint[];
  temporary?: boolean;
  host_device_id?: string | null;
  host_name?: string | null;
  session_id?: string | null;
  expires_at?: number | null;
}

export interface FleetSubject {
  public_key: string;
  kind: EndpointKind;
  device_id?: string;
  label: string;
  platform: string;
}

export interface FleetPolicy {
  require_approval: boolean;
}

export interface FleetEntryBody {
  v: 1;
  account_id: string;
  seq: number;
  prev_hash: string;
  op: FleetOp;
  subject?: FleetSubject;
  scopes?: CloudScope[];
  targets?: "*" | string[];
  policy?: FleetPolicy;
  ts: number;
  signer: string;
  sig: string;
}

export interface FleetLogRecord {
  seq: number;
  prev_hash: string;
  hash: string;
  entry: FleetEntryBody;
}

export interface FleetHead {
  seq: number;
  hash: string;
}

export interface EnrollLocation {
  city?: string;
  region?: string;
  country?: string;
  lat?: number;
  lon?: number;
}
export interface EnrollRequest {
  location?: EnrollLocation | null;
  response_proof?: { pin_tag: string; sig: string; attempt: number } | null;
  verify_attempts?: number;
  auto_eligible?: boolean;
  supports_pin6?: boolean;
  challenge_mode?: "pin6" | "qr" | null;
  join_mac?: string | null;
  id: string;
  account_id: string;
  public_key: string;
  endpoint_fp: string;
  kind: EndpointKind;
  device_id?: string | null;
  name: string;
  platform: string;
  head_seq: number;
  head_hash: string;
  approver_public_key?: string | null;
  challenge_nonce?: string | null;
  status: "pending" | "approved" | "denied" | "expired";
  expires_at: number;
  created_at: number;
}

export interface EnrollQrPayload {
  v: 1;
  request_id: string;
  n_fp: string;
  a_fp: string;
  head_seq: number;
  digest_b64: string;
}

export interface MuxOpenPayload {
  method: string;
  path: string;
  query: string;
  headers: Array<[string, string]>;
}

export interface MuxHeadersPayload {
  status: number;
  headers: Array<[string, string]>;
}

export function jcsDumps(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite number not allowed in JCS");
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(jcsDumps).join(",") + "]";
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return "{" + keys.map((k) => `${JSON.stringify(k)}:${jcsDumps(obj[k])}`).join(",") + "}";
  }
  throw new Error(`Unsupported JCS type: ${typeof value}`);
}

export function crockfordEncode5Bytes(bytes: Uint8Array): string {
  if (bytes.length !== 5) throw new Error("Expected exactly 5 bytes");
  let val = 0n;
  for (const b of bytes) val = (val << 8n) | BigInt(b);
  let out = "";
  for (let shift = 35n; shift >= 0n; shift -= 5n) {
    out += CROCKFORD_ALPHABET[Number((val >> shift) & 31n)];
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

export function encodeMuxFrame(type: number, streamId: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(MUX_HEADER_SIZE + payload.length);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, type);
  dv.setUint32(1, streamId >>> 0, false);
  dv.setUint32(5, payload.length >>> 0, false);
  out.set(payload, MUX_HEADER_SIZE);
  return out;
}

export function decodeMuxFrame(raw: Uint8Array): { type: number; streamId: number; payload: Uint8Array } {
  if (raw.length < MUX_HEADER_SIZE) throw new Error("Truncated mux frame header");
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const type = dv.getUint8(0);
  const streamId = dv.getUint32(1, false);
  const len = dv.getUint32(5, false);
  if (raw.length !== MUX_HEADER_SIZE + len) {
    throw new Error(`Mux payload length mismatch: expected ${len}, got ${raw.length - MUX_HEADER_SIZE}`);
  }
  return { type, streamId, payload: raw.subarray(MUX_HEADER_SIZE) };
}
