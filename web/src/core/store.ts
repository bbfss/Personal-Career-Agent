import { useEffect, useState, useSyncExternalStore } from "react";
import { errText, type ApiClient } from "./api";
import type { EventBus } from "./events";
import { getConnections, subscribeDevices, useDeviceConn, makeRef, refKey, type DeviceKey, type DevicePlatform, type Ref } from "./devices";
import { previewText } from "./format";
import type { AgentSummary, ConversationItem, ConvStatus, Health, ServerEvent } from "./types";

export type Tab = ConvStatus | "all";
interface ConvData {
  convs: ConversationItem[] | null;
  matchedIds: Set<string> | null;
  error: string | null;
}
export interface ScopedConversation extends ConversationItem {
  device: DeviceKey;
  deviceName: string;
  devicePlatform: DevicePlatform | null;
  deviceOnline: boolean;
  ref: Ref;
  refKey: string;
}
export interface ScopedAgent extends AgentSummary {
  device: DeviceKey;
  deviceName: string;
  devicePlatform: DevicePlatform | null;
  ref: Ref;
  refKey: string;
}
export interface MergedConvState {
  convs: ScopedConversation[] | null;
  byDevice: Record<DeviceKey, ConvData>;
  q: string;
  tab: Tab;
  deviceFilter: DeviceKey | "all";
  error: string | null;
  matchedIds: Set<string> | null;
}
let q = "", tab: Tab = "all", deviceFilter: DeviceKey | "all" = "all";
const listeners = new Set<() => void>();
let revision = 0;
function changed() {
  revision++;
  listeners.forEach(fn => fn());
}
export function subscribeConvs(fn: () => void) {
  listeners.add(fn);
  const off = subscribeDevices(fn);
  return () => { listeners.delete(fn); off(); };
}
/** 转人工事件里的骑手 id：顶层 contact_id，旧格式回退到 handoff.contact_id */
export const handoffContact = (e: Extract<ServerEvent, { type: "handoff" }>): string | undefined =>
  e.contact_id ?? e.handoff?.contact_id;

export function createDeviceConvStore(api: ApiClient, events: EventBus, getGeneration: () => number) {
  let destroyed = false;
  let state: ConvData & { q: string } = { convs: null, error: null, matchedIds: null, q };
  const set = (patch: Partial<typeof state> | ((s: typeof state) => Partial<typeof state>)) => {
    state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
    changed();
  };
  let seq = 0;
  let eventRevision = 0;
  async function load() {
    if (destroyed) return;
    const generation = getGeneration();
    const my = ++seq;
    const revision = eventRevision;
    const query = state.q;
    try {
      const [list, matches] = await Promise.all([
        api.conversations(), query ? api.conversations({ q: query }) : null,
      ]);
      if (destroyed || my !== seq || generation !== getGeneration()) return;
      if (eventRevision !== revision) return reloadSoon();
      set({ convs: list, matchedIds: matches && new Set(matches.map((c) => c.contact_id)), error: null });
    } catch (e) {
      if (destroyed || my !== seq || generation !== getGeneration()) return;
      set((s) => ({ error: errText(e), convs: s.convs ?? [] }));
      if (events.getConnState() === "open") {
        clearTimeout(reloadT);
        reloadT = setTimeout(() => {
          if (generation === getGeneration() && my === seq) void load();
        }, 5000);
      }
    }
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
    reloadT = setTimeout(load, 300);
  }

  const offReconnect = events.onReconnect(() => void load());
  const offEvent = events.onEvent((e) => {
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
  return {
    get convs() { return state.convs; },
    get error() { return state.error; },
    get matchedIds() { return state.matchedIds; },
    load,
    search(query: string) {
      state = { ...state, q: query, matchedIds: null };
      changed();
      return load();
    },
    reset() {
      seq++;
      clearTimeout(reloadT);
      state = { convs: null, error: null, matchedIds: null, q };
      changed();
    },
    destroy() {
      destroyed = true;
      clearTimeout(reloadT);
      offReconnect();
      offEvent();
    },
  };
}
export interface DeviceConvStore extends ReturnType<typeof createDeviceConvStore> {}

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

export function createDeviceAgentStore(client: ApiClient, events: EventBus, onAgentDeleted: () => void, getGeneration: () => number) {
  let agents: AgentSummary[] | undefined, error = "", seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let destroyed = false;
  async function refresh() {
    if (destroyed) return;
    const generation = getGeneration(), current = ++seq;
    const valid = () => !destroyed && generation === getGeneration() && current === seq;
    try {
      const data = await client.agents();
      if (!valid()) return;
      agents = data;
      error = "";
    } catch (e) {
      if (!valid()) return;
      error = errText(e);
    }
    changed();
  }
  const off = events.onEvent(e => {
    if (e.type !== "agent" && e.type !== "contact" && e.type !== "conversation") return;
    if (e.type === "agent" && e.deleted) onAgentDeleted();
    clearTimeout(timer);
    timer = setTimeout(refresh, 300);
  });
  const offReconnect = events.onReconnect(refresh);
  return {
    get agents() { return agents; }, get error() { return error; }, refresh,
    reset() { seq++; clearTimeout(timer); agents = undefined; error = ""; changed(); },
    destroy() { destroyed = true; clearTimeout(timer); off(); offReconnect(); },
  };
}
export interface DeviceAgentStore extends ReturnType<typeof createDeviceAgentStore> {}

function mergedSnapshot() {
  const byDevice: MergedConvState["byDevice"] = Object.create(null);
  const conversations: ScopedConversation[] = [];
  const agents: ScopedAgent[] = [];
  let loaded = false, error: string | null = null;
  for (const c of getConnections()) {
    if (!c.enabled) continue;
    const { convs, matchedIds, error: deviceError } = c.convs;
    byDevice[c.key] = { convs, matchedIds, error: deviceError };
    error ??= deviceError;
    loaded ||= convs !== null;
    const scoped = (id: string) => {
      const ref = makeRef(c.key, id);
      return { device: c.key, deviceName: c.name, devicePlatform: c.platform, ref, refKey: refKey(ref) };
    };
    for (const row of convs ?? []) conversations.push({ ...row, ...scoped(row.contact_id), deviceOnline: c.status.phase === "online" });
    for (const agent of c.agents.agents ?? []) agents.push({ ...agent, ...scoped(agent.id) });
  }
  conversations.sort((a, b) => b.updated_at - a.updated_at);
  const state: MergedConvState = { q, tab, deviceFilter, convs: loaded ? conversations : null, error, byDevice, matchedIds: byDevice.local?.matchedIds ?? null };
  return { state, agents };
}
let cache: ReturnType<typeof mergedSnapshot> | undefined;
let previousConnections: ReturnType<typeof getConnections>, previousRevision = -1;
function snapshot() {
  const connections = getConnections();
  if (!cache || previousConnections !== connections || previousRevision !== revision) {
    cache = mergedSnapshot();
    previousRevision = revision;
    previousConnections = connections;
  }
  return cache;
}
export const getConvState = () => snapshot().state;
export const useMergedConvs = () => useSyncExternalStore(subscribeConvs, getConvState);
export function useConvStore<T>(sel: (s: MergedConvState) => T): T { return sel(useMergedConvs()); }
export const useAllAgents = () => useSyncExternalStore(subscribeConvs, () => snapshot().agents);
const emptyAgents = { agents: undefined, error: "", refresh: async () => {} };
export function useDeviceAgents(device?: DeviceKey) {
  const conn = useDeviceConn(device);
  useSyncExternalStore(subscribeConvs, () => revision);
  const { agents, error, refresh } = conn?.agents ?? emptyAgents;
  return { agents, error, refresh };
}
export function setTab(value: Tab) { tab = value; changed(); }
export function setDeviceFilter(value: DeviceKey | "all") { deviceFilter = value; changed(); }
export const getQuery = () => q;
export function setQuery(value: string) {
  q = value;
  getConnections().filter(c => c.enabled).forEach(c => void c.convs.search(q));
  changed();
}
export const loadConvs = async () => {
  await Promise.all(getConnections().filter(c => c.enabled).map(c => c.convs.load()));
};
const initialHealth: HealthState = { health: null, reachable: null };
export function useDeviceHealth(device?: DeviceKey): HealthState {
  const conn = useDeviceConn(device);
  const phase = conn?.status.phase;
  const [result, setResult] = useState<{ conn: typeof conn; state: HealthState }>();
  useEffect(() => {
    if (!conn || phase !== "online") return;
    let stopped = false, timer: ReturnType<typeof setTimeout>;
    const generation = conn.generation;
    const poll = async () => {
      let state: HealthState;
      try { state = { health: await conn.client.health(), reachable: true }; }
      catch { state = { health: null, reachable: false }; }
      if (stopped || generation !== conn.generation) return;
      setResult({ conn, state });
      timer = setTimeout(poll, state.reachable ? 30000 : 5000);
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [conn, phase, conn?.generation]);
  if (!phase || phase === "connecting") return initialHealth;
  if (phase !== "online") return { health: null, reachable: false };
  return result && result.conn === conn ? result.state : initialHealth;
}

export function resetMergedState() {
  q = "";
  tab = "all";
  deviceFilter = "all";
  changed();
}
