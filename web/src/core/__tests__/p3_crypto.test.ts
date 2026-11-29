import { describe, expect, it } from "vitest";
import v from "../../../../protocol/phase3/vectors.json";
import * as c from "../tunnel/crypto";
import { enrollment, signEntry, verifyEnrollment, verifyFleet } from "../tunnel/fleet";
import { decodeMuxFrame, encodeMuxFrame, jcsDumps, type FleetEntryBody } from "../cp-types";
const h = v.handshake,
  { account_id, approver: a, initiator: i } = v.identities;
const genesis = v.fleet.genesis_entry as FleetEntryBody,
  add = v.fleet.add_entry as FleetEntryBody;
async function identity(seed: string, pub: string, x = false) {
  const name = x ? "X25519" : "Ed25519",
    prefix = x ? "302e020100300506032b656e04220420" : "302e020100300506032b657004220420";
  const privateKey = await crypto.subtle.importKey("pkcs8", c.unhex(prefix + seed), name, true, [
    x ? "deriveBits" : "sign",
  ]);
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  expect(jwk.x).toBe(pub.replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_"));
  return { privateKey, pub };
}
const head = { seq: 1, hash: v.fleet.add_hash };
const permit = async () => {};
async function handshake() {
  const start = await c.begin(
    account_id,
    a.device_id,
    await identity(h.i_eph_seed_hex, h.i_eph_pub_b64, true),
    c.unhex(h.n_i_hex),
  );
  const server = await c.respond(
    start.c1,
    await identity(a.ed25519_seed_hex, a.ed25519_pub_b64),
    head,
    await identity(h.r_eph_seed_hex, h.r_eph_pub_b64, true),
    c.unhex(h.n_r_hex),
  );
  const client = await c.finishClient(
    start,
    server.s1,
    await identity(i.ed25519_seed_hex, i.ed25519_pub_b64),
    "device",
    head,
    permit,
  );
  return { start, server, client };
}
describe("frozen Phase 3 vectors", () => {
  it("recreates canonical genesis, add, fingerprints and pinned head", async () => {
    for (const [name, e] of [
      ["genesis", genesis],
      ["add", add],
    ] as const) {
      const { sig, ...body } = e,
        key = await identity(a.ed25519_seed_hex, a.ed25519_pub_b64);
      expect((await signEntry(body, key.privateKey)).sig).toBe(sig);
      expect(jcsDumps(e)).toBe(v.fleet[(name + "_jcs") as "add_jcs"]);
      expect(c.hex(await c.sha(c.json(e)))).toBe(v.fleet[(name + "_hash") as "add_hash"]);
    }
    expect((await verifyFleet(account_id, [genesis, add], head)).head).toEqual(head);
    for (const id of [a, i]) expect(await c.fingerprint(id.ed25519_pub_b64)).toBe(id.fp_hex);
  });
  it("recreates enrollment digest, QR and code and rejects altered proofs", async () => {
    const e = v.enroll,
      result = await enrollment(
        "req-0001",
        i.ed25519_pub_b64,
        a.ed25519_pub_b64,
        { seq: e.head_seq, hash: e.head_hash },
        c.b64(c.unhex(e.challenge_nonce_hex)),
      );
    expect(c.b64(result.digest)).toBe(e.digest_b64);
    expect(result.code).toBe(e.code);
    expect(result.qrUri).toBe(e.qr_uri);
    verifyEnrollment(result, { qrUri: e.qr_uri });
    verifyEnrollment(result, { code: e.code });
    expect(() => verifyEnrollment(result, { qrUri: e.qr_uri + "X", code: e.code })).toThrow();
  });
  it("reproduces every handshake intermediate and both traffic schedules", async () => {
    const { start, server, client } = await handshake();
    expect(start.c1).toEqual(h.c1);
    expect(jcsDumps(start.c1)).toBe(h.c1_jcs);
    expect(start.c1.v).toBe(v.version);
    expect(start.c1.suite).toBe(v.suite);
    expect(server.s1).toEqual(h.s1);
    expect(client.c2).toEqual(h.c2);
    expect(new TextDecoder().decode(server.plain)).toBe(h.s1_plain_jcs);
    expect(new TextDecoder().decode(client.c2Plain)).toBe(h.c2_plain_jcs);
    const k = server.keys;
    expect([k.z, k.h1, k.ks, k.ivs, k.kc, k.ivc, server.h2].map(c.hex)).toEqual([
      h.z_hex,
      h.h1_hex,
      h.k_hs_s2c_hex,
      h.iv_hs_s2c_hex,
      h.k_hs_c2s_hex,
      h.iv_hs_c2s_hex,
      h.h2_hex,
    ]);
    const keys = await c.finishServer(server, client.c2, permit);
    expect(keys).toEqual(client.keys);
    expect([keys.T, keys.kc, keys.pc, keys.ks, keys.ps].map(c.hex)).toEqual([
      h.transcript_hex,
      h.k_c2s_hex,
      h.p_c2s_hex,
      h.k_s2c_hex,
      h.p_s2c_hex,
    ]);
    await expect(c.finishServer(server, { ...client.c2, enc: server.s1.enc }, permit)).rejects.toThrow();
  });
  it("round trips all mux and GCM records including uint64 sequence", async () => {
    const { client } = await handshake();
    for (const [idx, r] of v.records.entries()) {
      const p = c.raw(Object.values(v.mux_frames)[idx]),
        f = decodeMuxFrame(p);
      expect(c.b64(encodeMuxFrame(f.type, f.streamId, f.payload))).toBe(r.plaintext_b64);
      const dir = r.direction as 0 | 1,
        seq = BigInt(r.seq),
        cipher = await c.record(client.keys, dir, seq, p, true);
      expect([cipher.nonce, cipher.aad, cipher.body, cipher.wire].map(c.b64)).toEqual([
        r.nonce_b64,
        r.aad_b64,
        r.ciphertext_b64,
        r.wire_b64,
      ]);
      expect((await c.record(client.keys, dir, seq, cipher.body, false)).body).toEqual(p);
    }
    const receiver = new c.RecordChannel(client.keys, 1),
      frame = c.raw(v.records[0].wire_b64);
    await receiver.open(frame);
    await expect(receiver.open(frame)).rejects.toThrow();
    const other = new c.RecordChannel(client.keys, 1);
    frame[14] ^= 1;
    await expect(other.open(frame)).rejects.toThrow();
    frame[14] ^= 1;
    await expect(other.open(frame)).rejects.toThrow();
  });
  it("rejects edited grants, forks and signed privilege escalation", async () => {
    await expect(verifyFleet(account_id, [genesis, { ...add, ts: add.ts + 1 }])).rejects.toThrow();
    await expect(verifyFleet(account_id, [genesis, add], { ...head, hash: "bad" })).rejects.toThrow();
    const k = await identity(a.ed25519_seed_hex, a.ed25519_pub_b64);
    const { sig, ...body } = add;
    void sig;
    const limited = await signEntry({ ...body, targets: ["one"] }, k.privateKey);
    const extended = await signEntry(
      { ...body, prev_hash: c.hex(await c.sha(c.json(limited))), seq: 2, signer: i.ed25519_pub_b64 },
      (await identity(i.ed25519_seed_hex, i.ed25519_pub_b64)).privateKey,
    );
    await expect(verifyFleet(account_id, [genesis, limited, extended])).rejects.toThrow(/escalation/);
  });
  it("keeps the same non-extractable identity across concurrent loads", async () => {
    const [x, y] = await Promise.all([c.loadIdentity("test"), c.loadIdentity("test")]);
    expect(x).toBe(y);
    expect(x.privateKey.extractable).toBe(false);
  });
});

it("derives the same PIN tag as Python for a UTF-8 request and a leading-zero PIN", async () => {
  const { computePin6Tag } = await import("../tunnel/fleet");
  const { b64, hex } = await import("../tunnel/crypto");
  const bytes = Uint8Array.from({ length: 32 }, (_, i) => i);
  const tag = await computePin6Tag(
    "请求-7",
    b64(bytes),
    b64(bytes.slice().reverse()),
    { seq: 258, hash: "ab".repeat(32) },
    b64(bytes.slice(0, 16)),
    "004209",
  );
  expect(hex(tag)).toBe("37c58ef447a6c7bef61c2970c51a77580b3adb007681e4d7b3fd25aa61a63265");
});
