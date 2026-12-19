import type { StreamHandlers } from "../platform";
import { platform } from "../platform";
import { MuxClient, UnconfirmedMutation, openSse } from "./mux";
import { begin, finishClient, json, parse, RecordChannel, type Identity } from "./crypto";
import type { FleetHead, RouteHint } from "../cp-types";
import type { AccountRoom } from "./room";

export type TunnelRouteKind = "lan" | "tailscale" | "direct" | "connect";

export interface DeviceTransport {
  fetch(path: string, init?: RequestInit): Promise<Response>;
  openEventStream(path: string, h: StreamHandlers): { close(): void } | null;
  mediaUrl?(path: string): string;
  onMediaReady?: () => void;
  routeKind?: TunnelRouteKind;
  routeUrl?: string;
  close?(): void;
}
export class HttpTransport implements DeviceTransport {
  constructor(readonly base: string) {}
  async fetch(path: string, init?: RequestInit) {
    try {
      return await fetch(this.base + path, init);
    } catch (e) {
      if (!["GET", "HEAD"].includes((init?.method ?? "GET").toUpperCase())) throw new UnconfirmedMutation();
      throw e;
    }
  }
  openEventStream(path: string, h: StreamHandlers) {
    return platform().openEventStream(this.base + path, h);
  }
}
type MediaSource = { transport: TunnelTransport; path: string };
const media = new Map<string, MediaSource>();
let listening = false;
let mediaOwner = "";
export async function prepareMedia() {
  if (typeof navigator === "undefined" || !navigator.serviceWorker) return false;
  if (!listening) {
    navigator.serviceWorker.addEventListener("message", async (event) => {
      const source = media.get(event.data?.handle),
        port = event.ports[0];
      if (!port || event.source !== navigator.serviceWorker.controller) return;
      if (!source) {
        port.postMessage({ status: 404, headers: [], body: null });
        port.close();
        return;
      }
      const ctl = new AbortController();
      let settled = false;
      const deadline = setTimeout(() => ctl.abort(), 30000);
      port.onmessage = (msg) => {
        if (msg.data?.type === "abort") ctl.abort();
      };
      try {
        const res = await source.transport.fetch(source.path, {
          headers: event.data.range ? { Range: event.data.range } : {},
          signal: ctl.signal,
        });
        if (ctl.signal.aborted) {
          void res.body?.cancel().catch(() => {});
          return;
        }
        settled = true;
        port.postMessage(
          { status: res.status, headers: [...res.headers], body: res.body },
          res.body ? [res.body] : [],
        );
      } catch {
        if (!settled && !ctl.signal.aborted) {
          port.postMessage({ status: 502, headers: [], body: null });
        }
      } finally {
        clearTimeout(deadline);
        port.close();
      }
    });
    listening = true;
  }
  await navigator.serviceWorker.register("/pca-media-sw.js");
  await navigator.serviceWorker.ready;
  const controller = navigator.serviceWorker.controller;
  if (!controller) return false;
  const ch = new MessageChannel();
  mediaOwner = await new Promise<string>((resolve) => {
    const timer = setTimeout(() => {
      ch.port1.close();
      resolve("");
    }, 2000);
    ch.port1.onmessage = (e) => {
      clearTimeout(timer);
      ch.port1.close();
      resolve(String(e.data));
    };
    controller.postMessage({ type: "pca.media.owner" }, [ch.port2]);
  });
  return !!mediaOwner;
}
const safeMime = (type: string) =>
  /^(image\/(png|jpeg|gif|webp|avif)|(?:audio|video)\/[a-z0-9.+-]+|application\/pdf)$/i.test(
    type.split(";")[0].trim(),
  );
export class TunnelTransport implements DeviceTransport {
  onMediaReady?: () => void;
  readonly routeKind: TunnelRouteKind;
  readonly routeUrl?: string;
  private loading = new Set<string>();
  readonly paths = new Map<string, string>();
  private blobs = new Set<string>();
  private closed = false;
  constructor(
    readonly mux: MuxClient,
    private disconnect = () => {},
    meta?: { routeKind?: TunnelRouteKind; routeUrl?: string },
  ) {
    this.routeKind = meta?.routeKind ?? "connect";
    this.routeUrl = meta?.routeUrl;
  }
  fetch(path: string, init?: RequestInit) {
    return this.mux.fetch(path, init);
  }
  openEventStream(path: string, h: StreamHandlers) {
    return openSse((p, i) => this.fetch(p, i), path, h);
  }
  mediaUrl(path: string) {
    let url = this.paths.get(path);
    if (!url && mediaOwner && typeof navigator !== "undefined" && navigator.serviceWorker?.controller) {
      const handle = mediaOwner + "." + crypto.randomUUID();
      url = "/__pca_media/" + handle;
      media.set(handle, { transport: this, path });
      this.paths.set(path, url);
    }
    if (!url && !this.loading.has(path) && !this.closed) {
      this.loading.add(path);
      void this.blobUrl(path)
        .then(() => this.onMediaReady?.())
        .catch(() => {})
        .finally(() => this.loading.delete(path));
    }
    return url ?? "";
  }
  async blobUrl(path: string) {
    const res = await this.fetch(path);
    if (!res.ok) throw Error("Media request failed");
    const blob = await res.blob();
    if (this.closed) throw Error("Tunnel closed");
    const url = URL.createObjectURL(
      safeMime(blob.type) ? blob : blob.slice(0, blob.size, "application/octet-stream"),
    );
    this.blobs.add(url);
    this.paths.set(path, url);
    return url;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.disconnect();
    this.mux.drop();
    for (const url of this.paths.values()) {
      const handle = url.slice("/__pca_media/".length);
      media.delete(handle);
    }
    this.paths.clear();
    for (const b of this.blobs) URL.revokeObjectURL(b);
    this.blobs.clear();
  }
}
export async function connectTunnel(
  room: AccountRoom,
  to: string,
  account: string,
  device: string,
  id: Identity,
  head: FleetHead,
  authorize: (pub: string, head: FleetHead) => Promise<void | FleetHead>,
) {
  await room.connect();
  const offline = () => room.hasPresence && !room.isPeerOnline(to);
  if (offline()) throw Error("Peer offline");
  const start = await begin(account, device);
  return new Promise<TunnelTransport>((resolve, reject) => {
    let channel: RecordChannel | undefined,
      transport: TunnelTransport | undefined,
      closed = false;
    let outgoing = Promise.resolve(),
      incoming = Promise.resolve();
    const close = (cause?: unknown) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      stopPresence();
      room.removeEventListener("binary", message);
      room.removeEventListener("disconnect", close);
      channel?.close();
      transport?.close();
      reject(cause instanceof Error ? cause : Error("Tunnel disconnected"));
    };
    const presence = (event: Event) => {
      const msg = (event as CustomEvent).detail;
      const gone = event.type === "presence.snapshot"
        ? !msg.endpoints.some((e: { fp: string }) => e.fp === to)
        : msg.fp === to && msg.online === false;
      if (gone) close(Error("Peer offline"));
    };
    const stopPresence = () => {
      room.removeEventListener("presence.snapshot", presence);
      room.removeEventListener("presence.update", presence);
    };
    const PACE_BURST = 180;
    const PACE_RATE = 100;
    let tokens = PACE_BURST;
    let tokensAt = Date.now();
    const pace = async () => {
      const now = Date.now();
      tokens = Math.min(PACE_BURST, tokens + (Math.max(0, now - tokensAt) * PACE_RATE) / 1000);
      tokensAt = now;
      if (tokens < 1) {
        const waitMs = Math.ceil(((1 - tokens) / PACE_RATE) * 1000);
        await new Promise((r) => setTimeout(r, waitMs));
        const after = Date.now();
        tokens = Math.min(PACE_BURST, tokens + (Math.max(0, after - tokensAt) * PACE_RATE) / 1000);
        tokensAt = after;
      }
      tokens = Math.max(0, tokens - 1);
    };
    const timer = setTimeout(close, 15000);
    const message = (event: Event) => {
      const { from, kind, payload } = (event as CustomEvent).detail;
      if (from !== to) return;
      incoming = incoming
        .then(async () => {
          if (closed) return;
          if (kind === 1 && !channel) {
            const result = await finishClient(start, parse(payload), id, "client", head, authorize);
            if (closed) return;
            channel = new RecordChannel(result.keys, 0);
            room.send(1, to, json(result.c2));
            const mux = new MuxClient(
              (data) =>
                (outgoing = outgoing
                  .then(async () => {
                    if (closed) throw Error("Tunnel disconnected");
                    await pace();
                    if (closed) throw Error("Tunnel disconnected");
                    room.send(2, to, await channel!.seal(data));
                  })
                  .catch((e) => {
                    close();
                    throw e;
                  })),
            );
            transport = new TunnelTransport(mux, close, { routeKind: "connect", routeUrl: "room" });
            clearTimeout(timer);
            resolve(transport);
          } else if (kind === 2 && transport && channel) transport.mux.receive(await channel.open(payload));
          else throw Error("Unexpected relay message");
        })
        .catch(close);
    };
    if (offline()) return close(Error("Peer offline"));
    room.addEventListener("presence.snapshot", presence);
    room.addEventListener("presence.update", presence);
    room.addEventListener("binary", message);
    room.addEventListener("disconnect", close);
    try {
      room.send(1, to, json(start.c1));
    } catch {
      close();
    }
  });
}

const DIRECT_HINT_RANK: Record<RouteHint["kind"], number> = { lan: 0, tailscale: 1, direct: 2 };
const DIRECT_COOLDOWN_MS = 60_000;
const badDirectHints = new Map<string, number>();

export function clearDirectHintCooldowns() {
  badDirectHints.clear();
}

export function directTunnelCandidates(
  hints: readonly RouteHint[],
  pageOrigin?: string,
  now = Date.now(),
): { kind: RouteHint["kind"]; httpUrl: string; wsUrl: string }[] {
  const httpsPage = !!pageOrigin && pageOrigin.startsWith("https:");
  const seen = new Set<string>();
  const out: { rank: number; kind: RouteHint["kind"]; httpUrl: string; wsUrl: string }[] = [];
  for (const h of hints) {
    if (!(h.kind in DIRECT_HINT_RANK)) continue;
    let u: URL;
    try {
      u = new URL(h.url);
    } catch {
      continue;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "ws:" && u.protocol !== "wss:") continue;
    const isSecure = u.protocol === "https:" || u.protocol === "wss:";
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const isLoopback = host === "localhost" || host === "::1" || host.startsWith("127.");
    if (httpsPage && !isSecure && !isLoopback) continue;
    const basePath = u.pathname.replace(/\/+$/, "");
    const wsUrl = `${isSecure ? "wss:" : "ws:"}//${u.host}${basePath}/api/tunnel`;
    const httpUrl = `${isSecure ? "https:" : "http:"}//${u.host}${basePath}`;
    if (seen.has(wsUrl)) continue;
    const failedAt = badDirectHints.get(wsUrl);
    if (failedAt !== undefined && now - failedAt < DIRECT_COOLDOWN_MS) continue;
    seen.add(wsUrl);
    out.push({ rank: DIRECT_HINT_RANK[h.kind], kind: h.kind, httpUrl, wsUrl });
  }
  out.sort((a, b) => a.rank - b.rank);
  return out.map(({ kind, httpUrl, wsUrl }) => ({ kind, httpUrl, wsUrl }));
}

export async function connectDirectTunnel(
  wsUrl: string,
  routeKind: RouteHint["kind"],
  routeUrl: string,
  account: string,
  device: string,
  id: Identity,
  head: FleetHead,
  authorize: (pub: string, head: FleetHead) => Promise<void | FleetHead>,
  timeoutMs = 2500,
): Promise<TunnelTransport> {
  if (typeof WebSocket === "undefined") throw Error("WebSocket unavailable");
  const start = await begin(account, device);
  return new Promise<TunnelTransport>((resolve, reject) => {
    let ws: WebSocket | undefined;
    let channel: RecordChannel | undefined;
    let transport: TunnelTransport | undefined;
    let closed = false;
    let outgoing = Promise.resolve();
    let incoming = Promise.resolve();
    const close = (cause?: unknown) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      if (ws) {
        ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
        try { ws.close(); } catch { /* ignore */ }
      }
      channel?.close();
      transport?.close();
      reject(cause instanceof Error ? cause : Error("Direct tunnel disconnected"));
    };
    const timer = setTimeout(() => close(Error("Direct tunnel timed out")), timeoutMs);
    try {
      ws = new WebSocket(wsUrl);
      ws.binaryType = "arraybuffer";
    } catch (e) {
      close(e);
      return;
    }
    const sock = ws;
    sock.onopen = () => {
      if (closed) return;
      try {
        sock.send(JSON.stringify(start.c1));
      } catch (e) {
        close(e);
      }
    };
    sock.onerror = () => close(Error("Direct tunnel failed"));
    sock.onclose = () => close(Error("Direct tunnel closed"));
    sock.onmessage = ({ data }) => {
      incoming = incoming
        .then(async () => {
          if (closed) return;
          if (!channel && typeof data === "string") {
            const s1 = JSON.parse(data);
            const result = await finishClient(start, s1, id, "client", head, authorize);
            if (closed) return;
            channel = new RecordChannel(result.keys, 0);
            sock.send(JSON.stringify(result.c2));
            const mux = new MuxClient(
              (plain) =>
                (outgoing = outgoing
                  .then(async () => {
                    if (closed || sock.readyState !== 1) throw Error("Direct tunnel disconnected");
                    sock.send(await channel!.seal(plain));
                  })
                  .catch((e) => {
                    close(e);
                    throw e;
                  })),
            );
            transport = new TunnelTransport(mux, close, { routeKind, routeUrl });
            clearTimeout(timer);
            resolve(transport);
          } else if (channel && transport && typeof data !== "string") {
            const bytes = data instanceof Uint8Array
              ? data
              : data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(await (data as Blob).arrayBuffer());
            transport.mux.receive(await channel.open(bytes));
          } else {
            throw Error("Unexpected direct tunnel frame");
          }
        })
        .catch(close);
    };
  });
}

/** 优先竞速直连 E2EE WebSocket（LAN / Tailscale / 公网 HTTPS），失败或超时后自动无缝回退到云中继 Room */
export async function connectBestTunnel(
  room: AccountRoom,
  to: string,
  account: string,
  device: string,
  id: Identity,
  head: FleetHead,
  authorize: (pub: string, head: FleetHead) => Promise<void | FleetHead>,
  hints: readonly RouteHint[] = [],
  opts?: { pageOrigin?: string; directTimeoutMs?: number },
): Promise<TunnelTransport> {
  const candidates = directTunnelCandidates(hints, opts?.pageOrigin);
  if (candidates.length > 0 && typeof WebSocket !== "undefined") {
    const directTimeout = opts?.directTimeoutMs ?? 2000;
    let settled: TunnelTransport | undefined;
    const attempts = candidates.map((c) =>
      connectDirectTunnel(c.wsUrl, c.kind, c.httpUrl, account, device, id, head, authorize, directTimeout).then(
        (tr) => {
          badDirectHints.delete(c.wsUrl);
          if (settled) {
            tr.close();
            throw Error("Direct winner already selected");
          }
          settled = tr;
          return tr;
        },
        (err) => {
          badDirectHints.set(c.wsUrl, Date.now());
          throw err;
        },
      ),
    );
    try {
      return await Promise.any(attempts);
    } catch {
      // 全部直连候选失败或超时 -> 静默回退到云中继 Room
    }
  }
  return connectTunnel(room, to, account, device, id, head, authorize);
}
