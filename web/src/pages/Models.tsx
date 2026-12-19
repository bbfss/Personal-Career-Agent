import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeft, ChevronDown, ChevronRight, Cpu, Globe, Plus, Server, X } from "lucide-react";
import {
  useClient, useConnections, useDeviceConn, useDeviceKey, useDeviceResources, useScopedOnlineConns, type AgentSummary, type DeviceConn, type DeviceKey,
  type ProposalSettings, type EmbeddingKind, type EmbeddingService, type EmbeddingSettings, type EmbeddingTest, type ModelKind, type ModelService,
  type ModelSettings, type ModelTest, type ResourceSpec,
} from "../core";
import { cx, DeviceBadge, Empty, errText, go, href, Modal, Popover, ReadOnlyBadge, Select, ServerTargetField, Spinner, Switch, toast } from "../ui";
import { kindSelectOptions, ModelFeedback } from "./Agents";
import { Field } from "./Inbox";

type Tab = "chat" | "embeddings" | "proposals";
type Tone = "ok" | "warn" | "off";

const NO_CONNS: DeviceConn[] = [];
const CHAT_MODELS_SPEC: ResourceSpec<{ models: ModelService[]; agents: AgentSummary[] }> = {
  stale: (e) => e.type === "agent" || e.type === "persona",
  load: async (conn) => {
    const [models, agents] = await Promise.all([conn.client.models(), conn.client.agents()]);
    return { models, agents };
  },
};
const EMBEDDING_MODELS_SPEC: ResourceSpec<{ items: EmbeddingService[]; agents: AgentSummary[] }> = {
  stale: (e) => e.type === "agent" || e.type === "persona",
  load: async (conn) => {
    const [items, agents] = await Promise.all([conn.client.embeddings(), conn.client.agents()]);
    return { items, agents };
  },
};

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
  const device = useDeviceKey();
  if (tab === "proposals") return <ProposalModel />;
  return tab === "chat"
    ? <ChatModels key={routeId ? `${device}:${routeId}` : "chat"} routeId={routeId} />
    : <EmbeddingModels key={routeId ? `${device}:${routeId}` : "embeddings"} routeId={routeId} />;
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
  return { device, conn, client, guard, readOnly };
}

const TAB_TITLE: Record<Tab, string> = { chat: "对话模型", embeddings: "向量模型", proposals: "学习模型" };
const TAB_TARGET_ID: Record<Tab, string> = {
  chat: "setting-models-chat",
  embeddings: "setting-models-embeddings",
  proposals: "setting-models-proposals",
};

function ModelsPage({ tab, readOnly: readOnlyProp, targetDevice, children }: {
  tab: Tab; readOnly?: boolean; targetDevice?: DeviceKey; children: ReactNode;
}) {
  const scope = useScope();
  const readOnly = readOnlyProp ?? scope.readOnly;
  const device = targetDevice ?? scope.device;
  return <div className="h-full overflow-y-auto bg-app">
    <div id={TAB_TARGET_ID[tab]} tabIndex={-1} className="page-content pt-6 outline-none sm:pt-8">
      <header className="page-heading mb-5">
        <h1 className="text-[20px] font-semibold tracking-tight">{TAB_TITLE[tab]}</h1>
        <div className="flex items-center gap-2">
          {readOnly ? <ReadOnlyBadge /> : tab !== "proposals" && <AddMenu tab={tab} device={device} />}
        </div>
      </header>
      {children}
    </div>
  </div>;
}

const ADD_HINT: Record<Exclude<Tab, "proposals">, Record<ModelKind, string>> = {
  chat: { local: "vLLM、Ollama 等本机或内网推理服务", remote: "DeepSeek、通义等 OpenAI 兼容 API" },
  embeddings: { local: "在本机推理，无需密钥", remote: "OpenAI 兼容的 /embeddings 接口" },
};

function AddMenu({ tab, device }: { tab: Exclude<Tab, "proposals">; device: DeviceKey }) {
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

function EmptyKinds({ page, title, readOnly: readOnlyProp, targetDevice }: {
  page: string; title: string; readOnly?: boolean; targetDevice?: DeviceKey;
}) {
  const scope = useScope();
  const readOnly = readOnlyProp ?? scope.readOnly;
  const device = targetDevice ?? scope.device;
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

function EditorShell({ back, backLabel, title, form, busy, error, readOnly: readOnlyProp, badge, children }: {
  back: string; backLabel: string; title: string; form: string; busy: boolean; error: string; readOnly?: boolean; badge?: ReactNode; children: ReactNode;
}) {
  const scope = useScope();
  const readOnly = readOnlyProp ?? scope.readOnly;
  return <div className="flex h-full min-h-0 flex-col">
    <header className="editor-bar">
      <a href={back} className="icon-btn" aria-label={backLabel}><ArrowLeft className="h-4 w-4" /></a>
      <h1 className="min-w-0 flex-1 truncate">{title}</h1>
      {badge}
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
  const { device, conn, readOnly: routeReadOnly } = useScope();
  const scopedConns = useScopedOnlineConns();
  const activeConns = useMemo(
    () => (scopedConns.some((c) => c.status.phase === "online") ? scopedConns : conn ? [conn] : scopedConns),
    [scopedConns, conn],
  );
  const resourceConns = useMemo(
    () => (routeId ? (conn ? [conn] : NO_CONNS) : activeConns),
    [routeId, conn, activeConns],
  );
  const isMulti = !routeId && activeConns.length > 1;
  const { sources, reload: reloadSources } = useDeviceResources(resourceConns, CHAT_MODELS_SPEC);
  const load = useCallback(() => {
    void reloadSources();
  }, [reloadSources]);

  const kind = newKind(routeId);
  const detailSource = routeId ? sources[0] : undefined;
  const model = routeId && !kind ? detailSource?.data?.models.find((m) => m.id === routeId) : undefined;
  const writableTargets = activeConns.filter((c) => c.canOperate);
  if (kind || model) {
    return (
      <ModelEditor
        key={routeId}
        model={model}
        kind={kind ?? "remote"}
        targets={writableTargets.length ? writableTargets : conn ? [conn] : []}
        onSave={load}
        onDelete={load}
      />
    );
  }

  type ScopedModel = { model: ModelService; users: number; conn?: DeviceConn; deviceKey: DeviceKey };
  const singleSource = !isMulti ? sources[0] : undefined;
  const items: ScopedModel[] | undefined =
    sources.some((s) => s.data !== null) || sources.every((s) => !s.loading)
      ? sources.flatMap((s) => {
        const list = s.data?.models ?? [];
        const ag = s.data?.agents ?? [];
        return list.map((m) => ({
          model: m,
          users: ag.filter((a) => a.model.provider === m.id).length,
          conn: s.conn,
          deviceKey: s.conn.key,
        }));
      })
      : undefined;

  const readOnly = activeConns.length ? writableTargets.length === 0 : routeReadOnly;
  const defaultTarget = writableTargets.find((c) => c.key === device)?.key ?? writableTargets[0]?.key ?? activeConns[0]?.key ?? device;
  const failedSources = isMulti ? sources.filter((s) => s.error) : [];
  const pendingSources = isMulti ? sources.filter((s) => s.loading) : [];
  const singleError = !isMulti ? (singleSource?.error ?? "") : "";

  return <ModelsPage tab="chat" readOnly={readOnly} targetDevice={defaultTarget}>
    {failedSources.length > 0 && (
      <div className="mb-4 flex flex-col gap-2">
        {failedSources.map((s) => (
          <p key={s.conn.key} role="alert" className="flex flex-wrap items-center gap-2 text-2xs text-danger">
            <span>{s.conn.name}：{s.error}</span>
            <button type="button" className="btn-outline h-7 px-2 text-2xs" onClick={() => void reloadSources(s.conn)}>重试</button>
          </p>
        ))}
      </div>
    )}
    <LoadState error={singleError} retry={load} loading={routeId ? !!detailSource?.loading : !items}>
      {routeId ? <Empty icon={<Server />} title="未找到模型服务"><a className="btn-outline" href={href("models", undefined, device)}>返回模型服务</a></Empty>
        : !items?.length ? (
          pendingSources.length > 0 ? (
            <div className="flex items-center justify-center gap-2 py-10 text-[13px] text-muted" role="status">
              <Spinner className="h-4 w-4" />
              <span>正在同步 {pendingSources.map((s) => s.conn.name).join("、")}…</span>
            </div>
          ) : (
            <EmptyKinds page="models" title="还没有对话模型" readOnly={readOnly} targetDevice={defaultTarget} />
          )
        )
        : <>
          {pendingSources.length > 0 && (
            <p className="mb-4 flex items-center gap-1.5 text-2xs text-muted" role="status">
              <Spinner className="h-3 w-3" />
              <span>正在同步 {pendingSources.map((s) => s.conn.name).join("、")}…</span>
            </p>
          )}
          {(["local", "remote"] as const).map((k) => {
            const list = items.filter((item) => item.model.kind === k);
            return list.length > 0 && <KindGroup key={k} kind={k} count={list.length}>
              <ul className="row-list border-t">{list.map((item) => (
                <ModelRow
                  key={`${item.deviceKey}:${item.model.id}`}
                  model={item.model}
                  users={item.users}
                  targetConn={item.conn}
                  showDevice={isMulti}
                />
              ))}</ul>
            </KindGroup>;
          })}
        </>}
    </LoadState>
  </ModelsPage>;
}

function ModelRow({ model, users, targetConn, showDevice }: {
  model: ModelService; users: number; targetConn?: DeviceConn; showDevice?: boolean;
}) {
  const scope = useScope();
  const device = targetConn?.key ?? scope.device;
  const client = targetConn?.client ?? scope.client;
  const readOnly = targetConn ? targetConn.status.phase === "online" && !targetConn.scopes.includes("operate") : scope.readOnly;
  const [result, setResult] = useState<ModelTest>();
  const [testing, setTesting] = useState(false);
  const [tone, label] = modelTone(model);
  return <li className="row-item">
    <div className="flex items-center gap-3">
      <a href={href("models", model.id, device)} className="row-link">
        <StatusDot tone={tone} label={label} />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="truncate font-medium">{model.label}</span>
            {showDevice && targetConn && <DeviceBadge name={targetConn.name} platform={targetConn.platform} className="max-w-[160px]" />}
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

function ModelEditor({ model, kind, targets, onSave, onDelete }: {
  model?: ModelService; kind: ModelKind; targets: readonly DeviceConn[]; onSave: () => void; onDelete: () => void;
}) {
  const { device, conn, client, readOnly } = useScope();
  const multiServer = useConnections().filter((c) => c.enabled && c.status.phase === "online").length > 1;
  const [targetKey, setTargetKey] = useState<DeviceKey>(() =>
    targets.find((c) => c.key === device)?.key ?? targets.find((c) => c.isLocal)?.key ?? targets[0]?.key ?? device,
  );
  const targetConn = model ? conn : targets.find((c) => c.key === targetKey) ?? targets[0] ?? conn;
  const effectiveDevice = targetConn?.key ?? device;
  const effectiveClient = targetConn?.client ?? client;
  const effectiveReadOnly = model
    ? readOnly
    : targetConn ? targetConn.status.phase === "online" && !targetConn.scopes.includes("operate") : readOnly;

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
    if (busy || effectiveReadOnly) return;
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
      const res = info ? await effectiveClient.patchModel(info.id, fields) : await effectiveClient.createModel(fields);
      setKey("");
      setClearKey(false);
      setInfo(res);
      setDraft(res);
      setEnabled(res.enabled ?? true);
      onSave();
      if (!model) go("models", res.id, effectiveDevice);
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
      await effectiveClient.deleteModel(info.id);
      onDelete();
      go("models", undefined, effectiveDevice);
      toast("模型服务已删除", "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const local = draft.kind === "local";
  return <EditorShell
    back={href("models", undefined, device)}
    backLabel="返回模型服务"
    title={info?.label || `添加${KIND_LABEL[draft.kind]}模型`}
    form="model-form"
    busy={busy}
    error={error}
    readOnly={effectiveReadOnly}
    badge={info && multiServer && conn ? <DeviceBadge name={conn.name} platform={conn.platform} /> : undefined}
  >
    <form id="model-form" className="page-content settings-form" onSubmit={save}>
      {!info && targets.length > 1 && (
        <section>
          <ServerTargetField targets={targets} value={effectiveDevice} onChange={setTargetKey} disabled={busy} />
        </section>
      )}
      <section>
        <div className="flex items-center justify-between gap-3"><h2>运行方式</h2><label className="flex items-center gap-2 text-muted">
          启用<Switch disabled={effectiveReadOnly} checked={enabled} onChange={setEnabled} label="启用模型服务" />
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

// ---------------------------------------------------------------- 学习模型

type ProposalDraft = { provider: string; model: string; temperature: string };
const proposalDraft = (s: ProposalSettings): ProposalDraft => ({ provider: s.provider ?? "", model: s.model ?? "", temperature: String(s.temperature) });

function ProposalModel() {
  const { conn } = useScope();
  const scopedConns = useScopedOnlineConns();
  const targets = scopedConns.length ? scopedConns : conn ? [conn] : [];
  const isMulti = targets.length > 1;
  return <ModelsPage tab="proposals" readOnly={isMulti ? !targets.some((c) => c.canOperate) : undefined}>
    <div className={cx("flex flex-col", isMulti && "gap-6")}>
      {targets.map((c) => (
        <ProposalServerCard key={`${c.key}:${c.generation}`} conn={c} showDevice={isMulti} />
      ))}
    </div>
  </ModelsPage>;
}

function ProposalServerCard({ conn, showDevice }: { conn: DeviceConn; showDevice: boolean }) {
  const client = conn.client;
  const readOnly = conn.status.phase === "online" && !conn.scopes.includes("operate");
  const genRef = useRef(conn.generation);
  genRef.current = conn.generation;
  const [models, setModels] = useState<ModelService[]>();
  const [saved, setSaved] = useState<ProposalSettings>();
  const [draft, setDraft] = useState<ProposalDraft>({ provider: "", model: "", temperature: "0.2" });
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ModelTest>();
  const load = useCallback(() => {
    setLoadError("");
    const gen = conn.generation;
    Promise.all([client.models(), client.proposalSettings()])
      .then(([m, s]) => { if (genRef.current === gen) { setModels(m); setSaved(s); setDraft(proposalDraft(s)); } })
      .catch((e) => { if (genRef.current === gen) setLoadError(errText(e)); });
  }, [client, conn.generation]);
  useEffect(load, [load]);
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
      toast("学习模型已保存", "ok");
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
  const listId = `proposal-models-${conn.key}`;

  return <div className={cx(showDevice && "rounded-xl border border-line bg-panel p-4")}>
    {showDevice && (
      <div className="mb-3 flex items-center justify-between gap-2 border-b border-line pb-2.5">
        <DeviceBadge name={conn.name} platform={conn.platform} />
        {readOnly && <ReadOnlyBadge />}
      </div>
    )}
    <LoadState error={loadError} retry={load} loading={!saved || !models}>
      <form className="settings-form" onSubmit={save} aria-label={showDevice ? `学习模型（${conn.name}）` : "学习模型"}>
        <section>
          <p className="text-[13px] text-muted">学习和回放时使用，复用已启用的对话模型服务。</p>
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
              <input className="input font-mono" name="model" list={listId} autoComplete="off" spellCheck={false} value={draft.model}
                placeholder={service?.model || "服务默认模型"} onChange={(e) => set("model", e.target.value)} />
              <datalist id={listId}>{service?.model && <option value={service.model} />}</datalist>
            </Field>
            <div id="setting-proposal-temperature" tabIndex={-1} className="scroll-mt-6 outline-none">
              <Field label="采样温度">
                <input className="input tabular-nums" name="temperature" type="number" min={0} max={2} step={0.1} inputMode="decimal" value={draft.temperature}
                  placeholder="0.2" aria-invalid={tempInvalid || undefined} onChange={(e) => set("temperature", e.target.value)} />
              </Field>
            </div>
          </div>
          {tempInvalid && <p role="alert" className="text-2xs text-danger">采样温度需在 0–2 之间</p>}
          {saved && !saved.effective.usable && <p role="alert" className="rounded-md bg-warn-soft px-3 py-2 text-[13px] text-warn">没有可用的对话模型，无法学习和回放。先在「对话模型」中启用一个服务。</p>}
          {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" className="btn-primary" disabled={readOnly || busy || !dirty || tempInvalid}>{busy && <Spinner />}保存</button>
            <button type="button" className="btn-outline" disabled={readOnly || !service || testing} onClick={test}>{testing && <Spinner />}测试连接</button>
            <ModelFeedback result={result} />
          </div>
        </section>
      </form>
    </LoadState>
  </div>;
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
  const { device, conn, client, readOnly: routeReadOnly } = useScope();
  const scopedConns = useScopedOnlineConns();
  const activeConns = useMemo(
    () => (scopedConns.some((c) => c.status.phase === "online") ? scopedConns : conn ? [conn] : scopedConns),
    [scopedConns, conn],
  );
  const resourceConns = useMemo(
    () => (routeId ? (conn ? [conn] : NO_CONNS) : activeConns),
    [routeId, conn, activeConns],
  );
  const isMulti = !routeId && activeConns.length > 1;
  const { sources, reload: reloadSources, update: updateSource } = useDeviceResources(resourceConns, EMBEDDING_MODELS_SPEC);
  const [switching, setSwitching] = useState<string>();
  const load = useCallback(() => {
    void reloadSources();
  }, [reloadSources]);

  const preset = newKind(routeId);
  const detailSource = routeId ? sources[0] : undefined;
  const item = routeId && !preset ? detailSource?.data?.items.find((e) => e.id === routeId) : undefined;
  const writableTargets = activeConns.filter((c) => c.canOperate);
  if (preset || item) {
    return (
      <EmbeddingEditor
        key={routeId}
        item={item}
        preset={preset ?? "remote"}
        targets={writableTargets.length ? writableTargets : conn ? [conn] : []}
        onSave={load}
        onDelete={load}
      />
    );
  }

  type ScopedEmbedding = { item: EmbeddingService; users: number; conn?: DeviceConn; deviceKey: DeviceKey };
  const singleSource = !isMulti ? sources[0] : undefined;
  const scopedItems: ScopedEmbedding[] | undefined =
    sources.some((s) => s.data !== null) || sources.every((s) => !s.loading)
      ? sources.flatMap((s) => {
        const list = s.data?.items ?? [];
        const ag = s.data?.agents ?? [];
        return list.map((e) => ({
          item: e,
          users: ag.filter((a) => a.model.embedding === e.id).length,
          conn: s.conn,
          deviceKey: s.conn.key,
        }));
      })
      : undefined;

  const activate = async (entry: ScopedEmbedding) => {
    const entryConn = entry.conn ?? conn;
    const entryClient = entryConn?.client ?? client;
    const entryReadOnly = entryConn ? entryConn.status.phase === "online" && !entryConn.scopes.includes("operate") : routeReadOnly;
    if (entryReadOnly || entry.item.active || switching) return;
    const switchKey = `${entry.deviceKey}:${entry.item.id}`;
    setSwitching(switchKey);
    try {
      await entryClient.activateEmbedding(entry.item.id);
      if (entryConn) {
        updateSource(entryConn, (prev) => ({
          ...prev,
          items: prev.items.map((x) => ({ ...x, active: x.id === entry.item.id })),
        }));
        await reloadSources(entryConn);
      }
      toast(`默认向量模型已切换为「${entry.item.label}」`, "ok");
    } catch (err) {
      toast(errText(err), "error");
    } finally {
      setSwitching(undefined);
    }
  };

  const readOnly = activeConns.length ? writableTargets.length === 0 : routeReadOnly;
  const defaultTarget = writableTargets.find((c) => c.key === device)?.key ?? writableTargets[0]?.key ?? activeConns[0]?.key ?? device;
  const failedSources = isMulti ? sources.filter((s) => s.error) : [];
  const pendingSources = isMulti ? sources.filter((s) => s.loading) : [];
  const singleError = !isMulti ? (singleSource?.error ?? "") : "";
  const active = !isMulti ? singleSource?.data?.items.find((e) => e.active) : undefined;

  return <ModelsPage tab="embeddings" readOnly={readOnly} targetDevice={defaultTarget}>
    {failedSources.length > 0 && (
      <div className="mb-4 flex flex-col gap-2">
        {failedSources.map((s) => (
          <p key={s.conn.key} role="alert" className="flex flex-wrap items-center gap-2 text-2xs text-danger">
            <span>{s.conn.name}：{s.error}</span>
            <button type="button" className="btn-outline h-7 px-2 text-2xs" onClick={() => void reloadSources(s.conn)}>重试</button>
          </p>
        ))}
      </div>
    )}
    <LoadState error={singleError} retry={load} loading={routeId ? !!detailSource?.loading : !scopedItems}>
      {routeId ? <Empty title="未找到向量模型"><a className="btn-outline" href={href("embeddings", undefined, device)}>返回向量模型</a></Empty>
        : !scopedItems?.length ? (
          pendingSources.length > 0 ? (
            <div className="flex items-center justify-center gap-2 py-10 text-[13px] text-muted" role="status">
              <Spinner className="h-4 w-4" />
              <span>正在同步 {pendingSources.map((s) => s.conn.name).join("、")}…</span>
            </div>
          ) : (
            <EmptyKinds page="embeddings" title="还没有向量模型" readOnly={readOnly} targetDevice={defaultTarget} />
          )
        )
        : <>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 text-[13px] text-muted">
            <p>
              {isMulti
                ? "每台服务端各自维护一个默认向量模型。"
                : active
                  ? <>未单独指定向量模型的员工使用 <span className="font-medium text-fg">{active.label}</span>。</>
                  : "选择一个默认向量模型。"}
            </p>
            {pendingSources.length > 0 && (
              <span className="inline-flex items-center gap-1.5 text-2xs text-muted" role="status">
                <Spinner className="h-3 w-3" />
                正在同步 {pendingSources.map((s) => s.conn.name).join("、")}…
              </span>
            )}
          </div>
          <div role="radiogroup" aria-label="默认向量模型">
            {(["local", "remote"] as const).map((k) => {
              const list = scopedItems.filter((entry) => entry.item.kind === k);
              return list.length > 0 && <KindGroup key={k} kind={k} count={list.length}>
                <div className="choice-list">{list.map((entry) => (
                  <EmbeddingRow
                    key={`${entry.deviceKey}:${entry.item.id}`}
                    item={entry.item}
                    users={entry.users}
                    targetConn={entry.conn}
                    showDevice={isMulti}
                    switching={switching === `${entry.deviceKey}:${entry.item.id}`}
                    onActivate={() => activate(entry)}
                  />
                ))}</div>
              </KindGroup>;
            })}
          </div>
        </>}
    </LoadState>
  </ModelsPage>;
}

function EmbeddingRow({ item, users, targetConn, showDevice, switching, onActivate }: {
  item: EmbeddingService; users: number; targetConn?: DeviceConn; showDevice?: boolean; switching: boolean; onActivate: () => void;
}) {
  const scope = useScope();
  const device = targetConn?.key ?? scope.device;
  const client = targetConn?.client ?? scope.client;
  const readOnly = targetConn ? targetConn.status.phase === "online" && !targetConn.scopes.includes("operate") : scope.readOnly;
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
          <span className="flex flex-wrap items-center gap-2">
            <span className="truncate font-medium">{item.label}</span>
            {showDevice && targetConn && <DeviceBadge name={targetConn.name} platform={targetConn.platform} className="max-w-[160px]" />}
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

function EmbeddingEditor({ item, preset, targets, onSave, onDelete }: {
  item?: EmbeddingService; preset: EmbeddingKind; targets: readonly DeviceConn[]; onSave: () => void; onDelete: () => void;
}) {
  const { device, conn, client, readOnly } = useScope();
  const multiServer = useConnections().filter((c) => c.enabled && c.status.phase === "online").length > 1;
  const [targetKey, setTargetKey] = useState<DeviceKey>(() =>
    targets.find((c) => c.key === device)?.key ?? targets.find((c) => c.isLocal)?.key ?? targets[0]?.key ?? device,
  );
  const targetConn = item ? conn : targets.find((c) => c.key === targetKey) ?? targets[0] ?? conn;
  const effectiveDevice = targetConn?.key ?? device;
  const effectiveClient = targetConn?.client ?? client;
  const effectiveReadOnly = item
    ? readOnly
    : targetConn ? targetConn.status.phase === "online" && !targetConn.scopes.includes("operate") : readOnly;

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
    if (busy || effectiveReadOnly) return;
    setBusy(true);
    setError("");
    const fields = {
      label: draft.label.trim() || draft.model.trim(), kind: draft.kind, backend: draft.backend, model: draft.model.trim(),
      base_url: local ? "" : draft.base_url.trim(), dimensions: local ? null : draft.dimensions, enabled: draft.enabled,
      ...(local ? {} : clearKey ? { api_key: "" } : key ? { api_key: key } : {}),
    };
    try {
      const res = info ? await effectiveClient.patchEmbedding(info.id, fields) : await effectiveClient.createEmbedding(fields);
      setInfo(res);
      setDraft(res);
      setKey("");
      setClearKey(false);
      onSave();
      if (!item) go("embeddings", res.id, effectiveDevice);
      toast("向量模型已保存", "ok");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const test = async () => {
    if (!info || effectiveReadOnly) return;
    setTesting(true);
    try { setResult(await effectiveClient.testEmbedding(info.id, sample.trim() || undefined)); }
    catch (e) { setResult({ ok: false, latency_ms: 0, model: "", backend: "", dimensions: null, error: errText(e) }); }
    finally { setTesting(false); }
  };
  const remove = async () => {
    if (!info) return;
    setBusy(true);
    try {
      await effectiveClient.deleteEmbedding(info.id);
      onDelete();
      go("embeddings", undefined, effectiveDevice);
      toast("向量模型已删除", "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };

  return <EditorShell
    back={href("embeddings", undefined, device)}
    backLabel="返回向量模型"
    title={info?.label || `添加${KIND_LABEL[draft.kind]}向量模型`}
    form="embedding-form"
    busy={busy}
    error={error}
    readOnly={effectiveReadOnly}
    badge={info && multiServer && conn ? <DeviceBadge name={conn.name} platform={conn.platform} /> : undefined}
  >
    <form id="embedding-form" className="page-content settings-form" onSubmit={save}>
      {!info && targets.length > 1 && (
        <section>
          <ServerTargetField targets={targets} value={effectiveDevice} onChange={setTargetKey} disabled={busy} />
        </section>
      )}
      <section>
        <div className="flex items-center justify-between gap-3">
          <h2>运行方式</h2>
          <label className="flex items-center gap-2 text-muted">启用<Switch disabled={effectiveReadOnly} checked={draft.enabled} onChange={(v) => set("enabled", v)} label="启用向量模型" /></label>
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
