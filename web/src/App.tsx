import { Component, lazy, memo, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  BookOpen,
  Bot,
  Briefcase,
  ChevronDown,
  ChevronRight,
  FileText,
  Hand,
  Inbox as InboxIcon,
  MessageSquare,
  MessagesSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Plus,
  Search,
  Server,
  Settings as SettingsIcon,
  SquarePen,
  Users,
  WifiOff,
  type LucideIcon,
} from "lucide-react";
import {
  countConvs,
  isMock,
  onConn,
  setTab,
  startAttention,
  startConvStore,
  startEvents,
  useConvStore,
  useHealth,
  type AgentSummary,
  type ConnState,
  type Tab,
} from "./core";
import { useAgents } from "./management";
import { Avatar, cx, go, href, Modal, Spinner, Tip, Toaster, useMedia } from "./ui";
import Inbox, { NewContactModal } from "./pages/Inbox";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { TooltipProvider } from "@/components/ui/tooltip";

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
  try {
    if (id) id = decodeURIComponent(id);
  } catch {
    /* 保留原始路由参数 */
  }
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
        <div className="text-[16px] font-semibold">页面出错了</div>
        <pre className="max-w-lg whitespace-pre-wrap text-[12px] text-muted-foreground">
          {import.meta.env.DEV ? this.state.err.stack : this.state.err.message}
        </pre>
        <Button variant="outline" onClick={() => this.setState({ err: null })}>
          重试
        </Button>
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
  page,
  id,
  label,
  icon: Icon,
  collapsed,
  active,
  onClick,
  inset,
  count,
  urgent,
  avatar,
  status,
}: {
  page: Page;
  id?: string;
  label: string;
  icon?: LucideIcon;
  collapsed?: boolean;
  active?: boolean;
  onClick?: () => void;
  inset?: boolean;
  count?: number;
  urgent?: boolean;
  avatar?: string;
  status?: boolean;
}) {
  const link = (
    <a
      href={href(page, id)}
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      aria-label={collapsed ? label : undefined}
      className={cx("nav-link", active && "nav-active", inset && "nav-inset", collapsed && "nav-collapsed")}
    >
      {Icon && <Icon aria-hidden strokeWidth={1.75} className={cx("size-[18px] shrink-0", active ? "text-primary-text" : "text-muted-foreground")} />}
      {avatar !== undefined && <Avatar name={label} image={avatar} size={22} />}
      {!collapsed && <span className="min-w-0 flex-1 truncate">{label}</span>}
      {status !== undefined && !collapsed && (
        <span
          className={cx("size-1.5 shrink-0 rounded-full", status ? "bg-success" : "bg-faint")}
          role="img"
          aria-label={status ? "已启用" : "未启用"}
          title={status ? "已启用" : "未启用"}
        />
      )}
      {count !== undefined && !collapsed && (count > 0 || status !== undefined) && (
        <span
          className={cx(
            "shrink-0 text-[12px] tabular-nums",
            urgent && count > 0 ? "font-semibold text-destructive-text" : active ? "font-medium text-primary-text" : "text-faint",
          )}
        >
          {count}
        </span>
      )}
      {urgent && collapsed && <span className="absolute right-2 top-2 size-2 rounded-full bg-destructive" />}
    </a>
  );
  return collapsed ? <Tip label={label} side="right">{link}</Tip> : link;
}

function SidebarGroup({
  label,
  icon: Icon,
  open,
  onToggle,
  action,
  children,
}: {
  label: string;
  icon: LucideIcon;
  open: boolean;
  onToggle: () => void;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="nav-link flex-1 font-medium text-foreground/85"
        >
          <Icon aria-hidden strokeWidth={1.75} className="size-[18px] shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{label}</span>
          <ChevronDown
            aria-hidden
            className={cx("size-4 shrink-0 text-faint transition-transform duration-150", !open && "-rotate-90")}
          />
        </button>
        {action}
      </div>
      {open && (
        <div className="ml-[18px] flex flex-col gap-0.5 border-l border-border pl-2.5 pt-0.5">
          {children}
        </div>
      )}
    </div>
  );
}

const SETTINGS_LINKS = [
  { page: "settings", label: "通用", icon: SettingsIcon },
  { page: "models", label: "模型服务", icon: Server },
  { page: "plugins", label: "插件", icon: Plug },
] as const;

const Sidebar = memo(function Sidebar({
  route,
  agents,
  collapsed,
  toggle,
  onSearch,
  onNew,
  reachable,
}: {
  route: Route;
  agents?: AgentSummary[];
  collapsed: boolean;
  toggle: () => void;
  onSearch: () => void;
  onNew: () => void;
  reachable: boolean | null;
}) {
  const convs = useConvStore((s) => s.convs);
  const tab = useConvStore((s) => s.tab);
  const counts = useMemo(() => countConvs(convs), [convs]);
  const [groups, setGroups] = useState({ convs: true, agents: true, wiki: true, settings: false });
  const toggleGroup = (k: keyof typeof groups) => setGroups((g) => ({ ...g, [k]: !g[k] }));
  const inbox = route.page === "inbox";
  const knowledge = route.page === "jobs" || route.page === "wiki";
  const settings = route.page === "settings" || route.page === "models";

  const convFilters: { key: Tab; label: string; icon: LucideIcon }[] = [
    { key: "all", label: "全部会话", icon: MessagesSquare },
    { key: "bot", label: "AI 接待", icon: Bot },
    { key: "resolved", label: "已解决", icon: InboxIcon },
  ];

  return (
    <nav
      aria-label="主导航"
      className={cx(
        "hidden shrink-0 flex-col border-r border-border bg-sidebar md:flex",
        collapsed ? "w-[60px]" : "w-[236px]",
      )}
    >
      {/* 工作区切换（Chatwoot 顶部风格） */}
      <div className={cx("flex h-14 shrink-0 items-center gap-2.5", collapsed ? "justify-center px-2" : "px-3.5")}>
        <span
          className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground"
          aria-hidden
        >
          <MessageSquare className="size-3.5" strokeWidth={2.2} />
        </span>
        {!collapsed && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center justify-between gap-1.5 rounded-lg px-1.5 py-1.5 text-left text-[15px] font-semibold tracking-tight text-foreground transition-colors hover:bg-sidebar-accent/70"
              >
                <span className="truncate">骑手招聘</span>
                <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-48">
              <DropdownMenuGroup>
                <DropdownMenuItem asChild>
                  <a href={href("settings")}>
                    <SettingsIcon />
                    工作区设置
                  </a>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={toggle}>
                  <PanelLeftClose />
                  收起侧边栏
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {/* 搜索 + 新建按钮 */}
      {!collapsed && (
        <div className="flex items-center gap-2 px-3 pb-3">
          <button
            type="button"
            onClick={onSearch}
            aria-label="快速跳转"
            title="快速跳转 ⌘K"
            className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg border border-border bg-background px-3 text-[14px] text-faint transition-colors hover:border-input hover:text-muted-foreground"
          >
            <Search className="size-4 shrink-0" strokeWidth={1.75} />
            <span className="truncate">搜索…</span>
          </button>
          <Tip label="新建骑手" side="bottom">
            <Button variant="secondary" size="icon" onClick={onNew} aria-label="新建骑手">
              <SquarePen strokeWidth={1.75} />
            </Button>
          </Tip>
        </div>
      )}

      {/* 导航树 */}
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2.5 pb-4">
        {collapsed && (
          <Tip label="搜索 (⌘K)" side="right">
            <button type="button" className="nav-link nav-collapsed" onClick={onSearch} aria-label="快速跳转">
              <Search className="size-[18px]" strokeWidth={1.75} />
            </button>
          </Tip>
        )}

        {/* My Inbox 风格入口：待人工队列 */}
        <NavLink
          page="inbox"
          id={inbox ? route.id : undefined}
          label="待人工"
          icon={Hand}
          collapsed={collapsed}
          active={inbox && tab === "human"}
          count={counts.human}
          urgent
          onClick={() => setTab("human")}
        />

        {/* 可折叠分组：会话 */}
        {collapsed ? (
          <NavLink
            page="inbox"
            id={inbox ? route.id : undefined}
            label="会话"
            icon={MessagesSquare}
            collapsed
            active={inbox && tab !== "human"}
            onClick={() => setTab("all")}
          />
        ) : (
          <SidebarGroup
            label="会话"
            icon={MessagesSquare}
            open={groups.convs}
            onToggle={() => toggleGroup("convs")}
          >
            {convFilters.map(({ key, label }) => (
              <NavLink
                key={key}
                page="inbox"
                id={inbox ? route.id : undefined}
                label={label}
                inset
                active={inbox && tab === key}
                count={counts[key]}
                onClick={() => setTab(key)}
              />
            ))}
          </SidebarGroup>
        )}

        {/* 可折叠分组：AI 员工（Teams 风格） */}
        {collapsed ? (
          <NavLink page="agents" label="AI 员工" icon={Bot} collapsed active={route.page === "agents"} />
        ) : (
          <SidebarGroup
            label="AI 员工"
            icon={Bot}
            open={groups.agents}
            onToggle={() => toggleGroup("agents")}
            action={
              <Tip label="添加 AI 员工" side="right">
                <Button variant="ghost" size="icon-xs" asChild aria-label="添加 AI 员工">
                  <a href={href("agents", "new")}>
                    <Plus strokeWidth={1.75} />
                  </a>
                </Button>
              </Tip>
            }
          >
            <NavLink
              page="agents"
              label="全部员工"
              inset
              active={route.page === "agents" && !route.id}
            />
            {agents?.map((agent) => (
              <NavLink
                key={agent.id}
                page="agents"
                id={agent.id}
                label={agent.name}
                avatar={agent.avatar}
                status={agent.enabled}
                count={agent.conversations}
                inset
                active={route.page === "agents" && route.id === agent.id}
              />
            ))}
          </SidebarGroup>
        )}

        {/* 可折叠分组：知识库（Folders 风格） */}
        {collapsed ? (
          <NavLink page="wiki" label="知识库" icon={BookOpen} collapsed active={knowledge} />
        ) : (
          <SidebarGroup
            label="知识库"
            icon={BookOpen}
            open={groups.wiki}
            onToggle={() => toggleGroup("wiki")}
          >
            <NavLink page="jobs" label="岗位" icon={Briefcase} inset active={route.page === "jobs"} />
            <NavLink page="wiki" label="通用文档" icon={FileText} inset active={route.page === "wiki"} />
          </SidebarGroup>
        )}

        {/* 一级直达：骑手档案、插件 */}
        <NavLink page="contacts" label="骑手档案" icon={Users} collapsed={collapsed} active={route.page === "contacts"} />
        <NavLink page="plugins" label="插件" icon={Plug} collapsed={collapsed} active={route.page === "plugins"} />

        <Separator className="my-1" />

        {/* 设置 */}
        {collapsed ? (
          <>
            <NavLink page="settings" label="设置" icon={SettingsIcon} collapsed active={settings} />
            <Tip label="展开侧边栏" side="right">
              <button type="button" className="nav-link nav-collapsed" onClick={toggle} aria-label="展开侧边栏">
                <PanelLeftOpen className="size-[18px]" strokeWidth={1.75} />
              </button>
            </Tip>
          </>
        ) : (
          <SidebarGroup
            label="设置"
            icon={SettingsIcon}
            open={groups.settings || settings}
            onToggle={() => toggleGroup("settings")}
          >
            {SETTINGS_LINKS.filter(({ page }) => page !== "plugins").map(({ page, label, icon }) => (
              <NavLink key={page} page={page} label={label} icon={icon} inset active={route.page === page} />
            ))}
          </SidebarGroup>
        )}
      </div>

      {/* 底部用户卡片（Chatwoot Mathew M 风格） */}
      <div
        className={cx(
          "flex shrink-0 items-center gap-3 border-t border-border py-3",
          collapsed ? "justify-center px-2" : "px-3.5",
        )}
        title="本机客服"
      >
        <span className="relative shrink-0">
          <Avatar name="客服" size={34} />
          <span
            aria-hidden
            className={cx(
              "absolute bottom-0 right-0 size-2.5 rounded-full border-2 border-sidebar",
              reachable ? "bg-success" : "bg-faint",
            )}
          />
        </span>
        {!collapsed && (
          <div className="min-w-0 flex-1 leading-tight">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-[14px] font-semibold text-foreground">本机客服</span>
              {isMock() && (
                <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground" title="当前使用演示数据">
                  演示
                </span>
              )}
            </div>
            <div className="mt-0.5 truncate text-[12px] text-muted-foreground">
              {reachable ? "在线" : reachable === false ? "离线" : "连接中"}
            </div>
          </div>
        )}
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
    <nav
      aria-label="主导航"
      className="flex shrink-0 justify-around border-t border-border bg-background pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      {items.map(({ page, label, icon: Icon, active, dot }) => (
        <a
          key={page}
          href={href(page)}
          aria-current={active ? "page" : undefined}
          className={cx(
            "relative flex h-14 flex-1 flex-col items-center justify-center gap-1 text-[11px]",
            active ? "font-semibold text-primary-text" : "text-muted-foreground",
          )}
        >
          <Icon className="size-[19px]" strokeWidth={1.75} aria-hidden />
          {label}
          {dot && <span className="absolute right-[calc(50%-14px)] top-2 size-2 rounded-full bg-destructive" />}
        </a>
      ))}
    </nav>
  );
}

function SettingsLayout({ page, children, collapsed }: { page: Page; children: ReactNode; collapsed: boolean }) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <nav className={cx("page-tabs", !collapsed && "md:hidden")} aria-label="设置">
        {SETTINGS_LINKS.map(({ page: dest, label }) => (
          <a key={dest} href={href(dest)} aria-current={page === dest ? "page" : undefined}>
            {label}
          </a>
        ))}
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
    ...pages
      .filter((p) => !kw || p.label.includes(kw))
      .map((p) => ({ key: p.label, label: p.label, sub: "页面", avatar: false, run: p.run })),
  ];
  const pick = (k: number) => {
    results[k]?.run();
    onClose();
  };
  return (
    <Modal open={open} onClose={onClose} title="快速跳转" width={500}>
      <div className="relative">
        <Search className="search-icon" />
        <Input
          autoFocus
          className="h-10 pl-9"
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
      </div>
      <ul className="mt-3 flex max-h-80 flex-col gap-0.5 overflow-y-auto" role="listbox">
        {results.map((r, k) => (
          <li key={r.key} role="option" aria-selected={k === i}>
            <button
              type="button"
              onMouseEnter={() => setI(k)}
              onClick={() => pick(k)}
              className={cx(
                "flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[14px] transition-colors",
                k === i && "bg-accent",
              )}
            >
              {r.avatar ? <Avatar name={r.label} size={26} /> : <ChevronRight className="size-4 text-faint" />}
              <span className="flex-1 truncate font-medium text-foreground">{r.label}</span>
              <span className="text-[12px] text-faint">{r.sub}</span>
            </button>
          </li>
        ))}
        {!results.length && <li className="px-3 py-6 text-center text-[13px] text-faint">没有匹配的结果</li>}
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
    <TooltipProvider>
      <div className="flex h-full min-h-0 flex-col bg-background md:flex-row">
        <a
          className="skip-link"
          href="#main-content"
          onClick={(e) => {
            e.preventDefault();
            document.getElementById("main-content")?.focus();
          }}
        >
          跳到主内容
        </a>
        <Sidebar
          route={route}
          agents={agents}
          collapsed={collapsed}
          toggle={toggle}
          onSearch={() => setJump(true)}
          onNew={() => setNewContact(true)}
          reachable={reachable}
        />
        <main id="main-content" tabIndex={-1} className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background">
          {(offline || sseDown) && (
            <div
              role="status"
              className={cx(
                "flex h-9 shrink-0 items-center justify-center gap-2 text-[13px] font-medium",
                offline ? "bg-destructive-soft text-destructive-text" : "bg-warning-soft text-warning-text",
              )}
            >
              <WifiOff className="size-4" />
              {offline ? "无法连接后端，正在重试" : "实时连接已断开，正在重连"}
            </div>
          )}
          <div className="min-h-0 flex-1">
            <Boundary key={route.page}>
              <Suspense
                fallback={
                  <div className="flex h-full items-center justify-center text-muted-foreground">
                    <Spinner />
                  </div>
                }
              >
                {route.page === "inbox" && <Inbox routeId={route.id} agents={agents} />}
                {route.page === "contacts" && <Contacts routeId={route.id} />}
                {route.page === "jobs" && <Jobs routeId={route.id} />}
                {route.page === "wiki" && <Wiki routeId={route.id} />}
                {route.page === "agents" && (
                  <Agents routeId={route.id} agents={agents} error={agentError} refresh={refresh} />
                )}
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
    </TooltipProvider>
  );
}
