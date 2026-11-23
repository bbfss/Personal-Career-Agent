import { useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, Bot, ChevronDown, ChevronRight, Plus } from "lucide-react";
import { api, emit, type Agent, type AgentModel, type AgentSummary, type EmbeddingService, type ModelKind, type ModelService, type ModelTest, type Plugin, type SkillSummary } from "../core";
import { CHANNELS, usePlugins, useSkills } from "../management";
import { Avatar, Empty, errText, go, href, Markdown, Modal, Spinner, Switch, toast } from "../ui";
import { Field } from "./Inbox";

const emptyAgent: Agent = {
  id: "", name: "", avatar: "", description: "", enabled: true, default: false,
  active_version: "v0", versions: ["v0"],
  model: { provider: null, model: null, lora: null, temperature: null, embedding: null },
  tools: [], skills: null, channels: [], persona: "", playbook: "", conversations: 0,
};

export default function Agents({ routeId, agents, error, refresh }: {
  routeId?: string; agents?: AgentSummary[]; error: string; refresh: () => Promise<void>;
}) {
  if (routeId) return <AgentEditor key={routeId} id={routeId} refresh={refresh} />;
  return (
    <div className="h-full overflow-y-auto bg-panel">
      <div className="page-content">
        <header className="page-heading">
          <h1>AI 员工</h1>
          <a href={href("agents", "new")} className="btn-primary"><Plus className="h-4 w-4" />添加员工</a>
        </header>
        {error ? <p role="alert" className="text-danger">{error} <button className="btn-outline" onClick={refresh}>重试</button></p>
          : !agents ? <Spinner />
          : !agents.length ? <Empty icon={<Bot />} title="暂无 AI 员工" />
          : <ul className="divide-y divide-line border-t border-line">{agents.map((a) => (
            <li key={a.id}>
              <a href={href("agents", a.id)} className="data-row">
                <Avatar name={a.name} image={a.avatar} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-semibold">{a.name}</span>
                    <span className="quiet-badge">{a.active_version}</span>
                    {a.default && <span className="quiet-badge">默认员工</span>}
                  </div>
                  {a.description && <p className="mt-0.5 truncate text-[13px] text-muted">{a.description}</p>}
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

function AgentEditor({ id, refresh }: { id: string; refresh: () => Promise<void> }) {
  const isNew = id === "new";
  const [saved, setSaved] = useState<Agent | null>(isNew ? emptyAgent : null);
  const [draft, setDraft] = useState<Agent | null>(saved);
  const [models, setModels] = useState<ModelService[]>();
  const [embeddings, setEmbeddings] = useState<EmbeddingService[]>();
  const [loadError, setLoadError] = useState("");
  const [modelError, setModelError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ModelTest>();
  const pluginData = usePlugins();
  const skillData = useSkills();
  const dirty = draft !== saved;

  const load = () => {
    if (isNew) return;
    setLoadError("");
    api.agent(id).then((a) => { setSaved(a); setDraft(a); }).catch((e) => setLoadError(errText(e)));
  };
  const loadModels = () => {
    setModelError("");
    Promise.all([api.models(), api.embeddings()])
      .then(([m, e]) => { setModels(m); setEmbeddings(e); })
      .catch((e) => setModelError(errText(e)));
  };
  useEffect(load, [id]);
  useEffect(loadModels, []);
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
  const switchVersion = async (nextVer: string) => {
    if (isNew || nextVer === draft.active_version) return;
    setError("");
    try {
      const target = await api.agent(id, nextVer);
      setDraft((prev) => prev && {
        ...prev,
        active_version: nextVer,
        persona: target.persona,
        playbook: target.playbook,
      });
    } catch (e) {
      setError(errText(e));
    }
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError("");
    setBusy(true);
    const { id: _id, conversations: _count, versions: _vers, ...fields } = draft;
    try {
      const a = isNew ? await api.createAgent({ ...fields, name: fields.name.trim() })
        : await api.patchAgent(id, { ...fields, name: fields.name.trim() });
      const next = { ...a, persona: a.persona ?? fields.persona, playbook: a.playbook ?? fields.playbook };
      setDraft(next);
      setSaved(next);
      void refresh();
      emit({ type: "agent", agent_id: a.id });
      if (isNew) go("agents", a.id);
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
      setResult(await api.testModel(provider.id, { model: draft.model.model || undefined, lora: selectedLora || undefined }));
    } catch (e) {
      setResult({ ok: false, model: "", latency_ms: 0, error: errText(e) });
    } finally {
      setTesting(false);
    }
  };
  const deleteAgent = async () => {
    setBusy(true);
    try {
      await api.deleteAgent(id);
      emit({ type: "agent", agent_id: id, deleted: true });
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
        {!isNew && <Avatar name={saved?.name ?? draft.name} image={saved?.avatar} size={28} />}
        <h1 className="min-w-0 flex-1 truncate">{isNew ? "添加 AI 员工" : saved?.name}</h1>
        <button form="agent-form" className="btn-primary" disabled={busy || testing || (!isNew && !dirty)}>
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
            <Field label="人设版本">
              <select className="input sm:max-w-[240px]" name="active_version" value={draft.active_version} disabled={isNew}
                onChange={(e) => void switchVersion(e.target.value)}>
                {draft.versions.map((ver) => (
                  <option key={ver} value={ver}>
                    {ver}{ver === saved?.active_version && draft.versions.length > 1 ? "（当前生效）" : ""}
                  </option>
                ))}
              </select>
            </Field>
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
          <section>
            <h2>人设和规则</h2>
            <Prompt label="人设" text={draft.persona} onChange={(text) => update("persona", text)} />
            <Prompt label="接待规则" text={draft.playbook} onChange={(text) => update("playbook", text)} />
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
              : <AvailablePlugins plugins={pluginData.plugins} value={draft.tools} onChange={setTools} />}
          </section>
          <section>
            <h2>自动分配渠道</h2>
            <div className="flex flex-wrap gap-x-5 gap-y-1">
              {CHANNELS.map((channel) => (
                <label key={channel.id} className="check-row">
                  <input type="checkbox" checked={draft.channels.includes(channel.id)} onChange={(e) => update("channels", e.target.checked ? [...draft.channels, channel.id] : draft.channels.filter((c) => c !== channel.id))} />
                  {channel.name}
                </label>
              ))}
            </div>
          </section>
          {!isNew && <section className="flex-row flex-wrap items-center justify-between gap-3">
            <h2>删除员工</h2>
            <button type="button" className="btn-outline text-danger" disabled={busy || !!saved?.default} onClick={() => setRemove(true)}>{saved?.default ? "默认员工不可删除" : "删除员工"}</button>
          </section>}
        </form>
      </div>
      <Modal open={remove} onClose={() => !busy && setRemove(false)} title={`删除「${saved?.name ?? ""}」？`}>
        <p className="text-muted">该员工负责的会话将交给默认员工。</p>
        <div className="mt-4 flex justify-end gap-2">
          <button className="btn-ghost" disabled={busy} onClick={() => setRemove(false)}>取消</button>
          <button className="btn-danger" disabled={busy} onClick={deleteAgent}>{busy && <Spinner />}确认删除</button>
        </div>
      </Modal>
    </div>
  );
}

function AvailableSkills({ skills, value, onChange }: { skills: SkillSummary[]; value: string[] | null; onChange: (value: string[] | null) => void }) {
  const enabledIds = skills.filter((s) => s.enabled).map((s) => s.id);
  const all = value === null;
  const selected = all ? enabledIds : value;
  if (!skills.length) return <p className="text-muted">暂无业务技能，<a className="text-primary underline" href={href("skills", "new")}>去创建</a>。</p>;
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
              <a href={href("skills", s.id)} className="shrink-0 text-2xs text-muted hover:text-primary">查看</a>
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

function Prompt({ label, text, onChange }: { label: string; text: string; onChange: (text: string) => void }) {
  const [preview, setPreview] = useState(false);
  return (
    <div className="rounded-lg border border-line">
      <div className="flex items-center justify-between border-b border-line px-3 py-1">
        <span className="font-medium">{label}</span>
        <button type="button" className="btn-ghost" aria-label={`${preview ? "编辑" : "预览"}${label}`} onClick={() => setPreview((v) => !v)}>{preview ? "编辑" : "预览"}</button>
      </div>
      {preview ? <div className="min-h-24 p-3">{text.trim() ? <Markdown text={text} /> : <p className="text-muted">暂无内容</p>}</div>
        : <textarea className="block min-h-24 w-full resize-y bg-transparent p-3 text-[13px] leading-relaxed" aria-label={label} name={label} value={text} onChange={(e) => onChange(e.target.value)} />}
    </div>
  );
}

const KIND_GROUP: Record<ModelKind, string> = { local: "本地", remote: "远程" };

// 只列出已启用的模型；当前已选但已停用的保留一项，避免下拉框静默改值。
function KindOptions({ items, current }: { items?: { id: string; label: string; kind: ModelKind; enabled?: boolean }[]; current?: string | null }) {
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
