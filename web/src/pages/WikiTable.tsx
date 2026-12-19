// 知识库共享数据表视图：复用通用多维表格引擎，支持多视图插件（表格/看板/画廊/日历）、侧滑详情页与字段格式配置
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { ChevronLeft, Code2, Download, MoreHorizontal, Network, Plus, Settings2, Table2, Trash2, Upload, X } from "lucide-react";
import {
  AI_ACCESS_LABEL, ApiError, coerceCsvCell, errCode, errText, formatValue, isEmptyValue, isUnconfirmed, parseCsv, platform,
  type DeviceConn, type FieldAiAccess, type FieldFormat, type FieldSpec, type TableLayoutId, type TableView, type WikiCategory, type WikiTable, type WikiTableRow,
} from "../core";
import { cx, Empty, FieldInput, Modal, Select, SourceBadge, Spinner, Switch, toast } from "../ui";
import DataTable, { colKind, Floating, MenuItem, MenuSep, type DataCol, type DataTableViewHandle } from "../components/DataTable";
import { FIELD_FORMAT_OPTIONS, LAYOUT_BY_ID, LAYOUT_PLUGINS, SidePeekDrawer } from "../components/TablePlugins";
import { Field } from "./Inbox";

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

type TableFieldDialog =
  | { mode: "create"; anchor?: { key: string; side: "left" | "right" } }
  | { mode: "edit"; spec: FieldSpec }
  | { mode: "delete"; spec: FieldSpec };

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
  const [addingRow, setAddingRow] = useState<Record<string, unknown> | null>(null);
  const [peekRowId, setPeekRowId] = useState<string | null>(null);
  const [fieldDialog, setFieldDialog] = useState<TableFieldDialog | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [removingTable, setRemovingTable] = useState(false);
  const [removingRow, setRemovingRow] = useState<WikiTableRow | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const viewActionsRef = useRef<DataTableViewHandle | null>(null);
  const exportRef = useRef<(() => void) | null>(null);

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
  const cols = useMemo((): DataCol[] => fields.map((f) => ({
    key: f.name, label: f.label, kind: colKind(f), spec: f, options: f.options,
  })), [fields]);
  const defaultHidden = useMemo(() => fields.filter((f) => !f.in_table).map((f) => f.name), [fields]);
  const primaryKey = fields[0]?.name;

  const searchText = useCallback((row: WikiTableRow) => [
    ...fields.map((f) => {
      const v = row.values?.[f.name];
      if (isEmptyValue(v)) return "";
      return Array.isArray(v) ? v.join(" ") : formatValue(f, v);
    }),
    row.body ?? "",
  ].join("\n").toLowerCase(), [fields]);

  const rowLabel = useCallback((row: WikiTableRow) => {
    const primary = fields[0];
    if (primary) {
      const v = row.values?.[primary.name];
      if (!isEmptyValue(v)) return Array.isArray(v) ? v.join("、") : formatValue(primary, v);
    }
    return "未命名";
  }, [fields]);

  const editableCell = useCallback((_row: WikiTableRow, col: DataCol) => canWrite && col.spec?.editable !== false, [canWrite]);

  const onSaveCell = useCallback(async (row: WikiTableRow, col: DataCol, nextValue: unknown, original: unknown) => {
    if (!table || !col.spec) return;
    try {
      const res = await conn.client.patchWikiTableRow(table.id, row.id, {
        values: { [col.spec.name]: nextValue },
        expected: { [col.spec.name]: original ?? null },
      });
      setTable((cur) => cur ? {
        ...cur,
        revision: res.revision,
        rows: cur.rows.map((r) => (r.id === row.id ? res.row : r)),
      } : cur);
      onChanged();
    } catch (e) {
      if (errCode(e) === "ROW_CONFLICT") {
        reload();
        toast("这条记录刚被更新，已刷新最新内容", "error");
        return;
      }
      if (isUnconfirmed(e)) reload();
      throw e;
    }
  }, [conn, table, onChanged, reload]);

  const onSaveBody = useCallback(async (row: WikiTableRow, nextBody: string) => {
    if (!table) return;
    const res = await conn.client.patchWikiTableRow(table.id, row.id, { values: {}, body: nextBody });
    setTable((cur) => cur ? {
      ...cur,
      revision: res.revision,
      rows: cur.rows.map((r) => (r.id === row.id ? res.row : r)),
    } : cur);
    onChanged();
  }, [conn, table, onChanged]);

  const onUpsertView = useCallback(async (v: TableView) => {
    if (!table) return;
    const next = await conn.client.upsertWikiTableView(table.id, { view: v as unknown as Record<string, unknown> });
    setTable(next);
  }, [conn, table]);

  const onDeleteView = useCallback(async (viewId: string) => {
    if (!table) return;
    const next = await conn.client.deleteWikiTableView(table.id, viewId);
    setTable(next);
  }, [conn, table]);

  const onBulkPatchRow = useCallback(async (row: WikiTableRow, spec: FieldSpec, nextValue: unknown) => {
    if (!table) throw new Error("数据表未加载");
    const res = await conn.client.patchWikiTableRow(table.id, row.id, { values: { [spec.name]: nextValue } });
    setTable((cur) => cur ? {
      ...cur,
      revision: res.revision,
      rows: cur.rows.map((r) => (r.id === row.id ? res.row : r)),
    } : cur);
    onChanged();
  }, [conn, table, onChanged]);

  const onBulkDeleteRows = useCallback(async (targets: WikiTableRow[]) => {
    if (!table) return;
    const failed: string[] = [];
    const deletedIds = new Set<string>();
    let latestRev = table.revision;
    for (const row of targets) {
      try {
        const res = await conn.client.deleteWikiTableRow(table.id, row.id);
        deletedIds.add(row.id);
        latestRev = res.revision;
      } catch {
        failed.push(rowLabel(row));
      }
    }
    if (deletedIds.size) {
      setTable((cur) => cur ? { ...cur, revision: latestRev, rows: cur.rows.filter((r) => !deletedIds.has(r.id)) } : cur);
      if (peekRowId && deletedIds.has(peekRowId)) setPeekRowId(null);
      onChanged();
    }
    if (failed.length) {
      throw new Error(`${failed.length} 条没有删除：${failed.slice(0, 5).join("、")}`);
    }
  }, [conn, table, onChanged, rowLabel, peekRowId]);

  const removeRow = async (rowId: string) => {
    if (!table) return;
    try {
      const res = await conn.client.deleteWikiTableRow(table.id, rowId);
      setTable((cur) => cur ? { ...cur, revision: res.revision, rows: cur.rows.filter((r) => r.id !== rowId) } : cur);
      if (peekRowId === rowId) setPeekRowId(null);
      setRemovingRow(null);
      onChanged();
      toast("已删除记录", "ok");
    } catch (e) {
      toast(errText(e), "error");
    }
  };

  const onInlineAdd = useCallback(async (title: string, prefill?: Record<string, unknown>) => {
    if (!table || !primaryKey) return;
    const defaults = Object.fromEntries(
      fields.filter((f) => f.default !== undefined && f.default !== null).map((f) => [f.name, f.default]),
    );
    const values: Record<string, unknown> = { ...defaults, ...(prefill ?? {}), [primaryKey]: title };
    // 若还有其他必填字段缺值，自动带着已填标题转入表单弹窗，避免直接报错打断
    const missingRequired = fields.some((f) => f.required && f.editable !== false && isEmptyValue(values[f.name]));
    if (missingRequired) {
      setAddingRow(values);
      return;
    }
    const res = await conn.client.createWikiTableRow(table.id, { values });
    setTable((cur) => cur ? { ...cur, revision: res.revision, rows: [...cur.rows, res.row] } : cur);
    onChanged();
  }, [conn, table, fields, primaryKey, onChanged]);

  const onDuplicateRow = useCallback(async (row: WikiTableRow, openAfter = false) => {
    if (!table) return;
    const values: Record<string, unknown> = { ...(row.values ?? {}) };
    if (primaryKey && typeof values[primaryKey] === "string" && values[primaryKey]) {
      values[primaryKey] = `${values[primaryKey]}（副本）`;
    }
    try {
      const res = await conn.client.createWikiTableRow(table.id, {
        values,
        ...(row.body?.trim() ? { body: row.body } : {}),
      });
      setTable((cur) => cur ? { ...cur, revision: res.revision, rows: [...cur.rows, res.row] } : cur);
      if (openAfter) setPeekRowId(res.row.id);
      onChanged();
      toast("已复制记录", "ok");
    } catch (e) {
      toast(`复制失败：${errText(e)}`, "error");
    }
  }, [conn, table, primaryKey, onChanged]);

  const copyEmbedBlock = useCallback(() => {
    if (!table) return;
    const activeView = viewActionsRef.current?.activeViewId?.();
    const spec: Record<string, string> = { source: `wiki_table:${table.id}` };
    if (activeView && activeView !== "default") spec.view = activeView;
    const snippet = ["```table-view", JSON.stringify(spec, null, 2), "```"].join("\n");
    platform().clipboard.writeText(snippet).then(
      () => toast("已复制嵌入代码，粘贴到任意知识库文档即可显示实时视图", "ok"),
      () => toast("复制失败", "error"),
    );
  }, [table]);

  const peekIndex = peekRowId && table ? table.rows.findIndex((r) => r.id === peekRowId) : -1;
  const peekRow = peekIndex >= 0 && table ? table.rows[peekIndex] : null;

  if (gone) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-panel">
        <header className="app-drag titlebar-end flex h-12 shrink-0 items-center gap-1.5 border-b border-line px-4 md:px-5">
          {onBack && <button type="button" className="btn-ghost shrink-0 px-1.5" onClick={onBack}><ChevronLeft className="h-4 w-4" aria-hidden />目录</button>}
          <Table2 className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          <span className="truncate font-semibold">{tableId}</span>
        </header>
        <div className="flex flex-1 items-center justify-center"><Empty icon={<Table2 className="h-8 w-8" />} title="数据表不存在或已删除" /></div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <DataTable
        storageKey={`wiki-table-views:v1:${conn.identityKey}:${tableId}`}
        rows={table ? table.rows : null}
        cols={cols}
        primaryKey={primaryKey}
        defaultHidden={defaultHidden}
        rowKey={(r) => r.id}
        rowLabel={rowLabel}
        searchPlaceholder="搜索记录"
        searchText={searchText}
        unitLabel="条"
        itemNoun="记录"
        headerClassName="titlebar-end"
        externalViews={table?.views}
        onUpsertView={canWrite && table?.views ? onUpsertView : undefined}
        onDeleteView={canWrite && table?.views ? onDeleteView : undefined}
        getRowBody={(r) => r.body ?? ""}
        onOpenPeek={(row) => setPeekRowId(row.id)}
        onQuickAdd={canWrite ? (prefill) => setAddingRow(prefill ?? {}) : undefined}
        onInlineAdd={canWrite ? onInlineAdd : undefined}
        onRowDuplicate={canWrite ? (row) => onDuplicateRow(row) : undefined}
        renderHeaderLeft={({ countText }) => (
          <nav aria-label="位置" className="flex min-w-0 items-center gap-1.5">
            {onBack && (
              <button type="button" className="btn-ghost shrink-0 px-1.5" onClick={onBack}>
                <ChevronLeft className="h-4 w-4" aria-hidden />目录
              </button>
            )}
            <Table2 className="h-4 w-4 shrink-0 text-muted" aria-hidden />
            <span aria-current="page" className="min-w-0 truncate text-[14px] font-semibold" title={table?.description || table?.title}>
              {table?.title ?? tableId}
            </span>
            {table && <span className="shrink-0 text-[12px] tabular-nums text-faint">{countText}</span>}
            {table?.agent_access === false && <span className="quiet-badge shrink-0">仅内部</span>}
          </nav>
        )}
        headerRight={<>
          <SourceBadge conn={conn} className="hidden max-w-[18%] shrink-0 lg:inline-flex" />
          {table && canWrite && (
            <button type="button" className="btn-primary h-8 shrink-0" onClick={() => setAddingRow({})}>
              <Plus className="h-3.5 w-3.5" aria-hidden />新增记录
            </button>
          )}
          {table && (
            <button
              ref={moreBtnRef}
              type="button"
              className="icon-btn shrink-0"
              aria-label="更多表格操作"
              title="更多操作"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden />
            </button>
          )}
        </>}
        alerts={err ? (
          <p role="alert" className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-1.5 text-2xs text-danger md:px-5">
            <span className="min-w-0 truncate">{err}</span>
            <button type="button" className="btn-ghost h-6 px-2 text-2xs" onClick={reload}>重试</button>
          </p>
        ) : undefined}
        loading={!table && (online || conn.status.phase === "connecting")}
        emptyRows={!table ? (
          <Empty icon={<Network className="h-6 w-6" />} title="设备未连接" />
        ) : (
          <Empty icon={<Table2 className="h-7 w-7" />} title="暂无记录">
            {table.description && <div className="text-2xs text-faint">{table.description}</div>}
            {canWrite && (
              <div className="mt-1 flex items-center gap-2">
                <button type="button" className="btn-primary" onClick={() => setAddingRow({})}>
                  <Plus className="h-3.5 w-3.5" aria-hidden />新增记录
                </button>
                <button type="button" className="btn-outline" onClick={() => setFieldDialog({ mode: "create" })}>
                  <Plus className="h-3.5 w-3.5" aria-hidden />添加字段
                </button>
              </div>
            )}
          </Empty>
        )}
        emptyFiltered={(clear) => (
          <Empty icon={<Table2 className="h-7 w-7" />} title="没有符合条件的记录">
            <button type="button" className="btn-outline mt-1" onClick={clear}>清除筛选</button>
          </Empty>
        )}
        cellValue={(row, col) => row.values?.[col.key]}
        canEditCell={editableCell}
        onSaveCell={onSaveCell}
        csvFilename={table ? `${table.title}-${new Date().toISOString().slice(0, 10)}.csv` : undefined}
        canEditFields={canWrite}
        canEditPrimaryField={canWrite}
        canDeleteField={() => fields.length > 1}
        onFieldCreate={(anchor) => setFieldDialog({ mode: "create", anchor })}
        onFieldEdit={(col) => col.spec && setFieldDialog({ mode: "edit", spec: col.spec })}
        onFieldDelete={(col) => col.spec && setFieldDialog({ mode: "delete", spec: col.spec })}
        onBulkPatchRow={canWrite ? onBulkPatchRow : undefined}
        onBulkDeleteRows={canWrite ? onBulkDeleteRows : undefined}
        onRowDelete={canWrite ? (row) => setRemovingRow(row) : undefined}
        viewActionsRef={viewActionsRef}
        exportRef={exportRef}
      />

      {peekRow && table && (
        <SidePeekDrawer
          tableTitle={table.title}
          fields={fields}
          values={peekRow.values ?? {}}
          body={peekRow.body ?? ""}
          canWrite={canWrite}
          device={conn.key}
          onClose={() => setPeekRowId(null)}
          onPatchField={async (spec, nextValue, originalValue) => {
            try {
              await onSaveCell(peekRow, { key: spec.name, label: spec.label, kind: colKind(spec), spec, options: spec.options }, nextValue, originalValue);
            } catch (e) {
              toast(`${spec.label}没有保存：${errText(e)}`, "error");
              throw e;
            }
          }}
          onSaveBody={async (nextBody) => {
            try {
              await onSaveBody(peekRow, nextBody);
            } catch (e) {
              toast(`备注没有保存：${errText(e)}`, "error");
              throw e;
            }
          }}
          onDelete={canWrite ? () => setRemovingRow(peekRow) : undefined}
          onDuplicate={canWrite ? () => void onDuplicateRow(peekRow, true) : undefined}
          onPrev={peekIndex > 0 ? () => setPeekRowId(table.rows[peekIndex - 1].id) : undefined}
          onNext={peekIndex >= 0 && peekIndex < table.rows.length - 1 ? () => setPeekRowId(table.rows[peekIndex + 1].id) : undefined}
          positionText={table.rows.length > 1 ? `${peekIndex + 1} / ${table.rows.length}` : undefined}
        />
      )}

      {moreOpen && table && (
        <Floating anchor={moreBtnRef.current} onClose={() => setMoreOpen(false)} width={204} label="更多表格操作">
          <div role="menu" className="space-y-0.5">
            {canWrite && (
              <MenuItem icon={Upload} onClick={() => { setMoreOpen(false); setImporting(true); }}>导入 CSV / 表格</MenuItem>
            )}
            <MenuItem icon={Download} onClick={() => { setMoreOpen(false); exportRef.current?.(); }}>导出 CSV</MenuItem>
            <MenuItem icon={Code2} onClick={() => { setMoreOpen(false); copyEmbedBlock(); }}>复制文档嵌入代码</MenuItem>
            {canWrite && <>
              <MenuSep />
              <MenuItem icon={Settings2} onClick={() => { setMoreOpen(false); setSettingsOpen(true); }}>表格设置</MenuItem>
              <MenuItem icon={Trash2} danger onClick={() => { setMoreOpen(false); setRemovingTable(true); }}>删除数据表</MenuItem>
            </>}
          </div>
        </Floating>
      )}

      {importing && table && (
        <ImportCsvModal
          conn={conn}
          table={table}
          fields={fields}
          onClose={() => setImporting(false)}
          onImported={(added, rev) => {
            setTable((cur) => cur ? { ...cur, revision: rev, rows: [...cur.rows, ...added] } : cur);
            setImporting(false);
            onChanged();
          }}
        />
      )}

      {addingRow && table && (
        <RowFormModal
          conn={conn}
          table={table}
          fields={fields}
          prefill={addingRow}
          onClose={() => setAddingRow(null)}
          onSaved={(row, rev) => {
            setTable((cur) => cur ? { ...cur, revision: rev, rows: [...cur.rows, row] } : cur);
            setAddingRow(null);
            onChanged();
          }}
        />
      )}

      {fieldDialog && (fieldDialog.mode === "create" || fieldDialog.mode === "edit") && table && (
        <TableFieldModal
          conn={conn}
          table={table}
          spec={fieldDialog.mode === "edit" ? fieldDialog.spec : null}
          onClose={() => setFieldDialog(null)}
          onSaved={(next, createdName) => {
            setTable(next);
            if (createdName) {
              viewActionsRef.current?.revealColumn(createdName, fieldDialog.mode === "create" ? fieldDialog.anchor : undefined);
            }
            setFieldDialog(null);
            onChanged();
          }}
          onDeleted={(name, next) => {
            setTable(next);
            viewActionsRef.current?.pruneColumn(name);
            setFieldDialog(null);
            onChanged();
          }}
          onStale={reload}
        />
      )}

      {fieldDialog?.mode === "delete" && table && (
        <DeleteTableFieldModal
          conn={conn}
          table={table}
          spec={fieldDialog.spec}
          onClose={() => setFieldDialog(null)}
          onDeleted={(next) => {
            setTable(next);
            viewActionsRef.current?.pruneColumn(fieldDialog.spec.name);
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

function RowFormModal({ conn, table, fields, prefill, onClose, onSaved }: {
  conn: DeviceConn; table: WikiTable; fields: FieldSpec[]; prefill: Record<string, unknown>;
  onClose: () => void; onSaved: (row: WikiTableRow, rev: string) => void;
}) {
  const [values, setValues] = useState<Record<string, unknown>>(() => ({
    ...Object.fromEntries(fields.filter((f) => f.default !== undefined && f.default !== null).map((f) => [f.name, f.default])),
    ...prefill,
  }));
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      const res = await conn.client.createWikiTableRow(table.id, { values, ...(body.trim() ? { body } : {}) });
      toast("已新增记录", "ok");
      onSaved(res.row, res.revision);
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
        <Field label="正文备注（可选）">
          <textarea
            className="input min-h-[72px] py-2 text-[13px]"
            placeholder="支持 Markdown"
            value={body}
            disabled={busy}
            onChange={(e) => setBody(e.target.value)}
          />
        </Field>
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="btn-outline" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="btn-primary" disabled={busy}>保存</button>
        </div>
      </form>
    </Modal>
  );
}

function TableFieldModal({ conn, table, spec, onClose, onSaved, onDeleted, onStale }: {
  conn: DeviceConn; table: WikiTable; spec: FieldSpec | null;
  onClose: () => void; onSaved: (t: WikiTable, createdName?: string) => void;
  onDeleted: (name: string, t: WikiTable) => void; onStale: () => void;
}) {
  const [label, setLabel] = useState(spec?.label ?? "");
  const [type, setType] = useState<FieldSpec["type"]>(spec?.type ?? "string");
  const [format, setFormat] = useState<FieldFormat>(spec?.format ?? "plain");
  const [unit, setUnit] = useState(spec?.unit ?? "");
  const [optionsText, setOptionsText] = useState((spec?.options ?? []).join("\n"));
  const [required, setRequired] = useState(Boolean(spec?.required));
  const [aiAccess, setAiAccess] = useState<FieldAiAccess>(spec?.ai_access ?? "read");
  const [usage, setUsage] = useState<Record<string, number> | null>(null);
  const [replacements, setReplacements] = useState<Record<string, string | null>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const typeLocked = Boolean(spec && table.rows.some((r) => !isEmptyValue(r.values?.[spec.name])));

  const formatOptions = type === "number" || type === "int"
    ? FIELD_FORMAT_OPTIONS.number
    : type === "string"
      ? FIELD_FORMAT_OPTIONS.string
      : null;

  const parsedOptions = useMemo(
    () => [...new Set(optionsText.split(/\n|[,，]/).map((s) => s.trim()).filter(Boolean))],
    [optionsText],
  );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const cleanLabel = label.trim();
    if (!cleanLabel) { setErr("字段名称不能为空"); return; }
    if (type === "enum" && parsedOptions.length === 0) { setErr("单选字段至少填写一个选项"); return; }
    setBusy(true);
    setErr("");
    try {
      const payload: Partial<FieldSpec> = {
        label: cleanLabel,
        type,
        required,
        ai_access: aiAccess,
        ...(formatOptions ? { format } : {}),
        ...((type === "number" || type === "int") && unit.trim() ? { unit: unit.trim() } : {}),
        ...(type === "enum" || type === "list" ? { options: parsedOptions } : {}),
      };
      if (spec) {
        const next = await conn.client.patchWikiTableField(table.id, spec.name, {
          revision: table.revision,
          changes: payload,
          ...(usage ? { replacements } : {}),
        });
        toast("字段已更新", "ok");
        onSaved(next);
      } else {
        const next = await conn.client.createWikiTableField(table.id, { revision: table.revision, field: payload });
        toast("字段已添加", "ok");
        onSaved(next, next.created?.name);
      }
    } catch (ex) {
      if (errCode(ex) === "OPTIONS_IN_USE" && ex instanceof ApiError) {
        const used = (ex.data?.usage ?? {}) as Record<string, number>;
        setUsage(used);
        setReplacements((cur) => {
          const nextRep: Record<string, string | null> = {};
          for (const k of Object.keys(used)) nextRep[k] = cur[k] ?? (parsedOptions[0] ?? null);
          return nextRep;
        });
        setErr("被删除的选项仍在记录中使用，请选择替换项后再保存");
        setBusy(false);
        return;
      }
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
      onDeleted(spec.name, next);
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
          <Select value={type} onChange={(v) => { setType(v as FieldSpec["type"]); setFormat("plain"); }} options={FIELD_TYPE_OPTIONS} disabled={busy || typeLocked} />
        </Field>
        {formatOptions && (
          <div className="flex gap-2">
            <div className="flex-1">
              <Field label="展示样式">
                <Select value={format} onChange={(v) => setFormat(v as FieldFormat)} options={formatOptions} disabled={busy} />
              </Field>
            </div>
            {(type === "number" || type === "int") && (format === "plain" || format === "currency") && (
              <div className="w-24 shrink-0">
                <Field label={format === "currency" ? "货币符号" : "单位"}>
                  <input className="input" value={unit} onChange={(e) => setUnit(e.target.value)} placeholder={format === "currency" ? "¥" : "如：次"} maxLength={12} disabled={busy} />
                </Field>
              </div>
            )}
          </div>
        )}
        {(type === "enum" || type === "list") && (
          <Field label="选项（每行或逗号分隔）">
            <textarea className="input min-h-[76px] py-2" value={optionsText} onChange={(e) => { setOptionsText(e.target.value); setUsage(null); }} disabled={busy} />
          </Field>
        )}
        {usage && Object.keys(usage).length > 0 && (
          <div className="space-y-2 rounded-lg border border-line bg-app p-2.5">
            <p className="text-[12px] font-medium text-muted">为已使用的旧选项选择替换值</p>
            {Object.entries(usage).map(([oldOpt, count]) => (
              <div key={oldOpt} className="flex items-center gap-2 text-[13px]">
                <span className="min-w-0 flex-1 truncate">{oldOpt} <span className="text-faint">({count} 条)</span></span>
                <Select
                  aria-label={`替换 ${oldOpt}`}
                  wrapperClassName="!w-36 shrink-0"
                  value={replacements[oldOpt] ?? ""}
                  onChange={(v) => setReplacements((cur) => ({ ...cur, [oldOpt]: v || null }))}
                  options={[{ value: "", label: "清空" }, ...parsedOptions.map((o) => ({ value: o, label: o }))]}
                  disabled={busy}
                />
              </div>
            ))}
          </div>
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

function DeleteTableFieldModal({ conn, table, spec, onClose, onDeleted, onStale }: {
  conn: DeviceConn; table: WikiTable; spec: FieldSpec;
  onClose: () => void; onDeleted: (next: WikiTable) => void; onStale: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const remove = async () => {
    setBusy(true);
    setErr("");
    try {
      const next = await conn.client.deleteWikiTableField(table.id, spec.name, table.revision);
      toast("字段已删除", "ok");
      onDeleted(next);
    } catch (ex) {
      if (errCode(ex) === "REVISION_CONFLICT" || isUnconfirmed(ex)) onStale();
      setErr(errText(ex));
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={() => !busy && onClose()} title={`删除字段「${spec.label}」？`} description="删除后该列在所有记录中的值将一并移除。">
      {err && <p className="text-[13px] text-danger" role="alert">{err}</p>}
      <div className="flex justify-end gap-2 pt-2">
        <button type="button" className="btn-outline" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="btn-danger" disabled={busy} onClick={() => void remove()}>删除</button>
      </div>
    </Modal>
  );
}

function TableSettingsModal({ conn, table, categories, onClose, onSaved, onStale }: {
  conn: DeviceConn; table: WikiTable; categories: WikiCategory[];
  onClose: () => void; onSaved: (t: WikiTable) => void; onStale: () => void;
}) {
  const [title, setTitle] = useState(table.title);
  const [description, setDescription] = useState(table.description);
  const [category, setCategory] = useState(table.category);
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
        <label className="flex items-center justify-between py-1 text-[13px]">
          <span>允许 AI 员工访问</span>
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
    <Modal open onClose={() => !busy && onClose()} title={`删除「${table.title}」？`} description="删除后表结构与记录将移入回收站。">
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
  const [initialLayout, setInitialLayout] = useState<TableLayoutId>("table");
  const [agentAccess, setAgentAccess] = useState(true);
  const [defaultAiAccess, setDefaultAiAccess] = useState<FieldAiAccess>("read");
  const [cols, setCols] = useState<{ label: string; type: FieldSpec["type"]; optionsText: string }[]>([
    { label: "名称", type: "string", optionsText: "" },
    { label: "状态", type: "enum", optionsText: "待处理, 进行中, 已完成" },
    { label: "备注", type: "string", optionsText: "" },
  ]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) { setErr("表格名称不能为空"); return; }
    const fields: Partial<FieldSpec>[] = [];
    for (const c of cols) {
      const label = c.label.trim();
      if (!label) continue;
      if (c.type === "enum") {
        const options = [...new Set(c.optionsText.split(/[,，、\n]/).map((s) => s.trim()).filter(Boolean))];
        if (!options.length) {
          setErr(`请为「${label}」填写至少一个选项`);
          return;
        }
        fields.push({ label, type: c.type, options, ai_access: defaultAiAccess });
      } else {
        fields.push({ label, type: c.type, ai_access: defaultAiAccess });
      }
    }
    if (!fields.length) { setErr("至少保留一个字段"); return; }
    const views: Partial<TableView>[] | undefined = initialLayout === "table" ? undefined : (() => {
      const firstEnum = fields.find((f) => f.type === "enum");
      const firstDate = fields.find((f) => f.type === "date");
      const meta = LAYOUT_BY_ID[initialLayout];
      return [
        {
          id: "default",
          name: `${meta.label}视图`,
          layout: initialLayout,
          ...(initialLayout === "board" && firstEnum?.label ? { group_by: firstEnum.label } : {}),
          ...(initialLayout === "calendar" && firstDate?.label ? { date_field: firstDate.label } : {}),
        },
        { id: "table", name: "表格视图", layout: "table" as const },
      ];
    })();
    setBusy(true);
    setErr("");
    try {
      const created = await conn.client.createWikiTable({
        title: title.trim(),
        description: description.trim(),
        category,
        agent_access: agentAccess,
        fields,
        ...(views ? { views } : {}),
      });
      toast("多维表格已创建", "ok");
      onCreated(created);
    } catch (ex) {
      setErr(errText(ex));
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={() => !busy && onClose()} title="新建多维表格" width={540}>
      <form className="space-y-3" onSubmit={submit}>
        {err && <p className="text-[13px] text-danger" role="alert">{err}</p>}
        <Field label="表格名称">
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="如：订单台账、到访登记、项目进度" maxLength={60} autoFocus disabled={busy} />
        </Field>
        <Field label="用途说明（可选）">
          <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300} disabled={busy} />
        </Field>
        {categories.length > 0 && (
          <Field label="分类">
            <Select value={category} onChange={setCategory} options={[{ value: "", label: "未分类" }, ...categories.map((c) => ({ value: c.id, label: c.name }))]} disabled={busy} />
          </Field>
        )}
        <Field label="默认视图">
          <div className="grid grid-cols-4 gap-1.5" role="radiogroup" aria-label="默认视图">
            {LAYOUT_PLUGINS.map((p) => {
              const Icon = p.icon;
              const on = initialLayout === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  disabled={busy}
                  onClick={() => setInitialLayout(p.id)}
                  className={cx(
                    "flex items-center justify-center gap-1.5 rounded-lg border px-2 py-2 text-[12.5px] font-medium transition-colors",
                    on ? "border-primary bg-primary/10 text-primary" : "border-line bg-panel text-muted hover:bg-hover hover:text-fg",
                  )}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span>{p.label}</span>
                </button>
              );
            })}
          </div>
        </Field>
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-medium text-muted">初始字段</span>
            <button
              type="button"
              className="btn-ghost h-6 px-1.5 text-[12px]"
              disabled={busy}
              onClick={() => setCols((cur) => [...cur, { label: "", type: "string", optionsText: "" }])}
            >
              <Plus className="h-3 w-3" aria-hidden />加一列
            </button>
          </div>
          {cols.map((col, idx) => (
            <div key={idx} className="space-y-1">
              <div className="flex items-center gap-1.5">
                <input
                  className="input h-8 flex-1"
                  value={col.label}
                  placeholder="字段名称"
                  maxLength={40}
                  disabled={busy}
                  onChange={(e) => setCols((cur) => cur.map((x, i) => (i === idx ? { ...x, label: e.target.value } : x)))}
                />
                <div className="w-28 shrink-0">
                  <Select
                    value={col.type}
                    onChange={(v) => setCols((cur) => cur.map((x, i) => (i === idx ? {
                      ...x,
                      type: v as FieldSpec["type"],
                      optionsText: v === "enum" && !x.optionsText ? "待处理, 进行中, 已完成" : x.optionsText,
                    } : x)))}
                    options={FIELD_TYPE_OPTIONS}
                    disabled={busy}
                  />
                </div>
                {cols.length > 1 && (
                  <button
                    type="button"
                    className="icon-btn h-7 w-7 shrink-0"
                    aria-label="移除该列"
                    disabled={busy}
                    onClick={() => setCols((cur) => cur.filter((_, i) => i !== idx))}
                  >
                    <X className="h-3.5 w-3.5" aria-hidden />
                  </button>
                )}
              </div>
              {col.type === "enum" && (
                <input
                  className="input h-7 text-[12px]"
                  value={col.optionsText}
                  placeholder="单选选项，用逗号分隔，如：待处理, 进行中, 已完成"
                  disabled={busy}
                  onChange={(e) => setCols((cur) => cur.map((x, i) => (i === idx ? { ...x, optionsText: e.target.value } : x)))}
                />
              )}
            </div>
          ))}
        </div>
        <Field label="字段默认 AI 权限">
          <Select value={defaultAiAccess} onChange={(v) => setDefaultAiAccess(v as FieldAiAccess)} options={AI_OPTIONS} disabled={busy} />
        </Field>
        <label className="flex items-center justify-between py-1 text-[13px]">
          <span>允许 AI 员工访问</span>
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

function ImportCsvModal({ conn, table, fields, onClose, onImported }: {
  conn: DeviceConn; table: WikiTable; fields: FieldSpec[];
  onClose: () => void; onImported: (rows: WikiTableRow[], rev: string) => void;
}) {
  const editableFields = useMemo(() => fields.filter((f) => f.editable !== false), [fields]);
  const [rawText, setRawText] = useState("");
  const [mapping, setMapping] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [err, setErr] = useState("");

  const parsed = useMemo(() => parseCsv(rawText), [rawText]);
  const headers = parsed[0] ?? [];
  const dataRows = useMemo(() => parsed.slice(1), [parsed]);

  const autoMap = useCallback((cols: string[]) => {
    const used = new Set<string>();
    return cols.map((h) => {
      const clean = h.trim().toLowerCase();
      const hit = editableFields.find((f) => !used.has(f.name) && (f.label.trim().toLowerCase() === clean || f.name.toLowerCase() === clean));
      if (hit) { used.add(hit.name); return hit.name; }
      return "";
    });
  }, [editableFields]);

  useEffect(() => {
    setMapping(autoMap(headers));
  }, [headers.join("\u0000"), autoMap]); // eslint-disable-line react-hooks/exhaustive-deps

  const onFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setRawText(typeof reader.result === "string" ? reader.result : "");
      setErr("");
    };
    reader.readAsText(file, "utf-8");
  };

  const mappedCount = mapping.filter(Boolean).length;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!dataRows.length) { setErr("请先上传 CSV 文件或粘贴表格内容（首行为表头）"); return; }
    if (!mappedCount) { setErr("请至少将一列映射到表格字段"); return; }
    const specByName = new Map(editableFields.map((f) => [f.name, f]));
    setBusy(true);
    setErr("");
    setProgress({ done: 0, total: dataRows.length });
    const created: WikiTableRow[] = [];
    let latestRev = table.revision;
    let failed = 0;
    for (let i = 0; i < dataRows.length; i++) {
      const row = dataRows[i];
      const values: Record<string, unknown> = {};
      mapping.forEach((fieldName, colIdx) => {
        if (!fieldName) return;
        const spec = specByName.get(fieldName);
        if (!spec) return;
        const v = coerceCsvCell(spec, row[colIdx] ?? "");
        if (v !== undefined) values[fieldName] = v;
      });
      if (!Object.keys(values).length) {
        setProgress({ done: i + 1, total: dataRows.length });
        continue;
      }
      try {
        const res = await conn.client.createWikiTableRow(table.id, { values });
        created.push(res.row);
        latestRev = res.revision;
      } catch {
        failed++;
      }
      setProgress({ done: i + 1, total: dataRows.length });
    }
    setBusy(false);
    if (created.length) {
      toast(failed ? `已导入 ${created.length} 条，${failed} 条跳过` : `已导入 ${created.length} 条记录`, "ok");
      onImported(created, latestRev);
    } else {
      setErr(failed ? `${failed} 条记录均未通过字段校验，请检查必填项或选项值` : "未识别到可导入的数据行");
    }
  };

  return (
    <Modal open onClose={() => !busy && onClose()} title={`导入数据 · ${table.title}`} width={580}>
      <form className="space-y-3" onSubmit={submit}>
        {err && <p className="text-[13px] text-danger" role="alert">{err}</p>}
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] text-muted">上传 CSV 文件，或直接从表格软件复制粘贴（首行为列名）</span>
          <label className="btn-outline h-7 shrink-0 cursor-pointer px-2.5 text-[12px]">
            <Upload className="h-3.5 w-3.5" aria-hidden />选择文件
            <input type="file" accept=".csv,.tsv,.txt" className="hidden" disabled={busy} onChange={onFile} />
          </label>
        </div>
        <textarea
          className="input min-h-[108px] py-2 font-mono text-[12px] leading-5"
          placeholder={"客户 / 项目,状态,合同金额\n示例项目,交付中,185000"}
          value={rawText}
          disabled={busy}
          onChange={(e) => { setRawText(e.target.value); setErr(""); }}
        />
        {headers.length > 0 && (
          <div className="space-y-2 rounded-lg border border-line p-3">
            <div className="flex items-center justify-between text-[12px]">
              <span className="font-medium text-fg">列映射</span>
              <span className="tabular-nums text-faint">共 {dataRows.length} 行 · 已匹配 {mappedCount} / {headers.length} 列</span>
            </div>
            <div className="grid max-h-44 grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2">
              {headers.map((h, i) => (
                <div key={`${i}:${h}`} className="flex items-center gap-1.5 text-[12px]">
                  <span className="w-24 shrink-0 truncate text-muted" title={h}>{h || `第 ${i + 1} 列`}</span>
                  <span className="text-faint">→</span>
                  <div className="min-w-0 flex-1">
                    <Select
                      aria-label={`映射 ${h}`}
                      className="h-7 text-[12px]"
                      disabled={busy}
                      value={mapping[i] ?? ""}
                      onChange={(v) => setMapping((cur) => cur.map((x, idx) => (idx === i ? v : x)))}
                      options={[
                        { value: "", label: "忽略此列", muted: true },
                        ...editableFields.map((f) => ({ value: f.name, label: f.label })),
                      ]}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="flex items-center justify-end gap-2 pt-1">
          {progress && busy && <span className="mr-auto text-[12px] tabular-nums text-muted">导入中 {progress.done} / {progress.total}…</span>}
          <button type="button" className="btn-outline" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="btn-primary" disabled={busy || !dataRows.length || !mappedCount}>
            {busy && <Spinner className="h-3.5 w-3.5" />}导入 {dataRows.length > 0 ? `${dataRows.length} 条` : ""}
          </button>
        </div>
      </form>
    </Modal>
  );
}
