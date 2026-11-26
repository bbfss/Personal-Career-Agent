// 全局状态：会话列表（侧边栏计数与会话页共用，SSE 增量更新）、后端健康状态。
// 无依赖的订阅模式；React 绑定只用 react 的 useSyncExternalStore，RN 可直接复用。
import { useSyncExternalStore } from "react";
import { api } from "./api";
import { onEvent, onReconnect } from "./events";
import { previewText } from "./format";
import type { ConversationItem, ConvStatus, Health, ServerEvent } from "./types";

export type Tab = ConvStatus | "all";

export type ConvState = {
  convs: ConversationItem[] | null;
  error: string | null;
  q: string;
  matchedIds: Set<string> | null;
  tab: Tab;
};

let state: ConvState = { convs: null, error: null, q: "", matchedIds: null, tab: "all" };
const subs = new Set<() => void>();
const set = (patch: Partial<ConvState> | ((s: ConvState) => Partial<ConvState>)) => {
  state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  subs.forEach((f) => f());
};
export const subscribeConvs = (f: () => void) => {
  subs.add(f);
  return () => void subs.delete(f);
};
export const getConvState = () => state;

export function useConvStore<T>(sel: (s: ConvState) => T): T {
  return useSyncExternalStore(subscribeConvs, () => sel(state));
}

/** 转人工事件里的骑手 id：顶层 contact_id，旧格式回退到 handoff.contact_id */
export const handoffContact = (e: Extract<ServerEvent, { type: "handoff" }>): string | undefined =>
  e.contact_id ?? e.handoff?.contact_id;

let seq = 0;
let eventRevision = 0;
export async function loadConvs() {
  const my = ++seq;
  const revision = eventRevision;
  const query = state.q;
  try {
    const [list, matches] = await Promise.all([
      api.conversations(), query ? api.conversations({ q: query }) : null,
    ]);
    if (my !== seq) return;
    if (eventRevision !== revision) return reloadSoon();
    set({ convs: list, matchedIds: matches && new Set(matches.map((c) => c.contact_id)), error: null });
  } catch (e) {
    if (my !== seq) return;
    set((s) => ({ error: e instanceof Error ? e.message : String(e), convs: s.convs ?? [] }));
    setTimeout(() => state.error && loadConvs(), 5000);
  }
}

export const setTab = (tab: Tab) => set({ tab });
export const getQuery = () => state.q;
export function setQuery(q: string) {
  set({ q });
  loadConvs();
}
const patch = (id: string, fn: (c: ConversationItem) => ConversationItem) => {
  if (!state.convs?.some((c) => c.contact_id === id)) {
    reloadSoon();
    return;
  }
  set((s) => ({ convs: s.convs!.map((c) => (c.contact_id === id ? fn(c) : c)) }));
};

let reloadT: ReturnType<typeof setTimeout> | undefined;
function reloadSoon() {
  clearTimeout(reloadT);
  reloadT = setTimeout(loadConvs, 300);
}

let started = false;
export function startConvStore() {
  if (started) return;
  started = true;
  loadConvs();
  onReconnect(reloadSoon);
  onEvent((e) => {
    if (e.type === "message" && e.message.kind === "event") return;
    if (e.type !== "message" && e.type !== "contact" && e.type !== "conversation" && e.type !== "handoff" && e.type !== "draft") return;
    eventRevision++;
    if (state.q) reloadSoon();
    if (e.type === "draft") {
      patch(e.contact_id, (c) => ({ ...c, has_draft: Boolean(e.draft) }));
      return;
    }
    if (e.type === "handoff") {
      const id = handoffContact(e);
      if (!id) return;
      patch(id, (c) => ({ ...c, open_handoff: !e.resolved, status: e.resolved ? c.status : "human" }));
      return;
    }
    if (!state.convs) {
      reloadSoon();
      return;
    }
    if (e.type === "message") {
      const m = e.message;
      const i = state.convs.findIndex((c) => c.contact_id === m.contact_id);
      if (i < 0) return reloadSoon();
      const c = state.convs[i];
      const next: ConversationItem = {
        ...c,
        last_text: previewText(m),
        last_role: m.role,
        last_kind: m.kind,
        updated_at: Math.max(c.updated_at, m.created_at),
        unread: e.unread ?? (m.role === "customer" ? c.unread + 1 : c.unread),
      };
      set((s) => ({ convs: [next, ...s.convs!.filter((_, j) => j !== i)] }));
    } else if (e.type === "conversation") {
      patch(e.contact_id, (c) => ({
        ...c,
        ...(e.status ? { status: e.status } : {}),
        ...(typeof e.unread === "number" ? { unread: e.unread } : {}),
        ...(e.agent_id !== undefined ? { agent_id: e.agent_id } : {}),
        ...(typeof e.channel === "string" ? { channel: e.channel } : {}),
        ...(typeof e.channel_account_id === "string" ? { channel_account_id: e.channel_account_id } : {}),
      }));
    } else if (e.type === "contact") {
      if (e.deleted) set((s) => ({ convs: s.convs?.filter((c) => c.contact_id !== e.contact_id) ?? null }));
      reloadSoon();
    }
  });
}

export function countConvs(convs: ConversationItem[] | null) {
  const n: Record<Tab, number> = { bot: 0, draft: 0, human: 0, resolved: 0, all: 0 };
  for (const c of convs ?? []) {
    if (c.status !== "human" || c.open_handoff) n[c.status]++;
    n.all++;
  }
  return n;
}

export const totalUnread = (convs: ConversationItem[] | null) => (convs ?? []).reduce((a, c) => a + (c.unread || 0), 0);

// ---------------------------------------------------------------- 健康状态

export type HealthState = { health: Health | null; reachable: boolean | null };
let hs: HealthState = { health: null, reachable: null };
const healthSubs = new Set<() => void>();
let healthStarted = false;
export function useHealth() {
  if (!healthStarted) {
    healthStarted = true;
    const tick = async () => {
      try {
        hs = { health: await api.health(), reachable: true };
        setTimeout(tick, 30000);
      } catch {
        hs = { ...hs, reachable: false };
        setTimeout(tick, 5000);
      }
      healthSubs.forEach((f) => f());
    };
    tick();
  }
  return useSyncExternalStore(
    (f) => (healthSubs.add(f), () => void healthSubs.delete(f)),
    () => hs,
  );
}
