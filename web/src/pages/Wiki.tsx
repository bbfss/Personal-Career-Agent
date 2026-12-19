// 知识库：左侧分类与文档目录，右侧阅读或编辑；手机为「目录 → 阅读 → 编辑」
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, BookOpen, ChevronDown, ChevronLeft, ChevronRight, Copy, FileText, Network, Pencil, Plus, Search, Table2, Tags, Trash2, Undo2, Users, X } from "lucide-react";
import {
  adaptLegacyDoc, adaptLegacyWiki, ApiError, carryCategory, createTargetState, DeviceContext, errCode, errText, fmtSize, groupByCategory, isUnconfirmed,
  legacyWikiCategories, makeRef, mergeCategories, mergeSources, platform, refKey, requestIds, resolveListSelection, routeWriteScope, supports, useConnections,
  useConvStore, useDeviceConn, useDeviceKey, useDeviceResources, useMergedConvs, useResourceScope, useScopedConns, useWriteTarget, utf8Bytes, WIKI_MAX_BYTES, workspaceView,
  type DeviceConn, type DeviceKey, type HeldSelection, type ResourceSource, type ResourceSpec, type Sourced, type WikiCategoriesPayload, type WikiCategory,
  type WikiDoc, type WikiEntry, type WikiHit, type WikiTableSummary, type WriteTarget,
} from "../core";
import {
  cx, Empty, go, guardLeave, href, Markdown, Modal, NoWriteTarget, Select, SourceBadge, SourceEmpty, SourceErrors, Spinner, Switch, toast, useDebounced,
  useLeaveGuard, useMedia,
} from "../ui";
import { Field, WriteTargetField } from "./Inbox";
import { CompanyQueue, QueueEntry, useCompanyProposals } from "./Proposals";
import { NewTableModal, WikiTablePane } from "./WikiTable";
import { Floating, MenuItem } from "../components/DataTable";

const ContactsView = lazy(() => import("./Contacts"));
const CONTACTS_TABLE_ROUTE = "table:__contacts__";

const NEW_DOC = "new";
const TABLE_PREFIX = "table:";
const UNSORTED = "未分类";
const isTableRoute = (id?: string) => !!id && id.startsWith(TABLE_PREFIX);

// 上次阅读的文档，按设备身份记在内存里，最近读过的排在最后
const lastRead = new Map<string, string>();

// 未保存的草稿，按设备身份 + 路径记在内存里；页面重建后仍在，刷新即清空
interface Draft { base: WikiDoc | null; title: string; category: string; agent_access: boolean; body: string }
const drafts = new Map<string, Draft>();
const draftKey = (conn: DeviceConn, path: string) => `${conn.identityKey}\u0000${path}`;

interface Library { entries: WikiEntry[]; categories: WikiCategoriesPayload; tables: WikiTableSummary[]; tablesEnabled: boolean }

/** 每台设备的目录、分类与多维表格插件状态 */
const LIBRARY: ResourceSpec<Library> = {
  stale: (e) => (e.type === "wiki" && !e.table_row) || (e.type === "plugin" && (!e.id || e.id === "tables")),
  async load(conn) {
    if (supports(conn, "wiki_write_v1")) {
      const hasTablesCap = supports(conn, "wiki_tables_v1") === true;
      const [entries, categories, tables, tablesEnabled] = await Promise.all([
        conn.client.wiki(),
        conn.client.wikiCategories(),
        hasTablesCap ? conn.client.wikiTables().catch(() => []) : Promise.resolve([]),
        hasTablesCap
          ? conn.client.plugins().then((list) => {
            const p = list.find((item) => item.id === "tables");
            return p ? p.status === "enabled" : true;
          }).catch(() => true)
          : Promise.resolve(false),
      ]);
      return { entries, categories, tables, tablesEnabled };
    }
    const entries = (await conn.client.wiki()).map((e) => adaptLegacyWiki(e));
    return { entries, categories: { revision: "", items: legacyWikiCategories(entries) }, tables: [], tablesEnabled: false };
  },
};
/** 每台设备各自搜索，先返回的先显示 */
const searchSpec = (q: string): ResourceSpec<WikiHit[]> => ({
  stale: (e) => e.type === "wiki" && !e.table_row,
  load: async (conn) => {
    const r = await conn.client.wikiSearch(q);
    return r.ok ? r.result ?? [] : [];
  },
});
const NO_CONNS: DeviceConn[] = [];
const NO_CATEGORIES: WikiCategory[] = [];
const canWriteWiki = (conn: DeviceConn) => conn.canOperate && supports(conn, "wiki_write_v1") === true;
const isOutdated = (conn: DeviceConn) => supports(conn, "wiki_write_v1") === false;

export default function Wiki({ routeId }: { routeId?: string }) {
  const routeDevice = useDeviceKey();
  const connections = useConnections();
  const scope = useResourceScope();
  const conns = useScopedConns();
  const create = createTargetState(conns, scope, routeDevice, canWriteWiki);
  const { sources, reload, update } = useDeviceResources(conns, LIBRARY);
  const [q, setQ] = useState("");
  const dq = useDebounced(q.trim(), 300);
  const search = useDeviceResources(dq ? conns : NO_CONNS, useMemo(() => searchSpec(dq), [dq]));
  const hits = useMemo(
    () => mergeSources(search.sources, (list) => list, (h) => h.path).sort((a, b) => b.score - a.score),
    [search.sources],
  );
  const [managing, setManaging] = useState(false);
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [creatingTable, setCreatingTable] = useState(false);
  const [editing, setEditing] = useState(false);
  const createBtnRef = useRef<HTMLButtonElement>(null);
  const md = useMedia("(min-width: 768px)");

  const queue = useCompanyProposals("wiki_fact");
  const pending = routeId === "pending";
  // 启用岗位模块的设备，岗位文档在岗位页查看
  const entries = useMemo(() => mergeSources(
    sources,
    (library, conn) => workspaceView(conn).modules.includes("jobs") ? library.entries.filter((e) => !e.path.startsWith("jobs/")) : library.entries,
    (e) => e.path,
  ), [sources]);
  const tables = useMemo(() => mergeSources(sources, (library) => library.tables, (t) => `${TABLE_PREFIX}${t.id}`), [sources]);
  const { scoped: scopedConvs } = useMergedConvs();
  const contactsCount = scopedConvs?.length ?? 0;
  const contactsMatched = useMemo(() => !!dq && "联系人档案 contacts 客户".includes(dq.toLowerCase()), [dq]);
  const tableHits = useMemo(() => {
    if (!dq) return [];
    const kw = dq.toLowerCase();
    return tables.filter((t) => `${t.title} ${t.description}`.toLowerCase().includes(kw));
  }, [tables, dq]);
  const libraryOf = (device?: DeviceKey) => sources.find((s) => s.conn.key === device)?.data ?? null;
  const groups = useMemo(
    () => groupByCategory(entries, (device) => sources.find((s) => s.conn.key === device)?.data?.categories.items ?? NO_CATEGORIES),
    [entries, sources],
  );

  // 地址指定的文档按地址里的设备打开；没有指定时，电脑恢复上次阅读的文档，编辑期间锁定原设备和文档
  const held = useRef<HeldSelection>();
  const restored = routeId || !md ? undefined : resolveListSelection(
    held.current, editing, entries,
    [...lastRead].reverse().flatMap(([identity, path]) => entries.find((e) => e.conn.identityKey === identity && e.path === path) ?? [])[0],
    (e) => e.path,
  );
  if (restored) held.current = restored;
  else if (routeId && routeId !== NEW_DOC && !pending) held.current = { device: routeDevice, id: routeId, refKey: refKey(makeRef(routeDevice, routeId)) };
  const device = routeId ? routeDevice : restored?.device ?? routeDevice;
  const current = pending ? undefined : routeId ?? restored?.id;
  const conn = connections.find((c) => c.key === device);
  const identity = conn?.identityKey ?? device;
  const tableTargetConn = useMemo(() => {
    const canTable = (c: DeviceConn) => {
      if (!canWriteWiki(c) || supports(c, "wiki_tables_v1") !== true) return false;
      const lib = sources.find((s) => s.conn.key === c.key)?.data;
      return lib ? lib.tablesEnabled : true;
    };
    const preferred = connections.find((c) => c.key === (conn && canWriteWiki(conn) ? device : create.defaultDevice));
    if (preferred && canTable(preferred)) return preferred;
    return conns.find(canTable) ?? null;
  }, [connections, conns, conn, device, create.defaultDevice, sources]);
  useEffect(() => {
    if (!routeId || routeId === NEW_DOC || pending) return;
    lastRead.delete(identity);
    lastRead.set(identity, routeId);
  }, [identity, routeId, pending]);
  const isCurrent = (doc: { device: DeviceKey; path: string }) => doc.device === device && doc.path === current;
  const newHref = href("wiki", NEW_DOC, create.defaultDevice);
  const back = !md ? () => go("wiki", undefined, device) : undefined;

  return (
    <div className="flex h-full min-h-0">
      {(md || !routeId) && (
        <aside aria-label="文档目录" className="flex min-h-0 w-full shrink-0 flex-col border-r border-line bg-panel md:w-72">
          <div className="app-drag flex h-12 shrink-0 items-center gap-1 border-b border-line pl-4 pr-2">
            <h1 className="mr-auto text-[15px] font-semibold">知识库</h1>
            {create.canCreate && <>
              <button type="button" className="icon-btn" aria-label="管理分类" title="管理分类" onClick={() => setManaging(true)}><Tags className="h-4 w-4" aria-hidden /></button>
              {tableTargetConn ? (
                <button
                  ref={createBtnRef}
                  type="button"
                  className="btn-outline"
                  aria-haspopup="menu"
                  aria-expanded={createMenuOpen}
                  onClick={() => setCreateMenuOpen((v) => !v)}
                >
                  <Plus className="h-4 w-4" aria-hidden />新建<ChevronDown className="h-3.5 w-3.5 text-muted" aria-hidden />
                </button>
              ) : (
                <a className="btn-outline" href={newHref}><Plus className="h-4 w-4" aria-hidden />新建文档</a>
              )}
            </>}
          </div>
          <div className="px-3 pb-2 pt-3">
            <label className="relative block">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden />
              <input className="input h-8 border-transparent bg-hover pl-8 pr-7 focus:bg-panel" type="search" name="wiki-search" placeholder="搜索" aria-label="搜索知识库" value={q} onChange={(e) => setQ(e.target.value)} />
              {q && (
                <button type="button" className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-faint hover:text-fg" onClick={() => setQ("")} aria-label="清除搜索">
                  <X className="h-3.5 w-3.5" aria-hidden />
                </button>
              )}
            </label>
            <QueueEntry target="wiki_fact" open={queue.open} active={pending} />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
            {dq ? <>
              <SourceErrors sources={search.sources} onRetry={(c) => void search.reload(c)} />
              {(tableHits.length > 0 || contactsMatched) && (
                <ul className="mb-2 space-y-0.5">
                  {contactsMatched && (
                    <li>
                      <a href={href("wiki", CONTACTS_TABLE_ROUTE, device)} aria-current={current === CONTACTS_TABLE_ROUTE ? "page" : undefined}
                        className={cx("block w-full rounded-lg px-3 py-2 text-left transition-colors", current === CONTACTS_TABLE_ROUTE ? "bg-select" : "hover:bg-hover")}>
                        <span className="flex items-center gap-1.5 text-[13px] font-medium leading-5">
                          <Users className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
                          <span className="min-w-0 flex-1 truncate">联系人档案</span>
                        </span>
                      </a>
                    </li>
                  )}
                  {tableHits.map((t) => {
                    const tid = `${TABLE_PREFIX}${t.id}`;
                    const active = t.device === device && current === tid;
                    return (
                      <li key={t.refKey}>
                        <a href={href("wiki", tid, t.device)} aria-current={active ? "page" : undefined}
                          className={cx("block w-full rounded-lg px-3 py-2 text-left transition-colors", active ? "bg-select" : "hover:bg-hover")}>
                          <span className="flex items-center gap-1.5 text-[13px] font-medium leading-5">
                            <Table2 className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
                            <span className="min-w-0 flex-1 truncate">{t.title}</span>
                          </span>
                          <SourceBadge conn={t.conn} className="mt-1 max-w-full" />
                        </a>
                      </li>
                    );
                  })}
                </ul>
              )}
              {!hits.length && !tableHits.length && !contactsMatched ? <SourceEmpty sources={search.sources} icon={<Search className="h-6 w-6" />} title="没有结果" />
                : <ul className="space-y-0.5">
                  {hits.map((h) => (
                    <li key={h.refKey}>
                      <a href={href("wiki", h.path, h.device)} aria-current={isCurrent(h) ? "page" : undefined}
                        onClick={(e) => { if (isCurrent(h) && editing) e.preventDefault(); }}
                        className={cx("block w-full rounded-lg px-3 py-2.5 text-left transition-colors", isCurrent(h) ? "bg-select" : "hover:bg-hover")}>
                        <span className="line-clamp-2 text-[13px] font-medium leading-5">{h.title}</span>
                        <span className="mt-1 line-clamp-2 text-[12px] leading-4 text-muted">{h.snippet}</span>
                        <SourceBadge conn={h.conn} className="mt-1 max-w-full" />
                      </a>
                    </li>
                  ))}
                </ul>}
            </> : <>
              <SourceErrors sources={sources} onRetry={(c) => void reload(c)} />
              <section aria-label="数据表" className="mb-1">
                <div className="mt-2 flex items-center gap-1 px-2 py-1.5 text-[12px] font-medium text-faint">
                  <Table2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span>数据表</span>
                  <span className="ml-auto font-normal tabular-nums">{tables.length + 1}</span>
                </div>
                <a href={href("wiki", CONTACTS_TABLE_ROUTE, device)} aria-current={current === CONTACTS_TABLE_ROUTE ? "page" : undefined}
                  onClick={(e) => { if (current === CONTACTS_TABLE_ROUTE && editing) e.preventDefault(); }}
                  className={cx("block w-full rounded-lg py-2 pl-3 pr-3 text-left text-[13px] leading-5 text-fg transition-colors [@media(pointer:coarse)]:min-h-11",
                    current === CONTACTS_TABLE_ROUTE ? "bg-select font-medium" : "hover:bg-hover")}>
                  <div className="flex items-center gap-2">
                    <Users className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
                    <span className="min-w-0 flex-1 truncate">联系人档案</span>
                    <span className="shrink-0 text-[11px] font-normal text-faint tabular-nums">{contactsCount}</span>
                  </div>
                </a>
                {tables.map((t) => {
                  const tid = `${TABLE_PREFIX}${t.id}`;
                  const active = t.device === device && current === tid;
                  return (
                    <a key={t.refKey} href={href("wiki", tid, t.device)} aria-current={active ? "page" : undefined}
                      onClick={(e) => { if (active && editing) e.preventDefault(); }}
                      className={cx("block w-full rounded-lg py-2 pl-3 pr-3 text-left text-[13px] leading-5 text-fg transition-colors [@media(pointer:coarse)]:min-h-11",
                        active ? "bg-select font-medium" : "hover:bg-hover")}>
                      <div className="flex items-center gap-2">
                        <Table2 className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
                        <span className="min-w-0 flex-1 truncate">{t.title}</span>
                        <span className="shrink-0 text-[11px] font-normal text-faint tabular-nums">{t.row_count}</span>
                      </div>
                      <SourceBadge conn={t.conn} className="mt-0.5 max-w-full font-normal" />
                    </a>
                  );
                })}
              </section>
              {!entries.length && !tables.length
                ? <SourceEmpty sources={sources} icon={<BookOpen className="h-6 w-6" />} title="还没有文档">
                  {create.canCreate && (
                    <div className="mt-1 flex items-center justify-center gap-2">
                      <a className="btn-outline" href={newHref}>新建文档</a>
                      {tableTargetConn && (
                        <button type="button" className="btn-outline" onClick={() => setCreatingTable(true)}>新建多维表格</button>
                      )}
                    </div>
                  )}
                </SourceEmpty>
                : groups.map((g) => <CategoryGroup key={g.name} name={g.name || UNSORTED} docs={g.docs} isCurrent={isCurrent} locked={editing} flat={groups.length === 1 && !g.name} />)}
            </>}
          </div>
        </aside>
      )}
      {(md || routeId) && (
        <div className="min-h-0 min-w-0 flex-1 bg-panel">
          {pending ? <DeviceContext.Provider value={routeDevice}>
            <CompanyQueue target="wiki_fact" data={queue} onApplied={() => void reload()} onBack={back} />
          </DeviceContext.Provider>
            : current === CONTACTS_TABLE_ROUTE ? <Suspense fallback={<div className="flex h-full items-center justify-center text-muted"><Spinner /></div>}>
              <ContactsView embeddedInWiki onBack={back} />
            </Suspense>
            : current === NEW_DOC ? <NewDoc key={routeDevice} conns={conns} categoriesOf={(target) => libraryOf(target)?.categories.items ?? NO_CATEGORIES}
            onCancel={() => go("wiki", undefined, routeDevice)} onSaved={(target, doc) => { void reload(target); go("wiki", doc.path, target.key); }} />
            : !conn || !current ? <Empty icon={<BookOpen className="h-8 w-8" />} title="选择一篇文档或数据表" />
            : isTableRoute(current) ? <DeviceContext.Provider value={device}>
              <WikiTablePane
                key={`${identity}:${current}`}
                conn={conn}
                tableId={current.slice(TABLE_PREFIX.length)}
                categories={libraryOf(device)?.categories.items ?? NO_CATEGORIES}
                canWrite={canWriteWiki(conn)}
                onBack={back}
                onChanged={() => void reload(conn)}
                onDeleted={() => { lastRead.delete(conn.identityKey); void reload(conn); go("wiki", undefined, conn.key); }}
              />
            </DeviceContext.Provider>
            : <DeviceContext.Provider value={device}>
              <DocPane key={`${identity}:${current}`} conn={conn} path={current} categories={libraryOf(device)?.categories.items ?? NO_CATEGORIES}
                canWrite={canWriteWiki(conn)} onEditingChange={setEditing} onBack={back} onChanged={() => void reload(conn)} />
            </DeviceContext.Provider>}
        </div>
      )}
      {managing && <CategoryDialog preferred={conn && canWriteWiki(conn) ? device : create.defaultDevice} sources={sources}
        onRetry={(c) => void reload(c)} onClose={() => setManaging(false)}
        onSaved={(target, categories) => { update(target, (library) => ({ ...library, categories })); void reload(target); setManaging(false); }} />}
      {createMenuOpen && tableTargetConn && (
        <Floating anchor={createBtnRef.current} onClose={() => setCreateMenuOpen(false)} width={184} label="新建知识库内容">
          <div role="menu" className="space-y-0.5">
            <MenuItem icon={FileText} onClick={() => { setCreateMenuOpen(false); go("wiki", NEW_DOC, create.defaultDevice); }}>新建文档</MenuItem>
            <MenuItem icon={Table2} onClick={() => { setCreateMenuOpen(false); setCreatingTable(true); }}>新建多维表格</MenuItem>
          </div>
        </Floating>
      )}
      {creatingTable && tableTargetConn && (
        <NewTableModal
          conn={tableTargetConn}
          categories={libraryOf(tableTargetConn.key)?.categories.items ?? NO_CATEGORIES}
          onClose={() => setCreatingTable(false)}
          onCreated={(t) => {
            setCreatingTable(false);
            void reload(tableTargetConn);
            go("wiki", `${TABLE_PREFIX}${t.id}`, tableTargetConn.key);
          }}
        />
      )}
    </div>
  );
}

function CategoryGroup({ name, docs, isCurrent, locked, flat }: {
  name: string; docs: Sourced<WikiEntry>[]; isCurrent: (doc: Sourced<WikiEntry>) => boolean; locked?: boolean; flat: boolean;
}) {
  const [open, setOpen] = useState(true);
  const active = docs.some(isCurrent);
  useEffect(() => { if (active) setOpen(true); }, [active]);
  return <section aria-label={name}>
    {!flat && <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
      className="mt-2 flex w-full items-center gap-1 rounded-md px-2 py-1.5 text-left text-[12px] font-medium text-faint transition-colors hover:bg-hover [@media(pointer:coarse)]:min-h-11">
      <ChevronRight className={cx("h-3.5 w-3.5 shrink-0 transition-transform", open && "rotate-90")} aria-hidden />
      <span className="min-w-0 truncate">{name}</span>
      <span className="ml-auto font-normal tabular-nums">{docs.length}</span>
    </button>}
    {(open || flat) && docs.map((d) => (
      <a key={d.refKey} href={href("wiki", d.path, d.device)} aria-current={isCurrent(d) ? "page" : undefined}
        onClick={(e) => { if (isCurrent(d) && locked) e.preventDefault(); }}
        className={cx("block w-full rounded-lg py-2.5 pr-3 text-left text-[13px] leading-5 text-fg transition-colors [@media(pointer:coarse)]:min-h-11",
          flat ? "pl-3" : "pl-[26px]", isCurrent(d) ? "bg-select font-medium" : "hover:bg-hover")}>
        <span className="line-clamp-2">{d.title}</span>
        <SourceBadge conn={d.conn} className="max-w-full font-normal" />
      </a>
    ))}
  </section>;
}

// ---------------------------------------------------------------- 阅读

const META_HIDDEN = new Set(["id", "title", "category", "updated", "agent_access"]);

function DocPane({ conn, path, categories, canWrite, onEditingChange, onBack, onChanged }: {
  conn: DeviceConn; path: string; categories: WikiCategory[]; canWrite: boolean; onEditingChange?: (editing: boolean) => void; onBack?: () => void; onChanged: () => void;
}) {
  const [doc, setDoc] = useState<WikiDoc | null>(null);
  const [gone, setGone] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [editing, setEditing] = useState(() => drafts.has(draftKey(conn, path)));
  const [removing, setRemoving] = useState(false);
  const [tick, setTick] = useState(0);
  useEffect(() => { onEditingChange?.(editing); }, [editing, onEditingChange]);
  useEffect(() => () => onEditingChange?.(false), [onEditingChange]);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  const generation = conn.generation, online = conn.status.phase === "online";
  useEffect(() => {
    if (!online) return;
    let alive = true;
    const valid = () => alive && generation === conn.generation;
    conn.client.wikiDoc(path).then((d) => {
      if (!valid()) return;
      setDoc(supports(conn, "wiki_write_v1") ? d : adaptLegacyDoc(d));
      setGone(false);
      setErr(null);
    }, (e) => {
      if (!valid()) return;
      if (e instanceof ApiError && e.status === 404) setGone(true);
      else setErr(errText(e));
    });
    return () => { alive = false; };
  }, [conn, generation, online, path, tick]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = () => { clearTimeout(timer); timer = setTimeout(reload, 200); };
    const offs = [
      conn.events.onEvent((e) => { if (e.type === "wiki" && (e.path === path || e.categories)) soon(); }),
      conn.events.onReconnect(soon),
    ];
    return () => { clearTimeout(timer); offs.forEach((off) => off()); };
  }, [conn, path, reload]);

  const editable = canWrite && !!doc && !doc.readonly;
  const stored = drafts.get(draftKey(conn, path));
  if (editing && (doc || stored)) return <DocEditor conn={conn} base={stored?.base ?? doc} latest={doc} gone={gone} locked={!canWrite} categories={categories} onConflict={reload}
    onCancel={() => setEditing(false)}
    onSaved={(next) => { setDoc(next); setEditing(false); onChanged(); }} />;

  const meta = Object.entries(doc?.meta ?? {}).filter(([k, v]) => !META_HIDDEN.has(k) && (Array.isArray(v) ? v.length > 0 : v !== null && v !== "" && typeof v !== "object"));
  const body = doc?.body ?? "";
  const text = doc && body.trimStart().startsWith(`# ${doc.title}\n`) ? body.trimStart().split("\n").slice(1).join("\n").trimStart() : body;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="app-drag titlebar-end flex h-12 shrink-0 items-center gap-1 border-b border-line px-2 text-[13px] md:px-6">
        <nav aria-label="位置" className="flex min-w-0 flex-1 items-center gap-1">
          {onBack
            ? <button type="button" className="btn-ghost shrink-0 px-1.5" onClick={onBack}><ChevronLeft className="h-4 w-4" aria-hidden />目录</button>
            : <span className="shrink-0 text-faint">{(doc && categories.find((c) => c.id === doc.category)?.name) || (doc?.category || UNSORTED)}</span>}
          <span aria-hidden className="shrink-0 text-faint">/</span>
          <span aria-current="page" className="min-w-0 truncate font-medium">{doc?.title ?? path}</span>
        </nav>
        <SourceBadge conn={conn} className="max-w-[30%] shrink-0" />
        {editable && !gone && <>
          <button type="button" className="btn-ghost shrink-0" onClick={() => setEditing(true)}><Pencil className="h-4 w-4" aria-hidden />编辑</button>
          <button type="button" className="icon-btn shrink-0" aria-label="删除文档" title="删除文档" onClick={() => setRemoving(true)}><Trash2 className="h-4 w-4" aria-hidden /></button>
        </>}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {gone ? <Empty icon={<BookOpen className="h-8 w-8" />} title="文档不存在或已删除" /> : (
          <div className="mx-auto max-w-3xl px-5 pb-10 pt-7 sm:px-8">
            {err && <p role="alert" className="mb-4 text-[13px] text-danger">{err} <button type="button" className="btn-outline" onClick={reload}>重试</button></p>}
            {doc ? <>
              <h1 className="break-words text-[22px] font-semibold leading-8">{doc.title}</h1>
              {(doc.updated || !doc.agent_access) && <p className="mt-1 flex items-center gap-2 text-[12px] text-faint">
                {doc.updated && <span>更新于 {doc.updated}</span>}
                {doc.agent_access === false && <span className="quiet-badge">仅内部</span>}
              </p>}
              {meta.length > 0 && (
                <details className="mt-2 text-muted">
                  <summary className="cursor-pointer text-[12px] text-faint hover:text-muted">文档属性</summary>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {meta.map(([k, v]) => (
                      <span key={k} className="rounded-md border border-line px-2 py-0.5 text-2xs">
                        <span className="text-faint">{k}</span> <span className="text-fg">{Array.isArray(v) ? v.map(String).join("、") : String(v)}</span>
                      </span>
                    ))}
                  </div>
                </details>
              )}
              <Markdown text={text} className="mt-5 text-[14px]" device={conn.key} />
            </> : !err && (online || conn.status.phase === "connecting"
              ? <div className="flex justify-center py-12 text-muted"><Spinner /></div>
              : <Empty icon={<Network className="h-6 w-6" />} title="设备未连接" />)}
          </div>
        )}
      </div>
      {removing && doc && <DeleteDialog conn={conn} doc={doc} onStale={reload} onClose={() => setRemoving(false)}
        onDeleted={() => { lastRead.delete(conn.identityKey); onChanged(); go("wiki", undefined, conn.key); }} />}
    </div>
  );
}

function DeleteDialog({ conn, doc, onClose, onDeleted, onStale }: {
  conn: DeviceConn; doc: WikiDoc; onClose: () => void; onDeleted: () => void; onStale: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const remove = async () => {
    setBusy(true);
    setErr("");
    try {
      await conn.client.deleteWikiDoc(doc.path, doc.revision);
      toast("文档已删除", "ok");
      onDeleted();
    } catch (e) {
      const conflict = errCode(e) === "REVISION_CONFLICT";
      if (conflict || isUnconfirmed(e)) onStale();
      setErr(conflict ? "文档已有新版本，请核对后再删除" : errText(e));
      setBusy(false);
    }
  };
  return <Modal open onClose={() => !busy && onClose()} title={`删除「${doc.title}」？`} description="删除后 AI 将无法引用。">
    {err && <p className="text-[13px] text-danger" role="alert">{err}</p>}
    <div className="mt-4 flex justify-end gap-2">
      <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>取消</button>
      <button type="button" className="btn-danger" disabled={busy} onClick={() => void remove()}>{busy && <Spinner className="h-3.5 w-3.5" />}删除</button>
    </div>
  </Modal>;
}

// ---------------------------------------------------------------- 编辑

const fromDoc = (base: WikiDoc | null): Draft => ({
  base, title: base?.title ?? "", category: base?.category ?? "", agent_access: base?.agent_access ?? true, body: base?.body ?? "",
});

/** 新建：写入目标在表单打开期间固定，改选时保留已填内容 */
function NewDoc({ conns, categoriesOf, onCancel, onSaved }: {
  conns: readonly DeviceConn[]; categoriesOf: (device: DeviceKey) => WikiCategory[]; onCancel: () => void; onSaved: (conn: DeviceConn, doc: WikiDoc) => void;
}) {
  const routeDevice = useDeviceKey();
  const routeConn = useDeviceConn(routeDevice);
  const scope = routeWriteScope(useConvStore((s) => s.scope), routeDevice);
  const target = useWriteTarget(routeDevice, canWriteWiki, scope);
  const conn = target?.conn;
  const waiting = !!routeConn?.enabled && routeConn.status.phase === "connecting" && !routeConn.info;
  const targetConns = scope === "all" ? conns : routeConn ? [routeConn] : [];
  if (!target || !conn) return <NoWriteTarget conns={targetConns} label="文档" outdated={isOutdated} waiting={waiting} onBack={onCancel} />;
  return <DeviceContext.Provider value={conn.key}>
    <DocEditor conn={conn} base={null} target={target} locked={!target.canWrite} categories={categoriesOf(conn.key)}
      onCancel={onCancel} onSaved={(doc) => onSaved(conn, doc)} />
  </DeviceContext.Provider>;
}

function DocEditor({ conn, base: initial, target, latest, gone, locked, categories, onCancel, onSaved, onConflict }: {
  conn: DeviceConn; base: WikiDoc | null; target?: WriteTarget; latest?: WikiDoc | null; gone?: boolean; locked?: boolean; categories: WikiCategory[];
  onCancel: () => void; onSaved: (doc: WikiDoc) => void; onConflict?: () => void;
}) {
  const key = draftKey(conn, initial?.path ?? NEW_DOC);
  const [draft, setDraft] = useState<Draft>(() => drafts.get(key) ?? fromDoc(initial));
  const [preview, setPreview] = useState(false);
  const [viewing, setViewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [nextId] = useState(requestIds);
  const { base } = draft;
  const clean = fromDoc(base);
  const dirty = draft.title !== clean.title || draft.category !== clean.category || draft.agent_access !== clean.agent_access || draft.body !== clean.body;
  const bytes = useMemo(() => utf8Bytes(draft.body), [draft.body]);
  const tooLarge = bytes > WIKI_MAX_BYTES;
  const outdated = !!base && !!latest && latest.revision !== base.revision;
  const load = (doc: WikiDoc | null) => { drafts.delete(key); setDraft(fromDoc(doc)); setErr(""); };
  const release = useLeaveGuard(dirty, () => load(base));
  // 改选写入目标：内容跟着走，旧目标不留草稿，分类换成新设备的同名分类
  const previous = useRef({ key, categories });
  useEffect(() => {
    const { key: oldKey, categories: from } = previous.current;
    previous.current = { key, categories };
    if (oldKey === key) return;
    drafts.delete(oldKey);
    setDraft((d) => ({ ...d, category: carryCategory(d.category, from, categories) }));
  }, [key, categories]);
  useEffect(() => {
    if (dirty) drafts.set(key, draft);
    else drafts.delete(key);
  }, [key, draft, dirty]);
  // 还没改动时直接采用新版本
  useEffect(() => { if (outdated && !dirty) load(latest!); }, [outdated, dirty, latest]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (patch: Partial<Draft>) => { setDraft((d) => ({ ...d, ...patch })); setErr(""); };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || gone || locked || (base && !dirty)) return;
    const title = draft.title.trim();
    if (!title) return setErr("请填写标题");
    if (tooLarge) return setErr("正文不能超过 200 KB");
    setBusy(true);
    setErr("");
    try {
      const { category, agent_access, body } = draft;
      const content = { title, category, body, agent_access };
      const doc = base
        ? await conn.client.updateWikiDoc({
          path: base.path, revision: base.revision,
          ...(title !== base.title ? { title } : {}),
          ...(category !== base.category ? { category } : {}),
          ...(agent_access !== base.agent_access ? { agent_access } : {}),
          ...(body !== base.body ? { body } : {}),
        })
        : await conn.client.createWikiDoc({ ...content, request_id: nextId(content) });
      release();
      load(base ? doc : null);
      toast("文档已保存", "ok");
      onSaved(doc);
    } catch (error) {
      const conflict = errCode(error) === "REVISION_CONFLICT";
      if (conflict || isUnconfirmed(error)) onConflict?.();
      setErr(conflict ? "保存前已有新版本，你的内容已保留" : errText(error));
    } finally {
      setBusy(false);
    }
  };
  const copy = () => platform().clipboard.writeText(draft.body).then(() => toast("已复制", "ok"), () => toast("复制失败", "error"));
  const options = categories.some((c) => c.id === draft.category) || !draft.category ? categories : [...categories, { id: draft.category, name: draft.category }];
  return (
    <form onSubmit={save} className="flex h-full min-h-0 flex-col max-md:fixed max-md:inset-0 max-md:z-30 max-md:bg-panel">
      <header className="app-drag titlebar-end flex h-12 shrink-0 items-center gap-2 border-b border-line px-2 md:px-6">
        <button type="button" className="btn-ghost shrink-0 px-2" onClick={() => guardLeave(onCancel)}>取消</button>
        <div className="flex min-w-0 flex-1 flex-col items-center md:items-start">
          <h1 className="max-w-full truncate text-[14px] font-semibold">{base ? "编辑文档" : "新建文档"}</h1>
          {!target?.showTarget && <SourceBadge conn={conn} className="max-w-full" />}
        </div>
        <button className="btn-primary shrink-0" disabled={busy || gone || locked || tooLarge || !draft.title.trim() || (!!base && !dirty)}>
          {busy && <Spinner className="h-3.5 w-3.5" />}保存</button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <fieldset disabled={busy} className="mx-auto flex w-full min-w-0 max-w-3xl flex-1 flex-col gap-4 px-5 py-5 sm:px-8">
          {(gone || (outdated && dirty)) && <div role="status" className="rounded-lg border border-warn/30 bg-warn-soft px-3 py-2.5 text-[13px]">
            <p className="font-medium text-warn">{gone ? "此文档已在别处删除" : "有新版本"}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {!gone && <button type="button" className="btn-outline" onClick={() => setViewing(true)}>查看最新版本</button>}
              <button type="button" className="btn-ghost" onClick={copy}><Copy className="h-4 w-4" aria-hidden />复制我的内容</button>
            </div>
          </div>}
          {err && <p className="text-[13px] text-danger" role="alert">{err}</p>}
          {target && <WriteTargetField target={target} onChange={target.pick} disabled={busy} />}
          <Field label="标题" required>
            <input className="input" name="wiki-title" data-autofocus autoComplete="off" value={draft.title} onChange={(e) => set({ title: e.target.value })} />
          </Field>
          <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
            <div className="min-w-48 flex-1">
              <Field label="分类">
                <Select
                  value={draft.category}
                  onChange={(v) => set({ category: v })}
                  options={[
                    { value: "", label: UNSORTED, muted: true },
                    ...options.map((c) => ({ value: c.id, label: c.name })),
                  ]}
                />
              </Field>
            </div>
            <div className="flex h-9 items-center gap-3 text-[13px] [@media(pointer:coarse)]:h-11">
              <span>AI 可引用</span><Switch label="AI 可引用" checked={draft.agent_access} disabled={busy} onChange={(agent_access) => set({ agent_access })} />
            </div>
          </div>
          <div className="flex items-center gap-3">
            <div className="seg" role="group" aria-label="正文视图">
              {([[false, "编辑"], [true, "预览"]] as const).map(([v, label]) => (
                <button key={label} type="button" aria-pressed={preview === v} className={cx("seg-item px-3", preview === v && "seg-on")} onClick={() => setPreview(v)}>{label}</button>
              ))}
            </div>
            <span id="wiki-size" role={tooLarge ? "alert" : undefined} className={cx("ml-auto text-2xs tabular-nums", tooLarge ? "text-danger" : "text-faint")}>
              {tooLarge && "正文过大 "}{fmtSize(bytes)} / 200 KB
            </span>
          </div>
          {preview
            ? <div className="min-h-64 flex-1 rounded-lg border border-line px-4 py-3">{draft.body.trim() ? <Markdown text={draft.body} className="text-[14px]" device={conn.key} /> : <p className="text-[13px] text-faint">暂无内容</p>}</div>
            : <textarea className="input min-h-64 flex-1 resize-none py-3 text-[14px] leading-6" name="wiki-body" aria-label="正文（Markdown）" aria-describedby="wiki-size" aria-invalid={tooLarge || undefined}
                placeholder="支持 Markdown" spellCheck={false} value={draft.body} onChange={(e) => set({ body: e.target.value })} />}
        </fieldset>
      </div>
      {viewing && latest && <Modal open onClose={() => setViewing(false)} title="最新版本" width={720}>
        <h3 className="text-[18px] font-semibold leading-7">{latest.title}</h3>
        {latest.updated && <p className="mt-1 text-[12px] text-faint">更新于 {latest.updated}</p>}
        <div className="mt-4 max-h-[50vh] overflow-y-auto rounded-lg border border-line px-4 py-3"><Markdown text={latest.body} className="text-[14px]" device={conn.key} /></div>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={copy}><Copy className="h-4 w-4" aria-hidden />复制我的内容</button>
          <button type="button" className="btn-outline" onClick={() => { load(latest); setViewing(false); }}>放弃修改，载入最新版本</button>
          <button type="button" className="btn-primary" onClick={() => { set({ base: latest }); setViewing(false); }}>保留我的内容</button>
        </div>
      </Modal>}
    </form>
  );
}

// ---------------------------------------------------------------- 分类管理

interface CategoryRow { key: number; id?: string; name: string }
interface RemovedRow { id: string; name: string; to: string }
let rowKey = 0;
const toRows = (items: { id?: string; name: string }[]): CategoryRow[] => items.map((c) => ({ key: ++rowKey, id: c.id, name: c.name }));

/** 分类属于单台设备：先确定目标设备，再编辑它的分类。目标在弹窗打开期间固定 */
function CategoryDialog({ preferred, sources, onRetry, onClose, onSaved }: {
  preferred: DeviceKey; sources: readonly ResourceSource<Library>[]; onRetry: (conn: DeviceConn) => void; onClose: () => void;
  onSaved: (conn: DeviceConn, payload: WikiCategoriesPayload) => void;
}) {
  const scope = useResourceScope();
  const target = useWriteTarget(preferred, canWriteWiki, scope);
  const conn = target?.conn;
  const source = sources.find((s) => s.conn === conn);
  const cached = useRef<{ identity: string; data: Library } | null>(null);
  if (conn && source?.data) cached.current = { identity: conn.identityKey, data: source.data };
  const library = source?.data ?? (conn && cached.current?.identity === conn.identityKey ? cached.current.data : null);
  const picker = (disabled: boolean) => target && <>
    <WriteTargetField target={target} onChange={target.pick} disabled={disabled} />
    {!target.showTarget && <SourceBadge conn={conn} className="max-w-full" />}
  </>;
  if (target && conn && library) return <CategoryManager key={conn.identityKey} conn={conn} library={library} locked={!target.canWrite}
    picker={picker} onClose={onClose} onSaved={(payload) => onSaved(conn, payload)} />;
  return <Modal open onClose={onClose} title="管理分类" width={480}>
    <div className="space-y-3">
      {picker(false)}
      {source ? <><SourceErrors sources={[source]} onRetry={onRetry} /><SourceEmpty sources={[source]} icon={<Tags className="h-6 w-6" />} title="还没有分类" /></>
        : <Empty icon={<Network className="h-6 w-6" />} title="设备未连接" />}
    </div>
  </Modal>;
}

function CategoryManager({ conn, library: { categories: payload, entries }, locked, picker, onClose, onSaved }: {
  conn: DeviceConn; library: Library; locked: boolean; picker: (disabled: boolean) => ReactNode;
  onClose: () => void; onSaved: (payload: WikiCategoriesPayload) => void;
}) {
  const [base, setBase] = useState(payload);
  const [rows, setRows] = useState(() => toRows(payload.items));
  const [removed, setRemoved] = useState<RemovedRow[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>(() => {
    const n: Record<string, number> = {};
    for (const e of entries) if (e.category) n[e.category] = (n[e.category] ?? 0) + 1;
    return n;
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const items = rows.map(({ id, name }) => ({ ...(id ? { id } : {}), name: name.trim() }));
  const dirty = JSON.stringify(items) !== JSON.stringify(base.items.map(({ id, name }) => ({ id, name })));
  const release = useLeaveGuard(dirty, onClose);
  const close = () => { if (!busy) guardLeave(onClose); };
  const shift = (i: number, dir: -1 | 1) => setRows((list) => {
    const next = [...list];
    [next[i], next[i + dir]] = [next[i + dir], next[i]];
    return next;
  });
  const remove = (row: CategoryRow) => {
    setErr("");
    setRows((list) => list.filter((r) => r.key !== row.key));
    const saved = base.items.find((c) => c.id === row.id);
    // 其他分类若正要移到这里，改为未分类
    if (saved) setRemoved((list) => [...list.map((r) => (r.to === saved.id ? { ...r, to: "" } : r)), { ...saved, to: "" }]);
  };
  const restore = (r: RemovedRow) => {
    setRemoved((list) => list.filter((x) => x.id !== r.id));
    setRows((list) => [...list, { key: ++rowKey, id: r.id, name: r.name }]);
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || locked || !dirty) return;
    if (items.some((c) => !c.name)) return setErr("分类名称不能为空");
    if (new Set(items.map((c) => c.name)).size !== items.length || items.some((c) => c.name === UNSORTED)) return setErr("分类名称不能重复");
    setBusy(true);
    setErr("");
    try {
      const moves = Object.fromEntries(removed.filter((r) => counts[r.id]).map((r) => [r.id, r.to]));
      const next = await conn.client.updateWikiCategories({ revision: base.revision, items, ...(Object.keys(moves).length ? { moves } : {}) });
      release();
      toast("分类已保存", "ok");
      onSaved(next);
    } catch (error) {
      const code = errCode(error);
      if (code === "CATEGORY_IN_USE" && error instanceof ApiError && error.data?.counts && typeof error.data.counts === "object") {
        setCounts((n) => ({ ...n, ...(error.data!.counts as Record<string, number>) }));
        setErr("分类下有文档，请确认移到哪里后再次保存");
      } else if (code === "REVISION_CONFLICT" || isUnconfirmed(error)) {
        // 分类整体保存：先合入最新列表，再由用户核对
        try {
          const latest = await conn.client.wikiCategories();
          setRows(toRows(mergeCategories(base.items, items, latest.items)));
          setRemoved((list) => list.filter((r) => latest.items.some((c) => c.id === r.id)));
          setBase(latest);
          setErr(code ? "分类已在别处更新并合入，请核对后保存" : errText(error));
        } catch (e2) { setErr(errText(e2)); }
      } else setErr(errText(error));
      setBusy(false);
    }
  };
  return <Modal open onClose={close} title="管理分类" width={480}>
    <form onSubmit={save} className="space-y-3">
      {/* 有未保存的修改时不能换设备，避免带着一台设备的分类去改另一台 */}
      <div className="mb-4 space-y-3 empty:hidden">{picker(busy || dirty)}</div>
      <fieldset disabled={busy} className="contents">
        <ul className="flex flex-col gap-1.5">
          {rows.map((r, i) => <li key={r.key} className="flex items-center gap-1">
            <input className="input min-w-0 flex-1" aria-label={`分类 ${i + 1}`} data-autofocus={!r.id || undefined} autoComplete="off" value={r.name}
              onChange={(e) => { setErr(""); setRows((list) => list.map((x) => (x.key === r.key ? { ...x, name: e.target.value } : x))); }} />
            <button type="button" className="icon-btn shrink-0" aria-label={`上移 ${r.name}`} disabled={i === 0} onClick={() => shift(i, -1)}><ArrowUp className="h-4 w-4" aria-hidden /></button>
            <button type="button" className="icon-btn shrink-0" aria-label={`下移 ${r.name}`} disabled={i === rows.length - 1} onClick={() => shift(i, 1)}><ArrowDown className="h-4 w-4" aria-hidden /></button>
            <button type="button" className="icon-btn shrink-0" aria-label={`删除 ${r.name}`} onClick={() => remove(r)}><Trash2 className="h-4 w-4" aria-hidden /></button>
          </li>)}
        </ul>
        <button type="button" className="btn-ghost px-2" onClick={() => setRows((list) => [...list, ...toRows([{ name: "" }])])}><Plus className="h-4 w-4" aria-hidden />添加分类</button>
        {removed.length > 0 && <ul className="space-y-2 border-t border-line pt-3">
          {removed.map((r) => <li key={r.id} className="flex flex-wrap items-center gap-2 text-[13px]">
            <span className="min-w-0 truncate text-muted line-through">{r.name}</span>
            {counts[r.id] > 0 && <label className="flex min-w-0 flex-1 items-center gap-2">
              <span className="shrink-0">{counts[r.id]} 篇文档移到</span>
              <Select
                wrapperClassName="min-w-0 flex-1"
                aria-label={`${r.name} 的文档移到`}
                value={r.to}
                onChange={(v) => setRemoved((list) => list.map((x) => (x.id === r.id ? { ...x, to: v } : x)))}
                options={[
                  { value: "", label: UNSORTED, muted: true },
                  ...rows.flatMap((x) => (x.id ? [{ value: x.id, label: x.name }] : [])),
                ]}
              />
            </label>}
            <button type="button" className="icon-btn ml-auto shrink-0" aria-label={`恢复 ${r.name}`} title="恢复" onClick={() => restore(r)}><Undo2 className="h-4 w-4" aria-hidden /></button>
          </li>)}
        </ul>}
        {err && <p className="text-[13px] text-danger" role="alert">{err}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn-ghost" onClick={close}>取消</button>
          <button className="btn-primary" disabled={!dirty || busy || locked}>{busy && <Spinner className="h-3.5 w-3.5" />}保存</button>
        </div>
      </fieldset>
    </form>
  </Modal>;
}
