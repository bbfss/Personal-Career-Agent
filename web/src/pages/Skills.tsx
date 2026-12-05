import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, ExternalLink, Network, Plus, Search, Sparkles, X } from "lucide-react";
import {
  createTargetState, DeviceContext, makeRef, mergeSources, refKey, resolveListSelection, routeWriteScope, useClient, useConvStore, useDeviceConn, useDeviceKey,
  useDeviceResources, useResourceScope, useScopedConns, useWriteTarget,
  type DeviceConn, type HeldSelection, type Plugin, type ResourceSpec, type Skill, type SkillSummary, type Sourced, type WriteTarget,
} from "../core";
import {
  cx, Empty, errText, go, href, Markdown, Modal, NoWriteTarget, ReadOnlyBadge, Select, SourceBadge, SourceEmpty, SourceErrors, Spinner, Switch, toast, useLeaveGuard,
  useMedia,
} from "../ui";
import { Field, WriteTargetField } from "./Inbox";
import { CompanyQueue, QueueEntry, useCompanyProposals } from "./Proposals";

const SKILLS: ResourceSpec<SkillSummary[]> = { load: (conn) => conn.client.skills(), stale: (e) => e.type === "skill" };
const PLUGINS: ResourceSpec<Plugin[]> = { load: (conn) => conn.client.plugins(), stale: (e) => e.type === "plugin" };

const emptySkill: Skill = {
  id: "",
  name: "",
  description: "",
  enabled: true,
  tools: [],
  body: "# 流程步骤\n\n1. \n",
};

const STATUS_DOT: Record<Plugin["status"], { dot: string; text: string }> = {
  enabled: { dot: "bg-ok", text: "已启用" },
  needs_auth: { dot: "bg-warn", text: "需要授权" },
  error: { dot: "bg-danger", text: "连接异常" },
  disabled: { dot: "bg-faint", text: "未启用" },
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

export default function Skills({ routeId }: { routeId?: string }) {
  const routeDevice = useDeviceKey();
  const scope = useResourceScope();
  const conns = useScopedConns();
  const create = createTargetState(conns, scope, routeDevice);
  const { sources, reload } = useDeviceResources(conns, SKILLS);
  const queue = useCompanyProposals("skill_sop");
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState(false);
  const md = useMedia("(min-width: 768px)");

  const skills = useMemo(() => mergeSources(sources, (list) => list, (s) => s.id), [sources]);
  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return skills.filter((s) => !kw || [s.name, s.id, s.description, ...s.tools].join(" ").toLowerCase().includes(kw));
  }, [skills, q]);

  const pending = routeId === "pending";
  // 地址指定的条目按地址里的设备打开；没有指定时电脑端默认打开一项，编辑期间锁定原设备和条目
  const held = useRef<HeldSelection>();
  const selected = routeId || !md ? undefined : resolveListSelection(held.current, editing, skills, filtered[0] ?? skills[0], (s) => s.id);
  if (selected) held.current = selected;
  else if (routeId && routeId !== "new" && !pending) held.current = { device: routeDevice, id: routeId, refKey: refKey(makeRef(routeDevice, routeId)) };
  const activeDevice = routeId ? routeDevice : selected?.device ?? routeDevice;
  const activeId = pending ? undefined : routeId ?? selected?.id;
  const showList = md || !routeId;
  const online = conns.filter((c) => c.status.phase === "online");
  const readOnly = online.length > 0 && !create.canCreate;
  const newHref = href("skills", "new", create.defaultDevice);

  return (
    <div className="flex h-full min-h-0 bg-panel">
      {showList && (
        <aside aria-label="技能列表" className="flex min-h-0 w-full shrink-0 flex-col border-r border-line bg-panel md:w-72 xl:w-80">
          <div className="app-drag px-4 pb-3 pt-4">
            <div className="mb-3 flex items-center gap-2">
              <h1 className="mr-auto text-[16px] font-semibold">技能</h1>
              {readOnly ? <ReadOnlyBadge /> : create.canCreate && (
                <a href={newHref} className="btn-primary">
                  <Plus className="h-4 w-4" />
                  新建
                </a>
              )}
            </div>
            <label className="relative block">
              <Search className="search-icon" />
              <input
                type="search"
                name="skill-search"
                className="input pl-8 pr-7"
                placeholder="搜索技能…"
                aria-label="搜索技能"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
              {q && (
                <button
                  type="button"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-faint hover:text-fg"
                  onClick={() => setQ("")}
                  aria-label="清除搜索"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </label>
            <QueueEntry target="skill_sop" open={queue.open} active={pending} />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
            <SourceErrors sources={sources} onRetry={(conn) => void reload(conn)} />
            {!skills.length ? (
              <SourceEmpty sources={sources} icon={<Sparkles className="h-6 w-6" />} title="暂无技能" />
            ) : !filtered.length ? (
              <Empty icon={<Sparkles className="h-6 w-6" />} title="没有匹配的技能" />
            ) : (
              <ul className="space-y-0.5">
                {filtered.map((s) => (
                  <SkillRow key={s.refKey} skill={s} active={activeId === s.id && activeDevice === s.device} locked={editing} />
                ))}
              </ul>
            )}
          </div>
        </aside>
      )}
      {(md || !!routeId) && (
        <div className="min-h-0 min-w-0 flex-1 bg-panel">
          {pending ? (
            <DeviceContext.Provider value={routeDevice}>
              <CompanyQueue target="skill_sop" data={queue} onApplied={() => void reload()} onBack={!md ? () => go("skills", undefined, routeDevice) : undefined} />
            </DeviceContext.Provider>
          ) : activeId === "new" ? (
            <NewSkill key={routeDevice} conns={conns} reloadList={reload} onBack={!md ? () => go("skills", undefined, routeDevice) : undefined} />
          ) : activeId ? (
            <DeviceContext.Provider value={activeDevice}>
              <SkillPane id={activeId} reloadList={reload} onEditingChange={setEditing} onBack={!md ? () => go("skills", undefined, activeDevice) : undefined} />
            </DeviceContext.Provider>
          ) : (
            <Empty icon={<Sparkles className="h-8 w-8" />} title={create.canCreate ? "选择或新建一项技能" : "选择一项技能"}>
              {create.canCreate && (
                <a href={newHref} className="btn-primary mt-1">
                  <Plus className="h-4 w-4" />
                  新建技能
                </a>
              )}
            </Empty>
          )}
        </div>
      )}
    </div>
  );
}

function SkillRow({ skill, active, locked }: { skill: Sourced<SkillSummary>; active: boolean; locked?: boolean }) {
  return (
    <li>
      <a
        href={href("skills", skill.id, skill.device)}
        aria-current={active ? "page" : undefined}
        onClick={(e) => { if (active && locked) e.preventDefault(); }}
        className={cx(
          "block rounded-lg px-3 py-2.5 transition-colors",
          active ? "bg-select text-fg" : "hover:bg-hover",
        )}
      >
        <div className="flex items-center gap-2">
          <span
            className={cx("h-1.5 w-1.5 shrink-0 rounded-full", skill.enabled ? "bg-ok" : "bg-faint")}
            role="img"
            aria-label={skill.enabled ? "已启用" : "已停用"}
            title={skill.enabled ? "已启用" : "已停用"}
          />
          <span className={cx("min-w-0 flex-1 truncate text-[13px] font-medium", !active && "text-fg")}>{skill.name}</span>
          {skill.tools.length > 0 && (
            <span className="shrink-0 font-mono text-[11px] tabular-nums text-faint">{skill.tools.length}</span>
          )}
        </div>
        {skill.description && (
          <p className="mt-1 line-clamp-2 pl-3.5 text-2xs text-muted">{skill.description}</p>
        )}
        <span className="mt-1 flex pl-3.5 empty:hidden"><SourceBadge conn={skill.conn} /></span>
      </a>
    </li>
  );
}

interface PaneProps { reloadList: (conn: DeviceConn) => Promise<void>; onEditingChange?: (editing: boolean) => void; onBack?: () => void }

/** 新建：写入目标在表单打开期间固定，改选时保留已填内容 */
function NewSkill({ conns, ...rest }: PaneProps & { conns: readonly DeviceConn[] }) {
  const routeDevice = useDeviceKey();
  const routeConn = useDeviceConn(routeDevice);
  const scope = routeWriteScope(useConvStore((s) => s.scope), routeDevice);
  const target = useWriteTarget(routeDevice, undefined, scope);
  const waiting = !!routeConn?.enabled && routeConn.status.phase === "connecting" && !routeConn.info;
  const targetConns = scope === "all" ? conns : routeConn ? [routeConn] : [];
  if (!target) return <NoWriteTarget conns={targetConns} label="技能" waiting={waiting} onBack={rest.onBack} />;
  return <DeviceContext.Provider value={target.device}><SkillPane id="new" target={target} {...rest} /></DeviceContext.Provider>;
}

function SkillPane({ id, target, ...rest }: PaneProps & { id: string; target?: WriteTarget }) {
  const device = useDeviceKey();
  const conn = useDeviceConn();
  const conns = useMemo(() => (conn ? [conn] : []), [conn]);
  const plugins = useDeviceResources(conns, PLUGINS).sources[0]?.data ?? undefined;
  return <SkillEditor key={target ? "new" : `${conn?.identityKey ?? device}:${id}`} id={id} target={target} plugins={plugins} {...rest} />;
}

function SkillEditor({ id, target, plugins, reloadList, onEditingChange, onBack }: PaneProps & { id: string; target?: WriteTarget; plugins?: Plugin[] }) {
  const { device, conn, client, guard, readOnly: viewOnly } = useScope();
  const isNew = !!target;
  // 新建时只锁提交：目标中途离线仍保留已填内容，可改选后再创建
  const readOnly = !isNew && viewOnly;
  const online = conn?.status.phase === "online", generation = conn?.generation;
  const [saved, setSaved] = useState<Skill | null>(isNew ? emptySkill : null);
  const [draft, setDraft] = useState<Skill | null>(isNew ? emptySkill : null);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const [remove, setRemove] = useState(false);
  const [customTool, setCustomTool] = useState("");

  const dirty = useMemo(() => {
    if (!draft || !saved) return false;
    return JSON.stringify(draft) !== JSON.stringify(saved);
  }, [draft, saved]);

  // 连上或重新连上后读取；有未保存的修改时保留
  const edited = useRef(dirty);
  edited.current = dirty;
  const request = useRef(0);
  const load = () => {
    if (isNew || !online || edited.current) return;
    const live = guard(), mine = ++request.current;
    const valid = () => live() && mine === request.current && !edited.current;
    setLoadError("");
    client.skill(id).then((s) => { if (valid()) { setSaved(s); setDraft(s); } }).catch((e) => { if (valid()) setLoadError(errText(e)); });
  };

  useEffect(load, [id, isNew, online, generation]); // eslint-disable-line react-hooks/exhaustive-deps
  const release = useLeaveGuard(dirty, () => setDraft(saved));
  useEffect(() => { onEditingChange?.(dirty || busy); }, [dirty, busy, onEditingChange]);
  useEffect(() => () => onEditingChange?.(false), [onEditingChange]);

  const toolOwners = useMemo(() => {
    const map = new Map<string, Plugin>();
    for (const p of plugins ?? []) {
      for (const t of p.tools) map.set(t.name, p);
    }
    return map;
  }, [plugins]);

  const availableGroups = useMemo(() => {
    return (plugins ?? []).filter((p) => p.tools.length > 0 && p.category !== "channel");
  }, [plugins]);

  if (!draft) {
    return (
      <div className="page-content">
        {onBack && <button type="button" className="btn-ghost -ml-2 mb-3" onClick={onBack}><ArrowLeft className="h-4 w-4" />技能</button>}
        {!online && conn?.status.phase !== "connecting"
          ? <Empty icon={<Network className="h-6 w-6" />} title="设备未连接"><SourceBadge conn={conn} /></Empty>
          : loadError ? <>
            <p role="alert" className="mb-3 text-danger">{loadError}</p>
            <button className="btn-outline" onClick={load}>重试</button>
          </> : <Spinner className="h-4 w-4 text-muted" />}
      </div>
    );
  }

  const update = <K extends keyof Skill>(key: K, value: Skill[K]) =>
    setDraft((prev) => prev && { ...prev, [key]: value });

  const addTool = (name: string) => {
    const t = name.trim();
    if (t && !draft.tools.includes(t)) update("tools", [...draft.tools, t]);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !conn || (target && !target.canWrite)) return;
    const name = draft.name.trim();
    if (!name) {
      setError("请输入技能名称");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const payload = {
        name,
        description: draft.description.trim(),
        enabled: draft.enabled,
        tools: draft.tools,
        body: draft.body,
      };
      const res = isNew
        ? await client.createSkill({ ...payload, ...(draft.id.trim() ? { id: draft.id.trim() } : {}) })
        : await client.putSkill(id, payload);
      request.current++; // 作废保存前发出的读取
      release();
      setSaved(res);
      setDraft(res);
      await reloadList(conn);
      conn.events.emit({ type: "skill", skill_id: res.id });
      if (isNew) go("skills", res.id, device);
      toast(isNew ? "技能已创建" : "技能已保存", "ok");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!conn) return;
    setBusy(true);
    try {
      await client.deleteSkill(id);
      release();
      await reloadList(conn);
      conn.events.emit({ type: "skill", skill_id: id, deleted: true });
      go("skills", undefined, device);
      toast("技能已删除", "ok");
    } catch (e) {
      toast(errText(e), "error");
      setRemove(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-panel">
      <header className="editor-bar app-drag titlebar-end">
        {onBack && (
          <button type="button" onClick={onBack} className="icon-btn" aria-label="返回技能列表">
            <ArrowLeft className="h-4 w-4" />
          </button>
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          <h1 className="truncate">{isNew ? "新建技能" : saved?.name || draft.name}</h1>
          {!target?.showTarget && <SourceBadge conn={conn} />}
        </div>
        {!isNew && <span className="hidden font-mono text-2xs text-faint sm:inline">{id}</span>}
        <div className="flex items-center gap-2 text-[13px] text-muted">
          <Switch label="启用技能" disabled={readOnly} checked={draft.enabled} onChange={(v) => update("enabled", v)} />
          <span className="hidden sm:inline">{draft.enabled ? "已启用" : "已停用"}</span>
        </div>
        <button form="skill-form" className="btn-primary" disabled={readOnly || busy || (target ? !target.canWrite : !dirty)}>
          {busy && <Spinner />}
          {isNew ? "创建" : "保存"}
        </button>
      </header>
      {error && (
        <p className="border-b border-line bg-danger-soft px-5 py-2 text-[13px] text-danger" role="alert">
          {error}
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <form id="skill-form" onSubmit={save} className="page-content settings-form">
          <section>
            {target && <WriteTargetField target={target} onChange={target.pick} disabled={busy} />}
            <div className={cx("grid gap-4", isNew && "sm:grid-cols-[1fr_220px]")}>
              <Field label="名称" required>
                <input
                  className="input"
                  name="name"
                  required
                  autoComplete="off"
                  readOnly={readOnly}
                  value={draft.name}
                  placeholder="如：处理退换货"
                  onChange={(e) => update("name", e.target.value)}
                />
              </Field>
              {isNew && (
                <Field label="标识">
                  <input
                    className="input font-mono"
                    name="id"
                    autoComplete="off"
                    spellCheck={false}
                    pattern="[A-Za-z0-9][A-Za-z0-9_-]{0,63}"
                    value={draft.id}
                    placeholder="留空自动生成"
                    onChange={(e) => update("id", e.target.value)}
                  />
                </Field>
              )}
            </div>
            <Field label="触发条件">
              <input
                className="input"
                name="description"
                autoComplete="off"
                readOnly={readOnly}
                value={draft.description}
                placeholder="何时加载此技能，如：客户要求退货或换货时使用"
                onChange={(e) => update("description", e.target.value)}
              />
            </Field>
          </section>

          <section>
            <h2>关联底座工具</h2>
            {draft.tools.length > 0 && (
              <div className="flex flex-wrap gap-1.5" role="list" aria-label="已关联工具">
                {draft.tools.map((toolName) => {
                  const owner = toolOwners.get(toolName);
                  const isMcp = owner ? owner.kind === "mcp" : toolName.startsWith("mcp_");
                  const targetPage = isMcp ? "mcp" : "plugins";
                  const targetId = owner?.id ?? (toolName.startsWith("mcp_mcp-") ? toolName.slice(4).split("__")[0] : undefined);
                  const state = owner ? STATUS_DOT[owner.status] : { dot: "bg-faint", text: "未加载" };
                  return (
                    <span
                      key={toolName}
                      role="listitem"
                      className="inline-flex min-h-7 items-center gap-1.5 rounded-md border border-line bg-sunken pl-2 pr-1 text-2xs"
                    >
                      <a
                        href={href(targetPage, targetId, device)}
                        className="inline-flex items-center gap-1.5 py-0.5 text-fg hover:text-primary"
                        title={`${owner ? `${owner.name} · ` : ""}${state.text}（点击查看${isMcp ? " MCP" : "插件"}）`}
                      >
                        <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", state.dot)} aria-hidden />
                        <span className="font-mono" translate="no">{toolName}</span>
                        <ExternalLink className="h-3 w-3 shrink-0 text-faint" aria-hidden />
                      </a>
                      {!readOnly && <button
                        type="button"
                        className="rounded p-1 text-faint hover:bg-hover hover:text-fg"
                        aria-label={`移除工具 ${toolName}`}
                        onClick={() => update("tools", draft.tools.filter((t) => t !== toolName))}
                      >
                        <X className="h-3 w-3" aria-hidden />
                      </button>}
                    </span>
                  );
                })}
              </div>
            )}
            {!readOnly && <div className="flex flex-wrap gap-2">
              <Select
                wrapperClassName="w-full sm:w-64"
                aria-label="选择底座工具"
                value=""
                placeholder="从插件或 MCP 添加工具…"
                emptyText="暂无可添加工具"
                onChange={(v) => {
                  if (v) addTool(v);
                }}
                options={availableGroups.flatMap((p) => {
                  const rest = p.tools.filter((t) => !draft.tools.includes(t.name));
                  const group = `${p.name}${p.kind === "mcp" ? " (MCP)" : ""}`;
                  return rest.map((t) => ({ value: t.name, label: t.name, group }));
                })}
              />
              <div className="flex flex-1 items-center gap-2">
                <input
                  className="input min-w-40 flex-1 font-mono"
                  aria-label="输入工具名称"
                  placeholder="输入工具名回车添加"
                  spellCheck={false}
                  value={customTool}
                  onChange={(e) => setCustomTool(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addTool(customTool);
                      setCustomTool("");
                    }
                  }}
                />
                {customTool.trim() && (
                  <button
                    type="button"
                    className="btn-outline"
                    onClick={() => {
                      addTool(customTool);
                      setCustomTool("");
                    }}
                  >
                    添加
                  </button>
                )}
              </div>
            </div>}
          </section>

          <section>
            <div className="rounded-lg border border-line">
              <div className="flex items-center justify-between border-b border-line px-3 py-1.5">
                <span className="text-[13px] font-medium">流程正文（SKILL.md）</span>
                <div className="flex items-center gap-1" role="group" aria-label="编辑与预览切换">
                  <button
                    type="button"
                    aria-pressed={!preview}
                    className={cx("btn-ghost h-7 px-2 text-2xs", !preview && "bg-hover text-fg")}
                    onClick={() => setPreview(false)}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    aria-pressed={preview}
                    className={cx("btn-ghost h-7 px-2 text-2xs", preview && "bg-hover text-fg")}
                    onClick={() => setPreview(true)}
                  >
                    预览
                  </button>
                </div>
              </div>
              {preview ? (
                <div className="min-h-[280px] p-4">
                  {draft.body.trim() ? <Markdown text={draft.body} device={device} /> : <p className="text-muted">暂无内容</p>}
                </div>
              ) : (
                <textarea
                  className="block min-h-[280px] w-full resize-y bg-transparent p-3 font-mono text-[13px] leading-relaxed outline-none"
                  aria-label="流程正文（SKILL.md）"
                  name="body"
                  readOnly={readOnly}
                  value={draft.body}
                  onChange={(e) => update("body", e.target.value)}
                />
              )}
            </div>
          </section>

          {!isNew && !readOnly && (
            <section className="flex-row flex-wrap items-center justify-between gap-3">
              <h2>删除技能</h2>
              <button
                type="button"
                className="btn-outline text-danger"
                disabled={busy}
                onClick={() => setRemove(true)}
              >
                删除技能
              </button>
            </section>
          )}
        </form>
      </div>

      <Modal open={remove} onClose={() => !busy && setRemove(false)} title={`删除「${saved?.name ?? draft.name}」？`}>
        <p className="text-muted">删除后，工作区内的 SKILL.md 将被移除，AI 员工不再加载此流程。</p>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className="btn-ghost" disabled={busy} onClick={() => setRemove(false)}>取消</button>
          <button type="button" className="btn-danger" disabled={readOnly || busy} onClick={confirmDelete}>
            {busy && <Spinner />}
            确认删除
          </button>
        </div>
      </Modal>
    </div>
  );
}
