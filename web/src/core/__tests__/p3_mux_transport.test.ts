import { expect, it, vi } from "vitest";
import * as P from "../cp-types";
import { MuxClient } from "../tunnel/mux";
import { TunnelTransport } from "../tunnel/transport";
import { json, utf, parse } from "../tunnel/crypto";
import worker from "../../../public/pca-media-sw.js?raw";
function setup() {
  const frames: ReturnType<typeof P.decodeMuxFrame>[] = [];
  const mux = new MuxClient((bytes) => {
    frames.push(P.decodeMuxFrame(bytes));
  });
  const receive = (type: number, id: number, data?: Uint8Array) =>
    mux.receive(P.encodeMuxFrame(type, id, data));
  const headers = (id = 1) => receive(P.MUX_HEADERS, id, json({ status: 200, headers: [] }));
  return { frames, mux, receive, headers };
}
it("streams uploads within both credits and replenishes download credit only on consumption", async () => {
  const { mux, frames, receive, headers } = setup();
  const bytes = new Uint8Array(70000).fill(7),
    pending = mux.fetch("/api/files/upload", { method: "POST", body: bytes });
  const uploaded = () => frames.filter((f) => f.type === P.MUX_DATA).reduce((n, f) => n + f.payload.length, 0);
  await vi.waitFor(() => expect(uploaded()).toBe(65536));
  receive(P.MUX_WINDOW, 1, new Uint8Array([0, 1, 0, 0]));
  await vi.waitFor(() => expect(uploaded()).toBe(bytes.length));
  expect(frames.filter((f) => f.type === P.MUX_DATA).every((f) => f.payload.length <= 16384)).toBe(true);
  headers();
  for (let n = 0; n < 4; n++) receive(P.MUX_DATA, 1, bytes.slice(0, 16384));
  expect(frames.filter((f) => f.type === P.MUX_WINDOW)).toHaveLength(0);
  const body = (await pending).arrayBuffer();
  const streamCredit = () =>
    frames
      .filter((f) => f.type === P.MUX_WINDOW && f.streamId === 1)
      .reduce((sum, f) => sum + new DataView(f.payload.buffer, f.payload.byteOffset, 4).getUint32(0), 0);
  await vi.waitFor(() => expect(streamCredit()).toBeGreaterThanOrEqual(49152));
  expect(frames.filter((f) => f.type === P.MUX_WINDOW).length).toBeLessThan(8);
  receive(P.MUX_DATA, 1, bytes.slice(65536));
  receive(P.MUX_END, 1);
  expect(new Uint8Array(await body)).toEqual(bytes);
  mux.drop();
});
it("stalls at the aggregate connection window until connection credit arrives", async () => {
  const { mux, frames, receive } = setup();
  const calls = Array.from({ length: 16 }, () =>
    mux.fetch("/api/upload", { method: "PUT", body: new Uint8Array(65537) }).catch(() => {}),
  );
  const chunks = () => frames.filter((f) => f.type === P.MUX_DATA).length;
  await vi.waitFor(() => expect(chunks()).toBe(64));
  receive(P.MUX_WINDOW, 1, new Uint8Array([0, 0, 0, 1]));
  await Promise.resolve();
  expect(chunks()).toBe(64);
  receive(P.MUX_WINDOW, 0, new Uint8Array([0, 0, 0, 1]));
  await vi.waitFor(() => expect(chunks()).toBe(65));
  mux.drop();
  await Promise.all(calls);
});
it.each(["POST", "PUT", "DELETE"])("reports dropped %s exactly once", async (method) => {
  const { mux, frames } = setup();
  const pending = mux.fetch("/api/contact", { method });
  mux.drop();
  await expect(pending).rejects.toMatchObject({ code: "UNCONFIRMED_MUTATION" });
  expect(frames.filter((f) => f.type === P.MUX_OPEN)).toHaveLength(1);
});
it("resumes SSE with its cursor and cancels a partial stream", async () => {
  const { mux, receive, headers, frames } = setup();
  const handlers = { onOpen: vi.fn(), onMessage: vi.fn(), onError: vi.fn() };
  const t = new TunnelTransport(mux),
    s = t.openEventStream("/api/events?since=alpha%3A9", handlers);
  expect(parse(frames[0].payload).query).toBe("since=alpha%3A9");
  headers();
  for (const b of utf('data: {"epoch":"alpha","seq":10,"text":"中"}\r\n\r\n'))
    receive(P.MUX_DATA, 1, Uint8Array.of(b));
  await vi.waitFor(() =>
    expect(handlers.onMessage).toHaveBeenCalledWith('{"epoch":"alpha","seq":10,"text":"中"}'),
  );
  s.close();
  expect(frames.filter((f) => f.type === P.MUX_CANCEL)).toHaveLength(1);
  expect(handlers.onError).not.toHaveBeenCalled();
  t.close();
});
it("worker preserves Range status and only allows safe media inline", () => {
  const headers = new Function("self", worker + "\nreturn mediaHeaders;")({ addEventListener: vi.fn() }) as (
    h: Record<string, string>,
  ) => Headers;
  for (const type of [
    "text/html",
    "image/svg+xml",
    "application/javascript",
    "image/png",
    "application/pdf",
    "video/mp4",
    "audio/ogg",
  ]) {
    const h = headers({ "Content-Type": type, "Content-Range": "bytes 0-1/3" });
    expect(h.get("content-range")).toBe("bytes 0-1/3");
    expect(h.get("cache-control")).toBe("no-store");
    expect(h.get("x-content-type-options")).toBe("nosniff");
    expect(h.get("content-disposition")).toBe(
      ["text/html", "image/svg+xml", "application/javascript"].includes(type) ? "attachment" : null,
    );
  }
});

it.each([206, 416])("worker forwards the owning window's %s response and Range", async (status) => {
  const origin = "https://web.example",
    handle = "window1." + crypto.randomUUID();
  const callbacks = new Map<string, (event: unknown) => void>();
  const owner = {
    id: "window1",
    type: "window",
    postMessage: (message: { range: string }, ports: MessagePort[]) => {
      expect(message.range).toBe("bytes=2-4");
      ports[0].postMessage({
        status,
        headers: [
          ["content-range", status === 206 ? "bytes 2-4/10" : "bytes */2"],
          ["content-type", "video/mp4"],
        ],
        body: status === 206 ? "abc" : null,
      });
      ports[0].close();
    },
  };
  const clientLookup = vi.fn(async () => owner);
  new Function("self", worker)({
    location: { origin },
    clients: { get: clientLookup },
    addEventListener: (name: string, cb: (event: unknown) => void) => callbacks.set(name, cb),
  });
  const response = await new Promise<Response>((resolve) =>
    callbacks.get("fetch")!({
      request: new Request(origin + "/__pca_media/" + handle, { headers: { Range: "bytes=2-4" } }),
      respondWith: resolve,
    }),
  );
  expect(clientLookup).toHaveBeenCalledWith(owner.id);
  expect(response.status).toBe(status);
  expect(response.headers.get("content-range")).toBe(status === 206 ? "bytes 2-4/10" : "bytes */2");
  expect(await response.text()).toBe(status === 206 ? "abc" : "");
});

it("obtains fresh room tickets on reconnect and routes binary and presence events", async () => {
  const { AccountRoom } = await import("../tunnel/room");
  const { hex } = await import("../tunnel/crypto");
  vi.useFakeTimers();
  class Socket {
    static opened: Socket[] = [];
    readyState = 0;
    binaryType = "";
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (msg: { data: unknown }) => void;
    send = vi.fn();
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
    constructor(readonly url: URL) {
      Socket.opened.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  const ticket = vi.fn(async () => ({ ticket: "one-shot", room_url: "/api/cp/room" }));
  const room = new AccountRoom("aa".repeat(16), ticket, "https://control.example");
  try {
    await room.connect();
    const socket = Socket.opened[0],
      presence = vi.fn(),
      binary = vi.fn();
    expect(socket.url.toString()).toBe("wss://control.example/api/cp/room?ticket=one-shot");
    room.addEventListener("presence.snapshot", presence);
    room.addEventListener("binary", binary);
    socket.onmessage?.({ data: '{"type":"presence.snapshot","endpoints":[]}' });
    expect(presence).toHaveBeenCalledTimes(1);
    room.send(2, "bb".repeat(16), Uint8Array.of(77));
    const bytes = socket.send.mock.calls[0][0] as Uint8Array;
    expect(hex(bytes)).toBe("02" + "bb".repeat(16) + "aa".repeat(16) + "4d");
    bytes.fill(0xaa, 1, 17);
    bytes.fill(0xbb, 17, 33);
    socket.onmessage?.({ data: bytes.buffer });
    expect(binary.mock.calls[0][0].detail).toMatchObject({
      from: "bb".repeat(16),
      kind: 2,
      payload: Uint8Array.of(77),
    });
    expect(room.hasPresence).toBe(true);
    socket.onmessage?.({ data: JSON.stringify({ type: "presence.update", fp: "peer", online: true }) });
    expect(room.isPeerOnline("peer")).toBe(true);
    await vi.advanceTimersByTimeAsync(25000);
    expect(socket.send).toHaveBeenCalledWith("ping");
    socket.close();
    expect(room.hasPresence).toBe(false);
    expect(room.isPeerOnline("peer")).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(ticket).toHaveBeenCalledTimes(2);
  } finally {
    room.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
it("revokes fallback Blob URLs and neutralizes active MIME types", async () => {
  const { mux } = setup(),
    transport = new TunnelTransport(mux);
  vi.spyOn(transport, "fetch").mockResolvedValue(
    new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }),
  );
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const link = await transport.blobUrl("/api/files/test.svg");
  expect((await fetch(link)).headers.get("content-type")).toBe("application/octet-stream");
  transport.close();
  expect(revoke).toHaveBeenCalledWith(link);
  revoke.mockRestore();
});

it.each(["ticket", "socket"])("uses one deadline for room ticket and socket (%s hangs)", async phase => {
  const { AccountRoom } = await import("../tunnel/room");
  vi.useFakeTimers();
  const close = vi.fn();
  const construct = vi.fn();
  vi.stubGlobal("WebSocket", class { close = close; constructor() { construct(); } });
  let deliver!: (ticket: { ticket: string; room_url: string }) => void;
  const ticket = vi.fn(() => new Promise<{ ticket: string; room_url: string }>(resolve => { deliver = resolve; }));
  const room = new AccountRoom("self", ticket, "https://cp.example", 100);
  try {
    const result = expect(room.connect()).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(80);
    const grant = { ticket: "token", room_url: "/room" };
    if (phase === "socket") deliver(grant);
    await vi.advanceTimersByTimeAsync(20);
    await result;
    if (phase === "ticket") deliver(grant);
    await vi.advanceTimersByTimeAsync(0);
    expect(close).toHaveBeenCalledTimes(phase === "socket" ? 1 : 0);
    expect(construct).toHaveBeenCalledTimes(phase === "socket" ? 1 : 0);
    await vi.advanceTimersByTimeAsync(500);
    expect(ticket).toHaveBeenCalledTimes(2);
  } finally {
    room.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it.each(["known", "presence.snapshot", "presence.update"])("abandons offline peer immediately: %s", async mode => {
  const { connectTunnel } = await import("../tunnel/transport");
  const { generateKey } = await import("../tunnel/crypto");
  const peer = "bb".repeat(16);
  const room = Object.assign(new EventTarget(), {
    connect: async () => {}, hasPresence: mode === "known", isPeerOnline: () => false,
    send: vi.fn(() => room.dispatchEvent(new CustomEvent(mode, { detail: { endpoints: [], fp: peer, online: false } }))),
  });
  const remove = vi.spyOn(room, "removeEventListener");
  await expect(connectTunnel(room as unknown as import("../tunnel/room").AccountRoom, peer, "account", "device",
    await generateKey("Ed25519"), { seq: 0, hash: "" }, async () => {})).rejects.toThrow("Peer offline");
  expect(room.send).toHaveBeenCalledTimes(mode === "known" ? 0 : 1);
  if (mode !== "known") expect(remove.mock.calls.map(([name]) => name).sort())
    .toEqual(["binary", "disconnect", "presence.snapshot", "presence.update"]);
});

it.each([1000, 4003] as const)("ignores a stale socket close (%s) after a replacement socket is already open", async closeCode => {
  const { AccountRoom } = await import("../tunnel/room");
  vi.useFakeTimers();
  class Socket {
    static opened: Socket[] = [];
    readyState = 0;
    binaryType = "";
    onopen?: () => void;
    onclose?: (ev?: { code: number; reason: string }) => void;
    onmessage?: (msg: { data: unknown }) => void;
    send = vi.fn();
    close() { this.readyState = 3; }
    constructor(readonly url: URL) {
      Socket.opened.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  const ticket = vi.fn(async () => ({ ticket: "tok-" + Socket.opened.length, room_url: "/api/cp/room" }));
  const room = new AccountRoom("aa".repeat(16), ticket, "https://control.example");
  const onDisconnect = vi.fn();
  const onEvicted = vi.fn();
  room.addEventListener("disconnect", onDisconnect);
  room.addEventListener("evicted", onEvicted);
  try {
    await room.connect();
    const first = Socket.opened[0];
    // Old socket enters CLOSING before its onclose fires; another retry reconnects and opens socket #2.
    first.readyState = 2;
    await room.connect();
    // Replacing the closing socket must immediately notify old tunnels to close and re-handshake.
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    onDisconnect.mockClear();

    const second = Socket.opened[1];
    expect(second.readyState).toBe(1);
    second.onmessage?.({ data: JSON.stringify({ type: "presence.snapshot", endpoints: [{ fp: "bb".repeat(16) }] }) });
    expect(room.hasPresence).toBe(true);

    // Now the stale socket finishes closing (normal 1000 or 4003): must NOT clobber socket #2 or new tunnels.
    first.readyState = 3;
    first.onclose?.({ code: closeCode, reason: "stale" });

    expect(onDisconnect).not.toHaveBeenCalled();
    expect(onEvicted).not.toHaveBeenCalled();
    expect(room.hasPresence).toBe(true);
    expect(room.isPeerOnline("bb".repeat(16))).toBe(true);
    room.send(2, "bb".repeat(16), Uint8Array.of(9));
    expect(second.send).toHaveBeenCalledTimes(1);

    // Advance heartbeat interval: only socket #2 receives ping, stale socket #1 heartbeat was stopped.
    await vi.advanceTimersByTimeAsync(25000);
    expect(first.send).not.toHaveBeenCalledWith("ping");
    expect(second.send).toHaveBeenCalledWith("ping");
  } finally {
    room.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("closes a half-open AccountRoom socket when pong times out and reconnects with a fresh ticket", async () => {
  const { AccountRoom } = await import("../tunnel/room");
  vi.useFakeTimers();
  class Socket {
    static opened: Socket[] = [];
    readyState = 0;
    binaryType = "";
    onopen?: () => void;
    onclose?: (ev?: { code: number; reason: string }) => void;
    onmessage?: (msg: { data: unknown }) => void;
    send = vi.fn();
    close() {
      this.readyState = 3;
      this.onclose?.({ code: 1006, reason: "" });
    }
    constructor(readonly url: URL) {
      Socket.opened.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  const ticket = vi.fn(async () => ({ ticket: "tok-" + Socket.opened.length, room_url: "/api/cp/room" }));
  const room = new AccountRoom("aa".repeat(16), ticket, "https://control.example");
  const onDisconnect = vi.fn();
  room.addEventListener("disconnect", onDisconnect);
  try {
    await room.connect();
    const first = Socket.opened[0];
    // First ping receives pong -> stays open
    await vi.advanceTimersByTimeAsync(25000);
    expect(first.send).toHaveBeenCalledWith("ping");
    first.onmessage?.({ data: "pong" });
    await vi.advanceTimersByTimeAsync(15000);
    expect(first.readyState).toBe(1);
    expect(onDisconnect).not.toHaveBeenCalled();

    // Next ping gets no pong (half-open TCP) -> closed after 15s watchdog and retried
    await vi.advanceTimersByTimeAsync(10000);
    expect(first.send).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15000);
    expect(first.readyState).toBe(3);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(ticket).toHaveBeenCalledTimes(2);
    expect(Socket.opened).toHaveLength(2);
  } finally {
    room.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("tears down an established TunnelTransport when peer presence drops offline", async () => {
  const { connectTunnel } = await import("../tunnel/transport");
  const { generateKey, respond, finishServer, json, parse } = await import("../tunnel/crypto");
  const peerFp = "bb".repeat(16);
  const serverId = await generateKey("Ed25519");
  const clientId = await generateKey("Ed25519");
  const head = { seq: 0, hash: "0".repeat(64) };
  let serverState: Awaited<ReturnType<typeof respond>> | undefined;
  const room = Object.assign(new EventTarget(), {
    connect: async () => {},
    hasPresence: true,
    isPeerOnline: () => true,
    send: vi.fn((kind: number, _to: string, data: Uint8Array) => {
      if (kind === 1) {
        const msg = parse(data);
        if (msg.t === "c1") {
          void respond(msg, serverId, head).then((st) => {
            serverState = st;
            room.dispatchEvent(new CustomEvent("binary", { detail: { from: peerFp, kind: 1, payload: json(st.s1) } }));
          });
        } else if (msg.t === "c2" && serverState) {
          void finishServer(serverState, msg, async () => {});
        }
      }
    }),
  });
  const transport = await connectTunnel(
    room as unknown as import("../tunnel/room").AccountRoom,
    peerFp,
    "acct",
    "dev-1",
    clientId,
    head,
    async () => {},
  );
  const pending = transport.fetch("/api/events");
  room.dispatchEvent(new CustomEvent("presence.update", { detail: { fp: peerFp, online: false } }));
  await expect(pending).rejects.toThrow("Tunnel closed");
  transport.close();
});

it("queues a 17th concurrent MuxClient fetch until a stream slot opens and times out idle SSE", async () => {
  vi.useFakeTimers();
  try {
    const { mux, receive, headers } = setup();
    const responses = Array.from({ length: 16 }, () => mux.fetch("/api/ping"));
    const queued = mux.fetch("/api/queued");
    await Promise.resolve();
    // Complete stream 1 so slot frees up for stream 33
    headers(1);
    receive(P.MUX_END, 1);
    await (await responses[0]).arrayBuffer();
    await vi.waitFor(() => {
      headers(33);
      receive(P.MUX_END, 33);
    });
    expect((await queued).status).toBe(200);
    mux.drop();
    await Promise.allSettled(responses);

    // Idle SSE watchdog fires onError once if no heartbeat arrives
    const { openSse } = await import("../tunnel/mux");
    const handlers = { onOpen: vi.fn(), onMessage: vi.fn(), onError: vi.fn() };
    const handle = openSse(
      async () =>
        new Response(
          new ReadableStream({
            start() {},
          }),
          { status: 200 },
        ),
      "/api/events",
      handlers,
      1000,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(handlers.onOpen).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(handlers.onError).toHaveBeenCalledTimes(1);
    handle.close();
  } finally {
    vi.useRealTimers();
  }
});

it("directTunnelCandidates filters mixed content on HTTPS and connectBestTunnel races direct E2EE WSS before relay fallback", async () => {
  const { clearDirectHintCooldowns, connectBestTunnel, directTunnelCandidates } = await import("../tunnel/transport");
  const { generateKey, respond, finishServer, json, parse } = await import("../tunnel/crypto");
  clearDirectHintCooldowns();

  // On HTTPS hosted page, plain HTTP LAN hints are excluded; Tailscale HTTPS and direct HTTPS are kept & ranked
  expect(
    directTunnelCandidates(
      [
        { kind: "lan", url: "http://192.168.1.8:8787" },
        { kind: "direct", url: "https://vps.example.com" },
        { kind: "tailscale", url: "https://mac.tail.ts.net" },
      ],
      "https://serviceagent.bbfss.net",
    ),
  ).toEqual([
    { kind: "tailscale", httpUrl: "https://mac.tail.ts.net", wsUrl: "wss://mac.tail.ts.net/api/tunnel" },
    { kind: "direct", httpUrl: "https://vps.example.com", wsUrl: "wss://vps.example.com/api/tunnel" },
  ]);

  const peerFp = "cc".repeat(16);
  const serverId = await generateKey("Ed25519");
  const clientId = await generateKey("Ed25519");
  const head = { seq: 0, hash: "0".repeat(64) };
  let directShouldFail = false;

  class MockDirectWs {
    readyState = 0;
    binaryType = "";
    onopen?: () => void;
    onmessage?: (ev: { data: unknown }) => void;
    onerror?: () => void;
    onclose?: () => void;
    private state?: Awaited<ReturnType<typeof respond>>;
    constructor(readonly url: string) {
      queueMicrotask(() => {
        if (directShouldFail) {
          this.readyState = 3;
          this.onerror?.();
          this.onclose?.();
          return;
        }
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(raw: string | Uint8Array) {
      if (typeof raw === "string") {
        const msg = JSON.parse(raw);
        if (msg.t === "c1") {
          void respond(msg, serverId, head).then((st) => {
            this.state = st;
            this.onmessage?.({ data: JSON.stringify(st.s1) });
          });
        } else if (msg.t === "c2" && this.state) {
          void finishServer(this.state, msg, async () => {});
        }
      }
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }
  vi.stubGlobal("WebSocket", MockDirectWs);

  const relayRoom = Object.assign(new EventTarget(), {
    connect: async () => {},
    hasPresence: true,
    isPeerOnline: () => true,
    send: vi.fn((kind: number, _to: string, data: Uint8Array) => {
      if (kind === 1) {
        const msg = parse(data);
        if (msg.t === "c1") {
          void respond(msg, serverId, head).then((st) => {
            relayRoom.dispatchEvent(new CustomEvent("binary", { detail: { from: peerFp, kind: 1, payload: json(st.s1) } }));
          });
        }
      }
    }),
  });

  try {
    // 1. Direct WSS succeeds -> wins without touching Cloud Relay!
    const directTr = await connectBestTunnel(
      relayRoom as unknown as import("../tunnel/room").AccountRoom,
      peerFp,
      "acc-1",
      "dev-1",
      clientId,
      head,
      async () => {},
      [{ kind: "tailscale", url: "https://mac.tail.ts.net" }],
      { pageOrigin: "https://serviceagent.bbfss.net", directTimeoutMs: 1000 },
    );
    expect(directTr.routeKind).toBe("tailscale");
    expect(directTr.routeUrl).toBe("https://mac.tail.ts.net");
    expect(relayRoom.send).not.toHaveBeenCalled();
    directTr.close();

    // 2. Direct WSS fails -> seamlessly falls back to Cloud AccountRoom Relay!
    clearDirectHintCooldowns();
    directShouldFail = true;
    const fallbackTr = await connectBestTunnel(
      relayRoom as unknown as import("../tunnel/room").AccountRoom,
      peerFp,
      "acc-1",
      "dev-1",
      clientId,
      head,
      async () => {},
      [{ kind: "direct", url: "https://vps.example.com" }],
      { pageOrigin: "https://serviceagent.bbfss.net", directTimeoutMs: 1000 },
    );
    expect(fallbackTr.routeKind).toBe("connect");
    expect(relayRoom.send).toHaveBeenCalled();
    fallbackTr.close();
  } finally {
    clearDirectHintCooldowns();
    vi.unstubAllGlobals();
  }
});
