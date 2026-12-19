// 联系人档案页：复用通用多维表格引擎查看和编辑联系人；通用设置页
import { lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, Check, ChevronLeft, ChevronRight, FolderInput, FolderOpen, Monitor, Moon, Plus, RefreshCw, Sun, Users } from "lucide-react";
import {
  ApiError, createTargetState, DeviceContext, envApiBase, errCode, errText, formatValue, isEmptyValue, isSystemField, isUnconfirmed,
  localBase, platform, probeHealth, retryDevice, rowFieldCompatible, saveApiBase, setDesktopCloseBehavior, storedApiBase, useConnections, useContact,
  useDesktopHostState, useDeviceAgents, useDeviceConn, useDeviceHealth, useDeviceKey, useMergedConvs, useScopedAgents, useScopeFields,
  useWorkspaceRevision,
  type AgentSummary, type CloseBehavior, type Contact, type DeviceConn, type DeviceKey, type FieldSpec, type ScopedAgent,
  type ScopedConversation,
} from "../core";
import { isMacOS, PALETTES, resolveTokens, setAppearance, setFontSmoothing, setPalette, toHex, useThemeState, type Appearance, type RoleSpec } from "../theme";
import {
  Avatar, channelLabel, ChannelTag, cx, DeviceBadge, Empty, go, href, Modal, Optional, relTime, Spinner, Switch, toast, useMedia,
} from "../ui";
import DataTable, { colKind, type DataCol, type DataTableViewHandle } from "../components/DataTable";
import { openPermissionOnboardingModal, platformDisplayName, useDesktopPermissionGuide } from "../components/PermissionOnboarding";
import { SettingsRow, SettingsSection } from "../components/SettingsModal";
import { setProfileDockPref, setSidebarCollapsedPref, useProfileDockPref, useSidebarCollapsedPref } from "../prefs";
import { BusinessSettings, DeleteDialog, FieldEditor } from "./Fields";
import { NewContactModal } from "./Inbox";
import Profile, { convStatus, Pill, resolveAgent, type Tone } from "./Profile";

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
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// ---------------------------------------------------------------- 页面

type FieldDialog = { mode: "edit"; name: string } | { mode: "create"; anchor?: { key: string; side: "left" | "right" } } | { mode: "delete"; spec: FieldSpec };

export default function Contacts({ routeId, embeddedInWiki, onBack }: { routeId?: string; agents?: AgentSummary[]; embeddedInWiki?: boolean; onBack?: () => void }) {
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
  const [creating, setCreating] = useState(false);
  const [dialog, setDialog] = useState<FieldDialog | null>(null);
  const docked = useMedia("(min-width: 768px)");
  const scopeKey = scope === "all" ? "all" : (conns[0]?.identityKey ?? String(scope));
  const viewActionsRef = useRef<DataTableViewHandle | null>(null);

  const connOf = useCallback((row: Row) => connections.find((c) => c.key === row.c.device), [connections]);
  const cols = useMemo((): DataCol[] => [
    { key: NAME, label: "姓名", kind: "text", defaultWidth: 200 },
    { key: STATUS, label: "状态", kind: "enum", options: STATUS_ORDER, defaultWidth: 100 },
    ...fields.filter((f) => !["id", "name", "channel"].includes(f.name)).map((f): DataCol => ({ key: f.name, label: f.label, kind: colKind(f), spec: f, options: f.options })),
    ...(agents.length ? [{ key: AGENT, label: "负责员工", kind: "enum" as const }] : []),
    { key: CHANNEL, label: "渠道", kind: "enum" },
    { key: UPDATED, label: "更新时间", kind: "date", defaultWidth: 104 },
  ], [fields, agents.length]);
  const colByKey = useMemo(() => new Map(cols.map((c) => [c.key, c])), [cols]);
  const defaultHidden = useMemo(() => fields.filter((f) => !f.in_table).map((f) => f.name), [fields]);

  const rows = useMemo(() => {
    if (convs === null) return null;
    const byDevice = new Map(conns.map((c) => [c.key, { metas: boards.slots[c.identityKey]?.metas, agents: agents.filter((a) => a.device === c.key) }]));
    return convs.map((c): Row => {
      const d = byDevice.get(c.device);
      return { c, meta: d?.metas?.get(c.contact_id) ?? NO_META, status: situation(c), owner: resolveAgent(d?.agents, c.agent_id) as ScopedAgent | undefined };
    });
  }, [convs, conns, boards.slots, agents]);

  const cellValue = useCallback((row: Row, col: DataCol): unknown => {
    switch (col.key) {
      case NAME: return row.c.name;
      case STATUS: return row.status.label;
      case AGENT: return row.owner?.name ?? "";
      case CHANNEL: return channelLabel(row.c.channel);
      case UPDATED: return row.c.updated_at * 1000;
    }
    return rowFieldCompatible(conns, row.c.device, col.spec!) ? valueOf(row, col.key) : undefined;
  }, [conns]);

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

  const failed = conns.filter((c) => boards.slots[c.identityKey]?.error);
  const reachable = conns.some((c) => c.status.phase === "online" || c.status.phase === "connecting");
  const isSelected = useCallback((c: ScopedConversation) => routeId === c.contact_id && routeDevice === c.device, [routeId, routeDevice]);
  const routeConn = useDeviceConn(routeDevice);
  const detail = routeId && <ContactDetail key={`${routeConn?.identityKey ?? routeDevice}:${routeId}`} id={routeId} device={routeDevice}
    onLoad={(contact) => { if (routeConn) boards.update(routeConn.identityKey, contact); }} onClose={docked ? () => go("contacts") : undefined} />;

  const editableCell = useCallback((row: Row, col: DataCol) =>
    !!col.spec?.editable && !!connOf(row)?.canOperate && rowFieldCompatible(conns, row.c.device, col.spec), [connOf, conns]);

  const onSaveCell = useCallback(async (row: Row, col: DataCol, value: unknown, original: unknown) => {
    const conn = connOf(row), spec = col.spec!;
    if (!conn) return;
    if (!same(valueOf(row, col.key), original)) {
      toast(`「${row.c.name}」的${spec.label}刚被更新，已显示最新内容，请重新编辑`, "error");
      return;
    }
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
    }
  }, [connOf, boards]);

  const onBulkPatchRow = useCallback(async (row: Row, spec: FieldSpec, nextValue: unknown) => {
    const conn = connOf(row);
    if (!conn?.canOperate) throw new Error("只读");
    const contact = await conn.client.patchContact(row.c.contact_id, { [spec.name]: nextValue });
    conn.events.emit({ type: "contact", contact_id: contact.id });
  }, [connOf]);

  const onCreated = (name: string) => {
    const anchor = dialog?.mode === "create" ? dialog.anchor : undefined;
    viewActionsRef.current?.revealColumn(name, anchor);
    setDialog(null);
  };

  return (
    <div className="flex h-full min-h-0">
      <DataTable
        storageKey={`contacts-views:v1:${scopeKey}`}
        rows={rows}
        cols={cols}
        primaryKey={NAME}
        defaultHidden={defaultHidden}
        rowKey={(r) => r.c.refKey}
        rowLabel={(r) => r.c.name}
        rowClassName={(r) => cx(isSelected(r.c) && "db-tr-on", r.c.status === "resolved" && "db-tr-done")}
        onRowClick={(r) => { location.hash = href("contacts", r.c.contact_id, r.c.device); }}
        searchPlaceholder="搜索联系人"
        searchInputName="contact-search"
        searchText={searchText}
        unitLabel="位"
        itemNoun="联系人"
        docked={docked}
        headerClassName={cx(!(detail && docked) && "titlebar-end")}
        onOpenPeek={(r) => { location.hash = href("contacts", r.c.contact_id, r.c.device); }}
        renderHeaderLeft={({ countText }) => <>
          {embeddedInWiki && onBack && (
            <button type="button" className="btn-ghost shrink-0 px-1.5" onClick={onBack}>
              <ChevronLeft className="h-4 w-4" aria-hidden />目录
            </button>
          )}
          <h1 className="shrink-0 text-[15px] font-semibold">联系人档案</h1>
          <span className="shrink-0 text-[13px] tabular-nums text-faint">{countText}</span>
        </>}
        headerRight={canCreate ? (
          <button type="button" className="btn-outline h-8 shrink-0" onClick={() => setCreating(true)}>
            <Plus className="h-4 w-4" aria-hidden />新建联系人
          </button>
        ) : undefined}
        alerts={failed.map((c) => (
          <p key={c.key} role="alert" className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-1.5 text-2xs text-danger md:px-5">
            <span className="min-w-0 truncate">{multi && `${c.name}：`}档案字段加载失败：{boards.slots[c.identityKey].error}</span>
            <button type="button" className="btn-ghost h-6 px-2 text-2xs" onClick={() => boards.retry(c.identityKey)}>重试</button>
          </p>
        ))}
        loading={reachable}
        emptyRows={rows === null ? (
          <Empty icon={<Users className="h-6 w-6" />} title="设备未连接" />
        ) : error ? (
          <Empty icon={<Users className="h-6 w-6" />} title="联系人加载失败">
            <div className="text-2xs text-faint">{error}</div>
            <button type="button" className="btn-outline mt-1" onClick={() => conns.forEach((c) => void c.convs.load())}>重试</button>
          </Empty>
        ) : (
          <Empty icon={<Users className="h-6 w-6" />} title="还没有联系人">
            {canCreate && <button type="button" className="btn-outline mt-1" onClick={() => setCreating(true)}>新建联系人</button>}
          </Empty>
        )}
        emptyFiltered={(clear) => (
          <Empty icon={<Users className="h-6 w-6" />} title="没有符合条件的联系人">
            <button type="button" className="btn-outline mt-1" onClick={clear}>清除筛选</button>
          </Empty>
        )}
        cellValue={cellValue}
        renderCell={(row, col) => {
          const { c, status, owner } = row;
          if (col.key === NAME) {
            const link = href("contacts", c.contact_id, c.device);
            return (
              <span className="flex items-center gap-2">
                <Avatar name={c.name} size={22} />
                <a href={link} aria-current={isSelected(c) ? "page" : undefined} onClick={(e) => e.stopPropagation()} className="min-w-0 truncate rounded font-medium">{c.name}</a>
                {multi && <DeviceBadge compact name={c.deviceName} platform={c.devicePlatform} offline={!c.deviceOnline} />}
              </span>
            );
          }
          if (col.key === STATUS) return <Pill tone={status.tone}>{status.label}</Pill>;
          if (col.key === AGENT) {
            return owner ? (
              <span className="flex min-w-0 items-center gap-1.5">
                <Avatar name={owner.name} image={owner.avatar} size={18} device={c.device} />
                <span className="truncate">{owner.name}</span>
              </span>
            ) : <span className="text-faint">未分配</span>;
          }
          if (col.key === CHANNEL) return <ChannelTag channel={c.channel} />;
          if (col.key === UPDATED) return <span className="tabular-nums text-faint">{relTime(c.updated_at)}</span>;
          return undefined;
        }}
        canEditCell={editableCell}
        onSaveCell={onSaveCell}
        formatCsvCell={(_row, col, raw) => {
          if (col.key === UPDATED) return new Date(raw as number).toLocaleString("zh-CN");
          return col.spec ? formatValue(col.spec, raw) : isEmptyValue(raw) ? "" : String(raw);
        }}
        csvFilename={`联系人档案-${new Date().toISOString().slice(0, 10)}.csv`}
        canEditFields={canEditFields}
        canEditPrimaryField={false}
        canDeleteField={(col) => !!col.spec && !isSystemField(col.spec)}
        onFieldCreate={(anchor) => setDialog({ mode: "create", anchor })}
        onFieldEdit={(col) => setDialog({ mode: "edit", name: col.key })}
        onFieldDelete={(col) => col.spec && setDialog({ mode: "delete", spec: col.spec })}
        onBulkPatchRow={onBulkPatchRow}
        viewActionsRef={viewActionsRef}
        renderMobileCard={({ c, status }) => (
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
        )}
      />

      {detail && <DeviceContext.Provider value={routeDevice}>
        {docked
          ? <aside aria-label="联系人详情" className="flex min-h-0 w-[min(360px,50%)] shrink-0 flex-col border-l border-line bg-panel">{detail}</aside>
          : <Modal open fullScreen title="联系人档案" onClose={() => go("contacts")}>{detail}</Modal>}
      </DeviceContext.Provider>}

      {fieldConn && (dialog?.mode === "edit" || dialog?.mode === "create") && fieldConn.workspace.state.schema.data && (
        <Modal open width={480} title={dialog.mode === "create" ? "新建字段" : `编辑字段「${colByKey.get(dialog.name)?.label ?? ""}」`} onClose={() => setDialog(null)}>
          <FieldEditor conn={fieldConn} fields={fieldsForEditor(fieldConn)} revision={fieldConn.workspace.state.schema.data.revision}
            name={dialog.mode === "edit" ? dialog.name : null} readOnly={!fieldConn.canOperate} onCreated={onCreated} onClose={() => setDialog(null)} />
        </Modal>
      )}
      {fieldConn && dialog?.mode === "delete" && <DeleteDialog conn={fieldConn} spec={dialog.spec} onClose={(deleted) => {
        if (deleted) viewActionsRef.current?.pruneColumn(dialog.spec.name);
        setDialog(null);
      }} />}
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
  const desktopHost = useDesktopHostState();
  const conn = localConn?.connState ?? "connecting";
  const remoteOnly = !!localConn?.isRemoteOnly;
  const enabled = useConnections().filter((c) => c.enabled);
  const online = enabled.filter((c) => c.status.phase === "online").length;

  const [workspaceOverride, setWorkspaceOverride] = useState<string | null>(null);
  const [pendingTarget, setPendingTarget] = useState<string | null>(null);
  const [migrating, setMigrating] = useState(false);
  const [migrateErr, setMigrateErr] = useState<string | null>(null);

  const workspacePath = workspaceOverride || health?.workspace || "";
  useEffect(() => {
    if (health?.workspace && workspaceOverride && health.workspace === workspaceOverride) {
      setWorkspaceOverride(null);
    }
  }, [health?.workspace, workspaceOverride]);

  const p = platform();
  const canOpenWorkspace = Boolean(p.isDesktop && p.openWorkspaceFolder);
  const isManagedAgent = desktopHost.state
    ? desktopHost.state.managed && desktopHost.state.activeRole === "agent"
    : Boolean(p.managedHost);
  const canMigrateWorkspace = Boolean(
    !remoteOnly &&
    p.isDesktop &&
    p.pickWorkspaceFolder &&
    p.migrateWorkspace &&
    isManagedAgent,
  );

  const pickTarget = async () => {
    if (!p.pickWorkspaceFolder || migrating) return;
    setMigrateErr(null);
    const picked = await p.pickWorkspaceFolder();
    if (picked.cancelled || !picked.path) return;
    if (picked.path === workspacePath) {
      toast("目标文件夹与当前工作区相同", "error");
      return;
    }
    setPendingTarget(picked.path);
  };

  const confirmMigrate = async () => {
    if (!p.migrateWorkspace || !pendingTarget || migrating) return;
    setMigrating(true);
    setMigrateErr(null);
    try {
      const res = await p.migrateWorkspace(pendingTarget);
      if (!res.ok) {
        const msg = res.error || "工作区迁移失败";
        setMigrateErr(msg);
        toast(msg, "error");
        return;
      }
      if (res.to) setWorkspaceOverride(res.to);
      setPendingTarget(null);
      setMigrateErr(null);
      void retryDevice("local");
      const countText = typeof res.copiedFiles === "number" ? `（已迁移 ${res.copiedFiles} 个文件）` : "";
      toast(`工作区已迁移${countText}`);
    } catch (e) {
      const msg = errText(e);
      setMigrateErr(msg);
      toast(msg, "error");
    } finally {
      setMigrating(false);
    }
  };

  const openWorkspace = async () => {
    if (!p.openWorkspaceFolder) return;
    const res = await p.openWorkspaceFolder();
    if (!res.ok) toast("未能打开工作区文件夹", "error");
  };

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
    <>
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
        {workspacePath && (
          <SettingsRow
            id="setting-health-workspace"
            title="工作区路径"
            description={<span className="break-all font-mono text-2xs text-muted">{workspacePath}</span>}
            control={
              (canOpenWorkspace || canMigrateWorkspace) ? (
                <div className="flex items-center gap-1.5">
                  {canOpenWorkspace && (
                    <button
                      type="button"
                      onClick={() => void openWorkspace()}
                      disabled={migrating}
                      className="btn-ghost h-7 px-2.5 text-xs"
                    >
                      <FolderOpen aria-hidden className="h-3.5 w-3.5" />
                      打开
                    </button>
                  )}
                  {canMigrateWorkspace && (
                    <button
                      type="button"
                      onClick={() => void pickTarget()}
                      disabled={migrating}
                      className="btn-outline h-7 px-2.5 text-xs"
                    >
                      {migrating ? <Spinner /> : <FolderInput aria-hidden className="h-3.5 w-3.5" />}
                      {migrating ? "迁移中…" : "迁移目录"}
                    </button>
                  )}
                </div>
              ) : undefined
            }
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

      <Modal
        open={Boolean(pendingTarget)}
        title="迁移工作区"
        onClose={() => {
          if (!migrating) {
            setPendingTarget(null);
            setMigrateErr(null);
          }
        }}
      >
        <div className="flex flex-col gap-3.5">
          <div className="flex flex-col gap-2 rounded-lg border border-line/70 bg-sunken/60 p-3">
            <div>
              <div className="text-[11px] font-medium text-muted">当前目录</div>
              <div className="mt-0.5 break-all font-mono text-2xs text-fg">{workspacePath}</div>
            </div>
            <div className="flex items-center gap-1.5 text-faint">
              <ArrowDown aria-hidden className="h-3.5 w-3.5" />
              <span className="text-[11px]">一键迁移全部文件至</span>
            </div>
            <div>
              <div className="text-[11px] font-medium text-muted">目标目录</div>
              <div className="mt-0.5 break-all font-mono text-2xs text-fg">{pendingTarget ?? ""}</div>
            </div>
          </div>
          <p className="text-2xs leading-relaxed text-muted">
            将短暂重启本地服务，完整复制并校验文件后切换路径；原目录确认就绪后移入废纸篓，失败自动回滚。
          </p>
          {migrateErr && (
            <div role="alert" className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-2xs leading-relaxed text-danger">
              {migrateErr}
            </div>
          )}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={migrating}
              onClick={() => void pickTarget()}
              className="btn-ghost mr-auto h-8 px-2.5 text-xs"
            >
              重新选择
            </button>
            <button
              type="button"
              disabled={migrating}
              onClick={() => { setPendingTarget(null); setMigrateErr(null); }}
              className="btn-ghost h-8 px-3 text-xs"
            >
              取消
            </button>
            <button
              type="button"
              disabled={migrating}
              onClick={() => void confirmMigrate()}
              className="btn-primary h-8 px-3.5 text-xs"
            >
              {migrating ? <Spinner /> : null}
              {migrating ? "迁移中…" : "开始迁移"}
            </button>
          </div>
        </div>
      </Modal>
    </>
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
