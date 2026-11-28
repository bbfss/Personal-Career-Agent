import type { ServerEvent } from "./types";

export type ConnState = "connecting" | "open" | "down";
type Listener = (e: ServerEvent) => void;
export function createEventBus() {
  const listeners = new Set<Listener>();
  const connListeners = new Set<(s: ConnState) => void>();
  let connState: ConnState = "connecting";

  function onEvent(fn: Listener) {
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }
  /** 广播一个事件（SSE 到达或本地乐观更新） */
  function emit(e: ServerEvent) {
    listeners.forEach((fn) => {
      try {
        fn(e);
      } catch (err) {
        console.error(err);
      }
    });
  }
  function onConn(fn: (s: ConnState) => void) {
    connListeners.add(fn);
    fn(connState);
    return () => void connListeners.delete(fn);
  }
  function onReconnect(fn: () => void) {
    let disconnected = connState !== "open";
    return onConn((state) => {
      if (state === "down") disconnected = true;
      if (state === "open" && disconnected) {
        disconnected = false;
        fn();
      }
    });
  }
  function setConnState(s: ConnState) {
    if (s === connState) return;
    connState = s;
    connListeners.forEach((fn) => fn(s));
  }

  return { onEvent, emit, onConn, onReconnect, getConnState: () => connState, setConnState };
}
export interface EventBus extends ReturnType<typeof createEventBus> {}
