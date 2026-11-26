import { useCallback, useEffect, useState } from "react";
import { api, errText, loadConvs, onEvent, onReconnect, type AgentSummary, type ChannelAccount, type ChannelDriver, type Plugin, type SkillSummary } from "./core";

export const CHANNELS = [
  { id: "web", name: "网页", connected: true },
  { id: "feishu", name: "飞书", connected: false },
  { id: "dingtalk", name: "钉钉", connected: false },
  { id: "wecom", name: "企业微信", connected: false },
  { id: "qq", name: "QQ", connected: false },
  { id: "wechat", name: "微信", connected: false },
];

export function useChannels() {
  const [accounts, setAccounts] = useState<ChannelAccount[]>();
  const [drivers, setDrivers] = useState<ChannelDriver[]>();
  const [error, setError] = useState("");
  const reload = useCallback(async () => {
    try {
      const [a, d] = await Promise.all([api.channels(), api.channelDrivers()]);
      setAccounts(a);
      setDrivers(d);
      setError("");
    } catch (e) {
      setError(errText(e));
    }
  }, []);
  useEffect(() => {
    void reload();
    const onReturn = () => { if (document.visibilityState === "visible") void reload(); };
    document.addEventListener("visibilitychange", onReturn);
    const off = onEvent((event) => { if (event.type === "channel") void reload(); });
    const offReconnect = onReconnect(reload);
    return () => { document.removeEventListener("visibilitychange", onReturn); off(); offReconnect(); };
  }, [reload]);
  return { accounts, drivers, error, reload };
}

export function useSkills() {
  const [skills, setSkills] = useState<SkillSummary[]>();
  const [error, setError] = useState("");
  const reload = useCallback(async () => {
    try {
      setSkills(await api.skills());
      setError("");
    } catch (e) {
      setError(errText(e));
    }
  }, []);
  useEffect(() => {
    void reload();
    const onReturn = () => { if (document.visibilityState === "visible") void reload(); };
    document.addEventListener("visibilitychange", onReturn);
    const off = onEvent((event) => { if (event.type === "skill") void reload(); });
    const offReconnect = onReconnect(reload);
    return () => { document.removeEventListener("visibilitychange", onReturn); off(); offReconnect(); };
  }, [reload]);
  return { skills, error, reload };
}

export function usePlugins() {
  const [plugins, setPlugins] = useState<Plugin[]>();
  const [error, setError] = useState("");
  const reload = useCallback(async () => {
    try {
      setPlugins(await api.plugins());
      setError("");
    } catch (e) {
      setError(errText(e));
    }
  }, []);
  useEffect(() => {
    void reload();
    const onReturn = () => { if (document.visibilityState === "visible") void reload(); };
    document.addEventListener("visibilitychange", onReturn);
    const off = onEvent((event) => { if (event.type === "plugin") void reload(); });
    const offReconnect = onReconnect(reload);
    return () => { document.removeEventListener("visibilitychange", onReturn); off(); offReconnect(); };
  }, [reload]);
  return { plugins, error, reload };
}

export function useAgents(reachable: boolean | null) {
  const [agents, setAgents] = useState<AgentSummary[]>();
  const [agentError, setError] = useState("");
  const refresh = useCallback(async () => {
    try {
      setAgents(await api.agents());
      setError("");
    } catch (error) {
      setError(errText(error));
    }
  }, []);
  useEffect(() => { void refresh(); }, [refresh, reachable]);
  useEffect(() => {
    const offReconnect = onReconnect(refresh);
    let timer: ReturnType<typeof setTimeout>;
    let reloadList = false;
    const unsubscribe = onEvent((e) => {
      if (e.type !== "agent" && e.type !== "contact" && !(e.type === "conversation" && "agent_id" in e)) return;
      reloadList ||= e.type === "agent" && !!e.deleted;
      clearTimeout(timer);
      timer = setTimeout(() => {
        void refresh();
        if (reloadList) void loadConvs();
        reloadList = false;
      }, 150);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
      offReconnect();
    };
  }, [refresh]);
  return { agents, agentError, refresh };
}
