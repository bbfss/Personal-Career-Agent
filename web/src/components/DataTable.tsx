// 通用数据表宿主：多视图（表格 / 看板 / 画廊 / 日历）、筛选、排序、分组、底栏统计、就地编辑与批量操作。整页与文档内嵌共用
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown, ArrowDownUp, ArrowLeftToLine, ArrowRightToLine, ArrowUp, Calendar, Check, ChevronDown, ChevronRight, CircleDot, Columns3, Copy,
  Download, EyeOff, GripVertical, Hash, ListFilter, Maximize2, PanelRightOpen, Pencil, Plus, Rows3, Search, SquareCheck, SquarePen, Tags, Trash2, Type, X,
  type LucideIcon,
} from "lucide-react";
import {
  blankView, DEFAULT_VIEW_ID, errText, fieldKind, formatValue, isEmptyValue, matchAll, needsValue, OP_LABEL, OPS, orderColumns, sortRows, toCsv, valueProblem,
  type AggregationId, type ColKind, type Cond, type FieldSpec, type Op, type SortRule, type TableDensity, type TableLayoutId, type TableView,
} from "../core";
import { cx, Empty, FieldInput, Modal, MultiSelect, Select, Spinner, Switch, toast, useMedia } from "../ui";
import {
  AGGREGATION_LABEL, aggregationsForKind, BoardLayout, CalendarLayout, computeAggregation, GalleryLayout, LAYOUT_BY_ID, LAYOUT_PLUGINS, RichCell,
  type LayoutProps, type PluginCol,
} from "./TablePlugins";

// ---------------------------------------------------------------- 列

export type DataCol = PluginCol;
export interface ColumnAnchor { key: string; side: "left" | "right" }
export interface DataTableViewHandle {
  /** 新建字段后让它出现在视图里；给了锚点就插到锚点旁边 */
  revealColumn(key: string, anchor?: ColumnAnchor): void;
  /** 字段删除后清掉视图里对它的引用 */
  pruneColumn(key: string): void;
}

const KIND_OF: Record<string, ColKind> = { string: "text", int: "number", number: "number", enum: "enum", multi: "list", tags: "list", date: "date", bool: "bool" };
export const colKind = (f: FieldSpec): ColKind => KIND_OF[fieldKind(f)] ?? "text";
export const KIND_ICON: Record<ColKind, LucideIcon> = { text: Type, number: Hash, date: Calendar, enum: CircleDot, list: Tags, bool: SquareCheck };
const DEFAULT_WIDTH: Record<ColKind, number> = { text: 144, number: 96, date: 116, enum: 120, list: 180, bool: 80 };
const FORMAT_WIDTH: Partial<Record<string, number>> = { currency: 140, progress: 144, rating: 124, url: 180 };
export const colWidth = (col: DataCol, widths: Readonly<Record<string, number>>, primaryKey?: string) =>
  widths[col.key] ?? col.defaultWidth ?? (col.key === primaryKey ? 220 : Math.max(FORMAT_WIDTH[col.spec?.format ?? ""] ?? DEFAULT_WIDTH[col.kind], Math.min(220, col.label.length * 14 + 40)));
export const Cell = RichCell;

const CHECK_W = 40, TRAIL_W = 44, CARD_H = 64, OVERSCAN = 12;
const DENSITIES: readonly TableDensity[] = ["compact", "normal", "tall"];
const DENSITY_LABEL: Record<TableDensity, string> = { compact: "紧凑", normal: "标准", tall: "宽松" };
const ROW_H: Record<TableDensity, number> = { compact: 32, normal: 38, tall: 48 };
const DENSITY_ROW: Record<TableDensity, string> = { compact: "[&>td]:!h-8", normal: "", tall: "[&>td]:!h-12" };
const GROUPABLE = new Set<ColKind>(["enum", "bool", "list"]);
const EMPTY_GROUP = "\u0000";

const plainText = (v: unknown): ReactNode =>
  isEmptyValue(v) ? null : Array.isArray(v) ? v.join("、") : typeof v === "boolean" ? (v ? "是" : "否")
    : typeof v === "number" ? <span className="tabular-nums">{v}</span> : String(v);
const csvText = (col: DataCol, raw: unknown) =>
  col.spec ? formatValue(col.spec, raw) : isEmptyValue(raw) ? "" : Array.isArray(raw) ? raw.join("、") : String(raw);
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const normalizeView = (v: TableView): TableView => ({ ...blankView(v.id, v.name), ...v });

// ---------------------------------------------------------------- 虚拟滚动

/** 只渲染可见行，几千条记录时筛选和滚动仍然流畅 */
export function useVisibleRows(count: number, rowHeight: number) {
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

export interface ViewsOptions {
  /** 来自服务端的视图（多设备同步、助理可改）；不给则只存在本机 */
  externalViews?: readonly TableView[];
  initialViewId?: string;
  onUpsertView?: (view: TableView) => void | Promise<void>;
  onDeleteView?: (viewId: string) => void | Promise<void>;
}
type ViewPatch = Partial<TableView> | ((v: TableView) => Partial<TableView>);
/** 拖列宽、输入筛选值这类连续改动合并后再保存 */
const SLOW_KEYS = new Set<string>(["widths", "conds"]);
const PERSIST_DELAY = 600;
const newViewId = () => `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

export function useViews(storageKey: string, opts: ViewsOptions = {}) {
  const external = !!opts.externalViews;
  const readLocal = (): { views: TableView[]; active: string } => {
    try {
      const saved = JSON.parse(globalThis.localStorage?.getItem(storageKey) ?? "null") as { views?: TableView[]; active?: string } | null;
      if (saved) return { views: saved.views?.length ? saved.views.map(normalizeView) : [blankView()], active: saved.active ?? DEFAULT_VIEW_ID };
    } catch { /* 读不到就用默认视图 */ }
    return { views: [blankView()], active: DEFAULT_VIEW_ID };
  };
  const [local, setLocal] = useState(readLocal);
  const [activeId, setActiveId] = useState(() => opts.initialViewId || local.active);
  useEffect(() => {
    const next = readLocal();
    setLocal(next);
    setActiveId(opts.initialViewId || next.active);
  }, [storageKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const commitLocal = (next: { views: TableView[]; active: string }) => {
    setLocal(next);
    try { globalThis.localStorage?.setItem(storageKey, JSON.stringify(external ? { views: [], active: next.active } : next)); } catch { /* 无法保存时只在本次生效 */ }
  };

  // 服务端视图：本机改动先显示，保存成功且服务端推回新版本后再以服务端为准
  const [overrides, setOverrides] = useState<Record<string, TableView>>({});
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  const settled = useRef(new Set<string>());
  const latest = useRef(new Map<string, TableView>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const opt = useRef(opts);
  opt.current = opts;
  const extSig = useMemo(() => (opts.externalViews ? JSON.stringify(opts.externalViews) : ""), [opts.externalViews]);
  useEffect(() => {
    if (!opts.externalViews) return;
    const ids = [...settled.current];
    settled.current.clear();
    if (ids.length) setOverrides((o) => Object.fromEntries(Object.entries(o).filter(([id]) => !ids.includes(id))));
    const present = new Set(opts.externalViews.map((v) => v.id));
    setRemoved((r) => (r.size && [...r].some((id) => !present.has(id)) ? new Set([...r].filter((id) => present.has(id))) : r));
  }, [extSig]); // eslint-disable-line react-hooks/exhaustive-deps

  const send = (id: string) => {
    timers.current.delete(id);
    const fn = opt.current.onUpsertView, cur = latest.current.get(id);
    if (!fn || !cur) return;
    settled.current.delete(id);
    Promise.resolve(fn(cur)).then(
      () => { if (latest.current.get(id) === cur) settled.current.add(id); },
      (e: unknown) => {
        toast(`视图没有保存：${errText(e)}`, "error");
        if (latest.current.get(id) === cur) setOverrides(({ [id]: _, ...rest }) => rest);
      },
    );
  };
  const persist = (v: TableView, slow: boolean) => {
    if (!external) return;
    latest.current.set(v.id, v);
    clearTimeout(timers.current.get(v.id));
    if (slow) timers.current.set(v.id, setTimeout(() => send(v.id), PERSIST_DELAY));
    else send(v.id);
  };
  useEffect(() => () => { for (const id of [...timers.current.keys()]) { clearTimeout(timers.current.get(id)); send(id); } }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const views = useMemo((): TableView[] => {
    if (!opts.externalViews) return local.views;
    const ext = opts.externalViews.filter((v) => !removed.has(v.id)).map((v) => normalizeView(overrides[v.id] ?? v));
    const extra = Object.values(overrides).filter((v) => !removed.has(v.id) && !opts.externalViews!.some((e) => e.id === v.id));
    const all = [...ext, ...extra];
    return all.length ? all : [blankView()];
  }, [local.views, extSig, overrides, removed]); // eslint-disable-line react-hooks/exhaustive-deps
  const view = views.find((v) => v.id === activeId) ?? views[0];

  const write = (target: TableView, patch: Partial<TableView>, slow = false) => {
    const next = { ...target, ...patch };
    if (external) {
      setOverrides((o) => ({ ...o, [next.id]: next }));
      persist(next, slow);
    } else commitLocal({ active: activeId, views: local.views.map((v) => (v.id === next.id ? next : v)) });
  };
  const add = (next: TableView) => {
    if (external) {
      setOverrides((o) => ({ ...o, [next.id]: next }));
      persist(next, false);
      commitLocal({ ...local, active: next.id });
    } else commitLocal({ views: [...local.views, next], active: next.id });
    setActiveId(next.id);
  };
  return {
    views, view,
    pick: (id: string) => { setActiveId(id); commitLocal({ ...local, active: id }); },
    update: (patch: ViewPatch) => {
      const p = typeof patch === "function" ? patch(view) : patch;
      const keys = Object.keys(p);
      write(view, p, keys.length > 0 && keys.every((k) => SLOW_KEYS.has(k)));
    },
    create: (name: string, base: Partial<TableView> = {}) => add(normalizeView({ ...blankView(newViewId(), name), ...base })),
    duplicate: (id: string) => {
      const src = views.find((v) => v.id === id);
      if (src) add({ ...src, id: newViewId(), name: `${src.name} 副本`.slice(0, 20) });
    },
    rename: (id: string, name: string) => { const v = views.find((x) => x.id === id); if (v) write(v, { name }); },
    remove: (id: string) => {
      if (views.length < 2) return;
      const rest = views.filter((v) => v.id !== id);
      const nextActive = view.id === id ? rest[0].id : view.id;
      setActiveId(nextActive);
      if (!external) { commitLocal({ views: local.views.filter((v) => v.id !== id), active: nextActive }); return; }
      commitLocal({ ...local, active: nextActive });
      clearTimeout(timers.current.get(id));
      timers.current.delete(id);
      latest.current.delete(id);
      setRemoved((r) => new Set(r).add(id));
      const fn = opt.current.onDeleteView;
      if (!fn) return;
      Promise.resolve(fn(id)).catch((e: unknown) => {
        toast(`视图没有删除：${errText(e)}`, "error");
        setRemoved((r) => { const n = new Set(r); n.delete(id); return n; });
      });
    },
  };
}

// ---------------------------------------------------------------- 浮层

/** 贴着触发按钮的浮层；点外面或按 Esc 关闭。下拉菜单、对话框都在页面别处渲染，点它们不算点外面 */
export function Floating({ anchor, onClose, children, width = 320, label }: { anchor: HTMLElement | null; onClose: () => void; children: ReactNode; width?: number; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useLayoutEffect(() => {
    if (!anchor) return;
    const place = () => {
      const r = anchor.getBoundingClientRect();
      const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
      const below = r.bottom + 4, height = ref.current?.offsetHeight ?? 0;
      // 下方放不下且上方更宽裕时翻到上面（底栏统计菜单）
      const top = height && below + height > window.innerHeight - 8 && r.top - 4 - height > 8 ? r.top - 4 - height : Math.min(below, window.innerHeight - 120);
      setPos({ top, left });
    };
    place();
    const frame = requestAnimationFrame(place);
    window.addEventListener("resize", place);
    return () => { cancelAnimationFrame(frame); window.removeEventListener("resize", place); };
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
  return createPortal(<div ref={ref} role="dialog" aria-label={label} style={{ top: pos?.top ?? -9999, left: pos?.left ?? -9999, width, visibility: pos ? undefined : "hidden" }}
    className="glass-pop fixed z-50 max-h-[min(480px,calc(100vh-24px))] overflow-y-auto rounded-xl border border-line p-2 shadow-[0_10px_30px_rgb(0_0_0/0.12)]">
    {children}
  </div>, document.body);
}

export const MenuItem = ({ icon: Icon, children, onClick, danger, disabled }: { icon: LucideIcon; children: ReactNode; onClick: () => void; danger?: boolean; disabled?: boolean }) =>
  <button type="button" role="menuitem" className={cx("popover-action w-full", danger && "text-danger")} disabled={disabled} onClick={onClick}>
    <Icon className={cx("h-4 w-4", danger ? "text-danger" : "text-muted")} aria-hidden />{children}</button>;
export const MenuSep = () => <div role="separator" className="-mx-2 my-1 h-px bg-line" />;
const CheckItem = ({ on, children, onClick }: { on: boolean; children: ReactNode; onClick: () => void }) =>
  <button type="button" role="menuitemradio" aria-checked={on} className="popover-action w-full" onClick={onClick}>
    <span className="min-w-0 flex-1 truncate">{children}</span>{on && <Check className="h-4 w-4 shrink-0 text-primary" aria-hidden />}</button>;
const ConfigRow = ({ label, children }: { label: string; children: ReactNode }) =>
  <div className="flex min-h-9 items-center justify-between gap-3 px-1.5 text-[13px]"><span className="shrink-0 text-muted">{label}</span>{children}</div>;

// ---------------------------------------------------------------- 筛选、排序、字段面板

const newCondId = () => Math.random().toString(36).slice(2, 9);
function ValueInput({ col, cond, options, onChange }: { col: DataCol; cond: Cond; options: string[]; onChange: (v: Cond["value"]) => void }) {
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

function FilterPanel({ cols, primaryKey, view, optionsOf, update }: { cols: DataCol[]; primaryKey: string; view: TableView; optionsOf: (col: DataCol) => string[]; update: (p: Partial<TableView>) => void }) {
  const byKey = new Map(cols.map((c) => [c.key, c]));
  const setCond = (id: string, patch: Partial<Cond>) => update({ conds: view.conds.map((c) => (c.id === id ? { ...c, ...patch } : c)) });
  const add = () => {
    const col = cols.find((c) => c.key !== primaryKey) ?? cols[0];
    if (col) update({ conds: [...view.conds, { id: newCondId(), key: col.key, op: OPS[col.kind][0], value: "" }] });
  };
  return <div className="flex flex-col gap-2 p-1">
    {view.conds.length > 1 && <Select aria-label="条件关系" className="h-8" wrapperClassName="!w-40" value={view.match} onChange={(v) => update({ match: v as TableView["match"] })}
      options={[{ value: "and", label: "满足全部条件" }, { value: "or", label: "满足任一条件" }]} />}
    {view.conds.map((cond) => {
      const col = byKey.get(cond.key);
      if (!col) return null;
      return <div key={cond.id} className="flex items-center gap-1.5">
        <Select aria-label="筛选的列" className="h-8" wrapperClassName="!w-28 shrink-0" value={cond.key} onChange={(key) => {
          const next = byKey.get(key);
          if (next) setCond(cond.id, { key, op: OPS[next.kind][0], value: "" });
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

function SortPanel({ cols, view, update }: { cols: DataCol[]; view: TableView; update: (p: Partial<TableView>) => void }) {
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

function ColumnsPanel({ cols, primaryKey, hidden, update, onCreate }: { cols: DataCol[]; primaryKey: string; hidden: ReadonlySet<string>; update: (p: Partial<TableView>) => void; onCreate?: () => void }) {
  const [drag, setDrag] = useState<string | null>(null);
  const move = (from: string, to: string) => {
    if (from === to) return;
    const keys = cols.map((c) => c.key).filter((k) => k !== from && k !== primaryKey);
    keys.splice(keys.indexOf(to), 0, from);
    update({ order: keys });
  };
  return <div className="flex flex-col p-1">
    <div className="mb-1 flex items-center gap-2 px-1">
      <span className="flex-1 text-2xs tabular-nums text-faint">{cols.length - hidden.size} / {cols.length} 列显示</span>
      <button type="button" className="text-action text-2xs" onClick={() => update({ hidden: [] })}>全部显示</button>
      <button type="button" className="text-action text-2xs" onClick={() => update({ hidden: cols.filter((c) => c.key !== primaryKey).map((c) => c.key) })}>全部隐藏</button>
    </div>
    <ul aria-label="列">
      {cols.map((c) => {
        const Icon = KIND_ICON[c.kind];
        const fixed = c.key === primaryKey;
        return <li key={c.key} draggable={!fixed} onDragStart={() => setDrag(c.key)} onDragEnd={() => setDrag(null)}
          onDragOver={(e) => { if (drag && !fixed) e.preventDefault(); }} onDrop={() => { if (drag) move(drag, c.key); setDrag(null); }}
          className={cx("flex h-9 items-center gap-2 rounded-md px-1.5 hover:bg-hover", drag === c.key && "opacity-50")}>
          <GripVertical className={cx("h-3.5 w-3.5 shrink-0 text-faint", fixed ? "invisible" : "cursor-grab")} aria-hidden />
          <Icon className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
          <span className="min-w-0 flex-1 truncate">{c.label}</span>
          <Switch label={`显示 ${c.label}`} checked={!hidden.has(c.key)} disabled={fixed}
            onChange={(on) => update({ hidden: on ? [...hidden].filter((k) => k !== c.key) : [...hidden, c.key] })} />
        </li>;
      })}
    </ul>
    {onCreate && <><MenuSep /><MenuItem icon={Plus} onClick={onCreate}>新建字段</MenuItem></>}
  </div>;
}

function NewViewPanel({ onCreate }: { onCreate: (layout: TableLayoutId, name: string) => void }) {
  const [layout, setLayout] = useState<TableLayoutId>("table");
  const [name, setName] = useState("");
  return <form className="flex flex-col gap-3 p-1" onSubmit={(e) => { e.preventDefault(); onCreate(layout, name.trim().slice(0, 20) || LAYOUT_BY_ID[layout].label); }}>
    <div role="radiogroup" aria-label="布局" className="grid grid-cols-4 gap-1.5">
      {LAYOUT_PLUGINS.map((p) => {
        const Icon = p.icon, on = layout === p.id;
        return <button key={p.id} type="button" role="radio" aria-checked={on} onClick={() => setLayout(p.id)}
          className={cx("flex h-16 flex-col items-center justify-center gap-1.5 rounded-lg border text-[12px] transition-colors",
            on ? "border-primary bg-primary-soft font-medium text-fg" : "border-line text-muted hover:bg-hover hover:text-fg")}>
          <Icon className={cx("h-5 w-5", on ? "text-primary" : "text-faint")} aria-hidden />{p.label}
        </button>;
      })}
    </div>
    <input autoFocus className="input h-8" aria-label="视图名称" maxLength={20} placeholder={LAYOUT_BY_ID[layout].label} value={name} onChange={(e) => setName(e.target.value)} />
    <button type="submit" className="btn-primary h-8">创建</button>
  </form>;
}

function ViewNameInput({ initial, onDone }: { initial: string; onDone: (name: string) => void }) {
  const [name, setName] = useState(initial);
  const done = useRef(false);
  const finish = (v: string) => { if (done.current) return; done.current = true; onDone(v.trim().slice(0, 20)); };
  return <input autoFocus className="input my-auto h-7 w-28 shrink-0 px-2 text-[13px]" aria-label="视图名称" placeholder="视图名称" maxLength={20} value={name}
    onChange={(e) => setName(e.target.value)} onBlur={() => finish(name)}
    onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) finish(name); if (e.key === "Escape") finish(""); }} />;
}

// ---------------------------------------------------------------- 单元格编辑与批量修改

/** 单元格就地编辑：Enter 或离开保存，Esc 取消；选项类改完即存 */
function EditCell({ spec, value, height, onSave, onCancel }: { spec: FieldSpec; value: unknown; height: number; onSave: (v: unknown, original: unknown) => void; onCancel: () => void }) {
  // 开始编辑时的值：保存时据此判断有没有改动、别人是否已经改过
  const [original] = useState(value);
  const [draft, setDraft] = useState(value);
  const box = useRef<HTMLDivElement>(null);
  const kind = fieldKind(spec);
  const instant = kind === "enum" || kind === "bool";
  const problem = valueProblem(spec, draft);
  const commit = (v = draft) => { if (!valueProblem(spec, v)) onSave(v, original); };
  return <div ref={box} style={{ height: height - 1 }} className="relative -mx-2 flex items-center bg-panel px-1 ring-2 ring-inset ring-primary"
    onClick={(e) => e.stopPropagation()}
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

function BulkEdit<R>({ cols, rows, unit, noun, rowLabel, patch, onDone, onClose }: {
  cols: DataCol[]; rows: R[]; unit: string; noun: string; rowLabel: (row: R) => string;
  patch: (row: R, spec: FieldSpec, value: unknown) => Promise<void>; onDone: (failed: R[]) => void; onClose: () => void;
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
    const failed: R[] = [];
    for (const row of rows) {
      try { await patch(row, spec, next); } catch { failed.push(row); }
    }
    setBusy(false);
    if (failed.length) setError(`${rows.length - failed.length} ${unit}已更新，${failed.length} ${unit}失败：${failed.slice(0, 5).map(rowLabel).join("、")}${failed.length > 5 ? " 等" : ""}`);
    else toast(`已更新 ${rows.length} ${unit}${noun}`, "ok");
    onDone(failed);
    if (!failed.length) onClose();
  };
  return <Modal open title={`批量修改 ${rows.length} ${unit}${noun}`} onClose={() => !busy && onClose()} width={440}>
    <div className="flex flex-col gap-3">
      <Select aria-label="要修改的字段" value={key} onChange={(k) => { setKey(k); setValue(null); setClearing(false); }} options={editable.map((c) => ({ value: c.key, label: c.label }))} />
      {spec && !clearing && <FieldInput key={spec.name} spec={spec} value={value} onChange={setValue} invalid={!!problem && !empty} />}
      {spec && !spec.required && <label className="flex items-center gap-2 text-[13px]">
        <input type="checkbox" checked={clearing} onChange={(e) => setClearing(e.target.checked)} />改为清空
      </label>}
      {clearing && spec && <p className="text-[13px] text-danger">{rows.length} {unit}{noun}的{spec.label}会被清空。</p>}
      {problem && !empty && <p className="text-[13px] text-danger">{problem}</p>}
      {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className={clearing ? "btn-danger" : "btn-primary"} disabled={busy || !ready} onClick={apply}>
          {busy && <Spinner className="h-3.5 w-3.5" />}{error ? "重试失败的" : clearing ? `清空 ${rows.length} ${unit}` : "应用"}</button>
      </div>
    </div>
  </Modal>;
}

// ---------------------------------------------------------------- 分组

interface Group<R> { key: string; value: unknown; rows: R[] }
function groupRows<R>(rows: readonly R[], col: DataCol, raw: (row: R) => unknown): Group<R>[] {
  const map = new Map<string, Group<R>>();
  const add = (key: string, value: unknown, row: R) => {
    let g = map.get(key);
    if (!g) map.set(key, g = { key, value, rows: [] });
    g.rows.push(row);
  };
  for (const row of rows) {
    const v = raw(row);
    if (isEmptyValue(v) || (Array.isArray(v) && !v.length)) add(EMPTY_GROUP, null, row);
    else if (Array.isArray(v)) for (const item of new Set(v.map(String))) add(item, item, row);
    else if (typeof v === "boolean") add(String(v), v, row);
    else add(String(v), v, row);
  }
  const options = col.options ?? [];
  const rank = (g: Group<R>) => g.key === EMPTY_GROUP ? Infinity : col.kind === "bool" ? (g.key === "true" ? 0 : 1) : options.includes(g.key) ? options.indexOf(g.key) : options.length;
  return [...map.values()].map((g, i) => ({ g, i })).sort((a, b) => rank(a.g) - rank(b.g) || a.i - b.i).map((x) => x.g);
}

// ---------------------------------------------------------------- 组件

type Panel =
  | { kind: "filter" | "sort" | "columns" | "view" | "newView"; anchor: HTMLElement }
  | { kind: "header" | "agg"; anchor: HTMLElement; key: string };

export interface DataTableHeaderInfo { shown: number; total: number; countText: string }

export interface DataTableProps<R> {
  /** 视图在本机的保存位置；服务端视图时只记当前选中的视图 */
  storageKey: string;
  rows: R[] | null;
  cols: DataCol[];
  /** 固定在左侧、不可隐藏的主列；默认第一列 */
  primaryKey?: string;
  /** 视图还没改过列时默认隐藏的列 */
  defaultHidden?: readonly string[];
  rowKey: (row: R) => string;
  rowLabel: (row: R) => string;
  rowClassName?: (row: R) => string | false | null | undefined;
  onRowClick?: (row: R) => void;
  searchPlaceholder?: string;
  searchInputName?: string;
  searchText: (row: R) => string;
  /** 量词，如「位」「条」 */
  unitLabel?: string;
  /** 名词，如「客户」「记录」 */
  itemNoun?: string;
  headerClassName?: string;
  renderHeaderLeft: (info: DataTableHeaderInfo) => ReactNode;
  headerRight?: ReactNode;
  alerts?: ReactNode;
  loading?: boolean;
  emptyRows?: ReactNode;
  emptyFiltered?: ReactNode | ((clear: () => void) => ReactNode);
  cellValue: (row: R, col: DataCol) => unknown;
  /** 返回 undefined 时使用默认渲染 */
  renderCell?: (row: R, col: DataCol, value: unknown) => ReactNode | undefined;
  canEditCell?: (row: R, col: DataCol) => boolean;
  /** 自行处理冲突提示；抛错时统一提示没有保存 */
  onSaveCell?: (row: R, col: DataCol, value: unknown, original: unknown) => Promise<void>;
  formatCsvCell?: (row: R, col: DataCol, raw: unknown) => string;
  csvFilename?: string;
  canEditFields?: boolean;
  canEditPrimaryField?: boolean;
  canDeleteField?: (col: DataCol) => boolean;
  onFieldCreate?: (anchor?: ColumnAnchor) => void;
  onFieldEdit?: (col: DataCol) => void;
  onFieldDelete?: (col: DataCol) => void;
  onBulkPatchRow?: (row: R, spec: FieldSpec, value: unknown) => Promise<void>;
  onBulkDeleteRows?: (rows: R[]) => void | Promise<void>;
  onRowDelete?: (row: R) => void;
  renderMobileCard?: (row: R) => ReactNode;
  mobileCardHeight?: number;
  /** 桌面表格模式；默认按屏幕宽度判断 */
  docked?: boolean;
  viewActionsRef?: { current: DataTableViewHandle | null };
  exportRef?: { current: (() => void) | null };

  externalViews?: TableView[];
  initialViewId?: string;
  initialLayout?: TableLayoutId;
  initialGroupBy?: string;
  onUpsertView?: (view: TableView) => void | Promise<void>;
  onDeleteView?: (viewId: string) => void | Promise<void>;
  getRowBody?: (row: R) => string;
  onOpenPeek?: (row: R) => void;
  onQuickAdd?: (prefill?: Record<string, unknown>) => void;
  embedded?: boolean;
  fullscreenHref?: string;
}

export default function DataTable<R>(props: DataTableProps<R>) {
  const {
    storageKey, rows, cols, rowKey, rowLabel, cellValue, searchText, renderCell, canEditCell, onSaveCell, onRowClick, onOpenPeek, onQuickAdd,
    canEditFields = false, embedded = false,
  } = props;
  const wide = useMedia("(min-width: 768px)");
  const docked = props.docked ?? wide;
  const primaryKey = props.primaryKey ?? cols[0]?.key ?? "";
  const unit = props.unitLabel ?? "条", noun = props.itemNoun ?? "记录";
  const views = useViews(storageKey, { externalViews: props.externalViews, initialViewId: props.initialViewId, onUpsertView: props.onUpsertView, onDeleteView: props.onDeleteView });
  // 内嵌块指定的布局、分组只叠加显示，用户在菜单里改了才写入视图
  const [pin, setPin] = useState<{ layout?: TableLayoutId; group_by?: string }>(() => ({ layout: props.initialLayout, group_by: props.initialGroupBy }));
  const view = useMemo((): TableView => ({
    ...views.view,
    ...(pin.layout ? { layout: pin.layout } : {}),
    ...(pin.group_by ? { group_by: pin.group_by } : {}),
  }), [views.view, pin]);
  const layout: TableLayoutId = view.layout ?? "table";
  const density: TableDensity = view.density ?? "normal";
  const rowH = ROW_H[density];

  const [q, setQ] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const keyword = useDeferredValue(q.trim().toLowerCase());
  const [panel, setPanel] = useState<Panel | null>(null);
  const [editing, setEditing] = useState<{ ref: string; key: string } | null>(null);
  const [pending, setPending] = useState<Record<string, unknown>>({});
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [bulk, setBulk] = useState<"edit" | "delete" | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [naming, setNaming] = useState<{ id: string } | null>(null);
  const [resizing, setResizing] = useState<{ key: string; x: number; w: number } | null>(null);
  const [dragCol, setDragCol] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());

  const colByKey = useMemo(() => new Map(cols.map((c) => [c.key, c])), [cols]);
  const primaryCol = colByKey.get(primaryKey);
  const restCols = useMemo(() => cols.filter((c) => c.key !== primaryKey), [cols, primaryKey]);
  const orderedRest = useMemo(() => orderColumns(restCols, view.order), [restCols, view.order]);
  // 第一次打开时沿用默认隐藏；视图改过列以后以视图为准
  const hidden = useMemo(() => new Set(view.hidden.length || view.order.length ? view.hidden : props.defaultHidden ?? []), [view.hidden, view.order, props.defaultHidden]);
  const shownCols = useMemo(() => [...(primaryCol ? [primaryCol] : []), ...orderedRest.filter((c) => !hidden.has(c.key))], [primaryCol, orderedRest, hidden]);
  const allOrdered = useMemo(() => [...(primaryCol ? [primaryCol] : []), ...orderedRest], [primaryCol, orderedRest]);

  const update = (patch: Partial<TableView>) => {
    if ("layout" in patch || "group_by" in patch) setPin((p) => ({ layout: "layout" in patch ? undefined : p.layout, group_by: "group_by" in patch ? undefined : p.group_by }));
    views.update((v) => ({
      ...patch,
      // 第一次改列时把默认隐藏的列和当前顺序写进视图，之后以视图为准（「全部显示」后不会又回到默认隐藏）
      ...(patch.hidden === undefined && !v.hidden.length && !v.order.length && patch.order ? { hidden: [...hidden] } : {}),
      ...(patch.hidden !== undefined && !v.order.length && !patch.order ? { order: orderedRest.map((c) => c.key) } : {}),
    }));
  };
  const pickView = (id: string) => { setPin({}); setPanel(null); views.pick(id); };

  const cell = useCallback((row: R, key: string): { raw: unknown; kind: ColKind; options?: readonly string[] } | null => {
    const col = colByKey.get(key);
    if (!col) return null;
    const pk = `${rowKey(row)}\0${key}`;
    return { raw: pk in pending ? pending[pk] : cellValue(row, col), kind: col.kind, options: col.options };
  }, [colByKey, pending, rowKey, cellValue]);
  const rawOf = useCallback((row: R, key: string) => cell(row, key)?.raw, [cell]);
  const total = rows?.length ?? 0;
  const shown = useMemo(() => (rows ? sortRows(
    rows.filter((r) => (!keyword || searchText(r).toLowerCase().includes(keyword)) && matchAll(view.conds, view.match, (key) => cell(r, key))),
    view.sorts, cell,
  ) : []), [rows, keyword, searchText, view.conds, view.match, view.sorts, cell]);
  const optionsOf = useCallback((col: DataCol) => {
    const seen = new Set(col.options ?? []);
    for (const r of rows ?? []) {
      const raw = cell(r, col.key)?.raw;
      for (const v of Array.isArray(raw) ? raw : isEmptyValue(raw) ? [] : [raw]) seen.add(String(v));
    }
    return [...seen];
  }, [rows, cell]);

  const groupable = useMemo(() => allOrdered.filter((c) => GROUPABLE.has(c.kind)), [allOrdered]);
  const dateCols = useMemo(() => allOrdered.filter((c) => c.kind === "date"), [allOrdered]);
  const groupCol = layout === "table" && view.group_by ? colByKey.get(view.group_by) : undefined;
  const groups = useMemo(() => (groupCol ? groupRows(shown, groupCol, (r) => rawOf(r, groupCol.key)) : null), [shown, groupCol, rawOf]);
  const list = useVisibleRows(groups ? 0 : shown.length, docked && layout === "table" ? rowH : props.mobileCardHeight ?? CARD_H);
  const visible = shown.slice(list.start, list.end);

  const editable = (row: R, col: DataCol) => !!onSaveCell && !!col.spec && !!canEditCell?.(row, col);
  const save = async (row: R, col: DataCol, value: unknown, original: unknown) => {
    setEditing(null);
    if (!onSaveCell || same(value, original)) return;
    // 编辑期间别人已经改了这一格：不覆盖，显示最新值让用户重新决定
    if (!same(cellValue(row, col), original)) {
      toast(`「${rowLabel(row)}」的${col.label}刚被更新，已显示最新内容，请重新编辑`, "error");
      return;
    }
    const pk = `${rowKey(row)}\0${col.key}`;
    setPending((p) => ({ ...p, [pk]: value }));
    try {
      await onSaveCell(row, col, value, original);
    } catch (e) {
      toast(`「${rowLabel(row)}」的${col.label}没有保存：${errText(e)}`, "error");
    } finally {
      setPending(({ [pk]: _, ...rest }) => rest);
    }
  };

  const selectedRows = shown.filter((r) => selected.has(rowKey(r)));
  const allChecked = shown.length > 0 && selectedRows.length === shown.length;
  const toggleRow = (key: string) => setSelected((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const exportCsv = () => {
    const out = selectedRows.length ? selectedRows : shown;
    const text = (row: R, col: DataCol) => {
      const raw = cell(row, col.key)?.raw;
      return props.formatCsvCell?.(row, col, raw) ?? csvText(col, raw);
    };
    const csv = toCsv([shownCols.map((c) => c.label), ...out.map((r) => shownCols.map((c) => text(r, c)))]);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    a.download = props.csvFilename ?? `${noun}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const clearAll = () => { update({ conds: [] }); setQ(""); };
  const sortBy = (key: string, dir: SortRule["dir"]) => update({ sorts: [{ key, dir }, ...view.sorts.filter((s) => s.key !== key)] });
  const filterBy = (col: DataCol, anchor: HTMLElement) => {
    update({ conds: [...view.conds, { id: newCondId(), key: col.key, op: OPS[col.kind][0], value: "" }] });
    setPanel({ kind: "filter", anchor });
  };
  const moveCol = (from: string, to: string) => {
    if (from === to || from === primaryKey || to === primaryKey) return;
    const keys = orderedRest.map((c) => c.key).filter((k) => k !== from);
    keys.splice(keys.indexOf(to), 0, from);
    update({ order: keys });
  };
  const setAggregation = (key: string, agg: AggregationId | null) => {
    const { [key]: _, ...rest } = view.aggregations ?? {};
    update({ aggregations: agg ? { ...rest, [key]: agg } : rest });
  };
  const setLayout = (next: TableLayoutId) => update({
    layout: next,
    ...(next === "board" && !(view.group_by && groupable.some((c) => c.key === view.group_by)) ? { group_by: groupable[0]?.key ?? null } : {}),
    ...(next === "calendar" && !(view.date_field && dateCols.some((c) => c.key === view.date_field)) ? { date_field: dateCols[0]?.key ?? null } : {}),
  });
  const createView = (next: TableLayoutId, name: string) => {
    setPanel(null);
    setPin({});
    views.create(name, {
      layout: next, hidden: view.hidden, order: view.order, widths: view.widths, density: view.density,
      group_by: next === "board" ? groupable[0]?.key ?? null : null,
      date_field: next === "calendar" ? dateCols[0]?.key ?? null : null,
    });
  };

  // 宿主新建 / 删除字段后调整视图
  const handle: DataTableViewHandle = {
    revealColumn: (key, anchor) => {
      if (anchor) {
        const keys = orderedRest.map((c) => c.key).filter((k) => k !== key);
        const at = keys.indexOf(anchor.key);
        keys.splice(at < 0 ? keys.length : at + (anchor.side === "right" ? 1 : 0), 0, key);
        update({ order: keys, hidden: [...hidden].filter((k) => k !== key) });
      } else if (hidden.has(key)) update({ hidden: [...hidden].filter((k) => k !== key) });
    },
    pruneColumn: (key) => {
      const { [key]: _, ...aggregations } = view.aggregations ?? {};
      update({
        hidden: [...hidden].filter((k) => k !== key), order: view.order.filter((k) => k !== key),
        sorts: view.sorts.filter((s) => s.key !== key), conds: view.conds.filter((c) => c.key !== key), aggregations,
        ...(view.group_by === key ? { group_by: null } : {}), ...(view.date_field === key ? { date_field: null } : {}),
        ...(view.card_fields?.includes(key) ? { card_fields: view.card_fields.filter((k) => k !== key) } : {}),
      });
    },
  };
  const handleRef = useRef(handle);
  handleRef.current = handle;
  const exportRefFn = useRef(exportCsv);
  exportRefFn.current = exportCsv;
  useEffect(() => {
    const viewRef = props.viewActionsRef, exportRef = props.exportRef;
    if (viewRef) viewRef.current = { revealColumn: (k, a) => handleRef.current.revealColumn(k, a), pruneColumn: (k) => handleRef.current.pruneColumn(k) };
    if (exportRef) exportRef.current = () => exportRefFn.current();
    return () => { if (viewRef) viewRef.current = null; if (exportRef) exportRef.current = null; };
  }, [props.viewActionsRef, props.exportRef]);

  useEffect(() => {
    if (!resizing) return;
    const move = (e: PointerEvent) => update({ widths: { ...view.widths, [resizing.key]: Math.max(64, Math.min(480, resizing.w + e.clientX - resizing.x)) } });
    const up = () => setResizing(null);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
    return () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
  }, [resizing]); // eslint-disable-line react-hooks/exhaustive-deps

  const togglePanel = (kind: "filter" | "sort" | "columns", e: React.MouseEvent<HTMLElement>) => {
    const anchor = e.currentTarget; // 事件派发完 currentTarget 会被清空，先取出来
    setPanel((p) => (p?.kind === kind ? null : { kind, anchor }));
  };
  const headerCol = panel?.kind === "header" ? colByKey.get(panel.key) : undefined;
  const aggCol = panel?.kind === "agg" ? colByKey.get(panel.key) : undefined;
  const trailing = canEditFields || !!props.onRowDelete;
  const colCount = 1 + shownCols.length + (trailing ? 1 : 0);
  const tableWidth = CHECK_W + shownCols.reduce((n, c) => n + colWidth(c, view.widths, primaryKey), 0) + (trailing ? TRAIL_W : 0);
  const countText = shown.length === total ? `${total} ${unit}` : `${shown.length} / ${total} ${unit}`;
  const info: DataTableHeaderInfo = { shown: shown.length, total, countText };
  const chip = "user-chip max-w-full rounded-md pl-2.5 pr-1.5 [@media(pointer:coarse)]:min-h-11";
  const condText = (cond: Cond) => {
    const v = Array.isArray(cond.value) ? cond.value.join("、") : cond.value;
    return `${OP_LABEL[cond.op]}${needsValue(cond.op) && v ? ` ${v}` : ""}`;
  };

  // ---------------- 表格行

  const renderRow = (row: R, ariaIndex: number, keyPrefix = "") => {
    const key = rowKey(row);
    const checked = selected.has(key);
    return <tr key={keyPrefix + key} aria-rowindex={ariaIndex} aria-selected={checked} onClick={onRowClick ? () => onRowClick(row) : undefined}
      className={cx("group/tr", DENSITY_ROW[density], !onRowClick && "!cursor-default", props.rowClassName?.(row), checked && "[&>td]:!bg-primary-soft/40")}>
      <td className="sticky left-0 z-[5] !px-0 text-center" onClick={(e) => e.stopPropagation()}>
        <input type="checkbox" className="align-middle" aria-label={`选择 ${rowLabel(row)}`} checked={checked} onChange={() => toggleRow(key)} />
      </td>
      {shownCols.map((col) => {
        const value = cell(row, col.key)?.raw;
        const canEdit = editable(row, col);
        const isEditing = editing?.ref === key && editing.key === col.key;
        const isPrimary = col.key === primaryKey;
        const custom = renderCell?.(row, col, value);
        const content = isEditing && col.spec
          ? <EditCell spec={col.spec} value={value} height={rowH} onCancel={() => setEditing(null)} onSave={(v, original) => void save(row, col, v, original)} />
          : custom !== undefined ? custom : col.spec ? <RichCell spec={col.spec} value={value} /> : plainText(value);
        return <td key={col.key} style={isPrimary ? { left: CHECK_W } : undefined}
          className={cx(isPrimary && "sticky z-[5] !pl-3 font-medium", isEditing && "!overflow-visible", canEdit && "cursor-text", (col.kind === "number" || col.kind === "date") && "tabular-nums")}
          title={isEditing || value === undefined || col.kind === "bool" || !col.spec || isEmptyValue(value) ? undefined : formatValue(col.spec, value)}
          onClick={(e) => { if (!canEdit) return; e.stopPropagation(); setEditing({ ref: key, key: col.key }); }}>
          {content}
          {isPrimary && onOpenPeek && !isEditing && <button type="button" aria-label={`打开 ${rowLabel(row)}`}
            onClick={(e) => { e.stopPropagation(); onOpenPeek(row); }}
            className="absolute right-1.5 top-1/2 hidden h-6 -translate-y-1/2 items-center gap-1 rounded-md border border-line bg-panel px-1.5 text-[12px] font-medium text-muted shadow-[0_1px_2px_rgb(0_0_0/0.06)] transition-colors hover:bg-hover hover:text-fg focus-visible:inline-flex group-hover/tr:inline-flex">
            <PanelRightOpen className="h-3.5 w-3.5" aria-hidden />打开</button>}
        </td>;
      })}
      {trailing && <td className="!px-0 text-center" onClick={(e) => e.stopPropagation()}>
        {props.onRowDelete && <button type="button" className="icon-btn h-7 w-7 opacity-0 focus-visible:opacity-100 group-hover/tr:opacity-100" aria-label={`删除 ${rowLabel(row)}`}
          onClick={() => props.onRowDelete?.(row)}><Trash2 className="h-3.5 w-3.5" /></button>}
      </td>}
    </tr>;
  };

  const groupLabel = (col: DataCol, g: Group<R>): ReactNode => {
    if (g.key === EMPTY_GROUP) return <span className="text-[13px] text-faint">未填写</span>;
    const custom = col.kind !== "list" ? renderCell?.(g.rows[0], col, g.value) : undefined;
    if (custom !== undefined) return custom;
    if (col.kind === "bool") return <span className="inline-flex items-center gap-1.5 text-[13px]">
      {col.spec && <RichCell spec={col.spec} value={g.value} compact />}{g.value ? "是" : "否"}</span>;
    if (col.spec) return <RichCell spec={col.spec} value={col.kind === "list" ? [g.value] : g.value} compact />;
    return <span className="pill pill-gray">{String(g.value)}</span>;
  };
  const prefillFor = (col: DataCol, g: Group<R>): Record<string, unknown> | undefined =>
    g.key === EMPTY_GROUP || !col.spec ? undefined : { [col.spec.name]: col.kind === "list" ? [g.value] : g.value };

  const quickAddRow = (prefill?: Record<string, unknown>, rowKeyName = "quick-add") => onQuickAdd && <tr key={rowKeyName} className="!cursor-default">
    <td colSpan={colCount} className="!border-r-0 !p-0">
      <button type="button" className="sticky left-0 flex h-full w-fit items-center gap-1.5 rounded-md px-3 text-[13px] text-faint transition-colors hover:text-fg"
        onClick={() => onQuickAdd(prefill)}><Plus className="h-3.5 w-3.5" aria-hidden />新建</button>
    </td>
  </tr>;

  const footer = <tfoot className="group/tf">
    <tr>
      <td className="sticky bottom-0 left-0 z-[7] !h-9 !border-b-0 !border-r-0 border-t border-line" />
      {shownCols.map((col) => {
        const agg = view.aggregations?.[col.key];
        const isPrimary = col.key === primaryKey;
        return <td key={col.key} style={isPrimary ? { left: CHECK_W } : undefined}
          className={cx("sticky bottom-0 !h-9 !border-b-0 !border-r-0 border-t border-line !p-0", isPrimary ? "z-[7]" : "z-[6]")}>
          <button type="button" aria-haspopup="menu" aria-label={`${col.label} 计算`} onClick={(e) => { const anchor = e.currentTarget; setPanel({ kind: "agg", anchor, key: col.key }); }}
            className={cx("flex h-full w-full min-w-0 items-center justify-end gap-1.5 px-2 text-[12px] transition-[opacity,background-color] hover:bg-hover",
              !agg && "text-faint opacity-0 focus-visible:opacity-100 group-hover/tf:opacity-100")}>
            {agg ? <><span className="shrink-0 text-faint">{AGGREGATION_LABEL[agg]}</span>
              <span className="min-w-0 truncate tabular-nums text-fg">{computeAggregation(shown, col, agg, rawOf)}</span></>
              : <>计算<ChevronDown className="h-3 w-3" aria-hidden /></>}
          </button>
        </td>;
      })}
      {trailing && <td className="sticky bottom-0 z-[6] !h-9 !border-b-0 border-t border-line" />}
    </tr>
  </tfoot>;

  const table = <table className="db-table" aria-rowcount={shown.length + 1} style={{ minWidth: "100%", width: tableWidth }}>
    <colgroup>
      <col style={{ width: CHECK_W }} />
      {shownCols.map((c) => <col key={c.key} style={{ width: colWidth(c, view.widths, primaryKey) }} />)}
      {trailing && <col style={{ width: TRAIL_W }} />}
    </colgroup>
    <thead><tr aria-rowindex={1}>
      <th scope="col" className="sticky left-0 z-20 !px-0 !text-center">
        <input type="checkbox" className="align-middle" aria-label="全选" checked={allChecked}
          ref={(el) => { if (el) el.indeterminate = selectedRows.length > 0 && !allChecked; }}
          onChange={() => setSelected(allChecked ? new Set() : new Set(shown.map(rowKey)))} />
      </th>
      {shownCols.map((col) => {
        const Icon = KIND_ICON[col.kind];
        const sort = view.sorts.find((s) => s.key === col.key);
        const isPrimary = col.key === primaryKey;
        return <th key={col.key} scope="col" style={isPrimary ? { left: CHECK_W } : undefined}
          className={cx("group/th relative !p-0", isPrimary && "sticky z-20", dragCol && dragCol !== col.key && "data-[over=true]:bg-hover")}
          aria-sort={sort ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}
          onDragOver={(e) => { if (dragCol && !isPrimary) { e.preventDefault(); e.currentTarget.dataset.over = "true"; } }}
          onDragLeave={(e) => { delete e.currentTarget.dataset.over; }}
          onDrop={(e) => { delete e.currentTarget.dataset.over; if (dragCol) moveCol(dragCol, col.key); setDragCol(null); }}>
          <button type="button" aria-haspopup="menu" aria-expanded={panel?.kind === "header" && panel.key === col.key}
            draggable={!isPrimary} onDragStart={() => setDragCol(col.key)} onDragEnd={() => setDragCol(null)}
            onClick={(e) => {
              const anchor = e.currentTarget;
              setPanel((p) => (p?.kind === "header" && p.key === col.key ? null : { kind: "header", anchor, key: col.key }));
            }}
            className={cx("flex h-9 w-full min-w-0 items-center gap-1.5 px-2 text-left transition-colors hover:bg-hover hover:text-fg", isPrimary && "pl-3")}>
            <Icon className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden />
            <span className="min-w-0 truncate" title={col.label}>{col.label}</span>
            {sort && (sort.dir === "asc" ? <ArrowUp className="h-3 w-3 shrink-0 text-primary" aria-hidden /> : <ArrowDown className="h-3 w-3 shrink-0 text-primary" aria-hidden />)}
          </button>
          <span role="separator" aria-orientation="vertical" aria-label={`调整 ${col.label} 列宽`}
            onPointerDown={(e) => { e.preventDefault(); setResizing({ key: col.key, x: e.clientX, w: colWidth(col, view.widths, primaryKey) }); }}
            className={cx("absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize after:absolute after:inset-y-1.5 after:left-[3px] after:w-0.5 after:rounded after:bg-primary after:opacity-0 hover:after:opacity-70", resizing?.key === col.key && "after:opacity-100")} />
        </th>;
      })}
      {trailing && <th scope="col" className="!p-0">
        {canEditFields && props.onFieldCreate && <button type="button" className="flex h-9 w-full items-center justify-center hover:bg-hover hover:text-fg" title="新建字段" aria-label="新建字段" onClick={() => props.onFieldCreate?.()}>
          <Plus className="h-4 w-4" aria-hidden /></button>}
      </th>}
    </tr></thead>
    <tbody>
      {groups && groupCol ? groups.map((g) => {
        const ck = `${view.id}\0${g.key}`;
        const open = !collapsed.has(ck);
        const prefill = prefillFor(groupCol, g);
        return [
          <tr key={`g:${g.key}`} className="group/grp !cursor-default">
            <td colSpan={colCount} className="!h-10 !border-r-0 !p-0">
              <div className="sticky left-0 flex h-full w-fit max-w-[min(100vw,640px)] items-center gap-1.5 pl-2 pr-3">
                <button type="button" className="icon-btn h-6 w-6 shrink-0" aria-expanded={open} aria-label={open ? "收起分组" : "展开分组"}
                  onClick={() => setCollapsed((s) => { const n = new Set(s); if (n.has(ck)) n.delete(ck); else n.add(ck); return n; })}>
                  {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                </button>
                <span className="flex min-w-0 items-center truncate">{groupLabel(groupCol, g)}</span>
                <span className="shrink-0 text-[12px] tabular-nums text-faint">{g.rows.length}</span>
                {onQuickAdd && (prefill || g.key === EMPTY_GROUP) && <button type="button" aria-label="在此分组新建"
                  className="icon-btn h-6 w-6 shrink-0 opacity-0 focus-visible:opacity-100 group-hover/grp:opacity-100" onClick={() => onQuickAdd(prefill)}>
                  <Plus className="h-3.5 w-3.5" /></button>}
              </div>
            </td>
          </tr>,
          ...(open ? g.rows.map((row, i) => renderRow(row, i + 2, `${g.key}:`)) : []),
        ];
      }) : <>
        {list.before > 0 && <tr aria-hidden style={{ height: list.before }} />}
        {visible.map((row, i) => renderRow(row, list.start + i + 2))}
        {list.after > 0 && <tr aria-hidden style={{ height: list.after }} />}
        {quickAddRow()}
      </>}
    </tbody>
    {footer}
  </table>;

  const mobileList = <ul style={{ paddingTop: list.before, paddingBottom: list.after }}>
    {visible.map((row) => {
      const key = rowKey(row);
      const open = onOpenPeek ?? onRowClick;
      const extras = shownCols.filter((c) => c.key !== primaryKey).slice(0, 2);
      return <li key={key} style={{ height: props.mobileCardHeight ?? CARD_H }}>
        {props.renderMobileCard ? props.renderMobileCard(row) : <button type="button" onClick={open ? () => open(row) : undefined}
          className="flex h-full w-full flex-col justify-center gap-0.5 border-b border-line px-4 text-left transition-colors active:bg-hover">
          <span className="truncate text-[15px] font-medium">{rowLabel(row)}</span>
          <span className="flex min-w-0 items-center gap-2 text-[13px] text-muted">
            {extras.map((c) => {
              const raw = cell(row, c.key)?.raw;
              return isEmptyValue(raw) ? null : <span key={c.key} className="min-w-0 truncate">{csvText(c, raw)}</span>;
            })}
          </span>
        </button>}
      </li>;
    })}
  </ul>;

  // 看板、画廊、日历需要分组列、日期列，即使在当前视图里隐藏
  const layoutCols = useMemo(() => {
    const keys = new Set(shownCols.map((c) => c.key));
    return allOrdered.filter((c) => keys.has(c.key) || c.key === view.group_by || c.key === view.date_field);
  }, [allOrdered, shownCols, view.group_by, view.date_field]);
  const layoutProps: LayoutProps<R> = {
    rows: shown, cols: layoutCols, primaryKey, view, updateView: update, rowKey, rowLabel,
    getRaw: rawOf, getBody: props.getRowBody, renderCustomCell: renderCell,
    canEditCell: onSaveCell ? editable : undefined,
    onSaveCell: onSaveCell ? save : undefined,
    onOpenRow: onOpenPeek ?? onRowClick, onQuickAdd, embedded,
  };

  let body: ReactNode;
  if (rows === null) body = (props.loading ?? true) ? <div className="flex h-40 items-center justify-center text-muted"><Spinner /></div> : props.emptyRows;
  else if (!rows.length) body = props.loading ? <div className="flex h-40 items-center justify-center text-muted"><Spinner /></div>
    : props.emptyRows ?? <Empty title={`还没有${noun}`}>
      {onQuickAdd && <button type="button" className="btn-outline mt-1" onClick={() => onQuickAdd()}><Plus className="h-4 w-4" aria-hidden />新建{noun}</button>}
    </Empty>;
  else if (!shown.length && layout !== "calendar") body = typeof props.emptyFiltered === "function" ? props.emptyFiltered(clearAll)
    : props.emptyFiltered ?? <Empty title={`没有符合条件的${noun}`}><button type="button" className="btn-outline mt-1" onClick={clearAll}>清除筛选</button></Empty>;
  else if (layout === "board") body = <BoardLayout {...layoutProps} />;
  else if (layout === "gallery") body = <GalleryLayout {...layoutProps} />;
  else if (layout === "calendar") body = <CalendarLayout {...layoutProps} />;
  else body = docked ? table : mobileList;

  // ---------------- 顶栏、视图标签

  const viewTabs = <div role="tablist" aria-label="视图" className="flex min-w-0 items-stretch gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
    {views.views.map((v) => {
      const on = v.id === view.id;
      if (naming?.id === v.id) return <ViewNameInput key={v.id} initial={v.name} onDone={(name) => { if (name) views.rename(v.id, name); setNaming(null); }} />;
      const Icon = LAYOUT_BY_ID[(on ? layout : v.layout) ?? "table"].icon;
      return <button key={v.id} type="button" role="tab" aria-selected={on} aria-haspopup={on ? "menu" : undefined}
        onClick={(e) => { if (!on) { pickView(v.id); return; } const anchor = e.currentTarget; setPanel((p) => (p?.kind === "view" ? null : { kind: "view", anchor })); }}
        className="group/tab relative flex shrink-0 items-center px-0.5">
        <span className={cx("inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-[13px] transition-colors group-hover/tab:bg-hover",
          on ? "font-medium text-fg" : "text-muted group-hover/tab:text-fg")}>
          <Icon className={cx("h-3.5 w-3.5 shrink-0", on ? "text-fg" : "text-faint")} aria-hidden />{v.name}
          {on && <ChevronDown className="h-3 w-3 text-faint" aria-hidden />}
        </span>
        {on && <span aria-hidden className="absolute inset-x-1.5 bottom-0 h-0.5 rounded-full bg-fg" />}
      </button>;
    })}
    <button type="button" className="icon-btn my-auto h-7 w-7 shrink-0" title="新建视图" aria-label="新建视图" aria-expanded={panel?.kind === "newView"}
      onClick={(e) => { const anchor = e.currentTarget; setPanel((p) => (p?.kind === "newView" ? null : { kind: "newView", anchor })); }}>
      <Plus className="h-3.5 w-3.5" /></button>
  </div>;

  const searchPlaceholder = props.searchPlaceholder ?? `搜索${noun}`;
  const searchInput = (className: string, autoFocus = false) => <label className={cx("relative block", className)}>
    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden />
    <input autoFocus={autoFocus} className="input h-8 border-transparent bg-hover pl-8 focus:bg-panel" placeholder={searchPlaceholder} aria-label={searchPlaceholder}
      name={props.searchInputName ?? "table-search"} type="search" value={q} onChange={(e) => setQ(e.target.value)}
      onBlur={() => { if (!q) setSearchOpen(false); }} onKeyDown={(e) => { if (e.key === "Escape") { setQ(""); setSearchOpen(false); } }} />
  </label>;
  const toolBtn = "btn-ghost h-8 shrink-0 px-2";
  const tools = (compact: boolean) => <>
    <button type="button" className={cx(toolBtn, view.conds.length > 0 && "text-primary")} aria-label={compact ? "筛选" : undefined} title={compact ? "筛选" : undefined}
      aria-expanded={panel?.kind === "filter"} onClick={(e) => togglePanel("filter", e)}>
      <ListFilter className="h-4 w-4" aria-hidden />{!compact && "筛选"}{view.conds.length > 0 && <span className="tabular-nums">{compact ? view.conds.length : ` ${view.conds.length}`}</span>}
    </button>
    <button type="button" className={cx(toolBtn, view.sorts.length > 0 && "text-primary")} aria-label={compact ? "排序" : undefined} title={compact ? "排序" : undefined}
      aria-expanded={panel?.kind === "sort"} onClick={(e) => togglePanel("sort", e)}>
      <ArrowDownUp className="h-4 w-4" aria-hidden />{!compact && "排序"}{view.sorts.length > 0 && <span className="tabular-nums">{compact ? view.sorts.length : ` ${view.sorts.length}`}</span>}
    </button>
    {docked && <button type="button" className={toolBtn} aria-label={compact ? "字段" : undefined} title={compact ? "字段" : undefined}
      aria-expanded={panel?.kind === "columns"} onClick={(e) => togglePanel("columns", e)}>
      <Columns3 className="h-4 w-4" aria-hidden />{!compact && "字段"}
    </button>}
  </>;

  const chips = (view.conds.length > 0 || view.sorts.length > 0) && <div className={cx("flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line py-2", embedded ? "px-3" : "px-4 md:px-5")}>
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
  </div>;

  const fullscreen = props.fullscreenHref && <a href={props.fullscreenHref} className="btn-ghost h-7 shrink-0 px-2 text-[12px] text-muted" title="全屏打开">
    <Maximize2 className="h-3.5 w-3.5" aria-hidden />全屏打开</a>;

  const chrome = embedded ? <>
    <div className="flex min-h-10 items-center gap-2 px-3 pt-1.5">
      <div className="flex min-w-0 flex-1 items-center gap-2">{props.renderHeaderLeft(info)}</div>
      {props.headerRight}
      {fullscreen}
    </div>
    <div className="flex h-10 shrink-0 items-stretch gap-2 border-b border-line px-2">
      <div className="flex min-w-0 flex-1 items-stretch">{viewTabs}</div>
      <div className="flex shrink-0 items-center gap-0.5">
        {searchOpen || q ? searchInput("w-40", true)
          : <button type="button" className="icon-btn h-8 w-8" aria-label={searchPlaceholder} title={searchPlaceholder} onClick={() => setSearchOpen(true)}><Search className="h-4 w-4" /></button>}
        {tools(true)}
      </div>
    </div>
  </> : <>
    <header className={cx("app-drag flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line px-4 py-2.5 md:min-h-12 md:flex-nowrap md:px-5 md:py-0", props.headerClassName)}>
      {props.renderHeaderLeft(info)}
      <span className="flex-1" />
      {searchInput("order-last w-full md:order-none md:w-48")}
      {tools(false)}
      {props.headerRight}
    </header>
    <div className="flex h-10 shrink-0 items-stretch border-b border-line px-3 md:px-4">{viewTabs}</div>
  </>;

  // ---------------- 浮层

  const viewMenu = panel?.kind === "view" && <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={272} label="视图设置">
    <div role="radiogroup" aria-label="布局" className="grid grid-cols-4 gap-1 p-0.5">
      {LAYOUT_PLUGINS.map((p) => {
        const Icon = p.icon, on = layout === p.id;
        return <button key={p.id} type="button" role="radio" aria-checked={on} onClick={() => setLayout(p.id)}
          className={cx("flex h-14 flex-col items-center justify-center gap-1 rounded-lg border text-[12px] transition-colors",
            on ? "border-primary bg-primary-soft font-medium text-fg" : "border-transparent text-muted hover:bg-hover hover:text-fg")}>
          <Icon className={cx("h-4 w-4", on ? "text-primary" : "text-faint")} aria-hidden />{p.label}
        </button>;
      })}
    </div>
    <MenuSep />
    {(layout === "table" || layout === "board") && groupable.length > 0 && <ConfigRow label="分组">
      <Select aria-label="分组" className="h-8" wrapperClassName="!w-36" value={view.group_by ?? ""} onChange={(v) => update({ group_by: v || null })}
        options={[...(layout === "table" ? [{ value: "", label: "无" }] : []), ...groupable.map((c) => ({ value: c.key, label: c.label }))]} />
    </ConfigRow>}
    {layout === "calendar" && dateCols.length > 0 && <ConfigRow label="日期">
      <Select aria-label="日期字段" className="h-8" wrapperClassName="!w-36" value={view.date_field ?? dateCols[0].key} onChange={(v) => update({ date_field: v })}
        options={dateCols.map((c) => ({ value: c.key, label: c.label }))} />
    </ConfigRow>}
    {layout === "table" && <ConfigRow label="行高">
      <div role="radiogroup" aria-label="行高" className="seg">
        {DENSITIES.map((d) => <button key={d} type="button" role="radio" aria-checked={density === d}
          className={cx("seg-item h-7 px-2.5 text-[12px]", density === d && "seg-on")} onClick={() => update({ density: d })}>{DENSITY_LABEL[d]}</button>)}
      </div>
    </ConfigRow>}
    <MenuSep />
    <MenuItem icon={Pencil} onClick={() => { setPanel(null); setNaming({ id: view.id }); }}>重命名</MenuItem>
    <MenuItem icon={Copy} onClick={() => { setPanel(null); setPin({}); views.duplicate(view.id); }}>复制视图</MenuItem>
    <MenuItem icon={Trash2} danger disabled={views.views.length < 2} onClick={() => { setPanel(null); setPin({}); views.remove(view.id); }}>删除视图</MenuItem>
  </Floating>;

  const headerMenu = panel?.kind === "header" && headerCol && (() => {
    const isPrimary = headerCol.key === primaryKey;
    const canEdit = canEditFields && !!headerCol.spec && !!props.onFieldEdit && (!isPrimary || props.canEditPrimaryField);
    const canDelete = canEditFields && !isPrimary && !!headerCol.spec && !!props.onFieldDelete && (props.canDeleteField?.(headerCol) ?? true);
    const canCreate = canEditFields && !!props.onFieldCreate;
    const close = () => setPanel(null);
    return <Floating anchor={panel.anchor} onClose={close} width={208} label={`${headerCol.label} 列操作`}>
      <div role="menu" aria-label={`${headerCol.label} 列操作`}>
        <MenuItem icon={ArrowUp} onClick={() => { close(); sortBy(headerCol.key, "asc"); }}>升序</MenuItem>
        <MenuItem icon={ArrowDown} onClick={() => { close(); sortBy(headerCol.key, "desc"); }}>降序</MenuItem>
        <MenuItem icon={ListFilter} onClick={() => filterBy(headerCol, panel.anchor)}>筛选</MenuItem>
        {layout === "table" && GROUPABLE.has(headerCol.kind) && (view.group_by === headerCol.key
          ? <MenuItem icon={Rows3} onClick={() => { close(); update({ group_by: null }); }}>取消分组</MenuItem>
          : <MenuItem icon={Rows3} onClick={() => { close(); update({ group_by: headerCol.key }); }}>按此分组</MenuItem>)}
        {!isPrimary && <MenuItem icon={EyeOff} onClick={() => { close(); update({ hidden: [...hidden, headerCol.key] }); }}>隐藏此列</MenuItem>}
        {(canEdit || canCreate) && <MenuSep />}
        {canEdit && <MenuItem icon={Pencil} onClick={() => { close(); props.onFieldEdit?.(headerCol); }}>编辑字段</MenuItem>}
        {canCreate && !isPrimary && <MenuItem icon={ArrowLeftToLine} onClick={() => { close(); props.onFieldCreate?.({ key: headerCol.key, side: "left" }); }}>在左侧新建字段</MenuItem>}
        {canCreate && <MenuItem icon={ArrowRightToLine} onClick={() => { close(); props.onFieldCreate?.(isPrimary ? undefined : { key: headerCol.key, side: "right" }); }}>在右侧新建字段</MenuItem>}
        {canDelete && <><MenuSep /><MenuItem icon={Trash2} danger onClick={() => { close(); props.onFieldDelete?.(headerCol); }}>删除字段</MenuItem></>}
      </div>
    </Floating>;
  })();

  const aggMenu = panel?.kind === "agg" && aggCol && <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={168} label={`${aggCol.label} 计算`}>
    <div role="menu" aria-label={`${aggCol.label} 计算`}>
      <CheckItem on={!view.aggregations?.[aggCol.key]} onClick={() => { setPanel(null); setAggregation(aggCol.key, null); }}>无</CheckItem>
      {aggregationsForKind(aggCol.kind).map((a) => <CheckItem key={a} on={view.aggregations?.[aggCol.key] === a}
        onClick={() => { setPanel(null); setAggregation(aggCol.key, a); }}>{AGGREGATION_LABEL[a]}</CheckItem>)}
    </div>
  </Floating>;

  const bulkEditable = shownCols.filter((c) => c.spec && selectedRows.some((r) => !!canEditCell?.(r, c)));

  return (
    <div className={embedded ? "relative my-4 flex flex-col overflow-hidden rounded-xl border border-line bg-panel" : "relative flex min-h-0 min-w-0 flex-1 flex-col bg-panel"}>
      {chrome}
      {chips}
      {props.alerts}
      <div ref={list.ref} className={cx("relative overflow-auto", embedded ? (layout === "table" ? "max-h-[520px]" : "max-h-[640px]") : "min-h-0 flex-1")}>
        {body}
      </div>

      {selectedRows.length > 0 && docked && layout === "table" && <div role="toolbar" aria-label={`已选${noun}的操作`}
        className={cx("pointer-events-auto absolute left-1/2 z-30 flex -translate-x-1/2 items-center gap-1 rounded-xl border border-line bg-panel py-1.5 pl-3.5 pr-1.5 shadow-[0_8px_24px_rgb(0_0_0/0.12)]", embedded ? "bottom-12" : "bottom-14")}>
        <span className="whitespace-nowrap text-[13px] font-medium tabular-nums">已选 {selectedRows.length} {unit}</span>
        <span className="mx-1.5 h-4 w-px bg-line" aria-hidden />
        {props.onBulkPatchRow && <button type="button" className="btn-ghost h-8 px-2" disabled={!bulkEditable.length} onClick={() => setBulk("edit")}><SquarePen className="h-4 w-4" aria-hidden />批量修改</button>}
        <button type="button" className="btn-ghost h-8 px-2" onClick={exportCsv}><Download className="h-4 w-4" aria-hidden />导出 CSV</button>
        {props.onBulkDeleteRows && <button type="button" className="btn-ghost h-8 px-2 text-danger" onClick={() => setBulk("delete")}><Trash2 className="h-4 w-4" aria-hidden />删除</button>}
        <button type="button" className="icon-btn h-8 w-8" aria-label="取消选择" title="取消选择" onClick={() => setSelected(new Set())}><X className="h-4 w-4" /></button>
      </div>}

      {panel?.kind === "filter" && <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={460} label="筛选">
        <FilterPanel cols={allOrdered} primaryKey={primaryKey} view={view} optionsOf={optionsOf} update={update} />
      </Floating>}
      {panel?.kind === "sort" && <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={340} label="排序">
        <SortPanel cols={allOrdered} view={view} update={update} />
      </Floating>}
      {panel?.kind === "columns" && <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={280} label="字段">
        <ColumnsPanel cols={allOrdered} primaryKey={primaryKey} hidden={hidden} update={update}
          onCreate={canEditFields && props.onFieldCreate ? () => { setPanel(null); props.onFieldCreate?.(); } : undefined} />
      </Floating>}
      {panel?.kind === "newView" && <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={300} label="新建视图">
        <NewViewPanel onCreate={createView} />
      </Floating>}
      {viewMenu}
      {headerMenu}
      {aggMenu}

      {bulk === "edit" && props.onBulkPatchRow && <BulkEdit cols={bulkEditable} rows={selectedRows} unit={unit} noun={noun} rowLabel={rowLabel}
        patch={(row, spec, value) => {
          const col = colByKey.get(spec.name);
          if (col && !canEditCell?.(row, col)) return Promise.reject(new Error("只读"));
          return props.onBulkPatchRow!(row, spec, value);
        }}
        onDone={(failed) => setSelected(new Set(failed.map(rowKey)))} onClose={() => setBulk(null)} />}
      {bulk === "delete" && props.onBulkDeleteRows && <Modal open width={400} title={`删除 ${selectedRows.length} ${unit}${noun}？`} onClose={() => !bulkBusy && setBulk(null)}>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" disabled={bulkBusy} onClick={() => setBulk(null)}>取消</button>
          <button type="button" className="btn-danger" disabled={bulkBusy} onClick={async () => {
            setBulkBusy(true);
            try {
              await props.onBulkDeleteRows?.(selectedRows);
              setSelected(new Set());
              setBulk(null);
            } catch (e) {
              toast(`没有删除：${errText(e)}`, "error");
            } finally { setBulkBusy(false); }
          }}>{bulkBusy && <Spinner className="h-3.5 w-3.5" />}删除</button>
        </div>
      </Modal>}
    </div>
  );
}
