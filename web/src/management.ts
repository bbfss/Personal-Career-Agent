import { useCallback, useEffect, useState } from "react";
import { errText, useDeviceAgents, useDeviceConn, type ChannelAccount, type ChannelDriver, type DeviceKey, type Plugin, type SkillSummary } from "./core";

export const CHANNELS = [
  { id: "web", name: "网页", connected: true },
  { id: "feishu", name: "飞书", connected: false },
  { id: "dingtalk", name: "钉钉", connected: false },
  { id: "wecom", name: "企业微信", connected: false },
  { id: "qq", name: "QQ", connected: false },
  { id: "wechat", name: "微信", connected: false },
];

export function useChannels(device?: DeviceKey, enabled = true) {
  const conn = useDeviceConn(device);
  const [accounts, setAccounts] = useState<ChannelAccount[]>();
  const [drivers, setDrivers] = useState<ChannelDriver[]>();
  const [error, setError] = useState("");
  const reload = useCallback(async () => {
    if (!conn || !enabled) return;
    const gen = conn.generation;
    try {
      const [a, d] = await Promise.all([conn.client.channels(), conn.client.channelDrivers()]);
      if (gen !== conn.generation) return;
      setAccounts(a);
      setDrivers(d);
      setError("");
    } catch (e) {
      if (gen !== conn.generation) return;
      setError(errText(e));
    }
  }, [conn, enabled]);
  useEffect(() => {
    setAccounts(undefined);
    setDrivers(undefined);
    setError("");
    if (!conn || !enabled) return;
    void reload();
    const onReturn = () => { if (document.visibilityState === "visible") void reload(); };
    document.addEventListener("visibilitychange", onReturn);
    const off = conn.events.onEvent((event) => { if (event.type === "channel") void reload(); });
    const offReconnect = conn.events.onReconnect(reload);
    return () => { document.removeEventListener("visibilitychange", onReturn); off(); offReconnect(); };
  }, [conn, enabled, reload]);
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
