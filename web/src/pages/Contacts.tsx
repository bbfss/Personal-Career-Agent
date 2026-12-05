// 客户档案页：动态字段总表、筛选与右侧详情；通用设置页
import { lazy, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronRight, ListFilter, Plus, Search, TableProperties, Users, X } from "lucide-react";
import {
  createTargetState, DeviceContext, envApiBase, errText, filterValues, formatValue, isEmptyValue, localBase, matchesFilters, platform, probeHealth,
  rowFieldCompatible, saveApiBase, setDesktopCloseBehavior, stageField, stageOrder, storedApiBase, toggleFilter, UNFILLED,
  useConnections, useContact, useDesktopHostState, useDeviceAgents, useDeviceConn, useDeviceHealth, useDeviceKey, useMergedConvs, useScopedAgents,
  useScopeFields, useWorkspaceRevision,
  type AgentSummary, type CloseBehavior, type Contact, type DeviceConn, type DeviceKey, type FieldFilters, type FieldSpec, type ScopedAgent, type ScopedConversation,
} from "../core";
import { isMacOS, PALETTES, resolveTokens, setAppearance, setFontSmoothing, setPalette, toHex, useThemeState, type Appearance, type RoleSpec } from "../theme";
import { Avatar, channelLabel, ChannelTag, cx, DeviceBadge, Empty, go, href, Modal, Optional, relTime, Spinner, Switch, toast, useMedia } from "../ui";
import { NewContactModal } from "./Inbox";
import Profile, { convStatus, optionTone, Pill, resolveAgent, type Tone } from "./Profile";
import { openPermissionOnboardingModal, platformDisplayName, useDesktopPermissionGuide } from "../components/PermissionOnboarding";

// 开发进度入口按需懒加载：托管构建下随工作台一起受认证门与私有资源鉴权保护
const ProgressSettingsSection = lazy(() => import("./Progress").then((m) => ({ default: m.ProgressSettingsSection })));

// ---------------------------------------------------------------- 总表数据

type Meta = Record<string, unknown>;
interface BoardSlot { metas: Map<string, Meta> | null; error: string | null }
const BOARD_INTERVAL = 5000;

/**
 * 各设备的档案字段（/api/board）。只在客户页打开期间加载；姓名、状态等实时信息来自会话列表，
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

// ---------------------------------------------------------------- 行与筛选

interface Row { c: ScopedConversation; meta: Meta; owner?: ScopedAgent; status: { label: string; tone: Tone } }
const situation = (c: ScopedConversation): Row["status"] =>
  !c.open_handoff && c.has_draft && c.status !== "resolved" ? { label: "待审批", tone: "blue" } : convStatus(c.status, c.open_handoff);
const STATUS_ORDER = ["待人工", "待审批", "人工接管", "人机交互", "AI 接待", "已解决"];
const NO_META: Meta = {};

/** 会话列表里的阶段、渠道、标签比总表更新 */
const valueOf = ({ c, meta }: Row, name: string): unknown =>
  name === "stage" ? c.stage || meta.stage : name === "channel" ? c.channel : name === "tags" ? meta.tags ?? c.tags : meta[name];

// 表格自带的筛选项，键名以 @ 开头，不会与字段编号重复
const STATUS_KEY = "@status", AGENT_KEY = "@agent", CHANNEL_KEY = "@channel";
function rowValues(row: Row, key: string, fieldByName: Map<string, FieldSpec>, conns: readonly DeviceConn[]): string[] {
  if (key === STATUS_KEY) return [row.status.label];
  if (key === AGENT_KEY) return [row.owner?.refKey ?? UNFILLED];
  if (key === CHANNEL_KEY) return [row.c.channel];
  const spec = fieldByName.get(key);
  if (!spec || !rowFieldCompatible(conns, row.c.device, spec)) return [];
  return filterValues(valueOf(row, key));
}
const canFilter = (f: FieldSpec) => f.name !== "channel" && (f.type === "enum" || f.type === "bool" || f.type === "list");

interface FilterGroup { key: string; label: string; options: string[]; text: (v: string) => string }
function filterGroups(rows: Row[], fields: FieldSpec[], agents: ScopedAgent[], multi: boolean, fieldByName: Map<string, FieldSpec>, conns: readonly DeviceConn[]): FilterGroup[] {
  const present = (key: string) => {
    const n = new Map<string, number>();
    for (const r of rows) for (const v of rowValues(r, key, fieldByName, conns)) n.set(v, (n.get(v) ?? 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1]).map(([v]) => v).filter((v) => v !== UNFILLED);
  };
  const plain = (v: string) => v || "未填写";
  const agentName = new Map(agents.map((a) => [a.refKey, multi ? `${a.name} · ${a.deviceName}` : a.name]));
  return [
    { key: STATUS_KEY, label: "状态", options: STATUS_ORDER, text: plain },
    ...(agents.length ? [{ key: AGENT_KEY, label: "负责员工", options: agents.map((a) => a.refKey), text: (v: string) => agentName.get(v) ?? "未分配" }] : []),
    { key: CHANNEL_KEY, label: "渠道", options: present(CHANNEL_KEY), text: channelLabel },
    ...fields.filter(canFilter).map((f): FilterGroup => ({
      key: f.name, label: f.label,
      options: [...(f.type === "bool" ? ["true", "false"] : [...new Set([...(f.options ?? []), ...present(f.name)])]), UNFILLED],
      text: f.type === "bool" ? (v) => (v === "true" ? "是" : v === "false" ? "否" : plain(v)) : plain,
    })),
  ];
}

function FilterPanel({ groups, filters, onToggle }: { groups: FilterGroup[]; filters: FieldFilters; onToggle: (key: string, value: string) => void }) {
  return <div className="space-y-5">
    {groups.map((g) => <fieldset key={g.key}>
      <legend className="mb-2 text-[13px] font-medium text-muted">{g.label}</legend>
      <div className="flex flex-wrap gap-2">
        {g.options.map((v) => {
          const on = !!filters[g.key]?.includes(v);
          return <label key={v} className={cx("assign-chip max-w-full pl-2.5 [@media(pointer:coarse)]:min-h-11", on && "assign-chip-on")}>
            <input type="checkbox" className="sr-only" checked={on} onChange={() => onToggle(g.key, v)} />
            <span className="min-w-0 truncate">{g.text(v)}</span>
            {on && <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />}
          </label>;
        })}
      </div>
    </fieldset>)}
  </div>;
}

// ---------------------------------------------------------------- 表格

const COL_WIDTH: Record<FieldSpec["type"], number> = { string: 144, int: 88, number: 96, bool: 88, enum: 120, list: 180, date: 116 };
const colWidth = (f: FieldSpec) => Math.max(COL_WIDTH[f.type] ?? 144, Math.min(220, f.label.length * 14 + 28));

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
/** 只渲染可见行，几千位客户时筛选和滚动仍然流畅 */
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
  const canEditFields = !!connections.find((c) => c.key === scopeDevice)?.canOperate;
  const fieldByName = useMemo(() => new Map(fields.map((f) => [f.name, f])), [fields]);
  const multi = conns.filter((c) => c.status.phase === "online").length > 1;
  const [q, setQ] = useState("");
  const keyword = useDeferredValue(q.trim().toLowerCase());
  const [chosen, setFilters] = useState<FieldFilters>({});
  const [filterOpen, setFilterOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const docked = useMedia("(min-width: 768px)");
  const wide = useMedia("(min-width: 1280px)");

  const stage = stageField(fields);
  // 换范围或停用字段后，已不存在的条件不再生效
  const filters = useMemo(() => {
    const names = new Set(fields.filter(canFilter).map((f) => f.name));
    return Object.fromEntries(Object.entries(chosen).filter(([key]) => key.startsWith("@") || (key === "stage" ? !!stage : names.has(key))));
  }, [chosen, fields, stage]);
  const columns = useMemo(() => fields.filter((f) => f.in_table && !["id", "name", "channel"].includes(f.name)), [fields]);

  const rows = useMemo(() => {
    const byDevice = new Map(conns.map((c) => [c.key, {
      metas: boards.slots[c.identityKey]?.metas,
      agents: agents.filter((a) => a.device === c.key),
    }]));
    return (convs ?? []).map((c): Row => {
      const d = byDevice.get(c.device);
      return { c, meta: d?.metas?.get(c.contact_id) ?? NO_META, status: situation(c), owner: resolveAgent(d?.agents, c.agent_id) as ScopedAgent | undefined };
    });
  }, [convs, conns, boards.slots, agents]);
  // 搜索文本按档案对象缓存；停用字段的值不参与搜索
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

  // 阶段标签的数量按其余条件统计
  const { base, shown } = useMemo(() => {
    const { stage: stages, ...rest } = filters;
    const base = rows.filter((r) => matchesFilters(rest, (key) => rowValues(r, key, fieldByName, conns)) && (!keyword || searchText(r).includes(keyword)));
    return { base, shown: stages ? base.filter((r) => matchesFilters({ stage: stages }, (key) => rowValues(r, key, fieldByName, conns))) : base };
  }, [rows, filters, keyword, searchText, fieldByName, conns]);
  const stageTabs = useMemo(() => {
    if (!stage) return [];
    const n = new Map<string, number>();
    for (const r of base) for (const v of rowValues(r, "stage", fieldByName, conns)) n.set(v, (n.get(v) ?? 0) + 1);
    return stageOrder(stage, n.keys()).map((s) => [s, n.get(s) ?? 0] as const);
  }, [base, stage, fieldByName, conns]);
  const picked = filters.stage ?? [];
  const pickStage = (s: string) => setFilters(({ stage: _, ...rest }) => (s ? { ...rest, stage: [s] } : rest));

  const hasConditions = Object.keys(filters).length > 0;
  const groups = useMemo(
    () => (filterOpen || hasConditions ? filterGroups(rows, fields, agents, multi, fieldByName, conns) : []),
    [filterOpen, hasConditions, rows, fields, agents, multi, fieldByName, conns],
  );
  // 阶段标签已表达单个阶段，不再重复成条件
  const conditions = groups.filter((g) => filters[g.key] && !(g.key === "stage" && picked.length === 1 && picked[0] !== UNFILLED));
  const failed = conns.filter((c) => boards.slots[c.identityKey]?.error);
  const reachable = conns.some((c) => c.status.phase === "online" || c.status.phase === "connecting");
  const list = useVisibleRows(shown.length, docked ? ROW_H : CARD_H);
  const visible = shown.slice(list.start, list.end);
  const isSelected = (c: ScopedConversation) => routeId === c.contact_id && routeDevice === c.device;
  const clearAll = () => { setFilters({}); setQ(""); };
  const routeConn = useDeviceConn(routeDevice);
  const detail = routeId && <ContactDetail key={`${routeConn?.identityKey ?? routeDevice}:${routeId}`} id={routeId} device={routeDevice}
    onLoad={(contact) => { if (routeConn) boards.update(routeConn.identityKey, contact); }} onClose={docked ? () => go("contacts") : undefined} />;

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel">
        <header className={cx("app-drag flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-2.5 md:min-h-[52px] md:flex-nowrap md:px-5 md:py-0", !(detail && docked) && "titlebar-end")}>
          <h1 className="shrink-0 text-[15px] font-semibold">客户档案</h1>
          <span className="shrink-0 text-[13px] tabular-nums text-faint">{shown.length === rows.length ? rows.length : `${shown.length} / ${rows.length}`}</span>
          <span className="flex-1" />
          <label className="relative order-last block w-full md:order-none md:w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden />
            <input className="input h-8 border-transparent bg-hover pl-8 focus:bg-panel" placeholder="搜索" aria-label="搜索客户" name="contact-search" type="search" value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
          <button type="button" className={cx("btn-ghost h-8 shrink-0", hasConditions && "text-primary")} aria-haspopup="dialog" onClick={() => setFilterOpen(true)}>
            <ListFilter className="h-4 w-4" aria-hidden />筛选
          </button>
          {canEditFields && <a className="btn-ghost h-8 shrink-0" href={href("fields")}><TableProperties className="h-4 w-4" aria-hidden />字段</a>}
          {canCreate && <button type="button" className="btn-outline h-8 shrink-0" onClick={() => setCreating(true)}>
            <Plus className="h-4 w-4" aria-hidden />新建
          </button>}
        </header>
        {stageTabs.length > 0 && <div role="group" aria-label={stage!.label}
          className="flex shrink-0 gap-0.5 overflow-x-auto border-b border-line px-3 py-2 [scrollbar-width:none] md:px-4 [&::-webkit-scrollbar]:hidden">
          {[["", base.length] as const, ...stageTabs].map(([key, n]) => (
            <button key={key || "all"} type="button" aria-pressed={key ? picked.length === 1 && picked[0] === key : !picked.length} onClick={() => pickStage(key)}
              className="inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg aria-pressed:bg-select aria-pressed:font-medium aria-pressed:text-fg [@media(pointer:coarse)]:min-h-11">
              {key || "全部"}
              {n > 0 && <span className="text-[12px] font-normal tabular-nums text-faint">{n}</span>}
            </button>
          ))}
        </div>}
        {conditions.length > 0 && <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line px-4 py-2 md:px-5">
          {conditions.map((g) => {
            const text = filters[g.key].map(g.text).join("、");
            return <button key={g.key} type="button" aria-label={`清除条件 ${g.label}：${text}`} onClick={() => setFilters(({ [g.key]: _, ...rest }) => rest)}
              className="user-chip max-w-full rounded-md pl-2.5 pr-1.5 [@media(pointer:coarse)]:min-h-11">
              <span className="min-w-0 truncate"><span className="text-faint">{g.label}</span> {text}</span><X className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
            </button>;
          })}
        </div>}
        {failed.map((c) => <p key={c.key} role="alert" className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-1.5 text-2xs text-danger md:px-5">
          <span className="min-w-0 truncate">{multi && `${c.name}：`}档案字段加载失败：{boards.slots[c.identityKey].error}</span>
          <button type="button" className="btn-ghost h-6 px-2 text-2xs" onClick={() => boards.retry(c.identityKey)}>重试</button>
        </p>)}
        <div ref={list.ref} className="min-h-0 flex-1 overflow-auto">
          {convs === null ? (
            reachable ? <div className="flex h-40 items-center justify-center text-muted"><Spinner /></div>
              : <Empty icon={<Users className="h-6 w-6" />} title="设备未连接" />
          ) : !rows.length ? (
            error ? <Empty icon={<Users className="h-6 w-6" />} title="客户加载失败">
              <div className="text-2xs text-faint">{error}</div>
              <button type="button" className="btn-outline mt-1" onClick={() => conns.forEach((c) => void c.convs.load())}>重试</button>
            </Empty> : <Empty icon={<Users className="h-6 w-6" />} title="还没有客户">
              {canCreate && <button type="button" className="btn-outline mt-1" onClick={() => setCreating(true)}>新建客户</button>}
            </Empty>
          ) : !shown.length ? (
            <Empty icon={<Users className="h-6 w-6" />} title="没有符合条件的客户">
              <button type="button" className="btn-outline mt-1" onClick={clearAll}>清除条件</button>
            </Empty>
          ) : docked ? (
            <table className="db-table" aria-rowcount={shown.length + 1}
              style={{ minWidth: "100%", width: 200 + 100 + (agents.length ? 136 : 0) + (wide ? 88 : 0) + 104 + columns.reduce((n, f) => n + colWidth(f), 0) }}>
              <colgroup>
                <col style={{ width: 200 }} /><col style={{ width: 100 }} />
                {columns.map((f) => <col key={f.name} style={{ width: colWidth(f) }} />)}
                {agents.length > 0 && <col style={{ width: 136 }} />}
                {wide && <col style={{ width: 88 }} />}
                <col style={{ width: 104 }} />
              </colgroup>
              <thead><tr aria-rowindex={1}>
                <th scope="col" className="sticky left-0 z-20 !pl-5">姓名</th>
                <th scope="col">状态</th>
                {columns.map((f) => <th scope="col" key={f.name} className="truncate" title={f.label}>{f.label}</th>)}
                {agents.length > 0 && <th scope="col">负责员工</th>}
                {wide && <th scope="col">渠道</th>}
                <th scope="col">更新时间</th>
              </tr></thead>
              <tbody>
                {list.before > 0 && <tr aria-hidden style={{ height: list.before }} />}
                {visible.map((row, i) => {
                  const { c, status, owner } = row;
                  const link = href("contacts", c.contact_id, c.device);
                  return <tr key={c.refKey} aria-rowindex={list.start + i + 2} onClick={() => { location.hash = link; }}
                    className={cx(isSelected(c) && "db-tr-on", c.status === "resolved" && "db-tr-done")}>
                    <td className="sticky left-0 z-10 !pl-5">
                      <span className="flex items-center gap-2">
                        <Avatar name={c.name} size={22} />
                        <a href={link} aria-current={isSelected(c) ? "page" : undefined} onClick={(e) => e.stopPropagation()} className="min-w-0 truncate rounded font-medium">{c.name}</a>
                        {multi && <DeviceBadge compact name={c.deviceName} platform={c.devicePlatform} offline={!c.deviceOnline} />}
                      </span>
                    </td>
                    <td><Pill tone={status.tone}>{status.label}</Pill></td>
                    {columns.map((f) => {
                      const compat = rowFieldCompatible(conns, c.device, f);
                      const value = compat ? valueOf(row, f.name) : null;
                      return <td key={f.name} title={!compat || f.type === "bool" ? undefined : formatValue(f, value)}>{compat ? <Cell spec={f} value={value} /> : null}</td>;
                    })}
                    {agents.length > 0 && <td>{owner ? <span className="flex min-w-0 items-center gap-1.5">
                      <Avatar name={owner.name} image={owner.avatar} size={18} device={c.device} /><span className="truncate">{owner.name}</span>
                    </span> : <span className="text-faint">未分配</span>}</td>}
                    {wide && <td><ChannelTag channel={c.channel} /></td>}
                    <td className="tabular-nums text-faint">{relTime(c.updated_at)}</td>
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
                      {stage && c.stage && <><span className="min-w-0 truncate">{c.stage}</span><span aria-hidden className="text-faint">·</span></>}
                      <span className={cx("shrink-0", status.tone === "danger" ? "text-danger" : status.tone === "warn" && "text-warn")}>{status.label}</span>
                      {multi && <DeviceBadge name={c.deviceName} platform={c.devicePlatform} offline={!c.deviceOnline} className="ml-auto min-w-0" />}
                    </span>
                  </span>
                </a>
              </li>)}
            </ul>
          )}
        </div>
      </div>
      {detail && <DeviceContext.Provider value={routeDevice}>
        {docked
          ? <aside aria-label="客户详情" className="flex min-h-0 w-[min(360px,50%)] shrink-0 flex-col border-l border-line bg-panel">{detail}</aside>
          : <Modal open fullScreen title="客户档案" onClose={() => go("contacts")}>{detail}</Modal>}
      </DeviceContext.Provider>}
      <Modal open={filterOpen} onClose={() => setFilterOpen(false)} title="筛选" width={520} fullScreen={!docked}>
        <div className={cx("flex flex-col gap-5", !docked && "min-h-0 flex-1 overflow-y-auto p-4")}>
          <FilterPanel groups={groups} filters={filters} onToggle={(key, value) => setFilters((f) => toggleFilter(f, key, value))} />
        </div>
        <div className={cx("flex items-center justify-end gap-2 pt-4", !docked && "shrink-0 border-t border-line p-4 pb-[max(1rem,env(safe-area-inset-bottom))]")}>
          <button type="button" className="btn-ghost mr-auto" disabled={!hasConditions} onClick={() => setFilters({})}>清除全部</button>
          <button type="button" className="btn-primary" onClick={() => setFilterOpen(false)}>显示 {shown.length} 位</button>
        </div>
      </Modal>
      {canCreate && <NewContactModal open={creating} onClose={() => setCreating(false)} />}
    </div>
  );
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
  return (
    <section>
      <h2>服务器地址</h2>
      <div>
        <label className="block">
          <span className="sr-only">服务器地址</span>
          <input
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
            onKeyDown={(e) => e.key === "Enter" && test()}
          />
        </label>
        <div className="mt-2 text-2xs text-muted">
          当前：<span className="font-mono">{effective}</span>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button className="btn-outline" onClick={test} disabled={state.busy}>
            {state.busy && <Spinner className="h-3.5 w-3.5" />}
            测试连接
          </button>
          <button className="btn-primary" onClick={save} disabled={!dirty}>
            保存并重新加载
          </button>
          {state.ok && <span className="text-2xs text-ok" role="status">{state.ok}</span>}
          {state.err && (
            <span className="text-2xs text-danger" role="alert">
              {state.err}
            </span>
          )}
        </div>
      </div>
    </section>
  );
}

const MODES: { k: Appearance; label: string }[] = [
  { k: "light", label: "浅色" }, { k: "dark", label: "深色" }, { k: "system", label: "跟随系统" },
];

function AppearanceSettings() {
  const { appearance, palette, fontSmoothing } = useThemeState();
  const systemDark = useMedia("(prefers-color-scheme: dark)");
  const dark = appearance === "dark" || (appearance === "system" && systemDark);
  return (
    <section>
      <h2>外观</h2>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span id="appearance-mode" className="text-[13px]">模式</span>
        <div role="radiogroup" aria-labelledby="appearance-mode" className="seg">
          {MODES.map(({ k, label }) => <button key={k} type="button" role="radio" aria-checked={appearance === k}
            className={cx("seg-item h-7 px-3 text-[13px]", appearance === k && "seg-on")} onClick={() => setAppearance(k)}>{label}</button>)}
        </div>
      </div>
      {isMacOS() && (
        <div className="flex items-center justify-between gap-3">
          <span className="text-[13px]">字体平滑</span>
          <Switch checked={fontSmoothing} onChange={setFontSmoothing} label="字体平滑" />
        </div>
      )}
      <fieldset className="flex flex-col gap-3">
        <legend className="mb-3 text-[13px]">配色</legend>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {PALETTES.map((p) => {
            const t = resolveTokens(p, dark);
            const c = (k: keyof RoleSpec) => toHex(t[k]);
            const on = palette === p.id;
            return <label key={p.id} className={cx("palette-option", on && "palette-option-on")}>
              <input type="radio" name="palette" value={p.id} checked={on} onChange={() => setPalette(p.id)} className="sr-only" />
              <span aria-hidden className="palette-preview" style={{ background: c("panel"), borderColor: c("line") }}>
                <span className="w-[32%] border-r" style={{ background: c("sidebar"), borderColor: c("sidebar-border") }}>
                  <span className="mx-1.5 mt-2 block h-2 rounded-sm" style={{ background: c("sidebar-active"), boxShadow: `0 0 0 0.5px ${c("sidebar-border")}` }} />
                  <span className="mx-1.5 mt-1.5 block h-1 w-2/3 rounded-sm" style={{ background: c("sidebar-muted"), opacity: .45 }} />
                </span>
                <span className="flex flex-1 flex-col gap-1.5 p-2">
                  <span className="h-1.5 w-3/4 rounded-sm" style={{ background: c("fg"), opacity: .82 }} />
                  <span className="h-2.5 w-4/5 rounded" style={{ background: c("bubble") }} />
                  <span className="mt-auto h-2.5 w-7 self-end rounded-[3px]" style={{ background: c("primary") }} />
                </span>
              </span>
              <span className="text-[13px]">{p.name}</span>
            </label>;
          })}
        </div>
      </fieldset>
    </section>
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
    <section>
      <h2>关闭窗口</h2>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <span id="close-behavior-label" className="text-[13px]">点击关闭按钮时</span>
          <p className="mt-0.5 text-2xs text-muted">仅本机作为客服服务端运行时生效</p>
        </div>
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
      </div>
    </section>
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
    <section>
      <h2>系统权限</h2>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2 text-[13px]">
          <span
            aria-hidden
            className={cx(
              "h-1.5 w-1.5 shrink-0 rounded-full",
              !guide.ready ? "bg-warn" : guide.needsRestart ? "bg-primary" : "bg-ok",
            )}
          />
          <span className="text-fg">{platformDisplayName(guide.platform)}</span>
          <span className="text-muted">{statusText}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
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
        </div>
      </div>
    </section>
  );
}

export function Settings() {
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
    <div className="h-full overflow-y-auto bg-panel">
      <div className="page-content settings-form">
        <header className="page-heading mb-0"><h1>通用</h1></header>
        {!platform().managedHost && <ServerAddress />}
        <CloseBehaviorSettings />
        <DesktopPermissionSettings />
        <AppearanceSettings />
        <Optional><ProgressSettingsSection /></Optional>
        <section>
          <h2>健康状态</h2>
          <dl className="divide-y divide-line">
            {rows.map(([name, on, text]) => <div key={name} className="flex items-center justify-between gap-3 py-2.5 text-[13px]">
              <dt>{name}</dt>
              <dd className="flex items-center gap-2 text-muted">
                <span className={cx("h-1.5 w-1.5 rounded-full", on ? "bg-ok" : name === "后端" && on === false ? "bg-danger" : "bg-faint")} />
                {text}
              </dd>
            </div>)}
            {health?.workspace && <div className="flex justify-between gap-3 py-2.5 text-[13px]">
              <dt className="shrink-0">工作区</dt>
              <dd className="break-all text-right font-mono text-2xs text-muted">{health.workspace}</dd>
            </div>}
          </dl>
          {enabled.length > 1 && <a href={href("environments")} className="row-link mt-1 text-[13px]">
            <span className="flex-1">{online > 0 ? <>已连接 <span className="tabular-nums">{online}</span> 台环境</> : "暂无已连接环境"}</span>
            <ChevronRight aria-hidden className="h-4 w-4 text-faint" />
          </a>}
        </section>
      </div>
    </div>
  );
}
