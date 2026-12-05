// 资料页（知识库、岗位、技能）的多设备汇总：每台设备各自读取、互不阻塞，条目始终带着所属设备
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { errText } from "./api";
import { makeRef, refKey, useConnections, useDeviceConn, useDeviceKey, type DeviceConn, type DeviceKey } from "./devices";
import { platform } from "./platform";
import { useMergedConvs, type Scope } from "./store";
import type { ServerEvent } from "./types";
import { useWorkspaceRevision, workspaceTitle, workspaceView } from "./workspace";

// ---------------------------------------------------------------- 读取

export interface ResourceSpec<T> {
  load(conn: DeviceConn): Promise<T>;
  /** 收到哪些实时事件后重新读取 */
  stale(e: ServerEvent): boolean;
}
export interface ResourceSource<T> {
  conn: DeviceConn;
  /** 离线后保留最后一次读到的内容；从未读到为 null */
  data: T | null;
  error: string | null;
  loading: boolean;
}
interface Slot<T> { identity: string; data: T | null; error: string | null }
interface Entry<T> {
  slot: Slot<T>;
  seq: number;
  /** 已经读取过的连接代次 */
  generation: number | null;
  timer?: ReturnType<typeof setTimeout>;
  off(): void;
}

/** 与界面无关的加载器；spec 须保持同一引用 */
export function createResourceStore<T>(spec: ResourceSpec<T>) {
  const entries = new Map<DeviceConn, Entry<T>>();
  const listeners = new Set<() => void>();
  let snapshot: ReadonlyMap<DeviceConn, Slot<T>> = new Map();
  const publish = () => {
    snapshot = new Map([...entries].map(([conn, entry]) => [conn, entry.slot]));
    listeners.forEach((fn) => fn());
  };
  async function load(conn: DeviceConn) {
    const entry = entries.get(conn);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    if (conn.status.phase !== "online") return;
    const generation = conn.generation, mine = ++entry.seq;
    entry.generation = generation;
    // 设备已移出范围、换了身份、重新连接或有更新的读取时，丢弃这次结果
    const valid = () => entries.get(conn) === entry && mine === entry.seq && generation === conn.generation && conn.identityKey === entry.slot.identity;
    const put = (next: Partial<Slot<T>>) => {
      if (!valid()) return;
      entry.slot = { ...entry.slot, ...next };
      publish();
    };
    try {
      put({ data: await spec.load(conn), error: null });
    } catch (e) {
      put({ error: errText(e) });
    }
  }
  const soon = (conn: DeviceConn) => {
    const entry = entries.get(conn);
    if (entry && !entry.timer) entry.timer = setTimeout(() => void load(conn), 200);
  };
  function drop(conn: DeviceConn, entry: Entry<T>) {
    entries.delete(conn);
    clearTimeout(entry.timer);
    entry.off();
  }
  return {
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    getSnapshot: () => snapshot,
    /** 与当前范围对齐：退订移出的设备，订阅新设备，刚连上或重新连上的立即读取。传空数组即全部清理 */
    sync(conns: readonly DeviceConn[]) {
      let changed = false;
      for (const [conn, entry] of entries) {
        if (conns.includes(conn) && entry.slot.identity === conn.identityKey) continue;
        drop(conn, entry);
        changed = true;
      }
      for (const conn of conns) {
        if (entries.has(conn)) continue;
        const entry: Entry<T> = { slot: { identity: conn.identityKey, data: null, error: null }, seq: 0, generation: null, off() {} };
        entries.set(conn, entry);
        const offs = [
          conn.events.onEvent((e) => { if (spec.stale(e)) soon(conn); }),
          conn.events.onReconnect(() => soon(conn)),
        ];
        entry.off = () => offs.forEach((off) => off());
        changed = true;
      }
      if (changed) publish();
      for (const [conn, entry] of entries) if (conn.status.phase === "online" && entry.generation !== conn.generation) void load(conn);
    },
    /** 重新读取一台或全部设备 */
    async reload(conn?: DeviceConn) { await Promise.all((conn ? [conn] : [...entries.keys()]).map(load)); },
    refreshSoon() { for (const conn of entries.keys()) soon(conn); },
    /** 写入成功后直接采用返回值，并作废更早发出的读取 */
    update(conn: DeviceConn, fn: (data: T) => T) {
      const entry = entries.get(conn);
      if (!entry || entry.slot.data === null || entry.slot.identity !== conn.identityKey) return;
      entry.seq++;
      entry.slot = { ...entry.slot, data: fn(entry.slot.data), error: null };
      publish();
    },
  };
}

export const resourceSources = <T>(conns: readonly DeviceConn[], slots: ReadonlyMap<DeviceConn, Slot<T>>): ResourceSource<T>[] =>
  conns.map((conn) => {
    const slot = slots.get(conn);
    const { data, error } = slot && slot.identity === conn.identityKey ? slot : { data: null, error: null };
    const phase = conn.status.phase;
    const shown = phase === "online" ? error : null;
    return { conn, data, error: shown, loading: data === null && !shown && (phase === "online" || phase === "connecting") };
  });

/** 汇总各设备的同类资料；spec 须为模块常量或经 useMemo 固定 */
export function useDeviceResources<T>(conns: readonly DeviceConn[], spec: ResourceSpec<T>) {
  const store = useMemo(() => createResourceStore(spec), [spec]);
  const slots = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const connections = useConnections(); // 连接状态变化时重新对齐
  useEffect(() => store.sync(conns), [store, conns, connections]);
  useEffect(() => {
    const off = platform().onForeground(store.refreshSoon);
    return () => { off(); store.sync([]); };
  }, [store]);
  const sources = useMemo(() => resourceSources(conns, slots), [conns, slots, connections]); // eslint-disable-line react-hooks/exhaustive-deps
  return { sources, reload: store.reload, update: store.update };
}

/** 资料页有效设备列表：自动范围落到离线单设备（如曾缓存过会话或工作区）时，只回退到参与判定的在线设备，不把离线的异公司设备混入；手动或原本的「全部」保持不变 */
export function resourceScopeConns(connections: readonly DeviceConn[], scope: Scope, scopeManual: boolean): DeviceConn[] {
  const enabled = connections.filter((c) => c.enabled);
  if (scopeManual || scope === "all") return enabled.filter((c) => scope === "all" || c.key === scope);
  const current = enabled.find((c) => c.key === scope);
  if (current?.status.phase === "online") return [current];
  const online = enabled.filter((c) => c.status.phase === "online");
  if (!online.length) return current ? [current] : [];
  if (online.length > 1) return online;
  return [online[0]];
}

/** 资料页有效范围：与 resourceScopeConns 一致，用于计算列表新建入口状态 */
export function effectiveResourceScope(connections: readonly DeviceConn[], scope: Scope, scopeManual: boolean): Scope {
  if (scopeManual || scope === "all") return scope;
  const conns = resourceScopeConns(connections, scope, scopeManual);
  if (conns.length > 1) return "all";
  return conns[0]?.key ?? scope;
}

/** 跟随左上角全局 scope 的在线服务端列表：全部设备时返回全部在线服务端；指定设备时仅返回该设备；无在线设备时回退到当前路由设备 */
export function useScopedOnlineConns(): DeviceConn[] {
  const routeDevice = useDeviceKey();
  const routeConn = useDeviceConn();
  const connections = useConnections();
  const { scope } = useMergedConvs();
  return useMemo(() => {
    const enabled = connections.filter((c) => c.enabled);
    const online = enabled.filter((c) => c.status.phase === "online");
    if (scope === "all") {
      if (online.length) return online;
      if (routeConn) return [routeConn];
      return enabled.slice(0, 1);
    }
    const picked = enabled.find((c) => c.key === scope);
    if (picked) return [picked];
    if (online.length) return online;
    if (routeConn) return [routeConn];
    return enabled.filter((c) => c.key === routeDevice);
  }, [connections, scope, routeConn, routeDevice]);
}

export function useResourceScope(): Scope {
  const revision = useWorkspaceRevision();
  const { scope, scopeManual } = useMergedConvs();
  const connections = useConnections();
  return useMemo(() => effectiveResourceScope(connections, scope, scopeManual), [connections, scope, scopeManual, revision]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** 当前资料范围内已启用的设备；连接状态或工作区信息变化时更新 */
export function useScopedConns(): DeviceConn[] {
  const revision = useWorkspaceRevision();
  const { scope, scopeManual } = useMergedConvs();
  const connections = useConnections();
  return useMemo(() => resourceScopeConns(connections, scope, scopeManual), [connections, scope, scopeManual, revision]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** 当前资料范围内是否有设备启用某模块 */
export function useScopeModule(name: string): boolean {
  return useScopedConns().some((c) => workspaceView(c).modules.includes(name));
}

// ---------------------------------------------------------------- 合并与来源

/** 带所属设备的条目。不同设备会有同名文件，列表 key 和选中判断一律用 refKey */
export type Sourced<R> = R & { conn: DeviceConn; device: DeviceKey; refKey: string };
export const mergeSources = <T, R extends object>(
  sources: readonly ResourceSource<T>[], rows: (data: T, conn: DeviceConn) => readonly R[], idOf: (row: R) => string,
): Sourced<R>[] => sources.flatMap(({ conn, data }) => data === null ? [] : rows(data, conn).map((row) => ({
  ...row, conn, device: conn.key, refKey: refKey(makeRef(conn.key, idOf(row))),
})));

/** 来源名称：工作区名，与其他设备同名时改用设备名 */
export function sourceLabel(conn: DeviceConn, conns: readonly DeviceConn[]): string {
  const title = workspaceTitle(conn);
  return conns.some((c) => c.key !== conn.key && workspaceTitle(c) === title) ? conn.name : title;
}

/** 汇总后没有条目时的状态：有设备读到数据就不算离线，仍在连接的设备也不拖住已读到的结果 */
export function emptyState(sources: readonly ResourceSource<unknown>[]): "loading" | "error" | "empty" | "offline" {
  const read = sources.some((s) => s.data !== null);
  if (sources.some((s) => s.loading && (s.conn.status.phase === "online" || !read))) return "loading";
  if (sources.some((s) => s.error)) return "error";
  return read ? "empty" : "offline";
}

/** 地址没有指定条目时的默认选中项：选定后保持不变，其他设备的数据晚到也不会换掉正在编辑的内容 */
export const keepSelected = <R extends { refKey: string }>(selected: string | undefined, all: readonly R[], first: R | undefined): R | undefined =>
  all.find((r) => r.refKey === selected) ?? first;

/** 汇总列表默认选中的条目；编辑中锁定原设备和条目，不因设备重连或范围变化卸载编辑器 */
export interface HeldSelection { device: DeviceKey; id: string; refKey: string }
export function resolveListSelection<R extends { device: DeviceKey; refKey: string }>(
  held: HeldSelection | undefined,
  locked: boolean,
  all: readonly R[],
  first: R | undefined,
  idOf: (row: R) => string,
): HeldSelection | undefined {
  if (locked && held) return held;
  const hit = keepSelected(held?.refKey, all, first);
  return hit ? { device: hit.device, id: idOf(hit), refKey: hit.refKey } : undefined;
}

/** 同名分类跨设备归为一组（各设备的分类编号互不相通），未分类排在最后 */
export function groupByCategory<R extends { category: string; device: DeviceKey }>(
  docs: readonly R[], categoriesOf: (device: DeviceKey) => readonly { id: string; name: string }[],
): { name: string; docs: R[] }[] {
  const groups = new Map<string, R[]>();
  const names = new Map<DeviceKey, Map<string, string>>();
  for (const device of new Set(docs.map((d) => d.device))) {
    const own = new Map(categoriesOf(device).map((c) => [c.id, c.name]));
    names.set(device, own);
    for (const name of own.values()) if (!groups.has(name)) groups.set(name, []);
  }
  const unsorted: R[] = [];
  for (const doc of docs) {
    if (!doc.category) { unsorted.push(doc); continue; }
    const name = names.get(doc.device)!.get(doc.category) ?? doc.category;
    const group = groups.get(name);
    if (group) group.push(doc);
    else groups.set(name, [doc]);
  }
  return [...[...groups].map(([name, list]) => ({ name, docs: list })), { name: "", docs: unsorted }].filter((g) => g.docs.length);
}
/** 切换写入目标后，把已选分类换成新设备的同名分类；没有同名的归入未分类 */
export function carryCategory(id: string, from: readonly { id: string; name: string }[], to: readonly { id: string; name: string }[]): string {
  const name = from.find((c) => c.id === id)?.name;
  return (name !== undefined && to.find((c) => c.name === name)?.id) || "";
}
