// 文档内嵌的活数据表（类似 Linked Database）：按 source 挂载知识库数据表或联系人，复用 DataTable 的全部视图能力
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertCircle, Table2, Users } from "lucide-react";
import {
  ApiError, channelLabel, errCode, errText, formatValue, isUnconfirmed, rowFieldCompatible, useConnections, useDeviceConn, useMergedConvs, useScopeFields,
  type Contact, type DeviceConn, type DeviceKey, type FieldSpec, type ScopedConversation, type TableLayoutId, type TableView, type WikiTable, type WikiTableRow,
} from "../core";
import { Avatar, ChannelTag, Empty, go, href, Modal, relTime, Spinner, toast } from "../ui";
import { convStatus, Pill, type Tone } from "../pages/Profile";
import DataTable, { colKind, type DataCol } from "./DataTable";
import { LAYOUT_PLUGINS, SidePeekDrawer } from "./TablePlugins";

// ---------------------------------------------------------------- 嵌入块描述

export interface TableEmbedSpec {
  source: string;
  view?: string;
  layout?: TableLayoutId;
  group_by?: string;
  title?: string;
}

const SOURCE_RE = /^(?:system:contacts|contacts|wiki_table:[a-z0-9][a-z0-9_-]{0,47}|[a-z0-9][a-z0-9_-]{0,47})$/;
const LAYOUT_IDS = new Set<string>(LAYOUT_PLUGINS.map((p) => p.id));
const isContactsSource = (s: string) => s === "contacts" || s === "system:contacts";

/**
 * 解析嵌入块内容。支持三种写法：
 * JSON（{"source":"wiki_table:prices","layout":"board"}）、逐行 key: value、只写数据源。
 */
export function parseTableEmbedSpec(raw: string): TableEmbedSpec | null {
  const text = raw.trim();
  if (!text) return null;
  let rec: Record<string, unknown> = {};
  if (text.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      rec = parsed as Record<string, unknown>;
    } catch { return null; }
  } else if (/^[\w:-]+$/.test(text)) rec = { source: text };
  else {
    for (const line of text.split(/\r?\n|;/)) {
      const m = /^\s*([a-z_]+)\s*[:=]\s*(.*?)\s*$/i.exec(line);
      if (m) rec[m[1].toLowerCase()] = m[2].replace(/^(["'])(.*)\1$/, "$2");
    }
  }
  const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
  const source = str(rec.source ?? rec.table ?? rec.table_id, 64);
  if (!source || !SOURCE_RE.test(source)) return null;
  const layout = str(rec.layout, 16);
  const spec: TableEmbedSpec = { source };
  const view = str(rec.view, 64), group = str(rec.group_by ?? rec.group, 64), title = str(rec.title, 80);
  if (view) spec.view = view;
  if (layout && LAYOUT_IDS.has(layout)) spec.layout = layout as TableLayoutId;
  if (group) spec.group_by = group;
  if (title) spec.title = title;
  return spec;
}

// ---------------------------------------------------------------- 外框与占位

function Frame({ children, busy }: { children: ReactNode; busy?: boolean }) {
  return <div aria-busy={busy || undefined} className="my-4 overflow-hidden rounded-xl border border-line bg-panel">{children}</div>;
}

/** 与 DataTable 内嵌外框同高，加载完成时不跳动 */
function Skeleton() {
  return <Frame busy>
    <div className="animate-pulse">
      <div className="flex min-h-10 items-center gap-2 px-3 pt-1.5">
        <span className="h-4 w-4 rounded bg-hover" /><span className="h-3 w-28 rounded bg-hover" />
      </div>
      <div className="flex h-10 items-center gap-3 border-b border-line px-4">
        <span className="h-3 w-14 rounded bg-hover" /><span className="h-3 w-10 rounded bg-hover opacity-60" />
      </div>
      {[0, 1, 2, 3].map((i) => <div key={i} className="flex h-[38px] items-center gap-6 border-b border-line px-4 last:border-b-0">
        <span className="h-3 rounded bg-hover" style={{ width: `${28 - i * 4}%` }} />
        <span className="h-3 w-16 rounded bg-hover opacity-60" />
        <span className="h-3 w-10 rounded bg-hover opacity-60" />
      </div>)}
    </div>
  </Frame>;
}

function Notice({ icon, title, detail, action }: { icon: ReactNode; title: string; detail?: string; action?: ReactNode }) {
  return <Frame>
    <div className="flex items-center gap-3 px-4 py-3.5">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line text-faint" aria-hidden>{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium">{title}</div>
        {detail && <div className="truncate font-mono text-2xs text-faint">{detail}</div>}
      </div>
      {action}
    </div>
  </Frame>;
}

const connSig = (c: DeviceConn | undefined) => (c ? `${c.identityKey}:${c.generation}:${c.status.phase}` : "");

// ---------------------------------------------------------------- 知识库数据表

type WikiRow = WikiTableRow & { body?: unknown };
const rowBody = (r: WikiTableRow) => { const b = (r as WikiRow).body; return typeof b === "string" ? b : ""; };
const isView = (v: unknown): v is TableView =>
  !!v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string" && typeof (v as { name?: unknown }).name === "string";
/** 服务端支持多视图时返回视图列表；旧服务端没有这一项，视图留在本机 */
const tableViews = (t: WikiTable): TableView[] | undefined => {
  const v = (t as WikiTable & { views?: unknown }).views;
  return Array.isArray(v) ? v.filter(isView) : undefined;
};

function useWikiTable(conn: DeviceConn | undefined, tid: string) {
  const [state, setState] = useState<{ table: WikiTable | null; error: string | null; missing: boolean }>({ table: null, error: null, missing: false });
  const connRef = useRef(conn);
  connRef.current = conn;
  const gen = useRef(0);
  const load = useCallback(async () => {
    const c = connRef.current;
    if (!c) return;
    const g = ++gen.current;
    try {
      const table = await c.client.wikiTable(tid);
      if (g === gen.current) setState({ table, error: null, missing: false });
    } catch (e) {
      if (g !== gen.current) return;
      const missing = e instanceof ApiError && e.status === 404;
      setState((s) => ({ table: missing ? null : s.table, error: missing ? null : errText(e), missing }));
    }
  }, [tid]);
  const sig = connSig(conn);
  useEffect(() => {
    const c = connRef.current;
    setState({ table: null, error: null, missing: false });
    if (!c || c.status.phase !== "online") return;
    void load();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = () => { clearTimeout(timer); timer = setTimeout(() => void load(), 250); };
    const offs = [
      c.events.onEvent((e) => { if (e.type === "wiki" && "table_id" in e && e.table_id === tid) soon(); }),
      c.events.onReconnect(soon),
    ];
    return () => { clearTimeout(timer); offs.forEach((off) => off()); };
  }, [sig, tid, load]);
  const setTable = (fn: (t: WikiTable) => WikiTable) => setState((s) => (s.table ? { ...s, table: fn(s.table) } : s));
  return { ...state, load, setTable };
}

function WikiTableEmbed({ tid, spec, device }: { tid: string; spec: TableEmbedSpec; device?: DeviceKey }) {
  const conn = useDeviceConn(device);
  const { table, error, missing, load, setTable } = useWikiTable(conn, tid);
  const [peekId, setPeekId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<WikiTableRow | null>(null);
  const [busy, setBusy] = useState(false);
  const fields = useMemo(() => table?.fields.filter((f) => !f.hidden) ?? [], [table]);
  const cols = useMemo(() => fields.map((f): DataCol => ({ key: f.name, label: f.label, kind: colKind(f), spec: f, options: f.options })), [fields]);
  const primary = fields[0];
  const views = useMemo(() => (table ? tableViews(table) : undefined), [table]);
  const initialViewId = useMemo(() => (spec.view ? views?.find((v) => v.id === spec.view || v.name === spec.view)?.id ?? spec.view : undefined), [views, spec.view]);
  const searchText = useMemo(() => {
    const cache = new WeakMap<WikiTableRow, string>();
    return (row: WikiTableRow) => {
      let text = cache.get(row);
      if (text === undefined) {
        text = fields.map((f) => formatValue(f, row.values[f.name])).join("\n").toLowerCase();
        cache.set(row, text);
      }
      return text;
    };
  }, [fields]);

  if (!conn) return <Notice icon={<Table2 className="h-4 w-4" />} title="设备未连接" detail={spec.source} />;
  if (missing) return <Notice icon={<Table2 className="h-4 w-4" />} title="数据表不存在" detail={spec.source} />;
  if (!table) return error
    ? <Notice icon={<AlertCircle className="h-4 w-4" />} title="数据表加载失败" detail={error}
      action={<button type="button" className="btn-outline h-8 shrink-0" onClick={() => void load()}>重试</button>} />
    : <Skeleton />;

  const canWrite = conn.canOperate;
  const label = (row: WikiTableRow) => {
    const v = primary ? row.values[primary.name] : undefined;
    return primary && v !== undefined && v !== null && v !== "" ? formatValue(primary, v) : "未命名";
  };
  const applyRow = (row: WikiTableRow, revision?: string) =>
    setTable((t) => ({ ...t, ...(revision ? { revision } : {}), rows: t.rows.some((r) => r.id === row.id) ? t.rows.map((r) => (r.id === row.id ? row : r)) : [...t.rows, row] }));
  const patchRow = async (row: WikiTableRow, values: Record<string, unknown>, expected?: Record<string, unknown>, body?: string) => {
    // body 是行内备注，写在同一个接口里
    const payload = body === undefined ? { values, expected } : { values, expected, body };
    const res = await conn.client.patchWikiTableRow(tid, row.id, payload);
    applyRow(res.row, res.revision);
  };
  const saveCell = async (row: WikiTableRow, key: string, fieldLabel: string, value: unknown, original: unknown) => {
    try {
      await patchRow(row, { [key]: value }, { [key]: original ?? null });
    } catch (e) {
      if (errCode(e) === "ROW_CONFLICT") {
        void load();
        toast(`「${label(row)}」的${fieldLabel}刚被别人修改过，已显示最新内容，请重新编辑`, "error");
        return;
      }
      if (isUnconfirmed(e)) void load();
      throw e;
    }
  };
  const quickAdd = async (prefill?: Record<string, unknown>) => {
    const values: Record<string, unknown> = { ...prefill };
    if (primary?.required && colKind(primary) === "text" && values[primary.name] === undefined) values[primary.name] = "未命名";
    try {
      const res = await conn.client.createWikiTableRow(tid, { values });
      applyRow(res.row, res.revision);
      setPeekId(res.row.id);
    } catch (e) {
      toast(`没有新建：${errText(e)}`, "error");
    }
  };
  const removeRows = async (targets: WikiTableRow[]) => {
    const failed: string[] = [];
    for (const row of targets) {
      try {
        await conn.client.deleteWikiTableRow(tid, row.id);
        setTable((t) => ({ ...t, rows: t.rows.filter((r) => r.id !== row.id) }));
      } catch { failed.push(label(row)); }
    }
    if (failed.length) throw new Error(`${failed.length} 条没有删除：${failed.slice(0, 5).join("、")}`);
  };
  const peekRow = peekId ? table.rows.find((r) => r.id === peekId) : undefined;
  const title = spec.title || table.title;

  return <>
    <DataTable<WikiTableRow>
      embedded
      storageKey={`wiki-embed:v1:${conn.identityKey}:${tid}:${spec.view ?? ""}:${spec.layout ?? ""}`}
      rows={table.rows} cols={cols} primaryKey={primary?.name}
      rowKey={(r) => r.id} rowLabel={label} searchText={searchText}
      cellValue={(r, col) => r.values[col.key]}
      unitLabel="条" itemNoun="记录" searchPlaceholder="搜索"
      renderHeaderLeft={(info) => <>
        <Table2 className="h-4 w-4 shrink-0 text-faint" aria-hidden />
        <span className="min-w-0 truncate text-[14px] font-semibold">{title}</span>
        <span className="shrink-0 text-[12px] tabular-nums text-faint">{info.countText}</span>
      </>}
      fullscreenHref={href("wiki", `table:${tid}`, conn.key)}
      externalViews={views}
      initialViewId={initialViewId} initialLayout={spec.layout} initialGroupBy={spec.group_by}
      onUpsertView={canWrite && views ? async (v) => {
        const next = await conn.client.upsertWikiTableView(tid, { view: v as unknown as Record<string, unknown> });
        setTable(() => next);
      } : undefined}
      onDeleteView={canWrite && views ? async (id) => {
        const next = await conn.client.deleteWikiTableView(tid, id);
        setTable(() => next);
      } : undefined}
      getRowBody={rowBody}
      canEditCell={(_, col) => canWrite && col.spec?.editable !== false}
      onSaveCell={(row, col, value, original) => saveCell(row, col.key, col.label, value, original)}
      onBulkPatchRow={canWrite ? (row, f, value) => patchRow(row, { [f.name]: value }) : undefined}
      onBulkDeleteRows={canWrite ? removeRows : undefined}
      onRowDelete={canWrite ? setDeleting : undefined}
      onOpenPeek={(row) => setPeekId(row.id)}
      onQuickAdd={canWrite ? (prefill) => void quickAdd(prefill) : undefined}
      csvFilename={`${table.title}-${new Date().toISOString().slice(0, 10)}.csv`}
    />
    {peekRow && <SidePeekDrawer
      tableTitle={table.title} fields={fields} values={peekRow.values} body={rowBody(peekRow)} canWrite={canWrite} device={conn.key}
      onClose={() => setPeekId(null)}
      onPatchField={async (f: FieldSpec, next: unknown, original: unknown) => {
        try { await saveCell(peekRow, f.name, f.label, next, original); } catch (e) { toast(`${f.label}没有保存：${errText(e)}`, "error"); throw e; }
      }}
      onSaveBody={async (next: string) => {
        try { await patchRow(peekRow, {}, undefined, next); } catch (e) { toast(`备注没有保存：${errText(e)}`, "error"); throw e; }
      }}
      onDelete={canWrite ? () => setDeleting(peekRow) : undefined}
    />}
    {deleting && <Modal open width={400} title={`删除「${label(deleting)}」？`} onClose={() => !busy && setDeleting(null)}>
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" disabled={busy} onClick={() => setDeleting(null)}>取消</button>
        <button type="button" className="btn-danger" disabled={busy} onClick={async () => {
          setBusy(true);
          try {
            await removeRows([deleting]);
            if (peekId === deleting.id) setPeekId(null);
            setDeleting(null);
          } catch (e) { toast(errText(e), "error"); } finally { setBusy(false); }
        }}>{busy && <Spinner className="h-3.5 w-3.5" />}删除</button>
      </div>
    </Modal>}
  </>;
}

// ---------------------------------------------------------------- 联系人

type Meta = Record<string, unknown>;
interface ContactRow { c: ScopedConversation; meta: Meta; status: { label: string; tone: Tone } }
const NAME = "@name", STATUS = "@status", CHANNEL = "@channel", UPDATED = "@updated";
const STATUS_ORDER = ["待人工", "待审批", "人工接管", "人机交互", "AI 接待", "已解决"];
const NO_META: Meta = {};
const situation = (c: ScopedConversation): ContactRow["status"] =>
  !c.open_handoff && c.has_draft && c.status !== "resolved" ? { label: "待审批", tone: "blue" } : convStatus(c.status, c.open_handoff);
/** 会话列表里的阶段、渠道、标签比档案总表更新 */
const metaValue = ({ c, meta }: ContactRow, name: string): unknown =>
  name === "stage" ? c.stage || meta.stage : name === "channel" ? c.channel : name === "tags" ? meta.tags ?? c.tags : meta[name];

/** 各设备的档案字段；档案或字段变化时合并请求 */
function useBoardMetas(conns: readonly DeviceConn[]) {
  const [metas, setMetas] = useState<Record<string, ReadonlyMap<string, Meta>>>({});
  const sig = conns.map(connSig).join("|");
  const connsRef = useRef(conns);
  connsRef.current = conns;
  useEffect(() => {
    let stopped = false;
    const offs: (() => void)[] = [];
    for (const c of connsRef.current) {
      if (c.status.phase !== "online") continue;
      const key = c.identityKey, generation = c.generation;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const load = async () => {
        timer = undefined;
        try {
          const board = await c.client.board();
          if (stopped || generation !== c.generation) return;
          c.workspace.learn(board.schema);
          setMetas((m) => ({ ...m, [key]: new Map(board.rows.map((r) => [r.contact_id, r.meta])) }));
        } catch { /* 档案字段读不到时只显示会话信息 */ }
      };
      const soon = () => { if (!timer && !stopped) timer = setTimeout(() => void load(), 1500); };
      void load();
      offs.push(
        c.events.onEvent((e) => { if (e.type === "contact" || e.type === "client_schema") soon(); }),
        c.events.onReconnect(soon),
        () => clearTimeout(timer),
      );
    }
    return () => { stopped = true; offs.forEach((off) => off()); };
  }, [sig]);
  const put = (key: string, contact: Contact) =>
    setMetas((m) => ({ ...m, [key]: new Map(m[key] ?? []).set(contact.id, contact.meta) }));
  return { metas, put };
}

function ContactsEmbed({ spec, device }: { spec: TableEmbedSpec; device?: DeviceKey }) {
  const { scoped, scope, error } = useMergedConvs();
  const fields = useScopeFields();
  const connections = useConnections();
  const conns = useMemo(() => connections.filter((c) => c.enabled && (device ? c.key === device : scope === "all" || c.key === scope)), [connections, scope, device]);
  const boards = useBoardMetas(conns);
  const connOf = (row: ContactRow) => connections.find((c) => c.key === row.c.device);
  const cols = useMemo((): DataCol[] => [
    { key: NAME, label: "姓名", kind: "text", defaultWidth: 200 },
    { key: STATUS, label: "状态", kind: "enum", options: STATUS_ORDER, defaultWidth: 100 },
    ...fields.filter((f) => !["id", "name", "channel"].includes(f.name)).map((f): DataCol => ({ key: f.name, label: f.label, kind: colKind(f), spec: f, options: f.options })),
    { key: CHANNEL, label: "渠道", kind: "enum" },
    { key: UPDATED, label: "更新时间", kind: "date", defaultWidth: 104 },
  ], [fields]);
  const rows = useMemo(() => {
    if (!scoped) return null;
    const byDevice = new Map(conns.map((c) => [c.key, boards.metas[c.identityKey]]));
    return scoped.filter((c) => !device || c.device === device)
      .map((c): ContactRow => ({ c, meta: byDevice.get(c.device)?.get(c.contact_id) ?? NO_META, status: situation(c) }));
  }, [scoped, conns, boards.metas, device]);
  const searchText = useMemo(() => {
    const cache = new WeakMap<Meta, string>();
    return ({ c, meta }: ContactRow) => {
      let text = meta === NO_META ? "" : cache.get(meta);
      if (text === undefined) {
        text = fields.map((f) => formatValue(f, meta[f.name])).join("\n").toLowerCase();
        cache.set(meta, text);
      }
      return `${c.name}\n${c.contact_id}\n${c.stage ?? ""}\n`.toLowerCase() + text;
    };
  }, [fields]);
  const cellValue = (row: ContactRow, col: DataCol): unknown => {
    switch (col.key) {
      case NAME: return row.c.name;
      case STATUS: return row.status.label;
      case CHANNEL: return channelLabel(row.c.channel);
      case UPDATED: return row.c.updated_at * 1000;
    }
    return col.spec && rowFieldCompatible(conns, row.c.device, col.spec) ? metaValue(row, col.key) : undefined;
  };
  const canEdit = (row: ContactRow, col: DataCol) => !!col.spec?.editable && !!connOf(row)?.canOperate && rowFieldCompatible(conns, row.c.device, col.spec);
  const patch = async (row: ContactRow, name: string, value: unknown, expected?: unknown) => {
    const conn = connOf(row);
    if (!conn) throw new Error("设备未连接");
    const contact = await conn.client.patchContact(row.c.contact_id, { [name]: value }, expected === undefined ? undefined : { [name]: expected ?? null });
    boards.put(conn.identityKey, contact);
    conn.events.emit({ type: "contact", contact_id: contact.id });
  };
  const reachable = conns.some((c) => c.status.phase === "online" || c.status.phase === "connecting");
  const scopeDevice = device ?? (scope === "all" ? undefined : scope);

  return <DataTable<ContactRow>
    embedded
    storageKey={`contacts-embed:v1:${device ?? String(scope)}:${spec.view ?? ""}:${spec.layout ?? ""}`}
    rows={rows} cols={cols} primaryKey={NAME}
    defaultHidden={fields.filter((f) => !f.in_table).map((f) => f.name)}
    rowKey={(r) => r.c.refKey} rowLabel={(r) => r.c.name} searchText={searchText} cellValue={cellValue}
    rowClassName={(r) => r.c.status === "resolved" && "db-tr-done"}
    unitLabel="位" itemNoun="联系人" searchPlaceholder="搜索联系人"
    renderHeaderLeft={(info) => <>
      <Users className="h-4 w-4 shrink-0 text-faint" aria-hidden />
      <span className="min-w-0 truncate text-[14px] font-semibold">{spec.title || "联系人"}</span>
      <span className="shrink-0 text-[12px] tabular-nums text-faint">{info.countText}</span>
    </>}
    fullscreenHref={href("wiki", "table:__contacts__", scopeDevice)}
    initialViewId={spec.view} initialLayout={spec.layout} initialGroupBy={spec.group_by}
    loading={reachable}
    emptyRows={rows === null
      ? <Empty icon={<Users className="h-6 w-6" />} title="设备未连接" />
      : error ? <Empty icon={<Users className="h-6 w-6" />} title="联系人加载失败"><div className="text-2xs text-faint">{error}</div></Empty>
      : <Empty icon={<Users className="h-6 w-6" />} title="还没有联系人" />}
    renderCell={(row, col, value) => {
      switch (col.key) {
        case NAME: return <span className="flex min-w-0 items-center gap-2">
          <Avatar name={row.c.name} size={20} /><span className="min-w-0 truncate font-medium">{row.c.name}</span>
        </span>;
        case STATUS: return <Pill tone={row.status.tone}>{row.status.label}</Pill>;
        case CHANNEL: return <ChannelTag channel={row.c.channel} />;
        case UPDATED: return <span className="tabular-nums text-faint">{typeof value === "number" ? relTime(row.c.updated_at) : null}</span>;
      }
      return undefined;
    }}
    formatCsvCell={(row, col, raw) => (col.key === UPDATED ? new Date(row.c.updated_at * 1000).toLocaleString("zh-CN") : col.spec ? formatValue(col.spec, raw) : raw == null ? "" : String(raw))}
    canEditCell={canEdit}
    onSaveCell={async (row, col, value, original) => {
      const conn = connOf(row);
      try {
        await patch(row, col.key, value, original);
      } catch (e) {
        const latest = errCode(e) === "CONTACT_CONFLICT" ? (e as ApiError).data?.contact as Contact | undefined : undefined;
        if (latest && conn) {
          boards.put(conn.identityKey, latest);
          toast(`「${row.c.name}」的${col.label}刚被别人修改过，已显示最新内容，请重新编辑`, "error");
          return;
        }
        if (isUnconfirmed(e)) conn?.events.emit({ type: "contact", contact_id: row.c.contact_id });
        throw e;
      }
    }}
    onBulkPatchRow={(row, f, value) => patch(row, f.name, value)}
    onOpenPeek={(row) => go("contacts", row.c.contact_id, row.c.device)}
    csvFilename={`联系人-${new Date().toISOString().slice(0, 10)}.csv`}
  />;
}

// ---------------------------------------------------------------- 入口

export default function EmbeddedTableView({ spec, device }: { spec: TableEmbedSpec; device?: DeviceKey }) {
  const source = spec.source.trim();
  if (isContactsSource(source)) return <ContactsEmbed spec={spec} device={device} />;
  const tid = source.startsWith("wiki_table:") ? source.slice("wiki_table:".length) : source;
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(tid)) return <Notice icon={<Table2 className="h-4 w-4" />} title="数据表不存在" detail={source} />;
  return <WikiTableEmbed key={`${device ?? ""}:${tid}`} tid={tid} spec={spec} device={device} />;
}
