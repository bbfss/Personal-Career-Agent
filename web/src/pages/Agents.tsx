import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeft, Bot, Check, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, CopyPlus, Plus } from "lucide-react";
import {
  activeModel, activeVersion, agentPath, agentVersions, ApiError, changedFields, isUnconfirmed, majorChanges, modelSummary,
  parseAgentRoute, rebaseFields, rebaseVersion, newRequestId, routeWriteScope, sameValue, setupKeys, supports,
  useClient, useConnections, useConvStore, useDeviceAgents, useDeviceConn, useDeviceKey, useMergedConvs, useScopedAgents,
  useWriteTarget, visibleVersions, type Agent, type AgentModel, type AgentTab, type EmbeddingService,
  type ModelKind, type ModelService, type ModelTest, type Plugin, type SkillSummary, type VersionDraft,
} from "../core";
import { CHANNELS, useChannels, usePlugins, useSkills } from "../management";
import { Avatar, cx, DeviceBadge, Empty, errText, go, href, Markdown, Modal, NoWriteTarget, ReadOnlyBadge, Select,
  SourceBadge, Spinner, Switch, toast, useLeaveGuard, type SelectOption } from "../ui";
import { DpoExportControl } from "./Annotate";
import { ProposalSections } from "./Proposals";
import { HistoryImports } from "./HistoryImports";
import { Field, WriteTargetField } from "./Inbox";
import { ChannelMark, ChannelStatusBadge } from "./Tools";

export default function Agents({ routeId, onSavedRoute }: { routeId?: string; onSavedRoute: (id: string) => void }) {
  const route = parseAgentRoute(routeId);
  const conn = useDeviceConn();
  if (route.id === "new") return <NewAgent />;
  if (route.id) return <AgentEditor key={conn?.identityKey + "/" + route.id} id={route.id} version={route.version} tab={route.tab} onSavedRoute={onSavedRoute} />;
  return <AgentList />;
}

function AgentList() {
  const agents = useScopedAgents();
  const { scope: range, device: target } = useMergedConvs();
  const scope = useConnections().filter((c) => c.enabled && (range === "all" || c.key === range));
  const multi = scope.filter((c) => c.status.phase === "online").length > 1;
  const failed = scope.filter((c) => c.agents.error && !c.agents.agents);
  const loading = scope.some((c) => !c.agents.agents && !c.agents.error && (c.status.phase === "online" || c.status.phase === "connecting"));
  const disabled = agents.filter(a => !a.enabled);
  const rows = (group: typeof agents, disabled: boolean) => <ul aria-labelledby={disabled ? "disabled-agents" : undefined} className="divide-y divide-line border-t border-line">{group.map((a) => (
            <li key={a.refKey}>
              <a href={href("agents", a.id, a.device)} className="data-row">
                <Avatar name={a.name} image={a.avatar} device={a.device} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-semibold">{a.name}</span>
                    <span className="version-chip">{activeVersion(a)}</span>
                    {a.default && <span className="quiet-badge">默认员工</span>}
                  </div>
                  <p className="mt-0.5 truncate text-[13px] text-muted">{[modelSummary(a.model), a.description].filter(Boolean).join(" · ")}</p>
                  {multi && <DeviceBadge name={a.deviceName} platform={a.devicePlatform} className="mt-0.5" />}
                </div>
                <span className={cx("shrink-0 text-2xs", disabled && a.conversations ? "text-warn" : "text-muted")}>{a.conversations} 个会话</span>
                <ChevronRight className="h-4 w-4 shrink-0 text-faint" />
              </a>
            </li>
          ))}</ul>;
  return (
    <div className="h-full overflow-y-auto bg-panel">
      <div className="page-content">
        <header className="page-heading">
          <h1>AI 员工</h1>
          <div className="flex items-center gap-2">
            <a href={href("agents", "new", target)} className="btn-primary"><Plus className="h-4 w-4" />添加员工</a>
          </div>
        </header>
        {failed.map((c) => <p key={c.key} role="alert" className="mb-3 text-danger">{multi && `${c.name}：`}{c.agents.error} <button className="btn-outline" onClick={() => void c.agents.refresh()}>重试</button></p>)}
        {!agents.length ? (loading ? <Spinner /> : !failed.length && <Empty icon={<Bot />} title="暂无 AI 员工" />)
          : <>{rows(agents.filter(a => a.enabled), false)}
          {disabled.length > 0 && <><h2 id="disabled-agents" className="mt-6 mb-2 text-muted">已停用 {disabled.length}</h2>{rows(disabled, true)}</>}</>}
      </div>
    </div>
  );
}

function NewAgent() {
  const routeDevice = useDeviceKey();
  const scope = routeWriteScope(useConvStore(s => s.scope), routeDevice);
  const conns = useConnections().filter(c => c.enabled && (scope === "all" || scope === c.key));
  const target = useWriteTarget(routeDevice, c => c.canOperate && supports(c, "agent_versions_v1") === true, scope);
  const { agents, error: listError, refresh } = useDeviceAgents(target?.device);
  const [name, setName] = useState(""), [from, setFrom] = useState(""), [version, setVersion] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const release = useLeaveGuard(!!(name || from), () => { setName(""); setFrom(""); });
  const clientRequestId = useRef<string | null>(null);
  useEffect(() => { clientRequestId.current = null; }, [name, from, version, target?.device]);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  if (!target) return <NoWriteTarget conns={conns} label="员工" outdated={c => supports(c, "agent_versions_v1") === false}
    waiting={conns.some(c => (c.status.phase === "online" || c.status.phase === "connecting") && !c.info)} onBack={() => go("agents")} />;
  const source = agents?.find(a => a.id === from);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!target.canWrite || !target.conn || busy || !name.trim() || (from && !source)) return;
    const { conn, device } = target;
    setBusy(true); setError("");
    try {
      const a = await conn.client.createAgent({ client_request_id: clientRequestId.current ??= newRequestId(), name: name.trim(), channels: [], default: false, enabled: true,
        ...(source ? { copy_from: source.id, copy_from_version: version } : { persona: "", playbook: "" }) });
      if (!alive.current) return;
      clientRequestId.current = null;
      release(); void refresh(); go("agents", a.id, device);
    } catch (e) {
      if (isUnconfirmed(e)) await refresh();
      if (alive.current) setError(errText(e));
    } finally { if (alive.current) setBusy(false); }
  };
  return <div className="h-full overflow-auto bg-panel">
    <header className="editor-bar"><a className="icon-btn" aria-label="返回 AI 员工" href={href("agents")}><ArrowLeft /></a>
      <h1 className="flex-1">添加员工</h1><button className="btn-primary" form="agent-new" disabled={!target.canWrite || busy || !name.trim()}>创建员工</button></header>
    <form className="page-content settings-form" id="agent-new" onSubmit={submit}><section>
      {error && <p role="alert" className="text-danger">{error}</p>}
      <WriteTargetField target={target} disabled={busy} onChange={device => { setFrom(""); setVersion(""); setError(""); target.pick(device); }} />
      <Field label="名字" required><input className="input" required autoFocus disabled={busy} value={name} onChange={e => setName(e.target.value)} /></Field>
      <Field label="底稿"><Select value={from} disabled={busy || !agents} onChange={id => {
        setFrom(id); const a = agents?.find(a => a.id === id); setVersion(a ? activeVersion(a) : "");
      }} options={[{ value: "", label: "空白" }, ...(agents ?? []).map(a => ({ value: a.id, label: a.name + (a.enabled ? "" : " · 已停用") }))]} /></Field>
      {listError && <p role="alert">{listError} <button type="button" className="btn-outline" onClick={refresh}>重试</button></p>}
      {source && <Field label="版本"><Select disabled={busy} value={version} onChange={setVersion}
        options={[...agentVersions(source)].reverse().map(v => ({ value: v, label: v + (v === activeVersion(source) ? " · 线上" : "") }))} /></Field>}
    </section></form>
  </div>;
}

type DraftState = { base: Agent; draft: Agent; conflicts: string[] };
const clean = (agent: Agent): DraftState => ({ base: agent, draft: agent, conflicts: [] });
const versionKeys = ["model", "persona", "playbook"] as const;
function fieldValue(agent: Agent, key: string) {
  return key.startsWith("model.") ? agent.model[key.slice(6) as keyof AgentModel] : agent[key as keyof Agent];
}
function mergeDraft(state: DraftState | null, latest: Agent, version: boolean): DraftState {
  if (!state) return clean(latest);
  if (version) {
    const merged = rebaseVersion(state.base, state.draft, latest);
    const sameAsLatest = merged.draft.persona === latest.persona && merged.draft.playbook === latest.playbook && sameValue(merged.draft.model, latest.model);
    const conflicts = sameAsLatest ? [] : [...new Set([...state.conflicts, ...merged.conflicts])];
    return { base: latest, draft: { ...latest, ...merged.draft }, conflicts };
  }
  const merged = rebaseFields(state.base, state.draft, latest, setupKeys);
  const draft = { ...latest, ...merged.draft };
  const unresolved = state.conflicts.filter(key => !sameValue(fieldValue(draft, key), fieldValue(latest, key)));
  return { base: latest, draft, conflicts: [...new Set([...unresolved, ...merged.conflicts])] };
}
function resolveDraft(state: DraftState, mine: boolean): DraftState {
  if (!mine && state.conflicts.includes("version")) return clean(state.base);
  const draft = { ...state.draft, model: { ...state.draft.model } };
  if (!mine) for (const key of state.conflicts) {
    if (key.startsWith("model.")) Object.assign(draft.model, { [key.slice(6)]: fieldValue(state.base, key) });
    else Object.assign(draft, { [key]: fieldValue(state.base, key) });
  }
  return { ...state, draft, conflicts: [] };
}
const modelLabels: Record<keyof AgentModel, string> = { provider: "对话服务", model: "对话模型", lora: "LoRA", temperature: "采样温度", embedding: "向量模型" };
function modelDifferences(a: AgentModel, b: AgentModel) {
  return (Object.keys(modelLabels) as (keyof AgentModel)[]).filter(k => !sameValue(a[k], b[k]));
}
function AgentEditor({ id, version, tab, onSavedRoute }: { id: string; version?: string; tab: AgentTab; onSavedRoute: (id: string) => void }) {
  const device = useDeviceKey(), conn = useDeviceConn(), client = useClient();
  const capable = supports(conn, "agent_versions_v1"), readOnly = !conn?.canOperate;
  const multi = useConnections().filter(c => c.enabled && c.status.phase === "online").length > 1;
  const [versionState, setVersionState] = useState<DraftState | null>(null), [settings, setSettings] = useState<DraftState | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [deleted, setDeleted] = useState(false);
  const [mutationError, setMutationError] = useState("");
  const [dialog, setDialog] = useState<"create" | "major" | "activate" | "delete" | null>(null);
  const [activate, setActivate] = useState(false);
  const [models, setModels] = useState<ModelService[]>(), [embeddings, setEmbeddings] = useState<EmbeddingService[]>();
  const [modelError, setModelError] = useState("");
  const [testing, setTesting] = useState(false), [result, setResult] = useState<ModelTest>();
  const testRequest = useRef(0);
  const clientRequestId = useRef<string | null>(null);
  const pinned = useRef(version), routeVersion = useRef(version), pid = useRef<string | null>(null);
  const requests = useRef(0), lifetime = useRef(0);
  const refreshTimer = useRef<ReturnType<typeof setTimeout>>();
  const navigation = useRef({ tab, onSavedRoute });
  navigation.current = { tab, onSavedRoute };
  const load = useCallback(async () => {
    clearTimeout(refreshTimer.current);
    if (capable == null) return;
    const request = ++requests.current, gen = conn?.generation;
    const valid = () => request === requests.current && gen === conn?.generation;
    try {
      const a = await client.agent(id, capable ? pinned.current : undefined);
      if (!valid()) return;
      pinned.current = a.version ?? activeVersion(a);
      if (capable && !routeVersion.current && a.version && a.version !== activeVersion(a)) {
        // 线上版被外部切换后，地址继续指向当前查看的版本。
        routeVersion.current = a.version;
        navigation.current.onSavedRoute(agentPath(id, { version: a.version, tab: navigation.current.tab }));
      }
      pid.current = a.persona_id;
      setDeleted(false); setError("");
      setVersionState(prev => mergeDraft(prev, a, true)); setSettings(prev => mergeDraft(prev, a, false));
      return a;
    } catch (e) {
      if (!valid()) return;
      if (e instanceof ApiError && e.status === 404) setDeleted(true);
      else setError(errText(e));
    }
  }, [id, client, conn, capable]);
  const scheduleRefresh = useCallback(() => {
    clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => void load(), 100);
  }, [load]);
  useEffect(() => {
    if (routeVersion.current !== version) {
      clientRequestId.current = null;
      pinned.current = version; routeVersion.current = version; setVersionState(null); setBusy(false); setDialog(null); setMutationError("");
    }
    void load();
    const off = conn?.events.onEvent(e => {
      if (e.type === "agent" && e.agent_id === id || e.type === "persona" && e.persona_id === pid.current) {
        if (e.deleted) { clearTimeout(refreshTimer.current); ++requests.current; setDeleted(true); }
        else scheduleRefresh();
      }
    });
    const reconnect = conn?.events.onReconnect(load);
    return () => { clearTimeout(refreshTimer.current); requests.current++; lifetime.current++; off?.(); reconnect?.(); };
  }, [conn, id, version, load, scheduleRefresh]);
  const loadModels = useCallback(() => {
    const gen = conn?.generation, epoch = lifetime.current;
    const valid = () => gen === conn?.generation && epoch === lifetime.current;
    Promise.all([client.models(), client.embeddings()]).then(([m, e]) => {
      if (valid()) { setModels(m); setEmbeddings(e); setModelError(""); }
    }).catch(e => { if (valid()) setModelError(errText(e)); });
  }, [client, conn]);
  useEffect(() => { loadModels(); return conn?.events.onReconnect(loadModels); }, [conn, loadModels, version]);
  const versionFields = versionState && changedFields(versionState.base, versionState.draft, versionKeys), settingsFields = settings && changedFields(settings.base, settings.draft, setupKeys);
  const versionDirty = !!versionFields && Object.keys(versionFields).length > 0, settingsDirty = !!settingsFields && Object.keys(settingsFields).length > 0;
  const releaseVersion = useLeaveGuard(versionDirty, () => setVersionState(prev => prev && clean(prev.base)), true);
  const releaseSettings = useLeaveGuard(settingsDirty, () => setSettings(prev => prev && clean(prev.base)));
  useEffect(() => { ++testRequest.current; setTesting(false); setResult(undefined); }, [versionState?.draft.model.provider, versionState?.draft.model.model, versionState?.draft.model.lora, versionState?.draft.model.temperature, versionState?.draft.model.embedding, version]);
  if (capable == null || routeVersion.current !== version || !versionState || !settings) return <div className="page-content">{deleted ? <p role="alert">该员工已删除</p> : error ? <p role="alert">{error} <button className="btn-outline" onClick={load}>重试</button></p> : <Spinner />}</div>;

  const data = versionState.base, draft = versionState.draft, saved = settings.base;
  const viewing = data.version ?? activeVersion(data), active = activeVersion(data), versions = agentVersions(data);
  const visible = capable ? visibleVersions(versions, active, viewing) : [active];
  const hidden = [...versions].reverse().filter(x => !visible.includes(x));
  const older = versions.indexOf(viewing) < versions.indexOf(active);
  const invalid = draft.model.temperature != null && !(draft.model.temperature >= 0 && draft.model.temperature <= 2);
  const locked = busy || readOnly || deleted;
  const canCreateVersion = !locked && capable && !invalid;
  const versionLocked = !canCreateVersion || !!versionState.conflicts.length;
  const provider = models?.find(m => draft.model.provider ? m.id === draft.model.provider : m.usable ?? (m.enabled !== false && !!m.model && !!m.base_url));
  const selectedLora = draft.model.lora || "", activeEmbedding = embeddings?.find(e => e.active);
  const updateVersion = (patch: Partial<VersionDraft>) => {
    clientRequestId.current = null;
    setVersionState(prev => prev && { ...prev, draft: { ...prev.draft, ...patch } });
  };
  const updateModel = (patch: Partial<AgentModel>) => updateVersion({ model: { ...draft.model, ...patch } });
  const test = async () => {
    if (!provider) return;
    const n = ++testRequest.current;
    setTesting(true); setResult(undefined);
    try {
      const r = await client.testModel(provider.id, { model: draft.model.model, lora: draft.model.lora });
      if (n === testRequest.current) setResult(r);
    } catch (e) { if (n === testRequest.current) setResult({ ok: false, latency_ms: 0, model: "", error: errText(e) }); }
    finally { if (n === testRequest.current) setTesting(false); }
  };
  const open = (mode: NonNullable<typeof dialog>) => { setMutationError(""); setActivate(false); setDialog(mode); };
  const save = async (action: "setup" | "put" | "create" | "activate" | "delete") => {
    if (locked || (action === "setup" && (settings.conflicts.length || !settings.draft.name.trim())) ||
        (action === "create" && !canCreateVersion) ||
        ((action === "put" || action === "activate") && versionLocked)) return;
    const epoch = lifetime.current, gen = conn?.generation;
    const valid = () => epoch === lifetime.current && gen === conn?.generation;
    setBusy(true); setMutationError("");
    try {
      if (action === "delete") {
        await client.deleteAgent(id);
        if (!valid()) return;
        releaseVersion(); releaseSettings(); conn?.events.emit({ type: "agent", agent_id: id, deleted: true });
        go("agents", undefined, device); return;
      }
      const next = action === "setup" ? await client.patchAgent(id, { expected_settings_revision: saved.settings_revision, ...settingsFields, ...(settingsFields?.name !== undefined && { name: settingsFields.name.trim() }) })
        : action === "put" ? await client.saveAgentVersion(id, viewing, { ...versionFields, expected_revision: data.version_revision })
        : action === "activate" ? await client.patchAgent(id, { active_version: viewing })
        : await client.createAgentVersion(id, { client_request_id: clientRequestId.current ??= newRequestId(), from_version: viewing,
          model: draft.model, persona: draft.persona, playbook: draft.playbook, activate });
      if (!valid()) return;
      clientRequestId.current = null;
      ++requests.current;
      if (action === "setup") {
        setSettings(clean(next)); toast("设置已保存", "ok");
      } else {
        setVersionState(clean(next)); releaseVersion();
        const ver = next.version ?? activeVersion(next);
        if (action !== "put") {
          const nextVersion = activeVersion(next) === ver ? undefined : ver;
          pinned.current = ver; routeVersion.current = nextVersion;
          onSavedRoute(agentPath(id, { version: nextVersion }));
        }
        toast(action === "create" ? ver === activeVersion(next) ? `${ver} 已创建并设为线上` : `已创建 ${ver}`
          : action === "activate" ? `${ver} 已上线` : viewing === active && saved.enabled ? `已保存，${ver} 立即生效` : `${ver} 已保存`, "ok");
      }
      setDialog(null);
      conn?.events.emit({ type: "agent", agent_id: id });
    } catch (e) {
      if (!valid()) return;
      if (e instanceof ApiError && e.status === 409 && e.code === "REVISION_CONFLICT") {
        setDialog(null);
        const latest = await load();
        if (valid() && latest && action === "setup" && !mergeDraft(settings, latest, false).conflicts.length)
          toast("已合并新内容，请核对后再次保存");
      } else if (isUnconfirmed(e)) {
        await load();
        if (valid()) setMutationError(action === "setup" ? "结果待确认，请核对设置" : "结果待确认，请核对版本");
      }
      else setMutationError(errText(e));
    } finally { if (epoch === lifetime.current) setBusy(false); }
  };
  const submitVersion = (e: FormEvent) => {
    e.preventDefault();
    if (!versionDirty || versionLocked) return;
    if (viewing === active && majorChanges(data, draft).length) open("major"); else void save("put");
  };
  const closeDialog = () => { if (!busy) { clientRequestId.current = null; setDialog(null); setMutationError(""); } };
  const changedNames = [...modelDifferences(data.model, draft.model).map(k => modelLabels[k]),
    ...(draft.playbook !== data.playbook ? ["接待规则"] : [])];
  const versionHref = (ver: string) => href("agents", agentPath(id, { version: ver === active ? undefined : ver }), device);
  const label = versionDirty ? "存为新版本" : "新建版本";
  const conflict = tab === "prompt" ? versionState : settings;
  const setConflict = tab === "prompt" ? setVersionState : setSettings;
  return <div className="flex h-full min-h-0 flex-col bg-panel">
    <header className="editor-bar">
      <a href={href("agents", undefined, device)} className="icon-btn" aria-label="返回 AI 员工"><ArrowLeft className="h-4 w-4" /></a>
      <Avatar name={saved.name} image={saved.avatar} device={device} size={28} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5"><h1 className="truncate">{saved.name}</h1>{saved.default && <span className="quiet-badge">默认员工</span>}{!saved.enabled && <span className="quiet-badge">已停用</span>}</div>
        <div className="flex min-w-0 items-center gap-1.5 truncate text-2xs text-muted">线上 <span className="version-chip">{active}</span><span className="truncate">{modelSummary(activeModel(data))}</span></div>
      </div>
      {multi && conn && <SourceBadge conn={conn} />}{readOnly && <ReadOnlyBadge />}
      {tab === "prompt" && !capable && <span className="quiet-badge">需更新此设备</span>}
      {tab === "prompt" && capable && !readOnly && <>
        <button className="icon-btn sm:hidden" aria-label={label} disabled={!canCreateVersion} onClick={() => open("create")}><CopyPlus className="h-4 w-4" /></button>
        <button className="btn-outline hidden sm:inline-flex" disabled={!canCreateVersion} onClick={() => open("create")}>{label}</button>
        <button form="agent-version-form" className="btn-primary" disabled={versionLocked || !versionDirty}>保存</button></>}
      {tab === "setup" && !readOnly && <button form="agent-settings-form" className="btn-primary" disabled={locked || !settingsDirty || !!settings.conflicts.length}>保存</button>}
    </header>
    <nav className="page-tabs" aria-label="员工设置">{([["prompt", "规则与模型"], ["learn", "学习与提议"], ["setup", "渠道与能力"]] as const).map(([key, name]) =>
      <a key={key} href={href("agents", agentPath(id, { version, tab: key }), device)} aria-current={tab === key ? "page" : undefined}>{name}
        {(key === "prompt" && versionDirty || key === "setup" && settingsDirty) && <><span className="ml-1.5 h-1.5 w-1.5 rounded-full bg-warn" /><span className="sr-only">未保存</span></>}</a>)}</nav>
    {deleted && <p role="alert" className="px-5 py-2 text-danger">该员工已删除</p>}
    {(error || mutationError) && !dialog && <p role="alert" className="px-5 py-2 text-danger">{mutationError || error} <button className="btn-outline" onClick={load}>重试</button></p>}
    {tab !== "learn" && conflict.conflicts.length > 0 && <div role="status" className="flex flex-wrap items-center gap-2 bg-warn-soft px-5 py-2">
      {tab === "prompt" ? "当前版本已有新内容" : "设置已有新内容"}
      {tab === "prompt" && <button className="btn-primary" disabled={!canCreateVersion} onClick={() => open("create")}>存为新版本</button>}
      <button className="btn-outline" onClick={() => setConflict(prev => prev && resolveDraft(prev, false))}>载入最新</button>
      <button className="btn-outline" onClick={() => setConflict(prev => prev && resolveDraft(prev, true))}>保留我的</button></div>}
    <div className="min-h-0 flex-1 overflow-y-auto">
    {tab === "prompt" && <form id="agent-version-form" className="page-content settings-form" onSubmit={submitVersion}>
      <section><nav aria-label="版本" className="version-tabs items-center">
        {visible.map(ver => <a key={ver} href={versionHref(ver)} onClick={e => { if (ver === viewing || busy) e.preventDefault(); }}
          className={cx("version-tab", ver === viewing && "version-tab-on")} aria-current={ver === viewing ? "page" : undefined}>{ver}
          {ver === active && <span className="pill pill-ok">线上</span>}</a>)}
        {capable && hidden.length > 0 && <Select variant="compact" disabled={busy} value="" placeholder={`更早 ${hidden.length} 个`}
          options={hidden.map(ver => ({ value: ver, label: ver }))} onChange={ver => { location.hash = versionHref(ver); }} />}
        {capable && viewing !== active && !readOnly && <div className="ml-auto">{versionDirty ? <span role="status" className="text-2xs text-warn">有未保存的修改</span>
          : <button type="button" className="btn-outline" disabled={versionLocked} onClick={() => open("activate")}>{older ? "回滚到此版" : "设为线上"}</button>}</div>}
      </nav></section>
      <section><h2>模型</h2>
        {modelError && <p role="alert">{modelError} <button type="button" className="btn-outline" onClick={loadModels}>重试</button></p>}
        <fieldset className="flex min-w-0 flex-col gap-4" disabled={locked || !capable}>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="对话模型">
                <Select
                  name="provider"
                  value={draft.model.provider ?? ""}
                  disabled={!models}
                  onChange={(value) => updateModel({ provider: value || null, model: null, lora: null })}
                  options={kindSelectOptions(
                    models,
                    draft.model.provider,
                    `系统默认${!draft.model.provider && provider ? `（${provider.label}）` : ""}`,
                  )}
                />
              </Field>
              <Field label="模型名">
                <input className="input font-mono" name="model" list="agent-models" autoComplete="off" spellCheck={false} value={draft.model.model ?? ""} placeholder={provider?.model || "服务默认模型"} onChange={(e) => updateModel({ model: e.target.value || null })} />
                <datalist id="agent-models">{provider?.model && <option value={provider.model} />}</datalist>
              </Field>
              {provider?.supports_lora && <Field label="LoRA"><Select
                name="lora"
                value={selectedLora}
                onChange={(value) => updateModel({ lora: value || null })}
                options={[
                  { value: "", label: "不使用", muted: true },
                  ...(selectedLora && !provider.loras.some((x) => x.name === selectedLora) ? [{ value: selectedLora, label: selectedLora }] : []),
                  ...provider.loras.map((lora) => ({ value: lora.name, label: lora.label })),
                ]}
              /></Field>}
              <Field label="采样温度"><input className="input" name="temperature" type="number" aria-invalid={invalid} min={0} max={2} step="any" value={draft.model.temperature ?? ""} placeholder="系统默认" onChange={(e) => updateModel({ temperature: e.target.value === "" ? null : e.target.valueAsNumber })} />{invalid && <span className="text-danger">采样温度需在 0–2 之间</span>}</Field>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" className="btn-outline" onClick={test} disabled={!provider || testing}>{testing && <Spinner />}测试对话模型</button>
              <ModelFeedback result={result} />
            </div>
            <Field label="向量模型">
              <Select
                wrapperClassName="sm:max-w-[calc(50%-0.5rem)]"
                name="embedding"
                value={draft.model.embedding ?? ""}
                disabled={!embeddings}
                onChange={(value) => updateModel({ embedding: value || null })}
                options={kindSelectOptions(
                  embeddings,
                  draft.model.embedding,
                  `系统默认${activeEmbedding ? `（${activeEmbedding.label}）` : ""}`,
                )}
              />
            </Field>

        </fieldset>
      </section>
      <section><PromptEditor label="接待规则" readOnly={locked || !capable} text={draft.playbook} onChange={value => updateVersion({ playbook: value })} /></section>
    </form>}
    {tab === "learn" && <Learning agent={data} onTextChanged={scheduleRefresh} />}
    {tab === "setup" && <Setup state={settings} locked={locked} onSubmit={e => { e.preventDefault(); if (settingsDirty) void save("setup"); }}
      update={(key, value) => setSettings(prev => prev && { ...prev, draft: { ...prev.draft, [key]: value } })} remove={() => open("delete")} />}
    </div>
    <SaveVersionDialog open={dialog === "create" || dialog === "major"} major={dialog === "major"} viewing={viewing}
      changes={changedNames} activate={activate} setActivate={value => { clientRequestId.current = null; setActivate(value); }} busy={busy} disabled={dialog === "create" ? !canCreateVersion : versionLocked} error={mutationError}
      onCancel={closeDialog} onCreate={() => save("create")} onOverwrite={() => save("put")} />
    <Modal open={dialog === "delete" || dialog === "activate"} onClose={closeDialog}
      title={dialog === "delete" ? `删除「${saved.name}」？` : older ? `回滚到 ${viewing}？` : `将 ${viewing} 设为线上？`}>
      {dialog === "delete" ? <p>{capable ? `该员工的会话将交给默认员工，全部 ${versions.length} 个版本一并删除，无法恢复。` : "该员工负责的会话将交给默认员工。"}</p>
        : <div className="space-y-2"><p>{active} → {viewing}</p><p>新回复立即使用该版本</p>
          {modelDifferences(activeModel(data), draft.model).map(k => <p key={k}>{modelLabels[k]}：{activeModel(data)[k] ?? "默认"} → {draft.model[k] ?? "默认"}</p>)}</div>}
      {mutationError && <p role="alert" className="mt-2 text-danger">{mutationError}</p>}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn-ghost" disabled={busy} onClick={closeDialog}>取消</button>
        <button className={dialog === "delete" ? "btn-danger" : "btn-primary"} disabled={dialog === "delete" ? locked || saved.default : versionLocked || versionDirty}
          onClick={() => save(dialog === "delete" ? "delete" : "activate")}>
          {dialog === "delete" ? "确认删除" : older ? "回滚" : "设为线上"}</button>
      </div>
    </Modal>
  </div>;
}

function SaveVersionDialog({ open, major, viewing, changes, activate, setActivate, busy, disabled, error, onCancel, onCreate, onOverwrite }: {
  open: boolean; major: boolean; viewing: string; changes: string[]; activate: boolean; setActivate: (value: boolean) => void;
  busy: boolean; disabled: boolean; error: string; onCancel: () => void; onCreate: () => void; onOverwrite: () => void;
}) {
  const title = major ? "改动较大，建议存为新版本" : changes.length ? "存为新版本" : "新建版本";
  return <Modal open={open} onClose={onCancel} title={title}>
    <div className="space-y-3">
      <p>{changes.length ? "改动：" + changes.join("、") : `以 ${viewing} 为底稿`}</p>
      {major && <p>覆盖后无法恢复 {viewing} 原内容。</p>}
      <label className="check-row"><input type="checkbox" disabled={busy} checked={activate} onChange={e => setActivate(e.target.checked)} />设为线上</label>
    </div>
    {error && <p role="alert" className="mt-2 text-danger">{error}</p>}
    <div className="mt-4 flex flex-wrap justify-end gap-2">
      <button className="btn-ghost" disabled={busy} onClick={onCancel}>取消</button>
      {major && <button className="btn-outline text-danger" disabled={disabled || activate} onClick={onOverwrite}>覆盖 {viewing}</button>}
      <button className="btn-primary" data-autofocus disabled={disabled} onClick={onCreate}>{activate ? "创建并设为线上" : "创建版本"}</button>
    </div>
  </Modal>;
}

export function Learning({ agent, onTextChanged }: { agent: Agent; onTextChanged: () => void }) {
  const learningAgent = useMemo(() => ({ id: agent.id, persona_id: agent.persona_id }), [agent.id, agent.persona_id]);
  const scope = useRef<HTMLDivElement>(null);
  // 由各栏目自行响应（见 Proposals.tsx FoldSection），这里只广播，不卸载子栏目
  const foldAll = (open: boolean) => scope.current?.dispatchEvent(new CustomEvent("fold-all", { detail: open }));
  return <div ref={scope} data-fold-scope className="page-content settings-form">
    <div className="-mb-3 flex items-center justify-end gap-0.5" role="group" aria-label="栏目展开">
      <button type="button" className="text-action" onClick={() => foldAll(true)}><ChevronsUpDown aria-hidden className="h-3.5 w-3.5" />全部展开</button>
      <button type="button" className="text-action" onClick={() => foldAll(false)}><ChevronsDownUp aria-hidden className="h-3.5 w-3.5" />全部收起</button>
    </div>
    {agent.persona_id ? <><ProposalSections agent={agent} activeVersion={activeVersion(agent)} onTextChanged={onTextChanged} />
      <HistoryImports agent={learningAgent} /></> : <span className="quiet-badge">需更新此设备</span>}
    <LearningFold title="DPO 偏好数据" summary="按来源与格式导出偏好对 · JSONL"><DpoExportControl agentId={agent.id} /></LearningFold>
  </div>;
}

/** DPO 等低频栏目：默认收起；与 Proposals.tsx 的 FoldSection 同一套视觉与交互。不从 Proposals 引入：测试里该模块只模拟了 ProposalSections。 */
function LearningFold({ title, summary, children }: { title: string; summary: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [touched, setTouched] = useState(false);
  const [settledAt, setSettledAt] = useState(open);
  const settled = !touched || settledAt === open;
  const id = useId();
  const section = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const toggle = useCallback((next: boolean) => { setTouched(true); setOpen(next); }, []);
  useEffect(() => {
    if (settledAt === open) return;
    const timer = setTimeout(() => setSettledAt(open), 240);
    return () => clearTimeout(timer);
  }, [open, settledAt]);
  useEffect(() => { body.current?.toggleAttribute("inert", !open); }, [open]);
  useEffect(() => {
    const scope = section.current?.closest("[data-fold-scope]");
    const onAll = (e: Event) => toggle(!!(e as CustomEvent<boolean>).detail);
    scope?.addEventListener("fold-all", onAll);
    return () => scope?.removeEventListener("fold-all", onAll);
  }, [toggle]);
  return <section ref={section} aria-labelledby={`${id}-h`} className="gap-0">
    <div onClick={() => toggle(!open)}
      className="group/fold -mx-2 flex min-h-10 cursor-pointer flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-lg px-2 py-1 transition-colors duration-100 hover:bg-hover/60">
      <h2 id={`${id}-h`} className="min-w-0">
        <button type="button" aria-expanded={open} aria-controls={`${id}-b`} className="-ml-0.5 flex min-w-0 items-center gap-1.5 rounded-md text-left">
          <ChevronRight aria-hidden strokeWidth={2.25}
            className={cx("h-4 w-4 shrink-0 text-faint transition-transform duration-200 ease-out group-hover/fold:text-muted motion-reduce:transition-none", open && "rotate-90")} />
          <span className="truncate">{title}</span>
        </button>
      </h2>
      <span className="min-w-0 truncate text-2xs text-faint">{summary}</span>
    </div>
    <div id={`${id}-b`} ref={body}
      className={cx("grid", touched && "transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none", open ? "grid-rows-[1fr]" : "grid-rows-[0fr]")}>
      <div className={cx("min-h-0", !(open && settled) && "overflow-hidden", !open && settled && "invisible")}>
        <div className="flex flex-col gap-4 pt-4">{children}</div>
      </div>
    </div>
  </section>;
}

function Setup({ state, locked, update, onSubmit, remove }: { state: DraftState; locked: boolean;
  update: <K extends typeof setupKeys[number]>(key: K, value: Agent[K]) => void; onSubmit: (e: FormEvent) => void; remove: () => void }) {
  const { draft, base: saved } = state;
  const pluginData = usePlugins(), skillData = useSkills(), channelData = useChannels();
  const { agents } = useDeviceAgents();
  return <form id="agent-settings-form" onSubmit={onSubmit}><fieldset className="page-content settings-form" disabled={locked}>
          <section>
            <h2>基本信息</h2>
            <div className="grid gap-4 sm:grid-cols-[1fr_160px]">
              <Field label="名字" required><input className="input" name="name" required autoComplete="off" value={draft.name} onChange={(e) => update("name", e.target.value)} /></Field>
              <Field label="头像"><input className="input" name="avatar" autoComplete="off" value={draft.avatar} placeholder="文字、表情或网址…" onChange={(e) => update("avatar", e.target.value)} /></Field>
            </div>
            <Field label="一句话描述"><input className="input" name="description" autoComplete="off" value={draft.description} onChange={(e) => update("description", e.target.value)} /></Field>
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
              <div className="flex items-center gap-2"><Switch label="启用员工" checked={draft.enabled} onChange={(v) => update("enabled", v)} /><span>启用员工</span></div>
              {saved?.default ? <span className="quiet-badge">默认员工</span>
                : <label className="check-row"><input type="checkbox" checked={draft.default} onChange={(e) => update("default", e.target.checked)} />设为默认</label>}
            </div>
          </section>
          <section>
            <h2>自动分配渠道</h2>
            {channelData.error ? <p role="alert">{channelData.error} <button type="button" className="btn-outline" onClick={channelData.reload}>重试</button></p> : !channelData.accounts || !channelData.drivers ? <Spinner /> : (() => {
              const toggle = (key: string, on: boolean) => update("channels", on ? [...draft.channels, key] : draft.channels.filter((c) => c !== key));
              const drivers = channelData.drivers ?? [];
              const seen = new Set(CHANNELS.map((c) => c.id));
              const platforms = [
                ...CHANNELS,
                ...drivers.filter((d) => !d.builtin && !seen.has(d.channel_type)).map((d) => ({ id: d.channel_type, name: d.name })),
              ].map((c) => ({ ...c, ready: c.id === "web" || drivers.some((d) => d.channel_type === c.id && d.implemented) }));
              const accounts = (channelData.accounts ?? []).filter((a) => !a.builtin);
              return <div className="flex flex-col gap-5">
                <div role="group" aria-label="按平台分配" className="flex flex-col gap-2">
                  <span className="text-2xs text-faint">按平台分配</span>
                  <div className="flex flex-wrap gap-2">
                    {platforms.map((c) => {
                      const on = draft.channels.includes(c.id);
                      return <label key={c.id} className={cx("assign-chip", on && "assign-chip-on")}>
                        <input type="checkbox" className="sr-only" checked={on} onChange={(e) => toggle(c.id, e.target.checked)} />
                        <ChannelMark id={c.id} size={24} muted={!c.ready} />
                        <span className={cx(!c.ready && "text-muted")}>{c.name}</span>
                        {on ? <Check className="h-3.5 w-3.5 text-primary" aria-hidden /> : !c.ready && <span className="text-2xs text-faint">开发中</span>}
                      </label>;
                    })}
                  </div>
                </div>
                {accounts.length > 0 && <div role="group" aria-label="指定账号" className="flex flex-col gap-2">
                  <span className="text-2xs text-faint">指定账号 · 优先于平台</span>
                  <ul className="channel-card-grid">
                    {accounts.map((acc) => {
                      const explicit = draft.channels.includes(acc.id);
                      const other = agents?.find((a) => a.id !== draft.id && a.enabled && a.channels.includes(acc.id));
                      const follows = !explicit && !other && draft.channels.includes(acc.channel_type);
                      const assignment = explicit ? "指定账号" : follows ? "跟随平台" : other ? `指定给 ${other.name}` : "未指定";
                      return <li key={acc.id}>
                        <label className={cx("channel-card assign-card", explicit && "assign-card-on", follows && "assign-card-platform")}>
                          <input type="checkbox" className="sr-only" aria-label={`指定账号 ${acc.name}`}
                            checked={explicit} onChange={(e) => toggle(acc.id, e.target.checked)} />
                          <ChannelMark id={acc.driver} type={acc.channel_type} icon={acc.icon} size={48} />
                          <span className="w-full min-w-0">
                            <span className="block truncate font-medium" title={acc.name}>{acc.name}</span>
                            <span className="channel-card-meta font-mono" translate="no" title={acc.id}>{acc.id}</span>
                          </span>
                          <span className="flex min-w-0 max-w-full flex-col items-center gap-1">
                            <span className={cx("max-w-full truncate text-2xs", (explicit || follows) && "text-primary-ink")}
                              title={assignment}>{assignment}</span>
                            <ChannelStatusBadge status={acc.status} />
                          </span>
                        </label>
                      </li>;
                    })}
                  </ul>
                </div>}
              </div>;
            })()}
          </section>
          <section>
            <h2>可用技能</h2>
            {skillData.error ? <p role="alert" className="text-danger">{skillData.error} <button type="button" className="btn-outline" onClick={skillData.reload}>重试</button></p>
              : !skillData.skills ? <Spinner />
              : <AvailableSkills skills={skillData.skills} value={draft.skills ?? null} onChange={(v) => update("skills", v)} />}
          </section>
          <section>
            <h2>可用插件</h2>
            {pluginData.error ? <p role="alert" className="text-danger">{pluginData.error} <button type="button" className="btn-outline" onClick={pluginData.reload}>重试</button></p>
              : !pluginData.plugins ? <Spinner />
              : <AvailablePlugins plugins={pluginData.plugins} value={draft.tools} onChange={value => update("tools", value)} />}
          </section>
    <section className="flex-row flex-wrap items-center justify-between"><h2>删除员工</h2>
      <button type="button" className="btn-outline text-danger" disabled={locked || saved.default} onClick={remove}>{saved.default ? "默认员工不可删除" : "删除员工"}</button></section>
  </fieldset></form>;
}

function AvailableSkills({ skills, value, onChange }: { skills: SkillSummary[]; value: string[] | null; onChange: (value: string[] | null) => void }) {
  const device = useDeviceKey();
  const enabledIds = skills.filter((s) => s.enabled).map((s) => s.id);
  const all = value === null;
  const selected = all ? enabledIds : value;
  if (!skills.length) return <p className="text-muted">暂无业务技能，<a className="text-primary underline" href={href("skills", "new", device)}>去创建</a>。</p>;
  return (
    <>
      <label className="check-row">
        <input type="checkbox" checked={all} onChange={(e) => onChange(e.target.checked ? null : enabledIds)} />
        使用所有已启用技能
      </label>
      <div className="divide-y divide-line">
        {skills.map((s) => {
          const checked = selected.includes(s.id);
          return (
            <div key={s.id} className="flex items-start gap-2.5 py-2">
              <input
                type="checkbox"
                id={`agent-skill-${s.id}`}
                className="mt-1 h-4 w-4 shrink-0"
                checked={checked}
                disabled={all || !s.enabled}
                onChange={(e) => {
                  const next = e.target.checked ? [...new Set([...selected, s.id])] : selected.filter((x) => x !== s.id);
                  onChange(next);
                }}
              />
              <label htmlFor={`agent-skill-${s.id}`} className="min-w-0 flex-1 cursor-pointer">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{s.name}</span>
                  {!s.enabled && <span className="quiet-badge">已停用</span>}
                </span>
                {s.description && <span className="mt-0.5 block text-2xs text-muted">{s.description}</span>}
              </label>
              <a href={href("skills", s.id, device)} className="shrink-0 text-2xs text-muted hover:text-primary">查看</a>
            </div>
          );
        })}
      </div>
    </>
  );
}

function AvailablePlugins({ plugins, value, onChange }: { plugins: Plugin[]; value: string[]; onChange: (value: string[]) => void }) {
  const tools = [...new Set(plugins.filter((p) => p.status === "enabled").flatMap((p) => p.tools.map((t) => t.name)))];
  const all = value.length === 0;
  const selected = all ? tools : value;
  return (
    <>
      {!tools.length ? <p className="text-muted">暂无提供工具的已启用插件。</p> : <label className="check-row">
        <input type="checkbox" checked={all} onChange={(e) => onChange(e.target.checked ? [] : tools)} />
        使用所有已启用插件的工具
      </label>}
      <div className="divide-y divide-line">
        {plugins.filter((p) => p.tools.length > 0).map((p) => {
          const names = p.tools.map((t) => t.name);
          const picked = names.filter((name) => selected.includes(name)).length;
          const toggle = (names: string[], checked: boolean) => {
            const next = checked ? [...new Set([...selected, ...names])] : selected.filter((name) => !names.includes(name));
            if (!next.length) {
              toast("自定义时至少保留一个工具", "info");
              return;
            }
            onChange(next);
          };
          return <div key={p.id} className="relative py-1">
            <label className="absolute left-0 top-0 flex h-11 w-9 items-center justify-center">
              <input type="checkbox" className="h-4 w-4" aria-label={`选择 ${p.name} 的全部工具`}
                checked={picked === names.length} ref={(el) => { if (el) el.indeterminate = picked > 0 && picked < names.length; }}
                disabled={all || p.status !== "enabled"} onChange={(e) => toggle(names, e.target.checked)} />
            </label>
            <details className="group pl-10">
              <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
                <span className="min-w-0 flex-1 font-medium">{p.name}</span>
                <span className="shrink-0 text-2xs text-muted">{p.status !== "enabled" ? "未启用" : `${picked}/${names.length}`}</span>
                <ChevronDown className="h-4 w-4 shrink-0 text-faint group-open:rotate-180" />
              </summary>
              {p.tools.map((t) => <label key={t.name} className="check-row break-all"><input type="checkbox" checked={selected.includes(t.name)}
                disabled={all || p.status !== "enabled"} onChange={(e) => toggle([t.name], e.target.checked)} />{t.name}</label>)}
            </details>
          </div>;
        })}
      </div>
    </>
  );
}

const KIND_GROUP: Record<ModelKind, string> = { local: "本地", remote: "远程" };

// 只列出已启用的模型；当前已选但已停用的保留一项，避免下拉框静默改值。
export function kindSelectOptions(
  items: { id: string; label: string; kind: ModelKind; enabled?: boolean }[] | undefined,
  current: string | null | undefined,
  defaultLabel: string,
): SelectOption[] {
  const options: SelectOption[] = [{ value: "", label: defaultLabel }];
  if (!items) {
    if (current) options.push({ value: current, label: current });
    return options;
  }
  const selected = current ? items.find((x) => x.id === current) : undefined;
  if (current && !selected) options.push({ value: current, label: `${current}（不存在）` });
  if (selected && selected.enabled === false) options.push({ value: selected.id, label: `${selected.label}（已停用）` });
  for (const k of ["local", "remote"] as const) {
    for (const x of items) {
      if (x.kind === k && x.enabled !== false) options.push({ value: x.id, label: x.label, group: KIND_GROUP[k] });
    }
  }
  return options;
}

export function ModelFeedback({ result }: { result?: ModelTest }) {
  return <span role="status" className={result?.ok ? "text-2xs text-ok" : "text-2xs text-danger"}>
    {result && (result.ok ? `连接成功 · ${result.latency_ms} ms · ${result.model}` : result.error || "连接失败")}
  </span>;
}

function PromptEditor({ label, text, readOnly, onChange }: { label: string; text: string; readOnly?: boolean; onChange: (text: string) => void }) {
  const device = useDeviceKey();
  const [preview, setPreview] = useState(false);
  return <div className="rounded-lg border border-line">
    <div className="flex items-center justify-between border-b border-line px-3 py-1">
      <span className="font-medium">{label}</span>
      <button type="button" className="btn-ghost" aria-label={`${preview ? "编辑" : "预览"}${label}`} onClick={() => setPreview((v) => !v)}>{preview ? "编辑" : "预览"}</button>
    </div>
    {preview ? <div className="min-h-32 p-3">{text.trim() ? <Markdown text={text} device={device} /> : <p className="text-muted">暂无内容</p>}</div>
      : <textarea className="block min-h-40 w-full resize-y bg-transparent p-3 text-[13px] leading-relaxed" aria-label={label} readOnly={readOnly} value={text} onChange={(e) => onChange(e.target.value)} />}
  </div>;
}
