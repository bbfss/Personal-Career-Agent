// 会话页：会话列表 + 聊天区 + 骑手档案。列表合并全部已启用设备的会话
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { ArrowDownUp, Inbox as InboxIcon, ListFilter, Monitor, MessageSquarePlus, PanelLeftClose, Plus, Search, SquarePen } from "lucide-react";
import {
  countConvs, DeviceContext, getConn, getHostConn, getQuery, loadConvs, makeRef, refKey, setDeviceFilter, setQuery, setTab,
  useAllAgents, useConnections, useConvStore, useDeviceAgents, useDeviceKey, useMergedConvs,
  type AgentSummary, type Contact, type DeviceConn, type DeviceKey, type DevicePhase, type Ref, type ScopedConversation, type Tab,
} from "../core";
import {
  Avatar,
  channelLabel,
  cx,
  DeviceBadge,
  Empty,
  errText,
  go,
  href,
  Popover,
  Modal,
  relTime,
  Spinner,
  toast,
  useDebounced,
  useMedia,
  useMinuteTick,
} from "../ui";
import ContactPane from "./Chat";

const TABS: { key: Tab; label: string }[] = [
  { key: "bot", label: "AI 接待" },
  { key: "draft", label: "人机交互" },
  { key: "human", label: "待人工" },
  { key: "resolved", label: "已解决" },
  { key: "all", label: "全部" },
];

const PROFILE_DOCK_KEY = "inbox-profile-dock";
const PHASE_LABEL: Partial<Record<DevicePhase, string>> = { offline: "离线", unauthorized: "授权失效", mismatch: "身份不匹配", connecting: "连接中" };
const isBad = (c: DeviceConn) => c.status.phase === "offline" || c.status.phase === "unauthorized" || c.status.phase === "mismatch";

/** 新建骑手 / 新骑手消息的默认设备：设备筛选 → 当前路由设备 → 第一台可操作设备 */
function defaultTarget(usable: DeviceConn[], ...prefer: (DeviceKey | "all" | undefined)[]): DeviceKey {
  for (const key of prefer) if (key && key !== "all" && usable.some((c) => c.key === key)) return key;
  return usable[0]?.key ?? "local";
}

export default function Inbox({ routeId, desktopFilters }: { routeId?: string; agents?: AgentSummary[]; desktopFilters: boolean }) {
  const { convs, byDevice, tab, deviceFilter, error: loadErr } = useMergedConvs();
  const routeDevice = useDeviceKey();
  const enabled = useConnections().filter((c) => c.enabled);
  const multi = enabled.length > 1;
  const allAgents = useAllAgents();
  const paneAgents = useDeviceAgents(routeDevice).agents;
  const [q, setQ] = useState(() => getQuery());
  const dq = useDebounced(q.trim(), 250);
  const [agentKey, setAgentKey] = useState("");
  const [actions, setActions] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [simOpen, setSimOpen] = useState(false);
  const [oldest, setOldest] = useState(false);
  const [listHidden, setListHidden] = useState(false);
  const [listPreview, setListPreview] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [dockPreference, setDockPreference] = useState<boolean | undefined>(() => {
    try {
      const saved = localStorage.getItem(PROFILE_DOCK_KEY);
      if (saved !== null) return saved === "open";
    } catch { /* 存储不可用 */ }
  });
  const md = useMedia("(min-width: 768px)");
  const lg = useMedia("(min-width: 1024px)");
  const wide = useMedia("(min-width: 1280px)");
  const compactDock = md && !lg;
  const profileOpen = md ? (dockPreference ?? wide) && !(compactDock && listPreview) : sheetOpen;
  const setProfileOpen = (open: boolean) => {
    if (!md) {
      setSheetOpen(open);
      return;
    }
    setListPreview(false);
    setDockPreference(open);
    try { localStorage.setItem(PROFILE_DOCK_KEY, open ? "open" : "closed"); }
    catch { /* 存储不可用 */ }
  };
  const selectConversation = useCallback(() => {
    setListPreview(false);
    setSheetOpen(false);
  }, []);

  useEffect(() => {
    if (dq !== getQuery()) setQuery(dq);
  }, [dq]);

  // 筛选的设备被关闭或忘记后回到全部设备
  const filterGone = deviceFilter !== "all" && getHostConn().status.phase !== "connecting" && !enabled.some((c) => c.key === deviceFilter);
  useEffect(() => {
    if (filterGone) setDeviceFilter("all");
  }, [filterGone]);

  // 员工编号各设备独立：筛选值用 refKey，按设备精确匹配
  const agentOptions = useMemo(
    () => (deviceFilter === "all" ? allAgents : allAgents.filter((a) => a.device === deviceFilter)),
    [allAgents, deviceFilter],
  );
  const defaults = useMemo(() => {
    const map: Partial<Record<DeviceKey, string>> = {};
    for (const a of allAgents) if (a.default) map[a.device] = a.id;
    return map;
  }, [allAgents]);
  useEffect(() => {
    if (agentKey && !agentOptions.some((a) => a.refKey === agentKey)) setAgentKey("");
  }, [agentOptions, agentKey]);

  const counts = useMemo(() => countConvs(convs), [convs]);
  const shown = useMemo(() => {
    const byTab = (c: ScopedConversation) => tab === "all" || (tab === "human" ? c.open_handoff : c.status === tab);
    const items = (convs ?? []).filter((c) => {
      if (deviceFilter !== "all" && c.device !== deviceFilter) return false;
      const matched = byDevice[c.device]?.matchedIds;
      if (matched && !matched.has(c.contact_id)) return false;
      if (!byTab(c)) return false;
      const agentId = c.agent_id ?? defaults[c.device];
      return !agentKey || (!!agentId && refKey(makeRef(c.device, agentId)) === agentKey);
    });
    return oldest ? items.reverse() : items;
  }, [convs, byDevice, tab, deviceFilter, agentKey, defaults, oldest]);
  const selected = routeId ? convs?.find((c) => c.contact_id === routeId && c.device === routeDevice) : undefined;
  const troubled = multi ? enabled.filter(isBad) : [];

  const listBesideChat = compactDock && profileOpen ? false : !listHidden || (compactDock && listPreview);
  const showList = !routeId || (md && listBesideChat);
  const showChat = md || !!routeId;

  return (
    <div className="flex h-full min-h-0">
      {showList && (
        <section
          aria-label="会话列表"
          className="flex min-h-0 w-full shrink-0 flex-col border-r border-line bg-panel md:w-[272px] xl:w-[304px]"
        >
          <div className="flex h-14 shrink-0 items-center gap-0.5 pl-4 pr-2 md:h-[52px] md:border-b md:border-line md:pr-2.5">
            <h1 className="min-w-0 flex-1 truncate text-[28px] font-bold tracking-tight md:text-[14px] md:font-semibold md:tracking-normal">{tab === "all" ? "会话" : TABS.find((t) => t.key === tab)?.label}</h1>
            {multi && <label className={cx("filter-select", deviceFilter !== "all" && "text-primary")} title="按设备筛选">
              <Monitor className="h-4 w-4" aria-hidden />
              <select aria-label="按设备筛选" value={deviceFilter} onChange={(e) => setDeviceFilter(e.target.value)}>
                <option value="all">所有设备</option>
                {enabled.map((c) => {
                  const state = PHASE_LABEL[c.status.phase];
                  return <option key={c.key} value={c.key}>{c.name}{c.isLocal ? "（本机）" : ""}{state ? ` · ${state}` : ""}</option>;
                })}
              </select>
            </label>}
            {agentOptions.length > 0 && <label className={cx("filter-select", agentKey && "text-primary")} title="按 AI 员工筛选">
              <ListFilter className="h-4 w-4" aria-hidden />
              <select aria-label="按 AI 员工筛选" value={agentKey} onChange={(e) => setAgentKey(e.target.value)}>
                <option value="">全部员工</option>
                {agentOptions.map((agent) => <option key={agent.refKey} value={agent.refKey}>{agent.name}{multi && deviceFilter === "all" ? ` · ${agent.deviceName}` : ""}</option>)}
              </select>
            </label>}
            <button className={cx("icon-btn", oldest && "bg-primary-soft text-primary")} aria-label={oldest ? "按最新消息排序" : "按最早消息排序"} title={oldest ? "最新优先" : "最早优先"}
              aria-pressed={oldest} onClick={() => setOldest(!oldest)}><ArrowDownUp className="h-4 w-4" /></button>
            {md && routeId && <button className="icon-btn" aria-label="收起会话列表" title="收起会话列表" onClick={() => {
              setListHidden(true);
              setListPreview(false);
            }}><PanelLeftClose className="h-4 w-4" /></button>}
            <div className="relative">
              <button className="icon-btn" onClick={() => setActions((open) => !open)} aria-haspopup="menu" aria-label="会话操作" aria-expanded={actions} title="会话操作">
                <SquarePen className="h-4 w-4" />
              </button>
              <Popover open={actions} onClose={() => setActions(false)} className="right-0 top-full w-44">
                <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setActions(false); setNewOpen(true); }}><Plus className="h-4 w-4" />新建骑手</button>
                <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setActions(false); setSimOpen(true); }}><MessageSquarePlus className="h-4 w-4" />模拟骑手消息</button>
              </Popover>
            </div>
          </div>
          <div className="shrink-0 md:border-b md:border-line md:pb-2">
            <label className="relative flex h-11 items-center px-4 md:h-auto md:px-2.5 md:pt-2.5">
              <Search className="search-icon left-7 h-[17px] w-[17px] md:left-[18px] md:mt-[5px] md:h-3.5 md:w-3.5" />
              <input type="search" name="conversation-search" placeholder="搜索姓名、手机号、消息…" aria-label="搜索会话" value={q} onChange={(e) => setQ(e.target.value)}
                className="h-[38px] w-full min-w-0 rounded-[10px] border border-transparent bg-hover pl-10 pr-3 text-[16px] text-fg outline-none transition-colors placeholder:text-faint focus:border-line focus:bg-panel focus:ring-2 focus:ring-primary/15 md:h-8 md:rounded-lg md:pl-8 md:text-[13px] [@media(pointer:coarse)]:text-[16px]" />
            </label>
            {(!desktopFilters || !md) && (
              <div role="group" aria-label="会话状态"
                className="flex gap-1.5 overflow-x-auto px-4 [scrollbar-width:none] md:gap-0.5 md:px-2.5 md:pt-2 [&::-webkit-scrollbar]:hidden">
                {[TABS[TABS.length - 1], ...TABS.slice(0, -1)].map((t) => {
                  const on = tab === t.key;
                  const n = counts[t.key];
                  return (
                    <button key={t.key} aria-pressed={on} onClick={() => setTab(t.key)} className="group flex h-11 shrink-0 items-center md:h-auto md:min-w-0 md:flex-1">
                      <span className={cx(
                        "flex h-8 items-center gap-1 whitespace-nowrap rounded-full border px-3.5 text-[14px] transition-colors md:h-[26px] md:w-full md:justify-center md:rounded-md md:border-0 md:px-1 md:text-[12px]",
                        on
                          ? "border-fg bg-fg text-panel md:bg-select md:font-medium md:text-fg"
                          : "border-line text-muted group-hover:text-fg md:group-hover:bg-hover",
                      )}>
                        {t.label}
                        {n > 0 && <span className={cx("text-[12px] tabular-nums md:text-[11px]", on ? "opacity-70 md:text-muted md:opacity-100" : t.key === "human" ? "text-warn" : "text-faint")}>{n}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {convs === null ? (
              <ListSkeleton />
            ) : loadErr && !convs.length ? (
              <Empty icon={<InboxIcon className="h-6 w-6" />} title="会话加载失败">
                <div className="text-2xs text-faint">{loadErr}</div>
                <button className="btn-outline mt-1" onClick={() => void loadConvs()}>
                  重试
                </button>
              </Empty>
            ) : shown.length === 0 ? (
              <Empty icon={<InboxIcon className="h-6 w-6" />} title={dq || agentKey || deviceFilter !== "all" ? "没有匹配的会话" : "暂无会话"} />
            ) : (
              <ConvList items={shown} selectedId={routeId} selectedDevice={routeDevice} multi={multi} avatarSize={md ? 32 : 44} onSelect={selectConversation} />
            )}
          </div>
          {troubled.length > 0 && (
            <a href={href("environments")} className="flex shrink-0 items-center gap-2 border-t border-line px-4 py-2 text-2xs text-muted transition-colors hover:text-fg">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{troubled.map((c) => `${c.name} ${PHASE_LABEL[c.status.phase]}`).join(" / ")}</span>
              <span className="shrink-0 text-primary">前往环境</span>
            </a>
          )}
        </section>
      )}

      {showChat && (
        <div className="flex min-h-0 min-w-0 flex-1">
          {routeId ? (
            <DeviceContext.Provider value={routeDevice}>
              <ContactPane key={refKey(makeRef(routeDevice, routeId))} id={routeId} fallbackName={selected?.name} agents={paneAgents ?? []}
                docked={md} profileOpen={profileOpen} setProfileOpen={setProfileOpen}
                onBack={() => { selectConversation(); go("inbox"); }}
                onShowList={md && !showList ? () => {
                  setListHidden(false);
                  if (compactDock && profileOpen) setListPreview(true);
                } : undefined} />
            </DeviceContext.Provider>
          ) : (
            <div className="flex-1">
              <Empty icon={<InboxIcon className="h-8 w-8" />} title="选择一个会话" />
            </div>
          )}
        </div>
      )}

      <NewContactModal open={newOpen} onClose={() => setNewOpen(false)} />
      <SimulateModal open={simOpen} onClose={() => setSimOpen(false)} convs={convs ?? []} current={routeId ? makeRef(routeDevice, routeId) : undefined} />
    </div>
  );
}

function ListSkeleton() {
  return (
    <div className="md:p-1.5" aria-busy>
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="flex animate-pulse items-center gap-3 px-4 py-3 md:gap-2.5 md:px-2.5 md:py-[9px]">
          <div className="h-11 w-11 shrink-0 rounded-full bg-hover md:h-8 md:w-8" />
          <div className="flex-1 space-y-2">
            <div className="h-3 w-1/3 rounded bg-hover" />
            <div className="h-3 w-3/4 rounded bg-hover" />
          </div>
        </div>
      ))}
    </div>
  );
}

const ConvList = memo(function ConvList({
  items,
  selectedId,
  selectedDevice,
  multi,
  avatarSize,
  onSelect,
}: {
  items: ScopedConversation[];
  selectedId?: string;
  selectedDevice: DeviceKey;
  multi: boolean;
  avatarSize: number;
  onSelect: () => void;
}) {
  useMinuteTick();
  return (
    <ul className="md:space-y-px md:p-1.5">
      {items.map((c) => (
        <ConvRow key={c.refKey} c={c} multi={multi} avatarSize={avatarSize}
          active={!!selectedId && c.contact_id === selectedId && c.device === selectedDevice} onSelect={onSelect} />
      ))}
    </ul>
  );
});

/** 头像角标：沿用聊天顶栏的状态配色（待人工/人工接管 橙、人机交互 强调色、已解决 绿、AI 接待 灰） */
function statusMark(c: ScopedConversation): { dot: string; label: string } {
  if (c.open_handoff) return { dot: "bg-warn", label: "待人工处理" };
  switch (c.status) {
    case "human": return { dot: "bg-warn", label: "人工接管" };
    case "draft": return { dot: "bg-primary", label: "人机交互" };
    case "resolved": return { dot: "bg-ok", label: "已解决" };
    case "bot": return { dot: "bg-faint", label: "AI 接待" };
    default: return { dot: "", label: "" };
  }
}

const ConvRow = memo(function ConvRow({
  c,
  multi,
  active,
  avatarSize,
  onSelect,
}: {
  c: ScopedConversation;
  multi: boolean;
  active: boolean;
  avatarSize: number;
  onSelect: () => void;
}) {
  const lastText = c.last_text;
  const who = c.last_role === "agent" ? "AI：" : c.last_role === "human" ? "我：" : "";
  const channel = channelLabel(c.channel);
  const mark = statusMark(c);
  return (
    <li className="relative">
      <span aria-hidden className="absolute left-[72px] right-0 top-0 h-px bg-line md:hidden [li:first-child>&]:hidden" />
      <a
        href={href("inbox", c.contact_id, c.device)}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          onSelect();
        }}
        aria-current={active ? "true" : undefined}
        title={channel}
        className={cx(
          "conversation-row group flex w-full items-center gap-3 px-4 py-3 text-left transition-colors md:gap-2.5 md:rounded-lg md:px-2.5 md:py-[9px]",
          active ? "bg-select" : "active:bg-hover md:hover:bg-hover",
          multi && !c.deviceOnline && "opacity-60",
        )}
      >
        <span className="relative shrink-0">
          <Avatar name={c.name} device={c.device} size={avatarSize} />
          {mark.dot && (
            <span
              className={cx("absolute bottom-0 right-0 h-3 w-3 rounded-full border-2 md:-bottom-px md:-right-px md:h-2.5 md:w-2.5",
                active ? "border-select" : "border-panel", mark.dot)}
              role="img"
              aria-label={mark.label}
            />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="sr-only">{channel}</span>
          <span className="flex items-baseline gap-1.5">
            <span className={cx("truncate text-[16px] leading-[22px] md:text-[13px] md:leading-5", c.unread ? "font-semibold" : "font-medium")}>{c.name}</span>
            {c.has_draft && <span className="shrink-0 text-[12px] leading-4 text-primary md:text-[11px]">待审批</span>}
            <span className="ml-auto shrink-0 text-[13px] tabular-nums text-faint md:text-[11px]">{relTime(c.updated_at)}</span>
          </span>
          <span className="mt-0.5 flex items-center gap-2 md:mt-px">
            <span className={cx("min-w-0 flex-1 truncate text-[14px] leading-5 md:text-[12px] md:leading-[18px]", c.unread ? "text-fg" : "text-muted")}>
              {lastText && who && <span className="text-faint">{who}</span>}
              {c.last_kind === "location" ? lastText.split("\n")[0] || "地点" : lastText || " "}
            </span>
            {c.unread > 0 && (
              <span className="flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[11px] font-semibold tabular-nums text-primary-fg">
                {c.unread > 99 ? "99+" : c.unread}
              </span>
            )}
          </span>
          {multi && <DeviceBadge name={c.deviceName} platform={c.devicePlatform} offline={!c.deviceOnline} className="mt-0.5 max-w-full" />}
        </span>
      </a>
    </li>
  );
});

export function NewContactModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const routeDevice = useDeviceKey();
  const deviceFilter = useConvStore((s) => s.deviceFilter);
  const usable = useConnections().filter((c) => c.canOperate);
  const [f, setF] = useState({ name: "", phone: "", channel: "web", city: "" });
  const [device, setDevice] = useState<DeviceKey>("local");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setF({ name: "", phone: "", channel: "web", city: "" });
      setDevice(defaultTarget(usable, deviceFilter, routeDevice));
      setErr(null);
    }
    // 只在打开时取默认设备
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!f.name.trim()) return setErr("请填写称呼");
    const conn = getConn(device);
    if (!conn) return setErr("该设备已不可用");
    setBusy(true);
    try {
      const c: Contact = await conn.client.createContact({
        name: f.name.trim(),
        phone: f.phone.trim() || undefined,
        channel: f.channel,
        city: f.city.trim() || undefined,
      });
      conn.events.emit({ type: "contact", contact_id: c.id });
      onClose();
      go("inbox", c.id, device);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="新建骑手">
      <form onSubmit={submit} className="space-y-3">
        {usable.length >= 2 && <DeviceField value={device} onChange={setDevice} usable={usable} />}
        <Field label="称呼" required>
          <input className="input" data-autofocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </Field>
        <Field label="手机号">
          <input className="input" inputMode="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="渠道">
            <select className="input" value={f.channel} onChange={(e) => setF({ ...f, channel: e.target.value })}>
              <option value="web">网页</option>
              <option value="wechat">微信</option>
              <option value="feishu">飞书</option>
              <option value="qq">QQ</option>
            </select>
          </Field>
          <Field label="城市">
            <input className="input" value={f.city} onChange={(e) => setF({ ...f, city: e.target.value })} />
          </Field>
        </div>
        {err && <p className="text-2xs text-danger" role="alert">{err}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn-ghost" onClick={onClose}>
            取消
          </button>
          <button className="btn-primary" disabled={busy}>
            {busy && <Spinner className="h-3.5 w-3.5" />}
            创建
          </button>
        </div>
      </form>
    </Modal>
  );
}

function DeviceField({ value, onChange, usable }: { value: DeviceKey; onChange: (v: DeviceKey) => void; usable: DeviceConn[] }) {
  return (
    <Field label="所在设备">
      <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
        {usable.map((c) => <option key={c.key} value={c.key}>{c.name}{c.isLocal ? "（本机）" : ""}</option>)}
      </select>
    </Field>
  );
}

function SimulateModal({
  open,
  onClose,
  convs,
  current,
}: {
  open: boolean;
  onClose: () => void;
  convs: ScopedConversation[];
  current?: Ref;
}) {
  const deviceFilter = useConvStore((s) => s.deviceFilter);
  const connections = useConnections();
  const usable = connections.filter((c) => c.canOperate);
  const multi = connections.filter((c) => c.enabled).length > 1;
  const currentKey = current ? refKey(current) : "";
  const [target, setTarget] = useState<string>("");
  const [device, setDevice] = useState<DeviceKey>("local");
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setTarget(currentKey && convs.some((c) => c.refKey === currentKey) ? currentKey : "");
      setDevice(defaultTarget(usable, current?.device, deviceFilter));
      setText("");
      setName("");
    }
    // 只在打开或切换会话时重置
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, currentKey]);
  const picked = target ? convs.find((c) => c.refKey === target) : undefined;
  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (busy || !text.trim()) return;
    const targetDevice = picked?.device ?? device;
    const conn = getConn(targetDevice);
    if (!conn) return toast("该设备已不可用", "error");
    setBusy(true);
    try {
      const { contact_id } = await conn.client.inbound(picked ? { contact_id: picked.contact_id, text: text.trim() } : { name: name.trim(), text: text.trim() });
      toast("已发送", "ok");
      setText("");
      onClose();
      go("inbox", contact_id, targetDevice);
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="模拟骑手消息">
      <form onSubmit={submit} className="space-y-3">
        <Field label="发送人">
          <select className="input" value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="">新骑手</option>
            {convs.map((c) => (
              <option key={c.refKey} value={c.refKey} disabled={!getConn(c.device)?.canOperate}>
                {c.name}{multi ? ` · ${c.deviceName}` : ""}
              </option>
            ))}
          </select>
        </Field>
        {!picked && usable.length >= 2 && <DeviceField value={device} onChange={setDevice} usable={usable} />}
        {!picked && (
          <Field label="称呼" required>
            <input required className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="新骑手" />
          </Field>
        )}
        <Field label="消息" required>
          <textarea
            className="input h-24 resize-none py-2"
            data-autofocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                (e.currentTarget.form as HTMLFormElement).requestSubmit();
              }
            }}
          />
        </Field>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            关闭
          </button>
          <button className="btn-primary" disabled={busy || !text.trim() || (!picked && !name.trim())}>
            {busy && <Spinner className="h-3.5 w-3.5" />}
            发送
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function Field({ label, required, children }: { label: string; required?: boolean; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[13px] font-medium text-muted">
        {label}
        {required && <span className="text-danger"> *</span>}
      </span>
      {children}
    </label>
  );
}
