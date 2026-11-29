import { useEffect, useState, useSyncExternalStore } from "react";
import { errText, type ApiClient } from "./api";
import type { EventBus } from "./events";
import { getConnections, subscribeDevices, useDeviceConn, makeRef, refKey, type DeviceConn, type DeviceKey, type DevicePlatform, type Ref } from "./devices";
import { previewText } from "./format";
import { GLOBAL_PAGES, isAggregateList, type Route } from "./routes";
import { companyName } from "./workspace";
import type { AgentSummary, ConversationItem, ConvStatus, Health, ServerEvent } from "./types";

export type Tab = ConvStatus | "all";
/** 全局范围：「全部」或某一台设备（一台设备对应一家公司的工作区） */
export type Scope = DeviceKey | "all";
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
  /** 全部已启用设备的会话，供系统提醒和角标使用 */
  convs: ScopedConversation[] | null;
  /** 当前范围内的会话，界面一律用它 */
  scoped: ScopedConversation[] | null;
  byDevice: Record<DeviceKey, ConvData>;
  q: string;
  tab: Tab;
  scope: Scope;
  /** 当前范围是否由用户或显式设备路由固定（false 为自动范围） */
  scopeManual: boolean;
  /** 打开设备级页面时使用的设备：单台范围即该设备，「全部」时为最近访问的设备 */
  device: DeviceKey;
  /** 当前范围内的加载错误 */
  error: string | null;
  matchedIds: Set<string> | null;
}
let q = "", tab: Tab = "all";
let scopeChoice: Scope | null = null; // 手动选择；null 为自动
let currentDevice: DeviceKey = "local"; // 最近访问的设备
const listeners = new Set<() => void>();
let revision = 0;
function changed() {
  revision++;
  listeners.forEach(fn => fn());
}
/** workspace.ts 的缓存变化也走同一条通知：自动范围取决于工作区名称 */
export const notifyStores = () => changed();
export function subscribeConvs(fn: () => void) {
  listeners.add(fn);
  const off = subscribeDevices(fn);
  return () => { listeners.delete(fn); off(); };
}
/** 转人工事件里的客户 id：顶层 contact_id，旧格式回退到 handoff.contact_id */
export const handoffContact = (e: Extract<ServerEvent, { type: "handoff" }>): string | undefined =>
  e.contact_id ?? e.handoff?.contact_id;

export function createDeviceConvStore(api: ApiClient, events: EventBus, getGeneration: () => number, isEnabled: () => boolean = () => true) {
  let destroyed = false;
  let state: ConvData & { q: string } = { convs: null, error: null, matchedIds: null, q };
  const set = (patch: Partial<typeof state> | ((s: typeof state) => Partial<typeof state>)) => {
    state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
    changed();
  };
  let seq = 0;
  let eventRevision = 0;
  let pending: AbortController | undefined;
  async function load() {
    if (destroyed || !isEnabled()) return;
    const generation = getGeneration();
    const my = ++seq;
    const revision = eventRevision;
    const query = state.q;
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    const timer = setTimeout(() => controller.abort(Error("会话加载超时")), 15000);
    try {
      const [list, matches] = await Promise.all([
        api.conversations({}, controller.signal), query ? api.conversations({ q: query }, controller.signal) : null,
      ]);
      if (destroyed || my !== seq || generation !== getGeneration()) return;
      if (eventRevision !== revision) return reloadSoon();
      set({ convs: list, matchedIds: matches && new Set(matches.map((c) => c.contact_id)), error: null });
    } catch (e) {
      if (destroyed || my !== seq || generation !== getGeneration()) return;
      set((s) => ({ error: errText(controller.signal.aborted ? controller.signal.reason : e), convs: s.convs ?? [] }));
      if (events.getConnState() === "open") {
        clearTimeout(reloadT);
        reloadT = setTimeout(() => {
          if (generation === getGeneration() && my === seq) void load();
        }, 5000);
      }
    } finally {
      clearTimeout(timer);
      controller.abort(); // Cancel the other read if list or search failed first.
      if (pending === controller) pending = undefined;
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
    // 改名或删除阶段选项会批量改写客户的阶段，列表里的阶段要重新读取
    if (e.type === "client_schema") {
      eventRevision++;
      return reloadSoon();
    }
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
      pending?.abort();
      clearTimeout(reloadT);
      state = { convs: null, error: null, matchedIds: null, q };
      changed();
    },
    destroy() {
      destroyed = true;
      pending?.abort();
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

export function createDeviceAgentStore(client: ApiClient, events: EventBus, onAgentDeleted: () => void, getGeneration: () => number, isEnabled: () => boolean = () => true) {
  let agents: AgentSummary[] | undefined, error = "", seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let destroyed = false;
  async function refresh() {
    if (destroyed || !isEnabled()) return;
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

export interface ScopeCandidate { key: DeviceKey; online: boolean; /** 已有数据在合并列表里 */ loaded: boolean; name: string }
/** 自动范围：工作区都已命名且名称相同时看全部，否则只看一家（当前设备，其次第一台在线设备） */
export function defaultScope(candidates: readonly ScopeCandidate[], current: DeviceKey): Scope {
  // 短暂离线的设备仍有数据在列表里，一并参与判断，避免把两家公司混在一起
  const active = candidates.filter((c) => c.online || c.loaded);
  if (!active.length) return (candidates.find((c) => c.key === current) ?? candidates[0])?.key ?? "all";
  if (active.length > 1 && active[0].name && active.every((c) => c.name === active[0].name)) return "all";
  return (active.find((c) => c.key === current) ?? active.find((c) => c.online) ?? active[0]).key;
}

/** 地址没有指定设备时的落点：在线优先；wait 期间仍有设备在连接就返回 undefined 先等结果，避免落到离线设备 */
export function landingDevice(conns: readonly DeviceConn[], preferred: DeviceKey, wait: boolean): DeviceConn | undefined {
  const pick = (list: readonly DeviceConn[]) => list.find((c) => c.key === preferred) ?? list[0];
  return pick(conns.filter((c) => c.status.phase === "online"))
    ?? (wait && conns.some((c) => c.status.phase === "connecting") ? undefined : pick(conns));
}
/** 顶部断线提示针对的设备；汇总多台设备的列表和全局页不针对任何一台，返回 null */
export function bannerDevice(route: Route, scoped: readonly DeviceConn[]): DeviceKey | null {
  if (GLOBAL_PAGES.has(route.page)) return null;
  if (!isAggregateList(route)) return route.device;
  return route.page !== "inbox" && scoped.length === 1 ? scoped[0].key : null;
}

function mergedSnapshot() {
  const byDevice: MergedConvState["byDevice"] = Object.create(null);
  const conversations: ScopedConversation[] = [];
  const agents: ScopedAgent[] = [];
  const enabled = getConnections().filter((c) => c.enabled);
  const scopeManual = scopeChoice !== null && (scopeChoice === "all" || enabled.some((c) => c.key === scopeChoice));
  const scope = scopeManual
    ? scopeChoice!
    : defaultScope(enabled.map((c) => ({
      key: c.key, online: c.status.phase === "online", name: companyName(c),
      loaded: c.convs.convs !== null || c.workspace.state.workspace.data !== null,
    })), currentDevice);
  const device = scope !== "all" ? scope : enabled.some((c) => c.key === currentDevice) ? currentDevice
    : (enabled.find((c) => c.status.phase === "online") ?? enabled[0])?.key ?? "local";
  const inScope = (key: DeviceKey) => scope === "all" || scope === key;
  let loaded = false, scopeLoaded = false, error: string | null = null;
  for (const c of enabled) {
    const { convs, matchedIds, error: deviceError } = c.convs;
    byDevice[c.key] = { convs, matchedIds, error: deviceError };
    loaded ||= convs !== null;
    if (inScope(c.key)) {
      error ??= deviceError;
      scopeLoaded ||= convs !== null;
    }
    const scoped = (id: string) => {
      const ref = makeRef(c.key, id);
      return { device: c.key, deviceName: c.name, devicePlatform: c.platform, ref, refKey: refKey(ref) };
    };
    for (const row of convs ?? []) conversations.push({ ...row, ...scoped(row.contact_id), deviceOnline: c.status.phase === "online" });
    for (const agent of c.agents.agents ?? []) agents.push({ ...agent, ...scoped(agent.id) });
  }
  conversations.sort((a, b) => b.updated_at - a.updated_at);
  const state: MergedConvState = {
    q, tab, scope, scopeManual, device, error, byDevice, matchedIds: byDevice.local?.matchedIds ?? null,
    convs: loaded ? conversations : null,
    scoped: scopeLoaded ? conversations.filter((c) => inScope(c.device)) : null,
  };
  return { state, agents, scopedAgents: agents.filter((a) => inScope(a.device)) };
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
export const useScopedAgents = () => useSyncExternalStore(subscribeConvs, () => snapshot().scopedAgents);
const emptyAgents = { agents: undefined, error: "", refresh: async () => {} };
export function useDeviceAgents(device?: DeviceKey) {
  const conn = useDeviceConn(device);
  useSyncExternalStore(subscribeConvs, () => revision);
  const { agents, error, refresh } = conn?.agents ?? emptyAgents;
  return { agents, error, refresh };
}
export function setTab(value: Tab) { tab = value; changed(); }
/** 手动切换范围 */
export function setScope(value: Scope) {
  scopeChoice = value;
  if (value !== "all") currentDevice = value;
  changed();
}
/**
 * 打开某台设备的页面：记为当前设备；正在看单家公司时范围跟着切换，「全部」保持不变。
 * explicit 表示地址明确指向该设备（带设备前缀、具体条目或设备级页面），自动范围也要跟过去，即使设备离线。
 */
export function followDevice(device: DeviceKey, explicit: boolean) {
  const { scope } = snapshot().state;
  const follow = scope !== "all" && scope !== device && (explicit || scopeChoice !== null);
  if (device === currentDevice && !follow) return;
  currentDevice = device;
  if (follow) scopeChoice = device;
  changed();
}
/** 账号切换或设备身份变化：回到自动范围 */
export function resetScope() {
  scopeChoice = null;
  currentDevice = "local";
  changed();
}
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
  resetScope();
}
