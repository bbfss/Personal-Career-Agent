import { Component, lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { BookMarked, BookOpen, Bot, Briefcase, Check, CheckCircle2, ChevronDown, ChevronRight, Ellipsis, FileText, Globe, Hand, Handshake, Laptop, LayoutDashboard, ListChecks, MessagesSquare, Network, PanelLeftClose, PanelLeftOpen, Plus, Search, Server, Settings as SettingsIcon, SlidersHorizontal, Sparkles, WifiOff, type LucideIcon } from "lucide-react";
// 工作台：只在认证门（Gate）判定为 ready 后懒加载挂载
import {
  agentPath, editKey, makeRef, parseAgentRoute, refKey, bannerDevice, canonicalHash, companyName, countConvs, DeviceContext, errText, followDevice, formatHref, getHostConn, GLOBAL_PAGES, isAggregateList,
  isControlOnly, isDeviceUpdating, isMock, landingDevice, loadProviders, moduleGate, normalizeDeviceKey, parseHash, platform, RESOURCE_PAGES, retryDevice,
  setDesktopRole, setScope, setTab, startAttention, startUpdates,
  useConn, useConnections, useConvStore, useDesktopHostState, useDeviceAgents, useScopedAgents, useScopedConns, useScopeModule, useUpdatesRevision, useWorkspace, useWorkspaceRevision,
  type AgentTab, type DeviceConn, type DeviceKey, type Page, type Ref, type Route, type Scope, type Tab,
} from "./core";
import { Avatar, cx, DeviceBadge, Empty, go, guardLeave, hasUnsaved, href, LeaveDialog, Modal, Optional, Popover, Spinner, toast, useMedia } from "./ui";
import Inbox from "./pages/Inbox";
import ActivityPopup from "./components/ActivityPopup";
import ApprovalBanner from "./components/ApprovalBanner";
import { AssistantDock } from "./components/Assistant";
import { useEnrollState } from "./components/EnrollWait";
import { PermissionOnboardingModal, permissionAutoOpenReady } from "./components/PermissionOnboarding";
import { isSettingsPage, SettingsModal } from "./components/SettingsModal";
// 静态引入：旧页面的懒加载资源失效后，更新入口仍然可用
import { RefreshButton, UpdateButton, UpdateMenuItem, UpdateMoreDot, UpdatesDialog } from "./components/Updates";
import { prepareMedia } from "./core/tunnel/transport";
import { PRODUCT_NAME } from "./Gate";
import { prefetchChannels } from "./management";
import { setSidebarCollapsedPref, useSidebarCollapsedPref } from "./prefs";

// 开发进度页与入口按需懒加载：云端托管构建下随工作台一起受认证门与私有资源鉴权保护
const progressPage = () => import("./pages/Progress");
const Progress = lazy(progressPage);
const ProgressNavLink = lazy(() => progressPage().then((m) => ({ default: m.ProgressNavLink })));
const ProgressMenuItem = lazy(() => progressPage().then((m) => ({ default: m.ProgressMenuItem })));
const ProgressMoreDot = lazy(() => progressPage().then((m) => ({ default: m.ProgressMoreDot })));

const Agents = lazy(() => import("./pages/Agents"));
const Models = lazy(() => import("./pages/Models"));
const Jobs = lazy(() => import("./pages/Jobs"));
const Wiki = lazy(() => import("./pages/Wiki"));
const Skills = lazy(() => import("./pages/Skills"));
const Boss = lazy(() => import("./pages/Boss"));
const Tools = lazy(() => import("./pages/Tools"));
const Contacts = lazy(() => import("./pages/Contacts"));
const Settings = lazy(() => import("./pages/Contacts").then((m) => ({ default: m.Settings })));
const Environments = lazy(() => import("./pages/Environments"));
const Account = lazy(() => import("./pages/Account"));

// ---------------------------------------------------------------- 路由（hash）

const readRoute = (): Route => {
  // 旧地址就地改写为规范地址：不新增历史记录，返回键不会绕回旧地址
  const canonical = canonicalHash(location.hash);
  if (canonical) history.replaceState(null, "", canonical);
  return parseHash(location.hash, normalizeDeviceKey);
};
const sameRoute = (a: Route, b: Route) => a.device === b.device && a.page === b.page && a.id === b.id;
function useRoute() {
  const [r, setR] = useState(readRoute);
  useConnections();
  const host = getHostConn();
  const hostId = host.info?.device_id;
  const hostIdentity = host.identityKey;
  const lastHostIdentity = useRef(hostIdentity);
  const current = useRef({ route: r, hash: location.hash });
  if (current.current.route !== r) current.current = { route: r, hash: location.hash };
  useEffect(() => {
    const on = () => {
      const next = readRoute();
      if (sameRoute(current.current.route, next)) return;
      if (editKey(current.current.route) === editKey(next)) { setR(next); return; }
      const previous = current.current.route;
      const versionOnly = previous.page === "agents" && next.page === "agents" && previous.device === next.device &&
        !!parseAgentRoute(next.id).id && parseAgentRoute(next.id).id === parseAgentRoute(previous.id).id;
      if (hasUnsaved(versionOnly)) {
        // 有未保存的修改：先退回原地址，确认放弃后再跳转
        const target = location.hash;
        history.replaceState(null, "", current.current.hash);
        guardLeave(() => { location.hash = target; }, undefined, versionOnly);
        return;
      }
      setR(next);
    };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  // 本机身份经确认切换后：清除旧设备的具体会话/条目路径，避免直接落到新设备的同名条目
  useEffect(() => {
    if (lastHostIdentity.current === hostIdentity) return;
    lastHostIdentity.current = hostIdentity;
    const cur = readRoute();
    if (cur.device === "local" && cur.id) {
      history.replaceState(null, "", formatHref(cur.page, undefined, "local"));
      setR({ device: "local", page: cur.page });
    }
  }, [hostIdentity]);
  // 本机真实 ID 到达后：#/d/<本机ID>/… 静默改写为无前缀地址
  useEffect(() => {
    if (!hostId) return;
    const prefix = "#/d/" + encodeURIComponent(hostId);
    const hash = location.hash;
    if (hash === prefix || hash.startsWith(prefix + "/")) {
      const next = readRoute();
      history.replaceState(null, "", formatHref(next.page, next.id, "local"));
    }
    setR((prev) => { const next = readRoute(); return sameRoute(prev, next) ? prev : next; });
  }, [hostId]);
  // 同一编辑器完成创建或上线后原地切换，保留另一标签的设置草稿。
  const onSavedRoute = (id: string) => {
    const route = current.current.route;
    if (route.page !== "agents" || parseAgentRoute(route.id).id !== parseAgentRoute(id).id) return;
    history.replaceState(null, "", formatHref("agents", id, route.device));
    setR({ ...route, id });
  };
  return { route: r, onSavedRoute };
}

// ---------------------------------------------------------------- 错误边界

/** 各浏览器加载懒加载模块或样式失败时的报错：多半是网页已更新、旧文件不在了，原地重试无效 */
const LOAD_ERROR = /dynamically imported module|Importing a module script failed|Unable to preload CSS|valid JavaScript MIME type/i;

class Boundary extends Component<{ children: ReactNode }, { err: Error | null }> {
  state = { err: null as Error | null };
  static getDerivedStateFromError(err: Error) {
    return { err };
  }
  render() {
    if (!this.state.err) return this.props.children;
    if (LOAD_ERROR.test(this.state.err.message)) return (
      <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
        <div className="text-[15px] font-semibold">页面加载失败</div>
        <RefreshButton>刷新页面</RefreshButton>
      </div>
    );
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
        <div className="text-[15px] font-semibold">页面出错了</div>
        <pre className="max-w-lg whitespace-pre-wrap text-2xs text-muted">
          {import.meta.env.DEV ? this.state.err.stack : this.state.err.message}
        </pre>
        <button className="btn-outline" onClick={() => this.setState({ err: null })}>
          重试
        </button>
      </div>
    );
  }
}

// ---------------------------------------------------------------- 侧边栏

function useCollapsed() {
  const md = useMedia("(min-width: 1024px)");
  const stored = useSidebarCollapsedPref();
  const collapsed = stored ?? !md;
  const toggle = () => setSidebarCollapsedPref(!collapsed);
  return [collapsed, toggle] as const;
}

const AUTH_ERR_PHASES = new Set(["unauthorized", "mismatch"]);
const isAuthErr = (c: DeviceConn) => AUTH_ERR_PHASES.has(c.status.phase);
/** 因更新重启而暂时断开：显示更新状态，不当作故障；授权失效和身份不匹配仍照常提示 */
const isRestarting = (c: DeviceConn) => isDeviceUpdating(c.key) &&
  (c.status.phase === "offline" || c.status.phase === "connecting" || (c.status.phase === "online" && c.connState === "down"));
const useEnabledConns = () => useConnections().filter((c) => c.enabled);
const useOnlineConns = () => useConnections().filter((c) => c.enabled && c.status.phase === "online");

function NavLink({
  page, id, device, label, icon: Icon, collapsed, active, onClick, inset, count, urgent, avatar, status, badge,
}: {
  page: Page; id?: string; device?: DeviceKey; label: string; icon?: LucideIcon; collapsed?: boolean;
  active?: boolean; onClick?: (e: MouseEvent<HTMLAnchorElement>) => void; inset?: boolean; count?: number; urgent?: boolean; avatar?: string; status?: boolean; badge?: ReactNode;
}) {
  return (
    <a href={href(page, id, device)} onClick={onClick} aria-current={active ? "page" : undefined}
      aria-label={collapsed ? label : undefined} title={collapsed ? label : undefined}
      className={cx("nav-link", active && "nav-active", inset && "nav-inset", collapsed && "nav-collapsed")}>
      {Icon && <Icon aria-hidden className="h-4 w-4 shrink-0" strokeWidth={1.75} />}
      {avatar !== undefined && <Avatar name={label} image={avatar} device={device} size={18} />}
      {!collapsed && <span className="min-w-0 flex-1 truncate">{label}</span>}
      {!collapsed && badge}
      {status !== undefined && <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", status ? "bg-ok" : "bg-faint")} role="img" aria-label={status ? "已启用" : "未启用"} title={status ? "已启用" : "未启用"} />}
      {count !== undefined && !collapsed && (count > 0 || status !== undefined) && <span className={cx("min-w-3 shrink-0 text-right text-[11px] tabular-nums", urgent && count > 0 ? "font-semibold text-warn" : "text-sidebar-muted")}>{count}</span>}
      {urgent && collapsed && <span className="absolute right-2 top-1.5 h-1.5 w-1.5 rounded-full bg-warn" />}
    </a>
  );
}

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

/** 左栏底部角色与连接状态胶囊：极简区分本机 AI 服务端 / 客户端，点击进入「环境与账号」 */
function ConnectionStatus({ collapsed, active }: { collapsed: boolean; active: boolean }) {
  useUpdatesRevision();
  const enabled = useEnabledConns();
  const online = enabled.filter((c) => c.status.phase === "online");
  const restarting = enabled.filter(isRestarting);
  const authErrors = enabled.filter((c) => isAuthErr(c) && !restarting.includes(c));
  const host = getHostConn();
  const controlOnly = isControlOnly();
  const remoteOnly = host.isRemoteOnly;
  const noLocalAgent = controlOnly || remoteOnly;
  let text: string, dot: string;
  if (noLocalAgent) {
    // 网页控制端或桌面遥控模式没有本机 AI 服务端：仅统计已连接在线设备
    if (restarting.length) {
      text = "正在更新";
      dot = "bg-primary";
    } else if (online.length > 0) {
      text = `在线 · ${online.length} 台设备`;
      dot = "bg-ok";
    } else if (enabled.some((c) => c.status.phase === "connecting")) {
      text = "连接中";
      dot = "bg-warn";
    } else if (authErrors.length > 0) {
      text = "授权异常";
      dot = "bg-danger";
    } else {
      text = "未连接服务端";
      dot = "bg-faint";
    }
  } else if (isRestarting(host)) {
    text = "正在更新";
    dot = "bg-primary";
  } else if (host.status.phase !== "online") {
    const phase = host.status.phase;
    const err = isAuthErr(host);
    text = phase === "connecting" ? "连接中" : err ? "异常" : "离线";
    dot = phase === "connecting" ? "bg-warn" : "bg-danger";
  } else if (restarting.length) {
    text = "正在更新";
    dot = "bg-primary";
  } else if (authErrors.length) {
    text = `${authErrors.length} 台设备异常`;
    dot = "bg-danger";
  } else {
    text = `在线 · ${Math.max(1, online.length)} 台设备`;
    dot = "bg-ok";
  }
  const RoleIcon = controlOnly ? Globe : remoteOnly ? Laptop : Server;
  const shortRole = noLocalAgent ? "客户端" : "服务端";
  const fullName = controlOnly ? "网页客户端" : remoteOnly ? "桌面客户端（仅远程遥控）" : "本机 AI 服务端";
  const label = [fullName, text, isMock() && "演示"].filter(Boolean).join(" · ");
  const isError = dot === "bg-danger";
  const pulse = dot === "bg-warn" || dot === "bg-primary";
  if (collapsed) {
    return (
      <a
        href={href("environments")}
        aria-current={active ? "page" : undefined}
        aria-label={label}
        title={label}
        className={cx("nav-link nav-collapsed relative", active && "nav-active")}
      >
        <RoleIcon className={cx("h-4 w-4 shrink-0", isError && "text-danger")} strokeWidth={1.75} aria-hidden />
        <span
          className={cx(
            "pointer-events-none absolute bottom-1 right-1.5 h-2 w-2 rounded-full ring-2 ring-sidebar",
            dot,
            pulse && "animate-pulse",
          )}
          aria-hidden
        />
      </a>
    );
  }
  return (
    <a
      href={href("environments")}
      aria-current={active ? "page" : undefined}
      aria-label={label}
      title={label}
      className={cx(
        "ml-auto inline-flex h-7 max-w-full min-w-0 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition-colors duration-100",
        active
          ? "border-line bg-select text-sidebar-fg"
          : isError
            ? "border-danger/30 bg-danger-soft/70 text-danger hover:bg-danger-soft"
            : "border-line/70 bg-sidebar-hover text-sidebar-muted hover:border-line hover:bg-hover hover:text-sidebar-fg",
      )}
    >
      <span
        className={cx(
          "h-[6px] w-[6px] shrink-0 rounded-full",
          dot,
          dot === "bg-ok" && "ring-2 ring-ok/20",
          isError && "ring-2 ring-danger/20",
          pulse && "animate-pulse",
        )}
        aria-hidden
      />
      <RoleIcon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} aria-hidden />
      <span className="truncate">{shortRole}</span>
      {dot === "bg-ok" && online.length > 1 && (
        <span className="shrink-0 text-[11px] tabular-nums opacity-70">{online.length}</span>
      )}
    </a>
  );
}

/** 左上角与窗口标题：始终显示当前选中的设备名，多台汇总时显示「全部设备」 */
function useScopeTitle() {
  const scope = useConvStore((s) => s.scope);
  const online = useOnlineConns();
  const enabled = useEnabledConns();
  const list = online.length ? online : enabled;
  if (!list.length) return PRODUCT_NAME;
  if (scope !== "all") return list.find((c) => c.key === scope)?.name || enabled.find((c) => c.key === scope)?.name || PRODUCT_NAME;
  return list.length === 1 ? list[0].name : "全部设备";
}

/** 范围切换菜单项：仅列出已连接在线设备（主标题始终为设备名，工作区名作为副标题），多台在线时加「全部设备」 */
function ScopeItems({ route, onPick }: { route: Route; onPick: () => void }) {
  useWorkspaceRevision();
  const online = useOnlineConns();
  const scope = useConvStore((s) => s.scope);
  const pick = (next: Scope) => {
    onPick();
    if (next === "all" || GLOBAL_PAGES.has(route.page) || (route.device === next && !isAggregateList(route))) return setScope(next);
    guardLeave(() => {
      setScope(next);
      go(route.page, undefined, next);
    });
  };
  const item = (key: Scope, label: ReactNode, sub = "") => (
    <button key={key} type="button" className="popover-action" role="menuitemradio" aria-checked={scope === key} tabIndex={-1} onClick={() => pick(key)}>
      <span className="min-w-0 flex-1">
        <span className="block truncate">{label}</span>
        {sub && <span className="block truncate text-2xs text-faint">{sub}</span>}
      </span>
      {scope === key && <Check className="h-4 w-4 shrink-0 text-primary" aria-hidden />}
    </button>
  );
  return <>
    {online.map((c) => {
      const sub = [c.isLocal && "本机", companyName(c)].filter(Boolean).join(" · ");
      return item(c.key, c.name, sub);
    })}
    {online.length > 1 && item("all", "全部设备")}
  </>;
}

const Sidebar = memo(function Sidebar({ route, collapsed, toggle, onSearch, onUpdates }: {
  route: Route; collapsed: boolean; toggle: () => void; onSearch: () => void; onUpdates: () => void;
}) {
  const workspace = useScopeTitle();
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [groups, setGroups] = useState({ inbox: true, agents: true });
  const convs = useConvStore((s) => s.scoped);
  const tab = useConvStore((s) => s.tab);
  const scope = useConvStore((s) => s.scope);
  const parsedAgent = route.page === "agents" ? parseAgentRoute(route.id) : null;
  const currentAgentId = parsedAgent?.id && parsedAgent.id !== "new" ? parsedAgent.id : undefined;
  const currentAgentTab = parsedAgent?.tab ?? "prompt";
  const currentAgentKey = currentAgentId ? refKey(makeRef(route.device, currentAgentId)) : null;
  const [expandedAgent, setExpandedAgent] = useState<string | null>(currentAgentKey);
  useEffect(() => {
    setExpandedAgent(currentAgentKey);
  }, [currentAgentKey]);
  const isCurrentAgent = (a: { id: string; device: DeviceKey }) => route.device === a.device && a.id === currentAgentId;
  const agents = useScopedAgents().filter(a => a.enabled || isCurrentAgent(a));
  const agentAssets: { tab: AgentTab; label: string; icon: LucideIcon }[] = [
    { tab: "prompt", label: "工作规则", icon: FileText },
    { tab: "examples", label: "口吻素材", icon: BookMarked },
    { tab: "skills", label: "技能 SOP", icon: Sparkles },
    { tab: "learn", label: "学习记录", icon: ListChecks },
    { tab: "setup", label: "渠道与能力", icon: SlidersHorizontal },
  ];
  const onlineConns = useOnlineConns();
  const multi = onlineConns.length > 1 && scope === "all";
  const jobs = useScopeModule("jobs");
  const counts = useMemo(() => countConvs(convs), [convs]);
  const inbox = route.page === "inbox";
  const inboxId = inbox ? route.id : undefined;
  const inboxDevice = inbox ? route.device : undefined;
  const settings = isSettingsPage(route.page);
  const filters: { key: Tab; label: string; icon: LucideIcon }[] = [
    { key: "bot", label: "AI 接待", icon: Bot },
    { key: "draft", label: "人机交互", icon: Handshake },
    { key: "human", label: "待人工", icon: Hand },
    { key: "resolved", label: "已解决", icon: CheckCircle2 },
  ];
  // 分组折叠按钮：平时隐藏，悬停或键盘聚焦该组时出现
  const groupToggle = (key: keyof typeof groups, label: string, className?: string) => {
    const action = `${groups[key] ? "收起" : "展开"}${label}导航`;
    return <button type="button" className={cx("sidebar-icon-btn h-5 w-5 shrink-0 opacity-0 focus-visible:opacity-100 group-hover/grp:opacity-100", !groups[key] && "opacity-100", className)} aria-label={action} title={action}
      aria-expanded={groups[key]} onClick={() => setGroups((previous) => ({ ...previous, [key]: !previous[key] }))}>
      <ChevronDown aria-hidden className={cx("h-3 w-3", !groups[key] && "-rotate-90")} />
    </button>;
  };
  const onInboxClick = () => {
    if (collapsed) {
      setTab("all");
      return;
    }
    if (inbox && tab === "all" && groups.inbox) {
      setGroups((previous) => ({ ...previous, inbox: false }));
      return;
    }
    setTab("all");
    if (!groups.inbox) setGroups((previous) => ({ ...previous, inbox: true }));
  };
  const onAgentsClick = (e: { preventDefault: () => void }) => {
    if (route.page === "agents" && !route.id && groups.agents) {
      e.preventDefault();
      setGroups((previous) => ({ ...previous, agents: false }));
      return;
    }
    if (!groups.agents) setGroups((previous) => ({ ...previous, agents: true }));
  };
  const divider = <div className="mx-3 my-2 h-px bg-sidebar-border" aria-hidden />;
  return (
    // 顶部行与主区各栏顶栏同为 48px、底边对齐（浏览器端主区是带 8px 外边距 + 1px 边框的浮起卡片，故顶部留 9px）；桌面无边框窗口里它兼作标题栏（可拖动窗口、双击最大化）。
    // macOS 交通灯独占顶部行左侧，设备切换落到第二行；收起态侧栏加宽到可容纳交通灯（见 index.css「沉浸式窗口外壳」）
    <nav aria-label="主导航" className={cx("sidebar hidden h-full shrink-0 flex-col pb-2.5 pt-[9px] text-sidebar-fg md:flex", collapsed ? "is-collapsed w-14 px-2" : "w-56 px-2")}>
      <div className={cx("sidebar-head relative flex h-12 shrink-0 items-center gap-2", collapsed ? "is-collapsed justify-center" : "pl-2 pr-0.5")}>
        <button type="button" className={cx("scope-switch flex min-w-0 items-center gap-2 rounded-md text-left", !collapsed && "flex-1")} aria-expanded={workspaceOpen} aria-haspopup="menu"
          aria-label={`切换设备，当前 ${workspace}`} title={workspace} onClick={() => setWorkspaceOpen(!workspaceOpen)}>
          <span className="scope-mark flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md bg-sidebar-fg text-[12px] font-semibold text-sidebar" aria-hidden>{[...workspace][0]}</span>
          {!collapsed && <>
            <span className="min-w-0 truncate text-[13px] font-semibold text-sidebar-fg">{workspace}</span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-sidebar-muted" aria-hidden />
          </>}
        </button>
        {!collapsed && <button className="sidebar-toggle sidebar-icon-btn" onClick={toggle} aria-label="收起侧边栏" title="收起侧边栏"><PanelLeftClose className="h-4 w-4" strokeWidth={1.75} /></button>}
        <Popover open={workspaceOpen} onClose={() => setWorkspaceOpen(false)} className="left-1 top-full mt-1 max-h-[70vh] w-60 overflow-y-auto">
          <ScopeItems route={route} onPick={() => setWorkspaceOpen(false)} />
          {onlineConns.length > 0 && <div role="separator" className="-mx-1 my-1 h-px bg-line" />}
          <a className="popover-action" role="menuitem" tabIndex={-1} href={href("environments")} onClick={() => setWorkspaceOpen(false)}>
            <Network className="h-4 w-4 text-muted" aria-hidden />管理设备与环境
          </a>
        </Popover>
      </div>
      <div className="shrink-0 pb-2 pt-2.5">
        {collapsed
          ? <button className="nav-link nav-collapsed" onClick={onSearch} aria-label="快速跳转" title={`快速跳转 ${IS_MAC ? "⌘K" : "Ctrl K"}`}><Search className="h-4 w-4" strokeWidth={1.75} /></button>
          : <button type="button" onClick={onSearch} aria-label="快速跳转" aria-keyshortcuts={IS_MAC ? "Meta+K" : "Control+K"}
            className="flex h-[30px] w-full items-center gap-2 rounded-[7px] border border-line bg-panel px-2 text-[13px] text-faint transition-colors hover:border-input-line hover:text-muted">
            <Search className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden />
            <span className="flex-1 text-left">搜索</span>
            <kbd className="font-mono text-[11px] text-faint">{IS_MAC ? "⌘K" : "Ctrl K"}</kbd>
          </button>}
      </div>
      <div className="-mx-2 min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-3">
        <div className="space-y-px">
          <NavLink page="home" label="工作台" icon={LayoutDashboard} collapsed={collapsed} active={route.page === "home"} />
          <div className="group/grp relative">
            <NavLink page="inbox" id={inboxId} device={inboxDevice} label="会话" icon={MessagesSquare} collapsed={collapsed} active={inbox && (collapsed ? tab !== "human" : !groups.inbox || tab === "all")}
              count={collapsed || !groups.inbox ? undefined : counts.all} urgent={collapsed && counts.human > 0} onClick={onInboxClick} />
            {!collapsed && !groups.inbox && groupToggle("inbox", "会话", "absolute right-1 top-[5px]")}
            {!collapsed && groups.inbox && groupToggle("inbox", "会话", "absolute right-6 top-[5px]")}
          </div>
          {!collapsed && groups.inbox && filters.map(({ key, label, icon }) => (
            <NavLink key={key} page="inbox" id={inboxId} device={inboxDevice} label={label} icon={icon} inset active={inbox && tab === key}
              count={key === "resolved" ? undefined : counts[key]} urgent={key === "human"} onClick={() => setTab(key)} />
          ))}
          {collapsed && <NavLink page="inbox" id={inboxId} device={inboxDevice} label="待人工" icon={Hand} collapsed active={inbox && tab === "human"}
            count={counts.human} urgent={counts.human > 0} onClick={() => setTab("human")} />}
        </div>
        {collapsed ? <>
          {divider}
          <NavLink page="agents" label="AI 员工" icon={Bot} collapsed active={route.page === "agents"} />
          {divider}
        </> : <>
          <div className="nav-group group/grp mt-3">
            <a href={href("agents")} aria-current={route.page === "agents" && !route.id ? "page" : undefined}
              onClick={onAgentsClick}
              className={cx("min-w-0 flex-1 truncate rounded transition-colors hover:text-sidebar-fg", route.page === "agents" && !route.id && "text-sidebar-fg")}>AI 员工</a>
            {groupToggle("agents", "AI 员工")}
            <a className="sidebar-icon-btn h-5 w-5 shrink-0" href={href("agents", "new")} aria-label="添加 AI 员工" title="添加 AI 员工"><Plus className="h-3.5 w-3.5" /></a>
          </div>
          {groups.agents && <div className="space-y-px">
            {agents.map((agent) => {
              const current = isCurrentAgent(agent);
              const expanded = expandedAgent === agent.refKey;
              return (
                <div key={agent.refKey}>
                  <NavLink page="agents" id={agent.id} device={agent.device} label={agent.name} avatar={agent.avatar} status={agent.enabled}
                    count={agent.conversations} active={current && !expanded}
                    onClick={(e) => {
                      if (expanded && current) {
                        e.preventDefault();
                        setExpandedAgent(null);
                        return;
                      }
                      setExpandedAgent(agent.refKey);
                    }}
                    badge={multi ? <DeviceBadge name={agent.deviceName} platform={agent.devicePlatform} compact /> : undefined} />
                  {expanded && (
                    <div className="mb-1 ml-4 mt-0.5 space-y-px border-l border-sidebar-border pl-2" role="group" aria-label={`${agent.name} 专属资产`}>
                      {agentAssets.map(({ tab: assetTab, label, icon }) => (
                        <NavLink
                          key={assetTab}
                          page="agents"
                          id={agentPath(agent.id, { version: current ? parsedAgent?.version : undefined, tab: assetTab })}
                          device={agent.device}
                          label={label}
                          icon={icon}
                          active={current && currentAgentTab === assetTab}
                        />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>}
          <div className="nav-group mt-3">资料</div>
        </>}
        <div className="space-y-px">
          <NavLink page="wiki" label="知识库" icon={BookOpen} collapsed={collapsed} active={route.page === "wiki" || route.page === "contacts"} />
          {jobs && <NavLink page="jobs" label="岗位" icon={Briefcase} collapsed={collapsed} active={route.page === "jobs"} />}
          <NavLink page="skills" label="技能" icon={Sparkles} collapsed={collapsed} active={route.page === "skills"} />
          <NavLink page="channels" label="渠道接入" icon={Globe} collapsed={collapsed} active={route.page === "channels"} />
        </div>
      </div>
      <div className={cx("shrink-0 border-t border-sidebar-border/60 pt-2.5", collapsed ? "flex flex-col items-center gap-1" : "flex items-center gap-1")}>
        <a
          href={href("settings")}
          aria-current={settings && route.page !== "channels" && route.page !== "environments" && route.page !== "account" ? "page" : undefined}
          aria-label="设置"
          title="设置"
          className={cx(
            "nav-link nav-collapsed",
            !collapsed && "h-7 min-h-0 w-7 shrink-0 rounded-lg",
            settings && route.page !== "channels" && route.page !== "environments" && route.page !== "account" && "nav-active",
          )}
        >
          <SettingsIcon aria-hidden className="h-4 w-4 shrink-0" strokeWidth={1.75} />
        </a>
        <Optional><ProgressNavLink collapsed={collapsed} active={route.page === "progress"} /></Optional>
        <UpdateButton collapsed={collapsed} onOpen={onUpdates} />
        {collapsed && (
          <button type="button" className="nav-link nav-collapsed" onClick={toggle} aria-label="展开侧边栏" title="展开侧边栏">
            <PanelLeftOpen className="h-4 w-4" strokeWidth={1.75} />
          </button>
        )}
        <ConnectionStatus collapsed={collapsed} active={route.page === "environments" || route.page === "account"} />
      </div>
    </nav>
  );
});


// 手机底部一级导航：工作台、会话、知识库、AI 员工，其余入口收进「更多」
const MORE_LINKS = [
  { page: "channels", label: "渠道接入", icon: Globe },
  { page: "jobs", label: "岗位", icon: Briefcase },
  { page: "skills", label: "技能", icon: Sparkles },
  { page: "settings", label: "设置", icon: SettingsIcon },
] as const;

function MobileNav({ route, onUpdates }: { route: Route; onUpdates: () => void }) {
  const human = useConvStore((s) => countConvs(s.scoped).human);
  const jobs = useScopeModule("jobs");
  const multi = useOnlineConns().length > 1;
  const [more, setMore] = useState(false);
  useEffect(() => setMore(false), [route.page, route.id]);
  if (route.page === "inbox" && route.id) return null;
  const items = [
    { page: "home", label: "工作台", icon: LayoutDashboard, active: route.page === "home" },
    { page: "inbox", label: "会话", icon: MessagesSquare, active: route.page === "inbox", count: human },
    { page: "wiki", label: "知识库", icon: BookOpen, active: route.page === "wiki" || route.page === "contacts" },
    { page: "agents", label: "AI 员工", icon: Bot, active: route.page === "agents" },
  ] as const;
  const moreActive = isSettingsPage(route.page) || route.page === "progress" || MORE_LINKS.some((x) => x.page === route.page);
  const tabCls = (active: boolean) => cx("relative flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-[3px] px-0.5 text-[11px] transition-colors", active ? "font-medium text-primary" : "text-faint");
  return (
    <nav aria-label="主导航" className="flex shrink-0 border-t border-line bg-panel px-2 pb-[env(safe-area-inset-bottom)] md:hidden">
      {items.map((item) => {
        const Icon = item.icon;
        const count = "count" in item ? item.count : 0;
        return (
          <a key={item.page} href={href(item.page)} aria-current={item.active ? "page" : undefined} className={tabCls(item.active)}>
            <Icon className="h-[22px] w-[22px] shrink-0" strokeWidth={item.active ? 2.1 : 1.6} aria-hidden />
            <span className="max-w-full truncate">{item.label}</span>
            {count > 0 && <span className="absolute left-[calc(50%+4px)] top-1 min-w-4 rounded-full bg-warn px-[5px] text-center text-[10px] font-semibold leading-4 tabular-nums text-panel ring-2 ring-panel">
              {count > 99 ? "99+" : count}<span className="sr-only"> 个待人工</span>
            </span>}
          </a>
        );
      })}
      <div className="relative flex min-w-0 flex-1">
        <button type="button" className={cx(tabCls(moreActive || more), "w-full")} aria-haspopup="menu" aria-expanded={more} onClick={() => setMore((v) => !v)}>
          <Ellipsis className="h-[22px] w-[22px] shrink-0" strokeWidth={moreActive ? 2.1 : 1.6} aria-hidden />
          <span className="max-w-full truncate">更多</span>
          <Optional><ProgressMoreDot /></Optional>
          <UpdateMoreDot />
        </button>
        <Popover open={more} onClose={() => setMore(false)} className="bottom-full right-0 mb-2 max-h-[75vh] w-56 overflow-y-auto">
          {multi && <>
            <ScopeItems route={route} onPick={() => setMore(false)} />
            <div role="separator" className="-mx-1 my-1 h-px bg-line" />
          </>}
          {MORE_LINKS.filter(({ page }) => page !== "jobs" || jobs).map(({ page, label, icon: Icon }) => {
            const active = page === "settings" ? isSettingsPage(route.page) : route.page === page;
            return <a key={page} className={cx("popover-action", active && "font-medium")} role="menuitem" tabIndex={-1} href={href(page)} aria-current={active ? "page" : undefined}
              onClick={() => setMore(false)}><Icon className="h-4 w-4 text-muted" aria-hidden />{label}</a>;
          })}
          <Optional><ProgressMenuItem active={route.page === "progress"} onClick={() => setMore(false)} /></Optional>
          <UpdateMenuItem onOpen={onUpdates} onClick={() => setMore(false)} />
        </Popover>
      </div>
    </nav>
  );
}

// ⌘K 快速跳转
function QuickJump({ open, onClose }: { open: boolean; onClose: () => void }) {
  const convs = useConvStore((s) => s.scoped);
  const scope = useConvStore((s) => s.scope);
  const multi = useOnlineConns().length > 1 && scope === "all";
  const jobs = useScopeModule("jobs");
  const [q, setQ] = useState("");
  const [i, setI] = useState(0);
  useEffect(() => {
    if (open) {
      setQ("");
      setI(0);
    }
  }, [open]);
  const pages: { label: string; run: () => void }[] = [
    { label: "工作台", run: () => go("home") },
    { label: "会话", run: () => go("inbox") },
    { label: "AI 员工", run: () => go("agents") },
    { label: "联系人档案", run: () => go("contacts") },
    { label: "知识库", run: () => go("wiki") },
    ...(jobs ? [{ label: "岗位", run: () => go("jobs") }] : []),
    { label: "技能", run: () => go("skills") },
    { label: "渠道", run: () => go("channels") },
    { label: "MCP", run: () => go("mcp") },
    { label: "插件", run: () => go("plugins") },
    { label: "模型服务", run: () => go("models") },
    { label: "向量模型", run: () => go("embeddings") },
    { label: "学习模型", run: () => go("proposals") },
    { label: "设置 · 通用", run: () => go("settings") },
    { label: "设置 · 外观", run: () => go("settings", "appearance") },
    { label: "设置 · 状态与诊断", run: () => go("settings", "health") },
    { label: "环境与账号", run: () => go("environments") },
    { label: "开发进度", run: () => go("progress") },
  ];
  const kw = q.trim().toLowerCase();
  const results: { key: string; label: string; sub?: string; avatar?: DeviceKey; badge?: ReactNode; run: () => void }[] = [
    ...(convs ?? [])
      .filter((c) => !kw || `${c.name} ${c.contact_id}`.toLowerCase().includes(kw))
      .slice(0, 8)
      .map((c) => ({
        key: c.refKey, label: c.name, sub: c.stage, avatar: c.device,
        badge: multi ? <DeviceBadge name={c.deviceName} platform={c.devicePlatform} offline={!c.deviceOnline} className="max-w-[120px] shrink-0" /> : undefined,
        run: () => go("inbox", c.contact_id, c.device),
      })),
    ...pages.filter((p) => !kw || p.label.toLowerCase().includes(kw)).map((p) => ({ key: "page:" + p.label, label: p.label, sub: "页面", run: p.run })),
  ];
  const pick = (k: number) => {
    results[k]?.run();
    onClose();
  };
  return (
    <Modal open={open} onClose={onClose} title="快速跳转" width={480}>
      <input
        data-autofocus
        className="input h-9"
        placeholder="联系人姓名、编号或页面"
        aria-label="快速跳转"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setI(0);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "ArrowDown") (e.preventDefault(), setI((x) => Math.min(x + 1, results.length - 1)));
          if (e.key === "ArrowUp") (e.preventDefault(), setI((x) => Math.max(x - 1, 0)));
          if (e.key === "Enter") pick(i);
        }}
      />
      <ul className="-mx-1 mt-2 max-h-80 overflow-y-auto" role="listbox">
        {results.map((r, k) => (
          <li key={r.key} role="option" aria-selected={k === i}>
            <button
              onMouseEnter={() => setI(k)}
              onClick={() => pick(k)}
              className={cx("flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px]", k === i && "bg-hover")}
            >
              {r.avatar ? <Avatar name={r.label} device={r.avatar} size={22} /> : <ChevronRight className="h-4 w-4 text-faint" />}
              <span className="flex-1 truncate">{r.label}</span>
              {r.badge}
              {r.sub && <span className="shrink-0 text-2xs text-faint">{r.sub}</span>}
            </button>
          </li>
        ))}
        {!results.length && <li className="px-2 py-3 text-center text-2xs text-faint">没有结果</li>}
      </ul>
    </Modal>
  );
}

// 顶部断线提示：只针对当前页面所属的设备；汇总多台设备的列表不因某台断线整页告警
export function DeviceBanner({ route }: { route: Route }) {
  useUpdatesRevision();
  const enabled = useEnabledConns();
  const resourceScoped = useScopedConns();
  const scope = useConvStore((s) => s.scope);
  const routeConn = useConn(route.device);
  const single = enabled.length <= 1 && !!routeConn?.isLocal;
  const scoped = RESOURCE_PAGES.has(route.page) ? resourceScoped : enabled.filter((c) => scope === "all" || c.key === scope);
  const device = single ? "local" : bannerDevice(route, scoped);
  const conn = useConn(device ?? route.device);
  const view = useWorkspace(device ?? route.device);
  if (device === null || !conn?.enabled) return null;
  if (isRestarting(conn)) return (
    <div role="status" className="app-drag titlebar-end flex h-8 shrink-0 items-center justify-center gap-2 border-b border-line bg-sunken px-4 text-2xs text-muted">
      <Spinner className="h-3.5 w-3.5 motion-reduce:animate-none" />
      <span className="min-w-0 truncate">{single ? "正在更新，等待重新连接" : `正在更新，等待 ${conn.name} 重新连接`}</span>
    </div>
  );
  const phase = conn.status.phase;
  let text = "", warn = false;
  if (phase === "offline") text = single ? "无法连接后端，正在重试" : `${conn.name} 离线，正在重试`;
  else if (phase === "unauthorized") text = `${conn.name} 授权已失效，需重新配对`;
  else if (phase === "mismatch") text = `${conn.name} 的地址指向了另一台设备`;
  else if (phase === "online" && conn.connState === "down") {
    text = single ? "实时连接已断开，正在重连" : `${conn.name} 实时连接已断开，正在重连`;
    warn = true;
  }
  if (!text && view.status === "error" && !GLOBAL_PAGES.has(route.page)) return (
    <div role="alert" className="app-drag titlebar-end flex min-h-8 shrink-0 items-center justify-center gap-2 bg-danger-soft px-4 py-1 text-2xs font-medium text-danger">
      <span className="min-w-0 truncate">工作区信息加载失败：{view.error}</span>
      <button type="button" className="shrink-0 underline underline-offset-2" onClick={() => void conn.workspace.loadWorkspace()}>重试</button>
    </div>
  );
  if (!text) return null;
  return (
    <div role="status" className={cx("app-drag titlebar-end flex h-8 shrink-0 items-center justify-center gap-2 text-2xs font-medium", warn ? "bg-warn-soft text-warn" : "bg-danger-soft text-danger")}>
      <WifiOff className="h-3.5 w-3.5" aria-hidden />
      {text}
      {conn.isLocal && phase === "mismatch" && (
        <button type="button" className="underline underline-offset-2" onClick={() => {
          if (route.device === "local" && route.id) location.replace(formatHref(route.page, undefined, "local"));
          void retryDevice(conn.key);
        }}>确认切换</button>
      )}
      {!warn && (!single || phase === "unauthorized") && !(conn.isLocal && phase === "mismatch") && (
        <a className="underline underline-offset-2" href={href("environments")}>前往环境</a>
      )}
    </div>
  );
}

/** 范围内任意一台设备启用岗位模块即可使用；状态未确定前不下结论 */
function JobsGate({ routeId }: { routeId?: string }) {
  const conns = useScopedConns();
  const gate = moduleGate(conns, "jobs");
  if (gate === "ready") return <Jobs routeId={routeId} />;
  if (gate === "loading") return <div className="flex h-full items-center justify-center text-muted"><Spinner /></div>;
  return <Empty icon={<Briefcase className="h-6 w-6" />}
    title={gate === "disabled" ? "此工作区未启用岗位" : gate === "error" ? "工作区信息加载失败" : "设备未连接"}>
    {gate === "error" && <button type="button" className="btn-outline mt-1"
      onClick={() => conns.forEach((c) => { if (c.workspace.state.workspace.error) void c.workspace.loadWorkspace(); })}>重试</button>}
  </Empty>;
}

/** 桌面端 AI 服务端模式关闭窗口时的应用内确认弹窗 */
function CloseConfirmModal() {
  const [open, setOpen] = useState(false);
  const [remember, setRemember] = useState(false);
  useEffect(() => {
    const sub = platform().onClosePrompt;
    if (!sub) return;
    return sub(() => {
      platform().ackClosePrompt?.();
      setRemember(false);
      setOpen(true);
    });
  }, []);
  useEffect(() => {
    const sub = platform().onQuitGuard;
    if (!sub) return;
    return sub(() => {
      const dirty = hasUnsaved();
      platform().ackQuitGuard?.(dirty);
      if (!dirty) {
        platform().replyQuitGuard?.(true);
        return;
      }
      guardLeave(
        () => platform().replyQuitGuard?.(true),
        () => platform().replyQuitGuard?.(false),
      );
    });
  }, []);
  const reply = (action: "minimize" | "quit" | "cancel") => {
    setOpen(false);
    platform().respondClosePrompt?.(action, action === "cancel" ? false : remember);
  };
  return (
    <Modal open={open} onClose={() => reply("cancel")} title="ServiceAgent 会在后台保持运行" width={400}>
      <div className="space-y-4">
        <p className="text-sm text-muted">最小化到托盘后将继续自动回复消息；完全退出会停止本机 AI 服务端。</p>
        <label className="flex cursor-pointer items-center gap-2 text-xs text-muted select-none">
          <input type="checkbox" className="h-3.5 w-3.5 accent-primary" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          下次不再提示
        </label>
        <div className="flex items-center justify-end gap-2 pt-1">
          <button type="button" className="btn-outline" onClick={() => reply("cancel")}>取消</button>
          <button type="button" className="btn-outline text-danger" onClick={() => reply("quit")}>完全退出</button>
          <button type="button" className="btn-primary" onClick={() => reply("minimize")}>最小化到托盘</button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- 外壳

export default function App() {
  const { route, onSavedRoute } = useRoute();
  const inSettings = isSettingsPage(route.page);
  const shellRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = shellRef.current;
    if (el) el.inert = inSettings;
  }, [inSettings]);
  const [lastMainRoute, setLastMainRoute] = useState<Route>(() =>
    inSettings ? { device: "local", page: "inbox" } : route,
  );
  useEffect(() => {
    if (!inSettings) setLastMainRoute(route);
  }, [inSettings, route]);
  const mainRoute = inSettings ? lastMainRoute : route;
  const closeSettings = useCallback(() => {
    guardLeave(() => {
      go(lastMainRoute.page, lastMainRoute.id, lastMainRoute.device);
    });
  }, [lastMainRoute]);
  useDesktopHostState();
  const [jump, setJump] = useState(false);
  const [updates, setUpdates] = useState(false);
  const [enablingLocal, setEnablingLocal] = useState(false);
  const openUpdates = useCallback(() => setUpdates(true), []);
  const [collapsed, toggle] = useCollapsed();
  const hostAgents = useDeviceAgents("local").agents;
  const { agents: scopedAgents } = useDeviceAgents(route.device);
  const { agents: mainScopedAgents } = useDeviceAgents(mainRoute.device);
  const routeConn = useConn(route.device);
  const mainRouteConn = useConn(mainRoute.device);
  const host = getHostConn();
  const hostPending = host.status.phase === "connecting";
  const controlOnly = isControlOnly();
  const noLocalAgent = controlOnly || host.isRemoteOnly;
  const enroll = useEnrollState();
  const remotes = useEnabledConns().filter((c) => !c.isLocal);
  const onlineConns = useOnlineConns();
  const onlineSig = onlineConns.map((c) => `${c.identityKey}:${c.generation}`).join("|");
  useEffect(() => {
    if (onlineConns.length > 0) prefetchChannels(onlineConns);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onlineSig]);
  const workspace = useScopeTitle();
  const scopeDevice = useConvStore((s) => s.device);
  useEffect(() => {
    document.title = workspace;
  }, [workspace]);
  useEffect(() => {
    void loadProviders().catch(() => {});
    // 远端设备的图片 / 音视频经隧道由 Service Worker 代理；只在登录并进入工作台后注册
    if (controlOnly) void prepareMedia().catch(() => {});
  }, []);
  // 网页控制端或桌面遥控模式打开设备页但没有指定设备：转到在线的远端设备；首次连接最多等 8 秒
  const hostScoped = route.device === "local" && !GLOBAL_PAGES.has(route.page);
  const landing = noLocalAgent && hostScoped && remotes.length > 0;
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    if (!landing) return;
    const timer = setTimeout(() => setWaited(true), 8000);
    return () => clearTimeout(timer);
  }, [landing]);
  const firstRemote = landingDevice(remotes, scopeDevice, !waited);
  // 打开具体条目或设备级页面时范围跟着切换；汇总页列表的地址带着上次访问的设备，不能因此把范围锁到离线设备
  const explicit = !isAggregateList(route);
  const routeEnabled = !!routeConn?.enabled;
  useEffect(() => {
    if (routeEnabled && !GLOBAL_PAGES.has(route.page)) followDevice(route.device, explicit);
  }, [routeEnabled, route.device, route.page, route.id, explicit]);
  useEffect(() => {
    if (noLocalAgent && hostScoped && (!controlOnly || enroll.phase === "member") && firstRemote) {
      location.replace(formatHref(route.page, route.id, firstRemote.key));
    }
  }, [noLocalAgent, controlOnly, hostScoped, enroll.phase, firstRemote, route.page, route.id]);
  useEffect(() => startUpdates(), []);
  useEffect(() => startAttention((target: Ref) => go("inbox", target.id, normalizeDeviceKey(target.device))), []);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        // 其他模态框（如截图大图灯箱）打开时不弹出全局快速跳转，避免在其下方抢占焦点
        if (!jump && document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        e.preventDefault();
        setJump((v) => !v);
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [jump]);

  const unknownDevice = route.device !== "local" && !routeConn?.enabled;
  const mainUnknownDevice = mainRoute.device !== "local" && !mainRouteConn?.enabled;
  const device = route.device;
  const mainDevice = mainRoute.device;
  const scopeKey = routeConn?.identityKey ?? device;
  const mainScopeKey = mainRouteConn?.identityKey ?? mainDevice;
  // 汇总页按范围重建：换公司后不沿用上一家的筛选和缓存；同一范围内打开不同设备的联系人不重建
  const range = useConvStore((s) => s.scope);
  const rangeKey = useConn(range)?.identityKey ?? range;
  const spinner = <div className="flex h-full items-center justify-center text-muted"><Spinner /></div>;
  const enableLocalAgent = async () => {
    setEnablingLocal(true);
    try {
      await setDesktopRole("agent");
      toast("已开启本机 AI 服务端", "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setEnablingLocal(false);
    }
  };
  const emptyControlGate = (
    <Empty icon={<Network className="h-6 w-6" />} title="还没有可连接的 AI 服务端">
      <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
        {platform().isDesktop && platform().setRole && host.isRemoteOnly && (
          <button type="button" className="btn-primary" disabled={enablingLocal} onClick={() => void enableLocalAgent()}>
            {enablingLocal ? <Spinner /> : "在本机开启 AI 服务端"}
          </button>
        )}
        <a className="btn-outline" href={href("environments", "add")}>添加环境</a>
      </div>
    </Empty>
  );
  // 网页控制端或桌面遥控模式没有本机 AI 服务端：设备页等待跳转到远端设备
  const controlGate = !noLocalAgent || !hostScoped ? null : remotes.length ? spinner : emptyControlGate;
  const mainHostScoped = mainRoute.device === "local" && !GLOBAL_PAGES.has(mainRoute.page);
  const mainControlGate = !noLocalAgent || !mainHostScoped ? null : remotes.length ? spinner : emptyControlGate;
  // 启动权限引导只在「正式进入工作台」后自动弹出：遥控模式须已登录且已落到可用设备页；本机模式须服务在线且账号探测结束
  const permissionReady = permissionAutoOpenReady({
    remoteOnly: noLocalAgent,
    signedIn: Boolean(enroll.account),
    placeholder: mainControlGate !== null,
    unknownDevice: mainUnknownDevice,
    hostPhase: host.status.phase,
    session: enroll.session,
  });

  const settingsSection = route.id === "appearance" ? "appearance" : route.id === "health" ? "health" : "general";

  return (
    <div ref={shellRef} className="app-shell">
      {/* 无边框桌面窗口在窄布局（如放大页面后侧栏隐藏）时的顶部拖拽条，为交通灯 / 右上角窗口按钮留出位置；宽布局与浏览器不显示 */}
      <div className="titlebar-spacer titlebar-spacer-compact" aria-hidden />
      <a className="skip-link" href="#main-content" onClick={(e) => { e.preventDefault(); document.getElementById("main-content")?.focus(); }}>跳到主内容</a>
      <Sidebar route={route} collapsed={collapsed} toggle={toggle} onSearch={() => setJump(true)} onUpdates={openUpdates} />
      <DeviceContext.Provider value={mainDevice}>
        <main id="main-content" tabIndex={-1} aria-hidden={inSettings || undefined} className="app-card">
          <DeviceBanner route={mainRoute} />
          <ApprovalBanner />
          <ActivityPopup />
          {isMock() && <div className="demo-indicator md:hidden" title="当前使用演示数据">演示</div>}
          <div className="flex min-h-0 flex-1">
          <div data-pages className="min-h-0 min-w-0 flex-1">
            {mainControlGate ?? (mainUnknownDevice ? (
              hostPending && !mainRouteConn ? (
                <div className="flex h-full items-center justify-center text-muted"><Spinner /></div>
              ) : (
                <Empty icon={<Network className="h-6 w-6" />} title={mainRouteConn ? "该设备已关闭连接" : "未找到该设备"}>
                  <a className="btn-outline mt-1" href={href("environments")}>前往环境</a>
                </Empty>
              )
            ) : (
              <Boundary key={mainRoute.page}>
                <Suspense
                  fallback={
                    <div className="flex h-full items-center justify-center text-muted">
                      <Spinner />
                    </div>
                  }
                >
                  {mainRoute.page === "home" && <Boss key={rangeKey} routeId={mainRoute.id} agents={mainScopedAgents} />}
                  {mainRoute.page === "inbox" && <Inbox routeId={mainRoute.id} agents={hostAgents} desktopFilters={!collapsed} />}
                  {mainRoute.page === "contacts" && <Contacts key={rangeKey} routeId={mainRoute.id} agents={mainScopedAgents} />}
                  {mainRoute.page === "jobs" && <JobsGate key={rangeKey} routeId={mainRoute.id} />}
                  {/* 可编辑的资料页不按范围重建：自动范围随设备上下线变化时，正在编辑的内容不能丢；各条目按设备身份各自重建 */}
                  {mainRoute.page === "wiki" && <Wiki routeId={mainRoute.id} />}
                  {mainRoute.page === "skills" && <Skills routeId={mainRoute.id} />}
                  {mainRoute.page === "progress" && <Progress />}
                  {mainRoute.page === "agents" && <Agents key={mainRoute.id ? mainScopeKey : "list"} routeId={mainRoute.id} onSavedRoute={onSavedRoute} />}
                </Suspense>
              </Boundary>
            ))}
          </div>
          {!mainControlGate && !mainUnknownDevice && <AssistantDock route={mainRoute} />}
          </div>
          <MobileNav route={route} onUpdates={openUpdates} />
        </main>
      </DeviceContext.Provider>
      {inSettings && (
        <DeviceContext.Provider value={device}>
          <SettingsModal route={route} onClose={closeSettings}>
            {controlGate ?? (unknownDevice ? (
              hostPending && !routeConn ? (
                <div className="flex h-full items-center justify-center text-muted"><Spinner /></div>
              ) : (
                <Empty icon={<Network className="h-6 w-6" />} title={routeConn ? "该设备已关闭连接" : "未找到该设备"}>
                  <a className="btn-outline mt-1" href={href("environments")}>前往环境</a>
                </Empty>
              )
            ) : (
              <Boundary key={`${route.page}:${route.page === "settings" ? settingsSection : ""}`}>
                <Suspense fallback={spinner}>
                  {(route.page === "channels" || route.page === "mcp" || route.page === "plugins") && (
                    <Tools key={route.page === "channels" ? "channels" : route.id ? scopeKey : route.page} section={route.page} routeId={route.id} agents={scopedAgents ?? []} />
                  )}
                  {route.page === "settings" && <Settings section={settingsSection} onOpenUpdates={openUpdates} />}
                  {route.page === "environments" && <Environments routeId={route.id} />}
                  {route.page === "account" && <Account />}
                  {route.page === "models" && <Models key={route.id ? scopeKey : "models"} tab="chat" routeId={route.id} />}
                  {route.page === "embeddings" && <Models key={route.id ? scopeKey : "embeddings"} tab="embeddings" routeId={route.id} />}
                  {route.page === "proposals" && <Models key="proposals" tab="proposals" routeId={route.id} />}
                </Suspense>
              </Boundary>
            ))}
          </SettingsModal>
        </DeviceContext.Provider>
      )}
      <QuickJump open={jump} onClose={() => setJump(false)} />
      <UpdatesDialog open={updates} onClose={() => setUpdates(false)} />
      <LeaveDialog />
      <CloseConfirmModal />
      <PermissionOnboardingModal ready={!platform().managedHost && permissionReady} autoOpenDelayMs={350} />
    </div>
  );
}
