// 通用多维表格引擎：视图、多条件筛选、多列排序、列显隐/拖拽/调宽、虚拟滚动、就地编辑、批量操作与 CSV 导出
import {
  useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type MutableRefObject, type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown, ArrowDownUp as ArrowUpDown, ArrowLeftToLine, ArrowRightToLine, ArrowUp, Calendar, Check, ChevronDown,
  CircleDot, Columns3, Copy, Download, EyeOff, GripVertical, Hash, ListFilter, Pencil, Plus, Search, SquareCheck,
  SquarePen, Tags, Trash2, Type, X,
} from "lucide-react";
import {
  blankView, DEFAULT_VIEW_ID, fieldKind, formatValue, isEmptyValue, matchAll, needsValue, OP_LABEL, OPS,
  orderColumns, sortRows, toCsv, valueProblem,
  type ColKind, type Cond, type FieldSpec, type Op, type SortRule, type TableView,
} from "../core";
import { cx, FieldInput, Modal, MultiSelect, Select, Spinner, Switch, toast, useMedia } from "../ui";
import { optionTone, Pill } from "../pages/Profile";

export interface DataCol {
  key: string;
  label: string;
  kind: ColKind;
  spec?: FieldSpec;
  options?: string[];
  defaultWidth?: number;
}

export interface DataTableViewHandle {
  revealColumn: (key: string, anchor?: { key: string; side: "left" | "right" }) => void;
  pruneColumn: (key: string) => void;
}

const KIND_OF: Record<string, ColKind> = {
  string: "text", int: "number", number: "number", enum: "enum", multi: "list", tags: "list", date: "date", bool: "bool",
};
export const colKind = (f: FieldSpec): ColKind => KIND_OF[fieldKind(f)] ?? "text";
export const KIND_ICON: Record<ColKind, typeof Type> = {
  text: Type, number: Hash, date: Calendar, enum: CircleDot, list: Tags, bool: SquareCheck,
};
const DEFAULT_WIDTH: Record<ColKind, number> = { text: 144, number: 96, date: 116, enum: 120, list: 180, bool: 80 };
const CHECK_W = 40;
const ROW_H = 38;
const OVERSCAN = 12;

export function colWidth(col: DataCol, widths: Record<string, number>, primaryKey?: string): number {
  if (widths[col.key] !== undefined) return widths[col.key];
  if (col.defaultWidth !== undefined) return col.defaultWidth;
  const base = Math.max(DEFAULT_WIDTH[col.kind], Math.min(220, col.label.length * 14 + 40));
  return col.key === primaryKey ? Math.max(168, base) : base;
}

export function Cell({ spec, value }: { spec: FieldSpec; value: unknown }): ReactNode {
  if (isEmptyValue(value)) return null;
  if (spec.type === "bool" && typeof value === "boolean") {
    return (
      <span className={cx("tick align-middle", value && "tick-on")} role="img" aria-label={value ? "是" : "否"}>
        {value && <Check className="h-3 w-3" strokeWidth={3} aria-hidden />}
      </span>
    );
  }
  if (spec.type === "enum") {
    const tone = optionTone(spec, String(value));
    return tone ? <Pill tone={tone}>{formatValue(spec, value)}</Pill> : formatValue(spec, value);
  }
  if (spec.type === "list" && Array.isArray(value)) {
    return <span className="flex gap-1">{value.map((v, i) => <span key={i} className="pill pill-gray shrink-0">{formatValue(spec, v)}</span>)}</span>;
  }
  return formatValue(spec, value);
}

/** 只渲染可见行，数千条记录时筛选和滚动仍然流畅 */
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
  const start = Math.min(range.start, Math.max(0, count - 1));
  const end = Math.min(count, range.end);
  return { ref, start, end, before: start * rowHeight, after: Math.max(0, count - end) * rowHeight };
}

/** 视图存在本机：按存储键隔离，改动立即记入当前视图 */
export function useViews(storageKey: string) {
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
    views: state.views,
    view,
    pick: (id: string) => commit({ ...state, active: id }),
    update: (patch: Partial<TableView> | ((v: TableView) => Partial<TableView>)) => commit({
      ...state,
      views: state.views.map((v) => (v.id === view.id ? { ...v, ...(typeof patch === "function" ? patch(v) : patch) } : v)),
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

/** 贴着触发按钮的浮层；点外面或按 Esc 关闭 */
export function Floating({ anchor, onClose, children, width = 320, label }: {
  anchor: HTMLElement | null; onClose: () => void; children: ReactNode; width?: number; label: string;
}) {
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
  return createPortal(
    <div ref={ref} role="dialog" aria-label={label} style={{ top: pos.top, left: pos.left, width }}
      className="glass-pop fixed z-50 max-h-[min(480px,calc(100vh-24px))] overflow-y-auto rounded-xl border border-line p-2 shadow-[0_10px_30px_rgb(0_0_0/0.12)]">
      {children}
    </div>,
    document.body,
  );
}

export const MenuItem = ({ icon: Icon, children, onClick, danger, disabled }: {
  icon: typeof Type; children: ReactNode; onClick: () => void; danger?: boolean; disabled?: boolean;
}) => (
  <button type="button" role="menuitem" className={cx("popover-action w-full", danger && "text-danger")} disabled={disabled} onClick={onClick}>
    <Icon className={cx("h-4 w-4", danger ? "text-danger" : "text-muted")} aria-hidden />{children}
  </button>
);

export const MenuSep = () => <div role="separator" className="-mx-2 my-1 h-px bg-line" />;

const newCondId = () => Math.random().toString(36).slice(2, 9);

function ValueInput({ col, cond, options, onChange }: { col: DataCol; cond: Cond; options: string[]; onChange: (v: Cond["value"]) => void }) {
  if (!needsValue(cond.op)) return <span className="flex-1" />;
  if (col.kind === "enum" || col.kind === "list") {
    const list = Array.isArray(cond.value) ? cond.value : cond.value ? [cond.value] : [];
    return (
      <div className="min-w-0 flex-1">
        <MultiSelect label={`${col.label}的值`} value={list} options={options} onChange={onChange} className="select-input h-8 w-full">
          <span className={cx("block truncate text-left", !list.length && "text-faint")}>{list.join("、") || "选择值"}</span>
        </MultiSelect>
      </div>
    );
  }
  const text = Array.isArray(cond.value) ? cond.value[0] ?? "" : cond.value;
  return (
    <input className="input h-8 min-w-0 flex-1" aria-label={`${col.label}的值`}
      type={col.kind === "date" ? "date" : col.kind === "number" ? "number" : "text"}
      value={text} onChange={(e) => onChange(e.target.value)} placeholder="值" />
  );
}

function FilterPanel({ cols, primaryKey, view, optionsOf, update }: {
  cols: DataCol[]; primaryKey?: string; view: TableView; optionsOf: (col: DataCol) => string[]; update: (p: Partial<TableView>) => void;
}) {
  const byKey = new Map(cols.map((c) => [c.key, c]));
  const setCond = (id: string, patch: Partial<Cond>) => update({ conds: view.conds.map((c) => (c.id === id ? { ...c, ...patch } : c)) });
  const add = () => {
    const col = cols.find((c) => c.key !== primaryKey) ?? cols[0];
    if (!col) return;
    update({ conds: [...view.conds, { id: newCondId(), key: col.key, op: OPS[col.kind][0], value: "" }] });
  };
  return (
    <div className="flex flex-col gap-2 p-1">
      {view.conds.length > 1 && (
        <Select aria-label="条件关系" className="h-8" wrapperClassName="!w-40" value={view.match}
          onChange={(v) => update({ match: v as TableView["match"] })}
          options={[{ value: "and", label: "满足全部条件" }, { value: "or", label: "满足任一条件" }]} />
      )}
      {view.conds.map((cond) => {
        const col = byKey.get(cond.key);
        if (!col) return null;
        return (
          <div key={cond.id} className="flex items-center gap-1.5">
            <Select aria-label="筛选的列" className="h-8" wrapperClassName="!w-28 shrink-0" value={cond.key} onChange={(key) => {
              const next = byKey.get(key)!;
              setCond(cond.id, { key, op: OPS[next.kind][0], value: "" });
            }} options={cols.map((c) => ({ value: c.key, label: c.label }))} />
            <Select aria-label="条件" className="h-8" wrapperClassName="!w-20 shrink-0" value={cond.op}
              onChange={(op) => setCond(cond.id, { op: op as Op })}
              options={OPS[col.kind].map((op) => ({ value: op, label: OP_LABEL[op] }))} />
            <ValueInput col={col} cond={cond} options={optionsOf(col)} onChange={(value) => setCond(cond.id, { value })} />
            <button type="button" className="icon-btn h-7 w-7 shrink-0" aria-label="删除条件"
              onClick={() => update({ conds: view.conds.filter((c) => c.id !== cond.id) })}>
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
      <div className="flex items-center gap-2">
        <button type="button" className="btn-ghost h-8 px-2" disabled={!cols.length} onClick={add}>
          <Plus className="h-4 w-4" aria-hidden />添加条件
        </button>
        {view.conds.length > 0 && (
          <button type="button" className="btn-ghost ml-auto h-8 px-2 text-muted" onClick={() => update({ conds: [] })}>清除全部</button>
        )}
      </div>
    </div>
  );
}

function SortPanel({ cols, view, update }: { cols: DataCol[]; view: TableView; update: (p: Partial<TableView>) => void }) {
  const set = (i: number, patch: Partial<SortRule>) => update({ sorts: view.sorts.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const unused = cols.filter((c) => !view.sorts.some((s) => s.key === c.key));
  return (
    <div className="flex flex-col gap-2 p-1">
      {view.sorts.map((s, i) => (
        <div key={s.key} className="flex items-center gap-1.5">
          <span className="w-8 shrink-0 text-2xs text-faint">{i === 0 ? "按" : "再按"}</span>
          <Select aria-label="排序的列" className="h-8" wrapperClassName="min-w-0 flex-1" value={s.key} onChange={(key) => set(i, { key })}
            options={cols.filter((c) => c.key === s.key || !view.sorts.some((x) => x.key === c.key)).map((c) => ({ value: c.key, label: c.label }))} />
          <Select aria-label="方向" className="h-8" wrapperClassName="!w-20 shrink-0" value={s.dir}
            onChange={(dir) => set(i, { dir: dir as SortRule["dir"] })}
            options={[{ value: "asc", label: "升序" }, { value: "desc", label: "降序" }]} />
          <button type="button" className="icon-btn h-7 w-7 shrink-0" aria-label="删除排序"
            onClick={() => update({ sorts: view.sorts.filter((_, j) => j !== i) })}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
      <div className="flex items-center gap-2">
        <button type="button" className="btn-ghost h-8 px-2" disabled={!unused.length}
          onClick={() => update({ sorts: [...view.sorts, { key: unused[0].key, dir: "asc" }] })}>
          <Plus className="h-4 w-4" aria-hidden />添加排序
        </button>
        {view.sorts.length > 0 && (
          <button type="button" className="btn-ghost ml-auto h-8 px-2 text-muted" onClick={() => update({ sorts: [] })}>清除全部</button>
        )}
      </div>
    </div>
  );
}

function ColumnsPanel({ cols, primaryKey, view, update, onCreate }: {
  cols: DataCol[]; primaryKey?: string; view: TableView; update: (p: Partial<TableView>) => void; onCreate?: () => void;
}) {
  const [drag, setDrag] = useState<string | null>(null);
  const hidden = new Set(view.hidden);
  const move = (from: string, to: string) => {
    if (from === to) return;
    const keys = cols.map((c) => c.key).filter((k) => k !== primaryKey && k !== from);
    const idx = keys.indexOf(to);
    keys.splice(idx < 0 ? keys.length : idx, 0, from);
    update({ order: keys });
  };
  return (
    <div className="flex flex-col p-1">
      <div className="mb-1 flex items-center gap-2 px-1">
        <span className="flex-1 text-2xs text-faint">{cols.length - hidden.size} / {cols.length} 列显示</span>
        <button type="button" className="text-action text-2xs" onClick={() => update({ hidden: [] })}>全部显示</button>
        <button type="button" className="text-action text-2xs"
          onClick={() => update({ hidden: cols.filter((c) => c.key !== primaryKey).map((c) => c.key) })}>全部隐藏</button>
      </div>
      <ul aria-label="列">
        {cols.map((c) => {
          const Icon = KIND_ICON[c.kind];
          const isPrimary = c.key === primaryKey;
          return (
            <li key={c.key} draggable={!isPrimary} onDragStart={() => setDrag(c.key)} onDragEnd={() => setDrag(null)}
              onDragOver={(e) => { if (drag && !isPrimary) e.preventDefault(); }}
              onDrop={() => { if (drag && !isPrimary) move(drag, c.key); setDrag(null); }}
              className={cx("flex h-9 items-center gap-2 rounded-md px-1.5 hover:bg-hover", drag === c.key && "opacity-50")}>
              <GripVertical className={cx("h-3.5 w-3.5 shrink-0 text-faint", isPrimary ? "invisible" : "cursor-grab")} aria-hidden />
              <Icon className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{c.label}</span>
              <Switch label={`显示 ${c.label}`} checked={!hidden.has(c.key)} disabled={isPrimary}
                onChange={(on) => update({ hidden: on ? view.hidden.filter((k) => k !== c.key) : [...view.hidden, c.key] })} />
            </li>
          );
        })}
      </ul>
      {onCreate && <><MenuSep /><MenuItem icon={Plus} onClick={onCreate}>新建字段</MenuItem></>}
    </div>
  );
}

/** 单元格就地编辑：Enter 或离开保存，Esc 取消；选项类改完即存 */
function EditCell({ spec, value, onSave, onCancel }: {
  spec: FieldSpec; value: unknown; onSave: (v: unknown, original: unknown) => void; onCancel: () => void;
}) {
  const [original] = useState(value);
  const [draft, setDraft] = useState(value);
  const box = useRef<HTMLDivElement>(null);
  const kind = fieldKind(spec);
  const instant = kind === "enum" || kind === "bool";
  const problem = valueProblem(spec, draft);
  const commit = (v = draft) => { if (!valueProblem(spec, v)) onSave(v, original); };
  return (
    <div ref={box} className="relative -mx-2 flex h-[37px] items-center bg-panel px-1 ring-2 ring-inset ring-primary"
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
    </div>
  );
}

function BulkEditModal<R>({ cols, rows, unitLabel, itemNoun, rowLabel, patchRow, onDone, onClose }: {
  cols: DataCol[]; rows: R[]; unitLabel: string; itemNoun: string; rowLabel: (row: R) => string;
  patchRow: (row: R, spec: FieldSpec, nextValue: unknown) => Promise<void>;
  onDone: (failed: R[]) => void; onClose: () => void;
}) {
  const editable = cols.filter((c) => c.spec);
  const [key, setKey] = useState(editable[0]?.key ?? "");
  const [value, setValue] = useState<unknown>(null);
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
      try {
        await patchRow(row, spec, next);
      } catch {
        failed.push(row);
      }
    }
    setBusy(false);
    if (failed.length) {
      setError(`${rows.length - failed.length} ${unitLabel}已更新，${failed.length} ${unitLabel}失败：${failed.slice(0, 5).map(rowLabel).join("、")}${failed.length > 5 ? " 等" : ""}`);
    } else {
      toast(`已更新 ${rows.length} ${unitLabel}${itemNoun}`, "ok");
    }
    onDone(failed);
    if (!failed.length) onClose();
  };

  return (
    <Modal open title={`批量修改 ${rows.length} ${unitLabel}${itemNoun}`} onClose={() => !busy && onClose()} width={440}>
      <div className="flex flex-col gap-3">
        <Select aria-label="要修改的字段" value={key} onChange={(k) => { setKey(k); setValue(null); setClearing(false); }}
          options={editable.map((c) => ({ value: c.key, label: c.label }))} />
        {spec && !clearing && <FieldInput key={spec.name} spec={spec} value={value} onChange={setValue} invalid={!!problem && !empty} />}
        {spec && !spec.required && (
          <label className="flex items-center gap-2 text-[13px]">
            <input type="checkbox" checked={clearing} onChange={(e) => setClearing(e.target.checked)} />改为清空
          </label>
        )}
        {clearing && spec && <p className="text-[13px] text-danger">{rows.length} {unitLabel}{itemNoun}的{spec.label}会被清空。</p>}
        {problem && !empty && <p className="text-[13px] text-danger">{problem}</p>}
        {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className={clearing ? "btn-danger" : "btn-primary"} disabled={busy || !ready} onClick={() => void apply()}>
            {busy && <Spinner className="h-3.5 w-3.5" />}
            {error ? "重试失败的" : clearing ? `清空 ${rows.length} ${unitLabel}` : "应用"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function ViewNameInput({ initial, onDone }: { initial: string; onDone: (name: string) => void }) {
  const [name, setName] = useState(initial);
  const done = useRef(false);
  const finish = (v: string) => { if (done.current) return; done.current = true; onDone(v.trim().slice(0, 20)); };
  return (
    <input autoFocus className="input h-7 w-28 shrink-0 px-2 text-[13px]" aria-label="视图名称" placeholder="视图名称" maxLength={20}
      value={name} onChange={(e) => setName(e.target.value)} onBlur={() => finish(name)}
      onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) finish(name); if (e.key === "Escape") finish(""); }} />
  );
}

export interface DataTableProps<R> {
  storageKey: string;
  rows: R[] | null;
  cols: DataCol[];
  primaryKey?: string;
  defaultHidden?: string[];
  rowKey: (row: R) => string;
  rowLabel: (row: R) => string;
  rowClassName?: (row: R, checked: boolean) => string | undefined;
  onRowClick?: (row: R) => void;
  searchPlaceholder?: string;
  searchInputName?: string;
  searchText: (row: R) => string;
  unitLabel?: string;
  itemNoun?: string;
  headerClassName?: string;
  renderHeaderLeft: (counts: { shown: number; total: number }) => ReactNode;
  headerRight?: ReactNode;
  alerts?: ReactNode;
  loading?: ReactNode;
  emptyRows?: ReactNode;
  emptyFiltered?: (clear: () => void) => ReactNode;
  cellValue: (row: R, key: string) => { raw: unknown; kind: ColKind; options?: string[] } | null;
  renderCell?: (row: R, col: DataCol, raw: unknown) => ReactNode | undefined;
  canEditCell?: (row: R, col: DataCol) => boolean;
  onSaveCell?: (row: R, col: DataCol, nextValue: unknown, originalValue: unknown) => Promise<void>;
  formatCsvCell?: (row: R, col: DataCol, raw: unknown) => string;
  csvFilename?: string;
  canEditFields?: boolean;
  canEditPrimaryField?: boolean;
  canDeleteField?: (col: DataCol) => boolean;
  onFieldCreate?: (anchor?: { key: string; side: "left" | "right" }) => void;
  onFieldEdit?: (col: DataCol) => void;
  onFieldDelete?: (col: DataCol) => void;
  onBulkPatchRow?: (row: R, spec: FieldSpec, nextValue: unknown) => Promise<void>;
  onBulkDeleteRows?: (rows: R[]) => Promise<R[]>;
  onRowDelete?: (row: R) => void;
  renderMobileCard?: (row: R) => ReactNode;
  mobileCardHeight?: number;
  docked?: boolean;
  viewActionsRef?: MutableRefObject<DataTableViewHandle | null>;
  exportRef?: MutableRefObject<(() => void) | null>;
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export default function DataTable<R>({
  storageKey, rows, cols, primaryKey, defaultHidden = [], rowKey, rowLabel, rowClassName, onRowClick,
  searchPlaceholder = "搜索", searchInputName, searchText, unitLabel = "条", itemNoun = "记录",
  headerClassName, renderHeaderLeft, headerRight, alerts, loading, emptyRows, emptyFiltered,
  cellValue, renderCell, canEditCell, onSaveCell, formatCsvCell, csvFilename,
  canEditFields = false, canEditPrimaryField = false, canDeleteField, onFieldCreate, onFieldEdit, onFieldDelete,
  onBulkPatchRow, onBulkDeleteRows, onRowDelete, renderMobileCard, mobileCardHeight = 64, docked: dockedProp,
  viewActionsRef, exportRef,
}: DataTableProps<R>) {
  const mediaDocked = useMedia("(min-width: 768px)");
  const docked = dockedProp ?? mediaDocked;
  const views = useViews(storageKey);
  const { view } = views;

  const [q, setQ] = useState("");
  const keyword = useDeferredValue(q.trim().toLowerCase());
  const [panel, setPanel] = useState<{ kind: "filter" | "sort" | "columns" | "view" | "header"; anchor: HTMLElement; key?: string } | null>(null);
  const [editing, setEditing] = useState<{ ref: string; key: string } | null>(null);
  const [pending, setPending] = useState<Record<string, unknown>>({});
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [bulk, setBulk] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkDeleteBusy, setBulkDeleteBusy] = useState(false);
  const [naming, setNaming] = useState<{ id: string | null; name: string } | null>(null);
  const [resizing, setResizing] = useState<{ key: string; x: number; w: number } | null>(null);
  const [dragCol, setDragCol] = useState<string | null>(null);

  const effectivePrimary = primaryKey && cols.some((c) => c.key === primaryKey) ? primaryKey : cols[0]?.key;
  const colByKey = useMemo(() => new Map(cols.map((c) => [c.key, c])), [cols]);
  const defaultHiddenSig = defaultHidden.join("\0");
  const hidden = useMemo(() => {
    const base = view.hidden.length || view.order.length ? view.hidden : defaultHidden;
    return new Set(base.filter((k) => k !== effectivePrimary));
  }, [view.hidden, view.order, defaultHiddenSig, effectivePrimary]); // eslint-disable-line react-hooks/exhaustive-deps

  const orderedNonPrimary = useMemo(
    () => orderColumns(cols.filter((c) => c.key !== effectivePrimary), view.order),
    [cols, effectivePrimary, view.order],
  );
  const shownCols = useMemo(() => {
    const primaryCol = effectivePrimary ? colByKey.get(effectivePrimary) : undefined;
    const rest = orderedNonPrimary.filter((c) => !hidden.has(c.key));
    return primaryCol ? [primaryCol, ...rest] : rest;
  }, [colByKey, effectivePrimary, orderedNonPrimary, hidden]);

  const update = useCallback((patch: Partial<TableView>) => views.update((v) => ({
    ...patch,
    ...(patch.hidden === undefined && !v.hidden.length && !v.order.length && patch.order ? { hidden: [...hidden] } : {}),
    ...(patch.hidden !== undefined && !v.order.length && !patch.order ? { order: orderColumns(cols.filter((c) => c.key !== effectivePrimary), []).map((c) => c.key) } : {}),
  })), [views, hidden, cols, effectivePrimary]);

  useEffect(() => {
    if (!viewActionsRef) return;
    viewActionsRef.current = {
      revealColumn(key: string, anchor?: { key: string; side: "left" | "right" }) {
        if (anchor) {
          const keys = orderColumns(cols.filter((c) => c.key !== effectivePrimary), view.order).map((c) => c.key).filter((k) => k !== key);
          const at = keys.indexOf(anchor.key);
          keys.splice(at < 0 ? (anchor.side === "left" ? 0 : keys.length) : at + (anchor.side === "right" ? 1 : 0), 0, key);
          update({ order: keys, hidden: [...hidden].filter((k) => k !== key) });
        } else if (hidden.has(key)) {
          update({ hidden: [...hidden].filter((k) => k !== key) });
        }
      },
      pruneColumn(key: string) {
        update({
          hidden: [...hidden].filter((k) => k !== key),
          sorts: view.sorts.filter((s) => s.key !== key),
          conds: view.conds.filter((c) => c.key !== key),
        });
      },
    };
  }, [viewActionsRef, cols, effectivePrimary, view.order, view.sorts, view.conds, hidden, update]);

  const cell = useCallback((row: R, key: string): { raw: unknown; kind: ColKind; options?: string[] } | null => {
    const col = colByKey.get(key);
    if (!col) return null;
    const pKey = `${rowKey(row)}\0${key}`;
    if (pKey in pending) return { raw: pending[pKey], kind: col.kind, options: col.options };
    return cellValue(row, key);
  }, [colByKey, rowKey, pending, cellValue]);

  const safeRows = rows ?? [];
  const shown = useMemo(() => sortRows(
    safeRows.filter((r) => (!keyword || searchText(r).includes(keyword)) && matchAll(view.conds, view.match, (key) => cell(r, key))),
    view.sorts,
    cell,
  ), [safeRows, keyword, searchText, view.conds, view.match, view.sorts, cell]);

  const optionsOf = useCallback((col: DataCol) => {
    const seen = new Set(col.options ?? []);
    for (const r of safeRows) {
      const raw = cell(r, col.key)?.raw;
      for (const v of Array.isArray(raw) ? raw : isEmptyValue(raw) ? [] : [raw]) seen.add(String(v));
    }
    return [...seen];
  }, [safeRows, cell]);

  const list = useVisibleRows(shown.length, docked ? ROW_H : mobileCardHeight);
  const visible = shown.slice(list.start, list.end);
  const clearAll = () => { update({ conds: [] }); setQ(""); };

  const selectedRows = useMemo(() => shown.filter((r) => selected.has(rowKey(r))), [shown, selected, rowKey]);
  const allChecked = shown.length > 0 && selectedRows.length === shown.length;
  const toggleRow = (rk: string) => setSelected((s) => { const n = new Set(s); if (n.has(rk)) n.delete(rk); else n.add(rk); return n; });

  const exportCsv = useCallback(() => {
    const out = selectedRows.length ? selectedRows : shown;
    const text = (row: R, col: DataCol) => {
      const raw = cell(row, col.key)?.raw;
      if (formatCsvCell) return formatCsvCell(row, col, raw);
      if (col.spec) return isEmptyValue(raw) ? "" : Array.isArray(raw) ? raw.join("、") : formatValue(col.spec, raw);
      return isEmptyValue(raw) ? "" : String(raw);
    };
    const csv = toCsv([shownCols.map((c) => c.label), ...out.map((r) => shownCols.map((c) => text(r, c)))]);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    a.download = csvFilename ?? `数据表-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }, [selectedRows, shown, shownCols, cell, formatCsvCell, csvFilename]);

  useEffect(() => {
    if (exportRef) exportRef.current = exportCsv;
  }, [exportRef, exportCsv]);

  const saveCell = async (row: R, col: DataCol, nextValue: unknown, originalValue: unknown) => {
    setEditing(null);
    if (!onSaveCell || sameValue(nextValue, originalValue)) return;
    const pKey = `${rowKey(row)}\0${col.key}`;
    setPending((p) => ({ ...p, [pKey]: nextValue }));
    try {
      await onSaveCell(row, col, nextValue, originalValue);
    } finally {
      setPending(({ [pKey]: _, ...rest }) => rest);
    }
  };

  const sortBy = (key: string, dir: SortRule["dir"]) => update({ sorts: [{ key, dir }, ...view.sorts.filter((s) => s.key !== key)] });
  const filterBy = (col: DataCol, anchor: HTMLElement) => {
    update({ conds: [...view.conds, { id: newCondId(), key: col.key, op: OPS[col.kind][0], value: "" }] });
    setPanel({ kind: "filter", anchor });
  };
  const moveCol = (from: string, to: string) => {
    if (from === to || from === effectivePrimary || to === effectivePrimary) return;
    const keys = orderedNonPrimary.map((c) => c.key).filter((k) => k !== from);
    const idx = keys.indexOf(to);
    keys.splice(idx < 0 ? keys.length : idx, 0, from);
    update({ order: keys });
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
  const hasTrailingCol = canEditFields || !!onRowDelete;
  const tableWidth = CHECK_W + shownCols.reduce((n, c) => n + colWidth(c, view.widths, effectivePrimary), 0) + (hasTrailingCol ? 44 : 0);
  const chip = "user-chip max-w-full rounded-md pl-2.5 pr-1.5 [@media(pointer:coarse)]:min-h-11";
  const condText = (cond: Cond) => {
    const col = colByKey.get(cond.key);
    if (!col) return "";
    const v = Array.isArray(cond.value) ? cond.value.join("、") : cond.value;
    return `${OP_LABEL[cond.op]}${needsValue(cond.op) && v ? ` ${v}` : ""}`;
  };
  const toggle = (kind: "filter" | "sort" | "columns", e: React.MouseEvent<HTMLElement>) => {
    const anchor = e.currentTarget;
    setPanel((p) => (p?.kind === kind ? null : { kind, anchor }));
  };
  const bulkEditableCols = useMemo(
    () => cols.filter((c) => c.spec && selectedRows.some((r) => canEditCell?.(r, c))),
    [cols, selectedRows, canEditCell],
  );

  const runBulkDelete = async () => {
    if (!onBulkDeleteRows || bulkDeleteBusy) return;
    setBulkDeleteBusy(true);
    try {
      const failed = await onBulkDeleteRows(selectedRows);
      setSelected(new Set(failed.map(rowKey)));
      if (!failed.length) {
        toast(`已删除 ${selectedRows.length} ${unitLabel}${itemNoun}`, "ok");
        setBulkDeleting(false);
      } else {
        toast(`${selectedRows.length - failed.length} ${unitLabel}已删除，${failed.length} ${unitLabel}删除失败`, "error");
        setBulkDeleting(false);
      }
    } finally {
      setBulkDeleteBusy(false);
    }
  };

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-panel">
      <header className={cx("app-drag flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line px-4 py-2.5 md:min-h-12 md:flex-nowrap md:px-5 md:py-0", headerClassName)}>
        {renderHeaderLeft({ shown: shown.length, total: safeRows.length })}
        <span className="flex-1" />
        <label className="relative order-last block w-full md:order-none md:w-44">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden />
          <input className="input h-8 border-transparent bg-hover pl-8 focus:bg-panel" placeholder={searchPlaceholder} aria-label={searchPlaceholder}
            name={searchInputName} type="search" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        <button type="button" className={cx("btn-ghost h-8 shrink-0 px-2", view.conds.length > 0 && "text-primary")}
          aria-expanded={panel?.kind === "filter"} onClick={(e) => toggle("filter", e)}>
          <ListFilter className="h-4 w-4" aria-hidden />筛选{view.conds.length > 0 && ` ${view.conds.length}`}
        </button>
        <button type="button" className={cx("btn-ghost h-8 shrink-0 px-2", view.sorts.length > 0 && "text-primary")}
          aria-expanded={panel?.kind === "sort"} onClick={(e) => toggle("sort", e)}>
          <ArrowUpDown className="h-4 w-4" aria-hidden />排序{view.sorts.length > 0 && ` ${view.sorts.length}`}
        </button>
        {docked && (
          <button type="button" className="btn-ghost h-8 shrink-0 px-2" aria-expanded={panel?.kind === "columns"} onClick={(e) => toggle("columns", e)}>
            <Columns3 className="h-4 w-4" aria-hidden />字段
          </button>
        )}
        {headerRight}
      </header>

      <div role="tablist" aria-label="视图" className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-line px-3 py-1.5 [scrollbar-width:none] md:px-4 [&::-webkit-scrollbar]:hidden">
        {views.views.map((v) => naming?.id === v.id
          ? <ViewNameInput key={v.id} initial={v.name} onDone={(name) => { if (name) views.rename(v.id, name); setNaming(null); }} />
          : (
            <button key={v.id} type="button" role="tab" aria-selected={v.id === view.id}
              onClick={(e) => (v.id === view.id ? setPanel({ kind: "view", anchor: e.currentTarget }) : views.pick(v.id))}
              className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2.5 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg aria-selected:bg-select aria-selected:font-medium aria-selected:text-fg">
              {v.name}{v.id === view.id && <ChevronDown className="h-3 w-3 text-faint" aria-hidden />}
            </button>
          ))}
        {naming?.id === null
          ? <ViewNameInput initial="" onDone={(name) => { if (name) views.create(name); setNaming(null); }} />
          : (
            <button type="button" className="icon-btn h-7 w-7 shrink-0" title="新建视图" aria-label="新建视图" onClick={() => setNaming({ id: null, name: "" })}>
              <Plus className="h-3.5 w-3.5" />
            </button>
          )}
      </div>

      {(view.conds.length > 0 || view.sorts.length > 0) && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line px-4 py-2 md:px-5">
          {view.conds.map((cond) => {
            const col = colByKey.get(cond.key);
            if (!col) return null;
            return (
              <button key={cond.id} type="button" className={chip} aria-label={`删除条件 ${col.label}${condText(cond)}`}
                onClick={() => update({ conds: view.conds.filter((c) => c.id !== cond.id) })}>
                <span className="min-w-0 truncate"><span className="text-faint">{col.label}</span> {condText(cond)}</span>
                <X className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
              </button>
            );
          })}
          {view.sorts.map((s) => {
            const col = colByKey.get(s.key);
            if (!col) return null;
            return (
              <button key={s.key} type="button" className={chip} aria-label={`取消按${col.label}排序`}
                onClick={() => update({ sorts: view.sorts.filter((x) => x.key !== s.key) })}>
                <span className="min-w-0 truncate"><span className="text-faint">排序</span> {col.label} {s.dir === "asc" ? "↑" : "↓"}</span>
                <X className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
              </button>
            );
          })}
          <button type="button" className="btn-ghost h-7 px-2 text-[12px] text-muted" onClick={() => update({ conds: [], sorts: [] })}>重置</button>
        </div>
      )}

      {alerts}

      <div ref={list.ref} className="relative min-h-0 flex-1 overflow-auto">
        {rows === null ? (
          loading ?? <div className="flex h-40 items-center justify-center text-muted"><Spinner /></div>
        ) : !safeRows.length ? (
          emptyRows
        ) : !shown.length ? (
          emptyFiltered?.(clearAll)
        ) : docked ? (
          <table className="db-table" aria-rowcount={shown.length + 1} style={{ minWidth: "100%", width: tableWidth }}>
            <colgroup>
              <col style={{ width: CHECK_W }} />
              {shownCols.map((c) => <col key={c.key} style={{ width: colWidth(c, view.widths, effectivePrimary) }} />)}
              {hasTrailingCol && <col style={{ width: 44 }} />}
            </colgroup>
            <thead>
              <tr aria-rowindex={1}>
                <th scope="col" className="sticky left-0 z-20 !px-0 !text-center">
                  <input type="checkbox" className="align-middle" aria-label="全选" checked={allChecked}
                    ref={(el) => { if (el) el.indeterminate = selectedRows.length > 0 && !allChecked; }}
                    onChange={() => setSelected(allChecked ? new Set() : new Set(shown.map(rowKey)))} />
                </th>
                {shownCols.map((col) => {
                  const Icon = KIND_ICON[col.kind];
                  const sort = view.sorts.find((s) => s.key === col.key);
                  const isPrimary = col.key === effectivePrimary;
                  return (
                    <th key={col.key} scope="col" style={isPrimary ? { left: CHECK_W } : undefined}
                      className={cx("group/th relative !p-0", isPrimary && "sticky z-20", dragCol && dragCol !== col.key && "data-[over=true]:bg-hover")}
                      aria-sort={sort ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}
                      onDragOver={(e) => { if (dragCol && !isPrimary) { e.preventDefault(); e.currentTarget.dataset.over = "true"; } }}
                      onDragLeave={(e) => { delete e.currentTarget.dataset.over; }}
                      onDrop={(e) => { delete e.currentTarget.dataset.over; if (dragCol && !isPrimary) moveCol(dragCol, col.key); setDragCol(null); }}>
                      <button type="button" aria-haspopup="menu" aria-expanded={panel?.kind === "header" && panel.key === col.key}
                        draggable={!isPrimary} onDragStart={() => setDragCol(col.key)} onDragEnd={() => setDragCol(null)}
                        onClick={(e) => {
                          const anchor = e.currentTarget;
                          setPanel((p) => (p?.kind === "header" && p.key === col.key ? null : { kind: "header", anchor, key: col.key }));
                        }}
                        className={cx("flex h-9 w-full min-w-0 items-center gap-1.5 px-2 text-left transition-colors hover:bg-hover hover:text-fg", isPrimary && "pl-3")}>
                        {(!isPrimary || canEditPrimaryField) && <Icon className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden />}
                        <span className="min-w-0 truncate" title={col.label}>{col.label}</span>
                        {col.spec?.required && canEditPrimaryField && <span className="text-danger">*</span>}
                        {sort && (sort.dir === "asc" ? <ArrowUp className="h-3 w-3 shrink-0 text-primary" aria-hidden /> : <ArrowDown className="h-3 w-3 shrink-0 text-primary" aria-hidden />)}
                      </button>
                      <span role="separator" aria-orientation="vertical" aria-label={`调整 ${col.label} 列宽`}
                        onPointerDown={(e) => { e.preventDefault(); setResizing({ key: col.key, x: e.clientX, w: colWidth(col, view.widths, effectivePrimary) }); }}
                        className={cx("absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize after:absolute after:inset-y-1.5 after:left-[3px] after:w-0.5 after:rounded after:bg-primary after:opacity-0 hover:after:opacity-70", resizing?.key === col.key && "after:opacity-100")} />
                    </th>
                  );
                })}
                {hasTrailingCol && (
                  <th scope="col" className="!p-0">
                    {canEditFields && onFieldCreate && (
                      <button type="button" className="flex h-9 w-full items-center justify-center hover:bg-hover hover:text-fg" title="新建字段" aria-label="新建字段"
                        onClick={() => onFieldCreate()}>
                        <Plus className="h-4 w-4" aria-hidden />
                      </button>
                    )}
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {list.before > 0 && <tr aria-hidden style={{ height: list.before }} />}
              {visible.map((row, i) => {
                const rk = rowKey(row);
                const checked = selected.has(rk);
                return (
                  <tr key={rk} aria-rowindex={list.start + i + 2} aria-selected={checked}
                    onClick={onRowClick ? () => onRowClick(row) : undefined}
                    className={cx("group/row", rowClassName?.(row, checked), checked && "[&>td]:!bg-primary-soft/40")}>
                    <td className="sticky left-0 z-[5] !px-0 text-center" onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" className="align-middle" aria-label={`选择 ${rowLabel(row)}`} checked={checked} onChange={() => toggleRow(rk)} />
                    </td>
                    {shownCols.map((col) => {
                      const isPrimary = col.key === effectivePrimary;
                      const value = cell(row, col.key)?.raw;
                      const custom = renderCell?.(row, col, value);
                      if (custom !== undefined) {
                        return (
                          <td key={col.key} className={cx(isPrimary && "sticky z-[5] !pl-3")} style={isPrimary ? { left: CHECK_W } : undefined}>
                            {custom}
                          </td>
                        );
                      }
                      const spec = col.spec;
                      const canEdit = !!spec && !!canEditCell?.(row, col);
                      const isEditing = editing?.ref === rk && editing.key === col.key;
                      return (
                        <td key={col.key}
                          style={isPrimary ? { left: CHECK_W } : undefined}
                          className={cx(isPrimary && "sticky z-[5] !pl-3", isEditing && "!overflow-visible !z-20", canEdit && "cursor-text")}
                          title={!spec || value === undefined || spec.type === "bool" ? undefined : formatValue(spec, value)}
                          onClick={(e) => { if (!canEdit) return; e.stopPropagation(); setEditing({ ref: rk, key: col.key }); }}>
                          {isEditing && spec
                            ? <EditCell spec={spec} value={value} onCancel={() => setEditing(null)} onSave={(v, original) => void saveCell(row, col, v, original)} />
                            : value === undefined || !spec ? null : <Cell spec={spec} value={value} />}
                        </td>
                      );
                    })}
                    {hasTrailingCol && (
                      <td className="!px-0 text-center" onClick={(e) => e.stopPropagation()}>
                        {onRowDelete && (
                          <button type="button"
                            className="icon-btn mx-auto h-6 w-6 text-faint opacity-0 transition-opacity hover:text-danger group-hover/row:opacity-100 focus:opacity-100"
                            aria-label={`删除 ${rowLabel(row)}`} title="删除记录" onClick={() => onRowDelete(row)}>
                            <Trash2 className="h-3.5 w-3.5" aria-hidden />
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
              {list.after > 0 && <tr aria-hidden style={{ height: list.after }} />}
            </tbody>
          </table>
        ) : (
          <ul style={{ paddingTop: list.before, paddingBottom: list.after }}>
            {visible.map((row) => <li key={rowKey(row)}>{renderMobileCard ? renderMobileCard(row) : (
              <div className="flex min-h-16 flex-col justify-center gap-1 border-b border-line px-4 py-2.5">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-[14px] font-medium">{rowLabel(row)}</span>
                  {onRowDelete && (
                    <button type="button" className="icon-btn h-7 w-7 text-faint hover:text-danger" aria-label={`删除 ${rowLabel(row)}`} onClick={() => onRowDelete(row)}>
                      <Trash2 className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted">
                  {shownCols.filter((c) => c.key !== effectivePrimary).slice(0, 3).map((col) => {
                    const val = cell(row, col.key)?.raw;
                    if (isEmptyValue(val) || !col.spec) return null;
                    return <span key={col.key} className="inline-flex items-center gap-1 truncate"><span className="text-faint">{col.label}:</span><Cell spec={col.spec} value={val} /></span>;
                  })}
                </div>
              </div>
            )}</li>)}
          </ul>
        )}
      </div>

      {selectedRows.length > 0 && docked && (
        <div role="toolbar" aria-label={`已选${itemNoun}的操作`}
          className="pointer-events-auto absolute bottom-5 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1 rounded-xl border border-line bg-panel py-1.5 pl-3.5 pr-1.5 shadow-[0_8px_24px_rgb(0_0_0/0.12)]">
          <span className="whitespace-nowrap text-[13px] font-medium">已选 {selectedRows.length} {unitLabel}</span>
          <span className="mx-1.5 h-4 w-px bg-line" aria-hidden />
          {onBulkPatchRow && (
            <button type="button" className="btn-ghost h-8 px-2" disabled={!bulkEditableCols.length} onClick={() => setBulk(true)}>
              <SquarePen className="h-4 w-4" aria-hidden />批量修改
            </button>
          )}
          <button type="button" className="btn-ghost h-8 px-2" onClick={exportCsv}>
            <Download className="h-4 w-4" aria-hidden />导出 CSV
          </button>
          {onBulkDeleteRows && (
            <button type="button" className="btn-ghost h-8 px-2 text-danger" onClick={() => setBulkDeleting(true)}>
              <Trash2 className="h-4 w-4" aria-hidden />删除
            </button>
          )}
          <button type="button" className="icon-btn h-8 w-8" aria-label="取消选择" title="取消选择" onClick={() => setSelected(new Set())}>
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {panel?.kind === "filter" && (
        <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={460} label="筛选">
          <FilterPanel cols={cols} primaryKey={effectivePrimary} view={view} optionsOf={optionsOf} update={update} />
        </Floating>
      )}
      {panel?.kind === "sort" && (
        <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={340} label="排序">
          <SortPanel cols={cols} view={view} update={update} />
        </Floating>
      )}
      {panel?.kind === "columns" && (
        <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={280} label="字段">
          <ColumnsPanel
            cols={[...(effectivePrimary && colByKey.get(effectivePrimary) ? [colByKey.get(effectivePrimary)!] : []), ...orderedNonPrimary]}
            primaryKey={effectivePrimary}
            view={{ ...view, hidden: [...hidden] }}
            update={update}
            onCreate={canEditFields && onFieldCreate ? () => { setPanel(null); onFieldCreate(); } : undefined}
          />
        </Floating>
      )}
      {panel?.kind === "view" && (
        <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={200} label="视图操作">
          <MenuItem icon={Pencil} onClick={() => { setPanel(null); setNaming({ id: view.id, name: view.name }); }}>重命名</MenuItem>
          <MenuItem icon={Copy} onClick={() => { setPanel(null); views.create(`${view.name} 副本`); }}>复制视图</MenuItem>
          <MenuSep />
          <MenuItem icon={Trash2} danger disabled={views.views.length < 2} onClick={() => { setPanel(null); views.remove(view.id); }}>删除视图</MenuItem>
        </Floating>
      )}
      {panel?.kind === "header" && headerCol && (
        <Floating anchor={panel.anchor} onClose={() => setPanel(null)} width={200} label={`${headerCol.label} 列操作`}>
          <MenuItem icon={ArrowUp} onClick={() => { setPanel(null); sortBy(headerCol.key, "asc"); }}>升序</MenuItem>
          <MenuItem icon={ArrowDown} onClick={() => { setPanel(null); sortBy(headerCol.key, "desc"); }}>降序</MenuItem>
          <MenuItem icon={ListFilter} onClick={() => filterBy(headerCol, panel.anchor)}>筛选</MenuItem>
          {headerCol.key !== effectivePrimary && (
            <MenuItem icon={EyeOff} onClick={() => { setPanel(null); update({ hidden: [...hidden, headerCol.key] }); }}>隐藏此列</MenuItem>
          )}
          {canEditFields && (headerCol.key !== effectivePrimary || canEditPrimaryField) && <>
            <MenuSep />
            {headerCol.spec && onFieldEdit && (
              <MenuItem icon={Pencil} onClick={() => { setPanel(null); onFieldEdit(headerCol); }}>编辑字段</MenuItem>
            )}
            {onFieldCreate && headerCol.key !== effectivePrimary && (
              <MenuItem icon={ArrowLeftToLine} onClick={() => { setPanel(null); onFieldCreate({ key: headerCol.key, side: "left" }); }}>在左侧新建字段</MenuItem>
            )}
            {onFieldCreate && (
              <MenuItem icon={ArrowRightToLine} onClick={() => { setPanel(null); onFieldCreate({ key: headerCol.key, side: "right" }); }}>在右侧新建字段</MenuItem>
            )}
            {headerCol.spec && onFieldDelete && (!canDeleteField || canDeleteField(headerCol)) && <>
              <MenuSep />
              <MenuItem icon={Trash2} danger onClick={() => { setPanel(null); onFieldDelete(headerCol); }}>删除字段</MenuItem>
            </>}
          </>}
        </Floating>
      )}

      {bulk && onBulkPatchRow && (
        <BulkEditModal
          cols={bulkEditableCols}
          rows={selectedRows}
          unitLabel={unitLabel}
          itemNoun={itemNoun}
          rowLabel={rowLabel}
          patchRow={onBulkPatchRow}
          onDone={(failed) => setSelected(new Set(failed.map(rowKey)))}
          onClose={() => setBulk(false)}
        />
      )}

      {bulkDeleting && onBulkDeleteRows && (
        <Modal open onClose={() => !bulkDeleteBusy && setBulkDeleting(false)} title={`删除选中的 ${selectedRows.length} ${unitLabel}${itemNoun}？`} description="删除后无法撤销。">
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" className="btn-outline" disabled={bulkDeleteBusy} onClick={() => setBulkDeleting(false)}>取消</button>
            <button type="button" className="btn-danger" disabled={bulkDeleteBusy} onClick={() => void runBulkDelete()}>
              {bulkDeleteBusy && <Spinner className="h-3.5 w-3.5" />}删除
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
