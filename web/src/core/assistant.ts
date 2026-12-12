// 助理：每台设备一段对话。右侧助理栏与助理页共用这里的状态，两边看到的是同一段对话。
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { errCode, errText } from "./api";
import { useConnections, type DeviceConn } from "./devices";
import type { Route } from "./routes";
import { useMergedConvs, type ScopedConversation } from "./store";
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
/** 每台设备当前订阅的连接实例；连接重建后换新订阅并重新读取 */
const attached = new Map<string, { conn: DeviceConn; off: () => void }>();
/** 清空对话或换连接时加一，之前发出的读取和提问结果作废 */
const epochs = new Map<string, number>();
const epoch = (key: string) => epochs.get(key) ?? 0;
const bump = (key: string) => epochs.set(key, epoch(key) + 1);

const get = (key: string) => states.get(key) ?? EMPTY;
function set(key: string, patch: Partial<AssistantState>) {
  states.set(key, { ...get(key), ...patch });
  listeners.forEach((fn) => fn());
}
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

/** 按服务端编号合并去重；还没保存的提问（负编号）留在最后 */
function merge(items: AssistantMessage[], incoming: AssistantMessage[]) {
  const byId = new Map<number, AssistantMessage>();
  for (const m of [...items, ...incoming]) if (m.id > 0) byId.set(m.id, m);
  return [...[...byId.values()].sort((a, b) => a.id - b.id), ...items.filter((m) => m.id < 0)];
}

function attach(conn: DeviceConn) {
  const key = conn.identityKey;
  const current = attached.get(key);
  if (current?.conn === conn) return;
  current?.off();
  const offs = [
    conn.events.onEvent((e) => {
      if (e.type !== "assistant.step") return;
      const { pending } = get(key);
      if (pending?.requestId === e.request_id) set(key, { pending: { ...pending, steps: [...pending.steps, e.text] } });
    }),
    // 断线期间别处可能提问或清空了对话，重连后重新读取最新一页
    conn.events.onReconnect(() => void load(conn, undefined, true)),
  ];
  attached.set(key, { conn, off: () => offs.forEach((off) => off()) });
  if (current) {
    bump(key);
    set(key, { pending: null });
    void load(conn, undefined, true);
  }
}

function detachMissing(conns: readonly DeviceConn[]) {
  for (const [key, { conn, off }] of attached) {
    if (conns.includes(conn) || !attached.get(key)) continue;
    off();
    // 留下记录：同一设备换了新连接时 attach 据此重新读取
    attached.set(key, { conn, off: () => {} });
  }
}

/** fresh：丢掉本地已有的消息，以服务端最新一页为准 */
async function load(conn: DeviceConn, before?: number, fresh = false) {
  const key = conn.identityKey;
  if (loading.has(key)) return;
  loading.add(key);
  const at = epoch(key);
  try {
    const page = await conn.client.assistantMessages({ limit: 50, before });
    if (at !== epoch(key)) return;
    const { items, hasMore } = get(key);
    if (fresh) set(key, { items: merge(items.filter((m) => m.id < 0), page.items), hasMore: page.has_more, loaded: true });
    else set(key, { items: merge(items, page.items), hasMore: before || !get(key).loaded ? page.has_more : hasMore, loaded: true });
  } catch (e) {
    if (at === epoch(key)) set(key, { loaded: true, error: { text: errText(e), code: errCode(e), draft: "" } });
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
  const at = epoch(key);
  // 先显示提问；成功后换成服务端保存的那条，失败则撤回并把原文放回输入框
  const draft: AssistantMessage = { id: -Date.now(), role: "user", text: body, refs: [], steps: [], created_at: Date.now() / 1000 };
  set(key, { items: [...get(key).items, draft], pending: { requestId, steps: [] }, error: null });
  try {
    const r = await conn.client.sendAssistant({ text: body, context, request_id: requestId });
    if (at === epoch(key)) set(key, { items: merge(get(key).items.filter((m) => m !== draft), [r.user, r.assistant]), pending: null });
  } catch (e) {
    if (at === epoch(key)) set(key, { items: get(key).items.filter((m) => m !== draft), pending: null, error: { text: errText(e), code: errCode(e), draft: body } });
  }
}

async function clear(conn: DeviceConn) {
  const key = conn.identityKey;
  bump(key);
  await conn.client.clearAssistant();
  bump(key);
  set(key, { items: [], hasMore: false, pending: null, error: null });
}

/**
 * 助理所在设备。打开了某台设备的条目（客户、会话、文档）时就是那台设备；范围选定一台设备时是那台；
 * 汇总所有设备时本机优先。目标设备不可用时不换到别的设备，避免提问和清空落到用户没在看的设备上。
 */
export function useAssistantConn(route?: Pick<Route, "device" | "page" | "id">): { conn: DeviceConn | null; reason: "" | "offline" | "outdated" } {
  const conns = useConnections();
  const { scope } = useMergedConvs();
  const fixed = route?.id && route.page !== "home" ? route.device : scope !== "all" ? scope : null;
  // 助理页地址带着设备（从助理栏「在主界面打开」进入时），汇总范围下优先用它
  const preferred = route?.page === "home" && route.id === "assistant" ? route.device : null;
  return useMemo(() => {
    const usable = conns.filter((c) => c.enabled && c.canOperate && c.status.phase === "online" && (fixed === null || c.key === fixed));
    const ok = usable.filter((c) => supports(c, "assistant_v1"));
    const conn = ok.find((c) => c.key === preferred) ?? ok.find((c) => c.isLocal) ?? ok[0] ?? null;
    return { conn, reason: conn ? "" : usable.length ? "outdated" : "offline" };
  }, [conns, fixed, preferred]);
}

export function useAssistant(conn: DeviceConn | null) {
  const key = conn?.identityKey ?? "";
  const state = useSyncExternalStore(subscribe, () => (key ? get(key) : EMPTY));
  const conns = useConnections();
  useEffect(() => detachMissing(conns), [conns]);
  useEffect(() => {
    if (!conn) return;
    attach(conn);
    if (!get(conn.identityKey).loaded) void load(conn);
  }, [conn]);
  return useMemo(() => ({
    state,
    send: (text: string, context?: AssistantContext) => conn ? send(conn, text, context) : Promise.resolve(),
    /** 只清空打开确认框时的那台设备；设备已变就不执行 */
    clear: (expected: string) => conn && conn.identityKey === expected ? clear(conn) : Promise.reject(new Error("设备已变化，请重新确认")),
    loadMore: () => conn && state.items[0] ? load(conn, state.items[0].id) : Promise.resolve(),
    dismissError: () => key && set(key, { error: null }),
  }), [conn, key, state]);
}

/** 测试用：清空所有设备的对话状态 */
export function resetAssistantState() {
  states.clear();
  loading.clear();
  epochs.clear();
  attached.forEach(({ off }) => off());
  attached.clear();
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
