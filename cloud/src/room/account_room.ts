import { RoomFull, RoomRouter } from "../hub.ts";
import type { FleetNotice, RoomIdentity } from "./protocol.ts";
import type { CountRelay, HibernatingSocket, RoomState } from "./types.ts";

declare const WebSocketPair: new () => { 0: WebSocket; 1: HibernatingSocket };
declare const WebSocketRequestResponsePair: new (request: string, response: string) =>
  { request: string; response: string };

interface RoomEnv {
  countRelayBytes?: CountRelay;
  DB?: { prepare(sql: string): { bind(...params: (string | number)[]): { run(): Promise<unknown> } } };
}

export class AccountRoom {
  private state: RoomState;
  private room: RoomRouter<HibernatingSocket>;

  private pending = new Map<string, number>();
  private pendingBytes = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private db?: RoomEnv["DB"];

  constructor(state: RoomState, env: RoomEnv) {
    this.state = state;
    this.db = env.DB;
    const count: CountRelay | undefined = env.countRelayBytes ?? (this.db && ((account, day, bytes) => {
      this.buffer(account + "\0" + day, bytes);
      if (this.pendingBytes >= 256 * 1024) this.flush();
    }));
    this.room = new RoomRouter(count, (ws, data) => ws.serializeAttachment(data));
    for (const ws of state.getWebSockets()) {
      const data = ws.deserializeAttachment();
      if (data) this.room.members.set(ws, data);
    }
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private buffer(key: string, bytes: number) {
    this.pending.set(key, (this.pending.get(key) ?? 0) + bytes);
    this.pendingBytes += bytes;
    if (this.room.members.size > 0) this.timer ??= setTimeout(() => this.flush(), 5000);
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.pending.size) return;
    const batch = this.pending;
    this.pending = new Map();
    this.pendingBytes = 0;
    const writes = Promise.all([...batch].map(async ([key, bytes]) => {
      const [account, day] = key.split("\0");
      try {
        await this.db!.prepare(
          "INSERT INTO usage_daily(account_id, day, relay_bytes) VALUES (?, ?, ?) " +
          "ON CONFLICT(account_id, day) DO UPDATE SET relay_bytes = relay_bytes + excluded.relay_bytes"
        ).bind(account, day, bytes).run();
      } catch {
        this.buffer(key, bytes);
      }
    }));
    this.state.waitUntil?.(writes);
  }

  accept(socket: HibernatingSocket, identity: RoomIdentity) {
    this.room.join(socket, identity, () => this.state.acceptWebSocket(socket, [identity.kind, identity.fp]));
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/notify" && request.method === "POST") {
      const { account, notice, to_fp } = await request.json() as {
        account: string; notice: FleetNotice; to_fp?: string;
      };
      this.room.notify(account, notice, to_fp);
      return new Response(null, { status: 204 });
    }
    if (path === "/evict" && request.method === "POST") {
      const { account, fp, device_id } = await request.json() as {
        account: string; fp: string; device_id?: string | null;
      };
      this.room.evict(account, fp, device_id);
      return new Response(null, { status: 204 });
    }
    if (path === "/online" && request.method === "GET") {
      return Response.json(this.room.onlineSnapshot());
    }
    if (path !== "/join" || request.method !== "GET") return new Response(null, { status: 404 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
    const pair = new WebSocketPair();
    try {
      const identity = JSON.parse(decodeURIComponent(request.headers.get("X-Room-Identity") ?? ""));
      this.accept(pair[1], identity);
    } catch (error) {
      return new Response("Room admission failed", { status: error instanceof RoomFull ? 429 : 400 });
    }
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
  }

  webSocketMessage(ws: HibernatingSocket, message: string | ArrayBuffer) {
    return this.room.receive(ws, message);
  }

  webSocketClose(ws: HibernatingSocket, code: number) {
    this.room.leave(ws);
    this.flush();
    ws.close(code === 1005 || code === 1006 ? 1000 : code, "");
  }

  webSocketError(ws: HibernatingSocket) {
    this.room.leave(ws);
    this.flush();
    ws.close(1011, "WebSocket error");
  }
}
