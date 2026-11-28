import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, Bot, Check, ChevronDown, ChevronRight, Drama, Plus } from "lucide-react";
import {
  makeRef, refKey, useAllAgents, useClient, useConnections, useDeviceAgents, useDeviceConn, useDeviceKey,
  type Agent, type AgentModel, type AgentSummary, type ApiClient, type DeviceKey, type EmbeddingService, type ModelKind, type ModelService,
  type ModelTest, type Persona, type PersonaSummary, type Plugin, type SkillSummary,
} from "../core";
import { CHANNELS, useChannels, usePlugins, useSkills } from "../management";
import { Avatar, cx, DeviceBadge, DeviceScopeSelect, Empty, errText, go, href, Markdown, Modal, ReadOnlyBadge, Spinner, Switch, toast } from "../ui";
import { DpoExportControl } from "./Annotate";
import { Field } from "./Inbox";
import { ChannelMark, ChannelStatusBadge } from "./Tools";

const emptyAgent: Agent = {
  id: "", name: "", avatar: "", description: "", enabled: true, default: false,
  persona_id: null, persona_version: null, persona_name: null,
  model: { provider: null, model: null, lora: null, temperature: null, embedding: null },
  tools: [], skills: null, channels: [], persona: "", playbook: "", conversations: 0,
};

export default function Agents({ routeId }: {
  routeId?: string; agents?: AgentSummary[]; error?: string; refresh?: () => Promise<void>;
}) {
  const device = useDeviceKey();
  if (routeId) return <AgentEditor key={refKey(makeRef(device, routeId))} id={routeId} />;
  return <AgentList />;
}

function AgentList() {
  const route = useDeviceKey();
  const all = useAllAgents();
  const enabled = useConnections().filter((c) => c.enabled);
  const multi = enabled.length > 1 || route !== "local";
  const [filter, setFilter] = useState<DeviceKey | "all">("all");
  const scope = multi ? enabled.filter((c) => filter === "all" || c.key === filter) : enabled.filter((c) => c.isLocal);
  const agents = useMemo(() => all.filter((a) => filter === "all" || a.device === filter), [all, filter]);
  const failed = scope.filter((c) => c.agents.error && !c.agents.agents);
  const loading = scope.some((c) => !c.agents.agents && !c.agents.error && (c.status.phase === "online" || c.status.phase === "connecting"));
  const target = filter === "all" ? "local" : filter;
  return (
    <div className="h-full overflow-y-auto bg-panel">
      <div className="page-content">
        <header className="page-heading">
          <h1>AI 员工</h1>
          <div className="flex items-center gap-2">
            {multi && <select className="input h-8 w-auto" aria-label="设备" value={filter} onChange={(e) => setFilter(e.target.value)}>
              <option value="all">全部设备</option>
              {enabled.map((c) => <option key={c.key} value={c.key}>{c.name}</option>)}
            </select>}
            <a href={href("agents", "new", target)} className="btn-primary"><Plus className="h-4 w-4" />添加员工</a>
          </div>
        </header>
        {failed.map((c) => <p key={c.key} role="alert" className="mb-3 text-danger">{multi && `${c.name}：`}{c.agents.error} <button className="btn-outline" onClick={() => void c.agents.refresh()}>重试</button></p>)}
        {!agents.length ? (loading ? <Spinner /> : !failed.length && <Empty icon={<Bot />} title="暂无 AI 员工" />)
          : <ul className="divide-y divide-line border-t border-line">{agents.map((a) => (
            <li key={a.refKey}>
              <a href={href("agents", a.id, a.device)} className="data-row">
                <Avatar name={a.name} image={a.avatar} device={a.device} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-semibold">{a.name}</span>
                    {a.persona_name && <span className="text-2xs text-muted">{a.persona_name} <span className="font-mono">{a.persona_version}</span></span>}
                    {a.default && <span className="quiet-badge">默认员工</span>}
                  </div>
                  {a.description && <p className="mt-0.5 truncate text-[13px] text-muted">{a.description}</p>}
                  {multi && <DeviceBadge name={a.deviceName} platform={a.devicePlatform} className="mt-0.5" />}
                </div>
                <span className="hidden shrink-0 text-2xs text-muted sm:inline">{a.enabled ? "已启用" : "已停用"}</span>
                <span className="shrink-0 text-2xs text-muted">{a.conversations} 个会话</span>
                <ChevronRight className="h-4 w-4 shrink-0 text-faint" />
              </a>
            </li>
          ))}</ul>}
      </div>
    </div>
  );
}

function AgentEditor({ id }: { id: string }) {
  const isNew = id === "new";
  const device = useDeviceKey();
  const conn = useDeviceConn();
  const client = useClient();
  const { refresh } = useDeviceAgents();
  const multi = useConnections().filter((c) => c.enabled).length > 1 || device !== "local";
  const readOnly = !!conn && conn.status.phase === "online" && !conn.scopes.includes("operate");
  const [saved, setSaved] = useState<Agent | null>(isNew ? emptyAgent : null);
  const [draft, setDraft] = useState<Agent | null>(saved);
  const [models, setModels] = useState<ModelService[]>();
  const [embeddings, setEmbeddings] = useState<EmbeddingService[]>();
  const [personaInfo, setPersonaInfo] = useState<Persona | null>(null);
  const [personaError, setPersonaError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [modelError, setModelError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ModelTest>();
  const pluginData = usePlugins(device);
  const skillData = useSkills(device);
  const channelData = useChannels(device);
  const dirty = draft !== saved;

  const load = () => {
    if (isNew) return;
    setLoadError("");
    client.agent(id).then((a) => { setSaved(a); setDraft(a); }).catch((e) => setLoadError(errText(e)));
  };
  const loadModels = () => {
    setModelError("");
    Promise.all([client.models(), client.embeddings()])
      .then(([m, e]) => { setModels(m); setEmbeddings(e); })
      .catch((e) => setModelError(errText(e)));
  };
  useEffect(load, [id]);
  useEffect(loadModels, []);
  useEffect(() => {
    const p = draft?.persona_id, v = draft?.persona_version;
    setPersonaInfo(null);
    setPersonaError("");
    if (!p || !v) return;
    let live = true;
    client.persona(p, v).then((x) => live && setPersonaInfo(x)).catch((e) => live && setPersonaError(errText(e)));
    return () => { live = false; };
  }, [draft?.persona_id, draft?.persona_version]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  if (loadError) return <div className="page-content"><p role="alert" className="mb-3 text-danger">{loadError}</p><button className="btn-outline" onClick={load}>重试</button></div>;
  if (!draft) return <div className="page-content text-muted"><Spinner /></div>;

  const update = <K extends keyof Agent,>(key: K, value: Agent[K]) => setDraft((a) => a && { ...a, [key]: value });
  const updateModel = (patch: Partial<AgentModel>) => {
    update("model", { ...draft.model, ...patch });
    setResult(undefined);
  };
  const provider = models?.find((m) => draft.model.provider ? m.id === draft.model.provider : m.usable ?? (m.enabled !== false && !!m.model && !!m.base_url));
  const selectedLora = draft.model.lora || "";
  const activeEmbedding = embeddings?.find((e) => e.active);
  const setTools = (value: string[]) => update("tools", value);
  // 员工只引用人格的某个版本；人设内容在人格页编辑，这里载入用于预览。
  const pid = draft.persona_id, pver = draft.persona_version;
  const pickPersona = (pick: PersonaPick) => setDraft((prev) => prev && { ...prev, persona_id: pick.id, persona_version: pick.version });
  const changedPersona = !isNew && saved && (saved.persona_id !== pid || saved.persona_version !== pver);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || readOnly) return;
    setError("");
    setBusy(true);
    const { id: _id, conversations: _count, persona: _p, playbook: _pb, persona_name: _pn, ...fields } = draft;
    try {
      const a = isNew ? await client.createAgent({ ...fields, name: fields.name.trim() })
        : await client.patchAgent(id, { ...fields, name: fields.name.trim() });
      const next = a;
      setDraft(next);
      setSaved(next);
      void refresh();
      conn?.events.emit({ type: "agent", agent_id: a.id });
      if (isNew) go("agents", a.id, device);
      toast("员工已保存", "ok");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const test = async () => {
    if (!provider) return;
    setTesting(true);
    setResult(undefined);
    try {
      setResult(await client.testModel(provider.id, { model: draft.model.model || undefined, lora: selectedLora || undefined }));
    } catch (e) {
      setResult({ ok: false, model: "", latency_ms: 0, error: errText(e) });
    } finally {
      setTesting(false);
    }
  };
  const deleteAgent = async () => {
    setBusy(true);
    try {
      await client.deleteAgent(id);
      conn?.events.emit({ type: "agent", agent_id: id, deleted: true });
      go("agents");
      toast("员工已删除", "ok");
    } catch (e) {
      toast(errText(e), "error");
      setRemove(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-panel">
      <header className="editor-bar">
        <a href={href("agents")} className="icon-btn" aria-label="返回 AI 员工"><ArrowLeft className="h-4 w-4" /></a>
        {!isNew && <Avatar name={saved?.name ?? draft.name} image={saved?.avatar} device={device} size={28} />}
        <h1 className="min-w-0 flex-1 truncate">{isNew ? "添加 AI 员工" : saved?.name}</h1>
        {isNew ? <DeviceScopeSelect page="agents" operateOnly onChange={(next) => go("agents", "new", next)} />
          : multi && conn && <DeviceBadge name={conn.name} platform={conn.platform} offline={conn.status.phase !== "online"} />}
        {readOnly && <ReadOnlyBadge />}
        <button form="agent-form" className="btn-primary" disabled={busy || testing || readOnly || (!isNew && !dirty)}>
          {busy && <Spinner />} {isNew ? "创建员工" : "保存"}
        </button>
      </header>
      {error && <p className="border-b border-line bg-danger-soft px-5 py-2 text-[13px] text-danger" role="alert">{error}</p>}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <form id="agent-form" onSubmit={save} className="page-content settings-form">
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
            <h2>人格与模型</h2>
            {modelError && <p role="alert" className="text-danger">{modelError} <button type="button" className="btn-outline" onClick={loadModels}>重试</button></p>}
            <div>
              <span className="mb-1.5 block text-[13px] font-medium text-muted">人格</span>
              <PersonaPicker value={pid && pver ? { id: pid, version: pver } : null} onPick={pickPersona} placeholder={isNew ? "不选则新建同名人格" : "选择人格"} />
              {changedPersona && saved && <p className="mt-1.5 text-2xs text-muted">
                原为「{saved.persona_name} {saved.persona_version}」，保存后生效。
                <button type="button" className="ml-1 text-primary hover:underline" onClick={() => pickPersona({ id: saved.persona_id!, version: saved.persona_version! })}>撤销</button>
              </p>}
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="对话模型">
                <select className="input" name="provider" value={draft.model.provider ?? ""} disabled={!models}
                  onChange={(e) => updateModel({ provider: e.target.value || null, model: null, lora: null })}>
                  <option value="">系统默认{!draft.model.provider && provider ? `（${provider.label}）` : ""}</option>
                  <KindOptions items={models} current={draft.model.provider} />
                </select>
              </Field>
              <Field label="模型名">
                <input className="input font-mono" name="model" list="agent-models" autoComplete="off" spellCheck={false} value={draft.model.model ?? ""} placeholder={provider?.model || "服务默认模型"} onChange={(e) => updateModel({ model: e.target.value || null })} />
                <datalist id="agent-models">{provider?.model && <option value={provider.model} />}</datalist>
              </Field>
              {provider?.supports_lora && <Field label="LoRA"><select className="input" name="lora" value={selectedLora} onChange={(e) => updateModel({ lora: e.target.value || null })}>
                <option value="">不使用</option>
                {selectedLora && !provider.loras.some((x) => x.name === selectedLora) && <option value={selectedLora}>{selectedLora}</option>}
                {provider.loras.map((lora) => <option value={lora.name} key={lora.name}>{lora.label}</option>)}
              </select></Field>}
              <Field label="采样温度"><input className="input" name="temperature" type="number" min={0} max={2} step="any" value={draft.model.temperature ?? ""} placeholder="系统默认" onChange={(e) => updateModel({ temperature: e.target.value === "" ? null : e.target.valueAsNumber })} /></Field>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" className="btn-outline" onClick={test} disabled={!provider || testing}>{testing && <Spinner />}测试对话模型</button>
              <ModelFeedback result={result} />
            </div>
            <Field label="向量模型">
              <select className="input sm:max-w-[calc(50%-0.5rem)]" name="embedding" value={draft.model.embedding ?? ""} disabled={!embeddings}
                onChange={(e) => updateModel({ embedding: e.target.value || null })}>
                <option value="">系统默认{activeEmbedding ? `（${activeEmbedding.label}）` : ""}</option>
                <KindOptions items={embeddings} current={draft.model.embedding} />
              </select>
            </Field>
          </section>
          {pid && pver && <section>
            <div className="flex items-center justify-between gap-3">
              <h2>人设和规则</h2>
              <a className="btn-ghost" href={href("personas", `${pid}@${pver}`, device)}>在人格页编辑<ChevronRight className="h-3.5 w-3.5" /></a>
            </div>
            {personaError ? <p role="alert" className="text-danger">{personaError}</p>
              : !personaInfo ? <Spinner />
              : <>
                {personaInfo.users.filter((u) => u.version === pver && u.id !== id).length > 0 && <p className="text-2xs text-muted">
                  与 {personaInfo.users.filter((u) => u.version === pver && u.id !== id).map((u) => u.name).join("、")} 共用此版本，修改会一起生效。
                </p>}
                <ReadOnlyText label="人设" text={personaInfo.persona} device={device} />
                <ReadOnlyText label="接待规则" text={personaInfo.playbook} device={device} />
              </>}
          </section>}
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
              : <AvailablePlugins plugins={pluginData.plugins} value={draft.tools} onChange={setTools} />}
          </section>
          <section>
            <h2>自动分配渠道</h2>
            {(() => {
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
                  <span className="text-2xs text-faint">按平台</span>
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
                      const on = draft.channels.includes(acc.id);
                      return <li key={acc.id}>
                        <label className={cx("channel-card assign-card", on && "assign-card-on")}>
                          <input type="checkbox" className="sr-only" aria-label={acc.name} checked={on} onChange={(e) => toggle(acc.id, e.target.checked)} />
                          <ChannelMark id={acc.driver} type={acc.channel_type} icon={acc.icon} size={48} />
                          <span className="w-full min-w-0">
                            <span className="block truncate font-medium" title={acc.name}>{acc.name}</span>
                            <span className="channel-card-meta font-mono" translate="no" title={acc.id}>{acc.id}</span>
                          </span>
                          <ChannelStatusBadge status={acc.status} />
                        </label>
                      </li>;
                    })}
                  </ul>
                </div>}
              </div>;
            })()}
          </section>
          {!isNew && <section className="flex-row flex-wrap items-center justify-between gap-3">
            <h2>DPO 偏好数据</h2>
            <DpoExportControl agentId={id} />
          </section>}
          {!isNew && <section className="flex-row flex-wrap items-center justify-between gap-3">
            <h2>删除员工</h2>
            <button type="button" className="btn-outline text-danger" disabled={busy || readOnly || !!saved?.default} onClick={() => setRemove(true)}>{saved?.default ? "默认员工不可删除" : "删除员工"}</button>
          </section>}
        </form>
      </div>
      <Modal open={remove} onClose={() => !busy && setRemove(false)} title={`删除「${saved?.name ?? ""}」？`}>
        <p className="text-muted">该员工负责的会话将交给默认员工。</p>
        <div className="mt-4 flex justify-end gap-2">
          <button className="btn-ghost" disabled={busy} onClick={() => setRemove(false)}>取消</button>
          <button className="btn-danger" disabled={busy || readOnly} onClick={deleteAgent}>{busy && <Spinner />}确认删除</button>
        </div>
      </Modal>
    </div>
  );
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

type PersonaPick = { id: string; version: string };
type PersonaText = { persona: string; playbook: string };
const personaCache = new Map<string, Promise<PersonaText>>();
const loadPersona = (client: ApiClient, device: DeviceKey, id: string, version: string) => {
  const key = refKey(makeRef(device, `${id}@${version}`));
  if (!personaCache.has(key)) {
    personaCache.set(key, client.persona(id, version).then((p) => ({ persona: p.persona, playbook: p.playbook })).catch((e) => {
      personaCache.delete(key);
      throw e;
    }));
  }
  return personaCache.get(key)!;
};

export function PersonaPicker({ value, onPick, placeholder = "选择人格" }: { value: PersonaPick | null; onPick: (p: PersonaPick) => void; placeholder?: string }) {
  const client = useClient();
  const device = useDeviceKey();
  const [open, setOpen] = useState(false);
  const [personas, setPersonas] = useState<PersonaSummary[]>();
  const [error, setError] = useState("");
  const [focus, setFocus] = useState<string | null>(value?.id ?? null);
  const [hover, setHover] = useState<PersonaPick | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const load = () => {
    setError("");
    client.personas().then((list) => {
      setPersonas(list);
      setFocus((f) => f ?? list[0]?.id ?? null);
    }).catch((e) => setError(errText(e)));
  };
  useEffect(() => { load(); }, [client]);
  useEffect(() => {
    if (!open) return;
    personaCache.clear();
    load();
    setFocus(value?.id ?? focus);
    const down = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); setOpen(false); } };
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", down); document.removeEventListener("keydown", key); };
  }, [open]);
  const current = personas?.find((p) => p.id === value?.id);
  const chosen = personas?.find((p) => p.id === focus);
  const pick = (p: PersonaPick) => { onPick(p); setOpen(false); setHover(null); };
  return <div ref={root} className="relative">
    <button type="button" className="persona-trigger" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
      {value ? <>
        <Drama className="h-4 w-4 shrink-0 text-muted" aria-hidden />
        <span className="min-w-0 truncate">{current?.name ?? value.id}</span>
        <span className="version-chip">{value.version}</span>
      </> : <span className="text-faint">{placeholder}</span>}
      <ChevronDown className="ml-auto h-4 w-4 shrink-0 text-faint" />
    </button>
    {open && <div role="dialog" aria-label="选择人格" className="persona-panel anim-in">
      <div className="persona-cols">
        <div className="persona-col w-[224px]" role="listbox" aria-label="人格">
          <p className="persona-col-title">人格</p>
          {error ? <p className="px-2 text-2xs text-danger">{error} <button type="button" className="underline" onClick={load}>重试</button></p>
            : !personas ? <div className="p-3"><Spinner /></div>
            : personas.map((p) => <button key={p.id} type="button" role="option" aria-selected={p.id === focus}
              className={cx("persona-item", p.id === focus && "persona-item-on")}
              onMouseEnter={() => setFocus(p.id)} onFocus={() => setFocus(p.id)} onClick={() => setFocus(p.id)}>
              <span className="min-w-0 flex-1">
                <span className="block truncate">{p.name}</span>
                <span className="block truncate text-2xs text-faint">{p.users.length ? `${p.users.length} 位员工在用` : "未被使用"}</span>
              </span>
              <span className="text-2xs tabular-nums text-faint">{p.versions.length}</span>
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-faint" />
            </button>)}
          <a href={href("personas", "new", device)} className="persona-item mt-1 border-t border-line pt-1 text-muted"><Plus className="h-3.5 w-3.5" />新建人格</a>
        </div>
        <div className="persona-col w-[160px] border-l border-line" role="listbox" aria-label="版本">
          <p className="persona-col-title">版本</p>
          {[...(chosen?.versions ?? [])].reverse().map((ver) => {
            const on = value?.id === chosen!.id && value.version === ver;
            const n = chosen!.users.filter((u) => u.version === ver).length;
            return <button key={ver} type="button" role="option" aria-selected={on}
              className={cx("persona-item", on && "persona-item-on", hover?.id === chosen!.id && hover.version === ver && !on && "bg-hover")}
              onMouseEnter={() => setHover({ id: chosen!.id, version: ver })} onFocus={() => setHover({ id: chosen!.id, version: ver })}
              onClick={() => pick({ id: chosen!.id, version: ver })}>
              <span className="font-mono">{ver}</span>
              {ver === chosen!.versions[chosen!.versions.length - 1] && <span className="text-2xs text-faint">最新</span>}
              {n > 0 && !on && <span className="ml-auto text-2xs tabular-nums text-faint">{n} 人</span>}
              {on && <Check className="ml-auto h-3.5 w-3.5 text-primary" />}
            </button>;
          })}
        </div>
      </div>
      {hover && <PersonaPreview key={`${hover.id}@${hover.version}`} pick={hover} name={personas?.find((p) => p.id === hover.id)?.name ?? hover.id}
        width={Math.min(440, window.innerWidth - (root.current?.getBoundingClientRect().left ?? 0) - 384 - 8 - 16)} />}
    </div>}
  </div>;
}

function PersonaPreview({ pick, name, width }: { pick: PersonaPick; name: string; width: number }) {
  const client = useClient();
  const device = useDeviceKey();
  const [text, setText] = useState<PersonaText>();
  const [error, setError] = useState("");
  useEffect(() => { loadPersona(client, device, pick.id, pick.version).then(setText).catch((e) => setError(errText(e))); }, [client, device, pick.id, pick.version]);
  return <aside className="persona-preview" style={{ width }} aria-label={`${name} ${pick.version} 预览`}>
    <p className="mb-3 flex items-center gap-2 font-medium">{name}<span className="version-chip">{pick.version}</span></p>
    {error ? <p className="text-danger">{error}</p> : !text ? <Spinner /> : <>
      <h4 className="persona-preview-title">人设</h4>
      {text.persona.trim() ? <Markdown className="text-[13px]" text={text.persona} device={device} /> : <p className="text-muted">暂无内容</p>}
      <h4 className="persona-preview-title mt-4">接待规则</h4>
      {text.playbook.trim() ? <Markdown className="text-[13px]" text={text.playbook} device={device} /> : <p className="text-muted">暂无内容</p>}
    </>}
  </aside>;
}

function ReadOnlyText({ label, text, device }: { label: string; text: string; device: DeviceKey }) {
  return <div className="rounded-lg border border-line">
    <div className="border-b border-line px-3 py-2 font-medium">{label}</div>
    <div className="max-h-64 overflow-y-auto p-3 text-[13px]">{text.trim() ? <Markdown text={text} device={device} /> : <p className="text-muted">暂无内容</p>}</div>
  </div>;
}

const KIND_GROUP: Record<ModelKind, string> = { local: "本地", remote: "远程" };

// 只列出已启用的模型；当前已选但已停用的保留一项，避免下拉框静默改值。
export function KindOptions({ items, current }: { items?: { id: string; label: string; kind: ModelKind; enabled?: boolean }[]; current?: string | null }) {
  if (!items) return current ? <option value={current}>{current}</option> : null;
  const selected = current ? items.find((x) => x.id === current) : undefined;
  return <>
    {current && !selected && <option value={current}>{current}（不存在）</option>}
    {selected && selected.enabled === false && <option value={selected.id}>{selected.label}（已停用）</option>}
    {(["local", "remote"] as const).map((k) => {
      const list = items.filter((x) => x.kind === k && x.enabled !== false);
      return list.length > 0 && <optgroup key={k} label={KIND_GROUP[k]}>{list.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</optgroup>;
    })}
  </>;
}

export function ModelFeedback({ result }: { result?: ModelTest }) {
  return <span role="status" className={result?.ok ? "text-2xs text-ok" : "text-2xs text-danger"}>
    {result && (result.ok ? `连接成功 · ${result.latency_ms} ms · ${result.model}` : result.error || "连接失败")}
  </span>;
}
