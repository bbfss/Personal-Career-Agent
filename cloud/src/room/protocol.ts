export const HEADER_BYTES = 33;
export const MAX_FRAME_BYTES = 1 << 20;

export interface Endpoint {
  fp: string;
  key_fp?: string;
  kind: "client" | "device";
  device_id: string | null;
  route_hints: { kind: "lan" | "tailscale" | "direct"; url: string }[];
}

export interface RoomIdentity extends Endpoint {
  account_id: string;
  key_fp?: string;
}

export interface FleetNotice {
  type: "fleet.updated" | "fleet.endpoint_updated" | "fleet.lan_guest_revoked" | "fleet.enroll_request" | "fleet.enroll_challenge" | "fleet.enroll_resolved" | "fleet.enroll_response" | "fleet.enroll_pin_rejected";
  [field: string]: unknown;
}

export function isFingerprint(fp: unknown): fp is string {
  return typeof fp === "string" && fp.length === 32 && /^[0-9a-f]+$/.test(fp);
}

function writeFingerprint(frame: Uint8Array, offset: number, fp: string) {
  if (!isFingerprint(fp)) throw new Error("Invalid endpoint fingerprint");
  for (let i = 0; i < 16; i++) frame[offset + i] = parseInt(fp.slice(i * 2, i * 2 + 2), 16);
}

function readFingerprint(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function validateFrame(kind: number, length: number) {
  if (length > MAX_FRAME_BYTES) throw new Error("Room frame too large");
  if (length < HEADER_BYTES || (kind !== 1 && kind !== 2)) throw new Error("Invalid room envelope");
}

export function encodeEnvelope(kind: 1 | 2, to_fp: string, from_fp: string, payload: Uint8Array) {
  validateFrame(kind, HEADER_BYTES + payload.length);
  const bytes = new Uint8Array(HEADER_BYTES + payload.length);
  bytes[0] = kind;
  writeFingerprint(bytes, 1, to_fp);
  writeFingerprint(bytes, 17, from_fp);
  bytes.set(payload, HEADER_BYTES);
  return bytes;
}

export function decodeEnvelope(bytes: Uint8Array) {
  validateFrame(bytes[0], bytes.length);
  return {
    kind: bytes[0] as 1 | 2,
    to_fp: readFingerprint(bytes.subarray(1, 17)),
    from_fp: readFingerprint(bytes.subarray(17, 33)),
    payload: bytes.subarray(HEADER_BYTES),
  };
}

export function validateIdentity(id: RoomIdentity) {
  if (!id || typeof id.account_id !== "string" || !id.account_id || !isFingerprint(id.fp)
      || (id.key_fp !== undefined && !isFingerprint(id.key_fp))
      || !["client", "device"].includes(id.kind)
      || !(id.device_id === null || typeof id.device_id === "string")
      || !Array.isArray(id.route_hints) || !id.route_hints.every(h =>
        h && ["lan", "tailscale", "direct"].includes(h.kind) && typeof h.url === "string")) {
    throw new Error("Invalid authenticated room identity");
  }
}

export function validateNotice(message: FleetNotice, to_fp?: string) {
  if (!message || !["fleet.updated", "fleet.endpoint_updated", "fleet.lan_guest_revoked", "fleet.enroll_request", "fleet.enroll_challenge", "fleet.enroll_resolved", "fleet.enroll_response", "fleet.enroll_pin_rejected"].includes(message.type))
    throw new Error("Invalid fleet notice");
  if ((to_fp !== undefined || message.type === "fleet.enroll_challenge") && !isFingerprint(to_fp))
    throw new Error("Invalid fleet destination");
  if (message.type === "fleet.updated" && (!Number.isSafeInteger(message.head_seq)
      || Number(message.head_seq) < 0 || typeof message.head_hash !== "string"
      || !/^[0-9a-f]{64}$/.test(message.head_hash))) throw new Error("Invalid fleet head");
}

export function parseSignal(text: string, from_fp: string) {
  if (text.length > MAX_FRAME_BYTES || new TextEncoder().encode(text).length > MAX_FRAME_BYTES)
    throw new Error("Room frame too large");
  const signal = JSON.parse(text);
  if (signal?.type !== "signal" || !isFingerprint(signal.to_fp)) throw new Error("Invalid signal");
  return { ...signal, from_fp };
}
