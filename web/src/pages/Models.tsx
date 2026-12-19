import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, Cpu, Globe, Plus, Server, X } from "lucide-react";
import {
  useClient, useConnections, useDeviceConn, useDeviceKey, useDeviceResources, useScopedOnlineConns, type AgentSummary, type DeviceConn, type DeviceKey,
  type ProposalSettings, type EmbeddingKind, type EmbeddingService, type EmbeddingSettings, type EmbeddingTest, type ModelKind, type ModelService,
  type ModelSettings, type ModelTest, type ResourceSpec,
} from "../core";
import { cx, DeviceBadge, Empty, errText, go, href, Modal, Popover, ReadOnlyBadge, Select, ServerTargetField, Spinner, Switch, toast } from "../ui";
import { SettingsRow, SettingsSection } from "../components/SettingsModal";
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

/** 与「通用」「外观」「环境与账号」共用的设置页外框：760px 单列、分组卡片，标题交给弹窗面包屑 */
function ModelsPage({ tab, readOnly: readOnlyProp, targetDevice, summary, showAdd = true, children }: {
  tab: Tab; readOnly?: boolean; targetDevice?: DeviceKey; summary?: ReactNode; showAdd?: boolean; children: ReactNode;
}) {
  const scope = useScope();
  const readOnly = readOnlyProp ?? scope.readOnly;
  const device = targetDevice ?? scope.device;
  const action = tab === "proposals" ? null : readOnly ? <ReadOnlyBadge /> : showAdd ? <AddMenu tab={tab} device={device} /> : null;
  return <div className="h-full overflow-y-auto bg-app">
    <div id={TAB_TARGET_ID[tab]} tabIndex={-1} className="mx-auto flex w-full max-w-[760px] flex-col gap-6 px-5 pb-12 pt-6 outline-none sm:px-8 sm:pt-7">
      <h1 className="sr-only">{TAB_TITLE[tab]}</h1>
      {(summary || action) && (
        <div className="-mb-1 flex min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted">{summary}</div>
          {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
        </div>
      )}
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
    <button type="button" className="btn-primary h-7 gap-1 pl-2 pr-2.5" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
      <Plus className="h-3.5 w-3.5" strokeWidth={2.2} />添加模型<ChevronDown className="h-3 w-3 opacity-70" />
    </button>
    <Popover open={open} onClose={() => setOpen(false)} className="right-0 top-9 w-72">
      {(["local", "remote"] as const).map((kind) => {
        const Icon = KIND_ICON[kind];
        return <a key={kind} role="menuitem" tabIndex={-1} href={href(page, `new-${kind}`, device)} onClick={() => setOpen(false)}
          className="flex items-center gap-3 rounded-md px-2 py-2 hover:bg-hover focus:bg-hover focus:outline-none">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-line/70 bg-sunken text-muted"><Icon className="h-3.5 w-3.5" strokeWidth={1.8} /></span>
          <span className="min-w-0">
            <span className="block text-[13px] font-medium leading-5 text-fg">{KIND_LABEL[kind]}模型</span>
            <span className="block truncate text-2xs leading-4 text-muted">{ADD_HINT[tab][kind]}</span>
          </span>
        </a>;
      })}
    </Popover>
  </div>;
}

function CountPill({ n }: { n: number }) {
  return <span className="rounded-md bg-sunken px-1.5 py-px text-[11px] font-medium tabular-nums leading-4 text-muted">{n}</span>;
}

function Chip({ children, tone }: { children: ReactNode; tone?: "primary" }) {
  return <span className={cx(
    "inline-flex h-[18px] shrink-0 items-center rounded px-1.5 text-[11px] font-medium leading-none",
    tone === "primary" ? "bg-primary-soft text-primary" : "border border-line/80 text-muted",
  )}>{children}</span>;
}

/** 本地 / 远程分组：与设置弹窗其他页同款卡片 */
function KindSection({ kind, count, children }: { kind: ModelKind; count: number; children: ReactNode }) {
  return <SettingsSection title={`${KIND_LABEL[kind]}模型`} titleAction={<CountPill n={count} />}>
    <ul className="divide-y divide-line/55 overflow-hidden rounded-[11px]">{children}</ul>
  </SettingsSection>;
}

function EmptyKinds({ page, title, readOnly: readOnlyProp, targetDevice }: {
  page: string; title: string; readOnly?: boolean; targetDevice?: DeviceKey;
}) {
  const scope = useScope();
  const readOnly = readOnlyProp ?? scope.readOnly;
  const device = targetDevice ?? scope.device;
  return <div className="flex flex-col items-center rounded-xl border border-line/70 bg-panel px-6 py-10 text-center shadow-[0_1px_2px_rgb(0_0_0/0.03)]">
    <span className="flex h-9 w-9 items-center justify-center rounded-lg border border-line/70 bg-sunken text-muted"><Server className="h-4 w-4" strokeWidth={1.8} aria-hidden /></span>
    <p className="mt-3 text-[13.5px] font-medium text-fg">{title}</p>
    {!readOnly && <div className="mt-4 flex flex-wrap justify-center gap-2">
      <a className="btn-outline" href={href(page, "new-local", device)}><Cpu className="h-3.5 w-3.5" />添加本地模型</a>
      <a className="btn-outline" href={href(page, "new-remote", device)}><Globe className="h-3.5 w-3.5" />添加远程模型</a>
    </div>}
  </div>;
}

function StatusDot({ tone, label }: { tone: Tone; label: string }) {
  return <span role="img" aria-label={label} title={label}
    className={cx("h-2 w-2 shrink-0 rounded-full", tone === "ok" ? "bg-ok" : tone === "warn" ? "bg-warn" : "bg-faint/50")} />;
}

function Syncing({ names }: { names: string[] }) {
  return <span role="status" className="inline-flex items-center gap-1.5 text-2xs text-muted">
    <Spinner className="h-3 w-3" />正在同步 {names.join("、")}…
  </span>;
}

function SourceErrors({ failures, onRetry }: { failures: { conn: DeviceConn; error: string | null }[]; onRetry: (conn: DeviceConn) => void }) {
  if (!failures.length) return null;
  return <div className="flex flex-col gap-2">
    {failures.map((s) => (
      <p key={s.conn.key} role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-danger-soft px-3 py-2 text-2xs text-danger">
        <span className="min-w-0 flex-1"><span className="font-medium">{s.conn.name}</span>：{s.error}</span>
        <button type="button" className="text-action text-danger hover:text-danger" onClick={() => onRetry(s.conn)}>重试</button>
      </p>
    ))}
  </div>;
}

function LoadState({ error, retry, loading, children }: { error: string; retry: () => void; loading: boolean; children: ReactNode }) {
  if (error) return <p role="alert" className="flex flex-wrap items-center gap-3 rounded-lg bg-danger-soft px-3 py-2.5 text-[13px] text-danger">
    <span className="min-w-0 flex-1">{error}</span><button className="btn-outline h-7" onClick={retry}>重试</button>
  </p>;
  if (loading) return <div className="flex justify-center py-12 text-muted"><Spinner /></div>;
  return <>{children}</>;
}

/** 子页面顶栏：吸附在内容列顶部，与弹窗 48px 面包屑栏对齐但不另起整宽工具条 */
function EditorShell({ back, backText, backLabel, title, form, busy, error, readOnly: readOnlyProp, badge, children }: {
  back: string; backText: string; backLabel: string; title: string; form: string; busy: boolean; error: string; readOnly?: boolean; badge?: ReactNode; children: ReactNode;
}) {
  const scope = useScope();
  const readOnly = readOnlyProp ?? scope.readOnly;
  return <div className="h-full overflow-y-auto bg-app">
    <header className="sticky top-0 z-20 bg-app/85 backdrop-blur-md">
      <div className="mx-auto flex h-12 w-full max-w-[760px] items-center gap-2 px-5 sm:px-8">
        <a href={back} aria-label={backLabel}
          className="-ml-2 inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md pl-1 pr-2 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg">
          <ChevronLeft className="h-4 w-4" aria-hidden />{backText}
        </a>
        <span aria-hidden className="h-4 w-px shrink-0 bg-line" />
        <h1 className="min-w-0 truncate pl-1 text-[14px] font-semibold tracking-[-0.01em] text-fg">{title}</h1>
        {badge}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {readOnly && <ReadOnlyBadge />}
          <button form={form} className="btn-primary h-7 px-3" disabled={readOnly || busy}>{busy && <Spinner />}保存</button>
        </div>
      </div>
    </header>
    <div className="mx-auto flex w-full max-w-[760px] flex-col gap-6 px-5 pb-12 pt-3 sm:px-8">
      {error && <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-[13px] text-danger">{error}</p>}
      {children}
    </div>
  </div>;
}

function DangerZone({ title, busy, onConfirm, name, detail }: { title: string; busy: boolean; onConfirm: () => Promise<void>; name: string; detail: string }) {
  const { readOnly } = useScope();
  const [open, setOpen] = useState(false);
  if (readOnly) return null;
  return <>
    <SettingsSection title="危险操作">
      <SettingsRow title={title} description={detail}
        control={<button type="button" className="btn-outline h-7 text-danger" disabled={busy} onClick={() => setOpen(true)}>删除</button>} />
    </SettingsSection>
    <Modal open={open} onClose={() => !busy && setOpen(false)} title={`删除「${name}」？`}>
      <p className="text-muted">{detail}</p>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={() => setOpen(false)} disabled={busy}>取消</button>
        <button type="button" className="btn-danger" disabled={busy} onClick={() => onConfirm().finally(() => setOpen(false))}>{busy && <Spinner />}确认删除</button>
      </div>
    </Modal>
  </>;
}

/** 运行方式：紧凑分段切换，提示文字随当前选项显示在行说明里 */
function KindPicker({ value, onChange }: { value: ModelKind; onChange: (k: ModelKind) => void }) {
  return <div role="radiogroup" aria-label="运行方式" className="seg">
    {(["local", "remote"] as const).map((kind) => {
      const on = kind === value;
      const Icon = KIND_ICON[kind];
      return <button key={kind} type="button" role="radio" aria-checked={on} onClick={() => onChange(kind)}
        className={cx("seg-item h-7 gap-1.5 px-2.5 text-[13px]", on && "seg-on")}>
        <Icon className="h-3.5 w-3.5 shrink-0 opacity-80" strokeWidth={1.8} aria-hidden />
        {KIND_LABEL[kind]}{kind === "local" ? "运行" : "服务"}
      </button>;
    })}
  </div>;
}

function KeyField({ source, value, onChange, clear, onClear, optional }: {
  source?: "secrets" | "env" | "none"; value: string; onChange: (v: string) => void; clear: boolean; onClear: (v: boolean) => void; optional?: boolean;
}) {
  return <div className="flex flex-col gap-2 sm:col-span-2">
    <Field label={`API Key${optional ? "（可选）" : ""} · ${SOURCE[source ?? "none"]}`}>
      <input className="input" type="password" name="api_key" autoComplete="new-password" disabled={clear} value={value}
        placeholder={source && source !== "none" ? "留空则保持不变" : undefined} onChange={(e) => onChange(e.target.value)} />
    </Field>
    {source === "secrets" && <label className="check-row text-muted"><input type="checkbox" checked={clear} onChange={(e) => { onClear(e.target.checked); if (e.target.checked) onChange(""); }} />保存时清除已写入的密钥</label>}
  </div>;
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
  const pendingNames = pendingSources.map((s) => s.conn.name);
  const hasItems = !routeId && !!items?.length;
  const showingEmpty = !routeId && !!items && !items.length && !pendingSources.length && !singleError;

  const summary = hasItems ? <>
    <span className="tabular-nums">{items?.length} 个模型{isMulti && ` · ${activeConns.length} 台设备`}</span>
    {pendingNames.length > 0 && <Syncing names={pendingNames} />}
  </> : undefined;

  return <ModelsPage tab="chat" readOnly={readOnly} targetDevice={defaultTarget} summary={summary} showAdd={!showingEmpty}>
    <SourceErrors failures={failedSources} onRetry={(c) => void reloadSources(c)} />
    <LoadState error={singleError} retry={load} loading={routeId ? !!detailSource?.loading : !items}>
      {routeId ? <Empty icon={<Server />} title="未找到模型服务"><a className="btn-outline" href={href("models", undefined, device)}>返回对话模型</a></Empty>
        : !items?.length ? (
          pendingSources.length > 0 ? (
            <div className="flex justify-center py-12"><Syncing names={pendingNames} /></div>
          ) : (
            <EmptyKinds page="models" title="还没有对话模型" readOnly={readOnly} targetDevice={defaultTarget} />
          )
        )
        : <>
          {(["local", "remote"] as const).map((k) => {
            const list = items.filter((item) => item.model.kind === k);
            return list.length > 0 && <KindSection key={k} kind={k} count={list.length}>
              {list.map((item) => (
                <ModelRow
                  key={`${item.deviceKey}:${item.model.id}`}
                  model={item.model}
                  users={item.users}
                  targetConn={item.conn}
                  showDevice={isMulti}
                />
              ))}
            </KindSection>;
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
  const off = model.enabled === false;
  return <li>
    <div className="relative flex items-center gap-3 px-4 py-2.5 transition-colors duration-100 hover:bg-hover/50">
      {/* 整行可点进入编辑；测试按钮浮在链接覆盖层之上 */}
      <a href={href("models", model.id, device)}
        className="flex min-w-0 flex-1 items-center gap-3 outline-none after:absolute after:inset-0 after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-primary/40">
        <StatusDot tone={tone} label={label} />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className={cx("truncate text-[13.5px] font-medium leading-5", off ? "text-muted" : "text-fg")}>{model.label}</span>
            {model.service_tier && <Chip>{model.service_tier === "priority" ? "Fast" : model.service_tier}</Chip>}
            {model.supports_lora && <Chip>LoRA</Chip>}
            {off && <Chip>已停用</Chip>}
            {showDevice && targetConn && <DeviceBadge name={targetConn.name} platform={targetConn.platform} className="ml-0.5 max-w-[160px]" />}
          </span>
          <span className="mt-0.5 block truncate text-2xs leading-4 text-muted">
            <span className="font-mono tabular-nums">{model.model || "未设置默认模型"}</span>{model.base_url && <span className="text-faint"> · {host(model.base_url)}</span>}
          </span>
        </span>
      </a>
      <span className="hidden shrink-0 text-2xs tabular-nums text-faint sm:inline">{users ? `${users} 位员工` : "未使用"}</span>
      <button type="button" className="btn-ghost relative z-10 h-7 px-2 text-2xs" disabled={readOnly || testing} onClick={async () => {
        setTesting(true);
        try { setResult(await client.testModel(model.id)); }
        catch (e) { setResult({ ok: false, latency_ms: 0, model: "", error: errText(e) }); }
        finally { setTesting(false); }
      }}>{testing && <Spinner />}测试<span className="sr-only"> {model.label}</span></button>
      <ChevronRight className="-ml-1 h-4 w-4 shrink-0 text-faint" aria-hidden />
    </div>
    {result && <div className="-mt-1 px-4 pb-2.5 pl-9"><ModelFeedback result={result} /></div>}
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
    backText="对话模型"
    backLabel="返回对话模型"
    title={info?.label || `添加${KIND_LABEL[draft.kind]}模型`}
    form="model-form"
    busy={busy}
    error={error}
    readOnly={effectiveReadOnly}
    badge={info && multiServer && conn ? <DeviceBadge name={conn.name} platform={conn.platform} /> : undefined}
  >
    <form id="model-form" className="flex flex-col gap-6" onSubmit={save}>
      <SettingsSection title="运行方式">
        {!info && targets.length > 1 && (
          <div className="px-4 py-3.5">
            <ServerTargetField targets={targets} value={effectiveDevice} onChange={setTargetKey} disabled={busy} />
          </div>
        )}
        <SettingsRow title="运行位置" description={ADD_HINT.chat[draft.kind]} control={<KindPicker value={draft.kind} onChange={(k) => set("kind", k)} />} />
        <SettingsRow title="启用" control={<Switch disabled={effectiveReadOnly} checked={enabled} onChange={setEnabled} label="启用模型服务" />} />
      </SettingsSection>

      <SettingsSection title="连接配置">
        <div className="grid gap-4 p-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <Field label="名称" required><input className="input" name="label" required autoComplete="off" value={draft.label}
              placeholder={local ? "例如：本地 Qwen3-8B" : "例如：DeepSeek"} onChange={(e) => set("label", e.target.value)} /></Field>
          </div>
          <div className="sm:col-span-2">
            <Field label="服务地址" required={enabled}><input className="input font-mono" name="base_url" type="url" required={enabled} autoComplete="off" spellCheck={false}
              placeholder={local ? "http://127.0.0.1:8000/v1" : "https://api.deepseek.com/v1"} value={draft.base_url} onChange={(e) => set("base_url", e.target.value)} /></Field>
          </div>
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
        </div>
      </SettingsSection>

      <SettingsSection title="LoRA 适配器">
        <SettingsRow title="支持 LoRA" control={<Switch label="支持 LoRA" checked={draft.supports_lora} onChange={(v) => set("supports_lora", v)} />} />
        {draft.supports_lora && <div className="flex flex-col gap-3 px-4 py-3.5">
          {draft.loras.map((lora, i) => <div className="grid grid-cols-[1fr_1fr_auto] items-end gap-2" key={i}>
            <Field label="名称" required><input className="input font-mono" name={`lora-name-${i}`} required value={lora.name} onChange={(e) => changeLora(i, { name: e.target.value })} /></Field>
            <Field label="显示名称"><input className="input" name={`lora-label-${i}`} value={lora.label} onChange={(e) => changeLora(i, { label: e.target.value })} /></Field>
            <button type="button" className="icon-btn h-9 w-9" aria-label={`移除 LoRA ${i + 1}`} onClick={() => set("loras", draft.loras.filter((_, index) => index !== i))}><X className="h-4 w-4" /></button>
          </div>)}
          <button type="button" className="btn-outline h-7 self-start" onClick={() => set("loras", [...draft.loras, { name: "", label: "" }])}><Plus className="h-3.5 w-3.5" />添加 LoRA</button>
        </div>}
      </SettingsSection>

      {info && !info.virtual && <DangerZone title="删除服务" busy={busy} onConfirm={remove} name={info.label} detail="删除后，此服务的连接配置和密钥将移除。" />}
    </form>
  </EditorShell>;
}

// ---------------------------------------------------------------- 学习模型

type ProposalDraft = { provider: string; model: string; temperature: string };
const proposalDraft = (s: ProposalSettings): ProposalDraft => ({ provider: s.provider ?? "", model: s.model ?? "", temperature: String(s.temperature) });

function ProposalModel() {
  const { conn } = useScope();
  const scopedConns = useScopedOnlineConns();
  const targets = scopedConns.length ? scopedConns : conn ? [conn] : [];
  const isMulti = targets.length > 1;
  return <ModelsPage tab="proposals">
    {targets.map((c) => (
      <ProposalServerCard key={`${c.key}:${c.generation}`} conn={c} showDevice={isMulti} />
    ))}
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
  const modelInputId = `${listId}-input`;
  const tempInputId = `${listId}-temperature`;

  return <form onSubmit={save} aria-label={showDevice ? `学习模型（${conn.name}）` : "学习模型"}>
    <SettingsSection
      title="默认学习与回放模型"
      titleAction={(showDevice || readOnly) && <span className="flex min-w-0 items-center gap-2">
        {showDevice && <DeviceBadge name={conn.name} platform={conn.platform} className="max-w-[200px]" />}
        {readOnly && <ReadOnlyBadge />}
      </span>}
    >
      {loadError ? (
        <p role="alert" className="flex flex-wrap items-center gap-3 px-4 py-3 text-[13px] text-danger">
          <span className="min-w-0 flex-1">{loadError}</span><button type="button" className="btn-outline h-7" onClick={load}>重试</button>
        </p>
      ) : !saved || !models ? (
        <div className="flex justify-center py-10 text-muted"><Spinner /></div>
      ) : <>
        <SettingsRow
          title="模型服务"
          control={<div className="w-[240px] max-w-full">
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
          </div>}
        />
        <SettingsRow
          title={<label htmlFor={modelInputId}>指定模型</label>}
          control={<>
            <input id={modelInputId} className="input w-[240px] max-w-full font-mono" name="model" list={listId} autoComplete="off" spellCheck={false} value={draft.model}
              placeholder={service?.model || "服务默认模型"} onChange={(e) => set("model", e.target.value)} />
            <datalist id={listId}>{service?.model && <option value={service.model} />}</datalist>
          </>}
        />
        <SettingsRow
          id="setting-proposal-temperature"
          title={<label htmlFor={tempInputId}>采样温度</label>}
          description="0–2"
          control={<input id={tempInputId} className="input w-20 text-right tabular-nums" name="temperature" type="number" min={0} max={2} step={0.1} inputMode="decimal" value={draft.temperature}
            placeholder="0.2" aria-invalid={tempInvalid || undefined} onChange={(e) => set("temperature", e.target.value)} />}
        >
          {tempInvalid && <p role="alert" className="mt-2 text-2xs text-danger">采样温度需在 0–2 之间</p>}
        </SettingsRow>
        {saved && !saved.effective.usable && <p role="alert" className="bg-warn-soft px-4 py-2.5 text-[13px] text-warn">
          没有可用的对话模型，无法学习和回放。先在「<a className="underline underline-offset-2" href={href("models", undefined, conn.key)}>对话模型</a>」中启用一个服务。
        </p>}
        {error && <p role="alert" className="px-4 py-2.5 text-[13px] text-danger">{error}</p>}
        <div className="flex flex-wrap items-center gap-3 rounded-b-[11px] bg-sunken/40 px-4 py-2.5">
          <button type="button" className="btn-outline h-7" disabled={readOnly || !service || testing} onClick={test}>{testing && <Spinner />}测试连接</button>
          <span className="min-w-0 flex-1"><ModelFeedback result={result} /></span>
          <button type="submit" className="btn-primary h-7 px-3" disabled={readOnly || busy || !dirty || tempInvalid}>{busy && <Spinner />}保存</button>
        </div>
      </>}
    </SettingsSection>
  </form>;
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
  const pendingNames = pendingSources.map((s) => s.conn.name);
  const hasItems = !routeId && !!scopedItems?.length;
  const showingEmpty = !routeId && !!scopedItems && !scopedItems.length && !pendingSources.length && !singleError;

  const summary = hasItems ? <>
    <span className="min-w-0 truncate">
      {isMulti
        ? "各设备分别使用自己的默认向量模型"
        : active
          ? <>员工默认使用 <span className="font-medium text-fg">{active.label}</span></>
          : "尚未选择默认向量模型"}
    </span>
    {pendingNames.length > 0 && <Syncing names={pendingNames} />}
  </> : undefined;

  return <ModelsPage tab="embeddings" readOnly={readOnly} targetDevice={defaultTarget} summary={summary} showAdd={!showingEmpty}>
    <SourceErrors failures={failedSources} onRetry={(c) => void reloadSources(c)} />
    <LoadState error={singleError} retry={load} loading={routeId ? !!detailSource?.loading : !scopedItems}>
      {routeId ? <Empty title="未找到向量模型"><a className="btn-outline" href={href("embeddings", undefined, device)}>返回向量模型</a></Empty>
        : !scopedItems?.length ? (
          pendingSources.length > 0 ? (
            <div className="flex justify-center py-12"><Syncing names={pendingNames} /></div>
          ) : (
            <EmptyKinds page="embeddings" title="还没有向量模型" readOnly={readOnly} targetDevice={defaultTarget} />
          )
        )
        : <div role="radiogroup" aria-label="默认向量模型" className="flex flex-col gap-6">
          {(["local", "remote"] as const).map((k) => {
            const list = scopedItems.filter((entry) => entry.item.kind === k);
            return list.length > 0 && <KindSection key={k} kind={k} count={list.length}>
              {list.map((entry) => (
                <EmbeddingRow
                  key={`${entry.deviceKey}:${entry.item.id}`}
                  item={entry.item}
                  users={entry.users}
                  targetConn={entry.conn}
                  showDevice={isMulti}
                  switching={switching === `${entry.deviceKey}:${entry.item.id}`}
                  onActivate={() => activate(entry)}
                />
              ))}
            </KindSection>;
          })}
        </div>}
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
  return <li className={cx("transition-colors duration-100", item.active ? "bg-primary-soft/35" : "hover:bg-hover/50")}>
    <div className="flex items-center gap-3 px-4 py-2.5">
      <button type="button" role="radio" aria-checked={item.active} disabled={readOnly || !selectable || switching} onClick={onActivate}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed"
        title={selectable ? undefined : "已停用，启用后才能设为默认"}>
        {switching
          ? <span className="flex h-4 w-4 shrink-0 items-center justify-center text-primary" aria-hidden><Spinner className="h-3.5 w-3.5" /></span>
          : <span className={cx("choice-radio", item.active && "choice-radio-on", !selectable && "opacity-50")} aria-hidden />}
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className={cx("truncate text-[13.5px] font-medium leading-5", selectable ? "text-fg" : "text-muted")}>{item.label}</span>
            {item.active && <Chip tone="primary">默认</Chip>}
            {showDevice && targetConn && <DeviceBadge name={targetConn.name} platform={targetConn.platform} className="ml-0.5 max-w-[160px]" />}
          </span>
          <span className="mt-0.5 block truncate text-2xs leading-4 text-muted">
            <span className="font-mono tabular-nums">{item.model || "未设置模型"}</span>
            {item.dimensions && <span className="tabular-nums"> · {item.dimensions} 维</span>}
            {item.kind === "remote" && item.base_url && <span className="text-faint"> · {host(item.base_url)}</span>}
          </span>
        </span>
      </button>
      {tone !== "ok" && <span className={cx("hidden shrink-0 items-center gap-1.5 text-2xs sm:flex", tone === "warn" ? "text-warn" : "text-muted")}>
        <StatusDot tone={tone} label={label} />{label}
      </span>}
      {users > 0 && <span className="hidden shrink-0 text-2xs tabular-nums text-faint sm:inline">{users} 位员工</span>}
      <button type="button" className="btn-ghost h-7 px-2 text-2xs" disabled={readOnly || testing} onClick={async () => {
        setTesting(true);
        try { setResult(await client.testEmbedding(item.id)); }
        catch (e) { setResult({ ok: false, latency_ms: 0, model: "", backend: "", dimensions: null, error: errText(e) }); }
        finally { setTesting(false); }
      }}>{testing && <Spinner />}测试<span className="sr-only"> {item.label}</span></button>
      <a href={href("embeddings", item.id, device)} className="icon-btn -mr-1.5 h-7 w-7" aria-label={`编辑 ${item.label}`}><ChevronRight className="h-4 w-4" /></a>
    </div>
    {result && <p role="status" className={cx("-mt-1 px-4 pb-2.5 pl-11 text-2xs", result.ok ? "text-ok" : "text-danger")}>{testText(result)}</p>}
  </li>;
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
    backText="向量模型"
    backLabel="返回向量模型"
    title={info?.label || `添加${KIND_LABEL[draft.kind]}向量模型`}
    form="embedding-form"
    busy={busy}
    error={error}
    readOnly={effectiveReadOnly}
    badge={info && multiServer && conn ? <DeviceBadge name={conn.name} platform={conn.platform} /> : undefined}
  >
    <form id="embedding-form" className="flex flex-col gap-6" onSubmit={save}>
      <SettingsSection title="运行方式">
        {!info && targets.length > 1 && (
          <div className="px-4 py-3.5">
            <ServerTargetField targets={targets} value={effectiveDevice} onChange={setTargetKey} disabled={busy} />
          </div>
        )}
        <SettingsRow title="运行位置" description={ADD_HINT.embeddings[draft.kind]} control={<KindPicker value={draft.kind} onChange={switchKind} />} />
        <SettingsRow title="启用" control={<Switch disabled={effectiveReadOnly} checked={draft.enabled} onChange={(v) => set("enabled", v)} label="启用向量模型" />} />
        {info && !info.available && info.usable && <p className="bg-warn-soft px-4 py-2.5 text-[13px] text-warn">
          本机未安装 {info.backend} 依赖，安装后才能使用：<code className="font-mono">pip install {info.backend}</code>
        </p>}
      </SettingsSection>

      <SettingsSection title="连接配置">
        <div className="grid gap-4 p-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <Field label="名称"><input className="input" name="label" autoComplete="off" value={draft.label} placeholder={draft.model || (local ? "例如：本地 bge-small-zh" : "例如：SiliconFlow bge-m3")} onChange={(e) => set("label", e.target.value)} /></Field>
          </div>
          {!local && <div className="sm:col-span-2">
            <Field label="服务地址" required={draft.enabled}><input className="input font-mono" name="base_url" type="url" required={draft.enabled} autoComplete="off" spellCheck={false} placeholder="https://api.siliconflow.cn/v1" value={draft.base_url} onChange={(e) => set("base_url", e.target.value)} /></Field>
          </div>}
          <div className={cx(local && "sm:col-span-2")}>
            <Field label="模型" required={draft.enabled}>
              <input className="input font-mono" name="model" list="embedding-models" required={draft.enabled} autoComplete="off" spellCheck={false} value={draft.model} onChange={(e) => set("model", e.target.value)} />
              <datalist id="embedding-models">{(local ? LOCAL_MODELS : REMOTE_MODELS).map((m) => <option key={m} value={m} />)}</datalist>
            </Field>
          </div>
          {!local && <Field label="输出维度">
            <input className="input tabular-nums" name="dimensions" type="number" min={1} step={1} inputMode="numeric" placeholder="模型默认" value={draft.dimensions ?? ""}
              onChange={(e) => set("dimensions", e.target.value === "" ? null : Math.max(1, Math.trunc(e.target.valueAsNumber)) || null)} />
          </Field>}
          {!builtin && <p className="text-2xs text-faint sm:col-span-2">后端：<span className="font-mono">{draft.backend}</span></p>}
          {!local && <KeyField source={info?.key_source} value={key} onChange={setKey} clear={clearKey} onClear={setClearKey} />}
        </div>
      </SettingsSection>

      {info && <SettingsSection title="连通性测试">
        <div className="flex flex-col gap-2.5 p-4">
          <div className="flex flex-col gap-2 sm:flex-row">
            <input className="input flex-1" aria-label="测试文本" value={sample} placeholder="测试连通性 ping" onChange={(e) => setSample(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void test(); } }} />
            <button type="button" className="btn-outline h-9" disabled={readOnly || testing} onClick={test}>{testing && <Spinner />}测试已保存的配置</button>
          </div>
          {result && <p role="status" className={cx("text-[13px]", result.ok ? "text-ok" : "text-danger")}>{testText(result)}{result.ok && <span className="text-muted"> · <span className="font-mono">{result.model}</span></span>}</p>}
        </div>
      </SettingsSection>}

      {info && !info.virtual && <DangerZone title="删除模型" busy={busy} onConfirm={remove} name={info.label}
        detail={info.active ? "这是正在使用的向量模型，删除后会自动换用其他可用模型。" : "删除后，此模型的配置和密钥将移除。"} />}
    </form>
  </EditorShell>;
}
