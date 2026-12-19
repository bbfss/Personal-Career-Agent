// 联系人档案页：像表格一样查看和编辑联系人（视图、筛选、排序、列、就地编辑、批量修改）；通用设置页
import { lazy, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown, ArrowDownUp as ArrowUpDown, ArrowLeftToLine, ArrowRightToLine, ArrowUp, Calendar, Check, ChevronDown, ChevronRight, CircleDot, Columns3, Copy,
  Download, EyeOff, GripVertical, Hash, ListFilter, Monitor, Moon, Pencil, Plus, RefreshCw, Search, SquareCheck, SquarePen, Sun, Tags, Trash2, Type, Users, X,
} from "lucide-react";
import {
  ApiError, blankView, createTargetState, DEFAULT_VIEW_ID, DeviceContext, envApiBase, errCode, errText, fieldKind, formatValue, isEmptyValue, isSystemField, isUnconfirmed,
  localBase, matchAll, needsValue, OP_LABEL, OPS, orderColumns, platform, probeHealth, rowFieldCompatible, saveApiBase, setDesktopCloseBehavior, sortRows,
  storedApiBase, toCsv, useConnections, useContact, useDesktopHostState, useDeviceAgents, useDeviceConn, useDeviceHealth, useDeviceKey, useMergedConvs,
  useScopedAgents, useScopeFields, useWorkspaceRevision, valueProblem,
  type AgentSummary, type CloseBehavior, type ColKind, type Cond, type Contact, type DeviceConn, type DeviceKey, type FieldSpec, type Op, type ScopedAgent,
  type ScopedConversation, type SortRule, type TableView,
} from "../core";
import { isMacOS, PALETTES, resolveTokens, setAppearance, setFontSmoothing, setPalette, toHex, useThemeState, type Appearance, type RoleSpec } from "../theme";
import {
  Avatar, channelLabel, ChannelTag, cx, DeviceBadge, Empty, FieldInput, go, href, Modal, MultiSelect, Optional, relTime, Select, Spinner, Switch, toast, useMedia,
} from "../ui";
import { NewContactModal } from "./Inbox";
import { BusinessSettings, DeleteDialog, FieldEditor } from "./Fields";
import Profile, { convStatus, optionTone, Pill, resolveAgent, type Tone } from "./Profile";
import { openPermissionOnboardingModal, platformDisplayName, useDesktopPermissionGuide } from "../components/PermissionOnboarding";
import { SettingsRow, SettingsSection } from "../components/SettingsModal";
import { setProfileDockPref, setSidebarCollapsedPref, useProfileDockPref, useSidebarCollapsedPref } from "../prefs";

// 开发进度入口按需懒加载：托管构建下随工作台一起受认证门与私有资源鉴权保护
const ProgressSettingsSection = lazy(() => import("./Progress").then((m) => ({ default: m.ProgressSettingsSection })));

// ---------------------------------------------------------------- 总表数据

type Meta = Record<string, unknown>;
interface BoardSlot { metas: Map<string, Meta> | null; error: string | null }
const BOARD_INTERVAL = 5000;

/**
 * 各设备的档案字段（/api/board）。只在联系人页打开期间加载；姓名、状态等实时信息来自会话列表，
 * 因此新消息不会触发重拉。档案或字段变化时合并请求，同一设备最短间隔 5 秒。
 */
function useBoards(conns: DeviceConn[]) {
  const [slots, setSlots] = useState<Record<string, BoardSlot>>({});
  const loaders = useRef(new Map<string, () => void>());
  const sig = conns.map((c) => `${c.identityKey}:${c.generation}:${c.status.phase}`).join("|");
  useEffect(() => {
    let stopped = false;
    const cleanups: (() => void)[] = [];
    loaders.current.clear();
    for (const c of conns) {
      if (c.status.phase !== "online") continue;
      const key = c.identityKey, generation = c.generation;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let loading = false, again = false, last = 0;
      const load = async () => {
        clearTimeout(timer);
        timer = undefined;
        if (stopped) return;
        if (loading) { again = true; return; }
        loading = true;
        last = Date.now();
        const valid = () => !stopped && generation === c.generation;
        try {
          const board = await c.client.board();
          if (valid()) {
            c.workspace.learn(board.schema);
            const metas = new Map(board.rows.map((r) => [r.contact_id, r.meta]));
            setSlots((s) => ({ ...s, [key]: { metas, error: null } }));
          }
        } catch (e) {
          if (valid()) setSlots((s) => ({ ...s, [key]: { metas: s[key]?.metas ?? null, error: errText(e) } }));
        } finally {
          loading = false;
          if (again) { again = false; soon(); }
        }
      };
      const soon = () => { if (!timer && !stopped) timer = setTimeout(load, Math.max(400, last + BOARD_INTERVAL - Date.now())); };
      loaders.current.set(key, () => void load());
      void load();
      cleanups.push(
        c.events.onEvent((e) => { if (e.type === "contact" || e.type === "client_schema") soon(); }),
        c.events.onReconnect(soon),
        () => clearTimeout(timer),
      );
    }
    return () => { stopped = true; cleanups.forEach((off) => off()); };
  }, [sig]); // eslint-disable-line react-hooks/exhaustive-deps
  /** 详情里读到的最新档案直接写回表格，不等下一次总表加载 */
  const update = (key: string, contact: Contact) => setSlots((s) => {
    const slot = s[key];
    return !slot?.metas || slot.metas.get(contact.id) === contact.meta ? s
      : { ...s, [key]: { ...slot, metas: new Map(slot.metas).set(contact.id, contact.meta) } };
  });
  return { slots, update, retry: (key: string) => loaders.current.get(key)?.() };
}

// ---------------------------------------------------------------- 行与列

interface Row { c: ScopedConversation; meta: Meta; owner?: ScopedAgent; status: { label: string; tone: Tone } }
const situation = (c: ScopedConversation): Row["status"] =>
  !c.open_handoff && c.has_draft && c.status !== "resolved" ? { label: "待审批", tone: "blue" } : convStatus(c.status, c.open_handoff);
const STATUS_ORDER = ["待人工", "待审批", "人工接管", "人机交互", "AI 接待", "已解决"];
const NO_META: Meta = {};

/** 会话列表里的阶段、渠道、标签比总表更新 */
const valueOf = ({ c, meta }: Row, name: string): unknown =>
  name === "stage" ? c.stage || meta.stage : name === "channel" ? c.channel : name === "tags" ? meta.tags ?? c.tags : meta[name];

// 表格自带的列，键名以 @ 开头，不会与字段编号重复
const NAME = "@name", STATUS = "@status", AGENT = "@agent", CHANNEL = "@channel", UPDATED = "@updated";
interface Col { key: string; label: string; kind: ColKind; spec?: FieldSpec; options?: string[] }
const KIND_OF: Record<string, ColKind> = { string: "text", int: "number", number: "number", enum: "enum", multi: "list", tags: "list", date: "date", bool: "bool" };
const colKind = (f: FieldSpec): ColKind => KIND_OF[fieldKind(f)] ?? "text";
const KIND_ICON: Record<ColKind, typeof Type> = { text: Type, number: Hash, date: Calendar, enum: CircleDot, list: Tags, bool: SquareCheck };
const DEFAULT_WIDTH: Record<ColKind, number> = { text: 144, number: 96, date: 116, enum: 120, list: 180, bool: 80 };
const colWidth = (col: Col, widths: Record<string, number>) =>
  widths[col.key] ?? (col.key === NAME ? 200 : col.key === STATUS ? 100 : col.key === UPDATED ? 104 : Math.max(DEFAULT_WIDTH[col.kind], Math.min(220, col.label.length * 14 + 40)));
const CHECK_W = 40;

function Cell({ spec, value }: { spec: FieldSpec; value: unknown }): ReactNode {
  if (isEmptyValue(value)) return null;
  if (spec.type === "bool" && typeof value === "boolean")
    return <span className={cx("tick align-middle", value && "tick-on")} role="img" aria-label={value ? "是" : "否"}>{value && <Check className="h-3 w-3" strokeWidth={3} aria-hidden />}</span>;
  if (spec.type === "enum") {
    const tone = optionTone(spec, String(value));
    return tone ? <Pill tone={tone}>{formatValue(spec, value)}</Pill> : formatValue(spec, value);
  }
  if (spec.type === "list" && Array.isArray(value))
    return <span className="flex gap-1">{value.map((v, i) => <span key={i} className="pill pill-gray shrink-0">{formatValue(spec, v)}</span>)}</span>;
  return formatValue(spec, value);
}

const ROW_H = 38, CARD_H = 64, OVERSCAN = 12;
/** 只渲染可见行，几千位联系人时筛选和滚动仍然流畅 */
function useVisibleRows(count: number, rowHeight: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ start: 0, end: 60 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const start = Math.max(0, Math.floor(el.scrollTop / rowHeight) - OVERSCAN);
      const end = Math.ceil((el.scrollTop + el.clientHeight) / rowHeight) + OVERSCAN;
      setRange((r) => (r.start === start && r.end === end ? r : { start, end }));
    };
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(el);
    return () => { el.removeEventListener("scroll", measure); observer?.disconnect(); };
  }, [count, rowHeight]);
  const start = Math.min(range.start, Math.max(0, count - 1)), end = Math.min(count, range.end);
  return { ref, start, end, before: start * rowHeight, after: Math.max(0, count - end) * rowHeight };
}

// ---------------------------------------------------------------- 视图

/** 视图存在本机：每个设备范围一组，改动立即记入当前视图 */
function useViews(scopeKey: string) {
  const storageKey = `contacts-views:v1:${scopeKey}`;
  const read = () => {
    try {
      const saved = JSON.parse(globalThis.localStorage?.getItem(storageKey) ?? "null") as { views: TableView[]; active: string } | null;
      if (saved?.views?.length) return saved;
    } catch { /* 读不到就用默认视图 */ }
    return { views: [blankView()], active: DEFAULT_VIEW_ID };
  };
  const [state, setState] = useState(read);
  useEffect(() => setState(read()), [storageKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const commit = (next: typeof state) => {
    setState(next);
    try { globalThis.localStorage?.setItem(storageKey, JSON.stringify(next)); } catch { /* 无法保存时只在本次生效 */ }
  };
  const view = state.views.find((v) => v.id === state.active) ?? state.views[0];
  return {
    views: state.views, view,
    pick: (id: string) => commit({ ...state, active: id }),
    update: (patch: Partial<TableView> | ((v: TableView) => Partial<TableView>)) => commit({
      ...state, views: state.views.map((v) => (v.id === view.id ? { ...v, ...(typeof patch === "function" ? patch(v) : patch) } : v)),
    }),
    create: (name: string) => {
      const id = `v${Date.now().toString(36)}`;
      commit({ views: [...state.views, { ...view, id, name }], active: id });
    },
    rename: (id: string, name: string) => commit({ ...state, views: state.views.map((v) => (v.id === id ? { ...v, name } : v)) }),
    remove: (id: string) => {
      const views = state.views.filter((v) => v.id !== id);
      commit({ views: views.length ? views : [blankView()], active: state.active === id ? (views[0]?.id ?? DEFAULT_VIEW_ID) : state.active });
    },
  };
}

// ---------------------------------------------------------------- 浮层

/** 贴着触发按钮的浮层；点外面或按 Esc 关闭。下拉菜单、对话框都在页面别处渲染，点它们不算点外面 */
function Floating({ anchor, onClose, children, width = 320, label }: { anchor: HTMLElement | null; onClose: () => void; children: ReactNode; width?: number; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useLayoutEffect(() => {
    if (!anchor) return;
    const place = () => {
      const r = anchor.getBoundingClientRect();
      const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
      setPos({ top: Math.min(r.bottom + 4, window.innerHeight - 120), left });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor, width]);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (!t || ref.current?.contains(t) || anchor?.contains(t) || t.closest(".select-menu, [role=dialog], [role=listbox], [role=menu]")) return;
      close.current();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector(".select-menu")) { e.preventDefault(); close.current(); anchor?.focus(); }
    };
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", down); document.removeEventListener("keydown", key); };
  }, [anchor]);
  if (!pos) return null;
  return createPortal(<div ref={ref} role="dialog" aria-label={label} style={{ top: pos.top, left: pos.left, width }}
    className="glass-pop fixed z-50 max-h-[min(480px,calc(100vh-24px))] overflow-y-auto rounded-xl border border-line p-2 shadow-[0_10px_30px_rgb(0_0_0/0.12)]">
    {children}
  </div>, document.body);
}

const MenuItem = ({ icon: Icon, children, onClick, danger, disabled }: { icon: typeof Type; children: ReactNode; onClick: () => void; danger?: boolean; disabled?: boolean }) =>
  <button type="button" role="menuitem" className={cx("popover-action w-full", danger && "text-danger")} disabled={disabled} onClick={onClick}>
    <Icon className={cx("h-4 w-4", danger ? "text-danger" : "text-muted")} aria-hidden />{children}</button>;
const MenuSep = () => <div role="separator" className="-mx-2 my-1 h-px bg-line" />;

// ---------------------------------------------------------------- 筛选、排序、字段面板

const newCondId = () => Math.random().toString(36).slice(2, 9);
function ValueInput({ col, cond, options, onChange }: { col: Col; cond: Cond; options: string[]; onChange: (v: Cond["value"]) => void }) {
  if (!needsValue(cond.op)) return <span className="flex-1" />;
  if (col.kind === "enum" || col.kind === "list") {
    const list = Array.isArray(cond.value) ? cond.value : cond.value ? [cond.value] : [];
    return <div className="min-w-0 flex-1">
      <MultiSelect label={`${col.label}的值`} value={list} options={options} onChange={onChange} className="select-input h-8 w-full">
        <span className={cx("block truncate text-left", !list.length && "text-faint")}>{list.join("、") || "选择值"}</span>
      </MultiSelect>
    </div>;
  }
  const text = Array.isArray(cond.value) ? cond.value[0] ?? "" : cond.value;
  return <input className="input h-8 min-w-0 flex-1" aria-label={`${col.label}的值`} type={col.kind === "date" ? "date" : col.kind === "number" ? "number" : "text"}
    value={text} onChange={(e) => onChange(e.target.value)} placeholder="值" />;
}

function FilterPanel({ cols, view, optionsOf, update }: { cols: Col[]; view: TableView; optionsOf: (col: Col) => string[]; update: (p: Partial<TableView>) => void }) {
  const byKey = new Map(cols.map((c) => [c.key, c]));
  const setCond = (id: string, patch: Partial<Cond>) => update({ conds: view.conds.map((c) => (c.id === id ? { ...c, ...patch } : c)) });
  const add = () => {
    const col = cols.find((c) => c.key !== NAME) ?? cols[0];
    update({ conds: [...view.conds, { id: newCondId(), key: col.key, op: OPS[col.kind][0], value: "" }] });
  };
  return <div className="flex flex-col gap-2 p-1">
    {view.conds.length > 1 && <Select aria-label="条件关系" className="h-8" wrapperClassName="!w-40" value={view.match} onChange={(v) => update({ match: v as TableView["match"] })}
      options={[{ value: "and", label: "满足全部条件" }, { value: "or", label: "满足任一条件" }]} />}
    {view.conds.map((cond) => {
      const col = byKey.get(cond.key);
      if (!col) return null;
      return <div key={cond.id} className="flex items-center gap-1.5">
        <Select aria-label="筛选的列" className="h-8" wrapperClassName="!w-28 shrink-0" value={cond.key} onChange={(key) => {
          const next = byKey.get(key)!;
          setCond(cond.id, { key, op: OPS[next.kind][0], value: "" });
        }} options={cols.map((c) => ({ value: c.key, label: c.label }))} />
        <Select aria-label="条件" className="h-8" wrapperClassName="!w-20 shrink-0" value={cond.op} onChange={(op) => setCond(cond.id, { op: op as Op })}
          options={OPS[col.kind].map((op) => ({ value: op, label: OP_LABEL[op] }))} />
        <ValueInput col={col} cond={cond} options={optionsOf(col)} onChange={(value) => setCond(cond.id, { value })} />
        <button type="button" className="icon-btn h-7 w-7 shrink-0" aria-label="删除条件" onClick={() => update({ conds: view.conds.filter((c) => c.id !== cond.id) })}><X className="h-3.5 w-3.5" /></button>
      </div>;
    })}
    <div className="flex items-center gap-2">
      <button type="button" className="btn-ghost h-8 px-2" onClick={add}><Plus className="h-4 w-4" aria-hidden />添加条件</button>
      {view.conds.length > 0 && <button type="button" className="btn-ghost ml-auto h-8 px-2 text-muted" onClick={() => update({ conds: [] })}>清除全部</button>}
    </div>
  </div>;
}

function SortPanel({ cols, view, update }: { cols: Col[]; view: TableView; update: (p: Partial<TableView>) => void }) {
  const set = (i: number, patch: Partial<SortRule>) => update({ sorts: view.sorts.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const unused = cols.filter((c) => !view.sorts.some((s) => s.key === c.key));
  return <div className="flex flex-col gap-2 p-1">
    {view.sorts.map((s, i) => <div key={s.key} className="flex items-center gap-1.5">
      <span className="w-8 shrink-0 text-2xs text-faint">{i === 0 ? "按" : "再按"}</span>
      <Select aria-label="排序的列" className="h-8" wrapperClassName="min-w-0 flex-1" value={s.key} onChange={(key) => set(i, { key })}
        options={cols.filter((c) => c.key === s.key || !view.sorts.some((x) => x.key === c.key)).map((c) => ({ value: c.key, label: c.label }))} />
      <Select aria-label="方向" className="h-8" wrapperClassName="!w-20 shrink-0" value={s.dir} onChange={(dir) => set(i, { dir: dir as SortRule["dir"] })}
        options={[{ value: "asc", label: "升序" }, { value: "desc", label: "降序" }]} />
      <button type="button" className="icon-btn h-7 w-7 shrink-0" aria-label="删除排序" onClick={() => update({ sorts: view.sorts.filter((_, j) => j !== i) })}><X className="h-3.5 w-3.5" /></button>
    </div>)}
    <div className="flex items-center gap-2">
      <button type="button" className="btn-ghost h-8 px-2" disabled={!unused.length} onClick={() => update({ sorts: [...view.sorts, { key: unused[0].key, dir: "asc" }] })}>
        <Plus className="h-4 w-4" aria-hidden />添加排序</button>
      {view.sorts.length > 0 && <button type="button" className="btn-ghost ml-auto h-8 px-2 text-muted" onClick={() => update({ sorts: [] })}>清除全部</button>}
    </div>
  </div>;
}

function ColumnsPanel({ cols, view, update, onCreate }: { cols: Col[]; view: TableView; update: (p: Partial<TableView>) => void; onCreate?: () => void }) {
  const [drag, setDrag] = useState<string | null>(null);
  const hidden = new Set(view.hidden);
  const move = (from: string, to: string) => {
    if (from === to) return;
    const keys = cols.map((c) => c.key).filter((k) => k !== from);
    keys.splice(keys.indexOf(to), 0, from);
    update({ order: keys });
  };
  return <div className="flex flex-col p-1">
    <div className="mb-1 flex items-center gap-2 px-1">
      <span className="flex-1 text-2xs text-faint">{cols.length - hidden.size} / {cols.length} 列显示</span>
      <button type="button" className="text-action text-2xs" onClick={() => update({ hidden: [] })}>全部显示</button>
      <button type="button" className="text-action text-2xs" onClick={() => update({ hidden: cols.filter((c) => c.key !== NAME).map((c) => c.key) })}>全部隐藏</button>
    </div>
    <ul aria-label="列">
      {cols.map((c) => {
        const Icon = KIND_ICON[c.kind];
        return <li key={c.key} draggable={c.key !== NAME} onDragStart={() => setDrag(c.key)} onDragEnd={() => setDrag(null)}
          onDragOver={(e) => { if (drag && c.key !== NAME) e.preventDefault(); }} onDrop={() => { if (drag) move(drag, c.key); setDrag(null); }}
          className={cx("flex h-9 items-center gap-2 rounded-md px-1.5 hover:bg-hover", drag === c.key && "opacity-50")}>
          <GripVertical className={cx("h-3.5 w-3.5 shrink-0 text-faint", c.key === NAME ? "invisible" : "cursor-grab")} aria-hidden />
          <Icon className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
          <span className="min-w-0 flex-1 truncate">{c.label}</span>
          <Switch label={`显示 ${c.label}`} checked={!hidden.has(c.key)} disabled={c.key === NAME}
            onChange={(on) => update({ hidden: on ? view.hidden.filter((k) => k !== c.key) : [...view.hidden, c.key] })} />
        </li>;
      })}
    </ul>
    {onCreate && <><MenuSep /><MenuItem icon={Plus} onClick={onCreate}>新建字段</MenuItem></>}
  </div>;
}

// ---------------------------------------------------------------- 单元格编辑

/** 单元格就地编辑：Enter 或离开保存，Esc 取消；选项类改完即存 */
function EditCell({ spec, value, onSave, onCancel }: { spec: FieldSpec; value: unknown; onSave: (v: unknown, original: unknown) => void; onCancel: () => void }) {
  // 开始编辑时的值：保存时据此判断有没有改动、别人是否已经改过
  const [original] = useState(value);
  const [draft, setDraft] = useState(value);
  const box = useRef<HTMLDivElement>(null);
  const kind = fieldKind(spec);
  const instant = kind === "enum" || kind === "bool";
  const problem = valueProblem(spec, draft);
  const commit = (v = draft) => { if (!valueProblem(spec, v)) onSave(v, original); };
  return <div ref={box} className="relative -mx-2 flex h-[37px] items-center bg-panel px-1 ring-2 ring-inset ring-primary"
    onKeyDown={(e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onCancel(); }
      if (e.key === "Enter" && !instant && !e.nativeEvent.isComposing && kind !== "tags" && kind !== "multi") { e.preventDefault(); commit(); }
    }}
    onBlur={(e) => {
      const next = e.relatedTarget as Element | null;
      if (next && (box.current?.contains(next) || next.closest(".select-menu, [role=menu], [role=listbox]"))) return;
      if (!instant) commit();
    }}>
    <div className="min-w-0 flex-1 [&_.input]:h-8 [&_.input]:border-0 [&_.input]:bg-transparent [&_.input]:shadow-none">
      <FieldInput spec={spec} value={draft} autoFocus invalid={!!problem} onChange={(v) => { setDraft(v); if (instant) onSave(v, original); }} />
    </div>
    {problem && <span role="alert" className="absolute left-0 top-full z-20 mt-1 whitespace-nowrap rounded-md bg-danger px-2 py-1 text-2xs text-danger-fg">{problem}</span>}
  </div>;
}

function BulkEdit({ cols, rows, connOf, onDone, onClose }: {
  cols: Col[]; rows: Row[]; connOf: (row: Row) => DeviceConn | undefined; onDone: (failed: Row[]) => void; onClose: () => void;
}) {
  const editable = cols.filter((c) => c.spec);
  const [key, setKey] = useState(editable[0]?.key ?? "");
  const [value, setValue] = useState<unknown>(null);
  // 清空要明确选择：没填内容时不能应用，避免误把已有内容覆盖成空
  const [clearing, setClearing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const spec = editable.find((c) => c.key === key)?.spec;
  const empty = isEmptyValue(value) || (typeof value === "string" && !value.trim()) || (Array.isArray(value) && !value.length);
  const problem = spec && !clearing ? valueProblem(spec, value) : null;
  const ready = !!spec && !problem && (clearing || !empty);
  const apply = async () => {
    if (!spec || !ready) return;
    const next = clearing ? null : value;
    setBusy(true);
    setError("");
    const failed: Row[] = [];
    for (const row of rows) {
      const conn = connOf(row);
      try {
        if (!conn?.canOperate) throw new Error("只读");
        const contact = await conn.client.patchContact(row.c.contact_id, { [spec.name]: next });
        conn.events.emit({ type: "contact", contact_id: contact.id });
      } catch { failed.push(row); }
    }
    setBusy(false);
    if (failed.length) setError(`${rows.length - failed.length} 位已更新，${failed.length} 位失败：${failed.slice(0, 5).map((r) => r.c.name).join("、")}${failed.length > 5 ? " 等" : ""}`);
    else toast(`已更新 ${rows.length} 位联系人`, "ok");
    onDone(failed);
    if (!failed.length) onClose();
  };
  return <Modal open title={`批量修改 ${rows.length} 位联系人`} onClose={() => !busy && onClose()} width={440}>
    <div className="flex flex-col gap-3">
      <Select aria-label="要修改的字段" value={key} onChange={(k) => { setKey(k); setValue(null); setClearing(false); }} options={editable.map((c) => ({ value: c.key, label: c.label }))} />
      {spec && !clearing && <FieldInput key={spec.name} spec={spec} value={value} onChange={setValue} invalid={!!problem && !empty} />}
      {spec && !spec.required && <label className="flex items-center gap-2 text-[13px]">
        <input type="checkbox" checked={clearing} onChange={(e) => setClearing(e.target.checked)} />改为清空
      </label>}
      {clearing && spec && <p className="text-[13px] text-danger">{rows.length} 位联系人的{spec.label}会被清空。</p>}
      {problem && !empty && <p className="text-[13px] text-danger">{problem}</p>}
      {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className={clearing ? "btn-danger" : "btn-primary"} disabled={busy || !ready} onClick={apply}>
          {busy && <Spinner className="h-3.5 w-3.5" />}{error ? "重试失败的" : clearing ? `清空 ${rows.length} 位` : "应用"}</button>
      </div>
    </div>
  </Modal>;
}

// ---------------------------------------------------------------- 页面

type FieldDialog = { mode: "edit"; name: string } | { mode: "create"; anchor?: { key: string; side: "left" | "right" } } | { mode: "delete"; spec: FieldSpec };

export default function Contacts({ routeId }: { routeId?: string; agents?: AgentSummary[] }) {
  useWorkspaceRevision();
  const { scoped: convs, scope, device: scopeDevice, error } = useMergedConvs();
  const agents = useScopedAgents();
  const fields = useScopeFields();
  const routeDevice = useDeviceKey();
  const connections = useConnections();
  const conns = useMemo(() => connections.filter((c) => c.enabled && (scope === "all" || c.key === scope)), [connections, scope]);
  const boards = useBoards(conns);
  const canCreate = createTargetState(connections, scope, routeDevice).canCreate;
  const fieldConn = connections.find((c) => c.key === scopeDevice);
  // 字段属于某一台设备：汇总多台设备时不在表格里改字段，免得改到用户没意识到的那台
  const canEditFields = !!fieldConn?.canOperate && !!fieldConn.workspace.state.schema.data && (scope !== "all" || conns.length === 1);
  const multi = conns.filter((c) => c.status.phase === "online").length > 1;
  const [q, setQ] = useState("");
  const keyword = useDeferredValue(q.trim().toLowerCase());
  const [creating, setCreating] = useState(false);
  const [panel, setPanel] = useState<{ kind: "filter" | "sort" | "columns" | "view" | "header"; anchor: HTMLElement; key?: string } | null>(null);
  const [dialog, setDialog] = useState<FieldDialog | null>(null);
  const [editing, setEditing] = useState<{ ref: string; key: string } | null>(null);
  const [pending, setPending] = useState<Record<string, unknown>>({});
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [bulk, setBulk] = useState(false);
  const [naming, setNaming] = useState<{ id: string | null; name: string } | null>(null);
  const [resizing, setResizing] = useState<{ key: string; x: number; w: number } | null>(null);
  const [dragCol, setDragCol] = useState<string | null>(null);
  const docked = useMedia("(min-width: 768px)");
  const scopeKey = scope === "all" ? "all" : (conns[0]?.identityKey ?? String(scope));
  const views = useViews(scopeKey);
  const { view } = views;

  const connOf = (row: Row) => connections.find((c) => c.key === row.c.device);
  const cols = useMemo((): Col[] => [
    { key: NAME, label: "姓名", kind: "text" },
    { key: STATUS, label: "状态", kind: "enum", options: STATUS_ORDER },
    ...fields.filter((f) => !["id", "name", "channel"].includes(f.name)).map((f): Col => ({ key: f.name, label: f.label, kind: colKind(f), spec: f, options: f.options })),
    ...(agents.length ? [{ key: AGENT, label: "负责员工", kind: "enum" as const }] : []),
    { key: CHANNEL, label: "渠道", kind: "enum" },
    { key: UPDATED, label: "更新时间", kind: "date" },
  ], [fields, agents.length]);
  const colByKey = useMemo(() => new Map(cols.map((c) => [c.key, c])), [cols]);
  // 第一次打开时沿用字段设置里「在表格显示」的选择
  const hidden = useMemo(() => new Set(view.hidden.length || view.order.length ? view.hidden : fields.filter((f) => !f.in_table).map((f) => f.name)), [view, fields]);
  const shownCols = useMemo(() => [colByKey.get(NAME)!, ...orderColumns(cols.filter((c) => c.key !== NAME), view.order).filter((c) => !hidden.has(c.key))], [cols, colByKey, view.order, hidden]);
  const update = (patch: Partial<TableView>) => views.update((v) => ({
    ...patch,
    // 第一次改列时把默认隐藏的列和当前顺序写进视图，之后以视图为准（「全部显示」后不会又回到默认隐藏）
    ...(patch.hidden === undefined && !v.hidden.length && !v.order.length && patch.order ? { hidden: [...hidden] } : {}),
    ...(patch.hidden !== undefined && !v.order.length && !patch.order ? { order: orderColumns(cols.filter((c) => c.key !== NAME), []).map((c) => c.key) } : {}),
  }));

  const rows = useMemo(() => {
    const byDevice = new Map(conns.map((c) => [c.key, { metas: boards.slots[c.identityKey]?.metas, agents: agents.filter((a) => a.device === c.key) }]));
    return (convs ?? []).map((c): Row => {
      const d = byDevice.get(c.device);
      return { c, meta: d?.metas?.get(c.contact_id) ?? NO_META, status: situation(c), owner: resolveAgent(d?.agents, c.agent_id) as ScopedAgent | undefined };
    });
  }, [convs, conns, boards.slots, agents]);
  const cell = useCallback((row: Row, key: string): { raw: unknown; kind: ColKind; options?: string[] } | null => {
    const col = colByKey.get(key);
    if (!col) return null;
    const pendingKey = `${row.c.refKey}\0${key}`;
    if (pendingKey in pending) return { raw: pending[pendingKey], kind: col.kind, options: col.options };
    switch (key) {
      case NAME: return { raw: row.c.name, kind: "text" };
      case STATUS: return { raw: row.status.label, kind: "enum", options: STATUS_ORDER };
      case AGENT: return { raw: row.owner?.name ?? "", kind: "enum" };
      case CHANNEL: return { raw: channelLabel(row.c.channel), kind: "enum" };
      case UPDATED: return { raw: row.c.updated_at * 1000, kind: "date" };
    }
    return { raw: rowFieldCompatible(conns, row.c.device, col.spec!) ? valueOf(row, key) : undefined, kind: col.kind, options: col.options };
  }, [colByKey, conns, pending]);
  // 搜索文本按档案对象缓存
  const searchText = useMemo(() => {
    const cache = new WeakMap<Meta, string>();
    const specs = new Map(connections.map((c) => [c.key, c.workspace.state.schema.data?.effective_fields ?? []]));
    return ({ c, meta }: Row) => {
      let text = meta === NO_META ? "" : cache.get(meta);
      if (text === undefined) {
        text = (specs.get(c.device) ?? []).map((f) => formatValue(f, meta[f.name])).join("\n").toLowerCase();
        cache.set(meta, text);
      }
      return `${c.name}\n${c.contact_id}\n${c.stage}\n`.toLowerCase() + text;
    };
  }, [connections, fields]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = useMemo(() => sortRows(
    rows.filter((r) => (!keyword || searchText(r).includes(keyword)) && matchAll(view.conds, view.match, (key) => cell(r, key))),
    view.sorts, cell,
  ), [rows, keyword, searchText, view.conds, view.match, view.sorts, cell]);
  const optionsOf = useCallback((col: Col) => {
    const seen = new Set(col.options ?? []);
    for (const r of rows) {
      const raw = cell(r, col.key)?.raw;
      for (const v of Array.isArray(raw) ? raw : isEmptyValue(raw) ? [] : [raw]) seen.add(String(v));
    }
    return [...seen];
  }, [rows, cell]);

  const failed = conns.filter((c) => boards.slots[c.identityKey]?.error);
  const reachable = conns.some((c) => c.status.phase === "online" || c.status.phase === "connecting");
  const list = useVisibleRows(shown.length, docked ? ROW_H : CARD_H);
  const visible = shown.slice(list.start, list.end);
  const isSelected = (c: ScopedConversation) => routeId === c.contact_id && routeDevice === c.device;
  const clearAll = () => { update({ conds: [] }); setQ(""); };
  const routeConn = useDeviceConn(routeDevice);
  const detail = routeId && <ContactDetail key={`${routeConn?.identityKey ?? routeDevice}:${routeId}`} id={routeId} device={routeDevice}
    onLoad={(contact) => { if (routeConn) boards.update(routeConn.identityKey, contact); }} onClose={docked ? () => go("contacts") : undefined} />;

  const editableCell = (row: Row, col: Col) => !!col.spec?.editable && !!connOf(row)?.canOperate && rowFieldCompatible(conns, row.c.device, col.spec);
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const save = async (row: Row, col: Col, value: unknown, original: unknown) => {
    setEditing(null);
    const conn = connOf(row), spec = col.spec!;
    const pendingKey = `${row.c.refKey}\0${col.key}`;
    if (!conn || same(value, original)) return;
    // 编辑期间别人已经改了这一格：不覆盖，显示最新值让用户重新决定
    if (!same(valueOf(row, col.key), original)) {
      toast(`「${row.c.name}」的${spec.label}刚被更新，已显示最新内容，请重新编辑`, "error");
      return;
    }
    setPending((p) => ({ ...p, [pendingKey]: value }));
    try {
      const contact = await conn.client.patchContact(row.c.contact_id, { [spec.name]: value }, { [spec.name]: original ?? null });
      boards.update(conn.identityKey, contact);
      conn.events.emit({ type: "contact", contact_id: contact.id });
    } catch (e) {
      const latest = errCode(e) === "CONTACT_CONFLICT" ? (e as ApiError).data?.contact as Contact | undefined : undefined;
      if (latest) {
        boards.update(conn.identityKey, latest);
        toast(`「${row.c.name}」的${spec.label}刚被别人修改过，已显示最新内容，请重新编辑`, "error");
        return;
      }
      if (isUnconfirmed(e)) conn.events.emit({ type: "contact", contact_id: row.c.contact_id });
      toast(`「${row.c.name}」的${spec.label}没有保存：${errText(e)}`, "error");
    } finally {
      setPending(({ [pendingKey]: _, ...rest }) => rest);
    }
  };
  const selectedRows = shown.filter((r) => selected.has(r.c.refKey));
  const allChecked = shown.length > 0 && selectedRows.length === shown.length;
  const toggleRow = (ref: string) => setSelected((s) => { const n = new Set(s); if (n.has(ref)) n.delete(ref); else n.add(ref); return n; });
  const exportCsv = () => {
    const out = (selectedRows.length ? selectedRows : shown);
    const text = (row: Row, col: Col) => {
      const raw = cell(row, col.key)?.raw;
      if (col.key === UPDATED) return new Date(raw as number).toLocaleString("zh-CN");
      return col.spec ? formatValue(col.spec, raw) : isEmptyValue(raw) ? "" : String(raw);
    };
    const csv = toCsv([shownCols.map((c) => c.label), ...out.map((r) => shownCols.map((c) => text(r, c)))]);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    a.download = `联系人档案-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const sortBy = (key: string, dir: SortRule["dir"]) => update({ sorts: [{ key, dir }, ...view.sorts.filter((s) => s.key !== key)] });
  const filterBy = (col: Col, anchor: HTMLElement) => {
    update({ conds: [...view.conds, { id: newCondId(), key: col.key, op: OPS[col.kind][0], value: "" }] });
    setPanel({ kind: "filter", anchor });
  };
  const moveCol = (from: string, to: string) => {
    if (from === to || from === NAME || to === NAME) return;
    const keys = orderColumns(cols.filter((c) => c.key !== NAME), view.order).map((c) => c.key).filter((k) => k !== from);
    keys.splice(keys.indexOf(to), 0, from);
    update({ order: keys });
  };
  const onCreated = (name: string) => {
    if (dialog?.mode === "create" && dialog.anchor) {
      const keys = orderColumns(cols.filter((c) => c.key !== NAME), view.order).map((c) => c.key).filter((k) => k !== name);
      const at = keys.indexOf(dialog.anchor.key);
      keys.splice(at < 0 ? keys.length : at + (dialog.anchor.side === "right" ? 1 : 0), 0, name);
      update({ order: keys, hidden: [...hidden].filter((k) => k !== name) });
    } else if (hidden.has(name)) update({ hidden: [...hidden].filter((k) => k !== name) });
    setDialog(null);
  };
  useEffect(() => {
    if (!resizing) return;
    const move = (e: PointerEvent) => update({ widths: { ...view.widths, [resizing.key]: Math.max(64, Math.min(480, resizing.w + e.clientX - resizing.x)) } });
    const up = () => setResizing(null);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
    return () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
  }, [resizing]); // eslint-disable-line react-hooks/exhaustive-deps

  const headerCol = panel?.kind === "header" ? colByKey.get(panel.key!) : undefined;
  const tableWidth = CHECK_W + shownCols.reduce((n, c) => n + colWidth(c, view.widths), 0) + (canEditFields ? 44 : 0);
  const chip = "user-chip max-w-full rounded-md pl-2.5 pr-1.5 [@media(pointer:coarse)]:min-h-11";
  const condText = (cond: Cond) => {
    const col = colByKey.get(cond.key);
    if (!col) return "";
    const v = Array.isArray(cond.value) ? cond.value.join("、") : cond.value;
    return `${OP_LABEL[cond.op]}${needsValue(cond.op) && v ? ` ${v}` : ""}`;
  };
  const toggle = (kind: "filter" | "sort" | "columns", e: React.MouseEvent<HTMLElement>) => {
    const anchor = e.currentTarget; // 事件派发完 currentTarget 会被清空，先取出来
    setPanel((p) => (p?.kind === kind ? null : { kind, anchor }));
  };

  return (
    <div className="flex h-full min-h-0">
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-panel">
        <header className={cx("app-drag flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line px-4 py-2.5 md:min-h-12 md:flex-nowrap md:px-5 md:py-0", !(detail && docked) && "titlebar-end")}>
          <h1 className="shrink-0 text-[15px] font-semibold">联系人档案</h1>
          <span className="shrink-0 text-[13px] tabular-nums text-faint">{shown.length === rows.length ? `${rows.length} 位` : `${shown.length} / ${rows.length} 位`}</span>
          <span className="flex-1" />
          <label className="relative order-last block w-full md:order-none md:w-48">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden />
            <input className="input h-8 border-transparent bg-hover pl-8 focus:bg-panel" placeholder="搜索联系人" aria-label="搜索联系人" name="contact-search" type="search" value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
          <button type="button" className={cx("btn-ghost h-8 shrink-0 px-2", view.conds.length > 0 && "text-primary")} aria-expanded={panel?.kind === "filter"} onClick={(e) => toggle("filter", e)}>
            <ListFilter className="h-4 w-4" aria-hidden />筛选{view.conds.length > 0 && ` ${view.conds.length}`}
          </button>
          <button type="button" className={cx("btn-ghost h-8 shrink-0 px-2", view.sorts.length > 0 && "text-primary")} aria-expanded={panel?.kind === "sort"} onClick={(e) => toggle("sort", e)}>
            <ArrowUpDown className="h-4 w-4" aria-hidden />排序{view.sorts.length > 0 && ` ${view.sorts.length}`}
          </button>
          {docked && <button type="button" className="btn-ghost h-8 shrink-0 px-2" aria-expanded={panel?.kind === "columns"} onClick={(e) => toggle("columns", e)}>
            <Columns3 className="h-4 w-4" aria-hidden />字段
          </button>}
          {canCreate && <button type="button" className="btn-outline h-8 shrink-0" onClick={() => setCreating(true)}>
            <Plus className="h-4 w-4" aria-hidden />新建联系人
          </button>}
        </header>
        <div role="tablist" aria-label="视图" className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-line px-3 py-1.5 [scrollbar-width:none] md:px-4 [&::-webkit-scrollbar]:hidden">
          {views.views.map((v) => naming?.id === v.id
            ? <ViewNameInput key={v.id} initial={v.name} onDone={(name) => { if (name) views.rename(v.id, name); setNaming(null); }} />
            : <button key={v.id} type="button" role="tab" aria-selected={v.id === view.id}
              onClick={(e) => (v.id === view.id ? setPanel({ kind: "view", anchor: e.currentTarget }) : views.pick(v.id))}
              className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2.5 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg aria-selected:bg-select aria-selected:font-medium aria-selected:text-fg">
              {v.name}{v.id === view.id && <ChevronDown className="h-3 w-3 text-faint" aria-hidden />}
            </button>)}
          {naming?.id === null
            ? <ViewNameInput initial="" onDone={(name) => { if (name) views.create(name); setNaming(null); }} />
            : <button type="button" className="icon-btn h-7 w-7 shrink-0" title="新建视图" aria-label="新建视图" onClick={() => setNaming({ id: null, name: "" })}><Plus className="h-3.5 w-3.5" /></button>}
        </div>
        {(view.conds.length > 0 || view.sorts.length > 0) && <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line px-4 py-2 md:px-5">
          {view.conds.map((cond) => {
            const col = colByKey.get(cond.key);
            if (!col) return null;
            return <button key={cond.id} type="button" className={chip} aria-label={`删除条件 ${col.label}${condText(cond)}`} onClick={() => update({ conds: view.conds.filter((c) => c.id !== cond.id) })}>
              <span className="min-w-0 truncate"><span className="text-faint">{col.label}</span> {condText(cond)}</span><X className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
            </button>;
          })}
          {view.sorts.map((s) => {
            const col = colByKey.get(s.key);
            if (!col) return null;
            return <button key={s.key} type="button" className={chip} aria-label={`取消按${col.label}排序`} onClick={() => update({ sorts: view.sorts.filter((x) => x.key !== s.key) })}>
              <span className="min-w-0 truncate"><span className="text-faint">排序</span> {col.label} {s.dir === "asc" ? "↑" : "↓"}</span><X className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
            </button>;
          })}
          <button type="button" className="btn-ghost h-7 px-2 text-[12px] text-muted" onClick={() => update({ conds: [], sorts: [] })}>重置</button>
        </div>}
        {failed.map((c) => <p key={c.key} role="alert" className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-1.5 text-2xs text-danger md:px-5">
          <span className="min-w-0 truncate">{multi && `${c.name}：`}档案字段加载失败：{boards.slots[c.identityKey].error}</span>
          <button type="button" className="btn-ghost h-6 px-2 text-2xs" onClick={() => boards.retry(c.identityKey)}>重试</button>
        </p>)}
        <div ref={list.ref} className="relative min-h-0 flex-1 overflow-auto">
          {convs === null ? (
            reachable ? <div className="flex h-40 items-center justify-center text-muted"><Spinner /></div>
              : <Empty icon={<Users className="h-6 w-6" />} title="设备未连接" />
          ) : !rows.length ? (
            error ? <Empty icon={<Users className="h-6 w-6" />} title="联系人加载失败">
              <div className="text-2xs text-faint">{error}</div>
              <button type="button" className="btn-outline mt-1" onClick={() => conns.forEach((c) => void c.convs.load())}>重试</button>
            </Empty> : <Empty icon={<Users className="h-6 w-6" />} title="还没有联系人">
              {canCreate && <button type="button" className="btn-outline mt-1" onClick={() => setCreating(true)}>新建联系人</button>}
            </Empty>
          ) : !shown.length ? (
            <Empty icon={<Users className="h-6 w-6" />} title="没有符合条件的联系人">
              <button type="button" className="btn-outline mt-1" onClick={clearAll}>清除筛选</button>
            </Empty>
          ) : docked ? (
            <table className="db-table" aria-rowcount={shown.length + 1} style={{ minWidth: "100%", width: tableWidth }}>
              <colgroup>
                <col style={{ width: CHECK_W }} />
                {shownCols.map((c) => <col key={c.key} style={{ width: colWidth(c, view.widths) }} />)}
                {canEditFields && <col style={{ width: 44 }} />}
              </colgroup>
              <thead><tr aria-rowindex={1}>
                <th scope="col" className="sticky left-0 z-20 !px-0 !text-center">
                  <input type="checkbox" className="align-middle" aria-label="全选" checked={allChecked}
                    ref={(el) => { if (el) el.indeterminate = selectedRows.length > 0 && !allChecked; }}
                    onChange={() => setSelected(allChecked ? new Set() : new Set(shown.map((r) => r.c.refKey)))} />
                </th>
                {shownCols.map((col) => {
                  const Icon = KIND_ICON[col.kind];
                  const sort = view.sorts.find((s) => s.key === col.key);
                  return <th key={col.key} scope="col" style={col.key === NAME ? { left: CHECK_W } : undefined}
                    className={cx("group/th relative !p-0", col.key === NAME && "sticky z-20", dragCol && dragCol !== col.key && "data-[over=true]:bg-hover")}
                    aria-sort={sort ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}
                    onDragOver={(e) => { if (dragCol && col.key !== NAME) { e.preventDefault(); e.currentTarget.dataset.over = "true"; } }}
                    onDragLeave={(e) => { delete e.currentTarget.dataset.over; }}
                    onDrop={(e) => { delete e.currentTarget.dataset.over; if (dragCol) moveCol(dragCol, col.key); setDragCol(null); }}>
                    <button type="button" aria-haspopup="menu" aria-expanded={panel?.kind === "header" && panel.key === col.key}
                      draggable={col.key !== NAME} onDragStart={() => setDragCol(col.key)} onDragEnd={() => setDragCol(null)}
                      onClick={(e) => {
                        const anchor = e.currentTarget;
                        setPanel((p) => (p?.kind === "header" && p.key === col.key ? null : { kind: "header", anchor, key: col.key }));
                      }}
                      className={cx("flex h-9 w-full min-w-0 items-center gap-1.5 px-2 text-left transition-colors hover:bg-hover hover:text-fg", col.key === NAME && "pl-3")}>
                      {col.key !== NAME && <Icon className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden />}
                      <span className="min-w-0 truncate" title={col.label}>{col.label}</span>
                      {sort && (sort.dir === "asc" ? <ArrowUp className="h-3 w-3 shrink-0 text-primary" aria-hidden /> : <ArrowDown className="h-3 w-3 shrink-0 text-primary" aria-hidden />)}
                    </button>
                    <span role="separator" aria-orientation="vertical" aria-label={`调整 ${col.label} 列宽`}
                      onPointerDown={(e) => { e.preventDefault(); setResizing({ key: col.key, x: e.clientX, w: colWidth(col, view.widths) }); }}
                      className={cx("absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize after:absolute after:inset-y-1.5 after:left-[3px] after:w-0.5 after:rounded after:bg-primary after:opacity-0 hover:after:opacity-70", resizing?.key === col.key && "after:opacity-100")} />
                  </th>;
                })}
                {canEditFields && <th scope="col" className="!p-0">
                  <button type="button" className="flex h-9 w-full items-center justify-center hover:bg-hover hover:text-fg" title="新建字段" aria-label="新建字段" onClick={() => setDialog({ mode: "create" })}>
                    <Plus className="h-4 w-4" aria-hidden /></button>
                </th>}
              </tr></thead>
              <tbody>
                {list.before > 0 && <tr aria-hidden style={{ height: list.before }} />}
                {visible.map((row, i) => {
                  const { c, status, owner } = row;
                  const link = href("contacts", c.contact_id, c.device);
                  const checked = selected.has(c.refKey);
                  return <tr key={c.refKey} aria-rowindex={list.start + i + 2} aria-selected={checked} onClick={() => { location.hash = link; }}
                    className={cx(isSelected(c) && "db-tr-on", c.status === "resolved" && "db-tr-done", checked && "[&>td]:!bg-primary-soft/40")}>
                    <td className="sticky left-0 z-[5] !px-0 text-center" onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" className="align-middle" aria-label={`选择 ${c.name}`} checked={checked} onChange={() => toggleRow(c.refKey)} />
                    </td>
                    {shownCols.map((col) => {
                      if (col.key === NAME) return <td key={col.key} className="sticky z-[5] !pl-3" style={{ left: CHECK_W }}>
                        <span className="flex items-center gap-2">
                          <Avatar name={c.name} size={22} />
                          <a href={link} aria-current={isSelected(c) ? "page" : undefined} onClick={(e) => e.stopPropagation()} className="min-w-0 truncate rounded font-medium">{c.name}</a>
                          {multi && <DeviceBadge compact name={c.deviceName} platform={c.devicePlatform} offline={!c.deviceOnline} />}
                        </span>
                      </td>;
                      if (col.key === STATUS) return <td key={col.key}><Pill tone={status.tone}>{status.label}</Pill></td>;
                      if (col.key === AGENT) return <td key={col.key}>{owner ? <span className="flex min-w-0 items-center gap-1.5">
                        <Avatar name={owner.name} image={owner.avatar} size={18} device={c.device} /><span className="truncate">{owner.name}</span>
                      </span> : <span className="text-faint">未分配</span>}</td>;
                      if (col.key === CHANNEL) return <td key={col.key}><ChannelTag channel={c.channel} /></td>;
                      if (col.key === UPDATED) return <td key={col.key} className="tabular-nums text-faint">{relTime(c.updated_at)}</td>;
                      const spec = col.spec!;
                      const value = cell(row, col.key)?.raw;
                      const canEdit = editableCell(row, col);
                      const isEditing = editing?.ref === c.refKey && editing.key === col.key;
                      return <td key={col.key} className={cx(isEditing && "!overflow-visible", canEdit && "cursor-text")}
                        title={value === undefined || spec.type === "bool" ? undefined : formatValue(spec, value)}
                        onClick={(e) => { if (!canEdit) return; e.stopPropagation(); setEditing({ ref: c.refKey, key: col.key }); }}>
                        {isEditing
                          ? <EditCell spec={spec} value={value} onCancel={() => setEditing(null)} onSave={(v, original) => void save(row, col, v, original)} />
                          : value === undefined ? null : <Cell spec={spec} value={value} />}
                      </td>;
                    })}
                    {canEditFields && <td />}
                  </tr>;
                })}
                {list.after > 0 && <tr aria-hidden style={{ height: list.after }} />}
              </tbody>
            </table>
          ) : (
            <ul style={{ paddingTop: list.before, paddingBottom: list.after }}>
              {visible.map(({ c, status }) => <li key={c.refKey}>
                <a href={href("contacts", c.contact_id, c.device)} aria-current={isSelected(c) ? "page" : undefined}
                  className="flex h-16 items-center gap-3 px-4 transition-colors active:bg-hover">
                  <Avatar name={c.name} size={40} />
                  <span className="flex h-full min-w-0 flex-1 flex-col justify-center gap-0.5 border-b border-line">
                    <span className="flex items-baseline gap-2">
                      <span className="min-w-0 flex-1 truncate text-[15px] font-medium">{c.name}</span>
                      <span className="shrink-0 text-[12px] tabular-nums text-faint">{relTime(c.updated_at)}</span>
                    </span>
                    <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted">
                      {c.stage && <><span className="min-w-0 truncate">{c.stage}</span><span aria-hidden className="text-faint">·</span></>}
                      <span className={cx("shrink-0", status.tone === "danger" ? "text-danger" : status.tone === "warn" && "text-warn")}>{status.label}</span>
                      {multi && <DeviceBadge name={c.deviceName} platform={c.devicePlatform} offline={!c.deviceOnline} className="ml-auto min-w-0" />}
                    </span>
                  </span>
                </a>
              </li>)}
            </ul>
          )}
        </div>
        {selectedRows.length > 0 && docked && <div role="toolbar" aria-label="已选联系人的操作"
          className="pointer-events-auto absolute bottom-5 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1 rounded-xl border border-line bg-panel py-1.5 pl-3.5 pr-1.5 shadow-[0_8px_24px_rgb(0_0_0/0.12)]">
          <span className="whitespace-nowrap text-[13px] font-medium">已选 {selectedRows.length} 位</span>
          <span className="mx-1.5 h-4 w-px bg-line" aria-hidden />
          <button type="button" className="btn-ghost h-8 px-2" disabled={!cols.some((c) => c.spec)} onClick={() => setBulk(true)}><SquarePen className="h-4 w-4" aria-hidden />批量修改</button>
          <button type="button" className="btn-ghost h-8 px-2" onClick={exportCsv}><Download className="h-4 w-4" aria-hidden />导出 CSV</button>
          <button type="button" className="icon-btn h-8 w-8" aria-label="取消选择" title="取消选择" onClick={() => setSelected(new Set())}><X className="h-4 w-4" /></button>
        </div>}
      </div>
      {detail && <DeviceContext.Provider value={routeDevice}>
        {docked
          ? <aside aria-label="联系人详情" className="flex min-h-0 w-[min(360px,50%)] shrink-0 flex-col border-l border-line bg-panel">{detail}</aside>
          : <Modal open fullScreen title="联系人档案" onClose={() => go("contacts")}>{detail}</Modal>}
      </DeviceContext.Provider>}

      {panel?.kind === "filter" && <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={460} label="筛选">
        <FilterPanel cols={cols} view={view} optionsOf={optionsOf} update={update} />
      </Floating>}
      {panel?.kind === "sort" && <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={340} label="排序">
        <SortPanel cols={cols} view={view} update={update} />
      </Floating>}
      {panel?.kind === "columns" && <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={280} label="字段">
        <ColumnsPanel cols={[colByKey.get(NAME)!, ...orderColumns(cols.filter((c) => c.key !== NAME), view.order)]} view={{ ...view, hidden: [...hidden] }} update={update}
          onCreate={canEditFields ? () => { setPanel(null); setDialog({ mode: "create" }); } : undefined} />
      </Floating>}
      {panel?.kind === "view" && <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={200} label="视图操作">
        <MenuItem icon={Pencil} onClick={() => { setPanel(null); setNaming({ id: view.id, name: view.name }); }}>重命名</MenuItem>
        <MenuItem icon={Copy} onClick={() => { setPanel(null); views.create(`${view.name} 副本`); }}>复制视图</MenuItem>
        <MenuSep />
        <MenuItem icon={Trash2} danger disabled={views.views.length < 2} onClick={() => { setPanel(null); views.remove(view.id); }}>删除视图</MenuItem>
      </Floating>}
      {panel?.kind === "header" && headerCol && <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={200} label={`${headerCol.label} 列操作`}>
        <MenuItem icon={ArrowUp} onClick={() => { setPanel(null); sortBy(headerCol.key, "asc"); }}>升序</MenuItem>
        <MenuItem icon={ArrowDown} onClick={() => { setPanel(null); sortBy(headerCol.key, "desc"); }}>降序</MenuItem>
        <MenuItem icon={ListFilter} onClick={() => filterBy(headerCol, panel.anchor)}>筛选</MenuItem>
        {headerCol.key !== NAME && <MenuItem icon={EyeOff} onClick={() => { setPanel(null); update({ hidden: [...hidden, headerCol.key] }); }}>隐藏此列</MenuItem>}
        {canEditFields && headerCol.key !== NAME && <>
          <MenuSep />
          {headerCol.spec && <MenuItem icon={Pencil} onClick={() => { setPanel(null); setDialog({ mode: "edit", name: headerCol.key }); }}>编辑字段</MenuItem>}
          <MenuItem icon={ArrowLeftToLine} onClick={() => { setPanel(null); setDialog({ mode: "create", anchor: { key: headerCol.key, side: "left" } }); }}>在左侧新建字段</MenuItem>
          <MenuItem icon={ArrowRightToLine} onClick={() => { setPanel(null); setDialog({ mode: "create", anchor: { key: headerCol.key, side: "right" } }); }}>在右侧新建字段</MenuItem>
          {headerCol.spec && !isSystemField(headerCol.spec) && <><MenuSep />
            <MenuItem icon={Trash2} danger onClick={() => { setPanel(null); setDialog({ mode: "delete", spec: headerCol.spec! }); }}>删除字段</MenuItem></>}
        </>}
      </Floating>}

      {fieldConn && (dialog?.mode === "edit" || dialog?.mode === "create") && fieldConn.workspace.state.schema.data && (
        <Modal open width={480} title={dialog.mode === "create" ? "新建字段" : `编辑字段「${colByKey.get(dialog.name)?.label ?? ""}」`} onClose={() => setDialog(null)}>
          <FieldEditor conn={fieldConn} fields={fieldsForEditor(fieldConn)} revision={fieldConn.workspace.state.schema.data.revision}
            name={dialog.mode === "edit" ? dialog.name : null} readOnly={!fieldConn.canOperate} onCreated={onCreated} onClose={() => setDialog(null)} />
        </Modal>
      )}
      {fieldConn && dialog?.mode === "delete" && <DeleteDialog conn={fieldConn} spec={dialog.spec} onClose={(deleted) => {
        if (deleted) update({ hidden: [...hidden].filter((k) => k !== dialog.spec.name), sorts: view.sorts.filter((s) => s.key !== dialog.spec.name), conds: view.conds.filter((c) => c.key !== dialog.spec.name) });
        setDialog(null);
      }} />}
      {bulk && <BulkEdit cols={cols.filter((c) => c.spec && selectedRows.some((r) => editableCell(r, c)))} rows={selectedRows} connOf={connOf}
        onDone={(failedRows) => setSelected(new Set(failedRows.map((r) => r.c.refKey)))} onClose={() => setBulk(false)} />}
      {canCreate && <NewContactModal open={creating} onClose={() => setCreating(false)} />}
    </div>
  );
}

/** 字段编辑器要的是服务端合并后的完整字段 */
function fieldsForEditor(conn: DeviceConn): FieldSpec[] {
  const payload = conn.workspace.state.schema.data;
  const effective = new Map(payload?.effective_fields.map((f) => [f.name, f]));
  return (payload?.fields ?? []).map((f): FieldSpec => ({ ...effective.get(f.name), ...f }));
}

function ViewNameInput({ initial, onDone }: { initial: string; onDone: (name: string) => void }) {
  const [name, setName] = useState(initial);
  const done = useRef(false);
  const finish = (v: string) => { if (done.current) return; done.current = true; onDone(v.trim().slice(0, 20)); };
  return <input autoFocus className="input h-7 w-28 shrink-0 px-2 text-[13px]" aria-label="视图名称" placeholder="视图名称" maxLength={20} value={name}
    onChange={(e) => setName(e.target.value)} onBlur={() => finish(name)}
    onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) finish(name); if (e.key === "Escape") finish(""); }} />;
}

function ContactDetail({ id, device, onLoad, onClose }: { id: string; device: DeviceKey; onLoad: (contact: Contact) => void; onClose?: () => void }) {
  const { contact, setContact, err, reload } = useContact(id, device);
  const { agents } = useDeviceAgents(device);
  useEffect(() => { if (contact) onLoad(contact); }, [contact]); // eslint-disable-line react-hooks/exhaustive-deps
  if (err) return <div className="p-4 text-2xs text-danger">{err} <button className="btn-outline" onClick={reload}>重试</button></div>;
  return <Profile contact={contact} onChange={setContact} agents={agents} onClose={onClose} />;
}

// ---------------------------------------------------------------- 设置

function ServerAddress() {
  const [open, setOpen] = useState(false);
  const [v, setV] = useState(storedApiBase);
  const [state, setState] = useState<{ busy?: boolean; ok?: string; err?: string }>({});
  const effective = localBase() || "同源";
  const test = async () => {
    setState({ busy: true });
    try {
      const h = await probeHealth(v || envApiBase());
      setState({ ok: `已连接 · LLM ${h.llm ? "已配置" : "未配置"}` });
    } catch (e) {
      setState({ err: errText(e) });
    }
  };
  const dirty = v.trim().replace(/\/+$/, "") !== storedApiBase();
  const save = () => {
    saveApiBase(v);
    location.reload();
  };
  const cancel = () => {
    setOpen(false);
    setV(storedApiBase());
    setState({});
  };
  return (
    <SettingsRow
      id="setting-server-address"
      title="服务器地址"
      description={<span className="break-all font-mono">{effective}</span>}
      control={!open && <button type="button" className="btn-outline" onClick={() => setOpen(true)}>修改</button>}
    >
      {open && (
        <div className="mt-3 flex flex-col gap-2.5">
          <label className="block">
            <span className="sr-only">服务器地址</span>
            <input
              autoFocus
              className="input font-mono"
              inputMode="url"
              type="url"
              name="api-base"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder={envApiBase() || "留空表示与页面同源"}
              value={v}
              onChange={(e) => {
                setV(e.target.value);
                setState({});
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void test();
                if (e.key === "Escape") {
                  e.stopPropagation();
                  cancel();
                }
              }}
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="btn-outline" onClick={() => void test()} disabled={state.busy}>
              {state.busy && <Spinner className="h-3.5 w-3.5" />}
              测试连接
            </button>
            <button type="button" className="btn-primary" onClick={save} disabled={!dirty}>
              保存并重新加载
            </button>
            <button type="button" className="btn-ghost" onClick={cancel}>取消</button>
            {state.ok && <span className="text-2xs text-ok" role="status">{state.ok}</span>}
            {state.err && (
              <span className="text-2xs text-danger" role="alert">
                {state.err}
              </span>
            )}
          </div>
        </div>
      )}
    </SettingsRow>
  );
}

function InterfaceSettings() {
  const { appearance, palette } = useThemeState();
  const md = useMedia("(min-width: 768px)");
  const lg = useMedia("(min-width: 1024px)");
  const xl = useMedia("(min-width: 1280px)");
  const sidebarPref = useSidebarCollapsedPref();
  const dockPref = useProfileDockPref();
  const paletteName = PALETTES.find((p) => p.id === palette)?.name;
  return (
    <SettingsSection title="界面">
      <SettingsRow
        id="setting-general-theme"
        title={<span id="general-theme-label">外观</span>}
        description={paletteName && (
          <a href={href("settings", "appearance")} className="inline-flex items-center gap-0.5 hover:text-fg">
            {paletteName} 配色<ChevronRight className="h-3 w-3" aria-hidden />
          </a>
        )}
        control={
          <div role="radiogroup" aria-labelledby="general-theme-label" className="seg">
            {MODES.map(({ k, label, icon: Icon }) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={appearance === k}
                aria-label={label}
                title={label}
                className={cx("seg-item h-7 w-8 justify-center px-0", appearance === k && "seg-on")}
                onClick={() => setAppearance(k)}
              >
                <Icon className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden />
              </button>
            ))}
          </div>
        }
      />
      {md && (
        <SettingsRow
          id="setting-sidebar-collapsed"
          title="收起侧栏"
          control={<Switch checked={sidebarPref ?? !lg} onChange={setSidebarCollapsedPref} label="收起侧栏" />}
        />
      )}
      {md && (
        <SettingsRow
          id="setting-profile-dock"
          title="会话旁显示客户档案"
          control={<Switch checked={dockPref ?? xl} onChange={setProfileDockPref} label="会话旁显示客户档案" />}
        />
      )}
    </SettingsSection>
  );
}

function ConnectionSettings({ onOpenUpdates }: { onOpenUpdates?: () => void }) {
  const { health, reachable } = useDeviceHealth("local");
  const remoteOnly = !!useDeviceConn("local")?.isRemoteOnly;
  const version = platform().appVersion;
  const [tone, text] =
    reachable === false ? ["bg-danger", "后端无法连接"]
    : !reachable ? ["bg-faint", "检测中"]
    : remoteOnly ? ["bg-ok", "遥控端 · 已连接"]
    : !health ? ["bg-ok", "后端已连接"]
    : health.llm ? ["bg-ok", "后端已连接 · LLM 已配置"]
    : ["bg-warn", "后端已连接 · LLM 未配置"];
  return (
    <SettingsSection title="连接与版本">
      {!platform().managedHost && <ServerAddress />}
      <SettingsRow
        id="setting-general-status"
        title="运行状态"
        description={
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className={cx("h-1.5 w-1.5 shrink-0 rounded-full", tone)} />
            {text}
          </span>
        }
        control={
          <a href={href("settings", "health")} className="btn-ghost">
            诊断<ChevronRight className="h-3.5 w-3.5" aria-hidden />
          </a>
        }
      />
      {onOpenUpdates && (
        <SettingsRow
          id="setting-app-updates"
          title="版本"
          description={version ? <span className="font-mono tabular-nums">{version}</span> : undefined}
          control={
            <button type="button" className="btn-outline" onClick={onOpenUpdates}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden />检查更新
            </button>
          }
        />
      )}
    </SettingsSection>
  );
}

const MODES: { k: Appearance; label: string; icon: typeof Sun }[] = [
  { k: "light", label: "浅色", icon: Sun },
  { k: "dark", label: "深色", icon: Moon },
  { k: "system", label: "跟随系统", icon: Monitor },
];

function AppearanceSettings() {
  const { appearance, palette, fontSmoothing } = useThemeState();
  const systemDark = useMedia("(prefers-color-scheme: dark)");
  const dark = appearance === "dark" || (appearance === "system" && systemDark);
  return (
    <>
      <SettingsSection title="外观">
        <SettingsRow
          id="setting-appearance-mode"
          title={<span id="appearance-mode">模式</span>}
          control={
            <div role="radiogroup" aria-labelledby="appearance-mode" className="seg">
              {MODES.map(({ k, label, icon: Icon }) => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={appearance === k}
                  className={cx("seg-item h-7 gap-1.5 px-2.5 text-[13px]", appearance === k && "seg-on")}
                  onClick={() => setAppearance(k)}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0 opacity-80" strokeWidth={1.8} aria-hidden />
                  {label}
                </button>
              ))}
            </div>
          }
        />
        {isMacOS() && (
          <SettingsRow
            id="setting-appearance-font-smoothing"
            title="字体平滑"
            control={<Switch checked={fontSmoothing} onChange={setFontSmoothing} label="字体平滑" />}
          />
        )}
      </SettingsSection>
      <SettingsSection id="setting-appearance-palette" title="配色方案">
        <fieldset className="p-4">
          <legend className="sr-only">配色</legend>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            {PALETTES.map((p) => {
              const t = resolveTokens(p, dark);
              const c = (k: keyof RoleSpec) => toHex(t[k]);
              const on = palette === p.id;
              return (
                <label key={p.id} className={cx("palette-option", on && "palette-option-on")}>
                  <input type="radio" name="palette" value={p.id} checked={on} onChange={() => setPalette(p.id)} className="sr-only" />
                  <span aria-hidden className="palette-preview" style={{ background: c("panel"), borderColor: c("line") }}>
                    <span className="w-[32%] border-r" style={{ background: c("sidebar"), borderColor: c("sidebar-border") }}>
                      <span className="mx-1.5 mt-2 block h-2 rounded-sm" style={{ background: c("sidebar-active"), boxShadow: `0 0 0 0.5px ${c("sidebar-border")}` }} />
                      <span className="mx-1.5 mt-1.5 block h-1 w-2/3 rounded-sm" style={{ background: c("sidebar-muted"), opacity: 0.45 }} />
                    </span>
                    <span className="flex flex-1 flex-col gap-1.5 p-2">
                      <span className="h-1.5 w-3/4 rounded-sm" style={{ background: c("fg"), opacity: 0.82 }} />
                      <span className="h-2.5 w-4/5 rounded" style={{ background: c("bubble") }} />
                      <span className="mt-auto h-2.5 w-7 self-end rounded-[3px]" style={{ background: c("primary") }} />
                    </span>
                  </span>
                  <span className="flex items-center justify-between text-[13px]">
                    <span>{p.name}</span>
                    {on && <Check className="h-3.5 w-3.5 text-primary" aria-hidden />}
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
      </SettingsSection>
    </>
  );
}

const CLOSE_BEHAVIORS: { k: CloseBehavior; label: string }[] = [
  { k: "ask", label: "每次询问" },
  { k: "minimize", label: "最小化到托盘" },
  { k: "quit", label: "完全退出" },
];

function CloseBehaviorSettings() {
  const { state } = useDesktopHostState();
  const [busy, setBusy] = useState(false);
  if (!platform().isDesktop || !platform().setCloseBehavior) return null;
  const current: CloseBehavior = state?.closeBehavior ?? "ask";
  const pick = async (next: CloseBehavior) => {
    if (busy || next === current) return;
    setBusy(true);
    try {
      await setDesktopCloseBehavior(next);
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsRow
      id="setting-close-behavior"
      title={<span id="close-behavior-label">点击关闭按钮时</span>}
      description="仅本机作为 AI 服务端运行时生效"
      control={
        <div role="radiogroup" aria-labelledby="close-behavior-label" className="seg">
          {CLOSE_BEHAVIORS.map(({ k, label }) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={current === k}
              disabled={busy}
              className={cx("seg-item h-7 px-3 text-[13px]", current === k && "seg-on")}
              onClick={() => void pick(k)}
            >
              {label}
            </button>
          ))}
        </div>
      }
    />
  );
}

function DesktopPermissionSettings() {
  const perm = useDesktopPermissionGuide();
  if (!perm.available || !perm.guide) return null;
  const guide = perm.guide;
  const pending = guide.items.filter((i) => i.required && i.status !== "granted").length;
  const statusText = !guide.ready ? `${pending} 项待开启` : guide.needsRestart ? "重启后生效" : "已就绪";
  const target = guide.items.find((i) => i.required && i.status !== "granted" && i.settingsTarget)?.settingsTarget;
  return (
    <SettingsRow
      id="setting-desktop-permissions"
      title="系统权限"
      description={
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden
            className={cx(
              "h-1.5 w-1.5 shrink-0 rounded-full",
              !guide.ready ? "bg-warn" : guide.needsRestart ? "bg-primary" : "bg-ok",
            )}
          />
          <span>{platformDisplayName(guide.platform)} · {statusText}</span>
        </span>
      }
      control={
        <>
          {guide.needsRestart ? (
            <button type="button" className="btn-primary" onClick={() => void perm.relaunchApp()}>
              重启生效
            </button>
          ) : guide.supportsFloatingHelper && !guide.ready ? (
            <button type="button" className="btn-primary" onClick={() => void perm.openHelper(target)}>
              前往设置
            </button>
          ) : null}
          <button type="button" className="btn-outline" onClick={openPermissionOnboardingModal}>
            查看
          </button>
        </>
      }
    />
  );
}

function DesktopAppSection() {
  const perm = useDesktopPermissionGuide();
  const hasClose = !!(platform().isDesktop && platform().setCloseBehavior);
  const hasPerm = !!(perm.available && perm.guide);
  if (!hasClose && !hasPerm) return null;
  return (
    <SettingsSection title="桌面应用">
      <CloseBehaviorSettings />
      <DesktopPermissionSettings />
    </SettingsSection>
  );
}

function HealthSettings() {
  const { health, reachable } = useDeviceHealth("local");
  const localConn = useDeviceConn("local");
  const conn = localConn?.connState ?? "connecting";
  const remoteOnly = !!localConn?.isRemoteOnly;
  const enabled = useConnections().filter((c) => c.enabled);
  const online = enabled.filter((c) => c.status.phase === "online").length;
  const rows: [string, boolean | null, string][] = remoteOnly
    ? [
        ["本机角色", true, "遥控端"],
        ["本机通道", reachable, reachable ? "已连接" : reachable === false ? "无法连接" : "检测中"],
        ["实时推送", conn === "open", conn === "open" ? "已连接" : conn === "down" ? "已断开，重连中" : "连接中"],
      ]
    : [
        ["后端", reachable, reachable ? "已连接" : reachable === false ? "无法连接" : "检测中"],
        ["实时推送", conn === "open", conn === "open" ? "已连接" : conn === "down" ? "已断开，重连中" : "连接中"],
        ["LLM", health?.llm ?? null, health ? (health.llm ? "已配置" : "未配置") : "—"],
        ...(health?.amap ? [["高德地图", true, "已配置"] as [string, boolean, string]] : []),
      ];
  return (
    <SettingsSection id="setting-health-status" title="健康状态">
      {rows.map(([name, on, text]) => (
        <SettingsRow
          key={name}
          title={name}
          control={
            <span className="flex items-center gap-2 text-[13px] text-muted">
              <span className={cx("h-1.5 w-1.5 rounded-full", on ? "bg-ok" : name === "后端" && on === false ? "bg-danger" : "bg-faint")} />
              {text}
            </span>
          }
        />
      ))}
      {health?.workspace && (
        <SettingsRow
          id="setting-health-workspace"
          title="工作区路径"
          control={<span className="max-w-[360px] break-all text-right font-mono text-2xs text-muted">{health.workspace}</span>}
        />
      )}
      {enabled.length > 1 && (
        <div className="px-4 py-2">
          <a href={href("environments")} className="row-link text-[13px]">
            <span className="flex-1">{online > 0 ? <>已连接 <span className="tabular-nums">{online}</span> 台环境</> : "暂无已连接环境"}</span>
            <ChevronRight aria-hidden className="h-4 w-4 text-faint" />
          </a>
        </div>
      )}
    </SettingsSection>
  );
}

export function Settings({ section = "general", onOpenUpdates }: { section?: "general" | "appearance" | "health"; onOpenUpdates?: () => void } = {}) {
  return (
    <div className="h-full overflow-y-auto bg-app">
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-7 px-5 pb-12 pt-6 sm:px-8 sm:pt-8">
        {section === "appearance" ? (
          <AppearanceSettings />
        ) : section === "health" ? (
          <HealthSettings />
        ) : (
          <>
            <BusinessSettings />
            <InterfaceSettings />
            <DesktopAppSection />
            <ConnectionSettings onOpenUpdates={onOpenUpdates} />
            <Optional><ProgressSettingsSection /></Optional>
          </>
        )}
      </div>
    </div>
  );
}
