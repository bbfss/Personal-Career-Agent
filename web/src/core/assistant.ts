// 助理：每台设备一段对话。右侧助理栏与助理页共用这里的状态，两边看到的是同一段对话。
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { errCode, errText } from "./api";
import { useConnections, type DeviceConn } from "./devices";
import type { ScopedConversation } from "./store";
import type { AssistantMessage } from "./types";
import { supports } from "./workspace";

export interface AssistantContext { page: string; id?: string }
export interface AssistantState {
  items: AssistantMessage[];
  loaded: boolean;
  hasMore: boolean;
  /** 正在等回答：requestId 用来认领后端推送的检索步骤 */
  pending: { requestId: string; steps: string[] } | null;
  /** 发送失败：draft 是没发出去的原文，放回输入框 */
  error: { text: string; code?: string; draft: string } | null;
}

const EMPTY: AssistantState = { items: [], loaded: false, hasMore: false, pending: null, error: null };
const states = new Map<string, AssistantState>();
const listeners = new Set<() => void>();
const loading = new Set<string>();
const listening = new Map<string, () => void>();

const get = (key: string) => states.get(key) ?? EMPTY;
function set(key: string, patch: Partial<AssistantState>) {
  states.set(key, { ...get(key), ...patch });
  listeners.forEach((fn) => fn());
}
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

function listen(conn: DeviceConn) {
  const key = conn.identityKey;
  listening.get(key)?.();
  listening.set(key, conn.events.onEvent((e) => {
    if (e.type !== "assistant.step") return;
    const { pending } = get(key);
    if (pending?.requestId === e.request_id) set(key, { pending: { ...pending, steps: [...pending.steps, e.text] } });
  }));
}

async function load(conn: DeviceConn, before?: number) {
  const key = conn.identityKey;
  if (loading.has(key)) return;
  loading.add(key);
  try {
    const page = await conn.client.assistantMessages({ limit: 50, before });
    const { items } = get(key);
    set(key, { items: before ? [...page.items, ...items] : page.items, hasMore: page.has_more, loaded: true });
  } catch (e) {
    set(key, { loaded: true, error: { text: errText(e), code: errCode(e), draft: "" } });
  } finally {
    loading.delete(key);
  }
}

const newId = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;

async function send(conn: DeviceConn, text: string, context?: AssistantContext) {
  const key = conn.identityKey;
  const body = text.trim();
  if (!body || get(key).pending) return;
  const requestId = newId();
  // 先显示提问；成功后换成服务端保存的那条，失败则撤回并把原文放回输入框
  const draft: AssistantMessage = { id: -Date.now(), role: "user", text: body, refs: [], steps: [], created_at: Date.now() / 1000 };
  set(key, { items: [...get(key).items, draft], pending: { requestId, steps: [] }, error: null });
  try {
    const r = await conn.client.sendAssistant({ text: body, context, request_id: requestId });
    set(key, { items: [...get(key).items.filter((m) => m !== draft), r.user, r.assistant], pending: null });
  } catch (e) {
    set(key, { items: get(key).items.filter((m) => m !== draft), pending: null, error: { text: errText(e), code: errCode(e), draft: body } });
  }
}

async function clear(conn: DeviceConn) {
  await conn.client.clearAssistant();
  set(conn.identityKey, { items: [], hasMore: false, error: null });
}

/** 助理所在设备：本机优先，其次范围内第一台在线、可操作且支持助理的设备 */
export function useAssistantConn(): { conn: DeviceConn | null; reason: "" | "offline" | "outdated" } {
  const conns = useConnections();
  return useMemo(() => {
    const usable = conns.filter((c) => c.enabled && c.canOperate && c.status.phase === "online");
    const ok = usable.filter((c) => supports(c, "assistant_v1"));
    const conn = ok.find((c) => c.isLocal) ?? ok[0] ?? null;
    return { conn, reason: conn ? "" : usable.length ? "outdated" : "offline" };
  }, [conns]);
}

export function useAssistant(conn: DeviceConn | null) {
  const key = conn?.identityKey ?? "";
  const state = useSyncExternalStore(subscribe, () => (key ? get(key) : EMPTY));
  useEffect(() => {
    if (!conn) return;
    if (!listening.has(conn.identityKey)) listen(conn);
    if (!get(conn.identityKey).loaded) void load(conn);
  }, [conn]);
  return useMemo(() => ({
    state,
    send: (text: string, context?: AssistantContext) => conn ? send(conn, text, context) : Promise.resolve(),
    clear: () => conn ? clear(conn) : Promise.resolve(),
    loadMore: () => conn && state.items[0] ? load(conn, state.items[0].id) : Promise.resolve(),
    dismissError: () => key && set(key, { error: null }),
  }), [conn, key, state]);
}

/** 测试用：清空所有设备的对话状态 */
export function resetAssistantState() {
  states.clear();
  loading.clear();
  listening.forEach((off) => off());
  listening.clear();
  listeners.forEach((fn) => fn());
}

// ---------------------------------------------------------------- 接下来

const WECHAT_WINDOW_SEC = 48 * 3600;
export interface Upcoming { c: ScopedConversation; when: string; text: string; urgent: boolean }

/** 需要留意的时间点：微信回复窗口快到期、客户在等回复、客户很久没回 */
export function upcoming(all: readonly ScopedConversation[], now = Date.now() / 1000, relTime: (t: number) => string): Upcoming[] {
  return all.filter((c) => c.status !== "resolved").flatMap((c): Upcoming[] => {
    const age = now - c.updated_at;
    if (c.last_role === "customer" && c.channel.startsWith("wechat") && WECHAT_WINDOW_SEC - age < 12 * 3600 && age < WECHAT_WINDOW_SEC)
      return [{ c, when: `${Math.max(1, Math.round((WECHAT_WINDOW_SEC - age) / 3600))} 小时`, text: "微信回复窗口到期", urgent: true }];
    if (c.last_role === "customer" && age > 600) return [{ c, when: relTime(c.updated_at), text: "客户在等回复", urgent: age > 3600 }];
    if (c.last_role !== "customer" && age > 86400) return [{ c, when: `${Math.floor(age / 86400)} 天`, text: "客户没回复", urgent: false }];
    return [];
  }).sort((a, b) => Number(b.urgent) - Number(a.urgent));
}
