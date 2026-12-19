// 表格的布局插件：看板、画廊、日历三种视图，以及右侧详情抽屉。与表格共用列定义、取值与保存函数。
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  Calendar, CalendarDays, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronsRight, ChevronUp, CircleDot, Coins, Columns3, Copy, ExternalLink, FileText,
  Hash, LayoutGrid, Link2, Mail, Percent, Phone, Plus, SquareCheck, Star, Table2, Tags, Trash2, Type, type LucideIcon,
} from "lucide-react";
import {
  fieldKind, formatValue, isEmptyValue,
  type AggregationId, type ColKind, type DeviceKey, type FieldFormat, type FieldKind, type FieldSpec, type TableLayoutId, type TableView,
} from "../core";
import { cx, FieldInput, Markdown, Select } from "../ui";
import { optionTone, Pill } from "../pages/Profile";

// ---------------------------------------------------------------- 元数据

export interface PluginCol { key: string; label: string; kind: ColKind; spec?: FieldSpec; options?: string[]; defaultWidth?: number }
export interface LayoutPluginMeta { id: TableLayoutId; label: string; icon: LucideIcon; needsGroup?: boolean; needsDate?: boolean }

export const LAYOUT_PLUGINS: readonly LayoutPluginMeta[] = [
  { id: "table", label: "表格", icon: Table2 },
  { id: "board", label: "看板", icon: Columns3, needsGroup: true },
  { id: "gallery", label: "画廊", icon: LayoutGrid },
  { id: "calendar", label: "日历", icon: CalendarDays, needsDate: true },
];
export const LAYOUT_BY_ID = Object.fromEntries(LAYOUT_PLUGINS.map((p) => [p.id, p])) as Record<TableLayoutId, LayoutPluginMeta>;

export const FIELD_FORMAT_OPTIONS: Record<"number" | "string", { value: FieldFormat; label: string }[]> = {
  number: [
    { value: "plain", label: "数字" },
    { value: "currency", label: "货币" },
    { value: "percent", label: "百分比" },
    { value: "progress", label: "进度条" },
    { value: "rating", label: "评分" },
  ],
  string: [
    { value: "plain", label: "文本" },
    { value: "url", label: "链接" },
    { value: "phone", label: "电话" },
    { value: "email", label: "邮箱" },
  ],
};

export const AGGREGATION_LABEL: Record<AggregationId, string> = {
  count: "计数", filled: "已填写", empty: "未填写", sum: "求和", avg: "平均值", min: "最小值", max: "最大值",
};
export function aggregationsForKind(kind: ColKind): AggregationId[] {
  if (kind === "number") return ["count", "filled", "empty", "sum", "avg", "min", "max"];
  if (kind === "date") return ["count", "filled", "empty", "min", "max"];
  return ["count", "filled", "empty"];
}

// ---------------------------------------------------------------- 取值与格式

const numOf = (v: unknown): number | null => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string" || !v.trim()) return null;
  const n = Number(v.replace(/[,，\s]/g, ""));
  return Number.isFinite(n) ? n : null;
};
const fmtNum = (n: number, digits = 2) => n.toLocaleString("zh-CN", { maximumFractionDigits: digits });
const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** 日期值归一为本地日期 YYYY-MM-DD；纯日期字符串原样保留，不做时区换算 */
function dayKey(v: unknown): string | null {
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.trim())) return v.trim();
  const t = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? ymd(new Date(t)) : null;
}
function dayLabel(key: string): string {
  const [y, m, d] = key.split("-").map(Number);
  return y === new Date().getFullYear() ? `${m}月${d}日` : `${y}年${m}月${d}日`;
}

function formatNumber(n: number, format: FieldFormat = "plain", unit?: string): string {
  switch (format) {
    case "currency": {
      const abs = Math.abs(n).toLocaleString("zh-CN", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 });
      return `${n < 0 ? "-" : ""}${unit || "¥"}${abs}`;
    }
    case "percent":
    case "progress": return `${fmtNum(n, 1)}%`;
    case "rating": return fmtNum(n, 1);
    default: return unit ? `${fmtNum(n)} ${unit}` : fmtNum(n);
  }
}

export function computeAggregation<R>(rows: readonly R[], col: PluginCol, agg: AggregationId, getRaw: (row: R, key: string) => unknown): string {
  if (agg === "count") return fmtNum(rows.length, 0);
  const values = rows.map((r) => getRaw(r, col.key));
  if (agg === "filled" || agg === "empty") return fmtNum(values.filter((v) => isEmptyValue(v) === (agg === "empty")).length, 0);
  if (col.kind === "date") {
    if (agg !== "min" && agg !== "max") return "";
    const days = values.map(dayKey).filter((d): d is string => d !== null).sort();
    return days.length ? dayLabel(agg === "min" ? days[0] : days[days.length - 1]) : "";
  }
  const nums = values.map(numOf).filter((n): n is number => n !== null);
  if (!nums.length) return "";
  const total = nums.reduce((a, b) => a + b, 0);
  const result = agg === "sum" ? total
    : agg === "avg" ? total / nums.length
    : nums.reduce((a, b) => (agg === "min" ? Math.min(a, b) : Math.max(a, b)));
  const format = col.spec?.format === "rating" && agg === "sum" ? "plain" : col.spec?.format;
  return formatNumber(result, format, col.spec?.unit);
}

// ---------------------------------------------------------------- 单元格

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function safeUrl(text: string): string | null {
  const s = text.trim();
  if (!s || /\s/.test(s)) return null;
  try {
    const u = new URL(/^[a-z][a-z\d+.-]*:/i.test(s) ? s : `https://${s}`);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname.includes(".") ? u.href : null;
  } catch {
    return null;
  }
}
const prettyUrl = (href: string) => {
  const u = new URL(href);
  return `${u.host.replace(/^www\./, "")}${u.pathname === "/" ? "" : u.pathname}${u.search}`;
};
function linkHref(format: FieldFormat | undefined, text: string): string | null {
  const s = text.trim();
  if (!s) return null;
  if (format === "url") return safeUrl(s);
  if (format === "email") return EMAIL.test(s) ? `mailto:${s}` : null;
  if (format === "phone") {
    const tel = s.replace(/[^\d+]/g, "");
    return tel.length >= 3 ? `tel:${tel}` : null;
  }
  return null;
}
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

function ProgressValue({ n }: { n: number }) {
  const pct = Math.max(0, Math.min(100, n));
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="tp-progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <span style={{ width: `${pct}%` }} />
      </span>
      <span className="text-2xs tabular-nums text-muted">{fmtNum(n, 1)}%</span>
    </span>
  );
}

function RatingValue({ n, onQuickChange }: { n: number; onQuickChange?: (next: unknown) => void }) {
  const r = Math.max(0, Math.min(5, Math.round(n)));
  if (onQuickChange) {
    return (
      <span role="group" aria-label={`${r} / 5`} className="inline-flex items-center gap-0.5" onClick={stop}>
        {[1, 2, 3, 4, 5].map((i) => (
          <button
            key={i}
            type="button"
            aria-label={`${i} 分`}
            onClick={(e) => { e.stopPropagation(); onQuickChange(i === r ? null : i); }}
            className="rounded p-0.5 transition-transform hover:scale-110"
          >
            <Star aria-hidden strokeWidth={1.75} className={cx("h-3.5 w-3.5", i <= r ? "fill-current text-fg/85" : "text-faint/40 hover:text-muted")} />
          </button>
        ))}
      </span>
    );
  }
  return (
    <span role="img" aria-label={`${r} / 5`} className="inline-flex items-center gap-px">
      {[1, 2, 3, 4, 5].map((i) => (
        <Star key={i} aria-hidden strokeWidth={1.75} className={cx("h-3.5 w-3.5", i <= r ? "fill-current text-fg/80" : "text-faint/35")} />
      ))}
    </span>
  );
}

export function RichCell({ spec, value, compact, onQuickChange }: { spec: FieldSpec; value: unknown; compact?: boolean; onQuickChange?: (next: unknown) => void }): ReactNode {
  const format = spec.format ?? "plain";
  if (spec.type === "bool" || typeof value === "boolean") {
    if (isEmptyValue(value) && !onQuickChange) return null;
    const on = value === true || value === "true";
    if (onQuickChange) {
      return (
        <button
          type="button"
          role="checkbox"
          aria-checked={on}
          aria-label={spec.label}
          onClick={(e) => { e.stopPropagation(); onQuickChange(!on); }}
          className={cx("tick cursor-pointer transition-colors hover:border-primary", on && "tick-on")}
        >
          {on && <Check aria-hidden className="h-3 w-3" strokeWidth={3} />}
        </button>
      );
    }
    return (
      <span role="img" aria-label={on ? "是" : "否"} className={cx("tick", on && "tick-on")}>
        {on && <Check aria-hidden className="h-3 w-3" strokeWidth={3} />}
      </span>
    );
  }
  if ((spec.type === "int" || spec.type === "number") && format === "rating" && onQuickChange && isEmptyValue(value)) {
    return <RatingValue n={0} onQuickChange={onQuickChange} />;
  }
  if (isEmptyValue(value)) return null;
  if (Array.isArray(value)) {
    return (
      <span className={cx("flex min-w-0 gap-1", compact ? "overflow-hidden" : "flex-wrap")}>
        {value.map((v, i) => {
          const text = String(v);
          return <Pill key={`${i}:${text}`} tone={optionTone(spec, text) ?? "gray"}>{text}</Pill>;
        })}
      </span>
    );
  }
  if (spec.type === "enum") {
    const text = formatValue(spec, value);
    return <Pill tone={optionTone(spec, String(value)) ?? "gray"}>{text}</Pill>;
  }
  if (spec.type === "int" || spec.type === "number") {
    const n = numOf(value);
    if (n === null) return <span className="truncate">{String(value)}</span>;
    if (format === "progress") return <ProgressValue n={n} />;
    if (format === "rating") return <RatingValue n={n} onQuickChange={onQuickChange} />;
    return <span className="truncate tabular-nums">{formatNumber(n, format, spec.unit)}</span>;
  }
  if (spec.type === "date") {
    const key = dayKey(value);
    return <time dateTime={key ?? undefined} className="truncate tabular-nums">{key ? dayLabel(key) : String(value)}</time>;
  }
  const text = formatValue(spec, value);
  const href = linkHref(format, text);
  if (href) {
    const external = format === "url";
    return (
      <a href={href} onClick={stop} className={cx("tp-link", format === "phone" && "tabular-nums")}
        {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
        <span className="truncate">{external ? prettyUrl(href) : text}</span>
        {external && <ExternalLink aria-hidden className="h-3 w-3 shrink-0 text-faint" />}
      </a>
    );
  }
  return <span className={compact ? "truncate" : "whitespace-pre-wrap break-words"}>{text}</span>;
}

// ---------------------------------------------------------------- 布局公共部分

export interface LayoutProps<R> {
  rows: R[];
  cols: PluginCol[];
  primaryKey?: string;
  view: TableView;
  updateView: (patch: Partial<TableView>) => void;
  rowKey: (row: R) => string;
  rowLabel: (row: R) => string;
  getRaw: (row: R, key: string) => unknown;
  getBody?: (row: R) => string;
  renderCustomCell?: (row: R, col: PluginCol, raw: unknown) => ReactNode | undefined;
  canEditCell?: (row: R, col: PluginCol) => boolean;
  onSaveCell?: (row: R, col: PluginCol, nextValue: unknown, originalValue: unknown) => Promise<void>;
  onOpenRow?: (row: R) => void;
  onQuickAdd?: (prefill?: Record<string, unknown>) => void;
  embedded?: boolean;
}

const TYPE_OF: Record<ColKind, FieldSpec["type"]> = { text: "string", number: "number", date: "date", enum: "enum", list: "list", bool: "bool" };
const specOf = (col: PluginCol): FieldSpec =>
  col.spec ?? { name: col.key, label: col.label, type: TYPE_OF[col.kind], options: col.options, editable: false };
const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const titleOf = <R,>(p: LayoutProps<R>, row: R) => p.rowLabel(row).trim() || "未命名";

/** 单元格内容：调用方自定义优先，否则按字段类型渲染；空值返回 null */
function cellOf<R>(p: LayoutProps<R>, row: R, col: PluginCol): ReactNode {
  const raw = p.getRaw(row, col.key);
  const custom = p.renderCustomCell?.(row, col, raw);
  if (custom !== undefined) return custom;
  return isEmptyValue(raw) ? null : <RichCell spec={specOf(col)} value={raw} compact />;
}

/** 卡片上显示的属性：视图选定的字段，未选定时取前 4 个非标题字段；空值不显示 */
function cardProps<R>(p: LayoutProps<R>, row: R, skip: readonly string[]) {
  const omit = new Set([p.primaryKey, ...skip]);
  const byKey = new Map(p.cols.map((c) => [c.key, c]));
  const picked = p.view.card_fields?.length
    ? p.view.card_fields.flatMap((k) => { const c = byKey.get(k); return c ? [c] : []; })
    : p.cols.filter((c) => !omit.has(c.key)).slice(0, 4);
  return picked.flatMap((col) => {
    if (omit.has(col.key)) return [];
    const node = cellOf(p, row, col);
    return node === null || node === false || node === "" ? [] : [{ col, node }];
  });
}

const groupColOf = (cols: readonly PluginCol[], groupBy: string | null | undefined) =>
  cols.find((c) => c.kind === "enum" && c.key === groupBy) ?? cols.find((c) => c.kind === "enum");

const noteText = (body: string) =>
  body
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

const openOnKey = (open: () => void) => (e: KeyboardEvent<HTMLElement>) => {
  if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
  e.preventDefault();
  open();
};

function Frame({ embedded, density, children }: { embedded?: boolean; density?: string; children: ReactNode }) {
  return (
    <div data-density={density ?? "normal"} className={cx("flex min-h-0 min-w-0 flex-col", !embedded && "h-full overflow-auto px-5 pb-6 pt-4 sm:px-8")}>
      {children}
    </div>
  );
}

function LayoutEmpty({ icon: Icon, title }: { icon: LucideIcon; title: string }) {
  return (
    <div className="flex min-h-[220px] flex-col items-center justify-center gap-2 text-[13px] text-muted">
      <Icon aria-hidden className="h-5 w-5 text-faint" />
      {title}
    </div>
  );
}

/** 拖动卡片改写某一列：先在本地移过去，保存结束后以数据为准（失败由调用方提示） */
function useDragMove<R>(p: LayoutProps<R>, col: PluginCol | undefined) {
  const [pending, setPending] = useState<Record<string, unknown>>({});
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);

  const valueOf = (row: R): unknown => {
    const k = p.rowKey(row);
    return k in pending ? pending[k] : col ? p.getRaw(row, col.key) : undefined;
  };
  const canMove = (row: R) => !!col && !!p.onSaveCell && (!p.canEditCell || p.canEditCell(row, col));

  const move = (next: unknown) => {
    const key = drag;
    setDrag(null);
    setOver(null);
    if (key === null || !col || !p.onSaveCell) return;
    const row = p.rows.find((r) => p.rowKey(r) === key);
    if (!row || !canMove(row) || sameValue(valueOf(row), next)) return;
    const original = p.getRaw(row, col.key);
    setPending((s) => ({ ...s, [key]: next }));
    void p.onSaveCell(row, col, next, original)
      .catch(() => undefined)
      .finally(() => setPending((s) => {
        const rest = { ...s };
        delete rest[key];
        return rest;
      }));
  };

  const dragProps = (row: R) => {
    if (!canMove(row)) return {};
    const k = p.rowKey(row);
    return {
      draggable: true,
      "data-dragging": drag === k || undefined,
      onDragStart: (e: DragEvent<HTMLElement>) => {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", k);
        setDrag(k);
      },
      onDragEnd: () => { setDrag(null); setOver(null); },
    };
  };

  const dropProps = (target: string, next: unknown) => ({
    "data-over": (drag !== null && over === target) || undefined,
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (drag === null) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (over !== target) setOver(target);
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver((o) => (o === target ? null : o));
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      e.preventDefault();
      move(next);
    },
  });

  return { valueOf, dragProps, dropProps };
}

// ---------------------------------------------------------------- 看板

const NONE = "\u0000none";

export function BoardLayout<R>(p: LayoutProps<R>) {
  const { rows, cols, view, updateView, rowKey, getBody, onOpenRow, onQuickAdd, embedded } = p;
  const groupCol = groupColOf(cols, view.group_by);
  const { valueOf, dragProps, dropProps } = useDragMove(p, groupCol);
  const enumCols = cols.filter((c) => c.kind === "enum");

  if (!groupCol) return <Frame embedded={embedded}><LayoutEmpty icon={Columns3} title="没有可用于分组的单选字段" /></Frame>;
  const spec = specOf(groupCol);

  const buckets = new Map<string, R[]>();
  for (const o of groupCol.options ?? spec.options ?? []) buckets.set(o, []);
  const unset: R[] = [];
  for (const row of rows) {
    const v = valueOf(row);
    if (isEmptyValue(v)) { unset.push(row); continue; }
    const k = String(v);
    const list = buckets.get(k);
    if (list) list.push(row);
    else buckets.set(k, [row]);
  }
  const lanes: [string, R[]][] = [...(unset.length ? [[NONE, unset] as [string, R[]]] : []), ...buckets];
  const dense = view.density === "compact";

  return (
    <Frame embedded={embedded} density={view.density}>
      {enumCols.length > 1 && (
        <div className="tp-toolbar">
          <span className="text-2xs text-faint">分组</span>
          <Select variant="compact" aria-label="分组字段" value={groupCol.key}
            options={enumCols.map((c) => ({ value: c.key, label: c.label }))}
            onChange={(v) => updateView({ group_by: v })} />
        </div>
      )}
      <div className="tp-board">
        {lanes.map(([lane, items]) => {
          const name = lane === NONE ? "未填写" : lane;
          const prefill = lane === NONE ? {} : { [groupCol.key]: lane };
          return (
            <section key={lane} aria-label={name} className="tp-lane" {...dropProps(lane, lane === NONE ? null : lane)}>
              <header className="tp-hover flex h-8 items-center gap-2 px-1.5">
                <Pill tone={lane === NONE ? "gray" : optionTone(spec, lane) ?? "gray"}>{name}</Pill>
                <span className="tp-count">{items.length}</span>
                {onQuickAdd && (
                  <button type="button" className="icon-btn tp-reveal ml-auto h-6 w-6" aria-label={`在「${name}」中新建`} onClick={() => onQuickAdd(prefill)}>
                    <Plus aria-hidden className="h-3.5 w-3.5" />
                  </button>
                )}
              </header>
              {items.map((row) => {
                const props = dense ? [] : cardProps(p, row, [groupCol.key]);
                const hasNote = !!getBody?.(row)?.trim();
                return (
                  <div key={rowKey(row)} role="button" tabIndex={0} className="tp-card"
                    onClick={() => onOpenRow?.(row)} onKeyDown={openOnKey(() => onOpenRow?.(row))} {...dragProps(row)}>
                    <div className="flex min-w-0 items-start gap-1.5">
                      <span className="min-w-0 flex-1 break-words text-[13px] font-medium leading-5 text-fg">{titleOf(p, row)}</span>
                      {hasNote && (
                        <span role="img" aria-label="有备注" title="有备注" className="mt-[3px] shrink-0 text-faint">
                          <FileText aria-hidden className="h-3.5 w-3.5" />
                        </span>
                      )}
                    </div>
                    {props.map(({ col, node }) => (
                      <div key={col.key} title={col.label} className="flex min-h-5 min-w-0 items-center text-[12px] text-muted">
                        <span className="sr-only">{col.label}：</span>
                        {node}
                      </div>
                    ))}
                  </div>
                );
              })}
              {onQuickAdd && (
                <button type="button" className="tp-add" onClick={() => onQuickAdd(prefill)}>
                  <Plus aria-hidden className="h-3.5 w-3.5" />新建
                </button>
              )}
            </section>
          );
        })}
      </div>
    </Frame>
  );
}

// ---------------------------------------------------------------- 画廊

export function GalleryLayout<R>(p: LayoutProps<R>) {
  const { rows, cols, view, rowKey, getBody, onOpenRow, onQuickAdd, embedded } = p;
  const statusCol = groupColOf(cols, view.group_by);
  const noteLines = view.density === "compact" ? 0 : view.density === "tall" ? 4 : 2;

  return (
    <Frame embedded={embedded} density={view.density}>
      <div className="tp-gallery">
        {rows.map((row) => {
          const status = statusCol ? cellOf(p, row, statusCol) : null;
          const note = noteLines ? noteText(getBody?.(row) ?? "") : "";
          const props = cardProps(p, row, statusCol ? [statusCol.key] : []);
          return (
            <div key={rowKey(row)} role="button" tabIndex={0} className="tp-gcard"
              onClick={() => onOpenRow?.(row)} onKeyDown={openOnKey(() => onOpenRow?.(row))}>
              <div className="flex min-w-0 flex-col gap-1.5 px-3.5 pb-3 pt-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-[14px] font-medium leading-5 text-fg">{titleOf(p, row)}</span>
                  {status !== null && <span className="flex max-w-[45%] shrink-0">{status}</span>}
                </div>
                {note && (
                  <p className={cx("break-words text-[12px] leading-[18px] text-muted", noteLines === 4 ? "line-clamp-4" : "line-clamp-2")}>{note}</p>
                )}
              </div>
              {props.length > 0 && (
                <dl className="mt-auto grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-t border-line px-3.5 py-2.5">
                  {props.map(({ col, node }) => (
                    <div key={col.key} className="contents">
                      <dt className="max-w-[96px] truncate text-[12px] leading-5 text-faint">{col.label}</dt>
                      <dd className="flex min-h-5 min-w-0 items-center text-[12px] text-fg">{node}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          );
        })}
        {onQuickAdd && (
          <button type="button" className="tp-gcard-add" onClick={() => onQuickAdd()}>
            <Plus aria-hidden className="h-4 w-4" />新增记录
          </button>
        )}
      </div>
    </Frame>
  );
}

// ---------------------------------------------------------------- 日历

const WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const CHIP_LIMIT = 3;

/** 当月所在的整周（周一开头） */
function monthGrid(month: Date): Date[] {
  const y = month.getFullYear(), m = month.getMonth();
  const lead = (new Date(y, m, 1).getDay() + 6) % 7;
  const total = Math.ceil((lead + new Date(y, m + 1, 0).getDate()) / 7) * 7;
  return Array.from({ length: total }, (_, i) => new Date(y, m, 1 - lead + i));
}

export function CalendarLayout<R>(p: LayoutProps<R>) {
  const { rows, cols, view, updateView, rowKey, onOpenRow, onQuickAdd, embedded } = p;
  const dateCols = cols.filter((c) => c.kind === "date");
  const dateCol = dateCols.find((c) => c.key === view.date_field) ?? dateCols[0];
  const { valueOf, dragProps, dropProps } = useDragMove(p, dateCol);
  const [month, setMonth] = useState(() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); });
  const [expanded, setExpanded] = useState<string | null>(null);
  const [trayOpen, setTrayOpen] = useState(true);

  if (!dateCol) return <Frame embedded={embedded}><LayoutEmpty icon={CalendarDays} title="没有日期字段" /></Frame>;

  const byDay = new Map<string, R[]>();
  const unscheduled: R[] = [];
  for (const row of rows) {
    const key = dayKey(valueOf(row));
    if (!key) { unscheduled.push(row); continue; }
    const list = byDay.get(key);
    if (list) list.push(row);
    else byDay.set(key, [row]);
  }
  const today = ymd(new Date());
  const shift = (n: number) => setMonth((m) => new Date(m.getFullYear(), m.getMonth() + n, 1));

  const chip = (row: R) => {
    const label = titleOf(p, row);
    return (
      <button key={rowKey(row)} type="button" title={label} className="tp-chip" onClick={() => onOpenRow?.(row)} {...dragProps(row)}>
        <span className="truncate">{label}</span>
      </button>
    );
  };

  return (
    <Frame embedded={embedded} density={view.density}>
      <div className="tp-toolbar">
        <h3 className="text-[15px] font-medium tabular-nums text-fg">{month.getFullYear()}年 {month.getMonth() + 1}月</h3>
        <div className="ml-auto flex items-center gap-1">
          {dateCols.length > 1 && (
            <Select variant="compact" aria-label="日期字段" value={dateCol.key} className="mr-1"
              options={dateCols.map((c) => ({ value: c.key, label: c.label }))}
              onChange={(v) => updateView({ date_field: v })} />
          )}
          <button type="button" className="icon-btn h-7 w-7" aria-label="上个月" onClick={() => shift(-1)}>
            <ChevronLeft aria-hidden className="h-4 w-4" />
          </button>
          <button type="button" className="btn-ghost h-7 px-2" onClick={() => { const d = new Date(); setMonth(new Date(d.getFullYear(), d.getMonth(), 1)); }}>
            今天
          </button>
          <button type="button" className="icon-btn h-7 w-7" aria-label="下个月" onClick={() => shift(1)}>
            <ChevronRight aria-hidden className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="overflow-x-auto pb-1">
        <div className="tp-cal" role="grid" aria-label={`${month.getFullYear()}年${month.getMonth() + 1}月`}>
          {WEEKDAYS.map((w) => <div key={w} role="columnheader" className="tp-cal-dow">{w}</div>)}
          {monthGrid(month).map((d) => {
            const key = ymd(d);
            const items = byDay.get(key) ?? [];
            const open = expanded === key;
            const shown = open ? items : items.slice(0, CHIP_LIMIT);
            const label = `${d.getMonth() + 1}月${d.getDate()}日`;
            return (
              <div key={key} role="gridcell" aria-label={label} className="tp-cal-cell tp-hover"
                data-out={d.getMonth() !== month.getMonth() || undefined} {...dropProps(key, key)}>
                <div className="flex h-6 items-center">
                  {onQuickAdd && (
                    <button type="button" className="icon-btn tp-reveal h-6 w-6" aria-label={`在${label}新建`}
                      onClick={() => onQuickAdd({ [dateCol.key]: key })}>
                      <Plus aria-hidden className="h-3.5 w-3.5" />
                    </button>
                  )}
                  <span className="tp-cal-day" data-today={key === today || undefined}>{d.getDate() === 1 ? label : d.getDate()}</span>
                </div>
                <div className="flex min-w-0 flex-col gap-0.5">
                  {shown.map(chip)}
                  {items.length > CHIP_LIMIT && (
                    <button type="button" className="text-action h-5 self-start tabular-nums" onClick={() => setExpanded(open ? null : key)}>
                      {open ? "收起" : `还有 ${items.length - CHIP_LIMIT} 项`}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {unscheduled.length > 0 && (
        <section className="mt-3 rounded-lg border border-line">
          <button type="button" aria-expanded={trayOpen} onClick={() => setTrayOpen((o) => !o)}
            className="flex h-9 w-full items-center gap-1.5 px-2.5 text-[13px] text-muted transition-colors hover:text-fg">
            <ChevronRight aria-hidden className={cx("h-3.5 w-3.5 transition-transform duration-100", trayOpen && "rotate-90")} />
            未安排日期
            <span className="tp-count">{unscheduled.length}</span>
          </button>
          {trayOpen && (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-1.5 border-t border-line p-2">
              {unscheduled.map(chip)}
            </div>
          )}
        </section>
      )}
    </Frame>
  );
}

// ---------------------------------------------------------------- 详情抽屉

const KIND_ICON: Record<FieldKind, LucideIcon> = {
  string: Type, number: Hash, int: Hash, enum: CircleDot, multi: Tags, tags: Tags, date: Calendar, bool: SquareCheck,
};
const COL_KIND_ICON: Record<ColKind, LucideIcon> = {
  text: Type, number: Hash, date: Calendar, enum: CircleDot, list: Tags, bool: SquareCheck,
};
const FORMAT_ICON: Partial<Record<FieldFormat, LucideIcon>> = {
  currency: Coins, percent: Percent, progress: Percent, rating: Star, url: Link2, phone: Phone, email: Mail,
};
export const fieldIcon = (f: FieldSpec): LucideIcon => (f.format && FORMAT_ICON[f.format]) || KIND_ICON[fieldKind(f)];
export const colIcon = (col: PluginCol): LucideIcon => (col.spec ? fieldIcon(col.spec) : COL_KIND_ICON[col.kind]);
/** 选完即存的字段；文本、数字、日期在离开输入框时保存 */
const INSTANT = new Set<FieldKind>(["enum", "bool", "multi", "tags"]);

function useAutosize(ref: RefObject<HTMLTextAreaElement | null>, deps: readonly unknown[]) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, deps);
}

function unitOf(spec: FieldSpec): string {
  if (spec.type !== "int" && spec.type !== "number") return "";
  if (spec.format === "currency") return spec.unit || "¥";
  if (spec.format === "percent" || spec.format === "progress") return "%";
  return spec.format === "rating" ? "/ 5" : spec.unit ?? "";
}

function PeekTitle({ spec, value, disabled, onCommit }: {
  spec: FieldSpec; value: unknown; disabled: boolean; onCommit: (next: unknown, original: unknown) => Promise<void>;
}) {
  const original = isEmptyValue(value) ? "" : String(value);
  const [draft, setDraft] = useState(original);
  const editing = useRef(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (!editing.current) setDraft(original); }, [original]);
  useAutosize(ref, [draft]);

  const commit = () => {
    editing.current = false;
    const next = draft.replace(/\s+/g, " ").trim();
    if (next === original.trim() || (!next && spec.required)) { setDraft(original); return; }
    onCommit(next || null, value).catch(() => setDraft(original));
  };
  return (
    <textarea ref={ref} rows={1} value={draft} disabled={disabled} aria-label={spec.label} placeholder="未命名"
      className="tp-peek-title"
      onFocus={() => { editing.current = true; }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.blur(); }
      }} />
  );
}

function PeekField({ spec, value, editable, onPatch }: {
  spec: FieldSpec; value: unknown; editable: boolean; onPatch: (next: unknown, original: unknown) => Promise<void>;
}) {
  const [draft, setDraft] = useState<unknown>(value);
  const editing = useRef(false);
  const signature = JSON.stringify(value ?? null);
  useEffect(() => { if (!editing.current) setDraft(value); }, [signature]);
  const instant = INSTANT.has(fieldKind(spec));

  const commit = (next: unknown) => {
    if (sameValue(next, value)) return;
    onPatch(next, value).catch(() => setDraft(value));
  };

  if (!editable) {
    return (
      <div className="flex min-h-[34px] min-w-0 items-center px-2 py-1.5 text-[13px] text-fg">
        {isEmptyValue(value) ? <span className="text-faint">空</span> : <RichCell spec={spec} value={value} />}
      </div>
    );
  }
  const href = linkHref(spec.format, typeof draft === "string" ? draft : "");
  const unit = unitOf(spec);
  return (
    <div className="tp-peek-field"
      onFocus={() => { editing.current = true; }}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        editing.current = false;
        if (!instant) commit(draft);
      }}>
      <div className="min-w-0 flex-1">
        <FieldInput spec={spec} value={draft} onChange={(v) => { setDraft(v); if (instant) commit(v); }} />
      </div>
      {unit && <span className="shrink-0 pr-1 text-2xs tabular-nums text-faint">{unit}</span>}
      {href && (
        <a href={href} className="icon-btn h-7 w-7 shrink-0" aria-label={spec.format === "url" ? "打开链接" : spec.format === "email" ? "发送邮件" : "拨打电话"}
          {...(spec.format === "url" ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
          {spec.format === "url" ? <ExternalLink aria-hidden className="h-3.5 w-3.5" />
            : spec.format === "email" ? <Mail aria-hidden className="h-3.5 w-3.5" />
            : <Phone aria-hidden className="h-3.5 w-3.5" />}
        </a>
      )}
    </div>
  );
}

function PeekBody({ body, canWrite, device, onSave }: { body: string; canWrite: boolean; device?: DeviceKey; onSave: (next: string) => Promise<void> }) {
  const [mode, setMode] = useState<"edit" | "preview">(() => (canWrite && !body.trim() ? "edit" : "preview"));
  const [draft, setDraft] = useState(body);
  const [saving, setSaving] = useState(false);
  const editing = useRef(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (!editing.current) setDraft(body); }, [body]);
  useAutosize(ref, [draft, mode]);

  const save = () => {
    editing.current = false;
    if (draft === body) return;
    setSaving(true);
    onSave(draft).catch(() => undefined).finally(() => setSaving(false));
  };
  const editable = canWrite && mode === "edit";

  return (
    <section aria-label="备注">
      <div className="mb-2 flex h-7 items-center gap-2">
        <span className="text-[13px] font-medium text-muted">备注</span>
        {saving && <span className="text-2xs text-faint">保存中…</span>}
        {canWrite && (
          <div className="seg ml-auto">
            <button type="button" aria-pressed={mode === "edit"} className={cx("seg-item", mode === "edit" && "seg-on")} onClick={() => setMode("edit")}>编辑</button>
            <button type="button" aria-pressed={mode === "preview"} className={cx("seg-item", mode === "preview" && "seg-on")} onClick={() => setMode("preview")}>预览</button>
          </div>
        )}
      </div>
      {editable ? (
        <textarea ref={ref} value={draft} aria-label="备注" placeholder="支持 Markdown" className="tp-peek-body"
          onFocus={() => { editing.current = true; }}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={save} />
      ) : draft.trim() ? (
        <Markdown text={draft} device={device} className="text-[14px] leading-6" />
      ) : canWrite ? (
        <button type="button" className="text-[13px] text-faint hover:text-muted" onClick={() => setMode("edit")}>空</button>
      ) : (
        <span className="text-[13px] text-faint">空</span>
      )}
    </section>
  );
}

export function SidePeekDrawer({ tableTitle, fields, values, body, canWrite, device, onClose, onPatchField, onSaveBody, onDelete, onDuplicate, onPrev, onNext, positionText }: {
  tableTitle: string;
  fields: FieldSpec[];
  values: Record<string, unknown>;
  body: string;
  canWrite: boolean;
  device?: DeviceKey;
  onClose: () => void;
  onPatchField: (spec: FieldSpec, nextValue: unknown, originalValue: unknown) => Promise<void>;
  onSaveBody: (nextBody: string) => Promise<void>;
  onDelete?: () => void;
  onDuplicate?: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  positionText?: string;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const panel = panelRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel?.focus({ preventScroll: true });
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.defaultPrevented || !panel) return;
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (dialogs[dialogs.length - 1] !== panel) return;
      const active = document.activeElement;
      if (active?.closest('[role="menu"], [role="listbox"]')) return;
      e.preventDefault();
      // 先让正在编辑的输入框失焦保存，再按一次关闭
      if (active instanceof HTMLElement && panel.contains(active) && active.matches("input, textarea")) { active.blur(); panel.focus({ preventScroll: true }); return; }
      closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const visible = fields.filter((f) => !f.hidden);
  const titleSpec = visible.find((f) => f.name === "name" && f.type === "string") ?? visible.find((f) => f.type === "string");
  const rest = visible.filter((f) => f !== titleSpec);
  const titleText = titleSpec && !isEmptyValue(values[titleSpec.name]) ? String(values[titleSpec.name]) : "";

  if (typeof document === "undefined") return null;
  return createPortal(
    <>
      <div className="tp-peek-backdrop" aria-hidden onMouseDown={onClose} />
      <div ref={panelRef} role="dialog" aria-modal="true" aria-label={titleText || tableTitle} tabIndex={-1} className="tp-peek">
        <header className="flex h-11 shrink-0 items-center gap-1 px-2">
          <button type="button" className="icon-btn" aria-label="关闭" title="关闭（Esc）" onClick={onClose}>
            <ChevronsRight aria-hidden className="h-4 w-4" />
          </button>
          {(onPrev || onNext) && (
            <div className="flex items-center gap-0.5 border-l border-line pl-1">
              <button type="button" className="icon-btn h-7 w-7" aria-label="上一条" title="上一条" disabled={!onPrev} onClick={onPrev}>
                <ChevronUp aria-hidden className="h-4 w-4" />
              </button>
              <button type="button" className="icon-btn h-7 w-7" aria-label="下一条" title="下一条" disabled={!onNext} onClick={onNext}>
                <ChevronDown aria-hidden className="h-4 w-4" />
              </button>
              {positionText && <span className="px-1 text-2xs tabular-nums text-faint">{positionText}</span>}
            </div>
          )}
          <span className="min-w-0 flex-1 truncate pl-1 text-[13px] text-muted">{tableTitle}</span>
          {onDuplicate && canWrite && (
            <button type="button" className="icon-btn" aria-label="复制记录" title="复制记录" onClick={onDuplicate}>
              <Copy aria-hidden className="h-4 w-4" />
            </button>
          )}
          {onDelete && canWrite && (
            <button type="button" className="icon-btn hover:text-danger" aria-label="删除" title="删除" onClick={onDelete}>
              <Trash2 aria-hidden className="h-4 w-4" />
            </button>
          )}
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="mx-auto w-full max-w-[640px] px-5 pb-16 pt-6 sm:px-10">
            {titleSpec && (
              <PeekTitle spec={titleSpec} value={values[titleSpec.name]} disabled={!canWrite || !titleSpec.editable}
                onCommit={(next, original) => onPatchField(titleSpec, next, original)} />
            )}
            {rest.length > 0 && (
              <dl className="mt-5 flex flex-col gap-px">
                {rest.map((f) => {
                  const Icon = fieldIcon(f);
                  return (
                    <div key={f.name} className="tp-peek-row">
                      <dt className="tp-peek-label">
                        <Icon aria-hidden className="h-3.5 w-3.5 shrink-0 text-faint" />
                        <span className="truncate">{f.label}</span>
                      </dt>
                      <dd className="min-w-0">
                        <PeekField spec={f} value={values[f.name]} editable={canWrite && f.editable}
                          onPatch={(next, original) => onPatchField(f, next, original)} />
                      </dd>
                    </div>
                  );
                })}
              </dl>
            )}
            <div className="my-6 border-t border-line" />
            <PeekBody body={body} canWrite={canWrite} device={device} onSave={onSaveBody} />
          </div>
        </div>
      </div>
    </>,
    document.body,
  );
}
