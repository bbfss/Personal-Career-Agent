import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeft, ChevronDown, ChevronRight, Cpu, Globe, Plus, Server, X } from "lucide-react";
import {
  useClient, useDeviceConn, useDeviceKey, type AgentSummary, type ProposalSettings, type EmbeddingKind, type EmbeddingService, type EmbeddingSettings,
  type EmbeddingTest, type ModelKind, type ModelService, type ModelSettings, type ModelTest,
} from "../core";
import { cx, DeviceScopeSelect, Empty, errText, go, href, Modal, Popover, ReadOnlyBadge, Select, Spinner, Switch, toast } from "../ui";
import { kindSelectOptions, ModelFeedback } from "./Agents";
import { Field } from "./Inbox";

type Tab = "chat" | "embeddings" | "proposals";
type Tone = "ok" | "warn" | "off";

const SOURCE = { none: "未配置", env: "来自环境变量", secrets: "已配置" } as const;
const blankModel = (kind: ModelKind): ModelSettings => ({ label: "", kind, base_url: "", model: "", service_tier: null, supports_lora: false, loras: [] });
const KIND_LABEL: Record<ModelKind, string> = { local: "本地", remote: "远程" };
const KIND_ICON: Record<ModelKind, typeof Cpu> = { local: Cpu, remote: Globe };
const newKind = (routeId?: string): ModelKind | null =>
  routeId === "new-local" ? "local" : routeId === "new" || routeId === "new-remote" ? "remote" : null;
const host = (url: string) => {
  try { return new URL(url).host; } catch { return url; }
};

export default function Models({ tab, routeId }: { tab: Tab; routeId?: string }) {
  // 按设备整体重建，切换设备时不残留上一台的数据与草稿
  const device = useDeviceKey();
  if (tab === "proposals") return <ProposalModel key={device} />;
  return tab === "chat" ? <ChatModels key={device} routeId={routeId} /> : <EmbeddingModels key={device} routeId={routeId} />;
}

// ---------------------------------------------------------------- 共用

/** 设备作用域：返回的检查函数在连接代次变化后为 false，避免重连前的结果覆盖新数据 */
function useScope() {
  const device = useDeviceKey();
  const conn = useDeviceConn();
  const client = useClient();
  const ref = useRef(conn);
  ref.current = conn;
  const guard = useCallback(() => {
    const c = ref.current, gen = c?.generation;
    return () => ref.current === c && c?.generation === gen;
  }, []);
  const readOnly = !!conn && conn.status.phase === "online" && !conn.scopes.includes("operate");
  return { device, client, guard, readOnly };
}

function ModelsPage({ tab, children }: { tab: Tab; children: ReactNode }) {
  const { device, readOnly } = useScope();
  return <div className="h-full overflow-y-auto">
    <div className="page-content">
      <header className="page-heading mb-4">
        <h1>模型服务</h1>
        <div className="flex items-center gap-2">
          <DeviceScopeSelect page={tab === "chat" ? "models" : tab} />
          {readOnly ? <ReadOnlyBadge /> : tab !== "proposals" && <AddMenu tab={tab} />}
        </div>
      </header>
      <nav className="section-tabs" aria-label="模型类型">
        <a href={href("models", undefined, device)} aria-current={tab === "chat" ? "page" : undefined}>对话模型</a>
        <a href={href("embeddings", undefined, device)} aria-current={tab === "embeddings" ? "page" : undefined}>向量模型</a>
        <a href={href("proposals", undefined, device)} aria-current={tab === "proposals" ? "page" : undefined}>提议模型</a>
      </nav>
      {children}
    </div>
  </div>;
}

const ADD_HINT: Record<Exclude<Tab, "proposals">, Record<ModelKind, string>> = {
  chat: { local: "vLLM、Ollama 等本机或内网推理服务", remote: "DeepSeek、通义等 OpenAI 兼容 API" },
  embeddings: { local: "在本机推理，无需密钥", remote: "OpenAI 兼容的 /embeddings 接口" },
};

function AddMenu({ tab }: { tab: Exclude<Tab, "proposals"> }) {
  const device = useDeviceKey();
  const [open, setOpen] = useState(false);
  const page = tab === "chat" ? "models" : "embeddings";
  return <div className="relative">
    <button type="button" className="btn-primary" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
      <Plus className="h-4 w-4" />添加模型<ChevronDown className="h-3.5 w-3.5 opacity-80" />
    </button>
    <Popover open={open} onClose={() => setOpen(false)} className="right-0 top-10 w-72">
      {(["local", "remote"] as const).map((kind) => {
        const Icon = KIND_ICON[kind];
        return <a key={kind} role="menuitem" tabIndex={-1} href={href(page, `new-${kind}`, device)} onClick={() => setOpen(false)}
          className="flex items-start gap-3 rounded-md px-2.5 py-2 hover:bg-hover focus:bg-hover focus:outline-none">
          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-hover text-muted"><Icon className="h-4 w-4" /></span>
          <span className="min-w-0">
            <span className="block text-[13px] font-medium text-fg">{KIND_LABEL[kind]}模型</span>
            <span className="block text-2xs text-muted">{ADD_HINT[tab][kind]}</span>
          </span>
        </a>;
      })}
    </Popover>
  </div>;
}

function KindGroup({ kind, count, children }: { kind: ModelKind; count: number; children: ReactNode }) {
  const Icon = KIND_ICON[kind];
  return <section aria-label={`${KIND_LABEL[kind]}模型`} className="mb-6 last:mb-0">
    <h3 className="mb-1 flex items-center gap-1.5 text-2xs font-medium text-faint">
      <Icon className="h-3.5 w-3.5" aria-hidden />{KIND_LABEL[kind]}<span className="tabular-nums">{count}</span>
    </h3>
    {children}
  </section>;
}

function EmptyKinds({ page, title }: { page: string; title: string }) {
  const { device, readOnly } = useScope();
  return <div className="rounded-lg border border-dashed border-line px-6 py-12 text-center">
    <p className="font-medium">{title}</p>
    {!readOnly && <div className="mt-5 flex flex-wrap justify-center gap-2">
      <a className="btn-outline" href={href(page, "new-local", device)}><Cpu className="h-4 w-4" />添加本地模型</a>
      <a className="btn-outline" href={href(page, "new-remote", device)}><Globe className="h-4 w-4" />添加远程模型</a>
    </div>}
  </div>;
}

function StatusDot({ tone, label }: { tone: Tone; label: string }) {
  return <span role="img" aria-label={label} title={label}
    className={cx("h-2 w-2 shrink-0 rounded-full", tone === "ok" ? "bg-ok" : tone === "warn" ? "bg-warn" : "bg-line")} />;
}

function LoadState({ error, retry, loading, children }: { error: string; retry: () => void; loading: boolean; children: ReactNode }) {
  if (error) return <p role="alert" className="flex flex-wrap items-center gap-3 text-danger">{error}<button className="btn-outline" onClick={retry}>重试</button></p>;
  if (loading) return <div className="py-10 text-center text-muted"><Spinner /></div>;
  return <>{children}</>;
}

function EditorShell({ back, backLabel, title, form, busy, error, children }: {
  back: string; backLabel: string; title: string; form: string; busy: boolean; error: string; children: ReactNode;
}) {
  const { readOnly } = useScope();
  return <div className="flex h-full min-h-0 flex-col">
    <header className="editor-bar">
      <a href={back} className="icon-btn" aria-label={backLabel}><ArrowLeft className="h-4 w-4" /></a>
      <h1 className="min-w-0 flex-1 truncate">{title}</h1>
      {readOnly && <ReadOnlyBadge />}
      <button form={form} className="btn-primary" disabled={readOnly || busy}>{busy && <Spinner />}保存</button>
    </header>
    {error && <p role="alert" className="bg-danger-soft px-5 py-2 text-danger">{error}</p>}
    <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
  </div>;
}

function DangerZone({ title, busy, onConfirm, name, detail }: { title: string; busy: boolean; onConfirm: () => Promise<void>; name: string; detail: string }) {
  const { readOnly } = useScope();
  const [open, setOpen] = useState(false);
  if (readOnly) return null;
  return <section className="flex-row flex-wrap items-center justify-between gap-3">
    <h2>{title}</h2>
    <button type="button" className="btn-outline text-danger" disabled={busy} onClick={() => setOpen(true)}>{title}</button>
    <Modal open={open} onClose={() => !busy && setOpen(false)} title={`删除「${name}」？`}>
      <p className="text-muted">{detail}</p>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={() => setOpen(false)} disabled={busy}>取消</button>
        <button type="button" className="btn-danger" disabled={busy} onClick={() => onConfirm().finally(() => setOpen(false))}>{busy && <Spinner />}确认删除</button>
      </div>
    </Modal>
  </section>;
}

// ---------------------------------------------------------------- 对话模型

const modelTone = (m: ModelService): [Tone, string] =>
  m.enabled === false ? ["off", "已停用"] : (m.usable ?? (!!m.base_url && !!m.model)) ? ["ok", "可用"] : ["warn", "配置不完整"];

function ChatModels({ routeId }: { routeId?: string }) {
  const { device, client, guard } = useScope();
  const [models, setModels] = useState<ModelService[]>();
  const [agents, setAgents] = useState<AgentSummary[]>();
  const [error, setError] = useState("");
  const load = () => {
    setError("");
    const live = guard();
    Promise.all([client.models(), client.agents()]).then(([m, a]) => { if (live()) { setModels(m); setAgents(a); } }).catch((e) => { if (live()) setError(errText(e)); });
  };
  useEffect(load, []);
  const model = models?.find((m) => m.id === routeId);
  const kind = newKind(routeId);
  if (kind || model) return <ModelEditor key={routeId} model={model} kind={kind ?? "remote"} onSave={load} onDelete={load} />;
  const usage = (id: string) => agents?.filter((a) => a.model.provider === id).length ?? 0;
  return <ModelsPage tab="chat">
    <LoadState error={error} retry={load} loading={!models}>
      {routeId ? <Empty icon={<Server />} title="未找到模型服务"><a className="btn-outline" href={href("models", undefined, device)}>返回模型服务</a></Empty>
        : !models?.length ? <EmptyKinds page="models" title="还没有对话模型" />
        : <>
          {(["local", "remote"] as const).map((k) => {
            const list = models.filter((m) => m.kind === k);
            return list.length > 0 && <KindGroup key={k} kind={k} count={list.length}>
              <ul className="row-list border-t">{list.map((m) => <ModelRow key={m.id} model={m} users={usage(m.id)} />)}</ul>
            </KindGroup>;
          })}
        </>}
    </LoadState>
  </ModelsPage>;
}

function ModelRow({ model, users }: { model: ModelService; users: number }) {
  const { device, client, readOnly } = useScope();
  const [result, setResult] = useState<ModelTest>();
  const [testing, setTesting] = useState(false);
  const [tone, label] = modelTone(model);
  return <li className="row-item">
    <div className="flex items-center gap-3">
      <a href={href("models", model.id, device)} className="row-link">
        <StatusDot tone={tone} label={label} />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="truncate font-medium">{model.label}</span>
            {model.service_tier && <span className="quiet-badge">{model.service_tier === "priority" ? "Fast" : model.service_tier}</span>}
            {model.supports_lora && <span className="quiet-badge">LoRA</span>}
            {model.enabled === false && <span className="quiet-badge">已停用</span>}
          </span>
          <span className="row-meta"><span className="font-mono">{model.model || "未设置默认模型"}</span>{model.base_url && <> · {host(model.base_url)}</>}</span>
        </span>
        <span className="hidden shrink-0 text-2xs tabular-nums text-faint sm:inline">{users ? `${users} 位员工在用` : "未被使用"}</span>
        <ChevronRight className="h-4 w-4 shrink-0 text-faint" />
      </a>
      <button type="button" className="btn-ghost" disabled={readOnly || testing} onClick={async () => {
        setTesting(true);
        try { setResult(await client.testModel(model.id)); }
        catch (e) { setResult({ ok: false, latency_ms: 0, model: "", error: errText(e) }); }
        finally { setTesting(false); }
      }}>{testing && <Spinner />}测试<span className="sr-only"> {model.label}</span></button>
    </div>
    {result && <div className="pl-8"><ModelFeedback result={result} /></div>}
  </li>;
}

function ModelEditor({ model, kind, onSave, onDelete }: { model?: ModelService; kind: ModelKind; onSave: () => void; onDelete: () => void }) {
  const { device, client, readOnly } = useScope();
  const [draft, setDraft] = useState<ModelSettings>(model ?? blankModel(kind));
  const [info, setInfo] = useState(model);
  const [key, setKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [enabled, setEnabled] = useState(model?.enabled ?? true);
  const set = <K extends keyof ModelSettings,>(k: K, value: ModelSettings[K]) => setDraft((d) => ({ ...d, [k]: value }));
  const changeLora = (i: number, value: Partial<ModelSettings["loras"][number]>) => set("loras", draft.loras.map((l, index) => i === index ? { ...l, ...value } : l));
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || readOnly) return;
    setError("");
    const loras = draft.loras.map((l) => ({ ...l, name: l.name.trim(), label: l.label.trim() || l.name.trim() }));
    if (draft.supports_lora && (loras.some((l) => !l.name) || new Set(loras.map((l) => l.name)).size !== loras.length)) {
      setError("请为每个 LoRA 填写唯一的名称");
      return;
    }
    setBusy(true);
    const fields = { enabled, label: draft.label.trim(), kind: draft.kind, base_url: draft.base_url.trim(), model: draft.model.trim(),
      service_tier: draft.service_tier?.trim() || null, supports_lora: draft.supports_lora, loras,
      ...(clearKey ? { api_key: "" } : key ? { api_key: key } : {}) };
    try {
      const res = info ? await client.patchModel(info.id, fields) : await client.createModel(fields);
      setKey("");
      setClearKey(false);
      setInfo(res);
      setDraft(res);
      setEnabled(res.enabled ?? true);
      onSave();
      if (!model) go("models", res.id, device);
      toast("模型服务已保存", "ok");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!info) return;
    setBusy(true);
    try {
      await client.deleteModel(info.id);
      onDelete();
      go("models", undefined, device);
      toast("模型服务已删除", "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const local = draft.kind === "local";
  return <EditorShell back={href("models", undefined, device)} backLabel="返回模型服务" title={info?.label || `添加${KIND_LABEL[draft.kind]}模型`} form="model-form" busy={busy} error={error}>
    <form id="model-form" className="page-content settings-form" onSubmit={save}>
      <section>
        <div className="flex items-center justify-between gap-3"><h2>运行方式</h2><label className="flex items-center gap-2 text-muted">
          启用<Switch disabled={readOnly} checked={enabled} onChange={setEnabled} label="启用模型服务" />
        </label></div>
        <KindPicker value={draft.kind} onChange={(k) => set("kind", k)} hints={ADD_HINT.chat} />
      </section>
      <section>
        <h2>连接</h2>
        <Field label="名称" required><input className="input" name="label" required autoComplete="off" value={draft.label}
          placeholder={local ? "例如：本地 Qwen3-8B" : "例如：DeepSeek"} onChange={(e) => set("label", e.target.value)} /></Field>
        <Field label="服务地址" required={enabled}><input className="input font-mono" name="base_url" type="url" required={enabled} autoComplete="off" spellCheck={false}
          placeholder={local ? "http://127.0.0.1:8000/v1" : "https://api.deepseek.com/v1"} value={draft.base_url} onChange={(e) => set("base_url", e.target.value)} /></Field>
        <Field label="默认模型" required={enabled}><input className="input font-mono" name="model" required={enabled} autoComplete="off" spellCheck={false}
          placeholder={local ? "Qwen/Qwen3-8B" : "deepseek-chat"} value={draft.model} onChange={(e) => set("model", e.target.value)} /></Field>
        <Field label="服务档位"><Select name="service_tier" value={draft.service_tier ?? ""} onChange={(v) => set("service_tier", v || null)}
          options={[
            { value: "", label: "默认" },
            { value: "priority", label: "Fast（priority）" },
            { value: "flex", label: "Flex" },
            ...(draft.service_tier && !["priority", "flex"].includes(draft.service_tier) ? [{ value: draft.service_tier, label: draft.service_tier }] : []),
          ]} /></Field>
        <KeyField optional={local} source={info?.key_source} value={key} onChange={setKey} clear={clearKey} onClear={setClearKey} />
      </section>
      <section>
        <div className="flex items-center justify-between gap-2"><h2>LoRA</h2><label className="flex items-center gap-2 text-muted">支持 LoRA<Switch label="支持 LoRA" checked={draft.supports_lora} onChange={(v) => set("supports_lora", v)} /></label></div>
        {draft.supports_lora && <>
          {draft.loras.map((lora, i) => <div className="grid grid-cols-[1fr_1fr_auto] items-end gap-2" key={i}>
            <Field label="名称" required><input className="input font-mono" name={`lora-name-${i}`} required value={lora.name} onChange={(e) => changeLora(i, { name: e.target.value })} /></Field>
            <Field label="显示名称"><input className="input" name={`lora-label-${i}`} value={lora.label} onChange={(e) => changeLora(i, { label: e.target.value })} /></Field>
            <button type="button" className="icon-btn" aria-label={`移除 LoRA ${i + 1}`} onClick={() => set("loras", draft.loras.filter((_, index) => index !== i))}><X className="h-4 w-4" /></button>
          </div>)}
          <button type="button" className="btn-outline self-start" onClick={() => set("loras", [...draft.loras, { name: "", label: "" }])}><Plus className="h-4 w-4" />添加 LoRA</button>
        </>}
      </section>
      {info && !info.virtual && <DangerZone title="删除服务" busy={busy} onConfirm={remove} name={info.label} detail="删除后，此服务的连接配置和密钥将移除。" />}
    </form>
  </EditorShell>;
}

function KeyField({ source, value, onChange, clear, onClear, optional }: {
  source?: "secrets" | "env" | "none"; value: string; onChange: (v: string) => void; clear: boolean; onClear: (v: boolean) => void; optional?: boolean;
}) {
  return <>
    <Field label={`API Key${optional ? "（可选）" : ""} · ${SOURCE[source ?? "none"]}`}>
      <input className="input" type="password" name="api_key" autoComplete="new-password" disabled={clear} value={value}
        placeholder={source && source !== "none" ? "留空则保持不变" : undefined} onChange={(e) => onChange(e.target.value)} />
    </Field>
    {source === "secrets" && <label className="check-row"><input type="checkbox" checked={clear} onChange={(e) => { onClear(e.target.checked); if (e.target.checked) onChange(""); }} />保存时清除已写入的密钥</label>}
  </>;
}

// ---------------------------------------------------------------- 提议模型

type ProposalDraft = { provider: string; model: string; temperature: string };
const proposalDraft = (s: ProposalSettings): ProposalDraft => ({ provider: s.provider ?? "", model: s.model ?? "", temperature: String(s.temperature) });

function ProposalModel() {
  const { client, guard, readOnly } = useScope();
  const [models, setModels] = useState<ModelService[]>();
  const [saved, setSaved] = useState<ProposalSettings>();
  const [draft, setDraft] = useState<ProposalDraft>({ provider: "", model: "", temperature: "0.2" });
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ModelTest>();
  const load = () => {
    setLoadError("");
    const live = guard();
    Promise.all([client.models(), client.proposalSettings()]).then(([m, s]) => { if (live()) { setModels(m); setSaved(s); setDraft(proposalDraft(s)); } }).catch((e) => { if (live()) setLoadError(errText(e)); });
  };
  useEffect(load, []);
  const set = (k: keyof ProposalDraft, v: string) => { setDraft((d) => ({ ...d, [k]: v })); setResult(undefined); };
  // 系统默认取第一个可用服务（与后端 Models.target(None) 口径一致）
  const defaultService =
    (saved && !saved.provider ? models?.find((m) => m.id === saved.effective.provider) : undefined) ??
    models?.find((m) => m.enabled !== false && (m.usable ?? (!!m.base_url && !!m.model)));
  const service = draft.provider ? models?.find((m) => m.id === draft.provider) : defaultService;
  const temp = draft.temperature.trim() === "" ? null : Number(draft.temperature);
  const tempInvalid = temp !== null && (!Number.isFinite(temp) || temp < 0 || temp > 2);
  const dirty = !!saved && (draft.provider !== (saved.provider ?? "") || draft.model.trim() !== (saved.model ?? "") || (temp ?? 0.2) !== saved.temperature);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (readOnly || busy || !dirty || tempInvalid) return;
    setBusy(true);
    setError("");
    try {
      const res = await client.putProposalSettings({ provider: draft.provider || null, model: draft.model.trim() || null, temperature: temp });
      setSaved(res);
      setDraft(proposalDraft(res));
      toast("提议模型已保存", "ok");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const test = async () => {
    if (!service) return;
    setTesting(true);
    setResult(undefined);
    try { setResult(await client.testModel(service.id, { model: draft.model.trim() || undefined })); }
    catch (e) { setResult({ ok: false, latency_ms: 0, model: "", error: errText(e) }); }
    finally { setTesting(false); }
  };

  return <ModelsPage tab="proposals">
    <LoadState error={loadError} retry={load} loading={!saved || !models}>
      <form className="settings-form" onSubmit={save} aria-label="提议模型">
        <section>
          <p className="text-[13px] text-muted">生成提议时使用，复用已启用的对话模型服务。</p>
          <div className="grid gap-4 sm:grid-cols-[1fr_1fr_120px]">
            <Field label="模型服务">
              <Select
                name="provider"
                value={draft.provider}
                onChange={(v) => { set("provider", v); set("model", ""); }}
                options={kindSelectOptions(
                  models,
                  draft.provider || null,
                  `系统默认${defaultService ? `（${defaultService.label}）` : saved && !saved.provider && saved.effective.provider ? `（${saved.effective.provider}）` : ""}`,
                )}
              />
            </Field>
            <Field label="模型名">
              <input className="input font-mono" name="model" list="proposal-models" autoComplete="off" spellCheck={false} value={draft.model}
                placeholder={service?.model || "服务默认模型"} onChange={(e) => set("model", e.target.value)} />
              <datalist id="proposal-models">{service?.model && <option value={service.model} />}</datalist>
            </Field>
            <Field label="采样温度">
              <input className="input tabular-nums" name="temperature" type="number" min={0} max={2} step={0.1} inputMode="decimal" value={draft.temperature}
                placeholder="0.2" aria-invalid={tempInvalid || undefined} onChange={(e) => set("temperature", e.target.value)} />
            </Field>
          </div>
          {tempInvalid && <p role="alert" className="text-2xs text-danger">采样温度需在 0–2 之间</p>}
          {saved && !saved.effective.usable && <p role="alert" className="rounded-md bg-warn-soft px-3 py-2 text-[13px] text-warn">没有可用的对话模型，无法生成提议。先在「对话模型」中启用一个服务。</p>}
          {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" className="btn-primary" disabled={readOnly || busy || !dirty || tempInvalid}>{busy && <Spinner />}保存</button>
            <button type="button" className="btn-outline" disabled={readOnly || !service || testing} onClick={test}>{testing && <Spinner />}测试连接</button>
            <ModelFeedback result={result} />
          </div>
        </section>
      </form>
    </LoadState>
  </ModelsPage>;
}

// ---------------------------------------------------------------- 向量模型

const PRESETS: Record<EmbeddingKind, EmbeddingSettings> = {
  local: { label: "本地 bge-small-zh", kind: "local", backend: "fastembed", base_url: "", model: "BAAI/bge-small-zh-v1.5", dimensions: null, enabled: true },
  remote: { label: "", kind: "remote", backend: "openai", base_url: "", model: "", dimensions: null, enabled: true },
};
const REMOTE_MODELS = ["BAAI/bge-m3", "text-embedding-3-small", "text-embedding-3-large", "text-embedding-v3"];
const LOCAL_MODELS = ["BAAI/bge-small-zh-v1.5", "BAAI/bge-base-zh-v1.5", "BAAI/bge-small-en-v1.5"];

const embeddingTone = (e: EmbeddingService): [Tone, string] =>
  !e.enabled ? ["off", "已停用"] : !e.usable ? ["warn", "配置不完整"] : !e.available ? ["warn", `缺少 ${e.backend} 依赖`] : ["ok", "可用"];

function testText(r: EmbeddingTest) {
  return r.ok ? `连接成功 · ${r.dimensions ?? "?"} 维 · ${r.latency_ms} ms` : r.error || "连接失败";
}

function EmbeddingModels({ routeId }: { routeId?: string }) {
  const { device, client, guard, readOnly } = useScope();
  const [items, setItems] = useState<EmbeddingService[]>();
  const [agents, setAgents] = useState<AgentSummary[]>();
  const [error, setError] = useState("");
  const [switching, setSwitching] = useState<string>();
  const load = () => {
    setError("");
    const live = guard();
    Promise.all([client.embeddings(), client.agents()]).then(([e, a]) => { if (live()) { setItems(e); setAgents(a); } }).catch((e) => { if (live()) setError(errText(e)); });
  };
  const usage = (id: string) => agents?.filter((a) => a.model.embedding === id).length ?? 0;
  useEffect(load, []);
  const item = items?.find((e) => e.id === routeId);
  const preset = newKind(routeId);
  if (preset || item) return <EmbeddingEditor key={routeId} item={item} preset={preset ?? "remote"} onSave={load} onDelete={load} />;

  const activate = async (e: EmbeddingService) => {
    if (readOnly || e.active || switching) return;
    setSwitching(e.id);
    try {
      await client.activateEmbedding(e.id);
      setItems((all) => all?.map((x) => ({ ...x, active: x.id === e.id })));
      toast(`默认向量模型已切换为「${e.label}」`, "ok");
    } catch (err) {
      toast(errText(err), "error");
    } finally {
      setSwitching(undefined);
    }
  };
  const active = items?.find((e) => e.active);
  return <ModelsPage tab="embeddings">
    <LoadState error={error} retry={load} loading={!items}>
      {routeId ? <Empty title="未找到向量模型"><a className="btn-outline" href={href("embeddings", undefined, device)}>返回向量模型</a></Empty>
        : !items?.length ? <EmptyKinds page="embeddings" title="还没有向量模型" />
        : <>
          <p className="mb-4 text-[13px] text-muted">
            {active ? <>未单独指定向量模型的员工使用 <span className="font-medium text-fg">{active.label}</span>。切换后，示范库会在下一次检索时按新模型重建索引。</> : "选择一个默认向量模型用于示范检索。"}
          </p>
          <div role="radiogroup" aria-label="默认向量模型">
            {(["local", "remote"] as const).map((k) => {
              const list = items.filter((e) => e.kind === k);
              return list.length > 0 && <KindGroup key={k} kind={k} count={list.length}>
                <div className="choice-list">{list.map((e) => <EmbeddingRow key={e.id} item={e} users={usage(e.id)} switching={switching === e.id} onActivate={() => activate(e)} />)}</div>
              </KindGroup>;
            })}
          </div>
        </>}
    </LoadState>
  </ModelsPage>;
}

function EmbeddingRow({ item, users, switching, onActivate }: { item: EmbeddingService; users: number; switching: boolean; onActivate: () => void }) {
  const { device, client, readOnly } = useScope();
  const [result, setResult] = useState<EmbeddingTest>();
  const [testing, setTesting] = useState(false);
  const [tone, label] = embeddingTone(item);
  const selectable = item.enabled;
  return <div className={cx("flex flex-col gap-1 choice-row", item.active && "choice-active")}>
    <div className="flex items-center gap-3">
      <button type="button" role="radio" aria-checked={item.active} disabled={readOnly || !selectable || switching} onClick={onActivate}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-md py-1 text-left disabled:cursor-not-allowed"
        title={selectable ? undefined : "已停用，启用后才能设为默认"}>
        <span className={cx("choice-radio", item.active && "choice-radio-on")} aria-hidden>{switching && <Spinner className="h-3 w-3" />}</span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="truncate font-medium">{item.label}</span>
            {item.active && <span className="quiet-badge bg-primary-soft text-primary">默认</span>}
          </span>
          <span className="row-meta">
            <span className="font-mono">{item.model || "未设置模型"}</span>
            {item.dimensions && <> · {item.dimensions} 维</>}
            {item.kind === "remote" && item.base_url && <> · {host(item.base_url)}</>}
          </span>
        </span>
      </button>
      {tone !== "ok" && <span className="hidden items-center gap-1.5 text-2xs text-muted sm:flex"><StatusDot tone={tone} label={label} />{label}</span>}
      {users > 0 && <span className="hidden shrink-0 text-2xs tabular-nums text-faint sm:inline">{users} 位员工在用</span>}
      <button type="button" className="btn-ghost" disabled={readOnly || testing} onClick={async () => {
        setTesting(true);
        try { setResult(await client.testEmbedding(item.id)); }
        catch (e) { setResult({ ok: false, latency_ms: 0, model: "", backend: "", dimensions: null, error: errText(e) }); }
        finally { setTesting(false); }
      }}>{testing && <Spinner />}测试<span className="sr-only"> {item.label}</span></button>
      <a href={href("embeddings", item.id, device)} className="icon-btn" aria-label={`编辑 ${item.label}`}><ChevronRight className="h-4 w-4" /></a>
    </div>
    {result && <p role="status" className={cx("pl-8 text-2xs", result.ok ? "text-ok" : "text-danger")}>{testText(result)}</p>}
  </div>;
}

function EmbeddingEditor({ item, preset, onSave, onDelete }: { item?: EmbeddingService; preset: EmbeddingKind; onSave: () => void; onDelete: () => void }) {
  const { device, client, readOnly } = useScope();
  const [info, setInfo] = useState(item);
  const [draft, setDraft] = useState<EmbeddingSettings>(item ?? PRESETS[preset]);
  const [key, setKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sample, setSample] = useState("");
  const [result, setResult] = useState<EmbeddingTest>();
  const [testing, setTesting] = useState(false);
  const set = <K extends keyof EmbeddingSettings,>(k: K, value: EmbeddingSettings[K]) => setDraft((d) => ({ ...d, [k]: value }));
  const local = draft.kind === "local";
  const builtin = draft.backend === "fastembed" || draft.backend === "openai";
  const switchKind = (kind: EmbeddingKind) => setDraft((d) => d.kind === kind ? d : {
    ...d, kind, backend: builtin ? (kind === "local" ? "fastembed" : "openai") : d.backend,
    model: kind === "local" && !d.model ? PRESETS.local.model : d.model,
  });

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || readOnly) return;
    setBusy(true);
    setError("");
    const fields = {
      label: draft.label.trim() || draft.model.trim(), kind: draft.kind, backend: draft.backend, model: draft.model.trim(),
      base_url: local ? "" : draft.base_url.trim(), dimensions: local ? null : draft.dimensions, enabled: draft.enabled,
      ...(local ? {} : clearKey ? { api_key: "" } : key ? { api_key: key } : {}),
    };
    try {
      const res = info ? await client.patchEmbedding(info.id, fields) : await client.createEmbedding(fields);
      setInfo(res);
      setDraft(res);
      setKey("");
      setClearKey(false);
      onSave();
      if (!item) go("embeddings", res.id, device);
      toast("向量模型已保存", "ok");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const test = async () => {
    if (!info || readOnly) return;
    setTesting(true);
    try { setResult(await client.testEmbedding(info.id, sample.trim() || undefined)); }
    catch (e) { setResult({ ok: false, latency_ms: 0, model: "", backend: "", dimensions: null, error: errText(e) }); }
    finally { setTesting(false); }
  };
  const remove = async () => {
    if (!info) return;
    setBusy(true);
    try {
      await client.deleteEmbedding(info.id);
      onDelete();
      go("embeddings", undefined, device);
      toast("向量模型已删除", "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };

  return <EditorShell back={href("embeddings", undefined, device)} backLabel="返回向量模型" title={info?.label || `添加${KIND_LABEL[draft.kind]}向量模型`} form="embedding-form" busy={busy} error={error}>
    <form id="embedding-form" className="page-content settings-form" onSubmit={save}>
      <section>
        <div className="flex items-center justify-between gap-3">
          <h2>运行方式</h2>
          <label className="flex items-center gap-2 text-muted">启用<Switch disabled={readOnly} checked={draft.enabled} onChange={(v) => set("enabled", v)} label="启用向量模型" /></label>
        </div>
        <KindPicker value={draft.kind} onChange={switchKind} hints={ADD_HINT.embeddings} />
        {info && !info.available && info.usable && <p className="rounded-md bg-warn-soft px-3 py-2 text-[13px] text-warn">
          本机未安装 {info.backend} 依赖，安装后才能使用：<code className="font-mono">pip install {info.backend}</code>
        </p>}
      </section>
      <section>
        <h2>模型</h2>
        <Field label="名称"><input className="input" name="label" autoComplete="off" value={draft.label} placeholder={draft.model || (local ? "例如：本地 bge-small-zh" : "例如：SiliconFlow bge-m3")} onChange={(e) => set("label", e.target.value)} /></Field>
        {!local && <Field label="服务地址" required={draft.enabled}><input className="input font-mono" name="base_url" type="url" required={draft.enabled} autoComplete="off" spellCheck={false} placeholder="https://api.siliconflow.cn/v1" value={draft.base_url} onChange={(e) => set("base_url", e.target.value)} /></Field>}
        <div className={cx("grid gap-4", !local && "sm:grid-cols-[1fr_160px]")}>
          <Field label="模型" required={draft.enabled}>
            <input className="input font-mono" name="model" list="embedding-models" required={draft.enabled} autoComplete="off" spellCheck={false} value={draft.model} onChange={(e) => set("model", e.target.value)} />
            <datalist id="embedding-models">{(local ? LOCAL_MODELS : REMOTE_MODELS).map((m) => <option key={m} value={m} />)}</datalist>
          </Field>
          {!local && <Field label="输出维度">
            <input className="input tabular-nums" name="dimensions" type="number" min={1} step={1} inputMode="numeric" placeholder="模型默认" value={draft.dimensions ?? ""}
              onChange={(e) => set("dimensions", e.target.value === "" ? null : Math.max(1, Math.trunc(e.target.valueAsNumber)) || null)} />
          </Field>}
        </div>
        {!builtin && <p className="text-2xs text-faint">后端：<span className="font-mono">{draft.backend}</span></p>}
        {!local && <KeyField source={info?.key_source} value={key} onChange={setKey} clear={clearKey} onClear={setClearKey} />}
      </section>
      {info && <section>
        <h2>测试</h2>
        <div className="flex flex-col gap-2 sm:flex-row">
          <input className="input flex-1" aria-label="测试文本" value={sample} placeholder="测试连通性 ping" onChange={(e) => setSample(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void test(); } }} />
          <button type="button" className="btn-outline h-9" disabled={readOnly || testing} onClick={test}>{testing && <Spinner />}测试已保存的配置</button>
        </div>
        {result && <p role="status" className={cx("text-[13px]", result.ok ? "text-ok" : "text-danger")}>{testText(result)}{result.ok && <span className="text-muted"> · <span className="font-mono">{result.model}</span></span>}</p>}
      </section>}
      {info && !info.virtual && <DangerZone title="删除模型" busy={busy} onConfirm={remove} name={info.label}
        detail={info.active ? "这是正在使用的向量模型，删除后会自动换用其他可用模型。" : "删除后，此模型的配置和密钥将移除。"} />}
    </form>
  </EditorShell>;
}

function KindPicker({ value, onChange, hints }: { value: ModelKind; onChange: (k: ModelKind) => void; hints: Record<ModelKind, string> }) {
  return <div role="radiogroup" aria-label="运行方式" className="grid gap-2 sm:grid-cols-2">
    {(["local", "remote"] as const).map((kind) => {
      const on = kind === value;
      const Icon = KIND_ICON[kind];
      return <button key={kind} type="button" role="radio" aria-checked={on} onClick={() => onChange(kind)} className={cx("kind-option", on && "kind-option-on")}>
        <span className={cx("flex h-8 w-8 shrink-0 items-center justify-center rounded-md", on ? "bg-primary-soft text-primary" : "bg-hover text-muted")}><Icon className="h-4 w-4" /></span>
        <span className="min-w-0">
          <span className="block font-medium">{KIND_LABEL[kind]}{kind === "local" ? "运行" : "服务"}</span>
          <span className="block text-2xs text-muted">{hints[kind]}</span>
        </span>
      </button>;
    })}
  </div>;
}
