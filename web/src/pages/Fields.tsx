// 工作区级设置：工作区资料（#/workspace）与客户字段（#/fields）
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronRight, Ellipsis, EyeOff, GripVertical, Network, Plus, TableProperties, Trash2, Undo2, X } from "lucide-react";
import {
  AI_ACCESS_LABEL, ApiError, canHideField, errCode, errText, FIELD_KIND_LABEL, fieldKind, fieldOrder, isEmptyValue, isSystemField, isUnconfirmed,
  moveField, optionChanges, optionsProblem, placeField, placementOf, requestIds, useDeviceConn, useLegacySchema, useSchema, useScopedOnlineConns, useWorkspace, valueProblem,
  type DeviceConn, type FieldAiAccess, type FieldCreate, type FieldKind, type FieldOrderItem, type FieldPlacement, type FieldSpec, type FieldUsage,
  type OptionRow, type OptionTone, type WorkspaceInfo,
} from "../core";
import { cx, DeviceBadge, Empty, FieldInput, guardLeave, Modal, Popover, ReadOnlyBadge, Select, Spinner, Switch, toast, useLeaveGuard, useMedia } from "../ui";
import { Field, FormRow } from "./Inbox";

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 编辑期间别处保存了新版本：不覆盖草稿，由用户决定 */
function StaleNotice({ text, onLoad, onKeep, children }: { text: string; onLoad: () => void; onKeep?: () => void; children?: ReactNode }) {
  return <div role="status" className="rounded-lg border border-warn/30 bg-warn-soft px-3 py-2.5 text-[13px]">
    <p className="font-medium text-warn">{text}</p>
    {children}
    <div className="mt-2 flex flex-wrap gap-2">
      <button type="button" className="btn-outline" onClick={onLoad}>载入最新版本</button>
      {onKeep && <button type="button" className="btn-ghost" onClick={onKeep}>保留我的修改</button>}
    </div>
  </div>;
}

function LoadState({ status, error, what, onRetry }: { status: string; error: string | null; what: string; onRetry: () => void }) {
  if (status === "loading") return <div className="flex h-40 items-center justify-center text-muted"><Spinner /></div>;
  if (status === "error") return <p role="alert" className="text-danger">{what}加载失败：{error} <button type="button" className="btn-outline" onClick={onRetry}>重试</button></p>;
  return <Empty icon={<Network className="h-6 w-6" />} title="设备未连接" />;
}

// ---------------------------------------------------------------- 工作区

const PRESET_LABEL: Record<WorkspaceInfo["preset"], string> = { general: "通用", rider: "岗位与面试" };
const MODULE_LABEL: Record<string, string> = { jobs: "岗位", interview: "面试" };
const NAME_MAX = 80, DESCRIPTION_MAX = 200;

export function WorkspaceSettings() {
  const routeConn = useDeviceConn();
  const scopedConns = useScopedOnlineConns();
  const targets = scopedConns.length ? scopedConns : routeConn ? [routeConn] : [];
  const isMulti = targets.length > 1;
  return (
    <div className="h-full overflow-y-auto bg-panel">
      <div className="page-content settings-form">
        <header className="page-heading mb-0">
          <h1>工作区</h1>
        </header>
        {!targets.length ? (
          <LoadState status="offline" error={null} what="工作区信息" onRetry={() => {}} />
        ) : (
          <div className={cx("flex flex-col", isMulti && "gap-8")}>
            {targets.map((c) => (
              <WorkspaceServerSection key={`${c.key}:${c.identityKey}`} conn={c} showDevice={isMulti} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function WorkspaceServerSection({ conn, showDevice }: { conn: DeviceConn; showDevice: boolean }) {
  const view = useWorkspace(conn.key);
  const readOnly = !conn.canOperate;
  return (
    <div className={cx("flex flex-col gap-5", showDevice && "rounded-xl border border-line bg-panel p-5")}>
      {(showDevice || (view.info && (view.legacy || readOnly))) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {showDevice ? <DeviceBadge name={conn.name} platform={conn.platform} /> : <span />}
          {view.info && (view.legacy ? <span className="quiet-badge">需更新此设备</span> : readOnly && <ReadOnlyBadge />)}
        </div>
      )}
      {view.info ? <>
        {view.error && <LoadState status="error" error={view.error} what="工作区信息" onRetry={() => void conn.workspace.loadWorkspace()} />}
        {!view.legacy && <WorkspaceForm conn={conn} info={view.info} readOnly={readOnly} />}
        <section>
          <h2>功能</h2>
          <dl className="divide-y divide-line text-[13px]">
            {[["预设", PRESET_LABEL[view.info.preset]], ["已启用模块", view.modules.map((m) => MODULE_LABEL[m] ?? m).join("、") || "无"]].map(([k, v]) => (
              <div key={k} className="flex items-center justify-between gap-3 py-2.5"><dt>{k}</dt><dd className="text-muted">{v}</dd></div>
            ))}
          </dl>
        </section>
      </> : <LoadState status={view.status} error={view.error} what="工作区信息" onRetry={() => void conn.workspace.loadWorkspace()} />}
    </div>
  );
}

function WorkspaceForm({ conn, info, readOnly }: { conn: DeviceConn; info: WorkspaceInfo; readOnly: boolean }) {
  const pick = ({ name, description }: WorkspaceInfo) => ({ name, description });
  const [base, setBase] = useState(info);
  const [draft, setDraft] = useState(() => pick(info));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const dirty = !same(draft, pick(base));
  const changed = !same(pick(info), pick(base));
  const load = (next: WorkspaceInfo) => { setBase(next); setDraft(pick(next)); setErr(""); };
  useLeaveGuard(dirty, () => setDraft(pick(base)));
  useEffect(() => {
    if (info.revision === base.revision) return;
    if (!dirty) load(info);
    else if (!changed) setBase(info); // 名称和说明没变，只是版本号前进
  }, [info, base, dirty, changed]);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !dirty) return;
    setBusy(true);
    setErr("");
    try {
      const next = await conn.client.patchWorkspace({
        revision: base.revision,
        ...(draft.name !== base.name ? { name: draft.name.trim() } : {}),
        ...(draft.description !== base.description ? { description: draft.description.trim() } : {}),
      });
      load(next);
      conn.workspace.applyWorkspace(next);
      toast("工作区已保存", "ok");
    } catch (error) {
      const conflict = errCode(error) === "REVISION_CONFLICT";
      if (conflict || isUnconfirmed(error)) await conn.workspace.loadWorkspace();
      setErr(conflict ? "保存前已有新版本，你的修改已保留" : errText(error));
    } finally {
      setBusy(false);
    }
  };
  const counter = (n: number, max: number) => <span className={cx(n >= max && "text-warn")}>{n}/{max}</span>;
  return (
    <form onSubmit={save} className="flex flex-col gap-4">
      <fieldset disabled={readOnly || busy} className="contents">
        {dirty && changed && <StaleNotice text="有新版本" onLoad={() => load(info)} onKeep={() => { setBase(info); setErr(""); }}>
          <p className="mt-1 break-words">{info.name || "未命名"}</p>
          {info.description && <p className="mt-0.5 break-words text-muted">{info.description}</p>}
        </StaleNotice>}
        <FormRow label="名称" hint={counter(draft.name.length, NAME_MAX)}>
          <input className="input" name="workspace-name" aria-label="名称" autoComplete="off" maxLength={NAME_MAX} value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        </FormRow>
        <FormRow label="业务说明" hint={counter(draft.description.length, DESCRIPTION_MAX)}>
          <textarea className="input h-24 resize-none py-2" name="workspace-description" aria-label="业务说明" maxLength={DESCRIPTION_MAX} value={draft.description}
            onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
        </FormRow>
        {err && <p className="text-[13px] text-danger" role="alert">{err}</p>}
        {!readOnly && <button className="btn-primary self-start" disabled={!dirty || busy}>{busy && <Spinner className="h-3.5 w-3.5" />}保存</button>}
      </fieldset>
    </form>
  );
}

// ---------------------------------------------------------------- 客户字段

const GROUPS: [FieldPlacement, string][] = [["key", "关键信息"], ["more", "更多信息"]];
const groupLabel = (p: FieldPlacement) => (p === "key" ? "关键信息" : "更多信息");
const NEW = Symbol("new");
type Selection = string | typeof NEW | null;

export default function Fields() {
  const routeConn = useDeviceConn();
  const scopedConns = useScopedOnlineConns();
  const targets = scopedConns.length ? scopedConns : routeConn ? [routeConn] : [];
  if (targets.length <= 1) {
    return <FieldsSingle key={targets[0]?.identityKey ?? "none"} conn={targets[0]} />;
  }
  return (
    <div className="h-full overflow-y-auto bg-panel">
      <div className="page-content flex flex-col gap-6">
        <header className="page-heading mb-0">
          <h1>客户字段</h1>
        </header>
        {targets.map((c) => (
          <FieldsSingle key={`${c.key}:${c.identityKey}`} conn={c} embedded />
        ))}
      </div>
    </div>
  );
}

function FieldsSingle({ conn, embedded = false }: { conn?: DeviceConn; embedded?: boolean }) {
  const view = useSchema(conn?.key);
  const docked = useMedia("(min-width: 1024px)") && !embedded;
  const legacyConns = useMemo(() => (conn ? [conn] : []), [conn]);
  useLegacySchema(legacyConns);
  const [selected, setSelected] = useState<Selection>(null);
  const [pendingOrder, setPendingOrder] = useState<FieldOrderItem[] | null>(null);
  const [deleting, setDeleting] = useState<FieldSpec | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState<{ name: string; over?: { placement: FieldPlacement; before: string | null } } | null>(null);
  const [announce, setAnnounce] = useState("");
  const queue = useRef<{ saving: boolean; next: FieldOrderItem[] | null }>({ saving: false, next: null });
  const refocus = useRef<string | null>(null);
  const modern = !!conn && !!view.payload && !view.legacy;
  const readOnly = !modern || !conn.canOperate;

  // 未单独设置的属性用服务端合并后的默认值展示
  const fields = useMemo(() => {
    const effective = new Map(view.payload?.effective_fields.map((f) => [f.name, f]));
    return (view.payload?.fields ?? []).map((f): FieldSpec => ({ ...effective.get(f.name), ...f }));
  }, [view.payload]);
  const byName = useMemo(() => new Map(fields.map((f) => [f.name, f])), [fields]);
  const saved = useMemo(() => fieldOrder(fields), [fields]);
  // 排序保存期间若有字段增减，以服务端列表为准
  const order = pendingOrder && same(pendingOrder.map((i) => i.name).sort(), saved.map((i) => i.name).sort()) ? pendingOrder : saved;
  const hidden = fields.filter((f) => f.hidden && f.name !== "id");

  useLayoutEffect(() => {
    if (!refocus.current) return;
    document.getElementById(`field-${conn?.key ?? "local"}-${refocus.current}`)?.focus({ preventScroll: true });
    refocus.current = null;
  }, [order, conn?.key]);

  /** 先按新顺序显示，再依次保存；失败回到服务端顺序 */
  const reorder = async (items: FieldOrderItem[]) => {
    if (!conn || readOnly || same(items, order)) return;
    setPendingOrder(items);
    if (queue.current.saving) { queue.current.next = items; return; }
    queue.current.saving = true;
    try {
      for (let next: FieldOrderItem[] | null = items; next; next = queue.current.next) {
        queue.current.next = null;
        conn.workspace.applySchema(await conn.client.reorderFields({ revision: conn.workspace.state.schema.data!.revision, items: next }));
      }
    } catch (e) {
      const conflict = errCode(e) === "REVISION_CONFLICT";
      if (conflict || isUnconfirmed(e)) void conn.workspace.loadSchema();
      toast(conflict ? "字段已在别处更新，顺序未保存" : `顺序未保存：${errText(e)}`, "error");
    } finally {
      queue.current = { saving: false, next: null };
      setPendingOrder(null);
    }
  };
  const move = (name: string, dir: -1 | 1) => {
    const next = moveField(order, name, dir);
    if (same(next, order)) return;
    refocus.current = name;
    const item = next.find((i) => i.name === name)!;
    const peers = next.filter((i) => i.placement === item.placement);
    setAnnounce(`${byName.get(name)?.label} 已移到${groupLabel(item.placement)}第 ${peers.indexOf(item) + 1} 位`);
    void reorder(next);
  };
  const setHidden = (f: FieldSpec, value: boolean) => {
    const run = async () => {
      if (!conn || busy || !view.payload) return;
      setBusy(true);
      try {
        conn.workspace.applySchema(await conn.client.patchField(f.name, { revision: view.payload.revision, changes: { hidden: value } }));
        if (value && selected === f.name) setSelected(null);
        toast(value ? `已停用「${f.label}」，已有数据保留` : `已恢复「${f.label}」`, "ok");
      } catch (e) {
        if (errCode(e) === "REVISION_CONFLICT" || isUnconfirmed(e)) void conn.workspace.loadSchema();
        toast(errText(e), "error");
      } finally { setBusy(false); }
    };
    if (value && selected === f.name) guardLeave(() => void run());
    else void run();
  };
  const select = (next: Selection) => { if (next !== selected) guardLeave(() => setSelected(next)); };

  const dropAt = (e: DragEvent<HTMLElement>, placement: FieldPlacement, index: number, names: string[]) => {
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    const box = e.currentTarget.getBoundingClientRect();
    const before = (index < 0 ? null : names[e.clientY > box.top + box.height / 2 ? index + 1 : index]) ?? null;
    if (drag.over?.placement !== placement || drag.over.before !== before) setDrag({ ...drag, over: { placement, before } });
  };
  const drop = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (drag?.over) void reorder(placeField(order, drag.name, drag.over.placement, drag.over.before));
    setDrag(null);
  };

  const editor = conn && view.payload && selected !== null && (
    <FieldEditor key={selected === NEW ? "new" : `field:${selected}`} conn={conn} fields={fields} revision={view.payload.revision}
      name={selected === NEW ? null : selected} readOnly={readOnly} onCreated={setSelected} onClose={() => select(null)} />
  );
  const editorTitle = selected === NEW ? "新建字段" : (typeof selected === "string" && byName.get(selected)?.label) || "字段";

  const content = (
    <div className={cx(embedded ? "rounded-xl border border-line bg-panel p-5" : "page-content")}>
      <header className={cx(embedded ? "mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3" : "page-heading")}>
        {embedded && conn ? <DeviceBadge name={conn.name} platform={conn.platform} /> : <h1>客户字段</h1>}
        <div className="flex items-center gap-2">
          {view.legacy || (conn?.info && !conn.info.capabilities?.includes("client_schema_v1")) ? <span className="quiet-badge">需更新此设备</span>
            : view.payload && readOnly ? <ReadOnlyBadge />
            : view.payload && <button type="button" className="btn-primary" onClick={() => select(NEW)}><Plus className="h-4 w-4" aria-hidden />新建字段</button>}
        </div>
      </header>
      <p className="sr-only" role="status">{announce}</p>
      {view.payload && view.error && <div className="mb-4"><LoadState status="error" error={view.error} what="客户字段" onRetry={() => void conn?.workspace.loadSchema()} /></div>}
      {!view.payload ? (
        conn?.info && !conn.info.capabilities?.includes("client_schema_v1") && conn.status.phase === "online"
          ? <Empty icon={<TableProperties className="h-6 w-6" />} title="更新此设备后可查看和编辑字段" />
          : <LoadState status={view.status} error={view.error} what="客户字段" onRetry={() => void conn?.workspace.loadSchema()} />
      ) : <>
        {GROUPS.map(([placement, title]) => {
          const names = order.filter((i) => i.placement === placement).map((i) => i.name);
          return <section key={placement} className="mb-6" aria-label={title}>
            <h2 className="mb-1 px-2 text-2xs font-medium text-faint">{title}</h2>
            <ul className="min-h-10 rounded-lg" onDragOver={(e) => dropAt(e, placement, -1, names)} onDrop={drop}>
              {names.map((name, index) => {
                const f = byName.get(name);
                if (!f) return null;
                const on = selected === name;
                const mark = drag?.over?.placement === placement && drag.over.before === name;
                return <li key={name} draggable={!readOnly} className={cx("group/row relative flex min-h-11 items-center gap-1 rounded-lg pr-1 transition-colors", on ? "bg-select" : "hover:bg-hover", drag?.name === name && "opacity-50")}
                  onDragStart={(e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", name); setDrag({ name }); }}
                  onDragEnd={() => setDrag(null)} onDragOver={(e) => dropAt(e, placement, index, names)} onDrop={drop}>
                  {mark && <span aria-hidden className="absolute inset-x-0 -top-px h-0.5 rounded-full bg-primary" />}
                  {drag?.over?.placement === placement && drag.over.before === null && index === names.length - 1 && <span aria-hidden className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-primary" />}
                  {readOnly ? <span className="w-2" /> : <GripVertical aria-hidden className="h-4 w-4 shrink-0 cursor-grab text-faint opacity-0 group-hover/row:opacity-100 [@media(pointer:coarse)]:hidden" />}
                  <button type="button" id={`field-${conn?.key ?? "local"}-${name}`} aria-current={on || undefined} aria-keyshortcuts={readOnly ? undefined : "Alt+ArrowUp Alt+ArrowDown"}
                    className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg px-1 text-left text-[13px]" onClick={() => select(name)}
                    onKeyDown={(e: KeyboardEvent) => {
                      if (readOnly || !e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
                      e.preventDefault();
                      move(name, e.key === "ArrowUp" ? -1 : 1);
                    }}>
                    <span className="min-w-0 truncate font-medium">{f.label}{f.required && <span className="text-danger" title="必填"> *<span className="sr-only">必填</span></span>}</span>
                    <span className="ml-auto shrink-0 text-2xs text-faint">{FIELD_KIND_LABEL[fieldKind(f)]}</span>
                  </button>
                  {!readOnly && <div className="relative shrink-0">
                    <button type="button" className="icon-btn" aria-label={`${f.label} 的操作`} aria-haspopup="menu" aria-expanded={menu === name}
                      onClick={() => setMenu(menu === name ? null : name)}><Ellipsis className="h-4 w-4" aria-hidden /></button>
                    <Popover open={menu === name} onClose={() => setMenu(null)} className="right-0 top-full mt-1 w-44">
                      <button type="button" role="menuitem" tabIndex={-1} className="popover-action" disabled={same(moveField(order, name, -1), order)} onClick={() => { setMenu(null); move(name, -1); }}><ArrowUp className="h-4 w-4" aria-hidden />上移</button>
                      <button type="button" role="menuitem" tabIndex={-1} className="popover-action" disabled={same(moveField(order, name, 1), order)} onClick={() => { setMenu(null); move(name, 1); }}><ArrowDown className="h-4 w-4" aria-hidden />下移</button>
                      {GROUPS.filter(([p]) => p !== placement).map(([p, label]) => <button key={p} type="button" role="menuitem" tabIndex={-1} className="popover-action"
                        onClick={() => { setMenu(null); refocus.current = name; void reorder(placeField(order, name, p, null)); }}><ChevronRight className="h-4 w-4" aria-hidden />移到{label}</button>)}
                      {canHideField(f) && <button type="button" role="menuitem" tabIndex={-1} className="popover-action" disabled={busy} onClick={() => { setMenu(null); setHidden(f, true); }}><EyeOff className="h-4 w-4" aria-hidden />停用</button>}
                    </Popover>
                  </div>}
                </li>;
              })}
              {!names.length && <li className={cx("flex h-11 items-center rounded-lg border border-dashed px-3 text-2xs text-faint", drag?.over?.placement === placement ? "border-primary" : "border-line")}>暂无</li>}
            </ul>
          </section>;
        })}
        {hidden.length > 0 && <details className="group">
          <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1 rounded-lg px-2 text-2xs font-medium text-faint hover:text-fg [&::-webkit-details-marker]:hidden [@media(pointer:coarse)]:min-h-11">
            <ChevronRight className="h-3.5 w-3.5 transition-transform group-open:rotate-90" aria-hidden />已停用 {hidden.length}
          </summary>
          <ul>
            {hidden.map((f) => <li key={f.name} className="flex min-h-11 items-center gap-1 rounded-lg px-3 text-[13px] text-muted">
              <span className="min-w-0 flex-1 truncate">{f.label}</span>
              {!readOnly && <>
                <button type="button" className="btn-ghost shrink-0" disabled={busy} aria-label={`恢复 ${f.label}`} onClick={() => setHidden(f, false)}><Undo2 className="h-4 w-4" aria-hidden />恢复</button>
                {!isSystemField(f) && <button type="button" className="icon-btn shrink-0" aria-label={`删除 ${f.label}`} title="删除" onClick={() => setDeleting(f)}><Trash2 className="h-4 w-4" aria-hidden /></button>}
              </>}
            </li>)}
          </ul>
        </details>}
      </>}
    </div>
  );

  if (embedded) {
    return (
      <>
        {content}
        {editor && <Modal open title={conn ? `${editorTitle} · ${conn.name}` : editorTitle} width={480} onClose={() => select(null)}>{editor}</Modal>}
        {deleting && conn && <DeleteDialog conn={conn} spec={byName.get(deleting.name) ?? deleting} onClose={() => setDeleting(null)} />}
      </>
    );
  }

  return (
    <div className="flex h-full min-h-0 bg-panel">
      <div className="min-w-0 flex-1 overflow-y-auto">{content}</div>
      {editor && (docked
        ? <aside aria-label="字段设置" className="flex w-[360px] shrink-0 flex-col border-l border-line">
            <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-line pl-5 pr-3">
              <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold">{editorTitle}</h2>
              <button type="button" className="icon-btn" aria-label="关闭" onClick={() => select(null)}><X className="h-4 w-4" aria-hidden /></button>
            </header>
            {editor}
          </aside>
        : <Modal open fullScreen title={editorTitle} onClose={() => select(null)}>{editor}</Modal>)}
      {deleting && conn && <DeleteDialog conn={conn} spec={byName.get(deleting.name) ?? deleting} onClose={() => setDeleting(null)} />}
    </div>
  );
}

// ---------------------------------------------------------------- 字段编辑

const KINDS: FieldKind[] = ["string", "number", "enum", "multi", "date", "bool", "tags"];
const TONES: [OptionTone, string, string][] = [
  ["gray", "灰", "bg-faint"], ["blue", "蓝", "bg-primary"], ["ok", "绿", "bg-ok"], ["warn", "黄", "bg-warn"], ["danger", "红", "bg-danger"],
];
const LABEL_MAX = 40;

interface DraftOption extends OptionRow { id: number; tone: OptionTone }
interface Draft {
  label: string; kind: FieldKind; options: DraftOption[]; def: unknown;
  required: boolean; in_table: boolean; ai_access: FieldAiAccess; placement: FieldPlacement;
}
let optionId = 0;
const newOption = (): DraftOption => ({ id: ++optionId, value: "", tone: "gray" });
const toDraft = (f?: FieldSpec): Draft => f ? {
  label: f.label, kind: fieldKind(f), def: f.default ?? null, required: !!f.required, in_table: !!f.in_table,
  ai_access: f.ai_access ?? "none", placement: placementOf(f),
  options: (f.options ?? []).map((value) => ({ id: ++optionId, value, original: value, tone: f.option_tones?.[value] ?? "gray" })),
} : { label: "", kind: "string", options: [], def: null, required: false, in_table: false, ai_access: "none", placement: "more" };
const hasOptions = (kind: FieldKind) => kind === "enum" || kind === "multi";
/** 草稿转为字段属性；两次转换结果可直接比较得出改动 */
function toProps(d: Draft, toned: boolean) {
  const values = hasOptions(d.kind) ? d.options.map((o) => o.value.trim()) : [];
  return {
    label: d.label.trim(),
    type: d.kind === "multi" || d.kind === "tags" ? "list" as const : d.kind,
    options: values,
    option_tones: (d.kind === "enum" && (toned || d.options.some((o) => o.tone !== "gray"))
      ? Object.fromEntries(d.options.map((o) => [o.value.trim(), o.tone])) : {}) as Record<string, OptionTone>,
    default: isEmptyValue(d.def) ? null : d.def,
    required: d.required, in_table: d.in_table, ai_access: d.ai_access, placement: d.placement,
  };
}
type Props = ReturnType<typeof toProps>;

interface Affected { option: string; count: number; suggested?: string }
/** 409 OPTIONS_IN_USE 的 usage：选项 → 人数 */
function usageCounts(raw: unknown): Record<string, number> {
  const source = raw && typeof raw === "object" && "options" in raw && raw.options && typeof raw.options === "object" ? raw.options : raw;
  return Object.fromEntries(Object.entries(source ?? {}).filter((e): e is [string, number] => typeof e[1] === "number"));
}

function FieldEditor({ conn, fields, revision, name, readOnly, onCreated, onClose }: {
  conn: DeviceConn; fields: FieldSpec[]; revision: string; name: string | null; readOnly: boolean;
  onCreated: (name: string) => void; onClose: () => void;
}) {
  const latest = name === null ? undefined : fields.find((f) => f.name === name);
  const [base, setBase] = useState({ spec: latest, revision });
  const [draft, setDraft] = useState(() => toDraft(latest));
  const [usage, setUsage] = useState<FieldUsage | null>(null);
  const [usageError, setUsageError] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [affected, setAffected] = useState<Affected[] | null>(null);
  const nextId = useRef(requestIds());
  const isNew = name === null;
  const spec = base.spec;
  const toned = Object.keys(spec?.option_tones ?? {}).length > 0;
  const initial = useMemo(() => toProps(toDraft(spec), toned), [spec, toned]);
  const props = toProps(draft, toned);
  const changes = Object.fromEntries((Object.keys(props) as (keyof Props)[]).filter((k) => !same(props[k], initial[k])).map((k) => [k, props[k]])) as Partial<Props>;
  const dirty = !same(props, initial);
  const changed = !isNew && !!latest && !same(latest, spec);
  const removed = !isNew && !latest;
  const load = (next: FieldSpec | undefined, rev: string) => { setBase({ spec: next, revision: rev }); setDraft(toDraft(next)); setErr(""); };
  useLeaveGuard(dirty, () => setDraft(toDraft(spec)));

  useEffect(() => {
    if (isNew || !latest || base.revision === revision) return;
    if (!changed) setBase({ spec: latest, revision }); // 改的是别的字段，跟上版本号即可
    else if (!dirty) load(latest, revision);
  }, [isNew, latest, revision, base, changed, dirty]);

  const loadUsage = async () => {
    if (name === null) return null;
    setUsageError("");
    try {
      const next = await conn.client.fieldUsage(name);
      setUsage(next);
      return next;
    } catch (e) {
      setUsageError(errText(e));
      throw e;
    }
  };
  useEffect(() => {
    if (!readOnly) void loadUsage().catch(() => { /* 已显示错误，类型保持锁定 */ });
  }, [name, readOnly]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (patch: Partial<Draft>) => { setDraft((d) => ({ ...d, ...patch })); setErr(""); };
  const savedKind = spec ? fieldKind(spec) : null;
  const system = !!spec && isSystemField(spec);
  const isChannel = name === "channel", isName = name === "name";
  // 已有数据时只允许整数改数字；人数未知时先按有数据处理
  const locked = !isNew && (system || !usage || usage.filled > 0);
  const kinds: FieldKind[] = system ? [draft.kind]
    : locked ? (savedKind === "int" && usage ? ["int", "number"] : [savedKind!])
    : [...(savedKind === "int" ? ["int" as const] : []), ...KINDS];
  const setKind = (kind: FieldKind) => set({
    kind, def: null,
    options: hasOptions(kind) ? (draft.options.length ? draft.options : [newOption()]) : savedKind && hasOptions(savedKind) ? draft.options : [],
  });
  const mapDefault = (from: string, to: string | null) => {
    if (Array.isArray(draft.def)) return draft.def.flatMap((v) => (v === from ? (to ? [to] : []) : [v]));
    return draft.def === from && from ? to : draft.def;
  };
  const editOption = (o: DraftOption, patch: Partial<DraftOption>) => set({
    options: draft.options.map((x) => (x.id === o.id ? { ...x, ...patch } : x)),
    def: patch.value === undefined ? draft.def : mapDefault(o.value, patch.value),
  });
  const shiftOption = (index: number, dir: -1 | 1) => {
    const options = [...draft.options];
    [options[index], options[index + dir]] = [options[index + dir], options[index]];
    set({ options });
  };

  const previous = spec?.options ?? [];
  const problem = () => {
    if (!props.label) return "请填写名称";
    if (fields.some((f) => f.name !== name && f.label === props.label)) return "已有同名字段";
    if (hasOptions(draft.kind) && !isChannel) {
      if (!draft.options.length) return "至少添加一个选项";
      const bad = optionsProblem(previous, draft.options);
      if (bad) return bad;
    }
    const bad = valueProblem({ name: "", label: "默认值", editable: true, type: props.type, options: props.options }, props.default);
    return bad && `默认值：${bad}`;
  };
  const affectedBy = (counts: Record<string, number>): Affected[] => {
    const diff = optionChanges(previous, hasOptions(draft.kind) ? draft.options : []);
    return [
      ...Object.entries(diff.renamed).map(([option, suggested]) => ({ option, suggested, count: counts[option] ?? 0 })),
      ...diff.removed.map((option) => ({ option, count: counts[option] ?? 0 })),
    ].filter((a) => a.count > 0);
  };

  const submit = async (replacements?: Record<string, string | null>) => {
    const invalid = problem();
    if (invalid) return setErr(invalid);
    setBusy(true);
    setErr("");
    try {
      if (isNew) {
        const { options, option_tones, default: def, ...rest } = props;
        const body: Omit<FieldCreate, "request_id"> = {
          revision,
          field: {
            ...rest, editable: true,
            ...(options.length ? { options } : {}),
            ...(Object.keys(option_tones).length ? { option_tones } : {}),
            ...(def === null ? {} : { default: def }),
          },
        };
        const { created, ...payload } = await conn.client.createField({ ...body, request_id: nextId.current(body) });
        load(undefined, payload.revision);
        conn.workspace.applySchema(payload);
        toast(`已添加「${created.label}」`, "ok");
        onCreated(created.name);
        return;
      }
      if (changes.options && !replacements && previous.length) {
        const hit = affectedBy(usageCounts((await loadUsage())?.options));
        if (hit.length) return setAffected(hit);
      }
      const payload = await conn.client.patchField(name, { revision: base.revision, changes, ...(replacements ? { replacements } : {}) });
      const merged = { ...payload.effective_fields.find((f) => f.name === name), ...payload.fields.find((f) => f.name === name) } as FieldSpec;
      setAffected(null);
      load(merged, payload.revision);
      conn.workspace.applySchema(payload);
      toast("字段已保存", "ok");
      void loadUsage().catch(() => {});
    } catch (e) {
      setAffected(null);
      const code = errCode(e);
      if (code === "OPTIONS_IN_USE" && e instanceof ApiError) {
        const hit = affectedBy(usageCounts(e.data?.usage));
        if (hit.length) return setAffected(hit);
      }
      if (code === "TYPE_LOCKED") void loadUsage().catch(() => {});
      if (code === "REVISION_CONFLICT" || isUnconfirmed(e)) await conn.workspace.loadSchema();
      setErr(code === "REVISION_CONFLICT" ? "字段已在别处更新，你的修改已保留，请核对后再次保存" : errText(e));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (key: "required" | "in_table", label: string, disabled = false) => (
    <div className="flex min-h-9 items-center justify-between gap-3 text-[13px] [@media(pointer:coarse)]:min-h-11">
      <span>{label}</span><Switch label={label} checked={draft[key]} disabled={disabled} onChange={(v) => set({ [key]: v })} />
    </div>
  );
  return <>
    <form className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => { e.preventDefault(); if (!busy && dirty && !removed) void submit(); }}>
      <div className="min-h-0 flex-1 overflow-y-auto p-5">
        <fieldset disabled={readOnly || busy} className="flex min-w-0 flex-col gap-4">
          {removed && <p role="status" className="rounded-lg bg-warn-soft px-3 py-2 text-[13px] text-warn">此字段已在别处删除</p>}
          {changed && dirty && <StaleNotice text="有新版本" onLoad={() => load(latest, revision)} onKeep={() => { setBase({ spec: latest, revision }); setErr(""); }} />}
          <Field label="名称" required>
            <input className="input" name="field-label" data-autofocus={isNew || undefined} autoComplete="off" maxLength={LABEL_MAX} value={draft.label} onChange={(e) => set({ label: e.target.value })} />
          </Field>
          <Field label="类型">
            <Select
              value={draft.kind}
              disabled={kinds.length < 2}
              onChange={(v) => setKind(v as FieldKind)}
              options={kinds.map((k) => ({ value: k, label: FIELD_KIND_LABEL[k] }))}
            />
          </Field>
          {!isNew && !readOnly && !system && (usageError
            ? <p className="-mt-2 text-2xs text-danger" role="alert">{usageError} <button type="button" className="underline underline-offset-2" onClick={() => void loadUsage().catch(() => {})}>重试</button></p>
            : usage && usage.filled > 0 && <p className="-mt-2 text-2xs text-faint">{usage.filled} 位客户已填写{kinds.length < 2 ? "，不能更改类型" : ""}</p>)}
          {hasOptions(draft.kind) && !isChannel && <FormRow label="选项" required>
            <ul className="flex flex-col gap-1.5">
              {draft.options.map((o, i) => <li key={o.id} className="flex items-center gap-1">
                {draft.kind === "enum" && (
                  <Select
                    variant="custom"
                    chevron={false}
                    matchWidth={false}
                    menuClassName="w-28"
                    title="颜色"
                    aria-label={`${o.value || `选项 ${i + 1}`} 的颜色`}
                    className="flex h-9 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md hover:bg-hover aria-expanded:bg-hover disabled:cursor-not-allowed disabled:opacity-60 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:w-10"
                    value={o.tone}
                    onChange={(v) => editOption(o, { tone: v as OptionTone })}
                    options={TONES.map(([tone, label, dot]) => ({
                      value: tone,
                      label,
                      content: (
                        <span className="flex items-center gap-2">
                          <span aria-hidden className={cx("h-2.5 w-2.5 shrink-0 rounded-full", dot)} />
                          <span>{label}</span>
                        </span>
                      ),
                    }))}
                  >
                    <span aria-hidden className={cx("h-3 w-3 rounded-full", TONES.find(([t]) => t === o.tone)?.[2])} />
                  </Select>
                )}
                <input className="input min-w-0 flex-1" aria-label={`选项 ${i + 1}`} value={o.value} onChange={(e) => editOption(o, { value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                    e.preventDefault();
                    set({ options: [...draft.options.slice(0, i + 1), newOption(), ...draft.options.slice(i + 1)] });
                  }} />
                <button type="button" className="icon-btn h-8 w-7 shrink-0" aria-label={`上移 ${o.value || `选项 ${i + 1}`}`} disabled={i === 0} onClick={() => shiftOption(i, -1)}><ArrowUp className="h-3.5 w-3.5" aria-hidden /></button>
                <button type="button" className="icon-btn h-8 w-7 shrink-0" aria-label={`下移 ${o.value || `选项 ${i + 1}`}`} disabled={i === draft.options.length - 1} onClick={() => shiftOption(i, 1)}><ArrowDown className="h-3.5 w-3.5" aria-hidden /></button>
                <button type="button" className="icon-btn h-8 w-7 shrink-0" aria-label={`删除 ${o.value || `选项 ${i + 1}`}`}
                  onClick={() => set({ options: draft.options.filter((x) => x.id !== o.id), def: mapDefault(o.value, null) })}><X className="h-3.5 w-3.5" aria-hidden /></button>
              </li>)}
            </ul>
            <button type="button" className="btn-ghost mt-1.5 px-2" onClick={() => set({ options: [...draft.options, newOption()] })}><Plus className="h-4 w-4" aria-hidden />添加选项</button>
          </FormRow>}
          {!isChannel && !isName && <FormRow label="默认值">
            <FieldInput key={draft.kind} disabled={readOnly || busy} value={draft.def} onChange={(def) => set({ def })}
              spec={{ name: "default", label: "默认值", type: props.type, options: hasOptions(draft.kind) ? props.options.filter(Boolean) : undefined }} />
          </FormRow>}
          <Field label="位置">
            <Select
              value={draft.placement}
              onChange={(v) => set({ placement: v as FieldPlacement })}
              options={GROUPS.map(([p, label]) => ({ value: p, label }))}
            />
          </Field>
          <Field label="AI 权限">
            <Select
              value={draft.ai_access}
              onChange={(v) => set({ ai_access: v as FieldAiAccess })}
              options={(Object.keys(AI_ACCESS_LABEL) as FieldAiAccess[])
                .filter((a) => a !== "write" || !spec || spec.editable || draft.ai_access === a)
                .map((a) => ({ value: a, label: AI_ACCESS_LABEL[a] }))}
            />
          </Field>
          <div>
            {!isChannel && toggle("required", "必填", readOnly || busy || isName)}
            {!isName && !isChannel && toggle("in_table", "在列表显示", readOnly || busy)}
          </div>
        </fieldset>
      </div>
      {!readOnly && <footer className="shrink-0 border-t border-line p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        {err && <p className="mb-3 text-[13px] text-danger" role="alert">{err}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>取消</button>
          <button className="btn-primary" disabled={!dirty || busy || removed}>{busy && <Spinner className="h-3.5 w-3.5" />}{isNew ? "创建" : "保存"}</button>
        </div>
      </footer>}
    </form>
    {affected && <ReplaceDialog affected={affected} options={props.options} required={draft.required} busy={busy}
      onClose={() => setAffected(null)} onConfirm={(r) => void submit(r)} />}
  </>;
}

const CLEAR = "\0clear";
/** 删除或改名正在使用的选项：逐个选择替换成什么，必填字段不能清空 */
function ReplaceDialog({ affected, options, required, busy, onClose, onConfirm }: {
  affected: Affected[]; options: string[]; required: boolean; busy: boolean;
  onClose: () => void; onConfirm: (replacements: Record<string, string | null>) => void;
}) {
  const [picks, setPicks] = useState<Record<string, string>>(() => Object.fromEntries(affected.map((a) => [a.option, a.suggested ?? ""])));
  const ready = affected.every((a) => picks[a.option]);
  return <Modal open onClose={() => !busy && onClose()} title="选项正在使用">
    <div className="space-y-3">
      {affected.map((a) => <Field key={a.option} label={`${a.option}（${a.count} 位客户）`}>
        <Select
          value={picks[a.option]}
          placeholder="请选择"
          disabled={busy}
          onChange={(v) => setPicks({ ...picks, [a.option]: v })}
          options={[
            ...options.map((o) => ({ value: o, label: `替换为 ${o}` })),
            ...(!required ? [{ value: CLEAR, label: "清空", muted: true }] : []),
          ]}
        />
      </Field>)}
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="btn-primary" disabled={!ready || busy}
          onClick={() => onConfirm(Object.fromEntries(affected.map((a) => [a.option, picks[a.option] === CLEAR ? null : picks[a.option]])))}>
          {busy && <Spinner className="h-3.5 w-3.5" />}替换并保存</button>
      </div>
    </div>
  </Modal>;
}

function DeleteDialog({ conn, spec, onClose }: { conn: DeviceConn; spec: FieldSpec; onClose: () => void }) {
  const [usage, setUsage] = useState<FieldUsage | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const load = () => conn.client.fieldUsage(spec.name).then(setUsage, (e) => { setUsage(null); setErr(errText(e)); });
  useEffect(() => { void load(); }, [conn, spec.name]); // eslint-disable-line react-hooks/exhaustive-deps
  const filled = usage?.filled ?? 0;
  const remove = async (e: FormEvent) => {
    e.preventDefault();
    const revision = conn.workspace.state.schema.data?.revision;
    if (!usage || !revision || busy) return;
    setBusy(true);
    setErr("");
    try {
      conn.workspace.applySchema(await conn.client.deleteField(spec.name, revision, filled > 0 ? typed : undefined));
      toast(`已删除「${spec.label}」`, "ok");
      onClose();
    } catch (error) {
      // 人数或版本已变化：重新读取，由用户核对后再决定
      setErr(errCode(error) === "REVISION_CONFLICT" ? "字段已在别处更新，请核对后再次删除" : errText(error));
      setBusy(false);
      await Promise.all([conn.workspace.loadSchema(), load()]);
    }
  };
  return <Modal open onClose={() => !busy && onClose()} title={`删除字段「${spec.label}」？`}>
    <form onSubmit={remove} className="space-y-3">
      {usage ? <p>{filled > 0 ? `${filled} 位客户的此项内容会一并删除。` : "没有客户填写此字段。"}</p> : !err && <Spinner />}
      {filled > 0 && <Field label={`输入「${spec.label}」确认`} required>
        <input className="input" data-autofocus autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
      </Field>}
      {err && <p className="text-[13px] text-danger" role="alert">{err}{!usage && <> <button type="button" className="underline underline-offset-2" onClick={() => { setErr(""); void load(); }}>重试</button></>}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>取消</button>
        <button className="btn-danger" disabled={!usage || busy || (filled > 0 && typed !== spec.label)}>{busy && <Spinner className="h-3.5 w-3.5" />}删除</button>
      </div>
    </form>
  </Modal>;
}
