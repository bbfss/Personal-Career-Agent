import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { errText, useDeviceAgents, useDeviceConn, type ChannelAccount, type ChannelDriver, type DeviceConn, type DeviceKey, type Plugin, type SkillSummary } from "./core";

export const CHANNELS = [
  { id: "web", name: "网页", connected: true },
  { id: "feishu", name: "飞书", connected: false },
  { id: "dingtalk", name: "钉钉", connected: false },
  { id: "wecom", name: "企业微信", connected: false },
  { id: "qq", name: "QQ", connected: false },
  { id: "wechat", name: "微信", connected: false },
];

export interface ChannelsCacheEntry {
  identity: string;
  generation: number;
  epoch: number;
  accounts?: ChannelAccount[];
  drivers?: ChannelDriver[];
  accountsAt: number;
  driversAt: number;
  accountsLoading: boolean;
  driversLoading: boolean;
  accountsError: string;
  driversError: string;
  accountsSeq: number;
  driversSeq: number;
}

const CHANNEL_CACHE = new WeakMap<DeviceConn, ChannelsCacheEntry>();
const CHANNEL_LISTENERS = new Set<() => void>();
const CHANNEL_FRESH_MS = 30_000;
const CHANNEL_VISIBILITY_MS = 15_000;
let channelCacheEpoch = 0;
let channelVersion = 0;

function notifyChannels() {
  channelVersion++;
  CHANNEL_LISTENERS.forEach((fn) => fn());
}

function subscribeChannels(fn: () => void) {
  CHANNEL_LISTENERS.add(fn);
  return () => { CHANNEL_LISTENERS.delete(fn); };
}

function getChannelVersion() {
  return channelVersion;
}

function ensureChannelEntry(conn: DeviceConn): ChannelsCacheEntry {
  const existing = CHANNEL_CACHE.get(conn);
  if (existing && existing.identity === conn.identityKey) return existing;
  const fresh: ChannelsCacheEntry = {
    identity: conn.identityKey,
    generation: conn.generation,
    epoch: channelCacheEpoch,
    accountsAt: 0,
    driversAt: 0,
    accountsLoading: false,
    driversLoading: false,
    accountsError: "",
    driversError: "",
    accountsSeq: 0,
    driversSeq: 0,
  };
  CHANNEL_CACHE.set(conn, fresh);
  return fresh;
}

/** 读取该连接的渠道缓存（仅在设备身份一致时有效，避免切设备串数据） */
export function getCachedChannels(conn?: DeviceConn): ChannelsCacheEntry | undefined {
  if (!conn) return undefined;
  const entry = CHANNEL_CACHE.get(conn);
  return entry && entry.identity === conn.identityKey ? entry : undefined;
}

/** 写入或局部更新渠道缓存 */
export function setCachedChannels(
  conn: DeviceConn,
  patch: { accounts?: ChannelAccount[]; drivers?: ChannelDriver[]; generation?: number },
): ChannelsCacheEntry {
  const now = Date.now();
  const prev = ensureChannelEntry(conn);
  const next: ChannelsCacheEntry = {
    ...prev,
    identity: conn.identityKey,
    generation: patch.generation ?? conn.generation,
    epoch: channelCacheEpoch,
    accounts: patch.accounts !== undefined ? patch.accounts : prev.accounts,
    drivers: patch.drivers !== undefined ? patch.drivers : prev.drivers,
    accountsAt: patch.accounts !== undefined ? now : prev.accountsAt,
    driversAt: patch.drivers !== undefined ? now : prev.driversAt,
    accountsLoading: patch.accounts !== undefined ? false : prev.accountsLoading,
    driversLoading: patch.drivers !== undefined ? false : prev.driversLoading,
    accountsError: patch.accounts !== undefined ? "" : prev.accountsError,
    driversError: patch.drivers !== undefined ? "" : prev.driversError,
  };
  CHANNEL_CACHE.set(conn, next);
  notifyChannels();
  return next;
}

function isPartFresh(entry: ChannelsCacheEntry | undefined, conn: DeviceConn, kind: "accounts" | "drivers", ttlMs = CHANNEL_FRESH_MS): boolean {
  if (!entry) return false;
  if (entry.generation !== conn.generation || entry.epoch !== channelCacheEpoch) return false;
  const value = kind === "accounts" ? entry.accounts : entry.drivers;
  const at = kind === "accounts" ? entry.accountsAt : entry.driversAt;
  return value !== undefined && Date.now() - at < ttlMs;
}

/** 判断缓存是否仍在新鲜期内（未过期、同代次、未被事件失效且账号与驱动均已就绪） */
export function isChannelsCacheFresh(conn?: DeviceConn, ttlMs = CHANNEL_FRESH_MS): boolean {
  if (!conn) return false;
  const entry = getCachedChannels(conn);
  return isPartFresh(entry, conn, "accounts", ttlMs) && isPartFresh(entry, conn, "drivers", ttlMs);
}

/** 仅标记缓存过期，保留已有数据用于 stale-while-revalidate，不闪白屏或转圈 */
export function invalidateChannelsCache(conn?: DeviceConn): void {
  if (!conn) {
    channelCacheEpoch++;
    notifyChannels();
    return;
  }
  const entry = CHANNEL_CACHE.get(conn);
  if (entry) {
    entry.accountsAt = 0;
    entry.driversAt = 0;
    notifyChannels();
  }
}

/** 解耦并行拉取单台设备的已接入账号与可接入驱动；账号数毫秒内立即就绪，不被慢驱动探测（如 lark-cli）阻塞 */
export async function fetchConnChannels(
  conn: DeviceConn,
  opts: { force?: boolean; includeDrivers?: boolean; ttlMs?: number } = {},
): Promise<void> {
  if (conn.status.phase !== "online" || !conn.client) return;
  const force = !!opts.force;
  const includeDrivers = opts.includeDrivers ?? true;
  const ttlMs = opts.ttlMs ?? CHANNEL_FRESH_MS;
  const gen = conn.generation;
  const entry = ensureChannelEntry(conn);
  if (entry.generation !== gen) {
    entry.generation = gen;
    entry.accountsAt = 0;
    entry.driversAt = 0;
    entry.accountsLoading = false;
    entry.driversLoading = false;
  }

  const tasks: Promise<void>[] = [];

  const needAccounts = typeof conn.client.channels === "function" && (force || (!isPartFresh(entry, conn, "accounts", ttlMs) && !entry.accountsLoading));
  if (needAccounts) {
    const seq = ++entry.accountsSeq;
    entry.accountsLoading = true;
    entry.accountsError = "";
    notifyChannels();
    tasks.push(
      conn.client.channels().then(
        (accounts) => {
          const cur = getCachedChannels(conn);
          if (!cur || cur !== entry || conn.generation !== gen || cur.accountsSeq !== seq) return;
          cur.accounts = accounts;
          cur.accountsAt = Date.now();
          cur.accountsLoading = false;
          cur.accountsError = "";
          cur.generation = gen;
          cur.epoch = channelCacheEpoch;
          notifyChannels();
        },
        (e) => {
          const cur = getCachedChannels(conn);
          if (!cur || cur !== entry || conn.generation !== gen || cur.accountsSeq !== seq) return;
          cur.accountsLoading = false;
          cur.accountsError = errText(e);
          notifyChannels();
        },
      ),
    );
  }

  const needDrivers = includeDrivers && typeof conn.client.channelDrivers === "function" && (force || (!isPartFresh(entry, conn, "drivers", ttlMs) && !entry.driversLoading));
  if (needDrivers) {
    const seq = ++entry.driversSeq;
    entry.driversLoading = true;
    entry.driversError = "";
    notifyChannels();
    tasks.push(
      conn.client.channelDrivers().then(
        (drivers) => {
          const cur = getCachedChannels(conn);
          if (!cur || cur !== entry || conn.generation !== gen || cur.driversSeq !== seq) return;
          cur.drivers = drivers;
          cur.driversAt = Date.now();
          cur.driversLoading = false;
          cur.driversError = "";
          cur.generation = gen;
          cur.epoch = channelCacheEpoch;
          notifyChannels();
        },
        (e) => {
          const cur = getCachedChannels(conn);
          if (!cur || cur !== entry || conn.generation !== gen || cur.driversSeq !== seq) return;
          cur.driversLoading = false;
          cur.driversError = errText(e);
          notifyChannels();
        },
      ),
    );
  }

  if (tasks.length) await Promise.all(tasks);
}

/** 后台静默预热在线设备的渠道账号缓存，点开「渠道」页时立即可见 */
export function prefetchChannels(conns: readonly DeviceConn[], opts: { includeDrivers?: boolean } = {}): void {
  for (const conn of conns) {
    if (!conn.enabled || conn.status.phase !== "online") continue;
    void fetchConnChannels(conn, { force: false, includeDrivers: opts.includeDrivers ?? false });
  }
}

export function useChannels(device?: DeviceKey, enabled = true) {
  const conn = useDeviceConn(device);
  useSyncExternalStore(subscribeChannels, getChannelVersion, getChannelVersion);
  const entry = getCachedChannels(conn);

  const reload = useCallback(async () => {
    if (!conn || !enabled) return;
    invalidateChannelsCache(conn);
    await fetchConnChannels(conn, { force: true, includeDrivers: true });
  }, [conn, enabled]);

  useEffect(() => {
    if (!conn || !enabled) return;
    void fetchConnChannels(conn, { force: false, includeDrivers: true });
    const onReturn = () => {
      if (document.visibilityState === "visible") {
        void fetchConnChannels(conn, { force: false, includeDrivers: true, ttlMs: CHANNEL_VISIBILITY_MS });
      }
    };
    document.addEventListener("visibilitychange", onReturn);
    const off = conn.events.onEvent((event) => {
      if (event.type === "channel") {
        invalidateChannelsCache(conn);
        void fetchConnChannels(conn, { force: true, includeDrivers: true });
      }
    });
    const offReconnect = conn.events.onReconnect(() => {
      invalidateChannelsCache(conn);
      void fetchConnChannels(conn, { force: true, includeDrivers: true });
    });
    return () => { document.removeEventListener("visibilitychange", onReturn); off(); offReconnect(); };
  }, [conn, enabled, conn?.generation, conn?.status.phase]);

  const accounts = entry?.accounts;
  const drivers = entry?.drivers;
  const accountsLoading = !!conn && enabled && (entry ? entry.accountsLoading : (conn.status.phase === "online" || conn.status.phase === "connecting"));
  const driversLoading = !!conn && enabled && (entry ? entry.driversLoading : (conn.status.phase === "online" || conn.status.phase === "connecting"));
  const error = !accounts ? (entry?.accountsError || (!drivers ? (entry?.driversError ?? "") : "")) : "";
  return { accounts, drivers, accountsLoading, driversLoading, error, reload };
}

export interface MultiChannelSource {
  conn: DeviceConn;
  accounts?: ChannelAccount[];
  drivers?: ChannelDriver[];
  accountsLoading: boolean;
  driversLoading: boolean;
  error: string;
}

/** 多设备渠道解耦汇总：每台设备的已接入账号与可接入驱动独立更新、互不阻塞，支持直接复用预热缓存 */
export function useMultiChannels(conns: readonly DeviceConn[]) {
  useSyncExternalStore(subscribeChannels, getChannelVersion, getChannelVersion);
  const sig = conns.map((c) => `${c.identityKey}:${c.generation}:${c.status.phase}`).join("|");

  useEffect(() => {
    if (!conns.length) return;
    const cleanups: (() => void)[] = [];
    for (const conn of conns) {
      void fetchConnChannels(conn, { force: false, includeDrivers: true });
      const off = conn.events.onEvent((event) => {
        if (event.type === "channel") {
          invalidateChannelsCache(conn);
          void fetchConnChannels(conn, { force: true, includeDrivers: true });
        }
      });
      const offReconnect = conn.events.onReconnect(() => {
        invalidateChannelsCache(conn);
        void fetchConnChannels(conn, { force: true, includeDrivers: true });
      });
      cleanups.push(off, offReconnect);
    }
    const onReturn = () => {
      if (document.visibilityState !== "visible") return;
      for (const conn of conns) {
        void fetchConnChannels(conn, { force: false, includeDrivers: true, ttlMs: CHANNEL_VISIBILITY_MS });
      }
    };
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      cleanups.forEach((off) => off());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);

  const reload = useCallback(async (targetConn?: DeviceConn) => {
    const targets = targetConn ? [targetConn] : conns;
    await Promise.all(
      targets.map((c) => {
        invalidateChannelsCache(c);
        return fetchConnChannels(c, { force: true, includeDrivers: true });
      }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);

  const sources: MultiChannelSource[] = conns.map((conn) => {
    const entry = getCachedChannels(conn);
    const active = conn.status.phase === "online" || conn.status.phase === "connecting";
    const accounts = entry?.accounts;
    const drivers = entry?.drivers;
    return {
      conn,
      accounts,
      drivers,
      accountsLoading: entry ? entry.accountsLoading : active,
      driversLoading: entry ? entry.driversLoading : active,
      error: !accounts ? (entry?.accountsError || (!drivers ? (entry?.driversError ?? "") : "")) : "",
    };
  });

  return { sources, reload };
}

export function useSkills(device?: DeviceKey) {
  const conn = useDeviceConn(device);
  const [skills, setSkills] = useState<SkillSummary[]>();
  const [error, setError] = useState("");
  const reload = useCallback(async () => {
    if (!conn) return;
    const gen = conn.generation;
    try {
      const data = await conn.client.skills();
      if (gen !== conn.generation) return;
      setSkills(data);
      setError("");
    } catch (e) {
      if (gen !== conn.generation) return;
      setError(errText(e));
    }
  }, [conn]);
  useEffect(() => {
    setSkills(undefined);
    setError("");
    if (!conn) return;
    void reload();
    const onReturn = () => { if (document.visibilityState === "visible") void reload(); };
    document.addEventListener("visibilitychange", onReturn);
    const off = conn.events.onEvent((event) => { if (event.type === "skill") void reload(); });
    const offReconnect = conn.events.onReconnect(reload);
    return () => { document.removeEventListener("visibilitychange", onReturn); off(); offReconnect(); };
  }, [conn, reload]);
  return { skills, error, reload };
}

export function usePlugins(device?: DeviceKey, enabled = true) {
  const conn = useDeviceConn(device);
  const [state, setState] = useState<{ conn?: DeviceConn; plugins?: Plugin[]; error: string }>({ error: "" });
  const reload = useCallback(async () => {
    if (!conn || !enabled) return;
    const gen = conn.generation;
    try {
      const data = await conn.client.plugins();
      if (gen !== conn.generation) return;
      setState({ conn, plugins: data, error: "" });
    } catch (e) {
      if (gen !== conn.generation) return;
      setState({ conn, plugins: undefined, error: errText(e) });
    }
  }, [conn, enabled]);
  useEffect(() => {
    setState({ conn, plugins: undefined, error: "" });
    if (!conn || !enabled) return;
    void reload();
    const onReturn = () => { if (document.visibilityState === "visible") void reload(); };
    document.addEventListener("visibilitychange", onReturn);
    const off = conn.events.onEvent((event) => { if (event.type === "plugin") void reload(); });
    const offReconnect = conn.events.onReconnect(reload);
    return () => { document.removeEventListener("visibilitychange", onReturn); off(); offReconnect(); };
  }, [conn, enabled, reload]);
  const aligned = state.conn === conn;
  return { plugins: aligned ? state.plugins : undefined, error: aligned ? state.error : "", reload };
}

export function useAgents(_reachable?: boolean | null, device?: DeviceKey) {
  const { agents, error, refresh } = useDeviceAgents(device);
  return { agents, agentError: error, refresh };
}
