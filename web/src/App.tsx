import { Component, lazy, memo, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import { BookOpen, Bot, Briefcase, Check, CheckCircle2, Crown, ChevronDown, ChevronRight, Drama, FileText, Globe, Hand, Handshake, MessagesSquare, Network, PanelLeftClose, PanelLeftOpen, Plus, Plug, Search, Server, Settings as SettingsIcon, ShieldCheck, Sparkles, Users, WifiOff, Workflow, type LucideIcon } from "lucide-react";
import { activeDeviceId, countConvs, envInfo, isMock, localBase, useDevices, type EnvInfo, onConn, setTab, startAttention, startConvStore, startEvents, useConvStore, useHealth, type AgentSummary, type ConnState, type Tab } from "./core";
import { useAgents } from "./management";
import { Avatar, cx, go, href, Modal, Popover, Spinner, switchDevice, Toaster, useMedia } from "./ui";
import Inbox, { NewContactModal } from "./pages/Inbox";
import Progress, { ProgressMark, useProgressUnseen } from "./pages/Progress";

const Agents = lazy(() => import("./pages/Agents"));
const Models = lazy(() => import("./pages/Models"));
const Jobs = lazy(() => import("./pages/Jobs"));
const Wiki = lazy(() => import("./pages/Wiki"));
const Skills = lazy(() => import("./pages/Skills"));
const Personas = lazy(() => import("./pages/Personas"));
const Boss = lazy(() => import("./pages/Boss"));
const Tools = lazy(() => import("./pages/Tools"));
const Contacts = lazy(() => import("./pages/Contacts"));
const Settings = lazy(() => import("./pages/Contacts").then((m) => ({ default: m.Settings })));
const Environments = lazy(() => import("./pages/Environments"));
const Sharing = lazy(() => import("./pages/Environments").then((m) => ({ default: m.Sharing })));

// ---------------------------------------------------------------- 路由（hash）

const PAGES = ["boss", "inbox", "contacts", "jobs", "wiki", "skills", "channels", "mcp", "plugins", "settings", "environments", "sharing", "agents", "models", "embeddings", "dreaming", "personas", "progress"] as const;
type Page = (typeof PAGES)[number];
type Route = { page: Page; id?: string };
const CHANNEL_IDS = new Set(["web-channel", "feishu", "wecom", "qq-channel", "wechat-channel"]);
function parse(): Route {
  const [, page, ...rest] = location.hash.replace(/^#/, "").split("/");
  let id = rest.join("/") || undefined;
  try { if (id) id = decodeURIComponent(id); } catch { /* 保留原始路由参数 */ }
  if (page === "chat") return { page: "inbox", id };
  if (page === "tools") {
    if (id && CHANNEL_IDS.has(id)) return { page: "channels", id };
    if (id && (id.startsWith("mcp-") || id.startsWith("mcp_"))) return { page: "mcp", id };
    return { page: "plugins", id };
  }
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
  { page: "channels", label: "渠道", icon: Globe },
  { page: "mcp", label: "MCP", icon: Workflow },
  { page: "plugins", label: "插件", icon: Plug },
  { page: "environments", label: "环境", icon: Network },
  { page: "sharing", label: "共享与访问", icon: ShieldCheck },
] as const;
// 「模型服务」下的子页：对话模型（models）之外的标签页
const MODEL_PAGES = new Set<Page>(["embeddings", "dreaming"]);

// 左上角菜单里的设备切换（对应 T3 的环境选择器）：只在有其他设备时出现
function useDeviceChoices() {
  const { devices, statuses } = useDevices();
  const [local, setLocal] = useState<EnvInfo | null>(null);
  useEffect(() => {
    envInfo(localBase()).then(setLocal, () => setLocal(null));
  }, []);
  const others = devices.filter((d) => d.enabled && d.id !== local?.device_id);
  const active = activeDeviceId();
  const current = active && others.some((d) => d.id === active) ? active : local?.device_id ?? null;
  return { local, others, statuses, current };
}

function CurrentDeviceName() {
  const { local, others, current } = useDeviceChoices();
  if (!others.length) return null;
  const name = current === local?.device_id ? local?.name : others.find((d) => d.id === current)?.name;
  return name ? <span className="block truncate text-2xs font-normal text-muted">{name}</span> : null;
}

function DeviceMenuItems({ onPick }: { onPick: () => void }) {
  const { local, others, statuses, current } = useDeviceChoices();
  if (!others.length || !local) return null;
  const rows = [{ id: local.device_id, name: `${local.name}（本机）`, online: true }, ...others.map((d) => ({ id: d.id, name: d.name, online: statuses[d.id]?.phase === "online" }))];
  return <div className="mb-1 border-b border-line pb-1" role="group" aria-label="切换设备">
    {rows.map((r) => <button key={r.id} className="popover-action" role="menuitemradio" aria-checked={r.id === current} tabIndex={-1}
      onClick={() => { onPick(); if (r.id !== current) switchDevice(r.id === local.device_id ? null : r.id, r.id === local.device_id ? local.name : r.name); }}>
      <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", r.online ? "bg-ok" : "bg-faint")} aria-hidden />
      <span className="min-w-0 flex-1 truncate">{r.name}</span>
      {r.id === current && <Check className="h-4 w-4 text-primary" aria-hidden />}
    </button>)}
  </div>;
}

const Sidebar = memo(function Sidebar({ route, agents, collapsed, toggle, onSearch, onNew, reachable }: {
  route: Route; agents?: AgentSummary[]; collapsed: boolean; toggle: () => void; onSearch: () => void; onNew: () => void; reachable: boolean | null;
}) {
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [groups, setGroups] = useState({ inbox: true, agents: true, wiki: true, settings: true });
  const convs = useConvStore((s) => s.convs);
  const tab = useConvStore((s) => s.tab);
  const counts = useMemo(() => countConvs(convs), [convs]);
  const inbox = route.page === "inbox";
  const knowledge = route.page === "jobs" || route.page === "wiki";
  const settings = SETTINGS_LINKS.some((item) => item.page === route.page) || MODEL_PAGES.has(route.page);
  const filters: { key: Tab; label: string; icon: LucideIcon }[] = [
    { key: "bot", label: "AI 接待", icon: Bot },
    { key: "draft", label: "人机交互", icon: Handshake },
    { key: "human", label: "待人工", icon: Hand },
    { key: "resolved", label: "已解决", icon: CheckCircle2 },
  ];
  const connection = reachable ? "在线" : reachable === false ? "离线" : "连接中";
  const groupToggle = (key: keyof typeof groups, label: string, className?: string) => {
    if (collapsed) return null;
    const action = `${groups[key] ? "收起" : "展开"}${label}导航`;
    return <button type="button" className={cx("icon-btn h-7 w-7 shrink-0", className)} aria-label={action} title={action}
      aria-expanded={groups[key]} onClick={() => setGroups((previous) => ({ ...previous, [key]: !previous[key] }))}>
      <ChevronDown aria-hidden className={cx("h-3 w-3", !groups[key] && "-rotate-90")} />
    </button>;
  };
  return (
    <nav aria-label="主导航" className={cx("hidden shrink-0 flex-col md:flex", collapsed ? "w-14" : "w-56")}>
      <div className={cx("relative flex h-16 shrink-0 items-center gap-2", collapsed ? "justify-center" : "px-4")}>
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-fg text-[12px] font-semibold text-panel" aria-hidden>骑</span>
        {!collapsed && <>
          <button className="min-w-0 flex-1 truncate rounded text-left text-[14px] font-semibold" aria-expanded={workspaceOpen} aria-haspopup="menu"
            onClick={() => setWorkspaceOpen(!workspaceOpen)}>骑手招聘<CurrentDeviceName /></button>
          <button className="icon-btn h-7 w-7" onClick={onSearch} aria-label="快速跳转" title="快速跳转 ⌘K"><Search className="h-4 w-4" /></button>
          <button className="icon-btn h-7 w-7" onClick={toggle} aria-label="收起侧边栏" title="收起侧边栏"><PanelLeftClose className="h-4 w-4" /></button>
          <Popover open={workspaceOpen} onClose={() => setWorkspaceOpen(false)} className="left-4 top-full w-56">
            <DeviceMenuItems onPick={() => setWorkspaceOpen(false)} />
            <a className="popover-action" role="menuitem" tabIndex={-1} href={href("settings")} onClick={() => setWorkspaceOpen(false)}><SettingsIcon className="h-4 w-4" />工作区设置</a>
            <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setWorkspaceOpen(false); onNew(); }}><Plus className="h-4 w-4" />新建骑手</button>
            <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setWorkspaceOpen(false); toggle(); }}><PanelLeftClose className="h-4 w-4" />收起侧边栏</button>
          </Popover>
        </>}
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2.5 pb-4">
        {collapsed && <button className="nav-link nav-collapsed" onClick={onSearch} aria-label="快速跳转" title="快速跳转 ⌘K"><Search className="h-4 w-4" /></button>}
        <NavLink page="boss" label="老板台" icon={Crown} collapsed={collapsed} active={route.page === "boss"} />
        <div>
          <div className="relative flex items-center gap-0.5">
            <NavLink page="inbox" id={inbox ? route.id : undefined} label="会话" icon={MessagesSquare} collapsed={collapsed} active={inbox && (collapsed ? tab !== "human" : tab === "all")} urgent={collapsed && counts.human > 0} onClick={() => setTab("all")} />
            {groupToggle("inbox", "会话", "absolute right-0")}
          </div>
          {!collapsed && groups.inbox && filters.map(({ key, label, icon }) => (
            <NavLink key={key} page="inbox" id={inbox ? route.id : undefined} label={label} icon={icon} inset active={inbox && tab === key}
              count={counts[key]} urgent={key === "human"} onClick={() => setTab(key)} />
          ))}
          {(collapsed || !groups.inbox) && <NavLink page="inbox" id={inbox ? route.id : undefined} label="待人工" icon={Hand} collapsed={collapsed} active={inbox && tab === "human"}
            count={counts.human} urgent={counts.human > 0} onClick={() => setTab("human")} />}
        </div>
        <div>
          <div className="flex items-center gap-0.5">
            <NavLink page="agents" label="AI 员工" icon={Bot} collapsed={collapsed} active={route.page === "agents" && (collapsed || !route.id)} />
            {!collapsed && <a className="icon-btn shrink-0" href={href("agents", "new")} aria-label="添加 AI 员工" title="添加 AI 员工"><Plus className="h-4 w-4" /></a>}
            {groupToggle("agents", "AI 员工")}
          </div>
          {!collapsed && groups.agents && agents?.map((agent) => (
            <NavLink key={agent.id} page="agents" id={agent.id} label={agent.name} avatar={agent.avatar} status={agent.enabled}
              count={agent.conversations} inset active={route.page === "agents" && route.id === agent.id} />
          ))}
        </div>
        <NavLink page="personas" label="人格" icon={Drama} collapsed={collapsed} active={route.page === "personas"} />
        <div>
          <NavLink page="contacts" label="骑手档案" icon={Users} collapsed={collapsed} active={route.page === "contacts"} />
          <div className="relative flex items-center gap-0.5">
            <NavLink page="wiki" label="知识库" icon={BookOpen} collapsed={collapsed} active={collapsed && knowledge} />
            {groupToggle("wiki", "知识库", "absolute right-0")}
          </div>
          {!collapsed && groups.wiki && <>
            <NavLink page="jobs" label="岗位" icon={Briefcase} inset active={route.page === "jobs"} />
            <NavLink page="wiki" label="通用文档" icon={FileText} inset active={route.page === "wiki"} />
          </>}
          <NavLink page="skills" label="技能" icon={Sparkles} collapsed={collapsed} active={route.page === "skills"} />
        </div>
      </div>
      <div className={cx("flex min-h-6 items-center gap-1.5 px-2.5 text-2xs text-muted", collapsed ? "justify-center" : "mx-2")} role="status" title={`本机客服 · ${connection}`}>
        <span className={cx("h-1.5 w-1.5 rounded-full", reachable ? "bg-ok" : "bg-faint")} aria-hidden />
        <span className={cx(collapsed && "sr-only")}>本机客服 · {connection}</span>
        {isMock() && <span className={cx("ml-auto", collapsed && "sr-only")} title="当前使用演示数据">演示</span>}
      </div>
      <div className="border-t border-line px-2.5 py-2">
        <div className="relative flex items-center gap-0.5">
          <NavLink page="settings" label="设置" icon={SettingsIcon} collapsed={collapsed} active={collapsed && settings} />
          {groupToggle("settings", "设置", "absolute right-0")}
        </div>
        {!collapsed && groups.settings && SETTINGS_LINKS.map(({ page, label, icon }) => <NavLink key={page} page={page} label={label} icon={icon} inset active={route.page === page || (page === "models" && MODEL_PAGES.has(route.page))} />)}
        <ProgressLink collapsed={collapsed} active={route.page === "progress"} />
        {collapsed && <button className="nav-link nav-collapsed" onClick={toggle} aria-label="展开侧边栏" title="展开侧边栏"><PanelLeftOpen className="h-4 w-4" /></button>}
      </div>
    </nav>
  );
});

// 左下角的开发进度入口：图标是最近 9 天的小方格，有未看过的更新时带圆点
function ProgressLink({ collapsed, active }: { collapsed: boolean; active: boolean }) {
  const unseen = useProgressUnseen();
  const label = unseen ? "开发进度，有新更新" : "开发进度";
  return (
    <a href={href("progress")} aria-current={active ? "page" : undefined} aria-label={collapsed ? label : undefined} title={collapsed ? label : undefined}
      className={cx("nav-link mt-1", active && "nav-active", collapsed && "nav-collapsed")}>
      <ProgressMark />
      {!collapsed && <span className="min-w-0 flex-1 truncate">开发进度</span>}
      {unseen && <span aria-hidden className={cx("h-1.5 w-1.5 shrink-0 rounded-full bg-primary", collapsed && "absolute right-2 top-2")} />}
      {unseen && !collapsed && <span className="sr-only">，有新更新</span>}
    </a>
  );
}

function MobileNav({ route }: { route: Route }) {
  const human = useConvStore((s) => countConvs(s.convs).human);
  if (route.page === "inbox" && route.id) return null;
  const items = [
    { page: "inbox", label: "会话", icon: MessagesSquare, active: route.page === "inbox", dot: human > 0 },
    { page: "agents", label: "AI 员工", icon: Bot, active: route.page === "agents" },
    { page: "contacts", label: "骑手档案", icon: Users, active: route.page === "contacts" },
    { page: "wiki", label: "知识库", icon: BookOpen, active: route.page === "wiki" || route.page === "jobs" },
    { page: "skills", label: "技能", icon: Sparkles, active: route.page === "skills" },
    { page: "settings", label: "设置", icon: SettingsIcon, active: SETTINGS_LINKS.some((x) => x.page === route.page) || MODEL_PAGES.has(route.page) || route.page === "progress" },
  ] as const;
  return (
    <nav aria-label="主导航" className="flex shrink-0 justify-around border-t border-line bg-panel pb-[env(safe-area-inset-bottom)] md:hidden">
      {items.map((item) => {
        const Icon = item.icon;
        const dot = "dot" in item && item.dot;
        return (
          <a key={item.page} href={href(item.page)} aria-current={item.active ? "page" : undefined}
            className={cx("relative flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 px-0.5 text-[11px]", item.active ? "font-semibold text-primary" : "text-muted")}>
            <Icon className="h-[18px] w-[18px] shrink-0" aria-hidden />
            <span className="max-w-full truncate">{item.label}</span>
            {dot && <span className="absolute right-[calc(50%-14px)] top-2 h-1.5 w-1.5 rounded-full bg-danger" />}
          </a>
        );
      })}
    </nav>
  );
}

function SettingsLayout({ page, children, collapsed }: { page: Page; children: ReactNode; collapsed: boolean }) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-panel">
      <nav className={cx("page-tabs", !collapsed && "md:hidden")} aria-label="设置">
        {SETTINGS_LINKS.map(({ page: dest, label }) => <a key={dest} href={href(dest)} aria-current={page === dest || (dest === "models" && MODEL_PAGES.has(page)) ? "page" : undefined}>{label}</a>)}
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
    { label: "老板台", run: () => go("boss") },
    { label: "会话", run: () => go("inbox") },
    { label: "AI 员工", run: () => go("agents") },
    { label: "骑手档案", run: () => go("contacts") },
    { label: "知识库", run: () => go("wiki") },
    { label: "岗位", run: () => go("jobs") },
    { label: "技能", run: () => go("skills") },
    { label: "人格", run: () => go("personas") },
    { label: "渠道", run: () => go("channels") },
    { label: "MCP", run: () => go("mcp") },
    { label: "插件", run: () => go("plugins") },
    { label: "模型服务", run: () => go("models") },
    { label: "反思模型", run: () => go("dreaming") },
    { label: "设置", run: () => go("settings") },
    { label: "开发进度", run: () => go("progress") },
  ];
  const kw = q.trim().toLowerCase();
  const results = [
    ...(convs ?? [])
      .filter((c) => !kw || `${c.name} ${c.contact_id}`.toLowerCase().includes(kw))
      .slice(0, 8)
      .map((c) => ({ key: c.contact_id, label: c.name, sub: c.stage, avatar: true, run: () => go("inbox", c.contact_id) })),
    ...pages.filter((p) => !kw || p.label.toLowerCase().includes(kw)).map((p) => ({ key: p.label, label: p.label, sub: "页面", avatar: false, run: p.run })),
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
        // 其他模态框（如截图大图灯箱）打开时不弹出全局快速跳转，避免在其下方抢占焦点
        if (!jump && document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        e.preventDefault();
        setJump((v) => !v);
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [jump]);

  const offline = reachable === false;
  const sseDown = !offline && conn === "down";

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content" onClick={(e) => { e.preventDefault(); document.getElementById("main-content")?.focus(); }}>跳到主内容</a>
      <Sidebar route={route} agents={agents} collapsed={collapsed} toggle={toggle} onSearch={() => setJump(true)} onNew={() => setNewContact(true)} reachable={reachable} />
      <main id="main-content" tabIndex={-1} className="app-card">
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
        {isMock() && <div className="demo-indicator md:hidden" title="当前使用演示数据">演示</div>}
        <div className="min-h-0 flex-1">
          <Boundary key={route.page}>
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center text-muted">
                  <Spinner />
                </div>
              }
            >
              {route.page === "boss" && <Boss routeId={route.id} agents={agents} />}
              {route.page === "inbox" && <Inbox routeId={route.id} agents={agents} desktopFilters={!collapsed} />}
              {route.page === "contacts" && <Contacts routeId={route.id} agents={agents} />}
              {route.page === "jobs" && <Jobs routeId={route.id} />}
              {route.page === "wiki" && <Wiki routeId={route.id} />}
              {route.page === "skills" && <Skills routeId={route.id} />}
              {route.page === "personas" && <Personas routeId={route.id} />}
              {route.page === "progress" && <Progress />}
              {route.page === "agents" && <Agents routeId={route.id} agents={agents} error={agentError} refresh={refresh} />}
              {(SETTINGS_LINKS.some(({ page }) => page === route.page) || MODEL_PAGES.has(route.page)) && (
                <SettingsLayout page={route.page} collapsed={collapsed}>
                  {(route.page === "channels" || route.page === "mcp" || route.page === "plugins") && (
                    <Tools section={route.page} routeId={route.id} agents={agents ?? []} />
                  )}
                  {route.page === "settings" && <Settings />}
                  {route.page === "environments" && <Environments />}
                  {route.page === "sharing" && <Sharing />}
                  {route.page === "models" && <Models tab="chat" routeId={route.id} />}
                  {route.page === "embeddings" && <Models tab="embeddings" routeId={route.id} />}
                  {route.page === "dreaming" && <Models tab="dreaming" routeId={route.id} />}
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
