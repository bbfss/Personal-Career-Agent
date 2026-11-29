import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { AccountRoom } from "../src/room/account_room.ts";
import { DurableObjectRoomHub, MemoryRoomHub, RoomFull } from "../src/hub.ts";
import { encodeEnvelope, decodeEnvelope, MAX_FRAME_BYTES } from "../src/room/protocol.ts";
import type { RoomIdentity, FleetNotice } from "../src/room/protocol.ts";
import type { Attachment, CountRelay } from "../src/room/types.ts";

const rawTest = process.env.VITEST ? (await import("vitest")).test : (await import("node:test")).test;
const test = (name: string, fn: () => void | Promise<void>) =>
  (rawTest as (n: string, f: () => void | Promise<void>) => unknown)(name, fn);
const vectors = JSON.parse(readFileSync(new URL("../../protocol/phase3/vectors.json", import.meta.url), "utf8"));
const a: string = vectors.identities.approver.fp_hex;
const b: string = vectors.identities.initiator.fp_hex;
const forged = "ff".repeat(16);
function identity(fp: string, account_id = "alpha"): RoomIdentity {
  return { account_id, fp, device_id: "dev-" + fp, kind: "device",
    route_hints: [{ kind: "lan", url: "https://lan.local" }] };
}

class Socket {
  frames: (string | Uint8Array)[] = [];
  attachment: Attachment | null = null;
  code?: number;
  send(frame: string | Uint8Array) { this.frames.push(frame); }
  close(code: number) { this.code = code; }
  serializeAttachment(data: Attachment | null) { this.attachment = structuredClone(data); }
  deserializeAttachment() { return structuredClone(this.attachment); }
  control() {
    const frame = this.frames.shift();
    assert.equal(typeof frame, "string");
    return JSON.parse(frame as string);
  }
}

class Pair {
  request: string;
  response: string;
  constructor(request: string, response: string) { this.request = request; this.response = response; }
}
class MockState {
  sockets = new Map<Socket, string[]>();
  auto?: Pair;
  acceptWebSocket(ws: Socket, tags: string[]) { this.sockets.set(ws, tags); }
  getWebSockets() { return [...this.sockets.keys()].filter(ws => !ws.code); }
  setWebSocketAutoResponse(pair: Pair) { this.auto = pair; }
}

function durable(count: CountRelay) {
  Object.assign(globalThis, { WebSocketRequestResponsePair: Pair });
  const accounts = new Map<string, { state: MockState; room: AccountRoom }>();
  function get(account: string) {
    let context = accounts.get(account);
    if (!context) {
      const state = new MockState();
      context = { state, room: new AccountRoom(state, { countRelayBytes: count }) };
      accounts.set(account, context);
    }
    return context;
  }
  const adapter = new DurableObjectRoomHub({
    idFromName: name => name, get: account => ({ fetch: request => get(account).room.fetch(request) }),
  });
  return {
    connect(id: RoomIdentity, socket: Socket) {
      const ctx = get(id.account_id);
      ctx.room.accept(socket, id);
      return {
        message: (frame: string | Uint8Array) => ctx.room.webSocketMessage(socket,
          typeof frame === "string" ? frame : Uint8Array.from(frame).buffer),
        close: () => ctx.room.webSocketClose(socket, 1000),
      };
    },
    notify: adapter.notify.bind(adapter),
    restore(account: string) {
      const ctx = get(account);
      ctx.room = new AccountRoom(ctx.state, { countRelayBytes: count });
      return ctx.state;
    },
  };
}

for (const backend of ["memory", "durable"] as const) {
  function setup() {
    const charges: { account: string; day: string; bytes: number }[] = [];
    const count: CountRelay = (account, day, bytes) => { charges.push({ account, day, bytes }); };
    const hub = backend === "memory" ? new MemoryRoomHub(count) : durable(count);
    function join(fp: string, account?: string) {
      const socket = new Socket();
      return { socket, ...hub.connect(identity(fp, account), socket) };
    }
    return { charges, hub, join };
  }

  test(backend + " sends snapshots, route hints and live join/leave", () => {
    const { join } = setup();
    const first = join(a);
    const { account_id, ...ep } = identity(a);
    assert.deepEqual(first.socket.control(), { type: "presence.snapshot", endpoints: [ep] });
    const second = join(b);
    const ep2 = { ...ep, fp: b, device_id: "dev-" + b };
    assert.deepEqual(second.socket.control(), { type: "presence.snapshot", endpoints: [ep, ep2] });
    assert.deepEqual(first.socket.control(), { type: "presence.update", ...ep2, online: true });
    second.close();
    assert.deepEqual(first.socket.control(), { type: "presence.update", ...ep2, online: false });
  });

  test(backend + " matches the frozen wire layout and isolates accounts with identical fingerprints", async () => {
    const { join, charges } = setup();
    const src = join(a), dst = join(b), foreign = join(b, "beta");
    dst.socket.control();
    foreign.socket.control();
    for (const kind of [1, 2] as const) {
      const payload = Buffer.from(vectors.records[0].wire_b64, "base64");
      await src.message(encodeEnvelope(kind, b, forged, payload));
      assert.deepEqual(Buffer.from(dst.socket.frames.shift() as Uint8Array),
        Buffer.concat([Buffer.from([kind]), Buffer.from(b, "hex"), Buffer.from(a, "hex"), payload]));
    }
    await src.message(encodeEnvelope(2, forged, a, new Uint8Array()));
    assert.equal(charges.length, 2);
    assert.deepEqual(foreign.socket.frames, []);
  });

  test(backend + " delivers 10 MiB intact and accounts for every forwarded wire byte", async () => {
    const { join, charges } = setup();
    const src = join(a), dst = join(b);
    dst.socket.control();
    const payload = randomBytes(10 << 20);
    const chunk = 64 << 10;
    for (let i = 0; i < payload.length; i += chunk)
      await src.message(encodeEnvelope(2, b, forged, payload.subarray(i, i + chunk)));
    assert.deepEqual(Buffer.concat(dst.socket.frames.map(frame => decodeEnvelope(frame as Uint8Array).payload)), payload);
    assert.equal(charges.length, 160);
    for (const charge of charges) {
      assert.equal(charge.account, "alpha");
      assert.match(charge.day, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(charge.bytes, chunk + 33);
    }
  });

  test(backend + " enforces frame limit and envelope kind", async () => {
    for (const invalid of [new Uint8Array(MAX_FRAME_BYTES + 1), new Uint8Array(32), new Uint8Array(33)]) {
      const { join } = setup();
      const src = join(a), dst = join(b);
      dst.socket.control();
      await src.message(encodeEnvelope(2, b, forged, new Uint8Array(MAX_FRAME_BYTES - 33)));
      assert.equal((dst.socket.frames.shift() as Uint8Array).length, MAX_FRAME_BYTES);
      await src.message(invalid);
      assert.equal(src.socket.code, invalid.length > MAX_FRAME_BYTES ? 1009 : 1002);
      assert.equal(dst.socket.control().online, false);
      assert.deepEqual(dst.socket.frames, []);
    }
  });

  test(backend + " caps devices at 32 and isolates client tabs per key", async () => {
    const { join, hub } = setup();
    const first = join(a);
    for (let i = 1; i < 32; i++) join(b);
    assert.throws(() => join(forged), RoomFull);
    // Client sockets have an independent quota (up to 64 total, 8 tabs per key_fp)
    const clientTabs: ReturnType<typeof hub.connect>[] = [];
    for (let i = 0; i < 8; i++) {
      const sock = new Socket();
      const tabFp = String(i + 1).padStart(32, "1");
      clientTabs.push(hub.connect({
        account_id: "alpha",
        fp: tabFp,
        key_fp: forged,
        kind: "client",
        device_id: null,
        route_hints: [],
      }, sock));
    }
    assert.throws(() => hub.connect({
      account_id: "alpha",
      fp: "9".repeat(32),
      key_fp: forged,
      kind: "client",
      device_id: null,
      route_hints: [],
    }, new Socket()), RoomFull);
    join(forged, "beta");
    first.close();
    join(forged);
    clientTabs.forEach((c) => c.close());
  });

  test(backend + " routes authenticated signals and control-plane fleet notifications", async () => {
    const { join, hub } = setup();
    const src = join(a), dst = join(b), foreign = join(b, "beta");
    dst.socket.control();
    foreign.socket.control();
    src.socket.frames.length = 0;
    const signal = { type: "signal", to_fp: b, from_fp: forged, candidate: "ice" };
    await src.message(JSON.stringify(signal));
    assert.deepEqual(dst.socket.control(), { ...signal, from_fp: a });
    for (const type of ["fleet.updated", "fleet.enroll_request", "fleet.enroll_resolved", "fleet.enroll_challenge"] as const) {
      const notice: FleetNotice = { type, request_id: "req", head_seq: 1, head_hash: vectors.fleet.add_hash };
      const target = type === "fleet.enroll_challenge" ? b : undefined;
      await hub.notify("alpha", notice, target);
      assert.deepEqual(dst.socket.control(), notice);
      if (!target) assert.deepEqual(src.socket.control(), notice);
    }
    assert.deepEqual(src.socket.frames, []);
    assert.deepEqual(foreign.socket.frames, []);
    await src.message(JSON.stringify({ type: "fleet.updated" }));
    assert.equal(src.socket.code, 1002);
  });

  test(backend + " limits bursts per sender", async () => {
    const { join } = setup();
    const src = join(a), dst = join(b);
    const signal = JSON.stringify({ type: "signal", to_fp: forged });
    for (let i = 0; i < 1000 && !src.socket.code; i++) await src.message(signal);
    assert.equal(src.socket.code, 1008);
    assert.equal(dst.socket.code, undefined);
  });
}

test("hibernation restores live sockets, route hints and token balances; registers ping/pong", async () => {
  const hub = durable(() => {});
  const src = new Socket(), dst = new Socket();
  const sender = hub.connect(identity(a), src);
  hub.connect(identity(b), dst);
  dst.control();
  await sender.message(encodeEnvelope(1, b, forged, new Uint8Array([1])));
  dst.frames.length = 0;
  const tokens = src.attachment!.tokens;
  const state = hub.restore("alpha");
  assert.deepEqual(state.auto, new Pair("ping", "pong"));
  assert.deepEqual(state.sockets.get(src), ["device", a]);
  assert.equal(src.attachment!.tokens, tokens);
  await sender.message(encodeEnvelope(2, b, forged, new Uint8Array([2])));
  assert.deepEqual(decodeEnvelope(dst.frames.shift() as Uint8Array), {
    kind: 2, to_fp: b, from_fp: a, payload: new Uint8Array([2]),
  });
  const third = new Socket();
  hub.connect(identity(forged), third);
  assert.deepEqual(third.control().endpoints.map((ep: RoomIdentity) => [ep.fp, ep.route_hints]),
    [a, b, forged].map(fp => [fp, identity(fp).route_hints]));
  sender.close();
  assert.equal(dst.control().fp, forged);
  assert.deepEqual([dst.control().online, src.attachment], [false, null]);
});

test("upgrade selects the authenticated account and forwards only trusted identity", async () => {
  let selected: unknown;
  let forwarded: Request | undefined;
  const hub = new DurableObjectRoomHub({
    idFromName: name => name,
    get(id) {
      selected = id;
      return { async fetch(req) { forwarded = req; return new Response(null); } };
    },
  });
  const req = new Request("https://public/api/cp/room?ticket=used", { headers: {
    Upgrade: "websocket", "X-Room-Identity": JSON.stringify(identity(forged, "other")),
  } });
  await hub.upgrade(req, identity(a));
  assert.equal(selected, "alpha");
  assert.equal(forwarded?.url, "https://room.internal/join");
  assert.deepEqual(JSON.parse(decodeURIComponent(forwarded!.headers.get("X-Room-Identity")!)), identity(a));
  assert.equal((await hub.upgrade(new Request(req.url), identity(a))).status, 426);
});

test("D1 metering lets frames through while a batch is pending and retries only failed bytes on close", async () => {
  Object.assign(globalThis, { WebSocketRequestResponsePair: Pair });
  const pending: Promise<unknown>[] = [];
  const state = Object.assign(new MockState(), { waitUntil: (p: Promise<unknown>) => pending.push(p) });
  const charges: number[] = [];
  let fail!: () => void;
  const room = new AccountRoom(state, { DB: { prepare(sql) {
    assert.match(sql, /INSERT INTO usage_daily/);
    return { bind(account, day, bytes) {
      assert.equal(account, "alpha");
      assert.match(String(day), /^\d{4}-\d{2}-\d{2}$/);
      return { async run() {
        charges.push(Number(bytes));
        if (charges.length === 1) await new Promise((_, reject) => { fail = () => reject(Error("D1 unavailable")); });
      } };
    } };
  } } });
  const src = new Socket(), dst = new Socket();
  room.accept(src, identity(a));
  room.accept(dst, identity(b));
  dst.control();
  const frame = encodeEnvelope(2, b, a, new Uint8Array(16 << 10));
  for (let i = 0; i < 19; i++) await room.webSocketMessage(src, new Uint8Array(frame).buffer);
  assert.equal(dst.frames.length, 19);
  assert.deepEqual(charges, [16 * frame.length]);
  fail();
  await Promise.all(pending);
  room.webSocketClose(src, 1000);
  await Promise.all(pending);
  assert.deepEqual(charges, [16 * frame.length, 19 * frame.length]);
  room.webSocketError(dst);
  assert.equal(pending.length, 2);
});

test("flushes a partial D1 batch on the timer or socket error", async () => {
  const { mock } = await import("node:test");
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    Object.assign(globalThis, { WebSocketRequestResponsePair: Pair });
    const writes: number[] = [];
    const pending: Promise<unknown>[] = [];
    const state = Object.assign(new MockState(), { waitUntil: (p: Promise<unknown>) => pending.push(p) });
    const room = new AccountRoom(state, { DB: { prepare: () => ({
      bind: (_account, _day, bytes) => ({ run: async () => { writes.push(Number(bytes)); } }),
    }) } });
    const src = new Socket(), dst = new Socket();
    room.accept(src, identity(a));
    room.accept(dst, identity(b));
    const frame = encodeEnvelope(2, b, a, new Uint8Array(1));
    const send = () => room.webSocketMessage(src, new Uint8Array(frame).buffer);
    await send();
    await send();
    assert.equal(writes.length, 0);
    mock.timers.tick(5000);
    await Promise.all(pending);
    assert.deepEqual(writes, [2 * frame.length]);
    await send();
    room.webSocketError(src);
    await Promise.all(pending);
    assert.deepEqual(writes, [2 * frame.length, frame.length]);
  } finally {
    mock.timers.reset();
  }
});

test("persists failed D1 relay bytes after the last socket closes and flushes them via DO alarm after restart", async () => {
  Object.assign(globalThis, { WebSocketRequestResponsePair: Pair });
  const kv = new Map<string, unknown>();
  const alarms: number[] = [];
  const storage = {
    get: async <T>(key: string) => structuredClone(kv.get(key)) as T | undefined,
    put: async (key: string, value: unknown) => { kv.set(key, structuredClone(value)); },
    delete: async (key: string) => kv.delete(key),
    setAlarm: async (when: number | Date) => { alarms.push(typeof when === "number" ? when : when.getTime()); },
  };
  const pending: Promise<unknown>[] = [];
  const state = Object.assign(new MockState(), {
    storage,
    waitUntil: (p: Promise<unknown>) => pending.push(p),
  });
  let shouldFail = true;
  const credited: number[] = [];
  const env = {
    DB: {
      prepare: () => ({
        bind: (_account: string | number, _day: string | number, bytes: string | number) => ({
          run: async () => {
            if (shouldFail) throw Error("D1 unavailable");
            credited.push(Number(bytes));
          },
        }),
      }),
    },
  };
  const room = new AccountRoom(state, env);
  const src = new Socket(), dst = new Socket();
  room.accept(src, identity(a));
  room.accept(dst, identity(b));
  const frame = encodeEnvelope(2, b, a, new Uint8Array(1));
  await room.webSocketMessage(src, new Uint8Array(frame).buffer);
  room.webSocketClose(dst, 1000);
  room.webSocketClose(src, 1000);
  await Promise.all(pending);
  assert.deepEqual(credited, []);
  assert.equal(alarms.length, 1);
  assert.equal(kv.size, 1);

  // Recreate a fresh DO instance with empty in-memory buffers to simulate hibernation/eviction.
  shouldFail = false;
  const restarted = new AccountRoom(state, env);
  await restarted.alarm();
  assert.deepEqual(credited, [frame.length]);
  assert.equal(kv.size, 0);

  // Calling alarm again must not double-credit.
  await restarted.alarm();
  assert.deepEqual(credited, [frame.length]);
});

test("retries failed D1 flush on timer even after the last socket closes when DO storage is absent", async () => {
  const { mock } = await import("node:test");
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    Object.assign(globalThis, { WebSocketRequestResponsePair: Pair });
    const pending: Promise<unknown>[] = [];
    const state = Object.assign(new MockState(), { waitUntil: (p: Promise<unknown>) => pending.push(p) });
    let shouldFail = true;
    const credited: number[] = [];
    const room = new AccountRoom(state, {
      DB: {
        prepare: () => ({
          bind: (_account, _day, bytes) => ({
            run: async () => {
              if (shouldFail) throw Error("D1 unavailable");
              credited.push(Number(bytes));
            },
          }),
        }),
      },
    });
    const src = new Socket(), dst = new Socket();
    room.accept(src, identity(a));
    room.accept(dst, identity(b));
    const frame = encodeEnvelope(2, b, a, new Uint8Array(1));
    await room.webSocketMessage(src, new Uint8Array(frame).buffer);
    room.webSocketClose(dst, 1000);
    room.webSocketClose(src, 1000);
    await Promise.all(pending);
    assert.deepEqual(credited, []);
    shouldFail = false;
    mock.timers.tick(5000);
    await Promise.all(pending);
    assert.deepEqual(credited, [frame.length]);
  } finally {
    mock.timers.reset();
  }
});

test("reschedules alarm and never overwrites persisted bytes when DO storage.get fails", async () => {
  Object.assign(globalThis, { WebSocketRequestResponsePair: Pair });
  const kv = new Map<string, unknown>();
  const alarms: number[] = [];
  let failGet = false;
  let putCalls = 0;
  const storage = {
    get: async <T>(key: string) => {
      if (failGet) throw Error("DO storage transient read error");
      return structuredClone(kv.get(key)) as T | undefined;
    },
    put: async (key: string, value: unknown) => {
      putCalls++;
      kv.set(key, structuredClone(value));
    },
    delete: async (key: string) => kv.delete(key),
    setAlarm: async (when: number | Date) => { alarms.push(typeof when === "number" ? when : when.getTime()); },
  };
  const pending: Promise<unknown>[] = [];
  const state = Object.assign(new MockState(), {
    storage,
    waitUntil: (p: Promise<unknown>) => pending.push(p),
  });
  let failDb = true;
  const credited: number[] = [];
  const env = {
    DB: {
      prepare: () => ({
        bind: (_account: string | number, _day: string | number, bytes: string | number) => ({
          run: async () => {
            if (failDb) throw Error("D1 unavailable");
            credited.push(Number(bytes));
          },
        }),
      }),
    },
  };
  const frame = encodeEnvelope(2, b, a, new Uint8Array(1));
  const room = new AccountRoom(state, env);
  const src = new Socket(), dst = new Socket();
  room.accept(src, identity(a));
  room.accept(dst, identity(b));
  await room.webSocketMessage(src, new Uint8Array(frame).buffer);
  room.webSocketClose(dst, 1000);
  room.webSocketClose(src, 1000);
  await Promise.all(pending);
  assert.equal(alarms.length, 1);
  assert.equal(putCalls, 1);

  // Case 1: empty-room alarm fires and storage.get() fails -> must reschedule another alarm.
  failGet = true;
  const restarted = new AccountRoom(state, env);
  await restarted.alarm();
  assert.equal(alarms.length, 2);
  assert.equal(putCalls, 1);

  // Case 2: a new frame fails D1 while storage.get() still fails -> must NOT overwrite old stored record.
  const src2 = new Socket(), dst2 = new Socket();
  restarted.accept(src2, identity(a));
  restarted.accept(dst2, identity(b));
  await restarted.webSocketMessage(src2, new Uint8Array(frame).buffer);
  restarted.webSocketClose(dst2, 1000);
  restarted.webSocketClose(src2, 1000);
  await Promise.all(pending);
  assert.equal(putCalls, 1);
  assert.equal(alarms.length, 3);

  // Recovery: storage.get() and D1 succeed -> BOTH old persisted frame and new buffered frame are credited.
  failGet = false;
  failDb = false;
  await restarted.alarm();
  assert.deepEqual(credited, [2 * frame.length]);
  assert.equal(kv.size, 0);
});
