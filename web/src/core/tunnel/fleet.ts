import {
  crockfordEncode5Bytes,
  DOMAIN_ENROLL,
  DOMAIN_FLEET_SIGN,
  type FleetEntryBody,
  type FleetHead,
  type FleetSubject,
  type CloudScope,
} from "../cp-types";
import { b64, fingerprint, hex, json, raw, sha, sign, uint64, unhex, verify } from "./crypto";

export async function signEntry(entry: Omit<FleetEntryBody, "sig">, key: CryptoKey): Promise<FleetEntryBody> {
  return { ...entry, sig: await sign(key, DOMAIN_FLEET_SIGN, json(entry)) };
}
export type Member = { subject: FleetSubject; scopes: CloudScope[]; targets: "*" | string[] };
interface VerifiedFleet {
  account: string;
  members: Map<string, Member>;
  hashes: string[];
  head: FleetHead;
  policy: { require_approval: boolean };
}
export async function verifyFleet(account: string, entries: FleetEntryBody[], pin?: FleetHead, base?: VerifiedFleet) {
  if (base && base.account !== account) throw Error("Fleet account mismatch");
  const members = new Map(base?.members), hashes = [...(base?.hashes ?? [])];
  let head = base?.head ?? { seq: -1, hash: "" },
    policy = base?.policy ?? { require_approval: true };
  for (const entry of entries) {
    const { sig, ...body } = entry,
      { subject, scopes, targets, op } = body;
    if (
      body.account_id !== account ||
      !account ||
      !Number.isSafeInteger(body.ts) ||
      body.v !== 1 ||
      body.seq !== head.seq + 1 ||
      body.prev_hash !== head.hash ||
      (head.seq === -1) !== (op === "genesis")
    )
      throw Error("Fleet fork");
    await verify(body.signer, sig, DOMAIN_FLEET_SIGN, json(body));
    const signer = members.get(body.signer);
    if (op !== "genesis" && !signer?.scopes.includes("operate")) throw Error("Inactive or unauthorized signer");
    if (op === "genesis" || op === "add") {
      if (
        !subject ||
        !scopes?.length ||
        scopes.some((s) => s !== "read" && s !== "operate") ||
        !(targets === "*" || Array.isArray(targets))
      )
        throw Error("Invalid grant");
      raw(subject.public_key, 32);
      if (
        op === "genesis" &&
        (subject.public_key !== body.signer ||
          targets !== "*" ||
          !scopes.includes("read") ||
          !scopes.includes("operate"))
      )
        throw Error("Invalid genesis");
      if (
        signer &&
        (scopes.some((s) => !signer.scopes.includes(s)) ||
          (signer.targets !== "*" && (targets === "*" || targets.some((t) => !signer.targets.includes(t)))))
      )
        throw Error("Grant escalation");
      if (
        !["client", "device"].includes(subject.kind) ||
        (subject.kind === "device" && typeof subject.device_id !== "string") ||
        members.has(subject.public_key) ||
        (subject.kind === "device" &&
          [...members.values()].some(
            (m) => m.subject.kind === "device" && m.subject.device_id === subject.device_id,
          ))
      )
        throw Error("Invalid or duplicate fleet subject");
      if (targets !== "*" && targets.some((t) => typeof t !== "string")) throw Error("Invalid target");
      members.set(subject.public_key, { subject, scopes, targets });
    } else if (op === "remove" && subject) members.delete(subject.public_key);
    else if (op !== "set-policy" || signer?.targets !== "*" || !body.policy)
      throw Error("Invalid fleet operation");
    if ((op === "genesis" || op === "set-policy") && body.policy) {
      if (typeof body.policy.require_approval !== "boolean") throw Error("Invalid fleet policy");
      policy = body.policy;
    }
    head = { seq: body.seq, hash: hex(await sha(json(entry))) };
    hashes.push(head.hash);
  }
  if (pin && pin.seq >= 0 && hashes[pin.seq] !== pin.hash) throw Error("Fleet fork or missing history");
  return { account, members, head, hashes, policy };
}
export async function enrollment(id: string, n: string, a: string, head: FleetHead, nonce: string) {
  const hash = head.hash ? unhex(head.hash) : new Uint8Array(32);
  if (hash.length !== 32 || !Number.isSafeInteger(head.seq) || head.seq < 0)
    throw Error("Invalid enrollment head");
  const digest = await sha(
    DOMAIN_ENROLL,
    raw(n, 32),
    raw(a, 32),
    uint64(BigInt(head.seq)),
    hash,
    raw(nonce, 16),
  );
  const payload = {
    v: 1,
    request_id: id,
    n_fp: await fingerprint(n),
    a_fp: await fingerprint(a),
    head_seq: head.seq,
    digest_b64: b64(digest),
  };
  const qrUri = "pca-enroll:v1:" + b64(json(payload)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  return { digest, qrUri, code: crockfordEncode5Bytes(digest.slice(0, 5)) };
}
export function verifyEnrollment(
  expected: { qrUri: string; code: string },
  proof: { qrUri?: string; code?: string },
) {
  if (
    proof.qrUri !== undefined
      ? proof.qrUri !== expected.qrUri
      : proof.code?.toUpperCase().replace("-", "") !== expected.code.replace("-", "")
  )
    throw Error("Enrollment confirmation mismatch");
}

export const DOMAIN_ENROLL_PIN6_SIG = "pca-enroll-pin6-sig-v1:";
export function pin6SigParts(id: string, nonce: string, attempt: number, tag: Uint8Array) {
  if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > 3 || tag.length !== 32)
    throw Error("Invalid PIN signature inputs");
  return [DOMAIN_ENROLL_PIN6_SIG, id, ":", raw(nonce, 16), ":", String(attempt), ":", tag] as const;
}
export async function computePin6Tag(
  id: string,
  n: string,
  a: string,
  head: FleetHead,
  nonce: string,
  pin: string,
) {
  const hash = head.hash ? unhex(head.hash) : new Uint8Array(32);
  if (!/^[0-9]{6}$/.test(pin) || !Number.isSafeInteger(head.seq) || head.seq < 0 || hash.length !== 32)
    throw Error("Invalid PIN challenge");
  const salt = await sha(
    "pca-pin6-salt-v1:",
    id,
    ":",
    raw(n, 32),
    ":",
    raw(a, 32),
    uint64(BigInt(head.seq)),
    hash,
    raw(nonce, 16),
  );
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256),
  );
}
export async function verifyPin6Response(
  id: string,
  n: string,
  a: string,
  head: FleetHead,
  nonce: string,
  pin: string,
  proof: { pin_tag: string; sig: string; attempt: number },
) {
  try {
    const tag = raw(proof.pin_tag, 32);
    await verify(n, proof.sig, ...pin6SigParts(id, nonce, proof.attempt, tag));
    const expected = await computePin6Tag(id, n, a, head, nonce, pin);
    if (tag.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < tag.length; i++) diff |= tag[i] ^ expected[i];
    return diff === 0;
  } catch {
    return false;
  }
}
