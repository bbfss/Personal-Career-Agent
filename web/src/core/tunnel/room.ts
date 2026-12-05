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
  private stopHeartbeat?: () => void;
  private onlineFps = new Set<string>();
  private presenceSynced = false;
  private cancelOpen?: () => void;
  get hasPresence() { return this.presenceSynced; }
  isPeerOnline(fp: string) { return this.onlineFps.has(fp); }
  private resetPresence() {
    this.stopHeartbeat?.();
    this.stopHeartbeat = undefined;
    this.onlineFps.clear();
    this.presenceSynced = false;
  }
  constructor(
    readonly fp: string,
    private ticket: () => Promise<RoomTicket>,
    private base: string,
    private connectTimeoutMs = 10000,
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
    const controller = new AbortController();
    this.cancelOpen = () => controller.abort(Error("Room closed"));
    const timeout = setTimeout(() => controller.abort(Error("Room connection timed out")), this.connectTimeoutMs);
    const aborted = new Promise<never>((_, reject) =>
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }));
    let ws: WebSocket | undefined;
    let wsHeartbeat: ReturnType<typeof setInterval> | undefined;
    let wsPongTimer: ReturnType<typeof setTimeout> | undefined;
    const clearPongTimer = () => {
      clearTimeout(wsPongTimer);
      wsPongTimer = undefined;
    };
    const stopWsHeartbeat = () => {
      clearInterval(wsHeartbeat);
      wsHeartbeat = undefined;
      clearPongTimer();
    };
    try {
      const ticketPromise = this.ticket();
      void ticketPromise.catch(() => {});
      const ticket = await Promise.race([ticketPromise, aborted]);
      controller.signal.throwIfAborted();
      const url = new URL(ticket.room_url, this.base);
      url.protocol = url.protocol === "http:" || url.protocol === "ws:" ? "ws:" : "wss:";
      url.searchParams.set("ticket", ticket.ticket);
      const prev = this.socket;
      if (prev) {
        this.resetPresence();
        this.socket = undefined;
        this.dispatchEvent(new Event("disconnect"));
      }
      ws = new WebSocket(url);
      const current = ws;
      this.socket = current;
      current.binaryType = "arraybuffer";
      const opened = new Promise<void>((resolve, reject) => {
        current.onopen = () => {
          if (this.socket !== current) {
            stopWsHeartbeat();
            current.close();
            reject(Error("Room closed"));
            return;
          }
          this.delay = 500;
          wsHeartbeat = setInterval(() => {
            if (this.socket !== current || current.readyState !== 1) {
              stopWsHeartbeat();
              return;
            }
            clearPongTimer();
            wsPongTimer = setTimeout(() => {
              if (this.socket === current) current.close();
            }, 15000);
            try { current.send("ping"); } catch { clearPongTimer(); current.close(); }
          }, 25000);
          this.stopHeartbeat = stopWsHeartbeat;
          resolve();
        };
        current.onerror = () => {
          if (this.socket === current) reject(Error("Room connection failed"));
        };
        current.onclose = (ev) => {
          stopWsHeartbeat();
          reject(Error("Room closed"));
          if (this.socket !== current) return;
          this.resetPresence();
          this.socket = undefined;
          if (ev?.code === 4003) {
            this.stopped = true;
            clearTimeout(this.timer);
            this.dispatchEvent(new CustomEvent("evicted", { detail: { code: ev.code, reason: ev.reason } }));
            return;
          }
          this.dispatchEvent(new Event("disconnect"));
          this.retry();
        };
        current.onmessage = ({ data }) => {
          if (this.socket !== current) return;
          clearPongTimer();
          try {
            if (typeof data === "string") {
              if (data === "pong") return;
              const message = JSON.parse(data),
                type = message.type ?? message.t;
              if (type === "presence.snapshot") {
                this.onlineFps = new Set(message.endpoints.map((e: { fp: string }) => e.fp));
                this.presenceSynced = true;
              } else if (type === "presence.update") {
                if (message.online) this.onlineFps.add(message.fp);
                else this.onlineFps.delete(message.fp);
              }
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
            current.close(1002);
          }
        };
      });
      await Promise.race([opened, aborted]);
    } catch (error) {
      stopWsHeartbeat();
      if (ws) {
        ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
        if (this.socket === ws) {
          this.socket = undefined;
          this.resetPresence();
        }
        ws.close();
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      this.cancelOpen = undefined;
    }
  }
  private retry() {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.connect().catch(() => {});
    }, this.delay);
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
    this.resetPresence();
    this.cancelOpen?.();
    clearTimeout(this.timer);
    this.socket?.close();
  }
}
