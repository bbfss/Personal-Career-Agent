// 表格视图的纯逻辑：按列类型筛选（含相对日期）、排序、CSV 导入导出，以及视图的保存格式。与界面无关，便于测试。
import { isEmptyValue } from "./workspace";
import type { FieldSpec } from "./types";

export type ColKind = "text" | "number" | "date" | "enum" | "list" | "bool";
export type TableLayoutId = "table" | "board" | "gallery" | "calendar";
export type TableDensity = "compact" | "normal" | "tall";
export type AggregationId = "count" | "filled" | "empty" | "sum" | "avg" | "min" | "max";
export type FieldFormat = "plain" | "currency" | "percent" | "progress" | "rating" | "url" | "phone" | "email";
export type Op =
  | "contains" | "not_contains" | "eq" | "neq" | "gt" | "gte" | "lt" | "lte"
  | "before" | "after" | "any" | "none" | "empty" | "not_empty" | "yes" | "no";

export const OPS: Record<ColKind, Op[]> = {
  text: ["contains", "not_contains", "eq", "neq", "empty", "not_empty"],
  number: ["eq", "neq", "gt", "gte", "lt", "lte", "empty", "not_empty"],
  date: ["eq", "before", "after", "lte", "gte", "empty", "not_empty"],
  enum: ["any", "none", "empty", "not_empty"],
  list: ["any", "none", "empty", "not_empty"],
  bool: ["yes", "no", "empty"],
};
export const OP_LABEL: Record<Op, string> = {
  contains: "包含", not_contains: "不包含", eq: "等于", neq: "不等于", gt: ">", gte: "≥", lt: "<", lte: "≤",
  before: "早于", after: "晚于", any: "是", none: "不是", empty: "为空", not_empty: "不为空", yes: "是", no: "否",
};
export const opLabel = (kind: ColKind, op: Op): string => {
  if (kind === "date") {
    if (op === "gte") return "不早于";
    if (op === "lte") return "不晚于";
  }
  return OP_LABEL[op];
};
export const needsValue = (op: Op) => !["empty", "not_empty", "yes", "no"].includes(op);

export type DatePresetId = "@today" | "@yesterday" | "@tomorrow" | "@past_7d" | "@next_7d" | "@this_week" | "@this_month" | "@overdue";
export const DATE_PRESETS: readonly { value: DatePresetId; label: string }[] = [
  { value: "@today", label: "今天" },
  { value: "@tomorrow", label: "明天" },
  { value: "@yesterday", label: "昨天" },
  { value: "@past_7d", label: "近 7 天" },
  { value: "@next_7d", label: "未来 7 天" },
  { value: "@this_week", label: "本周" },
  { value: "@this_month", label: "本月" },
  { value: "@overdue", label: "已过期" },
];
const DATE_PRESET_MAP = new Map<string, string>(DATE_PRESETS.map((p) => [p.value, p.label]));
export const isDatePreset = (v: string): v is DatePresetId => DATE_PRESET_MAP.has(v);
export const datePresetLabel = (v: string): string | undefined => DATE_PRESET_MAP.get(v);

export interface Cond { id: string; key: string; op: Op; value: string | string[] }
export interface SortRule { key: string; dir: "asc" | "desc" }
export interface TableView {
  id: string;
  name: string;
  layout?: TableLayoutId;
  group_by?: string | null;
  date_field?: string | null;
  card_fields?: string[];
  density?: TableDensity;
  aggregations?: Record<string, AggregationId>;
  conds: Cond[];
  match: "and" | "or";
  sorts: SortRule[];
  /** 隐藏的列；新加的列默认显示 */
  hidden: string[];
  /** 列顺序；没列出的列排在后面 */
  order: string[];
  widths: Record<string, number>;
}
export const DEFAULT_VIEW_ID = "default";
export const blankView = (id = DEFAULT_VIEW_ID, name = "默认视图"): TableView =>
  ({ id, name, conds: [], match: "and", sorts: [], hidden: [], order: [], widths: {} });

const dateOf = (v: unknown): number => {
  if (typeof v === "number") return v;
  // 只有日期的值按本地时区的当天零点算，避免跨时区差一天
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v).trim());
  if (d) return new Date(+d[1], +d[2] - 1, +d[3]).getTime();
  const t = Date.parse(String(v));
  return Number.isNaN(t) ? NaN : t;
};
const localDayIndex = (t: number) => Math.floor((t - new Date(t).getTimezoneOffset() * 60000) / 86400000);
const numberOf = (v: unknown): number => (typeof v === "number" ? v : Number(String(v).replace(/,/g, "")));
const listOf = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : isEmptyValue(v) ? [] : [String(v)]);
const textOf = (v: unknown): string => (Array.isArray(v) ? v.join("、") : isEmptyValue(v) ? "" : String(v));

function matchDatePreset(day: number, preset: DatePresetId, now: Date): boolean {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const todayIdx = localDayIndex(today.getTime());
  switch (preset) {
    case "@today": return day === todayIdx;
    case "@yesterday": return day === todayIdx - 1;
    case "@tomorrow": return day === todayIdx + 1;
    case "@past_7d": return day >= todayIdx - 6 && day <= todayIdx;
    case "@next_7d": return day >= todayIdx && day <= todayIdx + 6;
    case "@overdue": return day < todayIdx;
    case "@this_week": {
      const offset = (today.getDay() + 6) % 7; // 周一为一周起点
      const start = todayIdx - offset;
      return day >= start && day <= start + 6;
    }
    case "@this_month": {
      const start = localDayIndex(new Date(today.getFullYear(), today.getMonth(), 1).getTime());
      const end = localDayIndex(new Date(today.getFullYear(), today.getMonth() + 1, 0).getTime());
      return day >= start && day <= end;
    }
  }
}

/** 一个条件是否成立。值未填完整的条件不参与筛选 */
export function matchCond(cond: Cond, raw: unknown, kind: ColKind, now: Date = new Date()): boolean {
  const empty = isEmptyValue(raw) || (Array.isArray(raw) && raw.length === 0);
  if (cond.op === "empty") return empty;
  if (cond.op === "not_empty") return !empty;
  if (cond.op === "yes") return raw === true || raw === "true";
  if (cond.op === "no") return raw === false || raw === "false";
  const value = cond.value;
  if (Array.isArray(value) ? !value.length : !String(value).trim()) return true;
  if (cond.op === "any" || cond.op === "none") {
    const wanted = new Set(Array.isArray(value) ? value : [value]);
    const hit = listOf(raw).some((v) => wanted.has(v));
    return cond.op === "any" ? hit : !hit;
  }
  const one = String(Array.isArray(value) ? value[0] : value).trim();
  if (kind === "date" && isDatePreset(one)) {
    const a = dateOf(raw);
    if (empty || Number.isNaN(a)) return cond.op === "neq";
    const matched = matchDatePreset(localDayIndex(a), one, now);
    return cond.op === "neq" ? !matched : matched;
  }
  if (kind === "number" || kind === "date") {
    const a = kind === "date" ? dateOf(raw) : numberOf(raw), b = kind === "date" ? dateOf(one) : numberOf(one);
    if (empty || Number.isNaN(a) || Number.isNaN(b)) return cond.op === "neq";
    // 日期按天比较：「等于 12月1日」包含当天任意时刻
    const x = kind === "date" ? localDayIndex(a) : a;
    const y = kind === "date" ? localDayIndex(b) : b;
    switch (cond.op) {
      case "eq": return x === y;
      case "neq": return x !== y;
      case "gt": case "after": return x > y;
      case "gte": return x >= y;
      case "lt": case "before": return x < y;
      case "lte": return x <= y;
      default: return true;
    }
  }
  const text = textOf(raw).toLowerCase(), q = one.toLowerCase();
  switch (cond.op) {
    case "contains": return text.includes(q);
    case "not_contains": return !text.includes(q);
    case "eq": return text === q;
    case "neq": return text !== q;
    default: return true;
  }
}

/** 值还没填的条件不参与筛选（否则「满足任一」时会让所有条目通过） */
export const isComplete = (c: Cond) => !needsValue(c.op) || (Array.isArray(c.value) ? c.value.length > 0 : !!String(c.value).trim());

export function matchAll(conds: readonly Cond[], match: "and" | "or", valueOf: (key: string) => { raw: unknown; kind: ColKind } | null, now?: Date): boolean {
  const live = conds.filter(isComplete).flatMap((c) => {
    const cell = valueOf(c.key);
    return cell ? [matchCond(c, cell.raw, cell.kind, now)] : [];
  });
  if (!live.length) return true;
  return match === "and" ? live.every(Boolean) : live.some(Boolean);
}

/** 按列类型比较；空值无论升降序都排在最后 */
export function compareCells(a: unknown, b: unknown, kind: ColKind, dir: "asc" | "desc", options?: readonly string[]): number {
  const ea = isEmptyValue(a) || (Array.isArray(a) && !a.length), eb = isEmptyValue(b) || (Array.isArray(b) && !b.length);
  if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1;
  let r: number;
  if (kind === "number" || kind === "date") {
    const x = kind === "date" ? dateOf(a) : numberOf(a), y = kind === "date" ? dateOf(b) : numberOf(b);
    r = (Number.isNaN(x) ? Infinity : x) - (Number.isNaN(y) ? Infinity : y);
    if (Number.isNaN(r)) r = 0;
  } else if (kind === "bool") {
    r = Number(a === true || a === "true") - Number(b === true || b === "true");
  } else if (kind === "enum" && options?.length) {
    const ia = options.indexOf(String(a)), ib = options.indexOf(String(b));
    r = (ia < 0 ? options.length : ia) - (ib < 0 ? options.length : ib) || textOf(a).localeCompare(textOf(b), "zh");
  } else {
    r = textOf(a).localeCompare(textOf(b), "zh");
  }
  return dir === "asc" ? r : -r;
}

export function sortRows<T>(rows: readonly T[], sorts: readonly SortRule[], cell: (row: T, key: string) => { raw: unknown; kind: ColKind; options?: readonly string[] } | null): T[] {
  if (!sorts.length) return [...rows];
  return rows.map((row, i) => ({ row, i })).sort((x, y) => {
    for (const s of sorts) {
      const a = cell(x.row, s.key), b = cell(y.row, s.key);
      if (!a || !b) continue;
      const r = compareCells(a.raw, b.raw, a.kind, s.dir, a.options);
      if (r) return r;
    }
    return x.i - y.i;
  }).map((x) => x.row);
}

/** Excel 能直接打开的 CSV：UTF-8 BOM、CRLF 换行，含逗号、引号、换行的单元格加引号 */
export function toCsv(rows: readonly (readonly string[])[]): string {
  const cell = (v: string) => (/[",\r\n]/.test(v) || /^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  // 以 = + - @ 开头的内容在表格软件里会被当成公式，前面加单引号按文本显示
  const safe = (v: string) => (/^[\s]*[=+\-@]/.test(v) || /^[\t\r\n]/.test(v) ? `'${v}` : v);
  return "﻿" + rows.map((r) => r.map((v) => cell(safe(v))).join(",")).join("\r\n") + "\r\n";
}

/** 解析 CSV 或从表格软件直接复制的 TSV（兼容 UTF-8 BOM、引号内逗号与换行） */
export function parseCsv(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, "");
  if (!text.trim()) return [];
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const tabs = (firstLine.match(/\t/g) ?? []).length;
  const commas = (firstLine.match(/,/g) ?? []).length;
  const sep = tabs > commas ? "\t" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"' && !field) {
      inQuotes = true;
    } else if (ch === sep) {
      row.push(field.trim());
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field.trim());
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell !== "")) rows.push(row);
  return rows;
}

/** 把 CSV 文本单元格按目标字段类型规范化为合法值，无法识别时返回 undefined 留空 */
export function coerceCsvCell(spec: Pick<FieldSpec, "type" | "options">, raw: string): unknown {
  const text = raw.trim();
  if (!text) return undefined;
  switch (spec.type) {
    case "number":
    case "int": {
      const cleaned = text.replace(/[¥￥$,，%\s]/g, "");
      const n = Number(cleaned);
      if (!Number.isFinite(n)) return undefined;
      return spec.type === "int" ? Math.round(n) : n;
    }
    case "bool": {
      const low = text.toLowerCase();
      if (["true", "1", "yes", "y", "是", "对", "√", "✓"].includes(low)) return true;
      if (["false", "0", "no", "n", "否", "错", "×"].includes(low)) return false;
      return undefined;
    }
    case "date": {
      const m = /^(\d{4})[./年-](\d{1,2})[./月-](\d{1,2})日?/.exec(text);
      if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
      const d = new Date(text);
      if (!Number.isNaN(d.getTime())) {
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      }
      return undefined;
    }
    case "enum": {
      if (!spec.options?.length) return text;
      return spec.options.includes(text) ? text : undefined;
    }
    case "list": {
      const items = [...new Set(text.split(/[,，、;/；|]/).map((s) => s.trim()).filter(Boolean))];
      if (!items.length) return undefined;
      return spec.options?.length ? items.filter((x) => spec.options!.includes(x)) : items;
    }
    default:
      return text;
  }
}

/** 视图里记的列顺序与当前列合并：已记的按记录排，新列接在后面 */
export function orderColumns<T extends { key: string }>(cols: readonly T[], order: readonly string[]): T[] {
  const at = new Map(order.map((k, i) => [k, i]));
  return cols.map((c, i) => ({ c, i })).sort((a, b) => (at.get(a.c.key) ?? order.length + a.i) - (at.get(b.c.key) ?? order.length + b.i)).map((x) => x.c);
}
