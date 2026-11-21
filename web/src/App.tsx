import { Component, lazy, memo, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import { BookOpen, Bot, Briefcase, ChevronDown, ChevronRight, FileText, Hand, Inbox as InboxIcon, MessagesSquare, PanelLeftClose, PanelLeftOpen, Plus, Plug, Search, Server, Settings as SettingsIcon, Users, WifiOff, type LucideIcon } from "lucide-react";
import { countConvs, isMock, onConn, setTab, startAttention, startConvStore, startEvents, useConvStore, useHealth, type AgentSummary, type ConnState, type Tab } from "./core";
import { useAgents } from "./management";
import { Avatar, cx, go, href, Modal, Popover, Spinner, Toaster, useMedia } from "./ui";
import Inbox, { NewContactModal } from "./pages/Inbox";

const Agents = lazy(() => import("./pages/Agents"));
const Models = lazy(() => import("./pages/Models"));
const Jobs = lazy(() => import("./pages/Jobs"));
const Wiki = lazy(() => import("./pages/Wiki"));
const Tools = lazy(() => import("./pages/Tools"));
const Contacts = lazy(() => import("./pages/Contacts"));
const Settings = lazy(() => import("./pages/Contacts").then((m) => ({ default: m.Settings })));

// ---------------------------------------------------------------- 路由（hash）

const PAGES = ["inbox", "contacts", "jobs", "wiki", "plugins", "settings", "agents", "models"] as const;
type Page = (typeof PAGES)[number];
type Route = { page: Page; id?: string };
function parse(): Route {
  const [, page, ...rest] = location.hash.replace(/^#/, "").split("/");
  let id = rest.join("/") || undefined;
  try { if (id) id = decodeURIComponent(id); } catch { /* 保留原始路由参数 */ }
  if (page === "chat") return { page: "inbox", id };
  if (page === "tools") return { page: "plugins", id };
  return (PAGES as readonly string[]).includes(page) ? { page: page as Page, id } : { page: "inbox", id };
}
function useRoute() {
  const [r, setR] = useState(parse);
  useEffect(() => {
    const on = () => setR(parse());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return r;
}

// ---------------------------------------------------------------- 错误边界

class Boundary extends Component<{ children: ReactNode }, { err: Error | null }> {
  state = { err: null as Error | null };
  static getDerivedStateFromError(err: Error) {
    return { err };
  }
  render() {
    if (!this.state.err) return this.props.children;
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

const COLLAPSE_KEY = "sidebar-collapsed";
function useCollapsed() {
  const md = useMedia("(min-width: 1024px)");
  const [stored, setStored] = useState<boolean | null>(() => {
    try {
      const v = localStorage.getItem(COLLAPSE_KEY);
      return v === null ? null : v === "1";
    } catch {
      return null;
    }
  });
  const collapsed = stored ?? !md;
  const toggle = () => {
    const v = !collapsed;
    setStored(v);
    try {
      localStorage.setItem(COLLAPSE_KEY, v ? "1" : "0");
    } catch {
      /* 隐私模式 */
    }
  };
  return [collapsed, toggle] as const;
}

function NavLink({
  page, id, label, icon: Icon, collapsed, active, onClick, inset, count, urgent, avatar, status,
}: {
  page: Page; id?: string; label: string; icon?: LucideIcon; collapsed?: boolean;
  active?: boolean; onClick?: () => void; inset?: boolean; count?: number; urgent?: boolean; avatar?: string; status?: boolean;
}) {
  return (
    <a href={href(page, id)} onClick={onClick} aria-current={active ? "page" : undefined}
      aria-label={collapsed ? label : undefined} title={collapsed ? label : undefined}
      className={cx("nav-link", active && "nav-active", inset && "nav-inset", collapsed && "nav-collapsed")}>
      {Icon && <Icon aria-hidden className="h-4 w-4 shrink-0" />}
      {avatar !== undefined && <Avatar name={label} image={avatar} size={20} />}
      {!collapsed && <span className="min-w-0 flex-1 truncate">{label}</span>}
      {status !== undefined && <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", status ? "bg-ok" : "bg-faint")} role="img" aria-label={status ? "已启用" : "未启用"} title={status ? "已启用" : "未启用"} />}
      {count !== undefined && !collapsed && (count > 0 || status !== undefined) && <span className={cx("shrink-0 text-2xs tabular-nums", urgent ? "text-danger" : "text-faint")}>{count}</span>}
      {urgent && collapsed && <span className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-danger" />}
    </a>
  );
}

const SETTINGS_LINKS = [
  { page: "settings", label: "通用", icon: SettingsIcon },
  { page: "models", label: "模型服务", icon: Server },
  { page: "plugins", label: "插件", icon: Plug },
] as const;

const Sidebar = memo(function Sidebar({ route, agents, collapsed, toggle, onSearch, onNew, reachable }: {
  route: Route; agents?: AgentSummary[]; collapsed: boolean; toggle: () => void; onSearch: () => void; onNew: () => void; reachable: boolean | null;
}) {
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const convs = useConvStore((s) => s.convs);
  const tab = useConvStore((s) => s.tab);
  const counts = useMemo(() => countConvs(convs), [convs]);
  const inbox = route.page === "inbox";
  const knowledge = route.page === "jobs" || route.page === "wiki";
  const settings = SETTINGS_LINKS.some((item) => item.page === route.page);
  const filters: { key: Tab; label: string; icon: LucideIcon }[] = [
    { key: "all", label: "全部", icon: InboxIcon },
    { key: "human", label: "待人工", icon: Hand },
    { key: "bot", label: "AI 接待", icon: Bot },
  ];
  return (
    <nav aria-label="主导航" className={cx("hidden shrink-0 flex-col border-r border-line bg-sunken md:flex", collapsed ? "w-14" : "w-56")}>
      <div className={cx("relative flex h-14 shrink-0 items-center gap-2", collapsed ? "justify-center" : "px-3")}>
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-fg text-[12px] font-semibold text-panel" aria-hidden>骑</span>
        {!collapsed && <>
          <button className="btn-ghost min-w-0 flex-1 justify-between px-2 font-semibold" aria-expanded={workspaceOpen} onClick={() => setWorkspaceOpen(!workspaceOpen)}>骑手招聘 <ChevronDown className="h-4 w-4 text-muted" /></button>
          <Popover open={workspaceOpen} onClose={() => setWorkspaceOpen(false)} className="left-3 top-full w-44">
            <a className="popover-action" href={href("settings")} onClick={() => setWorkspaceOpen(false)}><SettingsIcon className="h-4 w-4" />工作区设置</a>
            <button className="popover-action" onClick={() => { setWorkspaceOpen(false); toggle(); }}><PanelLeftClose className="h-4 w-4" />收起侧边栏</button>
          </Popover>
        </>}
      </div>
      {!collapsed && <div className="mb-3 flex gap-1 px-2.5">
        <button className="btn-outline flex-1 justify-start text-muted" onClick={onSearch} aria-label="快速跳转" title="快速跳转 ⌘K"><Search className="h-4 w-4" />搜索</button>
        <button className="icon-btn" onClick={onNew} aria-label="新建骑手" title="新建骑手"><Plus className="h-4 w-4" /></button>
      </div>}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2.5 pb-4">
        {collapsed && <button className="nav-link nav-collapsed" onClick={onSearch} aria-label="快速跳转" title="快速跳转 ⌘K"><Search className="h-4 w-4" /></button>}
        <div>
          <NavLink page="inbox" id={inbox ? route.id : undefined} label="会话" icon={MessagesSquare} collapsed={collapsed} active={inbox && collapsed} urgent={collapsed && counts.human > 0} onClick={() => setTab("all")} />
          {!collapsed && filters.map(({ key, label, icon }) => (
            <NavLink key={key} page="inbox" id={inbox ? route.id : undefined} label={label} icon={icon} inset active={inbox && tab === key}
              count={counts[key]} urgent={key === "human"} onClick={() => setTab(key)} />
          ))}
        </div>
        <div>
          <div className="flex items-center gap-0.5">
            <NavLink page="agents" label="AI 员工" icon={Bot} collapsed={collapsed} active={route.page === "agents" && (collapsed || !route.id)} />
            {!collapsed && <a className="icon-btn shrink-0" href={href("agents", "new")} aria-label="添加 AI 员工" title="添加 AI 员工"><Plus className="h-4 w-4" /></a>}
          </div>
          {!collapsed && agents?.map((agent) => (
            <NavLink key={agent.id} page="agents" id={agent.id} label={agent.name} avatar={agent.avatar} status={agent.enabled}
              count={agent.conversations} inset active={route.page === "agents" && route.id === agent.id} />
          ))}
        </div>
        <div>
          <NavLink page="contacts" label="骑手档案" icon={Users} collapsed={collapsed} active={route.page === "contacts"} />
          <NavLink page="wiki" label="知识库" icon={BookOpen} collapsed={collapsed} active={collapsed && knowledge} />
          {!collapsed && <>
            <NavLink page="jobs" label="岗位" icon={Briefcase} inset active={route.page === "jobs"} />
            <NavLink page="wiki" label="通用文档" icon={FileText} inset active={route.page === "wiki"} />
          </>}
        </div>
        <NavLink page="plugins" label="插件" icon={Plug} collapsed={collapsed} active={route.page === "plugins"} />
      </div>
      <div className="border-t border-line px-2.5 py-2">
        <NavLink page="settings" label="设置" icon={SettingsIcon} collapsed={collapsed} active={collapsed && settings} />
        {!collapsed && SETTINGS_LINKS.filter(({ page }) => page !== "plugins").map(({ page, label, icon }) => <NavLink key={page} page={page} label={label} icon={icon} inset active={route.page === page} />)}
        {collapsed && <button className="nav-link nav-collapsed" onClick={toggle} aria-label="展开侧边栏" title="展开侧边栏"><PanelLeftOpen className="h-4 w-4" /></button>}
      </div>
      <div className={cx("flex items-center gap-2 border-t border-line py-3", collapsed ? "justify-center" : "px-3")} title="本机客服">
        <span className="relative"><Avatar name="客服" size={30} /><span aria-hidden className={cx("absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full border-2 border-sunken", reachable ? "bg-ok" : "bg-faint")} /></span>
        {!collapsed && <div className="min-w-0 leading-4"><div className="text-[13px] font-medium">本机客服</div><div className="text-2xs text-muted">{reachable ? "在线" : reachable === false ? "离线" : "连接中"}</div></div>}
      </div>
    </nav>
  );
});

function MobileNav({ route }: { route: Route }) {
  const human = useConvStore((s) => countConvs(s.convs).human);
  if (route.page === "inbox" && route.id) return null;
  const items = [
    { page: "inbox", label: "会话", icon: MessagesSquare, active: route.page === "inbox", dot: human > 0 },
    { page: "agents", label: "AI 员工", icon: Bot, active: route.page === "agents" },
    { page: "contacts", label: "骑手档案", icon: Users, active: route.page === "contacts" },
    { page: "wiki", label: "知识库", icon: BookOpen, active: route.page === "wiki" || route.page === "jobs" },
    { page: "settings", label: "设置", icon: SettingsIcon, active: SETTINGS_LINKS.some((x) => x.page === route.page) },
  ];
  return (
    <nav aria-label="主导航" className="flex shrink-0 justify-around border-t border-line bg-panel pb-[env(safe-area-inset-bottom)] md:hidden">
      {items.map(({ page, label, icon: Icon, active, dot }) => (
        <a key={page} href={href(page)} aria-current={active ? "page" : undefined}
          className={cx("relative flex h-14 flex-1 flex-col items-center justify-center gap-1 text-[11px]", active ? "font-semibold text-primary" : "text-muted")}>
          <Icon className="h-[18px] w-[18px]" aria-hidden />
          {label}
          {dot && <span className="absolute right-[calc(50%-14px)] top-2 h-1.5 w-1.5 rounded-full bg-danger" />}
        </a>
      ))}
    </nav>
  );
}

function SettingsLayout({ page, children, collapsed }: { page: Page; children: ReactNode; collapsed: boolean }) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-panel">
      <nav className={cx("page-tabs", !collapsed && "md:hidden")} aria-label="设置">
        {SETTINGS_LINKS.map(({ page: dest, label }) => <a key={dest} href={href(dest)} aria-current={page === dest ? "page" : undefined}>{label}</a>)}
      </nav>
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}

// ⌘K 快速跳转
function QuickJump({ open, onClose }: { open: boolean; onClose: () => void }) {
  const convs = useConvStore((s) => s.convs);
  const [q, setQ] = useState("");
  const [i, setI] = useState(0);
  useEffect(() => {
    if (open) {
      setQ("");
      setI(0);
    }
  }, [open]);
  const pages: { label: string; run: () => void }[] = [
    { label: "会话", run: () => go("inbox") },
    { label: "AI 员工", run: () => go("agents") },
    { label: "模型服务", run: () => go("models") },
    { label: "骑手档案", run: () => go("contacts") },
    { label: "岗位", run: () => go("jobs") },
    { label: "知识库", run: () => go("wiki") },
    { label: "插件", run: () => go("plugins") },
    { label: "设置", run: () => go("settings") },
  ];
  const kw = q.trim().toLowerCase();
  const results = [
    ...(convs ?? [])
      .filter((c) => !kw || `${c.name} ${c.contact_id}`.toLowerCase().includes(kw))
      .slice(0, 8)
      .map((c) => ({ key: c.contact_id, label: c.name, sub: c.stage, avatar: true, run: () => go("inbox", c.contact_id) })),
    ...pages.filter((p) => !kw || p.label.includes(kw)).map((p) => ({ key: p.label, label: p.label, sub: "页面", avatar: false, run: p.run })),
  ];
  const pick = (k: number) => {
    results[k]?.run();
    onClose();
  };
  return (
    <Modal open={open} onClose={onClose} title="快速跳转" width={480}>
      <input
        autoFocus
        className="input h-9"
        placeholder="骑手姓名、编号或页面"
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
              {r.avatar ? <Avatar name={r.label} size={22} /> : <ChevronRight className="h-4 w-4 text-faint" />}
              <span className="flex-1 truncate">{r.label}</span>
              <span className="text-2xs text-faint">{r.sub}</span>
            </button>
          </li>
        ))}
        {!results.length && <li className="px-2 py-3 text-center text-2xs text-faint">没有结果</li>}
      </ul>
    </Modal>
  );
}

// ---------------------------------------------------------------- 外壳

export default function App() {
  const route = useRoute();
  const { reachable } = useHealth();
  const [conn, setConn] = useState<ConnState>("connecting");
  const [jump, setJump] = useState(false);
  const [newContact, setNewContact] = useState(false);
  const [collapsed, toggle] = useCollapsed();
  const { agents, agentError, refresh } = useAgents(reachable);
  useEffect(() => onConn(setConn), []);
  useEffect(() => {
    startEvents();
    startConvStore();
    startAttention((id) => go("inbox", id));
  }, []);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setJump((v) => !v);
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);

  const offline = reachable === false;
  const sseDown = !offline && conn === "down";

  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      <a className="skip-link" href="#main-content" onClick={(e) => { e.preventDefault(); document.getElementById("main-content")?.focus(); }}>跳到主内容</a>
      <Sidebar route={route} agents={agents} collapsed={collapsed} toggle={toggle} onSearch={() => setJump(true)} onNew={() => setNewContact(true)} reachable={reachable} />
      <main id="main-content" tabIndex={-1} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {(offline || sseDown) && (
          <div
            role="status"
            className={cx(
              "flex h-8 shrink-0 items-center justify-center gap-2 text-2xs font-medium",
              offline ? "bg-danger-soft text-danger" : "bg-warn-soft text-warn",
            )}
          >
            <WifiOff className="h-3.5 w-3.5" />
            {offline ? "无法连接后端，正在重试" : "实时连接已断开，正在重连"}
          </div>
        )}
        {isMock() && <div className="demo-indicator" title="当前使用演示数据">演示</div>}
        <div className="min-h-0 flex-1">
          <Boundary key={route.page}>
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center text-muted">
                  <Spinner />
                </div>
              }
            >
              {route.page === "inbox" && <Inbox routeId={route.id} agents={agents} />}
              {route.page === "contacts" && <Contacts routeId={route.id} />}
              {route.page === "jobs" && <Jobs routeId={route.id} />}
              {route.page === "wiki" && <Wiki routeId={route.id} />}
              {route.page === "agents" && <Agents routeId={route.id} agents={agents} error={agentError} refresh={refresh} />}
              {SETTINGS_LINKS.some(({ page }) => page === route.page) && (
                <SettingsLayout page={route.page} collapsed={collapsed}>
                  {route.page === "plugins" && <Tools routeId={route.id} agents={agents ?? []} />}
                  {route.page === "settings" && <Settings />}
                  {route.page === "models" && <Models routeId={route.id} />}
                </SettingsLayout>
              )}
            </Suspense>
          </Boundary>
        </div>
        <MobileNav route={route} />
      </main>
      <QuickJump open={jump} onClose={() => setJump(false)} />
      <NewContactModal open={newContact} onClose={() => setNewContact(false)} />
      <Toaster />
    </div>
  );
}
