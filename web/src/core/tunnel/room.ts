import { join, unhex, hex } from "./crypto";
import { ROOM_MAX_FRAME_BYTES } from "../cp-types";

export interface RoomTicket {
  ticket: string;
  room_url: string;
}
export class AccountRoom extends EventTarget {
  private socket?: WebSocket;
  private pending?: Promise<void>;
  private stopped = false;
  private timer?: ReturnType<typeof setTimeout>;
  private delay = 500;
  constructor(
    readonly fp: string,
    private ticket: () => Promise<RoomTicket>,
    private base: string,
  ) {
    super();
  }
  connect() {
    if (this.stopped) return Promise.reject(Error("Room closed"));
    if (this.socket?.readyState === 1) return Promise.resolve();
    return (this.pending ??= this.open()
      .catch((e) => {
        this.retry();
        throw e;
      })
      .finally(() => {
        this.pending = undefined;
      }));
  }
  private async open() {
    const ticket = await this.ticket();
    if (this.stopped) throw Error("Room closed");
    const url = new URL(ticket.room_url, this.base);
    url.protocol = url.protocol === "http:" || url.protocol === "ws:" ? "ws:" : "wss:";
    url.searchParams.set("ticket", ticket.ticket);
    const ws = new WebSocket(url);
    this.socket = ws;
    ws.binaryType = "arraybuffer";
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => {
        this.delay = 500;
        resolve();
      };
      ws.onerror = () => reject(Error("Room connection failed"));
      ws.onclose = (ev) => {
        reject(Error("Room closed"));
        if (ev?.code === 4003) {
          this.stopped = true;
          clearTimeout(this.timer);
          this.dispatchEvent(new CustomEvent("evicted", { detail: { code: ev.code, reason: ev.reason } }));
          return;
        }
        this.dispatchEvent(new Event("disconnect"));
        this.retry();
      };
      ws.onmessage = ({ data }) => {
        try {
          if (typeof data === "string") {
            if (data === "pong") return;
            const message = JSON.parse(data),
              type = message.type ?? message.t;
            if (typeof type === "string" && /^(presence\.|fleet\.|signal$)/.test(type))
              this.dispatchEvent(new CustomEvent(type, { detail: message }));
          } else {
            const b = new Uint8Array(data);
            if (
              b.length < 33 ||
              b.length > ROOM_MAX_FRAME_BYTES ||
              ![1, 2].includes(b[0]) ||
              hex(b.slice(1, 17)) !== this.fp
            )
              throw Error("Invalid envelope");
            this.dispatchEvent(
              new CustomEvent("binary", {
                detail: { from: hex(b.slice(17, 33)), kind: b[0], payload: b.slice(33) },
              }),
            );
          }
        } catch {
          ws.close(1002);
        }
      };
    });
  }
  private retry() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.connect().catch(() => {}), this.delay);
    this.delay = Math.min(30000, this.delay * 2);
  }
  send(kind: 1 | 2, to: string, data: Uint8Array) {
    if (
      !this.socket ||
      this.socket.readyState !== 1 ||
      to.length !== 32 ||
      this.fp.length !== 32 ||
      data.length + 33 > ROOM_MAX_FRAME_BYTES
    )
      throw Error("Room unavailable");
    this.socket.send(join(Uint8Array.of(kind), unhex(to), unhex(this.fp), data));
  }
  close() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.socket?.close();
  }
}
