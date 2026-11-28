import * as P from "../cp-types";
import { json, parse } from "./crypto";
import type { StreamHandlers } from "../platform";

export class UnconfirmedMutation extends Error {
  readonly code = "UNCONFIRMED_MUTATION";
  constructor() {
    super("UNCONFIRMED_MUTATION: 连接中断，结果待确认");
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((ok, no) => {
    resolve = ok;
    reject = no;
  });
  return { promise, resolve, reject };
}
function windowBytes(n: number) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
}
interface Stream {
  method: string;
  response: ReturnType<typeof deferred<Response>>;
  sendCredit: number;
  recvCredit: number;
  chunks: Uint8Array[];
  waiting: boolean;
  ended: boolean;
  uploaded: boolean;
  headers: boolean;
  controller?: ReadableStreamDefaultController<Uint8Array>;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  cleanup: () => void;
}
export class MuxClient {
  private id = 1;
  private streams = new Map<number, Stream>();
  private sending = P.MUX_INIT_CONN_WINDOW;
  private receiving = P.MUX_INIT_CONN_WINDOW;
  private wake = deferred<void>();
  private closed = false;
  constructor(private send: (wire: Uint8Array) => void | Promise<void>) {}
  private notify() {
    this.wake.resolve();
    this.wake = deferred<void>();
  }
  private async frame(type: number, id: number, data?: Uint8Array) {
    if (this.closed) throw Error("Tunnel closed");
    try {
      await this.send(P.encodeMuxFrame(type, id, data));
    } catch (e) {
      this.drop();
      throw e;
    }
  }
  drop() {
    this.closed = true;
    for (const [id, s] of this.streams)
      this.remove(
        id,
        s,
        !s.headers && !["GET", "HEAD"].includes(s.method) ? new UnconfirmedMutation() : Error("Tunnel closed"),
      );
    this.notify();
  }
  private remove(id: number, s: Stream, error?: Error) {
    this.streams.delete(id);
    s.cleanup();
    this.notify();
    if (error) {
      s.response.reject(error);
      s.controller?.error(error);
      void s.reader?.cancel().catch(() => {});
    }
    const unread = s.chunks.reduce((n, b) => n + b.length, 0);
    if (unread && !this.closed) this.credit(0, unread);
    s.chunks = [];
  }
  private credit(id: number, n: number) {
    if (!id) this.receiving += n;
    void this.frame(P.MUX_WINDOW, id, windowBytes(n)).catch(() => {});
  }
  private drain(id: number, s: Stream) {
    if (s.waiting && s.chunks.length) {
      const b = s.chunks.shift()!;
      s.waiting = false;
      s.controller!.enqueue(b);
      s.recvCredit += b.length;
      this.credit(id, b.length);
      this.credit(0, b.length);
    }
    if (s.ended && !s.chunks.length && s.controller) {
      s.controller.close();
      s.controller = undefined;
    }
    if (s.ended && s.uploaded && !s.chunks.length) this.remove(id, s);
  }
  receive(bytes: Uint8Array) {
    try {
      this.dispatch(bytes);
    } catch (e) {
      this.drop();
      throw e;
    }
  }
  private dispatch(bytes: Uint8Array) {
    const { type, streamId: id, payload: b } = P.decodeMuxFrame(bytes);
    const s = this.streams.get(id);
    if (type === P.MUX_WINDOW) {
      if (b.length !== 4) throw Error("Invalid WINDOW");
      const n = new DataView(b.buffer, b.byteOffset, 4).getUint32(0);
      if (!n) throw Error("Invalid credit");
      if (!id) this.sending += n;
      else if (s) s.sendCredit += n;
      if (this.sending > P.MUX_INIT_CONN_WINDOW || (s && s.sendCredit > P.MUX_INIT_STREAM_WINDOW))
        throw Error("Excess credit");
      this.notify();
      return;
    }
    if (!id && b.length === 8 && (type === P.MUX_PING || type === P.MUX_PONG)) {
      if (type === P.MUX_PING) void this.frame(P.MUX_PONG, 0, b).catch(() => {});
      return;
    }
    if (!s) {
      if (id > 0 && id % 2 === 1 && id < this.id) {
        if (type === P.MUX_DATA) {
          if (b.length > this.receiving || b.length > P.MUX_MAX_DATA_CHUNK) throw Error("Invalid late DATA");
          this.receiving -= b.length;
          this.credit(0, b.length);
        }
        return;
      }
      throw Error("Unknown stream");
    }
    if (type === P.MUX_RESET) {
      this.remove(id, s, Error(parse(b).detail));
      return;
    }
    if (type === P.MUX_HEADERS && !s.headers) {
      const { status, headers } = parse(b) as P.MuxHeadersPayload;
      const body =
        s.method === "HEAD" || [204, 205, 304].includes(status)
          ? null
          : new ReadableStream<Uint8Array>(
              {
                start: (c) => {
                  s.controller = c;
                },
                pull: () => {
                  s.waiting = true;
                  this.drain(id, s);
                },
                cancel: () => this.cancel(id),
              },
              { highWaterMark: 0 },
            );
      const response = new Response(body, { status, headers });
      s.headers = true;
      s.response.resolve(response);
      return;
    }
    if (!s.headers || s.ended) throw Error("Unexpected stream frame");
    if (type === P.MUX_END && !b.length) s.ended = true;
    else if (
      type === P.MUX_DATA &&
      s.controller &&
      b.length <= P.MUX_MAX_DATA_CHUNK &&
      b.length <= Math.min(this.receiving, s.recvCredit)
    ) {
      this.receiving -= b.length;
      s.recvCredit -= b.length;
      s.chunks.push(b);
    } else throw Error("Invalid response frame");
    this.drain(id, s);
  }
  private cancel(id: number) {
    const s = this.streams.get(id);
    if (!s) return;
    void this.frame(P.MUX_CANCEL, id, json({ reason: "cancelled" })).catch(() => {});
    this.remove(id, s, new DOMException("Cancelled", "AbortError"));
  }
  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const url = new URL(path, "https://tunnel.invalid");
    if (
      !path.startsWith("/api/") ||
      url.origin !== "https://tunnel.invalid" ||
      !url.pathname.startsWith("/api/")
    )
      throw Error("Invalid tunnel path");
    const pathname = decodeURIComponent(url.pathname);
    if (
      /^\/api\/(?:peers|account|fleet|tunnel)(?:\/|$)|^\/api\/auth\/pair|^\/api\/plugins\/oauth\/callback\/?$|^\/api\/channels\/[^/]+\/webhook\/?$/.test(
        pathname,
      )
    )
      throw Error("Local management path unavailable over tunnel");
    const request = new Request(url, init);
    const headers = Array.from(request.headers);
    if (
      headers.some(([h]) =>
        /^(authorization|cookie|host|connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade|forwarded|x-forwarded-.*)$/.test(
          h,
        ),
      )
    )
      throw Error("Forbidden tunnel header");
    if (this.closed || this.streams.size >= P.MUX_MAX_STREAMS || this.id > 0xffffffff)
      throw Error("Tunnel unavailable");
    request.signal.throwIfAborted();
    const id = this.id;
    this.id += 2;
    const abort = () => this.cancel(id);
    const s: Stream = {
      method: request.method,
      response: deferred<Response>(),
      sendCredit: P.MUX_INIT_STREAM_WINDOW,
      recvCredit: P.MUX_INIT_STREAM_WINDOW,
      chunks: [],
      waiting: false,
      ended: false,
      uploaded: false,
      headers: false,
      cleanup: () => request.signal.removeEventListener("abort", abort),
    };
    this.streams.set(id, s);
    request.signal.addEventListener("abort", abort);
    const upload = async () => {
      s.reader = request.body?.getReader();
      await this.frame(
        P.MUX_OPEN,
        id,
        json({ method: s.method, path: url.pathname, query: url.search.slice(1), headers }),
      );
      while (s.reader && this.streams.has(id)) {
        const { value, done } = await s.reader.read();
        if (done) break;
        for (let offset = 0; offset < value.length; ) {
          if (!this.streams.has(id)) return;
          const n = Math.min(value.length - offset, P.MUX_MAX_DATA_CHUNK, this.sending, s.sendCredit);
          if (!n) {
            await this.wake.promise;
            continue;
          }
          this.sending -= n;
          s.sendCredit -= n;
          await this.frame(P.MUX_DATA, id, value.subarray(offset, offset + n));
          offset += n;
        }
      }
      if (this.streams.has(id)) {
        await this.frame(P.MUX_END, id);
        s.uploaded = true;
        this.drain(id, s);
      }
    };
    void upload().catch(() => {
      if (this.streams.has(id)) this.cancel(id);
    });
    return s.response.promise;
  }
}
export function openSse(
  fetcher: (path: string, init: RequestInit) => Promise<Response>,
  path: string,
  h: StreamHandlers,
) {
  const ctl = new AbortController();
  void (async () => {
    const res = await fetcher(path, { signal: ctl.signal, headers: { accept: "text/event-stream" } });
    if (!res.ok || !res.body) throw Error("SSE unavailable");
    h.onOpen();
    const reader = res.body.getReader(),
      decoder = new TextDecoder();
    let buffer = "",
      lines: string[] = [];
    while (!ctl.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match;
      while ((match = /\r\n|\n|\r(?!$)/.exec(buffer))) {
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (!line) {
          if (lines.length) h.onMessage(lines.join("\n"));
          lines = [];
        } else if (line === "data" || line.startsWith("data:")) lines.push(line.slice(5).replace(/^ /, ""));
      }
    }
    if (!ctl.signal.aborted) h.onError();
  })().catch(() => {
    if (!ctl.signal.aborted) h.onError();
  });
  return { close: () => ctl.abort() };
}
