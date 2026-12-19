import * as P from "../cp-types";

export const utf = (s: string) => new TextEncoder().encode(s);
export const json = (o: unknown) => utf(P.jcsDumps(o));
export const parse = (b: Uint8Array) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(b));
export const b64 = (b: Uint8Array) => btoa(Array.from(b, (x) => String.fromCharCode(x)).join(""));
export function raw(s: string, length?: number) {
  const bytes = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  if (b64(bytes) !== s || (length !== undefined && bytes.length !== length)) throw Error("Invalid base64");
  return bytes;
}
export const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export function unhex(s: string) {
  if (!/^(?:[0-9a-f]{2})*$/.test(s)) throw Error("Invalid hex");
  return Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
}
export function join(...parts: (string | Uint8Array)[]) {
  const buffers = parts.map((p) => (typeof p === "string" ? utf(p) : p));
  const out = new Uint8Array(buffers.reduce((n, b) => n + b.length, 0));
  let i = 0;
  for (const b of buffers) {
    out.set(b, i);
    i += b.length;
  }
  return out;
}
export const sha = async (...args: Parameters<typeof join>) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", join(...args)));
export const fingerprint = async (pub: string) => hex((await sha(raw(pub, 32))).slice(0, 16));
export const sign = async (key: CryptoKey, ...args: Parameters<typeof join>) =>
  b64(new Uint8Array(await crypto.subtle.sign("Ed25519", key, join(...args))));
export async function verify(pub: string, sig: string, ...args: Parameters<typeof join>) {
  const key = await crypto.subtle.importKey("raw", raw(pub, 32), "Ed25519", false, ["verify"]);
  if (!(await crypto.subtle.verify("Ed25519", key, raw(sig, 64), join(...args))))
    throw Error("Invalid identity signature");
}
export interface Identity {
  pub: string;
  privateKey: CryptoKey;
}
export async function generateKey(name: "Ed25519" | "X25519"): Promise<Identity> {
  const pair = (await crypto.subtle.generateKey(
    name,
    false,
    name === "Ed25519" ? ["sign", "verify"] : ["deriveBits"],
  )) as CryptoKeyPair;
  return {
    pub: b64(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
    privateKey: pair.privateKey,
  };
}
const identities = new Map<string, Promise<Identity>>();
export function loadIdentity(account: string) {
  let pending = identities.get(account);
  if (!pending) {
    pending = persistentIdentity(account).catch((e) => {
      identities.delete(account);
      throw e;
    });
    identities.set(account, pending);
  }
  return pending;
}
/** 写入或替换本浏览器对指定账号的持久化 Ed25519 身份（用于远程设备批准登录后绑定已获批公钥） */
export async function saveIdentity(account: string, identity: Identity): Promise<void> {
  identities.set(account, Promise.resolve(identity));
  if (typeof indexedDB === "undefined") return;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("pca-fleet-keys", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("identities");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("identities", "readwrite");
      tx.objectStore("identities").put(identity, account);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
/** 仅读取已存在的持久化身份（不自动生成，用于刷新后恢复未完成的远程批准登录） */
export async function readIdentity(key: string): Promise<Identity | null> {
  const cached = identities.get(key);
  if (cached) return cached;
  if (typeof indexedDB === "undefined") return null;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("pca-fleet-keys", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("identities");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    const found = await new Promise<Identity | null>((resolve, reject) => {
      const tx = db.transaction("identities", "readonly");
      const get = tx.objectStore("identities").get(key);
      get.onsuccess = () => resolve((get.result as Identity | undefined) ?? null);
      get.onerror = () => reject(get.error);
    });
    if (found) identities.set(key, Promise.resolve(found));
    return found;
  } finally {
    db.close();
  }
}
/** 删除持久化临时身份（远程批准取消或认领完成后清理） */
export async function deleteIdentity(key: string): Promise<void> {
  identities.delete(key);
  if (typeof indexedDB === "undefined") return;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("pca-fleet-keys", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("identities");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("identities", "readwrite");
      tx.objectStore("identities").delete(key);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
async function persistentIdentity(account: string): Promise<Identity> {
  if (typeof indexedDB === "undefined") return generateKey("Ed25519");
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("pca-fleet-keys", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("identities");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    const candidate = await generateKey("Ed25519");
    return await new Promise<Identity>((resolve, reject) => {
      const tx = db.transaction("identities", "readwrite"),
        store = tx.objectStore("identities"),
        read = store.get(account);
      let result = candidate;
      read.onsuccess = () => {
        if (read.result) result = read.result;
        else store.add(candidate, account);
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
async function derive(z: Uint8Array, salt: Uint8Array, info: string, len: number) {
  const key = await crypto.subtle.importKey("raw", z, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: utf(info) }, key, len * 8),
  );
}
async function aes(encrypt: boolean, keyBytes: Uint8Array, iv: Uint8Array, aad: Uint8Array, data: Uint8Array) {
  const op = encrypt ? "encrypt" : "decrypt",
    key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, [op]);
  return new Uint8Array(await crypto.subtle[op]({ name: "AES-GCM", iv, additionalData: aad }, key, data));
}
export async function begin(
  account_id: string,
  target_device_id: string,
  eph?: Identity,
  nonce = crypto.getRandomValues(new Uint8Array(32)),
) {
  eph ??= await generateKey("X25519");
  return {
    eph,
    c1: { t: "c1", v: 1, suite: P.SUITE_ID, account_id, target_device_id, i_eph: eph.pub, n_i: b64(nonce) },
  };
}
type C1 = Awaited<ReturnType<typeof begin>>["c1"];
async function schedule(c1: C1, r_eph: string, n_r: string, own: Identity, peer: string) {
  if (c1.v !== 1 || c1.t !== "c1" || c1.suite !== P.SUITE_ID) throw Error("Unsupported handshake");
  raw(c1.n_i, 32);
  const pub = await crypto.subtle.importKey("raw", raw(peer, 32), "X25519", false, []);
  const z = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "X25519", public: pub } as EcdhKeyDeriveParams, own.privateKey, 256),
  );
  if (!z.some(Boolean)) throw Error("Invalid shared secret");
  const h1 = await sha(P.DOMAIN_HS_C1, json(c1), raw(r_eph, 32), raw(n_r, 32));
  const [ks, ivs, kc, ivc] = await Promise.all([
    derive(z, h1, P.HKDF_INFO_HS_K_S2C, 32),
    derive(z, h1, P.HKDF_INFO_HS_IV_S2C, 12),
    derive(z, h1, P.HKDF_INFO_HS_K_C2S, 32),
    derive(z, h1, P.HKDF_INFO_HS_IV_C2S, 12),
  ]);
  return { z, h1, ks, ivs, kc, ivc };
}
export async function respond(
  c1: C1,
  id: Identity,
  head: P.FleetHead,
  eph?: Identity,
  nonce = crypto.getRandomValues(new Uint8Array(32)),
) {
  eph ??= await generateKey("X25519");
  const keys = await schedule(c1, eph.pub, b64(nonce), eph, c1.i_eph);
  const sig_r = await sign(id.privateKey, P.DOMAIN_SIGMA_RESP, keys.h1, raw(id.pub));
  const plain = json({ device_id: c1.target_device_id, r_pub: id.pub, fleet_head: head, sig_r });
  const enc = b64(await aes(true, keys.ks, keys.ivs, join(P.DOMAIN_HS_S1, keys.h1), plain));
  return {
    keys,
    plain,
    h2: await sha(P.DOMAIN_HS_S1, keys.h1, plain),
    s1: { t: "s1", n_r: b64(nonce), r_eph: eph.pub, enc },
  };
}
async function traffic(z: Uint8Array, h2: Uint8Array, plain: Uint8Array) {
  const T = await sha(P.DOMAIN_HS_DONE, h2, plain);
  const [kc, pc, ks, ps] = await Promise.all([
    derive(z, T, P.HKDF_INFO_APP_K_C2S, 32),
    derive(z, T, P.HKDF_INFO_APP_P_C2S, 4),
    derive(z, T, P.HKDF_INFO_APP_K_S2C, 32),
    derive(z, T, P.HKDF_INFO_APP_P_S2C, 4),
  ]);
  return { T, kc, pc, ks, ps };
}
type PeerCheck = (pub: string, head: P.FleetHead) => Promise<void | P.FleetHead>;
export async function finishClient(
  start: Awaited<ReturnType<typeof begin>>,
  s1: Awaited<ReturnType<typeof respond>>["s1"],
  id: Identity,
  kind: P.EndpointKind,
  head: P.FleetHead,
  authorize: PeerCheck,
) {
  if (s1.t !== "s1") throw Error("Expected S1");
  const k = await schedule(start.c1, s1.r_eph, s1.n_r, start.eph, s1.r_eph);
  const plain = await aes(false, k.ks, k.ivs, join(P.DOMAIN_HS_S1, k.h1), raw(s1.enc)),
    peer = parse(plain);
  if (peer.device_id !== start.c1.target_device_id) throw Error("Device mismatch");
  await verify(peer.r_pub, peer.sig_r, P.DOMAIN_SIGMA_RESP, k.h1, raw(peer.r_pub, 32));
  const verifiedHead = await authorize(peer.r_pub, peer.fleet_head);
  const h2 = await sha(P.DOMAIN_HS_S1, k.h1, plain);
  const sig_i = await sign(id.privateKey, P.DOMAIN_SIGMA_INIT, h2, raw(id.pub));
  const c2Plain = json({ i_pub: id.pub, client_kind: kind, fleet_head: verifiedHead ?? head, sig_i });
  const enc = b64(await aes(true, k.kc, k.ivc, join(P.DOMAIN_HS_C2, h2), c2Plain));
  return { c2: { t: "c2", enc }, c2Plain, keys: await traffic(k.z, h2, c2Plain) };
}
export async function finishServer(
  state: Awaited<ReturnType<typeof respond>>,
  c2: { t: string; enc: string },
  authorize: PeerCheck,
) {
  if (c2.t !== "c2") throw Error("Expected C2");
  const plain = await aes(false, state.keys.kc, state.keys.ivc, join(P.DOMAIN_HS_C2, state.h2), raw(c2.enc)),
    peer = parse(plain);
  await verify(peer.i_pub, peer.sig_i, P.DOMAIN_SIGMA_INIT, state.h2, raw(peer.i_pub, 32));
  await authorize(peer.i_pub, peer.fleet_head);
  return traffic(state.keys.z, state.h2, plain);
}
type Traffic = Awaited<ReturnType<typeof traffic>>;
export function uint64(n: bigint) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n);
  return b;
}
export async function record(keys: Traffic, dir: 0 | 1, seq: bigint, data: Uint8Array, encrypt: boolean) {
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, data.length + (encrypt ? 16 : 0));
  const tail = join(uint64(seq), length),
    header = Uint8Array.of(1, dir);
  const nonce = join(dir ? keys.ps : keys.pc, uint64(seq)),
    aad = join(header, keys.T, tail);
  const body = await aes(encrypt, dir ? keys.ks : keys.kc, nonce, aad, data);
  return { nonce, aad, body, wire: join(header, tail, body) };
}
export class RecordChannel {
  private sent = 0n;
  private received = 0n;
  private born = Date.now();
  constructor(
    private keys: Traffic | null,
    private direction: 0 | 1,
  ) {}
  close() {
    this.keys = null;
  }
  private active(seq: bigint) {
    if (!this.keys || seq >= P.RECORD_MAX_FRAMES || Date.now() - this.born >= 3600000) {
      this.close();
      throw Error("Record channel expired");
    }
    return this.keys;
  }
  async seal(data: Uint8Array) {
    try {
      const seq = this.sent++;
      return (await record(this.active(seq), this.direction, seq, data, true)).wire;
    } catch (e) {
      this.close();
      throw e;
    }
  }
  async open(wire: Uint8Array) {
    try {
      const seq = this.received++,
        dir = this.direction ? 0 : 1,
        dv = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
      if (
        wire[0] !== 1 ||
        wire[1] !== dir ||
        dv.getBigUint64(2) !== seq ||
        dv.getUint32(10) !== wire.length - 14
      )
        throw Error("Invalid record sequence or header");
      return (await record(this.active(seq), dir, seq, wire.subarray(14), false)).body;
    } catch (e) {
      this.close();
      throw e;
    }
  }
}
