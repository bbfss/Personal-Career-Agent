import { useCallback, useEffect, useRef, useState } from "react";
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
}

const CHANNEL_CACHE = new WeakMap<DeviceConn, ChannelsCacheEntry>();
const CHANNEL_FRESH_MS = 30_000;
const CHANNEL_VISIBILITY_MS = 15_000;
let channelCacheEpoch = 0;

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
  const prev = getCachedChannels(conn);
  const next: ChannelsCacheEntry = {
    identity: conn.identityKey,
    generation: patch.generation ?? conn.generation,
    epoch: channelCacheEpoch,
    accounts: patch.accounts !== undefined ? patch.accounts : prev?.accounts,
    drivers: patch.drivers !== undefined ? patch.drivers : prev?.drivers,
    accountsAt: patch.accounts !== undefined ? now : (prev?.accountsAt ?? 0),
    driversAt: patch.drivers !== undefined ? now : (prev?.driversAt ?? 0),
  };
  CHANNEL_CACHE.set(conn, next);
  return next;
}

/** 判断缓存是否仍在新鲜期内（未过期、同代次、未被事件失效且账号与驱动均已就绪） */
export function isChannelsCacheFresh(conn?: DeviceConn, ttlMs = CHANNEL_FRESH_MS): boolean {
  const entry = getCachedChannels(conn);
  if (!conn || !entry) return false;
  if (entry.generation !== conn.generation || entry.epoch !== channelCacheEpoch) return false;
  if (entry.accounts === undefined || entry.drivers === undefined) return false;
  const now = Date.now();
  return now - entry.accountsAt < ttlMs && now - entry.driversAt < ttlMs;
}

/** 仅标记缓存过期，保留已有数据用于 stale-while-revalidate，不闪白屏或转圈 */
export function invalidateChannelsCache(conn?: DeviceConn): void {
  if (!conn) {
    channelCacheEpoch++;
    return;
  }
  const entry = CHANNEL_CACHE.get(conn);
  if (entry) {
    entry.accountsAt = 0;
    entry.driversAt = 0;
  }
}

export function useChannels(device?: DeviceKey, enabled = true) {
  const conn = useDeviceConn(device);
  const [accounts, setAccounts] = useState<ChannelAccount[] | undefined>(() => getCachedChannels(conn)?.accounts);
  const [drivers, setDrivers] = useState<ChannelDriver[] | undefined>(() => getCachedChannels(conn)?.drivers);
  const [error, setError] = useState("");
  const reqSeqRef = useRef(0);

  const fetchChannels = useCallback(async (force = true) => {
    if (!conn || !enabled) return;
    if (!force && isChannelsCacheFresh(conn)) return;
    const gen = conn.generation;
    const seq = ++reqSeqRef.current;
    // 账号列表与驱动探测解耦并行：绑定账号数毫秒内立即呈现，不被 lark-cli 等慢驱动探测阻塞
    const accountsTask = conn.client.channels().then(
      (a) => {
        if (gen !== conn.generation || seq !== reqSeqRef.current) return;
        setCachedChannels(conn, { accounts: a, generation: gen });
        setAccounts(a);
        setError("");
      },
      (e) => {
        if (gen !== conn.generation || seq !== reqSeqRef.current) return;
        if (!getCachedChannels(conn)?.accounts) setError(errText(e));
      },
    );
    const driversTask = conn.client.channelDrivers().then(
      (d) => {
        if (gen !== conn.generation || seq !== reqSeqRef.current) return;
        setCachedChannels(conn, { drivers: d, generation: gen });
        setDrivers(d);
      },
      (e) => {
        if (gen !== conn.generation || seq !== reqSeqRef.current) return;
        if (!getCachedChannels(conn)?.accounts && !getCachedChannels(conn)?.drivers) setError(errText(e));
      },
    );
    await Promise.all([accountsTask, driversTask]);
  }, [conn, enabled]);

  const reload = useCallback(async () => {
    if (conn) invalidateChannelsCache(conn);
    await fetchChannels(true);
  }, [conn, fetchChannels]);

  useEffect(() => {
    const cached = getCachedChannels(conn);
    setAccounts(cached?.accounts);
    setDrivers(cached?.drivers);
    setError("");
    if (!conn || !enabled) return;
    if (!isChannelsCacheFresh(conn)) void fetchChannels(false);
    const onReturn = () => {
      if (document.visibilityState === "visible" && !isChannelsCacheFresh(conn, CHANNEL_VISIBILITY_MS)) {
        void fetchChannels(false);
      }
    };
    document.addEventListener("visibilitychange", onReturn);
    const off = conn.events.onEvent((event) => {
      if (event.type === "channel") {
        invalidateChannelsCache(conn);
        void fetchChannels(true);
      }
    });
    const offReconnect = conn.events.onReconnect(() => {
      invalidateChannelsCache(conn);
      void fetchChannels(true);
    });
    return () => { document.removeEventListener("visibilitychange", onReturn); off(); offReconnect(); };
  }, [conn, enabled, fetchChannels]);

  return { accounts, drivers, error, reload };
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
  const [plugins, setPlugins] = useState<Plugin[]>();
  const [error, setError] = useState("");
  const reload = useCallback(async () => {
    if (!conn || !enabled) return;
    const gen = conn.generation;
    try {
      const data = await conn.client.plugins();
      if (gen !== conn.generation) return;
      setPlugins(data);
      setError("");
    } catch (e) {
      if (gen !== conn.generation) return;
      setError(errText(e));
    }
  }, [conn, enabled]);
  useEffect(() => {
    setPlugins(undefined);
    setError("");
    if (!conn || !enabled) return;
    void reload();
    const onReturn = () => { if (document.visibilityState === "visible") void reload(); };
    document.addEventListener("visibilitychange", onReturn);
    const off = conn.events.onEvent((event) => { if (event.type === "plugin") void reload(); });
    const offReconnect = conn.events.onReconnect(reload);
    return () => { document.removeEventListener("visibilitychange", onReturn); off(); offReconnect(); };
  }, [conn, enabled, reload]);
  return { plugins, error, reload };
}

export function useAgents(_reachable?: boolean | null, device?: DeviceKey) {
  const { agents, error, refresh } = useDeviceAgents(device);
  return { agents, agentError: error, refresh };
}
