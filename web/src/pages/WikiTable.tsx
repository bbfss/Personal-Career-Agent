// 知识库数据表视图：像表格一样查看、筛选、排序、行内编辑记录，并手动添加/编辑/删除字段
import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import {
  ArrowDown, ArrowUp, Calendar, Check, ChevronLeft, CircleDot, Download, Hash, Network, Pencil, Plus, Search, Settings2,
  SquareCheck, Table2, Tags, Trash2, Type, X,
} from "lucide-react";
import {
  AI_ACCESS_LABEL, ApiError, errCode, errText, fieldKind, formatValue, isEmptyValue, isUnconfirmed, toCsv,
  type ColKind, type DeviceConn, type FieldAiAccess, type FieldSpec, type WikiCategory, type WikiTable, type WikiTableRow, type WikiTableScope,
} from "../core";
import { cx, Empty, FieldInput, Modal, Select, SourceBadge, Spinner, Switch, toast } from "../ui";
import { Field } from "./Inbox";
import { optionTone, Pill } from "./Profile";

const KIND_OF: Record<string, ColKind> = {
  string: "text", int: "number", number: "number", enum: "enum", multi: "list", tags: "list", date: "date", bool: "bool",
};
const KIND_ICON: Record<ColKind, typeof Type> = {
  text: Type, number: Hash, date: Calendar, enum: CircleDot, list: Tags, bool: SquareCheck,
};
const FIELD_TYPE_OPTIONS: { value: FieldSpec["type"]; label: string }[] = [
  { value: "string", label: "单行文本" },
  { value: "number", label: "数字" },
  { value: "int", label: "整数" },
  { value: "date", label: "日期" },
  { value: "bool", label: "是 / 否" },
  { value: "enum", label: "单选" },
  { value: "list", label: "多选 / 标签" },
];
const AI_OPTIONS: { value: FieldAiAccess; label: string }[] = [
  { value: "write", label: AI_ACCESS_LABEL.write },
  { value: "read", label: AI_ACCESS_LABEL.read },
  { value: "none", label: AI_ACCESS_LABEL.none },
];
const SCOPE_OPTIONS: { value: WikiTableScope; label: string }[] = [
  { value: "per_contact", label: "按联系人隔离（登记 / 预约 / 跟进流水）" },
  { value: "shared", label: "全员共享参考（价目 / 目录 / 公开台账）" },
];

function CellView({ spec, value }: { spec: FieldSpec; value: unknown }): ReactNode {
  if (isEmptyValue(value)) return <span className="text-faint">—</span>;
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
    return <span className="flex flex-wrap gap-1">{value.map((v, i) => <span key={i} className="pill pill-gray">{formatValue(spec, v)}</span>)}</span>;
  }
  return <span className="truncate">{formatValue(spec, value)}</span>;
}

export function WikiTablePane({
  conn, tableId, categories, canWrite, onBack, onChanged, onDeleted,
}: {
  conn: DeviceConn;
  tableId: string;
  categories: WikiCategory[];
  canWrite: boolean;
  onBack?: () => void;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const [table, setTable] = useState<WikiTable | null>(null);
  const [gone, setGone] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<{ key: string; dir: "asc" | "desc" } | null>(null);
  const [editingCell, setEditingCell] = useState<{ rowId: string; field: string; value: unknown } | null>(null);
  const [savingCell, setSavingCell] = useState(false);
  const [addingRow, setAddingRow] = useState(false);
  const [fieldDialog, setFieldDialog] = useState<{ mode: "create" } | { mode: "edit"; spec: FieldSpec } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [removingTable, setRemovingTable] = useState(false);
  const [removingRow, setRemovingRow] = useState<WikiTableRow | null>(null);

  const reload = useCallback(() => setTick((n) => n + 1), []);
  const generation = conn.generation;
  const online = conn.status.phase === "online";

  useEffect(() => {
    if (!online) return;
    let alive = true;
    const valid = () => alive && generation === conn.generation;
    conn.client.wikiTable(tableId).then((t) => {
      if (!valid()) return;
      setTable(t);
      setGone(false);
      setErr(null);
    }, (e) => {
      if (!valid()) return;
      if (e instanceof ApiError && e.status === 404) setGone(true);
      else setErr(errText(e));
    });
    return () => { alive = false; };
  }, [conn, generation, online, tableId, tick]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = () => { clearTimeout(timer); timer = setTimeout(reload, 200); };
    const offs = [
      conn.events.onEvent((e) => { if (e.type === "wiki" && (!e.table_id || e.table_id === tableId)) soon(); }),
      conn.events.onReconnect(soon),
    ];
    return () => { clearTimeout(timer); offs.forEach((off) => off()); };
  }, [conn, tableId, reload]);

  const fields = useMemo(() => (table?.fields ?? []).filter((f) => !f.hidden), [table?.fields]);

  const rows = useMemo(() => {
    const list = table?.rows ?? [];
    const needle = q.trim().toLowerCase();
    const filtered = !needle ? list : list.filter((r) =>
      fields.some((f) => {
        const v = r.values?.[f.name];
        if (isEmptyValue(v)) return false;
        const txt = Array.isArray(v) ? v.join(" ") : formatValue(f, v);
        return txt.toLowerCase().includes(needle);
      }),
    );
    if (!sort) return filtered;
    const spec = fields.find((f) => f.name === sort.key);
    const dir = sort.dir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const va = a.values?.[sort.key];
      const vb = b.values?.[sort.key];
      if (isEmptyValue(va) && isEmptyValue(vb)) return 0;
      if (isEmptyValue(va)) return 1;
      if (isEmptyValue(vb)) return -1;
      if (spec && (spec.type === "int" || spec.type === "number")) {
        return (Number(va) - Number(vb)) * dir;
      }
      return String(va).localeCompare(String(vb), "zh-Hans-CN") * dir;
    });
  }, [table?.rows, fields, q, sort]);

  const toggleSort = (key: string) =>
    setSort((cur) => cur?.key === key ? (cur.dir === "asc" ? { key, dir: "desc" } : null) : { key, dir: "asc" });

  const commitCell = async (row: WikiTableRow, spec: FieldSpec, nextVal: unknown) => {
    if (!table || savingCell) return;
    setSavingCell(true);
    try {
      const original = row.values?.[spec.name] ?? null;
      const res = await conn.client.patchWikiTableRow(table.id, row.id, {
        values: { [spec.name]: nextVal },
        expected: { [spec.name]: original },
      });
      setTable((cur) => cur ? {
        ...cur,
        revision: res.revision,
        rows: cur.rows.map((r) => (r.id === row.id ? res.row : r)),
      } : cur);
      setEditingCell(null);
      onChanged();
    } catch (e) {
      if (errCode(e) === "ROW_CONFLICT") {
        reload();
        setEditingCell(null);
        toast("这条记录刚被更新，已刷新最新内容", "error");
      } else {
        toast(errText(e), "error");
      }
    } finally {
      setSavingCell(false);
    }
  };

  const removeRow = async (rowId: string) => {
    if (!table) return;
    try {
      const res = await conn.client.deleteWikiTableRow(table.id, rowId);
      setTable((cur) => cur ? { ...cur, revision: res.revision, rows: cur.rows.filter((r) => r.id !== rowId) } : cur);
      setRemovingRow(null);
      onChanged();
      toast("已删除记录", "ok");
    } catch (e) {
      toast(errText(e), "error");
    }
  };

  const exportCsv = () => {
    if (!table) return;
    const header = fields.map((f) => f.label);
    const body = rows.map((r) => fields.map((f) => {
      const v = r.values?.[f.name];
      return isEmptyValue(v) ? "" : Array.isArray(v) ? v.join("、") : formatValue(f, v);
    }));
    const csv = toCsv([header, ...body]);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${table.title}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="app-drag titlebar-end flex h-12 shrink-0 items-center gap-1.5 border-b border-line px-3 text-[13px] md:px-5">
        <nav aria-label="位置" className="flex min-w-0 flex-1 items-center gap-1.5">
          {onBack && (
            <button type="button" className="btn-ghost shrink-0 px-1.5" onClick={onBack}>
              <ChevronLeft className="h-4 w-4" aria-hidden />目录
            </button>
          )}
          <Table2 className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          <span aria-current="page" className="min-w-0 truncate font-semibold">{table?.title ?? tableId}</span>
          {table && <span className="shrink-0 text-[12px] text-faint tabular-nums">{rows.length} 条</span>}
          {table && <span className="quiet-badge shrink-0">{table.scope === "shared" ? "共享参考" : "按联系人"}</span>}
          {table?.agent_access === false && <span className="quiet-badge shrink-0">仅内部</span>}
        </nav>
        <SourceBadge conn={conn} className="max-w-[24%] shrink-0" />
        {table && !gone && <>
          <button type="button" className="icon-btn shrink-0" aria-label="导出 CSV" title="导出 CSV" onClick={exportCsv}>
            <Download className="h-4 w-4" aria-hidden />
          </button>
          {canWrite && <>
            <button type="button" className="btn-outline shrink-0" onClick={() => setFieldDialog({ mode: "create" })}>
              <Plus className="h-3.5 w-3.5" aria-hidden />添加字段
            </button>
            <button type="button" className="btn-primary shrink-0" onClick={() => setAddingRow(true)}>
              <Plus className="h-3.5 w-3.5" aria-hidden />新增记录
            </button>
            <button type="button" className="icon-btn shrink-0" aria-label="表格设置" title="表格设置" onClick={() => setSettingsOpen(true)}>
              <Settings2 className="h-4 w-4" aria-hidden />
            </button>
            <button type="button" className="icon-btn shrink-0" aria-label="删除数据表" title="删除数据表" onClick={() => setRemovingTable(true)}>
              <Trash2 className="h-4 w-4" aria-hidden />
            </button>
          </>}
        </>}
      </div>

      {table && !gone && (
        <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2 md:px-5">
          <label className="relative block w-full max-w-xs">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden />
            <input
              type="search"
              className="input h-8 border-transparent bg-hover pl-8 pr-7 text-[13px] focus:bg-panel"
              placeholder="筛选记录"
              aria-label="筛选记录"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            {q && (
              <button type="button" className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-faint hover:text-fg" onClick={() => setQ("")} aria-label="清除筛选">
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            )}
          </label>
          {table.description && <span className="hidden min-w-0 truncate text-[12px] text-muted sm:inline">{table.description}</span>}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        {gone ? <Empty icon={<Table2 className="h-8 w-8" />} title="数据表不存在或已删除" />
          : err ? <div className="p-6 text-[13px] text-danger" role="alert">{err} <button type="button" className="btn-outline ml-2" onClick={reload}>重试</button></div>
            : !table ? (online || conn.status.phase === "connecting"
              ? <div className="flex justify-center py-12 text-muted"><Spinner /></div>
              : <Empty icon={<Network className="h-6 w-6" />} title="设备未连接" />)
              : (
                <table className="w-full border-collapse text-left text-[13px]">
                  <thead className="sticky top-0 z-10 bg-panel">
                    <tr className="border-b border-line">
                      {fields.map((spec) => {
                        const Icon = KIND_ICON[KIND_OF[fieldKind(spec)] ?? "text"];
                        const activeSort = sort?.key === spec.name ? sort.dir : null;
                        return (
                          <th key={spec.name} scope="col" className="group/th h-9 whitespace-nowrap border-r border-line/60 px-3 font-medium text-muted">
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-fg"
                                onClick={() => toggleSort(spec.name)}
                              >
                                <Icon className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
                                <span className="truncate">{spec.label}</span>
                                {spec.required && <span className="text-danger">*</span>}
                                {activeSort === "asc" && <ArrowUp className="h-3 w-3 shrink-0 text-primary" aria-hidden />}
                                {activeSort === "desc" && <ArrowDown className="h-3 w-3 shrink-0 text-primary" aria-hidden />}
                              </button>
                              {canWrite && (
                                <button
                                  type="button"
                                  className="rounded p-0.5 text-faint opacity-0 transition-opacity hover:bg-hover hover:text-fg group-hover/th:opacity-100 focus:opacity-100"
                                  aria-label={`编辑字段 ${spec.label}`}
                                  title="编辑字段"
                                  onClick={() => setFieldDialog({ mode: "edit", spec })}
                                >
                                  <Pencil className="h-3 w-3" aria-hidden />
                                </button>
                              )}
                            </div>
                          </th>
                        );
                      })}
                      {canWrite && (
                        <th scope="col" className="h-9 w-10 px-2 text-center font-normal text-faint">
                          <button
                            type="button"
                            className="icon-btn h-6 w-6"
                            aria-label="添加字段"
                            title="添加字段"
                            onClick={() => setFieldDialog({ mode: "create" })}
                          >
                            <Plus className="h-3.5 w-3.5" aria-hidden />
                          </button>
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.length === 0 ? (
                      <tr>
                        <td colSpan={fields.length + (canWrite ? 1 : 0)} className="py-12 text-center text-muted">
                          <div className="flex flex-col items-center gap-2">
                            <span>{q ? "没有匹配的记录" : "暂无记录"}</span>
                            {canWrite && !q && (
                              <button type="button" className="btn-outline" onClick={() => setAddingRow(true)}>
                                <Plus className="h-3.5 w-3.5" aria-hidden />新增记录
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ) : rows.map((row) => (
                      <tr key={row.id} className="group/row border-b border-line/60 hover:bg-hover/50">
                        {fields.map((spec) => {
                          const val = row.values?.[spec.name];
                          const isEditing = editingCell?.rowId === row.id && editingCell.field === spec.name;
                          const cellEditable = canWrite && spec.editable !== false;
                          return (
                            <td key={spec.name} className="h-[38px] max-w-[280px] border-r border-line/40 px-3 align-middle">
                              {isEditing ? (
                                <div
                                  className="flex items-center gap-1"
                                  onKeyDown={(e) => {
                                    if (e.key === "Escape") setEditingCell(null);
                                    if (e.key === "Enter" && spec.type !== "list") {
                                      e.preventDefault();
                                      void commitCell(row, spec, editingCell.value);
                                    }
                                  }}
                                >
                                  <div className="min-w-0 flex-1">
                                    <FieldInput
                                      spec={spec}
                                      value={editingCell.value}
                                      autoFocus
                                      disabled={savingCell}
                                      onChange={(next) => {
                                        setEditingCell({ rowId: row.id, field: spec.name, value: next });
                                        if (spec.type === "bool" || spec.type === "enum") {
                                          void commitCell(row, spec, next);
                                        }
                                      }}
                                    />
                                  </div>
                                  <button
                                    type="button"
                                    className="icon-btn h-6 w-6 shrink-0 text-primary"
                                    aria-label="保存"
                                    disabled={savingCell}
                                    onClick={() => void commitCell(row, spec, editingCell.value)}
                                  >
                                    <Check className="h-3.5 w-3.5" aria-hidden />
                                  </button>
                                  <button
                                    type="button"
                                    className="icon-btn h-6 w-6 shrink-0"
                                    aria-label="取消"
                                    disabled={savingCell}
                                    onClick={() => setEditingCell(null)}
                                  >
                                    <X className="h-3.5 w-3.5" aria-hidden />
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  disabled={!cellEditable}
                                  className={cx("flex h-full w-full items-center text-left", cellEditable && "cursor-pointer")}
                                  onClick={() => cellEditable && setEditingCell({ rowId: row.id, field: spec.name, value: val ?? null })}
                                >
                                  <CellView spec={spec} value={val} />
                                </button>
                              )}
                            </td>
                          );
                        })}
                        {canWrite && (
                          <td className="w-10 px-2 text-center align-middle">
                            <button
                              type="button"
                              className="icon-btn h-6 w-6 text-faint opacity-0 transition-opacity hover:text-danger group-hover/row:opacity-100 focus:opacity-100"
                              aria-label="删除记录"
                              title="删除记录"
                              onClick={() => setRemovingRow(row)}
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden />
                            </button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
      </div>

      {addingRow && table && (
        <AddRowModal
          conn={conn}
          table={table}
          fields={fields}
          onClose={() => setAddingRow(false)}
          onCreated={(row, rev) => {
            setTable((cur) => cur ? { ...cur, revision: rev, rows: [...cur.rows, row] } : cur);
            setAddingRow(false);
            onChanged();
          }}
        />
      )}

      {fieldDialog && table && (
        <TableFieldModal
          conn={conn}
          table={table}
          spec={fieldDialog.mode === "edit" ? fieldDialog.spec : null}
          onClose={() => setFieldDialog(null)}
          onSaved={(next) => {
            setTable(next);
            setFieldDialog(null);
            onChanged();
          }}
          onStale={reload}
        />
      )}

      {settingsOpen && table && (
        <TableSettingsModal
          conn={conn}
          table={table}
          categories={categories}
          onClose={() => setSettingsOpen(false)}
          onSaved={(next) => {
            setTable(next);
            setSettingsOpen(false);
            onChanged();
          }}
          onStale={reload}
        />
      )}

      {removingTable && table && (
        <DeleteTableModal
          conn={conn}
          table={table}
          onClose={() => setRemovingTable(false)}
          onStale={reload}
          onDeleted={() => {
            setRemovingTable(false);
            onDeleted();
          }}
        />
      )}

      {removingRow && (
        <Modal open onClose={() => setRemovingRow(null)} title="删除这条记录？" description="删除后无法撤销。">
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" className="btn-outline" onClick={() => setRemovingRow(null)}>取消</button>
            <button type="button" className="btn-danger" onClick={() => void removeRow(removingRow.id)}>删除</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function AddRowModal({ conn, table, fields, onClose, onCreated }: {
  conn: DeviceConn; table: WikiTable; fields: FieldSpec[]; onClose: () => void; onCreated: (row: WikiTableRow, rev: string) => void;
}) {
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    Object.fromEntries(fields.filter((f) => f.default !== undefined && f.default !== null).map((f) => [f.name, f.default])),
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      const res = await conn.client.createWikiTableRow(table.id, { values });
      toast("已新增记录", "ok");
      onCreated(res.row, res.revision);
    } catch (ex) {
      setErr(errText(ex));
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={() => !busy && onClose()} title={`新增记录 · ${table.title}`}>
      <form className="space-y-3" onSubmit={submit}>
        {err && <p className="text-[13px] text-danger" role="alert">{err}</p>}
        {fields.filter((f) => f.editable !== false).map((spec) => (
          <Field key={spec.name} label={`${spec.label}${spec.required ? " *" : ""}`}>
            <FieldInput
              spec={spec}
              value={values[spec.name] ?? null}
              disabled={busy}
              onChange={(next) => setValues((cur) => ({ ...cur, [spec.name]: next }))}
            />
          </Field>
        ))}
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="btn-outline" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="btn-primary" disabled={busy}>保存</button>
        </div>
      </form>
    </Modal>
  );
}

function TableFieldModal({ conn, table, spec, onClose, onSaved, onStale }: {
  conn: DeviceConn; table: WikiTable; spec: FieldSpec | null; onClose: () => void; onSaved: (t: WikiTable) => void; onStale: () => void;
}) {
  const [label, setLabel] = useState(spec?.label ?? "");
  const [type, setType] = useState<FieldSpec["type"]>(spec?.type ?? "string");
  const [optionsText, setOptionsText] = useState((spec?.options ?? []).join("\n"));
  const [required, setRequired] = useState(Boolean(spec?.required));
  const [aiAccess, setAiAccess] = useState<FieldAiAccess>(spec?.ai_access ?? (table.scope === "shared" ? "read" : "write"));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const typeLocked = Boolean(spec && table.rows.some((r) => !isEmptyValue(r.values?.[spec.name])));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const cleanLabel = label.trim();
    if (!cleanLabel) { setErr("字段名称不能为空"); return; }
    const options = optionsText.split(/\n|[,，]/).map((s) => s.trim()).filter(Boolean);
    if (type === "enum" && options.length === 0) { setErr("单选字段至少填写一个选项"); return; }
    setBusy(true);
    setErr("");
    try {
      const payload: Partial<FieldSpec> = {
        label: cleanLabel,
        type,
        required,
        ai_access: aiAccess,
        ...(type === "enum" || type === "list" ? { options } : {}),
      };
      const next = spec
        ? await conn.client.patchWikiTableField(table.id, spec.name, { revision: table.revision, changes: payload })
        : await conn.client.createWikiTableField(table.id, { revision: table.revision, field: payload });
      toast(spec ? "字段已更新" : "字段已添加", "ok");
      onSaved(next);
    } catch (ex) {
      if (errCode(ex) === "REVISION_CONFLICT" || isUnconfirmed(ex)) onStale();
      setErr(errText(ex));
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!spec) return;
    setBusy(true);
    setErr("");
    try {
      const next = await conn.client.deleteWikiTableField(table.id, spec.name, table.revision);
      toast("字段已删除", "ok");
      onSaved(next);
    } catch (ex) {
      if (errCode(ex) === "REVISION_CONFLICT" || isUnconfirmed(ex)) onStale();
      setErr(errText(ex));
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={() => !busy && onClose()} title={spec ? `编辑字段 · ${spec.label}` : "添加字段"}>
      <form className="space-y-3" onSubmit={submit}>
        {err && <p className="text-[13px] text-danger" role="alert">{err}</p>}
        <Field label="字段名称">
          <input className="input" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={40} autoFocus disabled={busy} />
        </Field>
        <Field label={typeLocked ? "类型（已有数据，不可更改）" : "类型"}>
          <Select value={type} onChange={(v) => setType(v as FieldSpec["type"])} options={FIELD_TYPE_OPTIONS} disabled={busy || typeLocked} />
        </Field>
        {(type === "enum" || type === "list") && (
          <Field label="选项（每行或逗号分隔）">
            <textarea className="input min-h-[76px] py-2" value={optionsText} onChange={(e) => setOptionsText(e.target.value)} disabled={busy} />
          </Field>
        )}
        <Field label="AI 权限">
          <Select value={aiAccess} onChange={(v) => setAiAccess(v as FieldAiAccess)} options={AI_OPTIONS} disabled={busy} />
        </Field>
        <label className="flex items-center justify-between py-1 text-[13px]">
          <span>必填字段</span>
          <Switch checked={required} onChange={setRequired} disabled={busy} label="必填字段" />
        </label>
        <div className="flex items-center justify-between gap-2 pt-2">
          {spec && table.fields.length > 1 ? (
            <button type="button" className="btn-ghost text-danger" disabled={busy} onClick={() => void remove()}>
              <Trash2 className="h-3.5 w-3.5" aria-hidden />删除字段
            </button>
          ) : <span />}
          <div className="flex gap-2">
            <button type="button" className="btn-outline" disabled={busy} onClick={onClose}>取消</button>
            <button type="submit" className="btn-primary" disabled={busy}>保存</button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

function TableSettingsModal({ conn, table, categories, onClose, onSaved, onStale }: {
  conn: DeviceConn; table: WikiTable; categories: WikiCategory[]; onClose: () => void; onSaved: (t: WikiTable) => void; onStale: () => void;
}) {
  const [title, setTitle] = useState(table.title);
  const [description, setDescription] = useState(table.description);
  const [category, setCategory] = useState(table.category);
  const [scope, setScope] = useState<WikiTableScope>(table.scope ?? "per_contact");
  const [agentAccess, setAgentAccess] = useState(table.agent_access);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) { setErr("名称不能为空"); return; }
    setBusy(true);
    setErr("");
    try {
      const next = await conn.client.patchWikiTable(table.id, {
        revision: table.revision,
        title: title.trim(),
        description: description.trim(),
        category,
        scope,
        agent_access: agentAccess,
      });
      toast("表格设置已保存", "ok");
      onSaved(next);
    } catch (ex) {
      if (errCode(ex) === "REVISION_CONFLICT" || isUnconfirmed(ex)) onStale();
      setErr(errText(ex));
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={() => !busy && onClose()} title="表格设置">
      <form className="space-y-3" onSubmit={submit}>
        {err && <p className="text-[13px] text-danger" role="alert">{err}</p>}
        <Field label="表格名称">
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={60} disabled={busy} />
        </Field>
        <Field label="用途说明">
          <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300} disabled={busy} />
        </Field>
        {categories.length > 0 && (
          <Field label="分类">
            <Select value={category} onChange={setCategory} options={[{ value: "", label: "未分类" }, ...categories.map((c) => ({ value: c.id, label: c.name }))]} disabled={busy} />
          </Field>
        )}
        <Field label="数据范围">
          <Select value={scope} onChange={(v) => setScope(v as WikiTableScope)} options={SCOPE_OPTIONS} disabled={busy} />
        </Field>
        <label className="flex items-center justify-between py-1 text-[13px]">
          <span>允许 AI 员工查阅与按权限维护</span>
          <Switch checked={agentAccess} onChange={setAgentAccess} disabled={busy} label="允许 AI 员工访问" />
        </label>
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="btn-outline" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="btn-primary" disabled={busy}>保存</button>
        </div>
      </form>
    </Modal>
  );
}

function DeleteTableModal({ conn, table, onClose, onStale, onDeleted }: {
  conn: DeviceConn; table: WikiTable; onClose: () => void; onStale: () => void; onDeleted: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const remove = async () => {
    setBusy(true);
    setErr("");
    try {
      await conn.client.deleteWikiTable(table.id, table.revision);
      toast("数据表已删除", "ok");
      onDeleted();
    } catch (ex) {
      if (errCode(ex) === "REVISION_CONFLICT" || isUnconfirmed(ex)) onStale();
      setErr(errText(ex));
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={() => !busy && onClose()} title={`删除「${table.title}」？`} description="删除后表结构与记录将一并移除。">
      {err && <p className="text-[13px] text-danger" role="alert">{err}</p>}
      <div className="flex justify-end gap-2 pt-2">
        <button type="button" className="btn-outline" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="btn-danger" disabled={busy} onClick={() => void remove()}>删除</button>
      </div>
    </Modal>
  );
}

export function NewTableModal({
  conn, categories, onClose, onCreated,
}: {
  conn: DeviceConn; categories: WikiCategory[]; onClose: () => void; onCreated: (table: WikiTable) => void;
}) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("");
  const [scope, setScope] = useState<WikiTableScope>("per_contact");
  const [agentAccess, setAgentAccess] = useState(true);
  const [cols, setCols] = useState<{ label: string; type: FieldSpec["type"] }[]>([
    { label: "姓名", type: "string" },
    { label: "手机号", type: "string" },
    { label: "状态", type: "string" },
  ]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) { setErr("表格名称不能为空"); return; }
    const defaultAccess: FieldAiAccess = scope === "shared" ? "read" : "write";
    const fields = cols
      .map((c) => ({ label: c.label.trim(), type: c.type, ai_access: defaultAccess }))
      .filter((c) => c.label);
    if (!fields.length) { setErr("至少保留一个字段"); return; }
    setBusy(true);
    setErr("");
    try {
      const created = await conn.client.createWikiTable({
        title: title.trim(),
        description: description.trim(),
        category,
        scope,
        agent_access: agentAccess,
        fields,
      });
      toast("数据表已创建", "ok");
      onCreated(created);
    } catch (ex) {
      setErr(errText(ex));
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={() => !busy && onClose()} title="新建数据表">
      <form className="space-y-3" onSubmit={submit}>
        {err && <p className="text-[13px] text-danger" role="alert">{err}</p>}
        <Field label="表格名称">
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="如：到访登记表、商品台账" maxLength={60} autoFocus disabled={busy} />
        </Field>
        <Field label="用途说明（可选）">
          <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300} disabled={busy} />
        </Field>
        {categories.length > 0 && (
          <Field label="分类">
            <Select value={category} onChange={setCategory} options={[{ value: "", label: "未分类" }, ...categories.map((c) => ({ value: c.id, label: c.name }))]} disabled={busy} />
          </Field>
        )}
        <Field label="数据范围">
          <Select value={scope} onChange={(v) => setScope(v as WikiTableScope)} options={SCOPE_OPTIONS} disabled={busy} />
        </Field>
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-medium text-muted">初始字段</span>
            <button
              type="button"
              className="btn-ghost h-6 px-1.5 text-[12px]"
              disabled={busy}
              onClick={() => setCols((cur) => [...cur, { label: "", type: "string" }])}
            >
              <Plus className="h-3 w-3" aria-hidden />加一列
            </button>
          </div>
          {cols.map((col, idx) => (
            <div key={idx} className="flex items-center gap-1.5">
              <input
                className="input h-8 flex-1 text-[13px]"
                placeholder="字段名称"
                value={col.label}
                disabled={busy}
                onChange={(e) => setCols((cur) => cur.map((x, i) => (i === idx ? { ...x, label: e.target.value } : x)))}
              />
              <div className="w-28 shrink-0">
                <Select
                  value={col.type}
                  disabled={busy}
                  options={FIELD_TYPE_OPTIONS}
                  onChange={(v) => setCols((cur) => cur.map((x, i) => (i === idx ? { ...x, type: v as FieldSpec["type"] } : x)))}
                />
              </div>
              {cols.length > 1 && (
                <button
                  type="button"
                  className="icon-btn h-7 w-7 shrink-0"
                  aria-label="移除字段"
                  disabled={busy}
                  onClick={() => setCols((cur) => cur.filter((_, i) => i !== idx))}
                >
                  <X className="h-3.5 w-3.5" aria-hidden />
                </button>
              )}
            </div>
          ))}
        </div>
        <label className="flex items-center justify-between py-1 text-[13px]">
          <span>允许 AI 员工查阅与维护</span>
          <Switch checked={agentAccess} onChange={setAgentAccess} disabled={busy} label="允许 AI 员工访问" />
        </label>
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="btn-outline" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="btn-primary" disabled={busy}>创建</button>
        </div>
      </form>
    </Modal>
  );
}
