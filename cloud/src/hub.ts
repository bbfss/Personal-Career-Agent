import {
  decodeEnvelope, encodeEnvelope, parseSignal, validateIdentity, validateNotice, MAX_FRAME_BYTES,
} from "./room/protocol.ts";
import type { Endpoint, FleetNotice, RoomIdentity } from "./room/protocol.ts";
import type { Attachment, CountRelay, RoomNamespace, RoomSocket } from "./room/types.ts";

export interface OnlineSnapshot {
  online_fps: string[];
  online_key_fps: string[];
  counts_by_key_fp: Record<string, number>;
}

export interface RoomHub {
  /** Caller supplies the authenticated, consumed ticket identity. */
  upgrade(request: Request, identity: RoomIdentity): Promise<Response>;
  notify(account: string, notice: FleetNotice, to_fp?: string): Promise<void>;
  evict?(account: string, fp: string, deviceId?: string | null): Promise<void>;
  onlineSnapshot?(account: string): Promise<OnlineSnapshot>;
}

export class DurableObjectRoomHub implements RoomHub {
  private rooms: RoomNamespace;
  constructor(rooms: RoomNamespace) { this.rooms = rooms; }

  async upgrade(request: Request, identity: RoomIdentity) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response("WebSocket upgrade required", { status: 426 });
    validateIdentity(identity);
    const room = this.rooms.get(this.rooms.idFromName(identity.account_id));
    return room.fetch(new Request("https://room.internal/join", { headers: {
      Upgrade: "websocket", "X-Room-Identity": encodeURIComponent(JSON.stringify(identity)),
    } }));
  }

  async notify(account: string, notice: FleetNotice, to_fp?: string) {
    validateNotice(notice, to_fp);
    const room = this.rooms.get(this.rooms.idFromName(account));
    const res = await room.fetch(new Request("https://room.internal/notify", {
      method: "POST", body: JSON.stringify({ account, notice, to_fp }),
    }));
    if (!res.ok) throw new Error("Room notification failed: " + res.status);
  }

  async evict(account: string, fp: string, deviceId?: string | null) {
    const room = this.rooms.get(this.rooms.idFromName(account));
    const res = await room.fetch(new Request("https://room.internal/evict", {
      method: "POST", body: JSON.stringify({ account, fp, device_id: deviceId ?? null }),
    }));
    if (!res.ok) throw new Error("Room eviction failed: " + res.status);
  }

  async onlineSnapshot(account: string): Promise<OnlineSnapshot> {
    const room = this.rooms.get(this.rooms.idFromName(account));
    const res = await room.fetch(new Request("https://room.internal/online", { method: "GET" }));
    if (!res.ok) return { online_fps: [], online_key_fps: [], counts_by_key_fp: {} };
    return (await res.json()) as OnlineSnapshot;
  }
}

export class RoomFull extends Error {}
export const MAX_DEVICE_SOCKETS = 32;
export const MAX_CLIENT_SOCKETS = 64;
export const MAX_CLIENT_TABS_PER_KEY = 8;
const BURST = 512;
const TOKENS_PER_SECOND = 256;

function endpoint(id: RoomIdentity): Endpoint {
  const out: Endpoint = { fp: id.fp, kind: id.kind, device_id: id.device_id, route_hints: id.route_hints };
  if (id.key_fp !== undefined) out.key_fp = id.key_fp;
  return out;
}

/** One routing table per account. Only the socket attachment survives DO hibernation. */
export class RoomRouter<S extends RoomSocket> {
  readonly members = new Map<S, Attachment>();
  private count?: CountRelay;
  private save: (socket: S, data: Attachment | null) => void;
  constructor(count?: CountRelay, save = (_socket: S, _data: Attachment | null) => {}) {
    this.count = count;
    this.save = save;
  }

  onlineSnapshot(): OnlineSnapshot {
    const fps = new Set<string>();
    const keyFps = new Set<string>();
    const counts: Record<string, number> = {};
    for (const { identity } of this.members.values()) {
      fps.add(identity.fp);
      const kfp = identity.key_fp ?? identity.fp;
      keyFps.add(kfp);
      counts[kfp] = (counts[kfp] ?? 0) + 1;
    }
    return {
      online_fps: [...fps],
      online_key_fps: [...keyFps],
      counts_by_key_fp: counts,
    };
  }

  join(socket: S, id: RoomIdentity, accept = () => {}) {
    validateIdentity(id);
    let deviceCount = 0;
    let clientCount = 0;
    let sameClientKeyCount = 0;
    const incomingKeyFp = id.key_fp ?? id.fp;
    for (const member of this.members.values()) {
      if (member.identity.account_id !== id.account_id) throw new Error("Account mismatch");
      if (member.identity.kind === "device") deviceCount++;
      else {
        clientCount++;
        if ((member.identity.key_fp ?? member.identity.fp) === incomingKeyFp) sameClientKeyCount++;
      }
    }
    if (id.kind === "device" && deviceCount >= MAX_DEVICE_SOCKETS) throw new RoomFull("Device room quota reached");
    if (id.kind === "client" && (clientCount >= MAX_CLIENT_SOCKETS || sameClientKeyCount >= MAX_CLIENT_TABS_PER_KEY))
      throw new RoomFull("Client room quota reached");
    if (this.members.has(socket)) throw new Error("Socket already joined");
    const attachment = { identity: structuredClone(id), tokens: BURST, updated: Date.now() };
    accept();
    try { this.save(socket, attachment); }
    catch (error) {
      socket.close(1011, "Unable to persist room identity");
      throw error;
    }
    this.members.set(socket, attachment);
    const online = new Map<string, Endpoint>();
    for (const { identity } of this.members.values()) online.set(identity.fp, endpoint(identity));
    if (this.deliver(socket, JSON.stringify({ type: "presence.snapshot", endpoints: [...online.values()] })))
      this.presence(id, true, socket);
  }

  private deliver(socket: S, frame: string | Uint8Array) {
    try { socket.send(frame); return true; }
    catch { this.disconnect(socket, 1011, "Delivery failed"); return false; }
  }

  private presence(id: RoomIdentity, online: boolean, except?: S) {
    const frame = JSON.stringify({ type: "presence.update", ...endpoint(id), online });
    for (const peer of this.members.keys()) if (peer !== except) this.deliver(peer, frame);
  }

  leave(socket: S) {
    const member = this.members.get(socket);
    if (!member) return;
    this.members.delete(socket);
    this.save(socket, null);
    const remaining = [...this.members.values()].find(m => m.identity.fp === member.identity.fp);
    this.presence(remaining?.identity ?? member.identity, !!remaining);
  }

  private disconnect(socket: S, code: number, reason: string) {
    this.leave(socket);
    socket.close(code, reason);
  }

  notify(account: string, notice: FleetNotice, to_fp?: string) {
    validateNotice(notice, to_fp);
    const frame = JSON.stringify(notice);
    for (const [socket, { identity }] of this.members) {
      if (identity.account_id === account && (!to_fp || identity.fp === to_fp)) this.deliver(socket, frame);
    }
  }

  evict(account: string, fp: string, deviceId?: string | null) {
    for (const [socket, { identity }] of [...this.members.entries()]) {
      if (
        identity.account_id === account &&
        (identity.fp === fp ||
          identity.key_fp === fp ||
          (!!deviceId && identity.device_id === deviceId))
      ) {
        this.disconnect(socket, 4003, "Member removed");
      }
    }
  }

  async receive(socket: S, input: string | ArrayBuffer | Uint8Array) {
    const member = this.members.get(socket);
    if (!member) return;
    if (input === "ping") { this.deliver(socket, "pong"); return; }
    const now = Date.now();
    const tokens = Math.min(BURST, member.tokens + Math.max(0, now - member.updated) * TOKENS_PER_SECOND / 1000);
    if (tokens < 1) return this.disconnect(socket, 1008, "Rate limit");
    member.tokens = tokens - 1;
    member.updated = now;
    this.save(socket, member);

    let frame: Uint8Array | string;
    let target: string;
    try {
      if (typeof input === "string") {
        const signal = parseSignal(input, member.identity.fp);
        target = signal.to_fp;
        frame = JSON.stringify(signal);
      } else {
        const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
        const envelope = decodeEnvelope(bytes);
        target = envelope.to_fp;
        frame = encodeEnvelope(envelope.kind, target, member.identity.fp, envelope.payload);
      }
    } catch {
      const size = typeof input === "string" ? input.length : input.byteLength;
      return this.disconnect(socket, size > MAX_FRAME_BYTES ? 1009 : 1002, "Invalid room frame");
    }
    let bytesDelivered = 0;
    for (const [peer, { identity }] of this.members) {
      if (identity.account_id === member.identity.account_id && identity.fp === target) {
        if (this.deliver(peer, frame) && typeof frame !== "string") bytesDelivered += frame.byteLength;
      }
    }
    if (bytesDelivered) await this.count?.(member.identity.account_id, new Date(now).toISOString().slice(0, 10), bytesDelivered);
  }
}

export interface RoomConnection {
  message(input: string | ArrayBuffer | Uint8Array): Promise<void>;
  close(): void;
}

type NodeUpgrade = (request: Request, connect: (socket: RoomSocket) => RoomConnection) => Promise<Response>;

export class MemoryRoomHub implements RoomHub {
  private rooms = new Map<string, RoomRouter<RoomSocket>>();
  private count?: CountRelay;
  private upgradeSocket?: NodeUpgrade;
  constructor(count?: CountRelay, upgradeSocket?: NodeUpgrade) {
    this.count = count;
    this.upgradeSocket = upgradeSocket;
  }

  async upgrade(request: Request, identity: RoomIdentity) {
    if (!this.upgradeSocket || request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response("WebSocket upgrade required", { status: 426 });
    return this.upgradeSocket(request, socket => this.connect(identity, socket));
  }

  connect(identity: RoomIdentity, socket: RoomSocket): RoomConnection {
    validateIdentity(identity);
    const account = identity.account_id;
    const room = this.rooms.get(account) ?? new RoomRouter(this.count);
    room.join(socket, identity);
    this.rooms.set(account, room);
    return {
      message: input => room.receive(socket, input),
      close: () => {
        room.leave(socket);
        if (!room.members.size && this.rooms.get(account) === room) this.rooms.delete(account);
      },
    };
  }

  async notify(account: string, notice: FleetNotice, to_fp?: string) {
    validateNotice(notice, to_fp);
    this.rooms.get(account)?.notify(account, notice, to_fp);
  }

  async evict(account: string, fp: string, deviceId?: string | null) {
    const room = this.rooms.get(account);
    if (!room) return;
    room.evict(account, fp, deviceId);
    if (!room.members.size && this.rooms.get(account) === room) this.rooms.delete(account);
  }

  async onlineSnapshot(account: string): Promise<OnlineSnapshot> {
    const room = this.rooms.get(account);
    return room ? room.onlineSnapshot() : { online_fps: [], online_key_fps: [], counts_by_key_fp: {} };
  }
}
