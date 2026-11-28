// SSE 事件总线：订阅 /api/events，断线指数退避重连，回到前台立即重连
import { apiBase, isMock } from "./api";
import { tokenFor } from "./devices";
import { platform } from "./platform";
import type { ServerEvent } from "./types";

export type ConnState = "connecting" | "open" | "down";
type Listener = (e: ServerEvent) => void;
const listeners = new Set<Listener>();
const connListeners = new Set<(s: ConnState) => void>();
let connState: ConnState = "connecting";

export function onEvent(fn: Listener) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
/** 广播一个事件（SSE 到达或本地乐观更新） */
export function emit(e: ServerEvent) {
  listeners.forEach((fn) => {
    try {
      fn(e);
    } catch (err) {
      console.error(err);
    }
  });
}
export function onConn(fn: (s: ConnState) => void) {
  connListeners.add(fn);
  fn(connState);
  return () => void connListeners.delete(fn);
}
export function onReconnect(fn: () => void) {
  let disconnected = connState !== "open";
  return onConn((state) => {
    if (state === "down") disconnected = true;
    if (state === "open" && disconnected) {
      disconnected = false;
      fn();
    }
  });
}
function setConn(s: ConnState) {
  if (s === connState) return;
  connState = s;
  connListeners.forEach((fn) => fn(s));
}

let started = false;
export function startEvents() {
  if (started) return;
  if (isMock()) {
    setConn("open");
    return;
  }
  started = true;
  let delay = 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cursor: string | null = null; // 最近一条事件的 <epoch>:<seq>，重连时从这里续传
  // 带 token 时（远端设备）先换一次性票据：长期 token 不进 URL
  const streamUrl = async () => {
    const base = apiBase();
    const params = new URLSearchParams();
    if (cursor) params.set("since", cursor);
    const token = tokenFor(base);
    if (token) {
      const res = await fetch(`${base}/api/auth/ticket`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error(`ticket ${res.status}`);
      params.set("ticket", (await res.json()).ticket);
    }
    const q = params.toString();
    return `${base}/api/events${q ? `?${q}` : ""}`;
  };
  const connect = async () => {
    setConn("connecting");
    let stream: { close(): void } | null = null;
    let failed = false;
    const onError = () => {
      if (failed) return;
      failed = true;
      stream?.close();
      setConn("down");
      const wait = delay + Math.random() * 400;
      delay = Math.min(delay * 2, 30000);
      timer = setTimeout(() => {
        timer = undefined;
        void connect();
      }, wait);
    };
    try {
      stream = platform().openEventStream(await streamUrl(), {
        onOpen() {
          if (failed) return;
          delay = 1000;
          setConn("open");
        },
        onMessage(data) {
          if (failed || !data) return;
          try {
            const e = JSON.parse(data);
            if (e && typeof e.epoch === "string" && typeof e.seq === "number") cursor = `${e.epoch}:${e.seq}`;
            // 断点已补不齐：按重连处理，各数据源全量重拉
            if (e?.type === "resync") {
              setConn("down");
              setConn("open");
              return;
            }
            if (e && typeof e.type === "string") emit(e as ServerEvent);
          } catch {
            /* 忽略心跳等非 JSON 数据 */
          }
        },
        onError,
      });
      if (failed) stream?.close();
      else if (!stream) setConn("down");
    } catch {
      onError();
    }
  };
  void connect();
  // 从后台回来时，若正在等待重连则立即重连
  platform().onForeground(() => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    delay = 1000;
    void connect();
  });
}
