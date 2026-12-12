// 会话页：会话列表 + 聊天区 + 客户档案。列表合并当前范围内各设备的会话
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { ArrowDownUp, Check, Inbox as InboxIcon, ListFilter, MessageSquarePlus, PanelLeftClose, Plus, Search, SlidersHorizontal, SquarePen } from "lucide-react";
import {
  countConvs, createTargetState, DeviceContext, getConn, getQuery, isUnconfirmed, loadConvs, makeRef, refKey, resolveWriteTarget, retryDevice, setQuery, setTab, supports,
  useConnections, useConvStore, useDeviceAgents, useDeviceKey, useMergedConvs, useSchema, useScopedAgents, validateField, workspaceTitle,
  type AgentSummary, type Contact, type DeviceConn, type DeviceKey, type DevicePhase, type FieldSpec, type Ref, type ScopedConversation, type Tab,
} from "../core";
import {
  Avatar,
  channelLabel,
  cx,
  DeviceBadge,
  Empty,
  errText,
  FieldInput,
  go,
  href,
  Popover,
  Modal,
  relTime,
  Select,
  Spinner,
  toast,
  useDebounced,
  useMedia,
  useMinuteTick,
} from "../ui";
import { getDraft, useHasDraft } from "../core/drafts";
import ContactPane from "./Chat";

// 待人工提前：最需要处理的分类紧跟「全部」
const TABS: { key: Tab; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "human", label: "待人工" },
  { key: "draft", label: "人机交互" },
  { key: "bot", label: "AI 接待" },
  { key: "resolved", label: "已解决" },
];

const PROFILE_DOCK_KEY = "inbox-profile-dock";
const PHASE_LABEL: Partial<Record<DevicePhase, string>> = { offline: "离线", unauthorized: "授权失效", mismatch: "身份不匹配", connecting: "连接中" };
const isBad = (c: DeviceConn) => c.status.phase === "offline" || c.status.phase === "unauthorized" || c.status.phase === "mismatch";

export default function Inbox({ routeId, desktopFilters }: { routeId?: string; agents?: AgentSummary[]; desktopFilters: boolean }) {
  const { scoped: convs, byDevice, tab, scope, error: loadErr } = useMergedConvs();
  const routeDevice = useDeviceKey();
  const connections = useConnections();
  const enabled = connections.filter((c) => c.enabled && (scope === "all" || c.key === scope));
  const canCreate = createTargetState(connections, scope, routeDevice).canCreate;
  const multi = enabled.filter((c) => c.status.phase === "online").length > 1;
  const agentOptions = useScopedAgents();
  const paneAgents = useDeviceAgents(routeDevice).agents;
  const [q, setQ] = useState(() => getQuery());
  const dq = useDebounced(q.trim(), 250);
  const [agentKey, setAgentKey] = useState("");
  const [actions, setActions] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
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

  // 员工编号各设备独立：筛选值用 refKey，按设备精确匹配
  const defaults = useMemo(() => {
    const map: Partial<Record<DeviceKey, string>> = {};
    for (const a of agentOptions) if (a.default) map[a.device] = a.id;
    return map;
  }, [agentOptions]);
  useEffect(() => {
    if (agentKey && !agentOptions.some((a) => a.refKey === agentKey)) setAgentKey("");
  }, [agentOptions, agentKey]);

  const counts = useMemo(() => countConvs(convs), [convs]);
  const filtering = oldest || !!agentKey;
  const shown = useMemo(() => {
    const byTab = (c: ScopedConversation) => tab === "all" || (tab === "human" ? c.open_handoff : c.status === tab);
    const items = (convs ?? []).filter((c) => {
      const matched = byDevice[c.device]?.matchedIds;
      if (matched && !matched.has(c.contact_id)) return false;
      if (!byTab(c)) return false;
      const agentId = c.agent_id ?? defaults[c.device];
      return !agentKey || (!!agentId && refKey(makeRef(c.device, agentId)) === agentKey);
    });
    return oldest ? items.reverse() : items;
  }, [convs, byDevice, tab, agentKey, defaults, oldest]);
  const selected = routeId ? convs?.find((c) => c.contact_id === routeId && c.device === routeDevice) : undefined;
  const troubled = enabled.filter((c) =>
    scope === "all" ? c.status.phase === "unauthorized" || c.status.phase === "mismatch" : isBad(c),
  );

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
          <div className="app-drag flex h-14 shrink-0 items-center gap-0.5 pl-4 pr-1.5 md:h-12 md:border-b md:border-line md:pr-2.5">
            <h1 className="min-w-0 flex-1 truncate text-[22px] font-bold tracking-tight md:text-[14px] md:font-semibold md:tracking-normal">{!md || tab === "all" ? "会话" : TABS.find((t) => t.key === tab)?.label}</h1>
            {md ? <>
              {agentOptions.length > 0 && (
                <Select
                  variant="custom"
                  chevron={false}
                  matchWidth={false}
                  placement="bottom-end"
                  menuClassName="w-56"
                  title="按 AI 员工筛选"
                  aria-label="按 AI 员工筛选"
                  className={cx("icon-btn", agentKey && "bg-primary-soft text-primary")}
                  value={agentKey}
                  onChange={setAgentKey}
                  options={[
                    { value: "", label: "全部员工" },
                    ...agentOptions.map((agent) => ({
                      value: agent.refKey,
                      label: `${agent.name}${multi ? ` · ${agent.deviceName}` : ""}`,
                    })),
                  ]}
                >
                  <ListFilter className="h-4 w-4" aria-hidden />
                </Select>
              )}
              <button className={cx("icon-btn", oldest && "bg-primary-soft text-primary")} aria-label={oldest ? "按最新消息排序" : "按最早消息排序"} title={oldest ? "最新优先" : "最早优先"}
                aria-pressed={oldest} onClick={() => setOldest(!oldest)}><ArrowDownUp className="h-4 w-4" /></button>
              {routeId && <button className="icon-btn" aria-label="收起会话列表" title="收起会话列表" onClick={() => {
                setListHidden(true);
                setListPreview(false);
              }}><PanelLeftClose className="h-4 w-4" /></button>}
            </> : (
              <div className="relative">
                <button className={cx("relative inline-flex h-11 w-11 items-center justify-center rounded-lg transition-colors active:bg-hover", filtering ? "text-primary" : "text-fg")}
                  onClick={() => setFilterOpen((open) => !open)} aria-haspopup="menu" aria-expanded={filterOpen} aria-label={filtering ? "筛选与排序（已筛选）" : "筛选与排序"}>
                  <SlidersHorizontal className="h-[22px] w-[22px]" strokeWidth={1.75} aria-hidden />
                  {filtering && <span aria-hidden className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-primary" />}
                </button>
                <Popover open={filterOpen} onClose={() => setFilterOpen(false)} className="right-0 top-full max-h-[70vh] w-60 overflow-y-auto">
                  <div className="px-2.5 pb-1 pt-1.5 text-2xs text-faint" aria-hidden>排序</div>
                  {([[false, "最新优先"], [true, "最早优先"]] as const).map(([value, label]) => (
                    <button key={label} className="popover-action" role="menuitemradio" aria-checked={oldest === value} tabIndex={-1}
                      onClick={() => { setOldest(value); setFilterOpen(false); }}>
                      <span className="flex-1 text-left">{label}</span>{oldest === value && <Check className="h-4 w-4 text-primary" aria-hidden />}
                    </button>
                  ))}
                  {agentOptions.length > 0 && <>
                    <div className="mx-1 my-1 h-px bg-line" aria-hidden />
                    <div className="px-2.5 pb-1 pt-1.5 text-2xs text-faint" aria-hidden>AI 员工</div>
                    {[{ refKey: "", name: "全部员工", deviceName: "" }, ...agentOptions].map((agent) => (
                      <button key={agent.refKey || "all"} className="popover-action" role="menuitemradio" aria-checked={agentKey === agent.refKey} tabIndex={-1}
                        onClick={() => { setAgentKey(agent.refKey); setFilterOpen(false); }}>
                        <span className="min-w-0 flex-1 truncate text-left">{agent.name}{agent.refKey && multi ? ` · ${agent.deviceName}` : ""}</span>
                        {agentKey === agent.refKey && <Check className="h-4 w-4 shrink-0 text-primary" aria-hidden />}
                      </button>
                    ))}
                  </>}
                </Popover>
              </div>
            )}
            {canCreate && <div className="relative">
              <button className={md ? "icon-btn" : "inline-flex h-11 w-11 items-center justify-center rounded-lg text-fg transition-colors active:bg-hover"}
                onClick={() => setActions((open) => !open)} aria-haspopup="menu" aria-label="会话操作" aria-expanded={actions} title="会话操作">
                <SquarePen className={md ? "h-4 w-4" : "h-[22px] w-[22px]"} strokeWidth={md ? 2 : 1.75} />
              </button>
              <Popover open={actions} onClose={() => setActions(false)} className="right-0 top-full w-44">
                <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setActions(false); setNewOpen(true); }}><Plus className="h-4 w-4" />新建客户</button>
                <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setActions(false); setSimOpen(true); }}><MessageSquarePlus className="h-4 w-4" />模拟客户消息</button>
              </Popover>
            </div>}
          </div>
          <div className="shrink-0 md:border-b md:border-line md:pb-2">
            <label className="relative flex h-11 items-center px-4 md:h-auto md:px-2.5 md:pt-2.5">
              <Search className="search-icon left-[26px] h-[17px] w-[17px] md:left-[18px] md:mt-[5px] md:h-3.5 md:w-3.5" />
              <input type="search" name="conversation-search" placeholder={md ? "搜索姓名、手机号、消息…" : "搜索"} aria-label="搜索会话（姓名、手机号、消息）" value={q} onChange={(e) => setQ(e.target.value)}
                className="h-9 w-full min-w-0 rounded-[10px] border border-transparent bg-hover pl-[34px] pr-3 text-[16px] text-fg outline-none transition-colors placeholder:text-faint focus:border-line focus:bg-panel focus:ring-2 focus:ring-primary/15 md:h-8 md:rounded-lg md:pl-8 md:text-[13px] [@media(pointer:coarse)]:text-[16px]" />
            </label>
            {!md ? (
              <div role="group" aria-label="会话状态"
                className="mt-1 flex gap-5 overflow-x-auto border-b border-line px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                {TABS.map((t) => {
                  const on = tab === t.key;
                  const n = t.key === "human" ? counts.human : 0;
                  return (
                    <button key={t.key} aria-pressed={on} onClick={() => setTab(t.key)}
                      className={cx("relative flex h-11 shrink-0 items-center gap-1 whitespace-nowrap text-[15px] transition-colors", on ? "font-semibold text-fg" : "text-faint active:text-muted")}>
                      {t.label}
                      {n > 0 && <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-warn px-1 text-[11px] font-semibold tabular-nums leading-none text-panel">
                        {n > 99 ? "99+" : n}<span className="sr-only"> 个待人工</span>
                      </span>}
                      {on && <span aria-hidden className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-fg" />}
                    </button>
                  );
                })}
              </div>
            ) : !desktopFilters && (
              <div role="group" aria-label="会话状态" className="flex gap-0.5 px-2.5 pt-2">
                {TABS.map((t) => {
                  const on = tab === t.key;
                  const n = counts[t.key];
                  return (
                    <button key={t.key} aria-pressed={on} onClick={() => setTab(t.key)} className="group flex min-w-0 flex-1 items-center">
                      <span className={cx(
                        "flex h-[26px] w-full items-center justify-center gap-1 whitespace-nowrap rounded-md px-1 text-[12px] transition-colors",
                        on ? "bg-select font-medium text-fg" : "text-muted group-hover:bg-hover group-hover:text-fg",
                      )}>
                        {t.label}
                        {n > 0 && <span className={cx("text-[11px] tabular-nums", on ? "text-muted" : t.key === "human" ? "text-warn" : "text-faint")}>{n}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {convs === null ? (
              <InitialConversationList devices={enabled} />
            ) : loadErr && !convs.length ? (
              <Empty icon={<InboxIcon className="h-6 w-6" />} title="会话加载失败">
                <div className="text-2xs text-faint">{loadErr}</div>
                <button className="btn-outline mt-1" onClick={() => void loadConvs()}>
                  重试
                </button>
              </Empty>
            ) : shown.length === 0 ? (
              <Empty icon={<InboxIcon className="h-6 w-6" />} title={dq || agentKey ? "没有匹配的会话" : "暂无会话"} />
            ) : (
              <ConvList items={shown} selectedId={routeId} selectedDevice={routeDevice} multi={multi} phone={!md} onSelect={selectConversation} />
            )}
          </div>
          {convs !== null && troubled.length > 0 && (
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
            // 未选会话：顶部只留一条不画线的拖拽区（与左侧列表顶栏同高），避免右栏出现孤立分隔线或双层留白
            <div className="relative flex-1">
              <div className="app-drag absolute inset-x-0 top-0 h-12" aria-hidden />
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

export function InitialConversationList({ devices }: { devices: DeviceConn[] }) {
  if (devices.some(c => c.status.phase === "online" || c.status.phase === "connecting")) return <ListSkeleton />;
  const failed = devices.filter(isBad);
  if (failed.length === 1) {
    const c = failed[0];
    return (
      <Empty icon={<InboxIcon className="h-6 w-6" />} title={`${c.name} · ${PHASE_LABEL[c.status.phase]}`}>
        <div className="mt-1 flex items-center gap-2">
          <button className="btn-outline" onClick={() => void retryDevice(c.key)}>重试连接</button>
          <a className="text-action" href={href("environments")}>前往环境</a>
        </div>
      </Empty>
    );
  }
  return (
    <Empty icon={<InboxIcon className="h-6 w-6" />} title={failed.length ? "设备连接失败" : "暂无可用设备"}>
      {failed.map(c => (
        <div className="flex w-full max-w-[228px] items-center justify-between gap-2" key={c.key}>
          <span className="min-w-0 truncate">{c.name} · {PHASE_LABEL[c.status.phase]}</span>
          <button className="btn-outline shrink-0" onClick={() => void retryDevice(c.key)}>重试连接</button>
        </div>
      ))}
      <a className="text-action" href={href("environments")}>前往环境</a>
    </Empty>
  );
}

function ListSkeleton() {
  return (
    <div className="md:p-1.5" aria-busy>
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="flex h-[72px] animate-pulse items-center gap-3 px-4 md:h-auto md:gap-2.5 md:px-2.5 md:py-[9px]">
          <div className="h-[46px] w-[46px] shrink-0 rounded-xl bg-hover md:h-8 md:w-8 md:rounded-full" />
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
  phone,
  onSelect,
}: {
  items: ScopedConversation[];
  selectedId?: string;
  selectedDevice: DeviceKey;
  multi: boolean;
  phone: boolean;
  onSelect: () => void;
}) {
  useMinuteTick();
  return (
    <ul className="md:space-y-px md:p-1.5">
      {items.map((c) => (
        <ConvRow key={c.refKey} c={c} multi={multi} phone={phone}
          active={!!selectedId && c.contact_id === selectedId && c.device === selectedDevice} onSelect={onSelect} />
      ))}
    </ul>
  );
});

/**
 * 会话状态（与聊天顶栏一致）：有开放转人工请求才算「待人工」；已有人接手为「人工接管」。
 * 手机在第二行开头显示文字；电脑用头像角标，AI 接待是默认状态不加角标。
 */
function statusMark(c: ScopedConversation): { label: string; text: string; dot: string } {
  if (c.open_handoff) return { label: c.status === "human" ? "待人工" : "待协助", text: "font-medium text-warn", dot: "bg-warn" };
  switch (c.status) {
    case "human": return { label: "人工接管", text: "text-warn", dot: "bg-warn" };
    case "draft": return { label: "人机交互", text: "text-primary", dot: "bg-primary" };
    case "resolved": return { label: "已解决", text: "text-faint", dot: "bg-ok" };
    case "bot": return { label: "AI 接待", text: "text-faint", dot: "" };
    default: return { label: "", text: "", dot: "" };
  }
}

const ConvRow = memo(function ConvRow({
  c,
  multi,
  active,
  phone,
  onSelect,
}: {
  c: ScopedConversation;
  multi: boolean;
  active: boolean;
  phone: boolean;
  onSelect: () => void;
}) {
  const lastText = c.last_text;
  const who = c.last_role === "agent" ? "AI：" : c.last_role === "human" ? "我：" : "";
  const channel = channelLabel(c.channel);
  const mark = statusMark(c);
  // 未发送的回复草稿：正在编辑的会话不提示（内容随输入变化，离开后再显示最新内容）
  const hasDraft = useHasDraft(c.device, c.contact_id) && !active;
  const draft = hasDraft ? getDraft(c.device, c.contact_id).replace(/\s+/g, " ").trim() : "";
  const preview = c.last_kind === "location" ? lastText.split("\n")[0] || "地点" : lastText;
  return (
    <li className="relative">
      <span aria-hidden className="absolute left-[74px] right-0 top-0 h-px bg-line md:hidden [li:first-child>&]:hidden" />
      <a
        href={href("inbox", c.contact_id, c.device)}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          onSelect();
        }}
        aria-current={active ? "true" : undefined}
        title={channel}
        className={cx(
          "conversation-row group flex w-full items-center gap-3 px-4 text-left transition-colors md:gap-2.5 md:rounded-lg md:px-2.5 md:py-[9px]",
          phone && "h-[72px]",
          active ? "bg-select" : "active:bg-hover md:hover:bg-hover",
          multi && !c.deviceOnline && "opacity-60",
        )}
      >
        <span className="relative shrink-0">
          <Avatar name={c.name} device={c.device} size={phone ? 46 : 32} shape={phone ? "rounded" : "circle"} />
          {!phone && mark.dot && (
            <span
              className={cx("absolute -bottom-px -right-px h-2.5 w-2.5 rounded-full border-2", active ? "border-select" : "border-panel", mark.dot)}
              role="img"
              aria-label={mark.label}
            />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="sr-only">{channel}{phone || mark.dot ? "" : `，${mark.label}`}</span>
          <span className="flex items-baseline gap-1.5">
            <span className={cx("truncate text-[16px] leading-[22px] md:text-[13px] md:leading-5", c.unread ? "font-semibold" : "font-medium")}>{c.name}</span>
            {c.has_draft && <span className="shrink-0 text-[12px] leading-4 text-primary md:text-[11px]">待审批</span>}
            <span className="ml-auto shrink-0 text-[12px] tabular-nums text-faint md:text-[11px]">{relTime(c.updated_at)}</span>
          </span>
          <span className="mt-[3px] flex items-center gap-2 md:mt-px">
            <span className={cx("min-w-0 flex-1 truncate text-[14px] leading-5 md:text-[12px] md:leading-[18px]", c.unread ? "text-fg" : "text-muted")}>
              {hasDraft ? <>
                {phone && <span className="sr-only">{mark.label}，</span>}
                <span className="mr-1.5 font-medium text-danger">[草稿]</span>{draft}
              </> : <>
                {phone && mark.label && <span className={cx("mr-1.5 text-[12px] md:text-[11px]", mark.text)}>{mark.label}</span>}
                {lastText && who && <span className="text-faint">{who}</span>}
                {preview || " "}
              </>}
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
  return <Modal open={open} onClose={onClose} title="新建客户">
    {open && <NewContactForm onClose={onClose} />}
  </Modal>;
}

/** 固定字段：姓名、手机号（未停用时），加上可编辑的必填字段；渠道固定为网页 */
function NewContactForm({ onClose }: { onClose: () => void }) {
  const routeDevice = useDeviceKey();
  const scope = useConvStore((s) => s.scope);
  const connections = useConnections();
  const initialTarget = createTargetState(connections, scope, routeDevice);
  const [pickedDevice, setPickedDevice] = useState<DeviceKey>(() => initialTarget.defaultDevice);
  const targetState = resolveWriteTarget(connections, scope, pickedDevice, routeDevice);
  const device = targetState.device;
  const schema = useSchema(device);
  const conn = targetState.conn ?? getConn(device);
  const operable = targetState.canWrite;
  const modern = supports(conn, "client_schema_v1") === true;
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setValues({}); setErr(null); }, [device]);

  const find = (name: string) => schema.fields.find((f) => f.name === name);
  const nameField: FieldSpec = { ...(find("name") ?? { name: "name", label: "姓名", type: "string", editable: true }), required: true };
  const phoneField = modern ? find("phone") : find("phone") ?? { name: "phone", label: "手机号", type: "string", editable: true } as FieldSpec;
  const extra = modern ? schema.fields.filter((f) => f.required && f.editable && !["id", "name", "phone", "channel"].includes(f.name)) : [];
  const shown = [nameField, ...(phoneField ? [phoneField] : []), ...extra];
  const valueOf = (f: FieldSpec) => (f.name in values ? values[f.name] : f.default ?? null);
  // 字段定义没读到或当前工作区不可写入时禁用提交
  const ready = operable && (!modern || !!schema.payload);

  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!conn || !conn.canOperate) return setErr("当前工作区不可写入（只读或离线）");
    const clean = (f: FieldSpec) => { const v = valueOf(f); return typeof v === "string" ? v.trim() : v; };
    const problem = shown.map((f) => validateField(f, clean(f))).find(Boolean);
    if (problem) return setErr(problem);
    setBusy(true);
    setErr(null);
    try {
      const c: Contact = await conn.client.createContact({
        name: String(clean(nameField)),
        phone: phoneField && clean(phoneField) ? String(clean(phoneField)) : undefined,
        channel: "web",
        ...(extra.length ? { fields: Object.fromEntries(extra.map((f) => [f.name, clean(f)])) } : {}),
      });
      conn.events.emit({ type: "contact", contact_id: c.id });
      onClose();
      go("inbox", c.id, device);
    } catch (e) {
      // 结果待确认时刷新列表供核对，不自动重发
      if (isUnconfirmed(e)) void conn.convs.load();
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="space-y-3">
      <WriteTargetField target={targetState} onChange={setPickedDevice} />
      {operable && (ready ? shown.map((f, i) => (
        <FormRow key={`${device}:${f.name}`} label={f.label} required={f.required}>
          <FieldInput spec={f} value={valueOf(f)} onChange={(v) => setValues((s) => ({ ...s, [f.name]: v }))} autoFocus={i === 0} />
        </FormRow>
      )) : schema.status === "error"
        ? <p className="text-[13px] text-danger" role="alert">客户字段加载失败：{schema.error} <button type="button" className="btn-outline" onClick={() => void conn?.workspace.loadSchema()}>重试</button></p>
        : <Spinner />)}
      {err && <p className="text-2xs text-danger" role="alert">{err}</p>}
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" className="btn-ghost" onClick={onClose}>
          取消
        </button>
        <button className="btn-primary" disabled={busy || !ready}>
          {busy && <Spinner className="h-3.5 w-3.5" />}
          创建
        </button>
      </div>
    </form>
  );
}

/** 工作区未命名时只显示设备名 */
const targetLabel = (conn: DeviceConn) => [...new Set([workspaceTitle(conn), conn.name])].join(" · ");

/** 新建表单的写入目标：能改选时显示选择器，只有一台可写时直接标明，不可写时提示 */
export function WriteTargetField({ target, onChange, disabled }: {
  target: ReturnType<typeof resolveWriteTarget>; onChange: (device: DeviceKey) => void; disabled?: boolean;
}) {
  const { device, conn, usable, showPicker, showTarget, canWrite } = target;
  return <>
    {showPicker && <DeviceField value={device} onChange={onChange} usable={usable} selectedConn={conn} disabled={disabled} />}
    {showTarget && !showPicker && conn && (
      <div className="flex items-center justify-between gap-3 rounded-lg bg-sunken px-3 py-2 text-[13px]">
        <span className="shrink-0 text-muted">写入目标</span>
        <span className="min-w-0 truncate font-medium text-fg">{targetLabel(conn)}</span>
      </div>
    )}
    {!canWrite && (
      <p className="rounded-lg bg-warn-soft px-3 py-2 text-[13px] text-warn" role="alert">
        {showPicker ? "所选写入目标不可写入（只读或离线），请先切换目标后再提交" : "当前工作区不可写入（只读或离线）"}
      </p>
    )}
  </>;
}

function DeviceField({
  value,
  onChange,
  usable,
  selectedConn,
  disabled,
}: {
  value: DeviceKey;
  onChange: (v: DeviceKey) => void;
  usable: DeviceConn[];
  selectedConn?: DeviceConn | null;
  disabled?: boolean;
}) {
  const missingFromUsable = !usable.some((c) => c.key === value);
  return (
    <Field label="写入目标">
      <Select
        value={value}
        disabled={disabled}
        onChange={onChange}
        options={[
          ...(missingFromUsable
            ? [{
                value,
                label: selectedConn ? `${targetLabel(selectedConn)}（不可写入）` : `${value}（不可写入）`,
                disabled: true,
              }]
            : []),
          ...usable.map((c) => ({ value: c.key, label: `${targetLabel(c)}${c.isLocal ? "（本机）" : ""}` })),
        ]}
      />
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
  const scope = useConvStore((s) => s.scope);
  const connections = useConnections();
  const initialTarget = createTargetState(connections, scope, current?.device);
  const [pickedDevice, setPickedDevice] = useState<DeviceKey>(initialTarget.defaultDevice);
  const targetState = resolveWriteTarget(connections, scope, pickedDevice, current?.device);
  const usable = targetState.usable;
  const multi = targetState.showTarget || new Set(convs.map((c) => c.device)).size > 1;
  const currentKey = current ? refKey(current) : "";
  const [target, setTarget] = useState<string>("");
  const device = targetState.device;
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setTarget(currentKey && convs.some((c) => c.refKey === currentKey) ? currentKey : "");
      setPickedDevice(initialTarget.defaultDevice);
      setText("");
      setName("");
    }
    // 只在打开或切换会话时重置，打开期间保持选定设备不自动漂移
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, currentKey]);
  const picked = target ? convs.find((c) => c.refKey === target) : undefined;
  const targetConn = picked ? getConn(picked.device) : (targetState.conn ?? getConn(device));
  const canSend = !!targetConn?.canOperate;
  const showDevicePicker = !picked && targetState.showPicker;
  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (busy || !text.trim()) return;
    const targetDevice = picked?.device ?? device;
    const conn = getConn(targetDevice);
    if (!conn || !conn.canOperate) return toast("当前工作区不可写入（只读或离线）", "error");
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
    <Modal open={open} onClose={onClose} title="模拟客户消息">
      <form onSubmit={submit} className="space-y-3">
        <Field label="发送人">
          <Select
            value={target}
            onChange={setTarget}
            options={[
              { value: "", label: "新客户" },
              ...convs.map((c) => {
                const cc = getConn(c.device);
                return {
                  value: c.refKey,
                  label: `${c.name}${multi ? ` · ${cc ? `${workspaceTitle(cc)} · ${cc.name}` : c.deviceName}` : ""}`,
                  disabled: !cc?.canOperate,
                };
              }),
            ]}
          />
        </Field>
        {showDevicePicker && <DeviceField value={device} onChange={setPickedDevice} usable={usable} selectedConn={targetConn} />}
        {!showDevicePicker && (targetState.showTarget || multi) && targetConn && (
          <div className="flex items-center justify-between rounded-lg bg-sunken px-3 py-2 text-[13px]">
            <span className="text-muted">写入目标</span>
            <span className="min-w-0 truncate font-medium text-fg">{workspaceTitle(targetConn)} · {targetConn.name}</span>
          </div>
        )}
        {!canSend && (
          <p className="rounded-lg bg-warn-soft px-3 py-2 text-[13px] text-warn" role="alert">
            {showDevicePicker ? "所选写入目标不可写入（只读或离线），请先切换目标后再发送" : "当前工作区不可写入（只读或离线）"}
          </p>
        )}
        {!picked && (
          <Field label="称呼" required>
            <input required className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="新客户" />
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
          <button className="btn-primary" disabled={busy || !canSend || !text.trim() || (!picked && !name.trim())}>
            {busy && <Spinner className="h-3.5 w-3.5" />}
            发送
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** 与 Field 相同的排版，用于自带 aria-label 的组合控件（按钮、标签输入不能放进 label） */
export function FormRow({ label, required, hint, children }: { label: string; required?: boolean; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 flex items-baseline gap-2 text-[13px] font-medium text-muted" aria-hidden>
        <span className="min-w-0 break-words">{label}{required && <span className="text-danger"> *</span>}</span>
        {hint && <span className="ml-auto shrink-0 text-2xs font-normal tabular-nums text-faint">{hint}</span>}
      </div>
      {children}
    </div>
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
