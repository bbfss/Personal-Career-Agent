import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, Drama, Network, Plus, Search, X } from "lucide-react";
import {
  createTargetState, DeviceContext, makeRef, mergeSources, refKey, resolveListSelection, routeWriteScope, useClient, useConvStore, useDeviceConn, useDeviceKey,
  useDeviceResources, useResourceScope, useScopedConns, useWriteTarget,
  type DeviceConn, type HeldSelection, type Persona, type PersonaSummary, type ResourceSpec, type WriteTarget,
} from "../core";
import {
  Avatar, cx, Empty, errText, go, href, Markdown, Modal, NoWriteTarget, ReadOnlyBadge, SourceBadge, SourceEmpty, SourceErrors, Spinner, toast, useLeaveGuard,
  useMedia,
} from "../ui";
import { PersonaPicker } from "./Agents";
import { DpoExportControl } from "./Annotate";
import { ProposalSections } from "./Proposals";
import { HistoryImports } from "./PersonaImports";
import { Field, WriteTargetField } from "./Inbox";

// 列表里有使用该人格的员工，员工变化时一并刷新
const PERSONAS: ResourceSpec<PersonaSummary[]> = { load: (conn) => conn.client.personas(), stale: (e) => e.type === "persona" || e.type === "agent" };

// 路由：#/personas/<id> 或 #/personas/<id>@<版本>，#/personas/new 新建
const parseId = (routeId?: string) => {
  if (!routeId) return { id: undefined, version: undefined };
  const at = routeId.lastIndexOf("@");
  return at > 0 ? { id: routeId.slice(0, at), version: routeId.slice(at + 1) } : { id: routeId, version: undefined };
};

/** 设备作用域：返回的检查函数在设备或连接代次变化后为 false，避免异步结果串到别的设备 */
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

export default function Personas({ routeId }: { routeId?: string }) {
  const routeDevice = useDeviceKey();
  const scope = useResourceScope();
  const conns = useScopedConns();
  const create = createTargetState(conns, scope, routeDevice);
  const { sources, reload } = useDeviceResources(conns, PERSONAS);
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState(false);
  const md = useMedia("(min-width: 768px)");
  const { id, version } = parseId(routeId);
  const list = useMemo(() => mergeSources(sources, (rows) => rows, (p) => p.id), [sources]);
  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return list.filter((p) => !kw || [p.name, p.description, ...p.users.map((u) => u.name)].join(" ").toLowerCase().includes(kw));
  }, [list, q]);
  // 地址指定的条目按地址里的设备打开；没有指定时电脑端默认打开一项，编辑期间锁定原设备和条目
  const held = useRef<HeldSelection>();
  const selected = id || !md ? undefined : resolveListSelection(held.current, editing, list, filtered[0] ?? list[0], (p) => p.id);
  if (selected) held.current = selected;
  else if (id && id !== "new") held.current = { device: routeDevice, id, refKey: refKey(makeRef(routeDevice, id)) };
  const activeDevice = id ? routeDevice : selected?.device ?? routeDevice;
  const activeId = id ?? selected?.id;
  const activeIdentity = useDeviceConn(activeDevice)?.identityKey ?? activeDevice;
  const showList = md || !id;
  const readOnly = conns.some((c) => c.status.phase === "online") && !create.canCreate;
  const newHref = href("personas", "new", create.defaultDevice);

  return <div className="flex h-full min-h-0 bg-panel">
    {showList && <aside aria-label="人格列表" className="flex min-h-0 w-full shrink-0 flex-col border-r border-line md:w-72 xl:w-80">
      <div className="px-4 pb-3 pt-4">
        <div className="mb-3 flex items-center gap-2">
          <h1 className="mr-auto text-[16px] font-semibold">人格</h1>
          {readOnly ? <ReadOnlyBadge /> : create.canCreate && <a href={newHref} className="btn-primary"><Plus className="h-4 w-4" />新建</a>}
        </div>
        <label className="relative block">
          <Search className="search-icon" />
          <input type="search" className="input pl-8 pr-7" placeholder="搜索人格或员工…" aria-label="搜索人格" value={q} onChange={(e) => setQ(e.target.value)} />
          {q && <button type="button" className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-faint hover:text-fg" onClick={() => setQ("")} aria-label="清除搜索"><X className="h-3.5 w-3.5" /></button>}
        </label>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <SourceErrors sources={sources} onRetry={(conn) => void reload(conn)} />
        {!list.length ? <SourceEmpty sources={sources} icon={<Drama className="h-6 w-6" />} title="还没有人格" />
          : !filtered.length ? <p className="p-6 text-center text-2xs text-muted">没有匹配的人格</p>
          : <ul className="flex flex-col gap-0.5">{filtered.map((p) => {
            const active = p.id === activeId && p.device === activeDevice;
            return <li key={p.refKey}>
              <a href={href("personas", p.id, p.device)} aria-current={active ? "page" : undefined}
                onClick={(e) => { if (active && editing) e.preventDefault(); }}
                className={cx("flex min-h-14 flex-col justify-center rounded-lg px-3 py-2 transition-colors hover:bg-hover", active && "bg-select hover:bg-select")}>
                <span className={cx("truncate font-medium", active && "text-primary")}>{p.name}</span>
                <span className="mt-0.5 flex items-center gap-2 text-2xs text-muted">
                  <span className="font-mono">{p.versions.length > 1 ? `${p.versions[0]}–${p.versions[p.versions.length - 1]}` : p.versions[0]}</span>
                  <span>{p.users.length ? `${p.users.length} 位员工在用` : "未被使用"}</span>
                </span>
                <SourceBadge conn={p.conn} className="mt-0.5 max-w-full" />
              </a>
            </li>;
          })}</ul>}
      </div>
    </aside>}
    {(md || id) && <main className="min-w-0 flex-1">
      {id === "new" ? <NewPersona key={routeDevice} conns={conns} reloadList={reload} onBack={!md ? () => go("personas", undefined, routeDevice) : undefined} />
        : activeId ? <DeviceContext.Provider value={activeDevice}>
          <PersonaEditor key={`${activeIdentity}:${activeId}`} id={activeId} version={id ? version : undefined} reloadList={reload} onEditingChange={setEditing} />
        </DeviceContext.Provider>
        : <Empty icon={<Drama className="h-8 w-8" />} title="选择一个人格">{create.canCreate && <a className="btn-outline" href={newHref}>新建人格</a>}</Empty>}
    </main>}
  </div>;
}

type ReloadList = (conn: DeviceConn) => Promise<void>;

/** 新建：写入目标在表单打开期间固定，改选时保留已填内容 */
function NewPersona({ conns, reloadList, onBack }: { conns: readonly DeviceConn[]; reloadList: ReloadList; onBack?: () => void }) {
  const routeDevice = useDeviceKey();
  const routeConn = useDeviceConn(routeDevice);
  const scope = routeWriteScope(useConvStore((s) => s.scope), routeDevice);
  const target = useWriteTarget(routeDevice, undefined, scope);
  const waiting = !!routeConn?.enabled && routeConn.status.phase === "connecting" && !routeConn.info;
  const targetConns = scope === "all" ? conns : routeConn ? [routeConn] : [];
  if (!target) return <NoWriteTarget conns={targetConns} label="人格" waiting={waiting} onBack={onBack} />;
  return <DeviceContext.Provider value={target.device}><PersonaCreator target={target} reloadList={reloadList} /></DeviceContext.Provider>;
}

function PersonaCreator({ target, reloadList }: { target: WriteTarget; reloadList: ReloadList }) {
  const { device, conn, client } = useScope();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [from, setFrom] = useState<{ id: string; version: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dirty = !!(name.trim() || description.trim() || from);
  const release = useLeaveGuard(dirty, () => { setName(""); setDescription(""); setFrom(null); });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !conn || !target.canWrite) return;
    setBusy(true);
    setError("");
    try {
      const p = await client.createPersona({ name: name.trim(), description: description.trim(), ...(from ? { from } : {}) });
      release();
      await reloadList(conn);
      conn.events.emit({ type: "persona", persona_id: p.id });
      go("personas", p.id, device);
      toast("人格已创建", "ok");
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };
  return <div className="flex h-full min-h-0 flex-col">
    <header className="editor-bar">
      <a href={href("personas", undefined, device)} className="icon-btn md:hidden" aria-label="返回人格列表"><ArrowLeft className="h-4 w-4" /></a>
      <div className="flex min-w-0 flex-1 flex-col">
        <h1 className="truncate">新建人格</h1>
        {!target.showTarget && <SourceBadge conn={conn} />}
      </div>
      <button form="persona-new" className="btn-primary" disabled={busy || !target.canWrite}>{busy && <Spinner />}创建</button>
    </header>
    {error && <p role="alert" className="bg-danger-soft px-5 py-2 text-danger">{error}</p>}
    <div className="min-h-0 flex-1 overflow-y-auto">
      <form id="persona-new" className="page-content settings-form" onSubmit={submit}>
        <section>
          {/* 底稿属于原来的设备，改选目标后清空 */}
          <WriteTargetField target={target} disabled={busy} onChange={(next) => { setFrom(null); target.pick(next); }} />
          <Field label="名称" required><input className="input" required autoComplete="off" value={name} placeholder="例如：沉稳老手" onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="描述"><input className="input" autoComplete="off" value={description} placeholder="一句话说明适合什么场景" onChange={(e) => setDescription(e.target.value)} /></Field>
          <div>
            <span className="mb-1.5 block text-[13px] font-medium text-muted">底稿</span>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1 sm:flex-none"><PersonaPicker key={device} value={from} onPick={setFrom} placeholder="空白人格" /></div>
              {from && <button type="button" className="btn-ghost" onClick={() => setFrom(null)}>清除</button>}
            </div>
            <p className="mt-1.5 text-2xs text-muted">{from ? "复制该版本的人设、接待规则和示范作为 v0。" : "从空白的 v0 开始。"}</p>
          </div>
        </section>
      </form>
    </div>
  </div>;
}

function PersonaEditor({ id, version, reloadList, onEditingChange }: { id: string; version?: string; reloadList: ReloadList; onEditingChange?: (editing: boolean) => void }) {
  const { device, conn, client, guard, readOnly } = useScope();
  const [data, setData] = useState<Persona>();
  const [draft, setDraft] = useState({ name: "", description: "", persona: "", playbook: "" });
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState(false);
  const request = useRef(0);
  const load = (ver?: string) => {
    const live = guard(), mine = ++request.current;
    const valid = () => live() && mine === request.current;
    setLoadError("");
    client.persona(id, ver).then((p) => {
      if (!valid()) return;
      setData(p);
      setDraft({ name: p.name, description: p.description, persona: p.persona, playbook: p.playbook });
    }).catch((e) => { if (valid()) setLoadError(errText(e)); });
  };
  const dirty = !!data && (draft.name !== data.name || draft.description !== data.description || draft.persona !== data.persona || draft.playbook !== data.playbook);
  const release = useLeaveGuard(dirty, () => data && setDraft({ name: data.name, description: data.description, persona: data.persona, playbook: data.playbook }));
  useEffect(() => { onEditingChange?.(dirty || busy); }, [dirty, busy, onEditingChange]);
  useEffect(() => () => onEditingChange?.(false), [onEditingChange]);

  // 提议接受 / 撤回会改写人设与接待规则：未手改时静默同步，有草稿时提示手动载入
  const [outdated, setOutdated] = useState(false);
  const live = useRef({ dirty, data });
  live.current = { dirty, data };
  const syncText = useCallback(() => {
    const cur = live.current.data;
    if (!cur) return;
    const inScope = guard();
    client.persona(id, cur.version).then((p) => {
      if (!inScope()) return;
      const { dirty: isDirty, data: now } = live.current;
      if (!now || now.version !== p.version) return;
      if (p.persona === now.persona && p.playbook === now.playbook && p.name === now.name && p.description === now.description) return;
      if (isDirty) { setOutdated(true); return; }
      setData(p);
      setDraft({ name: p.name, description: p.description, persona: p.persona, playbook: p.playbook });
      setOutdated(false);
    }).catch(() => { /* 下次事件再同步 */ });
  }, [client, guard, id]);
  // 连上后读取，切换版本时重新读取；重新连接只同步，不覆盖未保存的修改
  const online = conn?.status.phase === "online", generation = conn?.generation;
  const opened = useRef<{ version?: string }>();
  useEffect(() => {
    if (!online) return;
    if (live.current.data && !loadError && opened.current?.version === version) return syncText();
    opened.current = { version };
    load(version);
  }, [id, version, online, generation]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => conn?.events.onEvent((e) => { if (e.type === "persona" && e.persona_id === id && !e.deleted) syncText(); }), [conn, id, syncText]);
  useEffect(() => { if (!dirty && outdated) { setOutdated(false); syncText(); } }, [dirty, outdated, syncText]);

  if (loadError || !data) return <div className="page-content">
    <a href={href("personas", undefined, device)} className="btn-ghost -ml-2 mb-3 md:hidden"><ArrowLeft className="h-4 w-4" />人格</a>
    {!online && conn?.status.phase !== "connecting" ? <Empty icon={<Network className="h-6 w-6" />} title="设备未连接"><SourceBadge conn={conn} /></Empty>
      : loadError ? <><p role="alert" className="mb-3 text-danger">{loadError}</p><button className="btn-outline" onClick={() => load(version)}>重试</button></>
      : <Spinner />}
  </div>;

  const ver = data.version;
  const latest = data.versions[data.versions.length - 1];
  const usersOf = (v: string) => data.users.filter((u) => u.version === v);
  const here = usersOf(ver);
  const switchVersion = (v: string) => {
    if (v === ver) return;
    if (dirty && !window.confirm("当前版本有未保存的修改，切换后会丢失。继续？")) return;
    release();
    go("personas", `${id}@${v}`, device);
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !dirty || !conn) return;
    setBusy(true);
    setError("");
    try {
      let next = data;
      if (draft.name !== data.name || draft.description !== data.description) next = await client.patchPersona(id, { name: draft.name.trim(), description: draft.description.trim() });
      if (draft.persona !== data.persona || draft.playbook !== data.playbook) next = await client.savePersonaVersion(id, ver, { persona: draft.persona, playbook: draft.playbook });
      else next = await client.persona(id, ver);
      setData(next);
      setDraft({ name: next.name, description: next.description, persona: next.persona, playbook: next.playbook });
      await reloadList(conn);
      conn.events.emit({ type: "persona", persona_id: id });
      toast(here.length ? `已保存，${here.length} 位员工即时生效` : "人格已保存", "ok");
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };
  const newVersion = async () => {
    if (!conn) return;
    if (dirty && !window.confirm("当前版本有未保存的修改，新版本会以已保存的内容为底稿。继续？")) return;
    setBusy(true);
    try {
      const p = await client.newPersonaVersion(id, ver);
      release();
      await reloadList(conn);
      go("personas", `${id}@${p.version}`, device);
      toast(`已从 ${ver} 复制出 ${p.version}`, "ok");
    } catch (err) {
      toast(errText(err), "error");
    } finally {
      setBusy(false);
    }
  };
  const deletePersona = async () => {
    if (!conn) return;
    setBusy(true);
    try {
      await client.deletePersona(id);
      release();
      await reloadList(conn);
      conn.events.emit({ type: "persona", persona_id: id, deleted: true });
      go("personas", undefined, device);
      toast("人格已删除", "ok");
    } catch (err) {
      toast(errText(err), "error");
      setRemove(false);
    } finally {
      setBusy(false);
    }
  };

  return <div className="flex h-full min-h-0 flex-col">
    <header className="editor-bar">
      <a href={href("personas", undefined, device)} className="icon-btn md:hidden" aria-label="返回人格列表"><ArrowLeft className="h-4 w-4" /></a>
      <div className="flex min-w-0 flex-1 flex-col">
        <h1 className="truncate">{data.name}</h1>
        <SourceBadge conn={conn} />
      </div>
      <button form="persona-form" className="btn-primary" disabled={readOnly || busy || !dirty}>{busy && <Spinner />}保存</button>
    </header>
    {error && <p role="alert" className="bg-danger-soft px-5 py-2 text-danger">{error}</p>}
    {outdated && <div role="status" className="flex flex-wrap items-center gap-2 bg-warn-soft px-5 py-2 text-[13px] text-warn">
      <span className="min-w-0 flex-1">提议已更新 {ver} 的人设或接待规则，直接保存会覆盖这次更新。</span>
      <button type="button" className="btn-outline h-7 px-3 text-[13px]" onClick={() => {
        if (!window.confirm("放弃未保存的修改，载入最新内容？")) return;
        setOutdated(false);
        load(ver);
      }}>载入最新内容</button>
    </div>}
    <div className="min-h-0 flex-1 overflow-y-auto">
      <form id="persona-form" className="page-content settings-form" onSubmit={save}>
        <section>
          <div className="grid gap-4 sm:grid-cols-[220px_1fr]">
            <Field label="名称" required><input className="input" required autoComplete="off" readOnly={readOnly} value={draft.name} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} /></Field>
            <Field label="描述"><input className="input" autoComplete="off" readOnly={readOnly} value={draft.description} placeholder="一句话说明适合什么场景" onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))} /></Field>
          </div>
        </section>
        <section>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2>版本</h2>
            <button type="button" className="btn-outline" disabled={readOnly || busy} onClick={newVersion}><Plus className="h-4 w-4" />从 {ver} 新建版本</button>
          </div>
          <div role="tablist" aria-label="人格版本" className="version-tabs">
            {[...data.versions].reverse().map((v) => {
              const n = usersOf(v).length;
              return <button key={v} type="button" role="tab" aria-selected={v === ver} onClick={() => switchVersion(v)} className={cx("version-tab", v === ver && "version-tab-on")}>
                <span className="font-mono">{v}</span>
                {v === latest && <span className="text-2xs text-faint">最新</span>}
                {n > 0 && <span className="version-users" title={usersOf(v).map((u) => u.name).join("、")}>{n}</span>}
              </button>;
            })}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[13px]">
            {here.length ? <>
              <span className="text-muted">{ver} 正在被使用：</span>
              {here.map((u) => <a key={u.id} href={href("agents", u.id, device)} className="user-chip"><Avatar name={u.name} image={u.avatar} size={18} device={device} />{u.name}</a>)}
              <span className="text-2xs text-muted">· 修改后对他们即时生效</span>
            </> : <span className="text-muted">{ver} 暂无员工使用</span>}
          </div>
        </section>
        <section>
          <h2>人设和规则 · <span className="font-mono">{ver}</span></h2>
          <PromptEditor label="人设" readOnly={readOnly} text={draft.persona} onChange={(t) => setDraft((d) => ({ ...d, persona: t }))} />
          <PromptEditor label="接待规则" readOnly={readOnly} text={draft.playbook} onChange={(t) => setDraft((d) => ({ ...d, playbook: t }))} />
        </section>
        <ProposalSections personaId={id} version={ver} onTextChanged={syncText} />
        <HistoryImports personaId={id} />
        <section className="flex-row flex-wrap items-center justify-between gap-3">
          <h2>DPO 偏好数据</h2>
          <DpoExportControl personaId={id} />
        </section>
        {!readOnly && <section className="flex-row flex-wrap items-center justify-between gap-3">
          <h2>删除人格</h2>
          <button type="button" className="btn-outline text-danger" disabled={readOnly || busy || data.users.length > 0}
            title={data.users.length ? "有员工在用，先给他们换人格" : undefined} onClick={() => setRemove(true)}>删除人格</button>
        </section>}
      </form>
    </div>
    <Modal open={remove} onClose={() => !busy && setRemove(false)} title={`删除「${data.name}」？`}>
      <p className="text-muted">将删除这个人格的全部 {data.versions.length} 个版本，包括人设、接待规则和示范。</p>
      <div className="mt-4 flex justify-end gap-2"><button className="btn-ghost" onClick={() => setRemove(false)} disabled={busy}>取消</button><button className="btn-danger" disabled={readOnly || busy} onClick={deletePersona}>{busy && <Spinner />}确认删除</button></div>
    </Modal>
  </div>;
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
