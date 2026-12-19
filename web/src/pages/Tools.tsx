import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, BookOpen, Bot, CalendarDays, CheckCircle2, ChevronDown, Copy, Download, Globe, Laptop, LogOut, Mail, MapPin, MessagesSquare, Play, Plug, Plus, QrCode, RefreshCw, RotateCcw, Search, Send, Server, ShieldCheck, Table2, Trash2, Unlink, Users, Workflow, X, type LucideIcon } from "lucide-react";
import { isMock, platform, useClient, useConnections, useConvStore, useDeviceAgents, useDeviceConn, useDeviceKey, useDeviceResources, useScopedOnlineConns, type AgentSummary, type ChannelAccount, type ChannelAccountCreate, type ChannelAccountStatus, type ChannelDriver, type ChannelLoginAction, type ChannelLoginChallenge, type ChannelLoginStage, type DesktopWeChatBridgeStartRequest, type DesktopWeChatBridgeState, type DeviceConn, type DeviceKey, type JsonSchema, type McpSettings, type Plugin, type PluginField, type PluginTool, type ResourceSpec, type ToolResult, type WeChatBridgeChallenge, type WeChatBridgeLauncher } from "../core";
import { useChannels, useMultiChannels, usePlugins } from "../management";
import { cx, DeviceBadge, DeviceIcon, Empty, errText, go, href, Modal, ReadOnlyBadge, Select, ServerTargetField, Spinner, Switch, TagInput, toast } from "../ui";
import { Field } from "./Inbox";
import { QRCode } from "../components/EnrollWait";
import { DesktopPermissionPanel, openPermissionOnboardingModal, useDesktopPermissionGuide } from "../components/PermissionOnboarding";

export type ToolSection = "channels" | "mcp" | "plugins";

const PLUGIN_CATEGORIES = [
  ["all", "全部"], ["enabled", "已启用"], ["knowledge", "知识"], ["rider", "岗位与面试"],
  ["communication", "沟通"], ["workflow", "流程"], ["map", "地图"], ["calendar", "日历"], ["email", "邮箱"],
] as const;

const CHANNEL_FALLBACKS: Plugin[] = [
  ["web-channel", "网页会话", "channel", "接收和发送网页控制台的会话消息。", "enabled"],
  ["qq-channel", "QQ", "channel", "QQ 消息渠道。开发中。", "disabled"],
  ["wechat-channel", "微信", "channel", "微信消息渠道。开发中。", "disabled"],
].map(([id, name, category, description, status]) => ({
  id, name, category, description, status: status as Plugin["status"],
  icon: "", version: "1.0", kind: id === "web-channel" ? "builtin" : "connector", auth: "none", config_schema: [], config: {}, tools: [],
}));

const SECTION_META: Record<ToolSection, { title: string; empty: string; search: string; icon: LucideIcon }> = {
  channels: { title: "渠道", empty: "暂无渠道", search: "搜索渠道…", icon: Globe },
  mcp: { title: "MCP", empty: "尚未添加 MCP 服务器", search: "搜索 MCP 服务器或工具…", icon: Workflow },
  plugins: { title: "插件", empty: "暂无插件", search: "搜索插件或工具…", icon: Plug },
};

const ICONS: Record<string, LucideIcon> = {
  knowledge: BookOpen, rider: Users, communication: MessagesSquare, map: MapPin,
  calendar: CalendarDays, email: Mail, channel: Globe, model: Server, mcp: Workflow, workflow: MessagesSquare,
};
const BUILTIN_ICONS: Record<string, LucideIcon> = { knowledge: BookOpen, tables: Table2 };
const STATUS = { enabled: "已启用", disabled: "未启用", needs_auth: "需要授权", error: "出错" };

/** 设备作用域：返回的检查函数在设备或连接代次变化后为 false，避免异步结果串到别的设备 */
function useScope() {
  const device = useDeviceKey();
  const conn = useDeviceConn();
  const client = useClient();
  const ref = useRef(conn);
  ref.current = conn;
  const guard = useCallback(() => {
    const c = ref.current, gen = c?.generation;
    return () => ref.current === c && c?.generation === gen;
  }, []);
  const readOnly = !!conn && conn.status.phase === "online" && !conn.scopes.includes("operate");
  return { device, conn, client, guard, readOnly };
}

const NO_CONNS: DeviceConn[] = [];
const PLUGINS_SPEC: ResourceSpec<Plugin[]> = {
  stale: (e) => e.type === "plugin",
  load: (conn) => conn.client.plugins(),
};
let pendingChannelLogin: { device: DeviceKey; id: string } | null = null;

/** 解析设备内 /api 图片地址；媒体票据刷新后重新计算，失败状态按解析后的地址记录 */
function useImageSrc(path?: string, targetConn?: DeviceConn) {
  const scope = useScope();
  const conn = targetConn ?? scope.conn;
  const client = targetConn?.client ?? scope.client;
  const [failed, setFailed] = useState<string>();
  void conn?.media.param();
  const isUrl = !!path && /^(https?:\/\/|\/(?!\/))/i.test(path);
  const src = isUrl ? client.absUrl(path!) : "";
  return { isUrl, src, ok: isUrl && failed !== src, onError: () => setFailed(src) };
}

export function sectionOfPlugin(p: Plugin): ToolSection {
  if (p.kind === "mcp") return "mcp";
  if (p.category === "channel") return "channels";
  return "plugins";
}

function normalizeCommandName(cmd: string): string {
  const trimmed = cmd.trim();
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return base.replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
}

/** 多设备混合视图下判断「同一插件 / 同一 MCP」的去重键：内置插件按 id，MCP 按传输与端点（兼容不同系统可执行后缀） */
export function pluginGroupKey(plugin: Plugin): string {
  if (plugin.kind !== "mcp") return `plugin:${plugin.id}`;
  const transport = plugin.config.transport === "http" ? "http" : "stdio";
  if (transport === "http") {
    const url = String(plugin.config.url ?? "").trim().replace(/\/+$/, "").toLowerCase();
    if (url) return `mcp:http:${url}`;
  } else {
    const command = String(plugin.config.command ?? "").trim();
    if (command) {
      const args = Array.isArray(plugin.config.args) ? plugin.config.args.map((a) => String(a).trim()) : [];
      return `mcp:stdio:${normalizeCommandName(command)}:${JSON.stringify(args)}`;
    }
  }
  return `mcp:name:${plugin.name.trim().toLowerCase()}`;
}

type ScopedPluginItem = { plugin: Plugin; conn?: DeviceConn; deviceKey: DeviceKey; directoryOnly: boolean };
type PluginGroup = { key: string; primary: ScopedPluginItem; entries: ScopedPluginItem[] };

function groupScopedPlugins(items: ScopedPluginItem[]): PluginGroup[] {
  const groups: PluginGroup[] = [];
  const byKey = new Map<string, PluginGroup>();
  for (const item of items) {
    const baseKey = pluginGroupKey(item.plugin);
    const existing = byKey.get(baseKey);
    // 同一设备上的两条不同 MCP 绝不互相覆盖；仅跨设备合并同类项
    if (existing && !existing.entries.some((e) => e.deviceKey === item.deviceKey)) {
      existing.entries.push(item);
      if (
        (existing.primary.plugin.status !== "enabled" && item.plugin.status === "enabled")
        || (existing.primary.plugin.tools.length === 0 && item.plugin.tools.length > 0)
      ) {
        existing.primary = item;
      }
      continue;
    }
    const uniqueKey = existing ? `${baseKey}#${item.deviceKey}:${item.plugin.id}` : baseKey;
    const group: PluginGroup = { key: uniqueKey, primary: item, entries: [item] };
    groups.push(group);
    if (!existing) byKey.set(baseKey, group);
  }
  return groups;
}

const typeOf = (s: JsonSchema): string => {
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== "null") : s.type;
  return t ?? (s.enum ? "string" : s.properties ? "object" : "string");
};

function PluginIcon({ plugin, targetConn }: { plugin: Plugin; targetConn?: DeviceConn }) {
  const img = useImageSrc(plugin.icon, targetConn);
  if (brandOf(plugin.id)) return <ChannelMark id={plugin.id} size={36} muted={plugin.status !== "enabled"} />;
  const BuiltinIcon = plugin.kind === "builtin" ? BUILTIN_ICONS[plugin.id] : undefined;
  const Icon = BuiltinIcon ?? ICONS[plugin.category] ?? Plug;
  return <span aria-hidden className="plugin-icon">
    {img.ok ? <img src={img.src} alt="" width={22} height={22} className="rounded object-contain" onError={img.onError} />
      : BuiltinIcon ? <BuiltinIcon className="h-[19px] w-[19px]" />
      : plugin.icon && !img.isUrl ? <span>{plugin.icon}</span> : <Icon className="h-[19px] w-[19px]" />}
  </span>;
}

function PluginStatus({ status }: { status: Plugin["status"] }) {
  return <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs text-muted">
    <span className={cx("h-1.5 w-1.5 rounded-full", status === "enabled" ? "bg-ok" : status === "error" ? "bg-danger" : status === "needs_auth" ? "bg-warn" : "bg-faint")} />
    {STATUS[status]}
  </span>;
}

export default function Tools({ section = "plugins", routeId, agents: agentsProp }: { section?: ToolSection; routeId?: string; agents?: AgentSummary[] }) {
  const { device, conn: routeConn, readOnly: routeReadOnly } = useScope();
  const { agents: deviceAgents } = useDeviceAgents();
  const agents = deviceAgents ?? agentsProp ?? [];
  if (section === "channels") {
    return <ChannelsView routeId={routeId} />;
  }
  const scopedConns = useScopedOnlineConns();
  const isMulti = !routeId && scopedConns.length > 1;
  const singleConn = !routeId && !isMulti
    ? (scopedConns.find((c) => c.status.phase === "online") ?? routeConn ?? scopedConns[0])
    : routeConn;
  const singleDevice = singleConn?.key ?? device;
  const singleReadOnly = singleConn ? singleConn.status.phase === "online" && !singleConn.scopes.includes("operate") : routeReadOnly;
  const single = usePlugins(singleDevice, !isMulti);
  const multi = useDeviceResources(isMulti ? scopedConns : NO_CONNS, PLUGINS_SPEC);

  const [filter, setFilter] = useState<string>("all");
  const [q, setQ] = useState("");
  const [add, setAdd] = useState(false);

  const singleSupplemental = single.plugins ? CHANNEL_FALLBACKS.filter((p) => !single.plugins!.some((other) => other.id === p.id)) : [];
  const singleAll = single.plugins && [...single.plugins, ...singleSupplemental];
  const directoryOnly = (plugin: Plugin) => singleSupplemental.some((p) => p.id === plugin.id);

  if (routeId) {
    const current = singleAll?.find((p) => p.id === routeId) ?? singleAll?.find((p) => p.tools.some((t) => t.name === routeId));
    if (current) {
      return (
        <PluginDetail
          key={`${device}:${current.id}`}
          plugin={current}
          section={sectionOfPlugin(current)}
          agents={agents}
          reload={single.reload}
          directoryOnly={directoryOnly(current)}
          openTool={current.id !== routeId ? routeId : undefined}
        />
      );
    }
  }

  const allItems: ScopedPluginItem[] | undefined = isMulti
    ? (multi.sources.some((s) => s.data !== null) || multi.sources.every((s) => !s.loading)
      ? multi.sources.flatMap((s) => (s.data ?? []).map((plugin) => ({ plugin, conn: s.conn, deviceKey: s.conn.key, directoryOnly: false })))
      : undefined)
    : singleAll?.map((plugin) => ({ plugin, conn: singleConn, deviceKey: singleDevice, directoryOnly: directoryOnly(plugin) }));

  const meta = SECTION_META[section];
  const SectionIcon = meta.icon;
  const scoped = allItems?.filter((item) => item.plugin.category !== "model" && sectionOfPlugin(item.plugin) === section);
  const keyword = q.trim().toLowerCase();

  const platformCounts = new Map<string, number>();
  for (const c of scopedConns) {
    const plat = c.platform ?? "windows";
    platformCounts.set(plat, (platformCounts.get(plat) ?? 0) + 1);
  }
  const duplicatePlatforms = new Set([...platformCounts.entries()].filter(([, n]) => n > 1).map(([plat]) => plat));

  const groups: PluginGroup[] | undefined = scoped
    ? (isMulti
      ? groupScopedPlugins(scoped)
      : scoped.map((item) => ({ key: `${item.deviceKey}:${item.plugin.id}`, primary: item, entries: [item] })))
    : undefined;

  const filtered = groups?.filter((group) => {
    const p = group.primary.plugin;
    const category = p.category === "mail" ? "email" : p.category === "messaging" ? "communication" : p.category;
    const matchCategory = section !== "plugins"
      || filter === "all"
      || filter === category
      || (filter === "calendar" && p.id === "outlook")
      || (filter === "enabled" && group.entries.some((e) => e.plugin.status === "enabled"));
    const matchKeyword = !keyword || group.entries.some(({ plugin: ep, conn }) =>
      [ep.name, ep.description, conn?.name ?? "", String(ep.config.url ?? ""), String(ep.config.command ?? ""), ...ep.tools.map((t) => t.name)]
        .join(" ")
        .toLowerCase()
        .includes(keyword),
    );
    return matchCategory && matchKeyword;
  });

  const writableTargets = isMulti
    ? scopedConns.filter((c) => c.canOperate)
    : singleConn && !singleReadOnly ? [singleConn] : [];
  const readOnly = isMulti ? writableTargets.length === 0 : singleReadOnly;
  const failedSources = isMulti ? multi.sources.filter((s) => s.error) : [];
  const error = isMulti ? "" : single.error;
  const reloadAll = async (targetConn?: DeviceConn) => {
    if (isMulti) await multi.reload(targetConn);
    else await single.reload();
  };

  return (
    <div className="h-full overflow-y-auto bg-app">
      <div id={section === "mcp" ? "setting-mcp" : "setting-plugins"} tabIndex={-1} className="page-content page-wide pt-6 outline-none sm:pt-8">
        <header className="page-heading">
          <h1 className="text-[20px] font-semibold tracking-tight">{meta.title}</h1>
          <div className="flex items-center gap-2">
            {readOnly ? <ReadOnlyBadge /> : section === "mcp" && (
              <button type="button" className="btn-primary" onClick={() => setAdd(true)}>
                <Plus className="h-4 w-4" />
                添加 MCP 服务
              </button>
            )}
          </div>
        </header>

        {failedSources.length > 0 && (
          <div className="mb-4 flex flex-col gap-2">
            {failedSources.map((s) => (
              <p key={s.conn.key} role="alert" className="flex flex-wrap items-center gap-2 text-2xs text-danger">
                <span>{s.conn.name}：{s.error}</span>
                <button type="button" className="btn-outline h-7 px-2 text-2xs" onClick={() => void multi.reload(s.conn)}>重试</button>
              </p>
            ))}
          </div>
        )}

        {(section === "plugins" || (scoped && scoped.length > 0)) && (
          <div className="plugin-toolbar">
            <label className="relative block w-full sm:w-64">
              <Search className="search-icon" />
              <input
                type="search"
                name={`${section}-search`}
                className="input pl-8"
                aria-label={meta.search}
                placeholder={meta.search}
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </label>
            {section === "plugins" && (
              <div className="flex flex-wrap gap-1" role="group" aria-label="插件类别">
                {PLUGIN_CATEGORIES.filter(([key]) => key !== "rider" || scoped?.some((item) => item.plugin.category === "rider")).map(([key, label]) => (
                  <button
                    type="button"
                    className={cx("filter-button", filter === key && "filter-active")}
                    key={key}
                    aria-pressed={filter === key}
                    onClick={() => setFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {error ? (
          <p role="alert" className="text-danger">{error} <button className="btn-outline" onClick={() => void reloadAll()}>重试</button></p>
        ) : !filtered ? (
          <Spinner />
        ) : routeId ? (
          <Empty title={`未找到${meta.title}`}>
            <a className="btn-outline" href={href(section, undefined, device)}>返回{meta.title}</a>
          </Empty>
        ) : !filtered.length ? (
          <Empty icon={<SectionIcon className="h-6 w-6" />} title={keyword || (section === "plugins" && filter !== "all") ? `没有匹配的${meta.title}` : meta.empty}>
            {section === "mcp" && !keyword && !readOnly && (
              <button type="button" className="btn-primary mt-1" onClick={() => setAdd(true)}>
                <Plus className="h-4 w-4" />
                添加 MCP 服务
              </button>
            )}
          </Empty>
        ) : (
          <ul className="plugin-grid">
            {filtered.map((group) => {
              const { plugin: p, conn: itemConn, deviceKey, directoryOnly: isDirOnly } = group.primary;
              const mcpMeta = p.kind === "mcp"
                ? (p.config.transport === "http" ? `HTTP · ${String(p.config.url ?? "")}` : `stdio · ${String(p.config.command ?? "")}`)
                : "";
              const toolCount = Math.max(...group.entries.map((e) => e.plugin.tools.length));
              const enabledCount = group.entries.filter((e) => e.plugin.status === "enabled").length;
              const hasError = group.entries.some((e) => e.plugin.status === "error");
              const hasNeedsAuth = group.entries.some((e) => e.plugin.status === "needs_auth");
              return (
                <li key={group.key} className="plugin-card" data-plugin-card={group.key}>
                  <div className="flex items-center gap-3">
                    <PluginIcon plugin={p} targetConn={itemConn} />
                    <h2 className="min-w-0 flex-1 truncate font-semibold" title={p.name}>
                      <a className="plugin-card-link" href={href(section, p.id, deviceKey)}>{p.name}</a>
                    </h2>
                    {isMulti ? (
                      (p.kind === "mcp" || toolCount > 0) && (
                        <span className="shrink-0 text-2xs text-muted">{toolCount} 个工具</span>
                      )
                    ) : (
                      !isDirOnly && <PluginAction plugin={p} section={section} targetConn={itemConn} reload={() => reloadAll(itemConn)} compact />
                    )}
                  </div>
                  <p className={cx("line-clamp-2 text-[13px] leading-5 text-muted", mcpMeta && "font-mono text-2xs")}>
                    {mcpMeta || p.description}
                  </p>
                  <div className="mt-auto flex items-center justify-between gap-2 border-t border-line pt-3">
                    {isMulti && group.entries.length > 1 ? (
                      <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs text-muted">
                        <span className={cx("h-1.5 w-1.5 rounded-full", enabledCount > 0 ? "bg-ok" : hasError ? "bg-danger" : hasNeedsAuth ? "bg-warn" : "bg-faint")} />
                        {enabledCount > 0 ? `已启用 ${enabledCount}/${group.entries.length}` : hasError ? "出错" : hasNeedsAuth ? "需要授权" : "未启用"}
                      </span>
                    ) : (
                      <PluginStatus status={p.status} />
                    )}
                    {isMulti ? (
                      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5" role="group" aria-label={`${p.name} 设备开关`}>
                        {group.entries.map((entry) => (
                          <PluginDeviceToggle
                            key={entry.deviceKey}
                            entry={entry}
                            section={section}
                            showShortName={duplicatePlatforms.has(entry.conn?.platform ?? "windows")}
                            reload={reloadAll}
                          />
                        ))}
                      </div>
                    ) : (
                      <div className="flex min-w-0 items-center gap-2">
                        {p.kind === "mcp" ? (
                          <span className="shrink-0 text-2xs text-muted">{p.tools.length} 个工具</span>
                        ) : p.tools.length > 0 ? (
                          <span className="shrink-0 text-2xs text-muted">
                            {p.tools.length} 个工具{p.status === "needs_auth" && " · 授权后可用"}
                          </span>
                        ) : null}
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {add && !readOnly && (
        <AddMcp
          targets={writableTargets}
          initialTargetKey={writableTargets.find((c) => c.key === device)?.key ?? writableTargets.find((c) => c.isLocal)?.key ?? writableTargets[0]?.key ?? device}
          onClose={() => setAdd(false)}
          reload={reloadAll}
        />
      )}
    </div>
  );
}

/** 混合多设备卡片右下角的小设备 Logo 开关：开启绿色高亮，未开启灰色，点击直接切换该设备上的启停 */
function PluginDeviceToggle({
  entry,
  section,
  showShortName,
  reload,
}: {
  entry: ScopedPluginItem;
  section: ToolSection;
  showShortName: boolean;
  reload: (targetConn?: DeviceConn) => Promise<void>;
}) {
  const { plugin, conn, deviceKey } = entry;
  const [busy, setBusy] = useState(false);
  const enabled = plugin.status === "enabled";
  const readOnly = !!conn && conn.status.phase === "online" && !conn.canOperate;
  const unsupported = (plugin.kind === "connector" && plugin.auth === "none" && !enabled) || plugin.id === "web-channel";
  const needsConfig = plugin.auth !== "none" && plugin.config_schema.some((f) => f.required && (plugin.config[f.name] == null || plugin.config[f.name] === ""));
  const needsOAuth = plugin.auth === "oauth2" && !plugin.account;
  const deviceName = conn?.name ?? deviceKey;

  const toggle = async (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (busy || readOnly || unsupported || !conn) return;
    if (!enabled && (needsConfig || needsOAuth)) {
      toast(`请先在「${deviceName}」完成「${plugin.name}」${needsOAuth ? "授权连接" : "配置"}`);
      go(section, plugin.id, deviceKey);
      return;
    }
    setBusy(true);
    try {
      if (enabled) {
        await conn.client.disablePlugin(plugin.id);
      } else {
        await conn.client.enablePlugin(plugin.id);
      }
      await reload(conn);
    } catch (err) {
      toast(errText(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const stateText = enabled
    ? "已开启，点击关闭"
    : unsupported
      ? (plugin.id === "web-channel" ? "内置常驻" : "开发中")
      : readOnly
        ? "只读权限"
        : (needsConfig || needsOAuth)
          ? "未开启，点击前往配置"
          : plugin.status === "error"
            ? "出错，点击重试开启"
            : "未开启，点击开启";

  const shortLabel = deviceName.length > 6 ? `${deviceName.slice(0, 6)}…` : deviceName;

  return (
    <button
      type="button"
      disabled={busy || readOnly || unsupported}
      onClick={toggle}
      aria-pressed={enabled}
      data-device-toggle={deviceKey}
      data-state={enabled ? "on" : "off"}
      aria-label={`${deviceName} · ${plugin.name}（${stateText}）`}
      title={`${deviceName} · ${stateText}`}
      className={cx(
        "relative z-10 inline-flex h-7 items-center justify-center gap-1 rounded-md border transition-all duration-150 select-none disabled:cursor-not-allowed disabled:opacity-55",
        showShortName ? "px-1.5" : "w-7",
        enabled
          ? "border-ok/50 bg-ok-soft text-ok ring-1 ring-ok/25 shadow-[0_1px_6px_rgb(var(--ok)/0.22)] hover:border-ok/75 hover:bg-ok-soft"
          : "border-line bg-sunken text-faint hover:border-input-line hover:bg-hover hover:text-muted",
      )}
    >
      {busy ? <Spinner className="h-3 w-3" /> : <DeviceIcon platform={conn?.platform} className="h-3.5 w-3.5" />}
      {showShortName && <span className="max-w-[54px] truncate text-[10px] font-medium leading-none">{shortLabel}</span>}
    </button>
  );
}

function PluginAction({
  plugin,
  section,
  targetConn,
  reload,
  compact,
}: {
  plugin: Plugin;
  section: ToolSection;
  targetConn?: DeviceConn;
  reload: () => Promise<void>;
  compact?: boolean;
}) {
  const scope = useScope();
  const device = targetConn?.key ?? scope.device;
  const client = targetConn?.client ?? scope.client;
  const readOnly = targetConn ? targetConn.status.phase === "online" && !targetConn.scopes.includes("operate") : scope.readOnly;
  const [busy, setBusy] = useState(false);
  const [disconnect, setDisconnect] = useState(false);
  const enabled = plugin.status === "enabled";
  const needsConfig = plugin.auth !== "none" && plugin.config_schema.some((f) => f.required && (plugin.config[f.name] == null || plugin.config[f.name] === ""));

  const openConfig = () => {
    if (compact) go(section, plugin.id, device);
    else document.getElementById("plugin-configuration")?.querySelector<HTMLInputElement>("input")?.focus();
  };

  const run = async (action: "enable" | "disable" | "connect" | "disconnect" | "reconnect") => {
    if (busy || readOnly) return;
    setBusy(true);
    try {
      if (action === "connect") {
        if (needsConfig) { openConfig(); return; }
        const { auth_url } = await client.connectPlugin(plugin.id);
        if (isMock()) {
          void reload();
          go(section, plugin.id, device);
          return;
        }
        const url = new URL(auth_url, client.base() || location.href);
        if (!/^https?:$/.test(url.protocol)) throw new Error("授权链接无效");
        if (window.pcaDesktop) window.open(url.href, "_blank", "noopener,noreferrer");
        else location.assign(url.href);
        return;
      }
      if (action === "enable" || action === "reconnect") await client.enablePlugin(plugin.id);
      if (action === "disable") await client.disablePlugin(plugin.id);
      if (action === "disconnect") await client.disconnectPlugin(plugin.id);
      await reload();
      if (action === "reconnect") toast("已重新连接", "ok");
      setDisconnect(false);
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };

  if (plugin.kind === "connector" && plugin.auth === "none" && !enabled) {
    return <button type="button" className="btn-outline relative z-10" disabled title="渠道尚未接入" aria-label={`连接 ${plugin.name}（尚未接入）`}>开发中</button>;
  }
  if (compact && plugin.id === "web-channel") {
    return <span className="quiet-badge relative z-10">内置</span>;
  }
  if (compact && (plugin.auth === "none" || enabled)) {
    return (
      <div className="relative z-10 flex items-center gap-1.5">
        {plugin.kind === "mcp" && plugin.status === "error" && (
          <button
            type="button"
            className="icon-btn h-7 w-7"
            onClick={() => run("reconnect")}
            disabled={readOnly || busy}
            aria-label={`重连 ${plugin.name}`}
            title="重连"
          >
            <RefreshCw className={cx("h-3.5 w-3.5", busy && "animate-spin")} />
          </button>
        )}
        <Switch label={`启用 ${plugin.name}`} checked={enabled || plugin.status === "error"} disabled={readOnly || busy} onChange={(on) => run(on ? "enable" : "disable")} />
      </div>
    );
  }
  if (plugin.id === "web-channel") {
    return <span className="quiet-badge">内置常驻</span>;
  }
  if (readOnly) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {plugin.kind === "mcp" && (enabled || plugin.status === "error") && (
        <button type="button" className="btn-outline" onClick={() => run("reconnect")} disabled={busy}>
          <RefreshCw className={cx("h-3.5 w-3.5", busy && "animate-spin")} />
          重连
        </button>
      )}
      {plugin.auth === "oauth2" && enabled ? (
        <button type="button" className="btn-outline relative z-10" onClick={() => setDisconnect(true)} disabled={busy}>断开</button>
      ) : plugin.auth === "oauth2" && plugin.account ? (
        <button type="button" className="btn-outline relative z-10" onClick={() => run("enable")} disabled={busy}>{busy && <Spinner />}启用</button>
      ) : plugin.auth === "oauth2" ? (
        <button type="button" className="btn-outline relative z-10" onClick={() => run("connect")} disabled={busy} aria-label={`连接 ${plugin.name}`}>{busy && <Spinner />}连接</button>
      ) : needsConfig ? (
        <button type="button" className="btn-outline relative z-10" onClick={openConfig} aria-label={`配置 ${plugin.name}`}>配置</button>
      ) : (
        <button type="button" className="btn-outline relative z-10" onClick={() => run(enabled || plugin.status === "error" ? "disable" : "enable")} disabled={busy}>
          {busy && <Spinner />}
          {enabled || plugin.status === "error" ? "停用" : plugin.auth === "api_key" ? "启用" : "启用"}
        </button>
      )}
      <Modal open={disconnect} title={`断开「${plugin.name}」？`} onClose={() => !busy && setDisconnect(false)}>
        <p className="text-muted">断开后，员工将无法使用此账号提供的工具。</p>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={() => setDisconnect(false)} disabled={busy}>取消</button>
          <button type="button" className="btn-danger" onClick={() => run("disconnect")} disabled={busy}>{busy && <Spinner />}确认断开</button>
        </div>
      </Modal>
    </div>
  );
}

function PluginDeviceChanges({ name, devices, reload, onClose }: {
  name: string;
  devices: { conn: DeviceConn; plugin: Plugin }[];
  reload: () => Promise<void>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  // 已写入、还没从设备读回确认的更改。自带连接，设备离线或重连也不会被当成已确认
  const [pending, setPending] = useState<Record<string, { conn: DeviceConn; id: string; target: boolean }>>({});
  const updated = useRef(new Set<string>());
  const rows = devices.map(({ conn, plugin }) => {
    const key = `${conn.key}:${conn.generation}`;
    // needs_auth 也是已启用（只是缺授权或配置），必须能停用
    const enabled = plugin.status !== "disabled";
    const sent = pending[conn.identityKey];
    const needsConfig = plugin.auth !== "none" && plugin.config_schema.some(f =>
      f.required && (plugin.config[f.name] == null || plugin.config[f.name] === ""));
    const reason = !conn.canOperate ? "只读"
      : sent ? "已提交，待确认"
      : plugin.id === "web-channel" ? "内置常驻"
      : !enabled && plugin.kind === "connector" && plugin.auth === "none" ? "开发中"
      : !enabled && plugin.auth === "oauth2" && !plugin.account ? "需先授权"
      : !enabled && needsConfig ? "需先配置" : "";
    return { conn, plugin, key, enabled, reason, checked: sent ? sent.target : reason ? enabled : draft[key] ?? enabled };
  });
  const changes = rows.filter(row => !row.reason && row.checked !== row.enabled);
  const waiting = Object.keys(pending).length;
  const setAll = (on: boolean) => {
    setErrors([]);
    setDraft(Object.fromEntries(rows.filter(row => !row.reason).map(row => [row.key, on])));
  };
  // 逐台从设备读回；读不到的留在待确认里
  const confirm = async (sent: Record<string, { conn: DeviceConn; id: string; target: boolean }>, failures: string[]) => {
    const left: typeof sent = {};
    await Promise.all(Object.entries(sent).map(async ([identity, item]) => {
      try {
        if (item.conn.identityKey !== identity) throw new Error("设备已更换");
        const now = (await item.conn.client.plugins()).find(p => p.id === item.id);
        if (!now) throw new Error("没读到这个插件");
        if ((now.status !== "disabled") === item.target) updated.current.add(identity);
        else failures.push(`${item.conn.name}：提交后读到的是「${STATUS[now.status]}」`);
      } catch {
        left[identity] = item;
      }
    }));
    setPending(left);
    try {
      await reload();
    } catch (error) {
      failures.push(`刷新失败：${errText(error)}`);
    }
    return left;
  };
  // unsent：还有没提交成功的草稿（重新读取时可能存在），这时不能关窗
  const finish = (left: Record<string, unknown>, failures: string[], unsent = false) => {
    setErrors(failures);
    setBusy(false);
    if (unsent || failures.length || Object.keys(left).length) return;
    toast(`已更新 ${updated.current.size} 台设备`, "ok");
    onClose();
  };
  const submit = async () => {
    setBusy(true);
    setErrors([]);
    const failures: string[] = [];
    const retry: Record<string, boolean> = {};
    const sent = { ...pending };
    await Promise.all(changes.map(async ({ conn, plugin, checked, key }) => {
      try {
        if (checked) await conn.client.enablePlugin(plugin.id);
        else await conn.client.disablePlugin(plugin.id);
        sent[conn.identityKey] = { conn, id: plugin.id, target: checked };
      } catch (error) {
        retry[key] = checked;
        failures.push(`${conn.name}：${errText(error)}`);
      }
    }));
    setDraft(retry);
    finish(await confirm(sent, failures), failures);
  };
  const recheck = async () => {
    setBusy(true);
    setErrors([]);
    const failures: string[] = [];
    finish(await confirm(pending, failures), failures, changes.length > 0);
  };
  return <Modal open title={`${name} · 全部设备`} onClose={() => !busy && onClose()} width={480}>
    <div className="flex gap-2">
      {[true, false].map(on => <button type="button" key={String(on)} className="btn-outline"
        disabled={busy || !rows.some(row => !row.reason && row.checked !== on)}
        onClick={() => setAll(on)}>{on ? "全部启用" : "全部停用"}</button>)}
    </div>
    <div className="my-3 divide-y divide-line">
      {rows.map(({ key, conn, plugin, enabled, checked, reason }) => (
        <div key={key} className="flex items-center gap-2 py-3">
          <DeviceIcon platform={conn.platform} className="h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 break-all">{conn.name}</span>
          <span className="shrink-0 text-2xs text-muted">{reason || (checked === enabled ? STATUS[plugin.status] : checked ? "待启用" : "待停用")}</span>
          <Switch label={`启用 ${conn.name}`} checked={checked} disabled={busy || !!reason}
            onChange={on => { setErrors([]); setDraft(prev => ({ ...prev, [key]: on })); }} />
        </div>
      ))}
    </div>
    {errors.length > 0 && <p role="alert" className="whitespace-pre-line text-danger">{errors.join("\n")}</p>}
    {waiting > 0 && !busy && <div className="mt-2 flex items-center gap-2 text-muted">
      <span className="flex-1">{waiting} 台设备已提交，还没读到最新状态</span>
      <button type="button" className="btn-outline" onClick={recheck}>重新读取</button>
    </div>}
    <div className="mt-4 flex justify-end gap-2">
      <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>取消</button>
      <button type="button" className="btn-primary" disabled={busy || !changes.length} onClick={submit}>
        {busy && <Spinner />}提交更改（{changes.length}）
      </button>
    </div>
  </Modal>;
}

function PluginDetail({
  plugin,
  section,
  agents,
  reload,
  openTool,
  directoryOnly,
}: {
  plugin: Plugin;
  section: ToolSection;
  agents: AgentSummary[];
  reload: () => Promise<void>;
  openTool?: string;
  directoryOnly: boolean;
}) {
  const { device, conn: currentConn, client, readOnly } = useScope();
  const allConns = useConnections();
  const onlineConns = useMemo(() => allConns.filter((c) => c.enabled && c.status.phase === "online"), [allConns]);
  const { sources: siblingSources, reload: reloadSiblings } = useDeviceResources(onlineConns.length > 1 ? onlineConns : NO_CONNS, PLUGINS_SPEC);
  const siblings = useMemo(() => {
    if (onlineConns.length <= 1) return [];
    const targetKey = pluginGroupKey(plugin);
    const out: { conn: DeviceConn; plugin: Plugin }[] = [];
    for (const s of siblingSources) {
      const hit = (s.data ?? []).find((p) => p.category !== "model" && sectionOfPlugin(p) === section && pluginGroupKey(p) === targetKey);
      if (hit) out.push({ conn: s.conn, plugin: hit });
    }
    return out;
  }, [onlineConns.length, siblingSources, plugin, section]);
  const reloadDetail = useCallback(async () => {
    await reload();
    if (onlineConns.length > 1) await reloadSiblings(currentConn);
  }, [reload, onlineConns.length, reloadSiblings, currentConn]);
  const [remove, setRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [batch, setBatch] = useState(false);
  const sectionTitle = SECTION_META[section].title;

  return (
    <div className="h-full overflow-y-auto">
      <div className="page-content settings-form">
        <a className="btn-ghost -ml-2 self-start" href={href(section, undefined, device)}>
          <ArrowLeft className="h-4 w-4" />
          {sectionTitle}
        </a>
        {siblings.length > 1 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {section === "plugins" && <button type="button" className="btn-outline h-8" onClick={() => setBatch(true)}>
              <Laptop className="h-3.5 w-3.5" />全部设备
            </button>}
            <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="切换设备配置">
              {siblings.map((s) => {
                const active = s.conn.key === device;
                const on = s.plugin.status === "enabled";
                return (
                  <a
                    key={s.conn.key}
                    role="tab"
                    aria-selected={active}
                    href={href(section, s.plugin.id, s.conn.key)}
                    className={cx(
                      "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium transition-colors",
                      active
                        ? "border-primary/50 bg-primary-soft/50 text-fg"
                        : "border-line bg-panel text-muted hover:bg-hover hover:text-fg",
                    )}
                  >
                    <DeviceIcon platform={s.conn.platform} className={cx("h-3.5 w-3.5", on ? "text-ok" : "text-faint")} />
                    <span className="max-w-[160px] truncate">{s.conn.name}</span>
                    <span className={cx("h-1.5 w-1.5 rounded-full", on ? "bg-ok" : "bg-faint")} />
                  </a>
                );
              })}
            </div>
          </div>
        )}
        {batch && <PluginDeviceChanges name={plugin.name} devices={siblings} onClose={() => setBatch(false)}
          reload={async () => { await Promise.all([reload(), reloadSiblings()]); }} />}
        <header className="flex flex-wrap items-start gap-3">
          <PluginIcon plugin={plugin} />
          <div className="min-w-0 flex-1">
            <h1 className="break-words text-2xl font-semibold">{plugin.name}</h1>
            <p className="mt-1 text-[13px] text-muted">{plugin.description}</p>
            <div className="mt-2"><PluginStatus status={plugin.status} /></div>
          </div>
          {readOnly ? <ReadOnlyBadge /> : !directoryOnly && <PluginAction plugin={plugin} section={section} reload={reloadDetail} />}
        </header>
        {plugin.error && <p className="text-danger" role="alert">{plugin.error}</p>}
        {plugin.auth === "oauth2" && plugin.account && (
          <section>
            <h2>已连接账号</h2>
            <p className="break-words text-muted">{plugin.account}</p>
          </section>
        )}
        {plugin.kind === "mcp" && <McpConfiguration plugin={plugin} reload={reloadDetail} />}
        {plugin.config_schema.length > 0 && <PluginConfiguration plugin={plugin} reload={reloadDetail} />}
        {(plugin.tools.length > 0 || plugin.kind === "mcp") && (
          <section>
            <h2>提供的工具</h2>
            {plugin.tools.length === 0 ? (
              <p className="text-[13px] text-muted">
                {plugin.status === "disabled" ? "启用后自动读取服务器暴露的工具。" : "暂未发现可用工具。"}
              </p>
            ) : (
              <div className="divide-y divide-line">
                {plugin.tools.map((tool) => {
                  const available = tool.available ?? plugin.status === "enabled";
                  const users = agents.filter((a) => a.enabled && (a.tools.includes(tool.name) || a.tools.length === 0));
                  return (
                    <details className="group" key={tool.name} open={openTool === tool.name ? true : undefined}>
                      <summary className="flex cursor-pointer list-none items-start gap-3 py-3 [&::-webkit-details-marker]:hidden">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="break-all font-mono font-medium" translate="no">{tool.name}</span>
                            {tool.writes && <span className="quiet-badge">写操作</span>}
                          </div>
                          <p className="mt-1 text-[13px] text-muted">{tool.description}</p>
                          <p className="mt-1 text-2xs text-muted">
                            {!available
                              ? plugin.status === "needs_auth" ? "授权后可用" : "启用后可用"
                              : users.length ? users.map((a) => a.name).join("、") : "未分配给员工"}
                          </p>
                        </div>
                        <ChevronDown className="mt-1 h-4 w-4 shrink-0 text-faint group-open:rotate-180" />
                      </summary>
                      {available ? (
                        <ToolRunner tool={tool} />
                      ) : (
                        <pre aria-label="参数" className="mb-3 max-h-48 overflow-auto rounded-md bg-sunken p-3 text-2xs">
                          {JSON.stringify(tool.parameters, null, 2)}
                        </pre>
                      )}
                    </details>
                  );
                })}
              </div>
            )}
          </section>
        )}
        {plugin.kind === "mcp" && !readOnly && (
          <section className="flex-row items-center justify-between gap-3">
            <h2>删除服务器</h2>
            <button type="button" className="btn-outline text-danger" onClick={() => setRemove(true)}>删除</button>
          </section>
        )}
      </div>
      <Modal open={remove} title={`删除「${plugin.name}」？`} onClose={() => !busy && setRemove(false)}>
        <p className="text-muted">删除后，此 MCP 服务器的连接配置和工具将移除。</p>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className="btn-ghost" disabled={busy} onClick={() => setRemove(false)}>取消</button>
          <button
            type="button"
            className="btn-danger"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await client.deletePlugin(plugin.id);
                go("mcp", undefined, device);
                void reload();
                toast("MCP 服务器已删除", "ok");
              } catch (e) {
                toast(errText(e), "error");
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <Spinner />}
            确认删除
          </button>
        </div>
      </Modal>
    </div>
  );
}

function parseEnvLines(raw: string): { env?: Record<string, string>; error?: string } {
  const env: Record<string, string> = {};
  for (const line of raw.split("\n").filter((s) => s.trim())) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trimStart());
    if (!match) return { error: "环境变量请每行输入一个 NAME=value" };
    env[match[1]] = match[2];
  }
  return { env };
}

function McpConfiguration({ plugin, reload }: { plugin: Plugin; reload: () => Promise<void> }) {
  const initialTransport = plugin.config.transport === "http" ? "http" : "stdio";
  const initialArgs = Array.isArray(plugin.config.args) ? plugin.config.args.map(String).join("\n") : "";
  const { client, readOnly } = useScope();
  const [name, setName] = useState(plugin.name);
  const [transport, setTransport] = useState<McpSettings["transport"]>(initialTransport);
  const [url, setUrl] = useState(String(plugin.config.url ?? ""));
  const [command, setCommand] = useState(String(plugin.config.command ?? ""));
  const [args, setArgs] = useState(initialArgs);
  const [envText, setEnvText] = useState("");
  const [clearEnv, setClearEnv] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const hasSavedEnv = plugin.config.env === "***";
  const dirty = name.trim() !== plugin.name
    || transport !== initialTransport
    || (transport === "http" ? url.trim() !== String(plugin.config.url ?? "") : (command.trim() !== String(plugin.config.command ?? "") || args !== initialArgs || envText.trim() !== "" || clearEnv));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || readOnly) return;
    if (!name.trim()) return setError("请输入服务器名称");
    const patch: Record<string, unknown> = { name: name.trim(), transport };
    if (transport === "http") {
      if (!url.trim()) return setError("请输入服务器 URL");
      patch.url = url.trim();
    } else {
      if (!command.trim()) return setError("请输入启动命令");
      patch.command = command.trim();
      patch.args = args.split("\n").map((s) => s.trim()).filter(Boolean);
      if (clearEnv) patch.env = "";
      else if (envText.trim()) {
        const parsed = parseEnvLines(envText);
        if (parsed.error) return setError(parsed.error);
        patch.env = parsed.env;
      }
    }
    setBusy(true);
    setError("");
    try {
      await client.patchPlugin(plugin.id, patch);
      setEnvText("");
      setClearEnv(false);
      await reload();
      toast("MCP 配置已保存", "ok");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section id="plugin-configuration">
      <h2>连接配置</h2>
      <form className="flex flex-col gap-4" onSubmit={submit}>
        <div className="grid gap-4 sm:grid-cols-[1fr_200px]">
          <Field label="名称" required>
            <input className="input" name="mcp-name" required autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="传输方式">
            <Select
              name="transport"
              value={transport}
              onChange={(v) => setTransport(v as McpSettings["transport"])}
              options={[
                { value: "stdio", label: "本地进程（stdio）" },
                { value: "http", label: "Streamable HTTP" },
              ]}
            />
          </Field>
        </div>
        {transport === "http" ? (
          <Field label="服务器 URL" required>
            <input
              type="url"
              name="url"
              required
              spellCheck={false}
              autoComplete="off"
              className="input font-mono"
              placeholder="https://example.com/mcp"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </Field>
        ) : (
          <>
            <Field label="启动命令" required>
              <input
                name="command"
                required
                autoComplete="off"
                spellCheck={false}
                className="input font-mono"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
              />
            </Field>
            <Field label="参数（每行一个）">
              <textarea
                name="args"
                rows={2}
                autoComplete="off"
                spellCheck={false}
                className="input h-auto py-2 font-mono"
                value={args}
                onChange={(e) => setArgs(e.target.value)}
              />
            </Field>
            <Field label={`环境变量（每行 NAME=value）· ${hasSavedEnv ? "已配置" : "未配置"}`}>
              <textarea
                name="env"
                rows={2}
                autoComplete="off"
                spellCheck={false}
                disabled={clearEnv}
                placeholder={hasSavedEnv ? "留空保持原配置，填写则覆盖" : "KEY=value"}
                className="input h-auto py-2 font-mono"
                value={envText}
                onChange={(e) => setEnvText(e.target.value)}
              />
            </Field>
            {hasSavedEnv && (
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={clearEnv}
                  onChange={(e) => {
                    setClearEnv(e.target.checked);
                    if (e.target.checked) setEnvText("");
                  }}
                />
                保存时清空已配置的环境变量
              </label>
            )}
          </>
        )}
        {error && <p className="text-danger" role="alert">{error}</p>}
        <button className="btn-primary self-start" disabled={readOnly || busy || !dirty}>
          {busy && <Spinner />}
          保存并重连
        </button>
      </form>
    </section>
  );
}

function PluginConfiguration({ plugin, reload }: { plugin: Plugin; reload: () => Promise<void> }) {
  const { client, readOnly } = useScope();
  const [fields, setFields] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    setBusy(true);
    setError("");
    try {
      await client.patchPlugin(plugin.id, fields);
      setFields({});
      await reload();
      toast("配置已保存", "ok");
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  };
  return <section id="plugin-configuration">
    <h2>配置</h2>
    <form className="flex flex-col gap-4" onSubmit={submit}>
      {plugin.config_schema.map((field) => {
        const set = (value: unknown) => setFields((prev) => ({ ...prev, [field.name]: value }));
        const current = field.secret ? fields[field.name] : fields[field.name] ?? plugin.config[field.name];
        const required = !!field.required && !(field.secret && plugin.config[field.name] === "***");
        if (!field.secret && (field.type === "boolean" || field.type === "bool")) return <label className="check-row" key={field.name}><input type="checkbox" name={field.name} checked={current === true} onChange={(e) => set(e.target.checked)} />{field.label}</label>;
        const label = field.secret ? `${field.label} · ${plugin.config[field.name] === "***" ? "已配置" : "未配置"}` : field.label;
        const value = current == null ? "" : String(current);
        return <Field key={field.name} label={label} required={required}>
          {field.options?.length && !field.secret ? (
            <Select
              required={required}
              name={field.name}
              value={value}
              onChange={set}
              options={[
                { value: "", label: "请选择", muted: true },
                ...field.options.map((option) => ({ value: option, label: option })),
              ]}
            />
          ) : <input className="input" required={required} name={field.name} value={value}
            type={field.secret ? "password" : ["integer", "number"].includes(field.type) ? "number" : ["url", "email"].includes(field.type) ? field.type : "text"}
            step={field.type === "integer" ? 1 : "any"} autoComplete={field.secret ? "new-password" : "off"} spellCheck={!field.secret}
            onChange={(e) => set(e.target.type === "number" && e.target.value !== "" ? e.target.valueAsNumber : e.target.value)} />}
        </Field>;
      })}
      {error && <p className="text-danger" role="alert">{error}</p>}
      <button className="btn-primary self-start" disabled={readOnly || busy || Object.keys(fields).length === 0}>{busy && <Spinner />}保存配置</button>
    </form>
  </section>;
}

function AddMcp({
  targets,
  initialTargetKey,
  onClose,
  reload,
}: {
  targets: readonly DeviceConn[];
  initialTargetKey: DeviceKey;
  onClose: () => void;
  reload: (targetConn?: DeviceConn) => Promise<void>;
}) {
  const scope = useScope();
  const [targetKey, setTargetKey] = useState<DeviceKey>(initialTargetKey);
  const targetConn = targets.find((c) => c.key === targetKey) ?? targets[0] ?? scope.conn;
  const effectiveDevice = targetConn?.key ?? scope.device;
  const effectiveClient = targetConn?.client ?? scope.client;
  const [transport, setTransport] = useState<McpSettings["transport"]>("stdio");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || (targetConn && !targetConn.canOperate)) return;
    const data = new FormData(event.currentTarget);
    const name = String(data.get("name") ?? "").trim();
    if (!name) return setError("请输入服务器名称");
    const config: McpSettings = { name, transport };
    if (transport === "http") config.url = String(data.get("url") ?? "").trim();
    else {
      config.command = String(data.get("command") ?? "").trim();
      if (!config.command) return setError("请输入启动命令");
      config.args = String(data.get("args") ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
      const rawEnv = String(data.get("env") ?? "");
      if (rawEnv.trim()) {
        const parsed = parseEnvLines(rawEnv);
        if (parsed.error) return setError(parsed.error);
        if (parsed.env && Object.keys(parsed.env).length) config.env = parsed.env;
      }
    }
    setBusy(true);
    setError("");
    try {
      const plugin = await effectiveClient.createMcp(config);
      await reload(targetConn);
      onClose();
      if (plugin?.id) go("mcp", plugin.id, effectiveDevice);
      toast("MCP 服务器已添加", "ok");
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  };
  return <Modal open onClose={() => !busy && onClose()} title="添加 MCP 服务" width={520}>
    <form onSubmit={submit} className="space-y-4">
      <ServerTargetField targets={targets} value={effectiveDevice} onChange={setTargetKey} disabled={busy} />
      <Field label="名称" required><input name="name" data-autofocus autoComplete="off" required className="input" /></Field>
      <Field label="传输方式">
        <Select
          name="transport"
          value={transport}
          onChange={(v) => setTransport(v as McpSettings["transport"])}
          options={[
            { value: "stdio", label: "本地进程（stdio）" },
            { value: "http", label: "Streamable HTTP" },
          ]}
        />
      </Field>
      {transport === "http" ? <Field label="服务器 URL" required><input type="url" name="url" required spellCheck={false} autoComplete="off" className="input font-mono" placeholder="https://example.com/mcp" /></Field>
        : <>
          <Field label="启动命令" required><input name="command" required autoComplete="off" spellCheck={false} className="input font-mono" /></Field>
          <Field label="参数（每行一个）"><textarea name="args" rows={2} autoComplete="off" spellCheck={false} className="input h-auto py-2 font-mono" /></Field>
          <Field label="环境变量（每行 NAME=value）"><textarea name="env" rows={2} autoComplete="off" spellCheck={false} className="input h-auto py-2 font-mono" /></Field>
        </>}
      {error && <p className="text-danger" role="alert">{error}</p>}
      <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>取消</button><button className="btn-primary" disabled={busy}>{busy && <Spinner />}添加</button></div>
    </form>
  </Modal>;
}

function initial(schema: JsonSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, s] of Object.entries(schema.properties ?? {})) if (s.default !== undefined) out[k] = s.default;
  return out;
}

function ToolRunner({ tool }: { tool: PluginTool }) {
  const params = tool.parameters ?? {};
  const props = Object.entries(params.properties ?? {});
  const required = new Set(params.required ?? []);
  const [vals, setVals] = useState<Record<string, unknown>>(() => initial(params));
  const [raw, setRaw] = useState<Record<string, string>>({});
  const [contactId, setContactId] = useState("");
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ data: ToolResult | null; err?: string; ms: number } | null>(null);
  const { device, client, readOnly } = useScope();
  const convs = useConvStore((s) => s.convs);
  const contacts = useMemo(() => (convs ?? []).filter((c) => c.device === device).map((c) => ({ id: c.contact_id, name: c.name })), [convs, device]);

  const set = (k: string, v: unknown) =>
    setVals((p) => {
      const n = { ...p };
      if (v === undefined || v === "") delete n[k];
      else n[k] = v;
      return n;
    });

  const run = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || readOnly) return;
    const args: Record<string, unknown> = { ...vals };
    for (const [k, txt] of Object.entries(raw)) {
      if (!txt.trim()) {
        delete args[k];
        continue;
      }
      try {
        args[k] = JSON.parse(txt);
      } catch {
        setRes({ data: null, err: `${k} 不是合法 JSON`, ms: 0 });
        return;
      }
    }
    for (const key of required) {
      if (args[key] === undefined || args[key] === "" || args[key] === null) {
        setRes({ data: null, err: `请填写 ${key}`, ms: 0 });
        return;
      }
    }
    if (tool.writes && !window.confirm("试运行会写入数据。确认执行？")) return;
    setBusy(true);
    const t0 = performance.now();
    try {
      const data = await client.runTool(tool.name, args, contactId || undefined);
      setRes({ data, ms: Math.round(performance.now() - t0) });
    } catch (err) {
      setRes({ data: null, err: errText(err), ms: Math.round(performance.now() - t0) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mb-4 rounded-lg border border-line bg-sunken p-3 sm:p-4">
      <details className="mb-3">
        <summary className="cursor-pointer text-[13px] text-muted hover:text-fg">参数 Schema</summary>
        <pre className="mt-2 max-h-56 overflow-auto rounded bg-panel p-3 text-2xs" translate="no">{JSON.stringify(params, null, 2)}</pre>
      </details>
      <form onSubmit={run} className="space-y-3">
        <ParamRow name="contact_id" hint="上下文客户">
          <Select
            aria-label="上下文客户"
            value={contactId}
            onChange={setContactId}
            options={[
              { value: "", label: "不指定", muted: true },
              ...contacts.map((c) => ({ value: c.id, label: `${c.name}（${c.id}）` })),
            ]}
          />
        </ParamRow>
        <div className="h-px bg-line" />
        {props.length === 0 && <p className="text-2xs text-faint">无参数</p>}
        {props.map(([k, s]) => (
          <ParamRow key={k} name={k} type={typeOf(s)} required={required.has(k)} hint={s.description}>
            <ParamInput name={k} schema={s} value={vals[k]} raw={raw[k]} onValue={(v) => set(k, v)} onRaw={(t) => setRaw((r) => ({ ...r, [k]: t }))} />
          </ParamRow>
        ))}
        <div className="flex items-center gap-2 pt-1">
          <button className={tool.writes ? "btn-danger" : "btn-primary"} disabled={readOnly || busy}>
            {busy ? <Spinner className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
            试运行
          </button>
          {res && (
            <span role="status" className={cx("text-2xs", res.data?.ok ? "text-ok" : "text-danger")}>
              {res.data ? (res.data.ok ? "成功" : "失败") : "请求出错"} · {res.ms} ms
            </span>
          )}
        </div>
      </form>

      {res && (
        <pre
          className={cx(
            "mt-4 max-h-[60vh] overflow-auto rounded-lg border p-3 font-mono text-[12px] leading-relaxed",
            res.data?.ok ? "border-line bg-sunken" : "border-danger/30 bg-danger-soft",
          )}
          aria-label="执行结果"
        >
          {res.err ?? JSON.stringify(res.data, null, 2)}
        </pre>
      )}
    </div>
  );
}

function ParamRow({ name, type, required, hint, children }: { name: string; type?: string; required?: boolean; hint?: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[160px_1fr] sm:gap-3">
      <div className="pt-1.5">
        <div className="font-mono text-[13px] text-fg">
          {name}
          {required && <span className="text-danger"> *</span>}
        </div>
        {type && <div className="font-mono text-[11px] text-faint">{type}</div>}
      </div>
      <div className="min-w-0">
        {children}
        {hint && <p className="mt-1 text-2xs text-faint">{hint}</p>}
      </div>
    </div>
  );
}

function ParamInput({
  name,
  schema,
  value,
  raw,
  onValue,
  onRaw,
}: {
  name: string;
  schema: JsonSchema;
  value: unknown;
  raw?: string;
  onValue: (v: unknown) => void;
  onRaw: (t: string) => void;
}) {
  const t = typeOf(schema);
  if (schema.enum)
    return (
      <Select
        aria-label={name}
        value={value === undefined || value === null ? "" : String(value)}
        onChange={(v) => onValue(v === "" ? undefined : schema.enum!.find((x) => String(x) === v))}
        options={[
          { value: "", label: "—", muted: true },
          ...schema.enum.filter((x) => x !== null).map((o) => ({ value: String(o), label: String(o) })),
        ]}
      />
    );
  if (t === "boolean") return <Switch checked={!!value} onChange={onValue} label={name} />;
  if (t === "integer" || t === "number")
    return (
      <input
        className="input"
        aria-label={name}
        type="number"
        step={t === "integer" ? 1 : "any"}
        min={schema.minimum}
        max={schema.maximum}
        value={value === undefined ? "" : String(value)}
        onChange={(e) => onValue(e.target.value === "" ? undefined : Number(e.target.value))}
      />
    );
  if (t === "array" && (!schema.items || typeOf(schema.items) === "string"))
    return <TagInput label={name} value={Array.isArray(value) ? value.map(String) : []} onChange={(v) => onValue(v.length ? v : undefined)} />;
  if (t === "object" || t === "array")
    return (
      <textarea
        className="input h-24 resize-y py-2 font-mono text-[12px]"
        aria-label={name}
        placeholder={t === "object" ? "{ }" : "[ ]"}
        value={raw ?? ""}
        onChange={(e) => onRaw(e.target.value)}
      />
    );
  return <input className="input" aria-label={name} value={value === undefined ? "" : String(value)} onChange={(e) => onValue(e.target.value)} />;
}

// ---------------------------------------------------------------- 多账号渠道管理

type Brand = "web" | "feishu" | "dingtalk" | "wecom" | "qq" | "wechat";
const BRANDS: Record<string, Brand> = {
  web: "web", "web-channel": "web", feishu: "feishu", lark: "feishu", dingtalk: "dingtalk",
  wecom: "wecom", qq: "qq", "qq-channel": "qq", wechat: "wechat", "wechat-channel": "wechat",
};
const brandOf = (...keys: (string | undefined)[]) => keys.map((k) => (k ? BRANDS[k] : undefined)).find(Boolean);
const dot = (cx: number, cy: number, r: number) => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${r * 2} 0a${r} ${r} 0 1 0 ${-r * 2} 0Z`;

/** 自绘单色品牌字形：currentColor 填充，由 .brand-* 变量决定浅/深色下的低饱和品牌色 */
function BrandGlyph({ brand }: { brand: Brand }) {
  const mask = `bm${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  switch (brand) {
    case "web":
      return <>
        <path fillRule="evenodd" d={`M6 4h12a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Zm-1.3 5.2V17c0 .7.6 1.3 1.3 1.3h12c.7 0 1.3-.6 1.3-1.3V9.2H4.7Z${dot(6.7, 6.6, 0.8)}${dot(9.2, 6.6, 0.8)}`} />
        <path d="M7.4 11.7h9.2v1.5H7.4zM7.4 14.5h5.6V16H7.4z" />
      </>;
    case "feishu":
      return <>
        <g transform="translate(12 12) scale(1.08) translate(-12.35 -12.35)">
          <path d="M4.6 4.6h8.1c.7 0 1.4.3 1.8.9l3.3 4.5c-2.1.3-4.1 1.2-5.6 2.6L4.6 4.6Z" />
          <path d="M2.6 9.4l8.6 8.4c2.5 2.4 6.5 2.3 8.9-.2l2-2.2c-2.8-1.8-6.4-1.4-8.7.9l-.7.7L2.6 9.4Z" opacity=".78" />
        </g>
      </>;
    case "dingtalk":
      return <path transform="translate(12 12) scale(1.12) translate(-12.3 -12.65)" d="M5 4.2c4.7 1.6 9.6 2.6 13.9 2.8.7 0 1 .8.6 1.3l-3.1 3.5h2.5c.6 0 .9.7.5 1.1l-8.6 8.9 1.6-5.4H9.7c-.5 0-.8-.5-.6-.9l.9-2.3C7 12.1 5.1 9.5 5 4.2Z" />;
    case "wechat":
      return <>
        <mask id={mask}><rect width="24" height="24" fill="#fff" /><ellipse cx="16.3" cy="15.3" rx="7" ry="6" fill="#000" /></mask>
        <path mask={`url(#${mask})`} fillRule="evenodd" d={`M9.5 3.4c4 0 7.3 2.7 7.3 6.1s-3.3 6.1-7.3 6.1c-.9 0-1.8-.1-2.6-.4L4 16.8l.8-2.6C3.2 13.1 2.2 11.4 2.2 9.5c0-3.4 3.3-6.1 7.3-6.1Z${dot(7, 8.2, 1)}${dot(12, 8.2, 1)}`} />
        <path fillRule="evenodd" d={`M16.3 10.6c3.1 0 5.6 2.1 5.6 4.7 0 1.4-.7 2.6-1.9 3.5l.5 2-2.3-1.2c-.6.2-1.2.3-1.9.3-3.1 0-5.6-2.1-5.6-4.7s2.5-4.6 5.6-4.6Z${dot(14.5, 14.4, 0.8)}${dot(18.1, 14.4, 0.8)}`} />
      </>;
    case "wecom":
      return <>
        <mask id={mask}><rect width="24" height="24" fill="#fff" /><circle cx="17.6" cy="17.6" r="5.4" fill="#000" /></mask>
        <path mask={`url(#${mask})`} fillRule="evenodd" d={`M10.6 3.2c4.5 0 8.2 3 8.2 6.8s-3.7 6.8-8.2 6.8c-1 0-2-.1-2.9-.4l-3.3 1.8.9-2.9C3.5 14 2.4 12.1 2.4 10c0-3.8 3.7-6.8 8.2-6.8Z${dot(7.8, 9.2, 1.05)}${dot(13.4, 9.2, 1.05)}`} />
        <path d={`${dot(17.6, 15.4, 1.55)}${dot(19.8, 17.6, 1.55)}${dot(17.6, 19.8, 1.55)}${dot(15.4, 17.6, 1.55)}`} />
      </>;
    case "qq":
      return <>
        <path fillRule="evenodd" d={`M12 2.6c3.3 0 5.6 2.6 5.6 6v1.3c1.3 1.5 2.3 3.3 2.3 5.2 0 3.4-3.5 5.4-7.9 5.4s-7.9-2-7.9-5.4c0-1.9 1-3.7 2.3-5.2V8.6c0-3.4 2.3-6 5.6-6Z${dot(10.1, 8, 1.05)}${dot(13.9, 8, 1.05)}`} />
        <path d="M5.6 21.3c0-1 1.3-1.6 3-1.6s2.6.6 2.6 1.2-1.1 1-2.8 1-2.8-.2-2.8-.6ZM18.4 21.3c0-1-1.3-1.6-3-1.6s-2.6.6-2.6 1.2 1.1 1 2.8 1 2.8-.2 2.8-.6Z" />
      </>;
  }
}

/** 渠道标识：已知平台用自绘字形，URL 图标按图片显示，其余（含 Emoji）回退 Lucide，避免缺字体时出现方框 */
export function ChannelMark({ id, type, icon, size = 32, muted }: { id?: string; type?: string; icon?: string; size?: number; muted?: boolean }) {
  const img = useImageSrc(icon);
  const brand = brandOf(id, type);
  const glyph = Math.round(size * 0.64);
  return (
    <span aria-hidden className={cx("brand-mark", `brand-${brand ?? "other"}`, muted && "brand-muted")} style={{ width: size, height: size }}>
      {brand ? (
        <svg viewBox="0 0 24 24" width={glyph} height={glyph} fill="currentColor"><BrandGlyph brand={brand} /></svg>
      ) : img.ok ? (
        <img src={img.src} alt="" width={glyph} height={glyph} className="rounded object-contain" onError={img.onError} />
      ) : (
        <MessagesSquare style={{ width: glyph * 0.9, height: glyph * 0.9 }} strokeWidth={1.75} />
      )}
    </span>
  );
}

const CHANNEL_STATUS_META: Record<ChannelAccountStatus, { label: string; dot: string }> = {
  connected: { label: "已连接", dot: "bg-ok" },
  connecting: { label: "连接中", dot: "bg-warn" },
  qr_pending: { label: "待扫码", dot: "bg-warn" },
  needs_auth: { label: "待配置", dot: "bg-warn" },
  disconnected: { label: "已断连", dot: "bg-danger" },
  disabled: { label: "已停用", dot: "bg-faint" },
  error: { label: "异常", dot: "bg-danger" },
};

/** 枚举值的可读标签；提交值保持原枚举 */
const OPTION_LABELS: Record<string, Record<string, string>> = {
  connection_mode: {
    websocket: "长连接 WebSocket（推荐，无需公网）",
    stream: "Stream 长连接（推荐，无需公网）",
    webhook: "Webhook 回调",
    lark_cli: "lark-cli 本机凭证托管（无需明文密钥）",
    home_bridge: "连接我电脑上的微信（推荐 · 不易封号）",
    mimicwx: "云端微信容器 / MimicWX",
  },
  default_reply_mode: {
    draft: "先审核再发（AI 拟好回复，你点确认才发 · 防误回，推荐）",
    bot: "AI 全自动回复（按防风控节奏自动发回微信）",
    human: "仅同步消息，不自动回复（纯手动回）",
  },
  domain: { feishu: "飞书（国内版）", lark: "Lark（国际版）" },
};

const optionLabel = (field: string, value: string) => OPTION_LABELS[field]?.[value] ?? value;

export function ChannelStatusBadge({ status }: { status: ChannelAccountStatus }) {
  const meta = CHANNEL_STATUS_META[status] ?? { label: status, dot: "bg-faint" };
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs text-muted">
      <span className={cx("h-1.5 w-1.5 rounded-full", meta.dot)} />
      {meta.label}
    </span>
  );
}

function ChannelStateButton({ account, disabled, onClick }: {
  account: ChannelAccount; disabled: boolean; onClick: () => void;
}) {
  const action = account.enabled ? "停用" : "启用";
  const status = account.enabled ? account.status : "disabled";
  const label = CHANNEL_STATUS_META[status]?.label ?? status;
  return <button type="button" className="channel-card-control rounded-md px-2 py-1.5 ring-1 ring-inset ring-line hover:bg-panel disabled:opacity-60"
    disabled={disabled} aria-label={`${label}，点击${action} ${account.name}`} title={action} onClick={onClick}>
    <ChannelStatusBadge status={status} />
  </button>;
}

function isWeChatHomeBridge(account: ChannelAccount): boolean {
  return account.channel_type === "wechat" && String(account.config.connection_mode ?? "mimicwx") === "home_bridge";
}

/** 接入摘要：优先使用驱动上报的登录标签（如 “Webhook · cli_xxx”），否则由配置推导 */
function accessSummary(account: ChannelAccount) {
  if (account.login_state.account_label) return account.login_state.account_label;
  if (account.builtin) return "控制台内置";
  if (isWeChatHomeBridge(account)) {
    const b = account.bridge_status;
    const host = b?.host || b?.bound_bridge_host || String(account.config.bound_bridge_host ?? account.config.bound_bridge_id ?? "");
    return ["电脑微信", host || "待连接"].filter(Boolean).join(" · ");
  }
  const ident = String(account.config.app_id ?? account.config.client_id ?? account.config.cli_profile ?? "");
  const mode = String(account.config.connection_mode ?? "");
  const modeText =
    mode === "webhook"
      ? "Webhook"
      : mode === "stream"
        ? "Stream"
        : mode === "websocket"
          ? "长连接"
          : mode === "lark_cli"
            ? "lark-cli"
            : mode === "mimicwx"
              ? "MimicWX"
              : "";
  return [modeText, ident].filter(Boolean).join(" · ");
}

function capabilitySummary(driver: ChannelDriver) {
  const c = driver.capabilities;
  if (driver.id === "wechat-channel" && driver.home_bridge?.supported) {
    return [
      "本机防风控连接",
      c.group_chat && "群聊",
      [c.image && "图片", c.file && "文件"].filter(Boolean).join(" / "),
    ].filter(Boolean).join(" · ");
  }
  return [
    c.long_connection && "长连接",
    c.webhook && "Webhook",
    c.qr_login && "扫码登录",
    c.group_chat && "群聊",
    [c.image && "图片", c.file && "文件", c.location && "定位"].filter(Boolean).join(" / "),
  ].filter(Boolean).join(" · ");
}

type ChannelTarget = { conn: DeviceConn; drivers: ChannelDriver[]; accounts: ChannelAccount[] };
type ScopedChannelItem = { account: ChannelAccount; conn?: DeviceConn; deviceKey: DeviceKey };

function mergeChannelDrivers(driverLists: readonly (readonly ChannelDriver[])[]): ChannelDriver[] {
  const byId = new Map<string, ChannelDriver>();
  for (const list of driverLists) {
    for (const drv of list) {
      if (drv.builtin) continue;
      const existing = byId.get(drv.id);
      if (!existing) {
        byId.set(drv.id, { ...drv });
      } else {
        byId.set(drv.id, {
          ...existing,
          implemented: existing.implemented || drv.implemented,
          account_count: existing.account_count + drv.account_count,
          can_install: existing.can_install || drv.can_install,
          home_bridge: existing.home_bridge?.supported ? existing.home_bridge : drv.home_bridge ?? existing.home_bridge,
        });
      }
    }
  }
  return [...byId.values()];
}

function ChannelsView({ routeId }: { routeId?: string }) {
  const { device: routeDevice, client: routeClient, conn: routeConn } = useScope();
  const scopedConns = useScopedOnlineConns();
  // 多设备状态不随打开卡片详情翻转：避免点击渠道卡片时重建数据源并闪白重拉
  const isMulti = scopedConns.length > 1;
  const singleConn = !isMulti
    ? (scopedConns.find((c) => c.status.phase === "online") ?? routeConn ?? scopedConns[0])
    : routeConn;
  const singleDevice = singleConn?.key ?? routeDevice;
  const singleClient = singleConn?.client ?? routeClient;
  const single = useChannels(singleDevice, !isMulti);
  const multi = useMultiChannels(isMulti ? scopedConns : NO_CONNS);
  const [q, setQ] = useState("");
  const [addDriver, setAddDriver] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [remove, setRemove] = useState<ScopedChannelItem | null>(null);
  const [loginId, setLoginId] = useState<string | null>(() =>
    pendingChannelLogin && pendingChannelLogin.device === routeDevice && pendingChannelLogin.id === routeId
      ? pendingChannelLogin.id
      : null,
  );

  useEffect(() => {
    if (routeId && pendingChannelLogin && pendingChannelLogin.device === routeDevice && pendingChannelLogin.id === routeId) {
      setLoginId(routeId);
      pendingChannelLogin = null;
    }
  }, [routeDevice, routeId]);

  const singleExternalAccounts = single.accounts?.filter((a) => !a.builtin);

  const accountsPendingConns: DeviceConn[] = isMulti
    ? multi.sources
      .filter((s) => s.accounts === undefined && s.accountsLoading && !s.error)
      .map((s) => s.conn)
    : single.accounts === undefined && Boolean(single.accountsLoading) && !single.error && singleConn
      ? [singleConn]
      : [];
  const accountsPendingNames = accountsPendingConns.map((c) => c.name).join("、");
  const hasAnyAccounts = isMulti
    ? multi.sources.some((s) => s.accounts !== undefined)
    : single.accounts !== undefined;

  const scopedItems: ScopedChannelItem[] | undefined = isMulti
    ? (hasAnyAccounts || accountsPendingConns.length === 0
      ? multi.sources.flatMap((s) =>
        (s.accounts ?? [])
          .filter((a) => !a.builtin)
          .map((account) => ({ account, conn: s.conn, deviceKey: s.conn.key })),
      )
      : undefined)
    : singleExternalAccounts?.map((account) => ({ account, conn: singleConn, deviceKey: singleDevice }));

  const externalDrivers = isMulti
    ? mergeChannelDrivers(multi.sources.map((s) => s.drivers ?? []))
    : (single.drivers ?? []).filter((d) => !d.builtin);
  const creatableDrivers = externalDrivers.filter((d) => d.implemented);
  const pendingDrivers = externalDrivers.filter((d) => !d.implemented);
  const driversLoading = isMulti
    ? multi.sources.some((s) => s.drivers === undefined && s.driversLoading && !s.error)
    : single.drivers === undefined && Boolean(single.driversLoading) && !single.error;

  const writableTargets: ChannelTarget[] = isMulti
    ? multi.sources
      .filter((s) => s.conn.canOperate && s.drivers !== undefined)
      .map((s) => ({
        conn: s.conn,
        drivers: s.drivers!.filter((d) => !d.builtin && d.implemented),
        accounts: (s.accounts ?? []).filter((a) => !a.builtin),
      }))
      .filter((t) => t.drivers.length > 0)
    : singleConn && singleConn.canOperate && creatableDrivers.length > 0
      ? [{ conn: singleConn, drivers: creatableDrivers, accounts: singleExternalAccounts ?? [] }]
      : [];

  const readOnly = isMulti
    ? !scopedConns.some((c) => c.canOperate)
    : !singleConn?.canOperate;
  const failedSources = isMulti ? multi.sources.filter((s) => s.error) : [];
  const error = isMulti ? "" : single.error;
  const reloadTarget = async (targetConn?: DeviceConn) => {
    if (isMulti) {
      await multi.reload(targetConn);
    } else {
      await single.reload();
    }
  };

  // 当前选中的渠道卡片（在浮起设置卡片弹窗中编辑，不替换背后列表）
  const activeItem: ScopedChannelItem | undefined = routeId && scopedItems
    ? (scopedItems.find((item) => item.deviceKey === routeDevice && item.account.id === routeId)
      ?? scopedItems.find((item) => item.account.id === routeId))
    : undefined;
  const activeDriver = activeItem
    ? (isMulti
      ? multi.sources.find((s) => s.conn.key === activeItem.deviceKey)?.drivers?.find((d) => d.id === activeItem.account.driver)
      : single.drivers?.find((d) => d.id === activeItem.account.driver))
    : undefined;
  const closeDetail = useCallback(() => {
    setLoginId(null);
    go("channels", undefined, isMulti ? undefined : singleDevice);
  }, [singleDevice, isMulti]);
  const waitingInitial = !scopedItems && externalDrivers.length === 0 && accountsPendingConns.length > 0;

  const keyword = q.trim().toLowerCase();
  const filteredAccounts = (scopedItems ?? []).filter(({ account: a, conn: itemConn }) => {
    if (!keyword) return true;
    return [a.name, a.id, a.driver_name, a.channel_type, a.login_state.account_label ?? "", itemConn?.name ?? ""].join(" ").toLowerCase().includes(keyword);
  });

  const setEnabled = async (item: ScopedChannelItem) => {
    const itemConn = item.conn ?? singleConn;
    const itemClient = itemConn?.client ?? singleClient;
    if (busyKey || !itemConn?.canOperate) return;
    const key = `${item.deviceKey}:${item.account.id}`;
    setBusyKey(key);
    try {
      if (item.account.enabled) await itemClient.disableChannel(item.account.id);
      else await itemClient.enableChannel(item.account.id);
      await reloadTarget(itemConn);
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusyKey(null);
    }
  };

  const defaultTargetKey =
    writableTargets.find((t) => t.conn.key === singleDevice)?.conn.key
    ?? writableTargets.find((t) => t.conn.isLocal)?.conn.key
    ?? writableTargets[0]?.conn.key
    ?? singleDevice;
  const showAccountsSection = (scopedItems?.length ?? 0) > 0 || accountsPendingConns.length > 0;

  return (
    <div className="h-full overflow-y-auto bg-app">
      <div className="page-content channel-page pt-6 sm:pt-8">
        <header className="page-heading">
          <h1 className="text-[20px] font-semibold tracking-tight">渠道</h1>
          <div className="flex items-center gap-2">
            {readOnly ? (!isMulti ? singleConn?.status.phase === "online" && <ReadOnlyBadge /> : <ReadOnlyBadge />) : (
              <button
                type="button"
                className="btn-primary"
                disabled={creatableDrivers.length === 0 || writableTargets.length === 0}
                title={creatableDrivers.length === 0 ? "暂无可添加的外部渠道驱动" : undefined}
                onClick={() => setAddDriver(creatableDrivers[0]?.id ?? "")}
              >
                <Plus className="h-4 w-4" />
                添加账号
              </button>
            )}
          </div>
        </header>

        {failedSources.length > 0 && (
          <div className="mb-4 flex flex-col gap-2">
            {failedSources.map((s) => (
              <div key={s.conn.key} role="alert" className="channel-alert">
                <span className="min-w-0 flex-1">{s.conn.name}：{s.error}</span>
                <button type="button" className="btn-outline" onClick={() => void multi.reload(s.conn)}>重试</button>
              </div>
            ))}
          </div>
        )}

        {error ? (
          <div role="alert" className="channel-alert">
            <span className="min-w-0 flex-1">{error}</span>
            <button type="button" className="btn-outline" onClick={() => void reloadTarget()}>重试</button>
          </div>
        ) : waitingInitial ? (
          <div className="flex items-center justify-center gap-2.5 py-12 text-[13px] text-muted" role="status">
            <Spinner className="h-4 w-4" />
            <span>正在刷新已接入账号{isMulti && accountsPendingNames ? `（${accountsPendingNames}）` : ""}…</span>
          </div>
        ) : (
          <div className="flex flex-col gap-10">
            {showAccountsSection && (
            <section aria-labelledby="channel-accounts">
              <div className="channel-section-head">
                <h2 id="channel-accounts">
                  已接入账号
                  {(scopedItems?.length ?? 0) > 0 && <span className="channel-count">{scopedItems!.length}</span>}
                  {accountsPendingConns.length > 0 && (
                    <span className="ml-1 inline-flex items-center gap-1.5 text-2xs font-normal text-muted" role="status">
                      <Spinner className="h-3 w-3" />
                      刷新中{isMulti && accountsPendingNames ? `（${accountsPendingNames}）` : ""}…
                    </span>
                  )}
                </h2>
                {(scopedItems?.length ?? 0) > 2 && (
                  <label className="relative block w-full sm:w-60">
                    <Search className="search-icon" />
                    <input
                      type="search"
                      name="channels-search"
                      className="input pl-8"
                      aria-label="搜索账号"
                      placeholder="搜索名称、ID 或平台"
                      value={q}
                      onChange={(e) => setQ(e.target.value)}
                    />
                  </label>
                )}
              </div>
              {(!scopedItems || scopedItems.length === 0) && accountsPendingConns.length > 0 ? (
                <div className="flex items-center gap-2.5 rounded-xl border border-line bg-panel px-4 py-5 text-[13px] text-muted" role="status">
                  <Spinner className="h-4 w-4 shrink-0" />
                  <span>正在刷新已接入账号{isMulti && accountsPendingNames ? `（${accountsPendingNames}）` : ""}…</span>
                </div>
              ) : !filteredAccounts.length ? (
                <div className="channel-empty">
                  <span>没有匹配「{q.trim()}」的账号</span>
                  <button type="button" className="text-action" onClick={() => setQ("")}>清除搜索</button>
                </div>
              ) : (
                <ul className="channel-card-grid">
                  {filteredAccounts.map((item) => {
                    const acc = item.account;
                    const itemReadOnly = !(item.conn ?? singleConn)?.canOperate;
                    const broken = acc.status === "error" || acc.status === "disconnected";
                    const summary = accessSummary(acc);
                    return (
                      <li key={`${item.deviceKey}:${acc.id}`} className={cx("channel-card", !acc.enabled ? "channel-card-off" :
                        broken ? "channel-card-disconnected" : "channel-card-enabled")}>
                        <div className="channel-card-edge">
                          <ChannelMark id={acc.driver} type={acc.channel_type} icon={acc.icon} size={36} muted={!acc.enabled} />
                          {!itemReadOnly && <button type="button" className="icon-btn channel-card-control h-8 w-8 text-muted hover:text-danger"
                            aria-label={`删除 ${acc.name}`} title="删除账号" disabled={!!busyKey}
                            onClick={() => setRemove(item)}>
                            <Trash2 className="h-4 w-4" />
                          </button>}
                        </div>
                        <div className="min-w-0">
                          <a className="channel-card-link" href={href("channels", acc.id, item.deviceKey)} title={acc.name}>
                            <span className="truncate">{acc.name}</span>
                          </a>
                          {acc.error ? (
                            <span className="channel-card-meta text-danger" title={acc.error}>{acc.error}</span>
                          ) : (
                            <span className="channel-card-meta" title={summary || acc.id}>{summary || acc.id}</span>
                          )}
                        </div>
                        <div className="channel-card-edge">
                          {itemReadOnly ? <ChannelStatusBadge status={acc.enabled ? acc.status : "disabled"} />
                            : <ChannelStateButton account={acc} disabled={!!busyKey} onClick={() => void setEnabled(item)} />}
                          {isMulti && item.conn && (
                            <DeviceBadge name={item.conn.name} platform={item.conn.platform} className="min-w-0 max-w-[150px]" />
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
            )}

            {(externalDrivers.length > 0 || driversLoading) && (
              <section aria-labelledby="channel-drivers">
                <div className="channel-section-head">
                  <h2 id="channel-drivers">
                    可接入平台
                    {driversLoading && externalDrivers.length > 0 && (
                      <span className="ml-1 inline-flex items-center gap-1.5 text-2xs font-normal text-muted">
                        <Spinner className="h-3 w-3" />检测中…
                      </span>
                    )}
                  </h2>
                </div>
                {externalDrivers.length === 0 && driversLoading ? (
                  <div className="flex items-center gap-2 rounded-xl border border-line bg-panel px-4 py-4 text-2xs text-muted" role="status">
                    <Spinner className="h-3.5 w-3.5 shrink-0" />
                    <span>正在加载可接入平台…</span>
                  </div>
                ) : null}
                {creatableDrivers.length > 0 && (
                  <ul className="channel-card-grid">
                    {creatableDrivers.map((drv) => (
                      <li key={drv.id} className="channel-card">
                        <div className="channel-card-edge">
                          <ChannelMark id={drv.id} type={drv.channel_type} icon={drv.icon} size={36} />
                          <span className="text-2xs text-muted">
                            <span className="font-mono tabular-nums">{drv.account_count}</span> 个账号
                          </span>
                        </div>
                        <div className="min-w-0">
                          <div className="truncate font-medium" title={drv.name}>{drv.name}</div>
                          <div className="channel-card-meta" title={capabilitySummary(drv)}>{capabilitySummary(drv)}</div>
                        </div>
                        <button type="button" className="btn-outline self-start" disabled={readOnly || writableTargets.length === 0} onClick={() => setAddDriver(drv.id)}>
                          <Plus className="h-3.5 w-3.5" />
                          添加账号<span className="sr-only">：{drv.name}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {pendingDrivers.length > 0 && (
                  <div className="channel-pending">
                    <span className="text-faint">开发中</span>
                    {pendingDrivers.map((drv) => (
                      <span key={drv.id} className="inline-flex items-center gap-1.5">
                        <ChannelMark id={drv.id} type={drv.channel_type} icon={drv.icon} size={20} muted />
                        {drv.name}
                      </span>
                    ))}
                  </div>
                )}
              </section>
            )}
          </div>
        )}
      </div>

      {addDriver !== null && !readOnly && writableTargets.length > 0 && (
        <AddChannelModal
          targets={writableTargets}
          initialTargetKey={defaultTargetKey}
          initialDriver={addDriver}
          onClose={() => setAddDriver(null)}
          onCreated={(account, targetKey) => {
            setAddDriver(null);
            if (account.enabled && account.capabilities.qr_login && account.status !== "connected") {
              setLoginId(account.id);
              pendingChannelLogin = { device: targetKey, id: account.id };
            }
            go("channels", account.id, targetKey);
          }}
          reload={reloadTarget}
        />
      )}
      {activeItem && (
        <ChannelAccountDetail
          key={`${activeItem.deviceKey}:${activeItem.account.id}`}
          account={activeItem.account}
          driver={activeDriver}
          targetConn={activeItem.conn}
          reload={() => reloadTarget(activeItem.conn)}
          showLogin={loginId === activeItem.account.id}
          onLoginChange={(open) => setLoginId(open ? activeItem.account.id : null)}
          onClose={closeDetail}
        />
      )}
      {routeId && !waitingInitial && accountsPendingConns.length === 0 && scopedItems && !activeItem && (
        <Modal open onClose={closeDetail} title="未找到渠道账号" width={400}>
          <Empty title="该渠道账号可能已被删除或位于其他设备">
            <button type="button" className="btn-outline mt-1" onClick={closeDetail}>返回渠道</button>
          </Empty>
        </Modal>
      )}
      {remove && (remove.conn ?? singleConn)?.canOperate && (
        <DeleteChannelModal
          account={remove.account}
          targetConn={remove.conn ?? singleConn}
          showDevice={isMulti}
          onClose={() => setRemove(null)}
          onDeleted={async () => {
            const target = remove.conn ?? singleConn;
            setRemove(null);
            await reloadTarget(target);
          }}
        />
      )}
    </div>
  );
}

/** 拆分 “Encrypt Key（Webhook 加密密钥）” 为主标签与补充说明；“留空…” 类说明转为占位提示 */
function splitLabel(label: string) {
  const m = label.match(/^(.*?)\s*[（(](.+)[）)]$/);
  if (!m) return { main: label, note: "", placeholder: "" };
  return m[2].startsWith("留空") ? { main: m[1], note: "", placeholder: m[2] } : { main: m[1], note: m[2], placeholder: "" };
}

function FieldShell({ label, note, status, required, children }: { label: string; note?: string; status?: string; required?: boolean; children: React.ReactNode }) {
  return (
    <label className="block min-w-0">
      <span className="mb-1.5 flex items-baseline gap-1.5 text-[13px]">
        <span className="font-medium text-muted">{label}{required && <span className="text-danger"> *</span>}</span>
        {note && <span className="truncate text-2xs text-faint">{note}</span>}
        {status && <span className="ml-auto shrink-0 text-2xs text-faint">{status}</span>}
      </span>
      {children}
    </label>
  );
}

/** 按 schema 渲染字段；part 决定渲染必填凭据或可选高级项 */
function ChannelSchemaFields({
  schema,
  savedConfig,
  values,
  onChange,
}: {
  schema: PluginField[];
  savedConfig?: Record<string, unknown>;
  values: Record<string, unknown>;
  onChange: (name: string, value: unknown) => void;
}) {
  const booleans = schema.filter((f) => !f.secret && (f.type === "boolean" || f.type === "bool"));
  const others = schema.filter((f) => !booleans.includes(f));
  return (
    <>
      {others.length > 0 && (
        <div className="grid gap-x-4 gap-y-4 sm:grid-cols-2">
          {others.map((field) => {
            const hasSavedSecret = !!field.secret && savedConfig?.[field.name] === "***";
            const current = field.secret ? values[field.name] : values[field.name] ?? savedConfig?.[field.name];
            const required = !!field.required && !hasSavedSecret;
            const { main, note, placeholder } = splitLabel(field.label);
            const status = field.secret && savedConfig ? (hasSavedSecret ? "已配置" : "未配置") : undefined;
            const value = current == null ? "" : String(current);
            const known = !!OPTION_LABELS[field.name];
            return (
              <FieldShell key={field.name} label={main} note={note} status={status} required={required}>
                {field.options?.length && !field.secret ? (
                  <Select
                    required={required}
                    name={field.name}
                    value={value}
                    onChange={(v) => onChange(field.name, v)}
                    options={[
                      {
                        value: "",
                        label: known ? `默认 · ${optionLabel(field.name, field.options[0]).replace(/（.*）$/, "")}` : "请选择",
                        muted: true,
                      },
                      ...field.options.map((option) => ({ value: option, label: optionLabel(field.name, option) })),
                    ]}
                  />
                ) : (
                  <input
                    className={cx("input", !field.secret && /(_id|code|key|token)$/i.test(field.name) && "font-mono")}
                    required={required}
                    name={field.name}
                    value={value}
                    placeholder={hasSavedSecret ? "留空保持原配置" : placeholder || undefined}
                    type={
                      field.secret
                        ? "password"
                        : ["integer", "number"].includes(field.type)
                          ? "number"
                          : ["url", "email"].includes(field.type)
                            ? field.type
                            : "text"
                    }
                    step={field.type === "integer" ? 1 : "any"}
                    autoComplete={field.secret ? "new-password" : "off"}
                    spellCheck={false}
                    onChange={(e) =>
                      onChange(
                        field.name,
                        e.target.type === "number" && e.target.value !== "" ? e.target.valueAsNumber : e.target.value,
                      )
                    }
                  />
                )}
              </FieldShell>
            );
          })}
        </div>
      )}
      {booleans.map((field) => (
        <label className="check-row" key={field.name}>
          <input
            type="checkbox"
            name={field.name}
            checked={(values[field.name] ?? savedConfig?.[field.name]) === true}
            onChange={(e) => onChange(field.name, e.target.checked)}
          />
          {field.label}
        </label>
      ))}
    </>
  );
}

/** 高级设置折叠区：摘要行列出当前取值，展开后显示可选字段 */
function AdvancedFields({ summary, children }: { summary: string; children: React.ReactNode }) {
  return (
    <details className="channel-advanced group">
      <summary>
        <ChevronDown className="h-4 w-4 shrink-0 -rotate-90 text-faint transition-transform duration-150 group-open:rotate-0" aria-hidden />
        <span className="font-medium text-fg">高级设置</span>
        {summary && <span className="min-w-0 truncate text-2xs text-faint group-open:hidden">{summary}</span>}
      </summary>
      <div className="flex flex-col gap-4 pb-1 pt-3">{children}</div>
    </details>
  );
}

function advancedSummary(schema: PluginField[], values: Record<string, unknown>) {
  return schema
    .filter((f) => !f.secret && f.options?.length)
    .map((f) => {
      const v = String(values[f.name] ?? "");
      return optionLabel(f.name, v || f.options![0]).replace(/（.*）$/, "");
    })
    .join(" · ");
}

type FeishuMode = "new" | "reuse" | "manual";
const feishuDefaultMode = (driver?: ChannelDriver): FeishuMode => (driver?.id === "feishu" && driver.lark_cli?.available ? "new" : "manual");
const FEISHU_CREDENTIAL_LABELS: Record<string, string> = { app_id: "App ID", app_secret: "App Secret" };

/** 手动接入默认 WebSocket / Webhook，也保留 lark_cli 以支持自定义 lark-cli 路径复用 Profile */
function feishuManualSchema(schema: PluginField[], mode: string): PluginField[] {
  const hidden = mode === "lark_cli"
    ? new Set(["app_id", "app_secret", "encrypt_key", "verification_token", "api_base"])
    : new Set(["cli_profile", "cli_bin"]);
  return schema.filter((f) => !hidden.has(f.name)).map((f) => {
    if (mode === "lark_cli" && f.name === "cli_profile") return { ...f, required: true };
    if (mode !== "lark_cli" && FEISHU_CREDENTIAL_LABELS[f.name]) return { ...f, label: FEISHU_CREDENTIAL_LABELS[f.name], required: true };
    return f;
  });
}

const FEISHU_DOMAIN_FIELD: PluginField = { name: "domain", label: "服务区域", type: "string", required: false, options: ["feishu", "lark"] };

type WeChatCreateMode = "home_bridge" | "managed" | "instance" | "manual_mimicwx";

const WECHAT_MIMIC_ONLY = new Set(["base_url", "api_token", "novnc_url", "history_overlap_sec", "poll_interval_sec"]);
const WECHAT_BRIDGE_ONLY = new Set([
  "bridge_token",
  "bound_bridge_id",
  "bound_bridge_host",
  "bridge_public_url",
  "min_reply_delay_sec",
  "max_reply_delay_sec",
  "min_same_chat_gap_sec",
  "max_msgs_per_minute",
  "max_msgs_per_hour",
  "quiet_hours",
]);

function wechatSchemaForMode(schema: PluginField[], mode: string, { hideMode = false, hideDeviceBinding = false } = {}): PluginField[] {
  const isBridge = mode === "home_bridge";
  return schema
    .filter((f) => {
      if (hideMode && f.name === "connection_mode") return false;
      if (isBridge) {
        if (WECHAT_MIMIC_ONLY.has(f.name) || f.name === "bridge_token") return false;
        if (hideDeviceBinding && (f.name === "bound_bridge_id" || f.name === "bound_bridge_host")) return false;
        return true;
      }
      return !WECHAT_BRIDGE_ONLY.has(f.name);
    })
    .map((f) => (!isBridge && f.name === "base_url" ? { ...f, required: true } : f));
}

function shellQuoteUnix(s: string): string {
  return `'${s.replace(/'/g, "'\"'\"'")}'`;
}

function shellQuotePs(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "0.0.0.0";
  } catch {
    return false;
  }
}

function isHostedConsole(): boolean {
  return import.meta.env.VITE_PCA_HOSTED === "1";
}

function resolveBridgeServerUrl(bridge: WeChatBridgeChallenge, clientBase: string): { url: string; ready: boolean } {
  const fromServer = bridge.server_url_is_placeholder ? "" : bridge.server_url.trim().replace(/\/+$/, "");
  if (fromServer && /^https?:\/\//i.test(fromServer) && !isLoopbackUrl(fromServer)) {
    return { url: fromServer, ready: true };
  }
  const cleanClient = clientBase.trim().replace(/\/+$/, "");
  if (cleanClient && /^https?:\/\//i.test(cleanClient) && !isLoopbackUrl(cleanClient)) {
    return { url: cleanClient, ready: true };
  }
  const suggested = (bridge.suggested_server_urls ?? []).find((u) => /^https?:\/\//i.test(u) && !isLoopbackUrl(u));
  if (suggested) {
    return { url: suggested.trim().replace(/\/+$/, ""), ready: true };
  }
  const origin = typeof location !== "undefined" ? location.origin.trim().replace(/\/+$/, "") : "";
  if (origin && !isHostedConsole() && /^https?:\/\//i.test(origin) && !isLoopbackUrl(origin)) {
    return { url: origin, ready: true };
  }
  return { url: "", ready: false };
}

function resolveBridgeCommands(
  bridge: WeChatBridgeChallenge,
  resolvedUrl: string,
): { serverUrl: string; ready: boolean; unix: string; win: string } {
  const cleanUrl = resolvedUrl.trim().replace(/\/+$/, "");
  if (cleanUrl && /^https?:\/\//i.test(cleanUrl)) {
    const unix = `PCA_BRIDGE_TOKEN=${shellQuoteUnix(bridge.token)} python3 scripts/wechat_gui_bridge.py --server ${shellQuoteUnix(cleanUrl)} --account ${shellQuoteUnix(bridge.account_id)} --save`;
    const win = `$env:PCA_BRIDGE_TOKEN=${shellQuotePs(bridge.token)}; python scripts\\wechat_gui_bridge.py --server ${shellQuotePs(cleanUrl)} --account ${shellQuotePs(bridge.account_id)} --save`;
    return { serverUrl: cleanUrl, ready: true, unix, win };
  }
  return { serverUrl: bridge.server_url, ready: false, unix: bridge.command_unix, win: bridge.command_win };
}

function triggerLauncherDownload(launcher: WeChatBridgeLauncher): void {
  let blob: Blob;
  if (launcher.encoding === "base64") {
    const bin = atob(launcher.content);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    blob = new Blob([bytes], { type: launcher.mime || "application/octet-stream" });
  } else {
    blob = new Blob([launcher.content], { type: launcher.mime || "text/plain; charset=utf-8" });
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = launcher.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function detectBridgeNetworkHint(rawUrl: string): { tone: "info" | "warn"; text: string } | null {
  try {
    const host = new URL(rawUrl).hostname.replace(/^\[|\]$/g, "");
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
      const a = Number(ipv4[1]);
      const b = Number(ipv4[2]);
      if (a === 100 && b >= 64 && b <= 127) {
        return {
          tone: "warn",
          text: "网络前提：这是 Tailscale 专网地址，挂微信的电脑需先开启并登录同一个 Tailscale 账号；如果服务端有公网域名，也可点右侧「修改地址」。",
        };
      }
      if (a === 192 && b === 168 || a === 10 || (a === 172 && b >= 16 && b <= 31)) {
        return {
          tone: "warn",
          text: "网络前提：这是局域网地址，请确保挂微信的电脑与服务端连在同一个 Wi-Fi / 路由器下。",
        };
      }
    }
    if (host) {
      return { tone: "info", text: "公网可访问地址：挂微信的电脑连网后双击连接器即可直连。" };
    }
  } catch {
    return null;
  }
  return null;
}

function friendlyPlatformName(raw?: string): string {
  const s = (raw ?? "").toLowerCase();
  if (!s) return "";
  if (s.includes("darwin") || s.includes("mac")) return "Mac";
  if (s.includes("win")) return "Windows";
  if (s.includes("linux")) return "Linux";
  return "";
}

const DESKTOP_RELEASE_URL = "https://github.com/bbfss/Personal-Career-Agent/releases/latest";

function useDesktopWeChatBridge() {
  const p = platform();
  const available = Boolean(p.isDesktop && p.getDesktopWeChatBridgeState && p.startDesktopWeChatBridge);
  const [state, setState] = useState<DesktopWeChatBridgeState | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const cur = platform();
    if (!cur.isDesktop || !cur.getDesktopWeChatBridgeState) return null;
    try {
      const next = await cur.getDesktopWeChatBridgeState();
      setState(next);
      return next;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    if (!available) return;
    let alive = true;
    const cur = platform();
    void cur.getDesktopWeChatBridgeState?.().then((s) => {
      if (alive) setState(s);
    }).catch(() => {});
    const off = cur.onDesktopWeChatBridgeState?.((s) => {
      if (alive) setState(s);
    });
    return () => {
      alive = false;
      off?.();
    };
  }, [available]);

  const start = useCallback(async (req: DesktopWeChatBridgeStartRequest) => {
    const cur = platform();
    if (!cur.startDesktopWeChatBridge) throw new Error("当前环境不支持桌面端内置连接");
    setBusy(true);
    try {
      const next = await cur.startDesktopWeChatBridge(req);
      setState(next);
      return next;
    } finally {
      setBusy(false);
    }
  }, []);

  const stop = useCallback(async (accountId: string) => {
    const cur = platform();
    if (!cur.stopDesktopWeChatBridge) return null;
    setBusy(true);
    try {
      const next = await cur.stopDesktopWeChatBridge(accountId);
      setState(next);
      return next;
    } finally {
      setBusy(false);
    }
  }, []);

  const checkPermission = useCallback(async (prompt = false) => {
    const cur = platform();
    if (!cur.checkDesktopWeChatPermission) return { granted: true, platform: "" };
    const res = await cur.checkDesktopWeChatPermission(prompt);
    await refresh();
    return res;
  }, [refresh]);

  const setAutoLaunch = useCallback(async (enabled: boolean) => {
    const cur = platform();
    if (!cur.setDesktopAutoLaunch) return false;
    const res = await cur.setDesktopAutoLaunch(enabled);
    setState((prev) => (prev ? { ...prev, autoLaunch: res.enabled } : prev));
    return res.enabled;
  }, []);

  return { available, state, busy, refresh, start, stop, checkPermission, setAutoLaunch };
}

function buildDesktopBridgeStartRequest(
  account: ChannelAccount,
  conn: DeviceConn,
  bridge: WeChatBridgeChallenge,
  resolvedDirectUrl: string,
): DesktopWeChatBridgeStartRequest {
  const isLocal = conn.key === "local";
  const isPeer = !isLocal && Boolean(conn.isProxyRoute);
  const directCandidate = (!isLocal && !isPeer)
    ? (conn.client.base().trim().replace(/\/+$/, "") || resolvedDirectUrl.trim().replace(/\/+$/, ""))
    : "";
  return {
    accountId: account.id,
    accountName: account.name,
    deviceKey: conn.key,
    deviceName: conn.name,
    targetKind: isLocal ? "local" : isPeer ? "peer" : "direct",
    ...(!isLocal && !isPeer && directCandidate ? { directUrl: directCandidate } : {}),
    token: bridge.token,
  };
}

function ChannelAgentPicker({
  account,
  conn,
  readOnly,
  compact = false,
}: {
  account: ChannelAccount;
  conn?: DeviceConn;
  readOnly?: boolean;
  compact?: boolean;
}) {
  const device = useDeviceKey();
  const { agents, refresh } = useDeviceAgents(conn?.key ?? device);
  const [saving, setSaving] = useState(false);
  const enabledAgents = useMemo(() => (agents ?? []).filter((a) => a.enabled), [agents]);
  const defaultAgent = useMemo(() => enabledAgents.find((a) => a.default) ?? (agents ?? []).find((a) => a.default), [agents, enabledAgents]);
  const directOwner = useMemo(() => enabledAgents.find((a) => a.channels.includes(account.id)), [enabledAgents, account.id]);
  const typeOwner = useMemo(
    () => (!directOwner ? enabledAgents.find((a) => a.channels.includes(account.channel_type)) : undefined),
    [directOwner, enabledAgents, account.channel_type],
  );
  const currentValue = directOwner?.id ?? "";
  const effectiveOwner = directOwner ?? typeOwner ?? defaultAgent;

  const assign = async (nextAgentId: string) => {
    if (saving || readOnly || !conn?.canOperate || !agents) return;
    setSaving(true);
    try {
      for (const a of agents) {
        if (a.id !== nextAgentId && a.channels.includes(account.id)) {
          await conn.client.patchAgent(a.id, { channels: a.channels.filter((c) => c !== account.id) });
        }
      }
      if (nextAgentId) {
        const target = agents.find((a) => a.id === nextAgentId);
        if (target && !target.channels.includes(account.id)) {
          await conn.client.patchAgent(target.id, { channels: [...target.channels, account.id] });
        }
      }
      await refresh?.();
      toast(nextAgentId ? "已指定负责该微信的 AI 员工" : "已恢复由默认 AI 员工接待", "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setSaving(false);
    }
  };

  if (!enabledAgents.length) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted">
        <span>暂无已启用的 AI 员工，连上微信后新消息会保存在会话列表。</span>
        <a className="text-action" href={href("agents", undefined, device)}>去设置 AI 员工</a>
      </div>
    );
  }

  const fallbackLabel = typeOwner
    ? `跟随渠道默认（${typeOwner.name}）`
    : defaultAgent
      ? `默认员工（${defaultAgent.name}）`
      : "未指定";

  return (
    <div className={cx("flex flex-col gap-1.5", compact && "w-full")}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <Select
            aria-label="负责接待的 AI 员工"
            name="assigned_agent"
            disabled={readOnly || saving}
            value={currentValue}
            onChange={(v) => void assign(v)}
            options={[
              { value: "", label: fallbackLabel, muted: !effectiveOwner },
              ...enabledAgents.map((a: AgentSummary) => ({
                value: a.id,
                label: `${a.name}${a.default ? "（默认）" : ""}`,
              })),
            ]}
          />
        </div>
        {!compact && (
          <a className="text-action shrink-0 text-2xs" href={href("agents", effectiveOwner?.id, device)}>
            编辑员工
          </a>
        )}
      </div>
      {!compact && effectiveOwner && (
        <p className="text-2xs text-faint">
          当前收到该微信消息时，会由「{effectiveOwner.name}」负责接待。
        </p>
      )}
    </div>
  );
}

function AddChannelModal({
  targets,
  initialTargetKey,
  initialDriver,
  onClose,
  onCreated,
  reload,
}: {
  targets: ChannelTarget[];
  initialTargetKey: DeviceKey;
  initialDriver: string;
  onClose: () => void;
  onCreated: (account: ChannelAccount, targetKey: DeviceKey) => void;
  reload: (targetConn?: DeviceConn) => Promise<void>;
}) {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [targetKey, setTargetKey] = useState<DeviceKey>(() =>
    targets.find((t) => t.conn.key === initialTargetKey)?.conn.key ?? targets[0]?.conn.key ?? initialTargetKey,
  );
  const target = targets.find((t) => t.conn.key === targetKey) ?? targets[0];
  const conn = target?.conn;
  const device = conn?.key ?? targetKey;
  const client = conn?.client;
  const drivers = target?.drivers ?? [];
  const existing = target?.accounts ?? [];
  const targetRef = useRef(conn);
  targetRef.current = conn;

  const [driverId, setDriverId] = useState(() =>
    drivers.some((d) => d.id === initialDriver) ? initialDriver : drivers[0]?.id || "",
  );
  const [manual, setManual] = useState(false);
  const [wechatMode, setWechatMode] = useState<WeChatCreateMode>("home_bridge");
  const [replyMode, setReplyMode] = useState<"draft" | "bot" | "human">("draft");
  const [instanceId, setInstanceId] = useState("");
  const [name, setName] = useState("");
  const [accountId, setAccountId] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [config, setConfig] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [feishuMode, setFeishuMode] = useState<FeishuMode>(() => feishuDefaultMode(drivers.find((d) => d.id === (drivers.some((x) => x.id === initialDriver) ? initialDriver : drivers[0]?.id))));
  const [feishuProfile, setFeishuProfile] = useState("");
  const [confirmShared, setConfirmShared] = useState(false);

  const pickTarget = (nextKey: DeviceKey) => {
    if (nextKey === targetKey) return;
    setTargetKey(nextKey);
    const nextTarget = targets.find((t) => t.conn.key === nextKey);
    const nextDrivers = nextTarget?.drivers ?? [];
    const nextDriverId = nextDrivers.some((d) => d.id === driverId) ? driverId : nextDrivers[0]?.id || "";
    setDriverId(nextDriverId);
    setManual(false);
    setWechatMode("home_bridge");
    setInstanceId("");
    setConfig({});
    setError("");
    setFeishuMode(feishuDefaultMode(nextDrivers.find((d) => d.id === nextDriverId)));
    setFeishuProfile("");
    setConfirmShared(false);
  };

  const driver = drivers.find((d) => d.id === driverId) ?? drivers[0];
  const isWechat = driver?.id === "wechat-channel";
  const supportsHomeBridge = isWechat && Boolean(driver.home_bridge?.supported);
  const instances = driver?.configured_instances ?? [];
  const instance = instanceId ? instances.find((item) => item.id === instanceId) : instances.length === 1 ? instances[0] : undefined;

  const homeBridgeCreate = supportsHomeBridge && wechatMode === "home_bridge";
  const managedInstall = supportsHomeBridge
    ? wechatMode === "managed" && !!driver?.can_install
    : isWechat && !manual && !!driver?.can_install;
  const useConfiguredInstance = supportsHomeBridge
    ? wechatMode === "instance"
    : isWechat && !manual && !driver?.can_install;
  const automatic = isWechat && (supportsHomeBridge ? wechatMode !== "manual_mimicwx" : !manual);

  const feishu = driver?.id === "feishu";
  const larkCli = feishu && driver.lark_cli?.available ? driver.lark_cli : undefined;
  const quickFeishu = !!larkCli && feishuMode !== "manual";
  const scanFeishu = quickFeishu && feishuMode === "new";
  const reuseProfile = quickFeishu && feishuMode === "reuse" ? larkCli.profiles.find((p) => p.name === feishuProfile) : undefined;
  const needsConfirm = reuseProfile?.in_use === "external";
  const manualFeishuMode = feishu && !quickFeishu ? String(config.connection_mode || "websocket") : "";
  const schema = driver
    ? feishu
      ? feishuManualSchema(driver.config_schema, manualFeishuMode)
      : isWechat && supportsHomeBridge
        ? wechatSchemaForMode(driver.config_schema, homeBridgeCreate ? "home_bridge" : "mimicwx", {
          hideMode: true,
          hideDeviceBinding: homeBridgeCreate,
        })
        : driver.config_schema
    : [];
  const required = schema.filter((f) => f.required);
  const optional = schema.filter((f) => !f.required && !(homeBridgeCreate && f.name === "default_reply_mode"));
  const instanceReady = !useConfiguredInstance || !!instance;
  const canCreate = instanceReady && (!quickFeishu || scanFeishu || !!reuseProfile);
  const alwaysEnabled = managedInstall || scanFeishu || homeBridgeCreate;

  const pick = (id: string) => {
    if (id === driverId) return;
    setDriverId(id);
    setManual(false);
    setWechatMode("home_bridge");
    setReplyMode("draft");
    setInstanceId("");
    setConfig({});
    setError("");
    setFeishuMode(feishuDefaultMode(drivers.find((d) => d.id === id)));
    setFeishuProfile("");
    setConfirmShared(false);
  };

  const chooseFeishu = (mode: FeishuMode, profile = "") => {
    setFeishuMode(mode);
    setFeishuProfile(profile);
    setConfirmShared(false);
    setError("");
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !driver || !conn?.canOperate || !client || !canCreate || (needsConfirm && !confirmShared)) return;
    const submitConn = conn;
    const submitGen = conn.generation;
    const stillValid = () => targetRef.current === submitConn && submitConn.generation === submitGen;
    if (!name.trim()) return setError("请输入账号名称");
    setBusy(true);
    setError("");
    const allowedKeys = new Set(schema.map((f) => f.name));
    const filteredConfig = feishu || (isWechat && supportsHomeBridge)
      ? Object.fromEntries(Object.entries(config).filter(([k]) => allowedKeys.has(k)))
      : config;
    const body: ChannelAccountCreate = scanFeishu
      ? { driver: driver.id, name: name.trim(), enabled: true, cli_setup: "new",
          config: { connection_mode: "lark_cli", ...(config.domain ? { domain: config.domain } : {}) } }
      : reuseProfile
        ? { driver: driver.id, name: name.trim(), enabled, config: { connection_mode: "lark_cli", cli_profile: reuseProfile.name } }
        : homeBridgeCreate
          ? {
            driver: driver.id,
            name: name.trim(),
            enabled: true,
            id: accountId.trim() || undefined,
            config: { ...filteredConfig, connection_mode: "home_bridge", default_reply_mode: replyMode },
          }
          : {
            driver: driver.id,
            name: name.trim(),
            enabled: managedInstall || enabled,
            ...(managedInstall ? { managed_instance: true }
              : useConfiguredInstance ? { configured_instance: instance?.id }
                : {
                  id: accountId.trim() || undefined,
                  config: isWechat && supportsHomeBridge ? { ...filteredConfig, connection_mode: "mimicwx" } : filteredConfig,
                }),
          };
    try {
      const created = await client.createChannel(body);
      await reload(submitConn);
      if (!mounted.current || !stillValid()) return;
      onCreated(created, submitConn.key);
      toast("渠道账号已添加", "ok");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const setField = (k: string, v: unknown) => setConfig((prev) => ({ ...prev, [k]: v }));

  return (
    <Modal open onClose={() => !busy && onClose()} title="添加渠道账号" width={560}>
      {!drivers.length ? (
        <p className="text-muted">暂无可添加的外部渠道驱动。</p>
      ) : (
        <form onSubmit={submit} className="flex flex-col gap-4">
          <ServerTargetField
            targets={targets.map((t) => t.conn)}
            value={device}
            onChange={pickTarget}
            disabled={busy}
          />
          <div role="radiogroup" aria-label="平台" className={cx("grid gap-2", drivers.length > 1 && "grid-cols-2", drivers.length > 2 && "sm:grid-cols-3")}>
            {drivers.map((d) => {
              const on = d.id === driverId;
              return (
                <button
                  key={d.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  disabled={busy}
                  className={cx("kind-option min-h-11", on && "kind-option-on")}
                  onClick={() => pick(d.id)}
                >
                  <ChannelMark id={d.id} type={d.channel_type} icon={d.icon} size={26} />
                  <span className="min-w-0 flex-1 truncate font-medium">{d.name}</span>
                  <span className={cx("choice-radio", on && "choice-radio-on")} aria-hidden />
                </button>
              );
            })}
          </div>

          <div key={driverId} className="anim-in flex flex-col gap-4">
            {supportsHomeBridge && (
              <div role="radiogroup" aria-label="微信连接方式" className="flex flex-col gap-2">
                <button type="button" role="radio" aria-checked={wechatMode === "home_bridge"} disabled={busy}
                  className={cx("kind-option min-h-11", wechatMode === "home_bridge" && "kind-option-on")}
                  onClick={() => { setWechatMode("home_bridge"); setError(""); }}>
                  <Laptop className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                  <span className="flex min-w-0 flex-1 flex-col text-left">
                    <span className="font-medium">连接我电脑上的微信（推荐 · 不易封号）</span>
                    <span className="text-2xs text-faint">使用你平时挂微信的 Mac 或 Windows 电脑，模拟真人操作，大幅降低封号风险</span>
                  </span>
                  <span className={cx("choice-radio", wechatMode === "home_bridge" && "choice-radio-on")} aria-hidden />
                </button>
                {driver?.can_install && (
                  <button type="button" role="radio" aria-checked={wechatMode === "managed"} disabled={busy}
                    className={cx("kind-option min-h-11", wechatMode === "managed" && "kind-option-on")}
                    onClick={() => { setWechatMode("managed"); setError(""); }}>
                    <Server className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                    <span className="flex min-w-0 flex-1 flex-col text-left">
                      <span className="font-medium">云端自动安装微信（风险较高）</span>
                      <span className="text-2xs text-faint">在服务器内运行独立微信容器，机房 IP 较容易触发风控</span>
                    </span>
                    <span className={cx("choice-radio", wechatMode === "managed" && "choice-radio-on")} aria-hidden />
                  </button>
                )}
                {!driver?.can_install && instances.length > 0 && (
                  <button type="button" role="radio" aria-checked={wechatMode === "instance"} disabled={busy}
                    className={cx("kind-option min-h-11", wechatMode === "instance" && "kind-option-on")}
                    onClick={() => { setWechatMode("instance"); setError(""); }}>
                    <Server className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                    <span className="min-w-0 flex-1 text-left font-medium">预配置云端微信实例</span>
                    <span className={cx("choice-radio", wechatMode === "instance" && "choice-radio-on")} aria-hidden />
                  </button>
                )}
                <button type="button" role="radio" aria-checked={wechatMode === "manual_mimicwx"} disabled={busy}
                  className={cx("kind-option min-h-11", wechatMode === "manual_mimicwx" && "kind-option-on")}
                  onClick={() => { setWechatMode("manual_mimicwx"); setError(""); }}>
                  <Plug className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                  <span className="min-w-0 flex-1 text-left font-medium">连接已有的云端微信服务（高级）</span>
                  <span className={cx("choice-radio", wechatMode === "manual_mimicwx" && "choice-radio-on")} aria-hidden />
                </button>
              </div>
            )}

            {instanceReady && <FieldShell label="账号名称" required>
              <input
                name="name"
                data-autofocus
                required
                autoComplete="off"
                className="input"
                placeholder={homeBridgeCreate ? "如：我的主微信号" : driver ? `如：${driver.name}-售后咨询` : ""}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </FieldShell>}
            {homeBridgeCreate && (
              <FieldShell label="新消息默认回复方式" note="连上后随时可改，先审核最稳妥">
                <Select
                  name="default_reply_mode"
                  aria-label="新消息默认回复方式"
                  disabled={busy}
                  value={replyMode}
                  onChange={(v) => setReplyMode(v as "draft" | "bot" | "human")}
                  options={[
                    { value: "draft", label: optionLabel("default_reply_mode", "draft") },
                    { value: "bot", label: optionLabel("default_reply_mode", "bot") },
                    { value: "human", label: optionLabel("default_reply_mode", "human") },
                  ]}
                />
              </FieldShell>
            )}
            {useConfiguredInstance && (instances.length ? (
              <FieldShell label="微信实例">
                {instances.length === 1 && instance ? <span className="text-sm">{instance.name}</span> : (
                  <Select
                    aria-label="微信实例"
                    value={instance?.id ?? ""}
                    onChange={setInstanceId}
                    options={[
                      ...(!instance ? [{ value: "", label: "请选择微信实例", muted: true }] : []),
                      ...instances.map((item) => ({ value: item.id, label: item.name })),
                    ]}
                  />
                )}
              </FieldShell>
            ) : <div className="flex flex-col items-start gap-2">
              <p className="text-muted">这台设备尚未准备好微信自动安装，也没有可选的现有实例。</p>
              {existing.filter((item) => item.driver === driverId).map((item) =>
                <a key={item.id} className="text-action" href={href("channels", item.id, device)} onClick={onClose}>打开 {item.name}</a>)}
            </div>)}
            {isWechat && !supportsHomeBridge && !managedInstall && <button type="button" className="text-action self-start" disabled={busy}
              onClick={() => { setManual(!manual); setError(""); }}>{manual ? "使用预配置实例" : "手动配置实例"}</button>}

            {feishu && !larkCli && <p className="text-2xs text-muted">这台设备未安装 lark-cli</p>}
            {quickFeishu && <>
              <div role="radiogroup" aria-label="接入方式" className="flex flex-col gap-2">
                <button type="button" role="radio" aria-checked={feishuMode === "new"} disabled={busy}
                  className={cx("kind-option min-h-11", feishuMode === "new" && "kind-option-on")} onClick={() => chooseFeishu("new")}>
                  <QrCode className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                  <span className="min-w-0 flex-1 font-medium">扫码创建</span>
                  <span className={cx("choice-radio", feishuMode === "new" && "choice-radio-on")} aria-hidden />
                </button>
                {larkCli.profiles.map((p) => {
                  const on = feishuMode === "reuse" && feishuProfile === p.name;
                  const taken = p.in_use === "account";
                  const marker = p.in_use === "external" ? "使用中"
                    : taken ? `已用于「${p.bound_account?.name || p.bound_account?.id || "其他账号"}」` : "";
                  return (
                    <button key={p.name} type="button" role="radio" aria-checked={on} disabled={busy || taken}
                      className={cx("kind-option min-h-11 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-panel", on && "kind-option-on")}
                      onClick={() => chooseFeishu("reuse", p.name)}>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate font-medium" translate="no">{p.name}</span>
                        <span className="truncate font-mono text-2xs text-faint" translate="no">{p.app_id}</span>
                      </span>
                      {marker && <span className="shrink-0 text-2xs text-muted">{marker}</span>}
                      <span className={cx("choice-radio", on && "choice-radio-on")} aria-hidden />
                    </button>
                  );
                })}
              </div>
              {needsConfirm && <>
                <div role="alert" className="channel-alert">该应用的消息已由本机其他程序接收，两边会同时收到并回复</div>
                <label className="check-row">
                  <input type="checkbox" name="confirm_shared" required checked={confirmShared} onChange={(e) => setConfirmShared(e.target.checked)} />
                  仍然使用
                </label>
              </>}
              {scanFeishu && <AdvancedFields summary={advancedSummary([FEISHU_DOMAIN_FIELD], config)}>
                <div className="grid gap-4 sm:grid-cols-2">
                  <FieldShell label="服务区域">
                    <Select name="domain" aria-label="服务区域" value={String(config.domain || "feishu")} onChange={(v) => setField("domain", v)}
                      options={FEISHU_DOMAIN_FIELD.options!.map((o) => ({ value: o, label: optionLabel("domain", o) }))} />
                  </FieldShell>
                </div>
              </AdvancedFields>}
            </>}
            {larkCli && <button type="button" className="text-action self-start" disabled={busy}
              onClick={() => chooseFeishu(feishuMode === "manual" ? "new" : "manual")}>{feishuMode === "manual" ? "返回快捷接入" : "手动配置"}</button>}

            {!automatic && !quickFeishu && required.length > 0 && (
              <fieldset className="channel-fieldset">
                <legend>凭据</legend>
                <ChannelSchemaFields schema={required} values={config} onChange={setField} />
              </fieldset>
            )}

            {((!automatic && !quickFeishu) || homeBridgeCreate) && <AdvancedFields summary={advancedSummary(optional, config)}>
              <div className="grid gap-4 sm:grid-cols-2">
                <FieldShell label="账号 ID">
                  <input
                    name="id"
                    autoComplete="off"
                    spellCheck={false}
                    className="input font-mono"
                    placeholder="留空自动生成"
                    value={accountId}
                    onChange={(e) => setAccountId(e.target.value)}
                  />
                </FieldShell>
              </div>
              {optional.length > 0 && <ChannelSchemaFields schema={optional} values={config} onChange={setField} />}
            </AdvancedFields>}
          </div>

          {error && <p className="text-danger" role="alert">{error}</p>}
          <div className="-mx-4 -mb-1 flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 pt-3 pb-1">
            {instanceReady && !alwaysEnabled && <label className="check-row">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              创建后立即启用
            </label>}
            <div className="ml-auto flex gap-2">
              <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>取消</button>
              <button className="btn-primary" disabled={busy || !canCreate || (needsConfirm && !confirmShared)}>
                {busy && <Spinner />}{managedInstall ? "安装并扫码登录" : homeBridgeCreate ? "创建并开始连接" : scanFeishu ? "创建并扫码" : "添加账号"}
              </button>
            </div>
          </div>
        </form>
      )}
    </Modal>
  );
}

function ChannelAccountDetail({
  account,
  driver,
  targetConn,
  reload,
  showLogin,
  onLoginChange,
  onClose,
}: {
  account: ChannelAccount;
  driver?: ChannelDriver;
  targetConn?: DeviceConn;
  reload: () => Promise<void>;
  showLogin: boolean;
  onLoginChange: (open: boolean) => void;
  onClose: () => void;
}) {
  const scope = useScope();
  const conn = targetConn ?? scope.conn;
  const client = targetConn?.client ?? scope.client;
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const multiServer = useConnections().filter((c) => c.enabled && c.status.phase === "online").length > 1;
  const readOnly = !conn?.canOperate;
  const [name, setName] = useState(account.name);
  const [fields, setFields] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [testingSend, setTestingSend] = useState(false);
  const [remove, setRemove] = useState(false);
  const [error, setError] = useState("");

  const feishu = account.channel_type === "feishu";
  const wechat = account.channel_type === "wechat";
  const wechatHomeBridge = isWeChatHomeBridge(account);
  const effectiveMode = String(fields.connection_mode ?? account.config.connection_mode ?? (wechat ? "mimicwx" : "websocket"));
  const larkCliMode = feishu && effectiveMode === "lark_cli";
  const ownedProfile = feishu && account.config.cli_profile_owned === true;
  const pendingOwnedFeishu = ownedProfile && !account.config.cli_app_id;
  const hidden = !feishu ? []
    : larkCliMode ? ["app_id", "app_secret", "encrypt_key", "verification_token", "cli_profile", ...(ownedProfile ? ["connection_mode"] : [])]
    : ["cli_profile", "cli_bin"];
  const schema = wechat
    ? wechatSchemaForMode(account.config_schema, effectiveMode, { hideMode: Boolean(account.managed_instance) })
    : account.config_schema.filter((f) => !hidden.includes(f.name));
  const primaryFieldNames = new Set(
    wechat && effectiveMode === "home_bridge"
      ? ["connection_mode", "default_reply_mode", "allow_groups"]
      : wechat
        ? ["connection_mode", "default_reply_mode"]
        : [],
  );
  const pacingFieldNames = new Set(wechat && effectiveMode === "home_bridge"
    ? ["min_reply_delay_sec", "max_reply_delay_sec", "min_same_chat_gap_sec", "max_msgs_per_minute", "max_msgs_per_hour", "quiet_hours"]
    : []);
  const requiredFields = schema.filter((f) => f.required || primaryFieldNames.has(f.name));
  const pacingFields = schema.filter((f) => pacingFieldNames.has(f.name));
  const optionalFields = schema.filter((f) => !f.required && !primaryFieldNames.has(f.name) && !pacingFieldNames.has(f.name));
  const savedProfile = String(account.config.cli_profile ?? "");
  const currentProfile = String(fields.cli_profile ?? savedProfile);
  const customCliBin = Boolean(String(fields.cli_bin ?? account.config.cli_bin ?? "").trim());
  const cliProfiles = driver?.lark_cli?.profiles ?? [];
  const freeTextProfile = customCliBin || (!driver?.lark_cli?.available && cliProfiles.length === 0);
  const profileOptions = [
    ...(!currentProfile ? [{ value: "", label: "请选择", muted: true }] : []),
    ...cliProfiles.map((p) => ({ value: p.name, label: p.in_use === "external" ? `${p.name}（使用中）` : p.name,
      disabled: p.in_use === "account" && p.bound_account?.id !== account.id })),
    ...(currentProfile && !cliProfiles.some((p) => p.name === currentProfile) ? [{ value: currentProfile, label: `${currentProfile}（未找到）` }] : []),
  ];
  const dirty = name.trim() !== account.name || Object.keys(fields).length > 0;
  const hasModeField = account.config_schema.some((f) => f.name === "connection_mode");
  const mode = String(account.config.connection_mode ?? "");
  const webhookUrl = account.webhook_path && (!hasModeField || mode === "webhook")
    ? `${client.base() || location.origin}${account.webhook_path}`
    : "";
  const summary = accessSummary(account);
  const bridgeStatus = account.bridge_status;
  const desktopBridge = useDesktopWeChatBridge();
  const desktopPerm = useDesktopPermissionGuide();
  const desktopEntry = desktopBridge.state?.bridges.find((b) => b.accountId === account.id);
  const desktopSupported = Boolean(desktopBridge.available && desktopBridge.state?.supported);
  const desktopHostedHere = Boolean(desktopEntry?.running);
  const detailPermGuide = desktopPerm.guide ?? desktopBridge.state?.permissionGuide ?? null;
  const showDetailPermWarning = Boolean(
    desktopSupported && detailPermGuide && (!detailPermGuide.ready || detailPermGuide.needsRestart),
  );

  const runBridgeControl = async (action: "unbind_bridge" | "rotate_token") => {
    if (actionBusy || readOnly || !account.enabled) return;
    setActionBusy(true);
    try {
      if (desktopHostedHere) {
        await desktopBridge.stop(account.id).catch(() => {});
      }
      await client.channelLoginAction(account.id, action);
      await reload();
      if (action === "unbind_bridge") {
        toast("已解除当前电脑绑定，可在新电脑连接接管该微信", "ok");
      } else {
        toast(desktopSupported ? "已重置连接密钥，请重新点击一键连接本机微信" : "已重置连接密钥，请重新下载一键连接器运行", "ok");
        onLoginChange(true);
      }
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setActionBusy(false);
    }
  };

  const stopDesktopHere = async () => {
    if (actionBusy || desktopBridge.busy) return;
    setActionBusy(true);
    try {
      await desktopBridge.stop(account.id);
      await reload();
      toast("已停止当前桌面端的本机微信连接", "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setActionBusy(false);
    }
  };

  const sendTestMessage = async () => {
    if (testingSend || readOnly || !account.enabled) return;
    setTestingSend(true);
    try {
      const res = await client.wechatBridgeTest(account.id);
      await reload();
      toast(`测试消息已发到「${res.chat_name}」，请在电脑微信查看`, "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setTestingSend(false);
    }
  };

  const runAction = async (action: "enable" | "disable" | "reconnect" | "login" | "logout") => {
    if (actionBusy || readOnly) return;
    setActionBusy(true);
    try {
      if (action === "enable") await client.enableChannel(account.id);
      if (action === "disable") {
        if (desktopHostedHere) await desktopBridge.stop(account.id).catch(() => {});
        await client.disableChannel(account.id);
      }
      if (action === "reconnect") {
        await client.reconnectChannel(account.id);
        toast("已重新连接", "ok");
      }
      if (action === "login") {
        await client.loginChannel(account.id);
        onLoginChange(true);
      }
      if (action === "logout") {
        await client.logoutChannel(account.id);
        toast("已退出登录", "ok");
      }
      await reload();
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setActionBusy(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !dirty || readOnly) return;
    if (!name.trim()) return setError("账号名称不能为空");
    setBusy(true);
    setError("");
    try {
      const patch: { name?: string; config?: Record<string, unknown> } = {};
      if (name.trim() !== account.name) patch.name = name.trim();
      if (Object.keys(fields).length > 0) patch.config = fields;
      await client.patchChannel(account.id, patch);
      setFields({});
      await reload();
      toast("渠道配置已保存", "ok");
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    setName(account.name);
    setFields({});
    setError("");
  };

  const copyWebhook = async () => {
    try {
      await navigator.clipboard.writeText(webhookUrl);
      toast("已复制回调地址", "ok");
    } catch {
      toast("复制失败", "error");
    }
  };

  const setField = (k: string, v: unknown) => setFields((prev) => ({ ...prev, [k]: v }));

  const requestClose = useCallback(() => {
    if (dirty && !window.confirm("当前渠道设置还有未保存的更改，确认关闭？")) return;
    onClose();
  }, [dirty, onClose]);

  const closeRef = useRef(requestClose);
  closeRef.current = requestClose;
  useEffect(() => {
    const panel = dialogRef.current;
    if (!panel) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!panel.contains(previous)) panel.focus({ preventScroll: true });
    const handleKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.key !== "Escape" || event.defaultPrevented) return;
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (dialogs[dialogs.length - 1] !== panel) return;
      if (document.activeElement?.closest('[role="menu"], [role="listbox"]')) return;
      event.preventDefault();
      closeRef.current();
    };
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("keydown", handleKey);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  return (
    <>
      {createPortal(
        <div
          className="dialog-overlay"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) requestClose();
          }}
        >
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            data-channel-detail-modal="true"
            tabIndex={-1}
            className="anim-in flex max-h-[min(86vh,780px)] w-full max-w-[740px] flex-col overflow-hidden rounded-2xl border border-line/80 bg-panel text-fg shadow-[0_24px_64px_-20px_rgb(0_0_0/0.28)] outline-none dark:shadow-[0_28px_72px_-16px_rgb(0_0_0/0.72)]"
          >
            <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2.5 border-b border-line px-5 py-3.5">
              <ChannelMark id={account.driver} type={account.channel_type} icon={account.icon || driver?.icon} size={36} muted={!account.enabled} />
              <div className="min-w-0 flex-1">
                <h2 id={titleId} className="break-words text-[16px] font-semibold leading-6 tracking-tight">{account.name}</h2>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted">
                  <span>{account.driver_name}</span>
                  <span className="font-mono text-faint" translate="no">{account.id}</span>
                  {multiServer && conn && <><span className="text-line" aria-hidden>|</span><DeviceBadge name={conn.name} platform={conn.platform} /></>}
                  <span className="text-line" aria-hidden>|</span>
                  <ChannelStatusBadge status={account.status} />
                  {summary && !account.builtin && <span className="font-mono text-faint" translate="no">{summary}</span>}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {account.builtin ? (
                  <span className="text-2xs text-faint">内置常驻</span>
                ) : readOnly ? (
                  <ReadOnlyBadge />
                ) : (
                  <>
                    {account.capabilities.qr_login && account.enabled && (
                      <button type="button" className="btn-outline" disabled={actionBusy} onClick={() => runAction("login")}>
                        {wechatHomeBridge ? <Laptop className="h-3.5 w-3.5" /> : <QrCode className="h-3.5 w-3.5" />}
                        {wechatHomeBridge ? "连接电脑" : "扫码登录"}
                      </button>
                    )}
                    {!account.managed_instance && !ownedProfile && !wechatHomeBridge && (account.status === "connected" || account.status === "qr_pending") && account.capabilities.qr_login && (
                      <button type="button" className="btn-outline" disabled={actionBusy} onClick={() => runAction("logout")}>
                        <LogOut className="h-3.5 w-3.5" />
                        退出登录
                      </button>
                    )}
                    {!wechatHomeBridge && (
                      <button type="button" className="btn-outline" disabled={actionBusy || !account.enabled} onClick={() => runAction("reconnect")}>
                        <RefreshCw className={cx("h-3.5 w-3.5", actionBusy && "animate-spin")} />
                        重连
                      </button>
                    )}
                    <ChannelStateButton account={account} disabled={actionBusy}
                      onClick={() => void runAction(account.enabled ? "disable" : "enable")} />
                  </>
                )}
                <button type="button" className="icon-btn ml-0.5 h-8 w-8 shrink-0" onClick={requestClose} aria-label="关闭渠道设置" title="关闭 (Esc)">
                  <X className="h-4 w-4" />
                </button>
              </div>
            </header>

            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5">
              <div className="settings-form flex flex-col gap-5">
                {account.error && <div className="channel-alert" role="alert">{account.error}</div>}

          {wechatHomeBridge && (
            <div className="rounded-lg border border-line bg-sunken p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-start gap-2.5">
                  <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-ok" aria-hidden />
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-fg">
                      本机微信连接（防风控模式）
                    </div>
                    <p className="mt-0.5 text-2xs text-muted">
                      由你绑定的常用电脑运行官方微信收发消息；发送频率、模拟真人延迟和夜间免打扰全部在这里统一控制。
                    </p>
                  </div>
                </div>
                {!readOnly && account.enabled && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" className="btn-primary" disabled={actionBusy} onClick={() => runAction("login")}>
                      {desktopSupported ? <Laptop className="h-3.5 w-3.5" /> : <Download className="h-3.5 w-3.5" />}
                      {desktopHostedHere
                        ? "管理本机连接"
                        : desktopSupported
                          ? (bridgeStatus?.connected ? "切换到这台电脑" : "一键连接这台电脑的微信")
                          : (bridgeStatus?.connected ? "切换电脑 / 下载连接器" : "下载一键连接器")}
                    </button>
                    {desktopHostedHere && (
                      <button type="button" className="btn-outline" disabled={actionBusy || desktopBridge.busy} onClick={() => void stopDesktopHere()}>
                        停止本机连接
                      </button>
                    )}
                    {bridgeStatus?.connected && bridgeStatus.wechat_status === "logged_in" && (
                      <button type="button" className="btn-outline" disabled={testingSend || actionBusy} onClick={() => void sendTestMessage()}>
                        {testingSend ? <Spinner /> : <Send className="h-3.5 w-3.5" />}
                        发测试消息
                      </button>
                    )}
                    {(bridgeStatus?.bound_bridge_id || account.config.bound_bridge_id) ? (
                      <button type="button" className="btn-outline" disabled={actionBusy} onClick={() => void runBridgeControl("unbind_bridge")}>
                        <Unlink className="h-3.5 w-3.5" />
                        解除当前电脑绑定
                      </button>
                    ) : null}
                    <button type="button" className="btn-outline" disabled={actionBusy} onClick={() => void runBridgeControl("rotate_token")}>
                      <RotateCcw className="h-3.5 w-3.5" />
                      重置连接密钥
                    </button>
                  </div>
                )}
              </div>
              {showDetailPermWarning && detailPermGuide && (
                <div className="mt-3">
                  <DesktopPermissionPanel
                    compact
                    guide={detailPermGuide}
                    busyAction={desktopPerm.busyAction}
                    onRefresh={async (force) => {
                      await desktopPerm.refresh(force);
                      await desktopBridge.refresh();
                    }}
                    onOpenHelper={desktopPerm.openHelper}
                    onOpenSettings={desktopPerm.openSettings}
                    onRevealApp={desktopPerm.revealApp}
                    onStartDragApp={desktopPerm.startDragApp}
                    onRelaunch={desktopPerm.relaunchApp}
                    onOpenFullModal={openPermissionOnboardingModal}
                  />
                </div>
              )}
              <dl className="mt-3 grid gap-2 border-t border-line pt-3 text-2xs sm:grid-cols-3">
                <div>
                  <dt className="text-faint">已绑定电脑</dt>
                  <dd className="mt-0.5 text-fg" title={bridgeStatus?.bound_bridge_id || String(account.config.bound_bridge_id || "")}>
                    {bridgeStatus?.bound_bridge_host || String(account.config.bound_bridge_host || "首次连接后自动锁定")}
                  </dd>
                  {desktopHostedHere ? (
                    <dd className="text-[11px] text-ok">由当前桌面端托盘常驻运行</dd>
                  ) : bridgeStatus?.connected && friendlyPlatformName(bridgeStatus.platform) ? (
                    <dd className="text-[11px] text-faint">
                      {friendlyPlatformName(bridgeStatus.platform)} 电脑
                    </dd>
                  ) : null}
                </div>
                <div>
                  <dt className="text-faint">电脑与微信状态</dt>
                  <dd className="mt-0.5 text-fg">
                    {bridgeStatus?.connected ? (
                      <>
                        <span>{bridgeStatus.host}</span>
                        {" · "}
                        {bridgeStatus.wechat_status === "logged_in"
                          ? `微信已登录${bridgeStatus.wechat_account ? `（${bridgeStatus.wechat_account}）` : ""}${bridgeStatus.wechat_version ? ` · v${bridgeStatus.wechat_version}` : ""}`
                          : bridgeStatus.wechat_status === "waiting_login"
                            ? `等待在电脑扫码登录微信${bridgeStatus.wechat_version ? `（v${bridgeStatus.wechat_version}）` : ""}`
                            : "未打开桌面微信"}
                      </>
                    ) : "未连接"}
                  </dd>
                  <dd className="text-[11px] text-faint">
                    {desktopHostedHere
                      ? "关闭主窗口会自动最小化到托盘，微信继续在线"
                      : bridgeStatus?.connected
                        ? "运行期间请保持连接器窗口最小化，勿关闭"
                        : desktopSupported
                          ? "点击上方按钮一键直连，免装 Python、免开终端"
                          : "请点击上方按钮下载并运行连接器"}
                  </dd>
                </div>
                <div>
                  <dt className="text-faint">发送节奏监控</dt>
                  <dd className="mt-0.5 font-mono tabular-nums text-fg">
                    近 1 分 {bridgeStatus?.msgs_last_minute ?? 0}/{bridgeStatus?.max_msgs_per_minute ?? Number(account.config.max_msgs_per_minute ?? 8)}
                    {" · "}
                    近 1 时 {bridgeStatus?.msgs_last_hour ?? 0}/{bridgeStatus?.max_msgs_per_hour ?? Number(account.config.max_msgs_per_hour ?? 60)}
                  </dd>
                  <dd className="text-[11px] text-faint">
                    {bridgeStatus?.quiet_hours
                      ? `免打扰 ${bridgeStatus.quiet_hours}${bridgeStatus.in_quiet_hours ? "（生效中）" : ""}`
                      : "未设置夜间免打扰"}
                  </dd>
                </div>
              </dl>
            </div>
          )}

          {webhookUrl && (
            <div className="channel-copybar">
              <span className="shrink-0 text-2xs text-faint">回调地址</span>
              <code className="min-w-0 flex-1 truncate text-[12px]" title={webhookUrl}>{webhookUrl}</code>
              <button type="button" className="icon-btn h-7 w-7 shrink-0" onClick={copyWebhook} aria-label="复制回调地址" title="复制">
                <Copy className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

        {!account.builtin && (
          <section>
            <form className="flex flex-col gap-6" onSubmit={submit}>
              <fieldset className="channel-fieldset">
                <legend>基本信息</legend>
                <FieldShell label="账号名称" required>
                  <input className="input" name="name" required value={name} onChange={(e) => setName(e.target.value)} />
                </FieldShell>
              </fieldset>
              {(requiredFields.length > 0 || larkCliMode || wechat) && (
                <fieldset className="channel-fieldset">
                  <legend>{wechat ? "AI 接待与防误回设置" : "凭据"}</legend>
                  {wechat && (
                    <div className="block min-w-0">
                      <span className="mb-1.5 flex items-baseline gap-1.5 text-[13px]">
                        <span className="font-medium text-muted">负责接待的 AI 员工</span>
                        <span className="truncate text-2xs text-faint">修改后立即生效</span>
                      </span>
                      <ChannelAgentPicker account={account} conn={conn} readOnly={readOnly} />
                    </div>
                  )}
                  {larkCliMode && <FieldShell label="lark-cli Profile" required={!ownedProfile}>
                    {ownedProfile ? <span className="font-mono text-sm" translate="no">{savedProfile}</span> : freeTextProfile ? (
                      <input className="input font-mono" name="cli_profile" required autoComplete="off" spellCheck={false}
                        value={currentProfile} onChange={(e) => setField("cli_profile", e.target.value)} />
                    ) : (
                      <Select name="cli_profile" aria-label="lark-cli Profile" required value={currentProfile}
                        onChange={(v) => setField("cli_profile", v)} options={profileOptions} />
                    )}
                  </FieldShell>}
                  {requiredFields.length > 0 && <ChannelSchemaFields schema={requiredFields} savedConfig={account.config} values={fields} onChange={setField} />}
                </fieldset>
              )}
              {pacingFields.length > 0 && (
                <fieldset className="channel-fieldset">
                  <legend>防风控发送节奏</legend>
                  <ChannelSchemaFields schema={pacingFields} savedConfig={account.config} values={fields} onChange={setField} />
                </fieldset>
              )}
              {optionalFields.length > 0 && (
                <AdvancedFields summary={advancedSummary(optionalFields, { ...account.config, ...fields })}>
                  <ChannelSchemaFields schema={optionalFields} savedConfig={account.config} values={fields} onChange={setField} />
                </AdvancedFields>
              )}
              {error && <p className="text-danger" role="alert">{error}</p>}
              <div className="flex items-center gap-2">
                <button className="btn-primary" disabled={readOnly || busy || !dirty}>
                  {busy && <Spinner />}
                  保存
                </button>
                {dirty && !busy && <button type="button" className="btn-ghost" onClick={reset}>放弃更改</button>}
              </div>
            </form>
          </section>
        )}

        {!account.builtin && !readOnly && (
          <section className="flex-row flex-wrap items-center justify-between gap-3">
            <h2>删除账号</h2>
            <button type="button" className="btn-outline text-danger" onClick={() => setRemove(true)}>删除账号</button>
          </section>
        )}
              </div>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {showLogin && conn?.canOperate && <ChannelLoginModal key={conn.generation} account={account} conn={conn} close={() => onLoginChange(false)} reload={reload}
        cancelInstall={account.managed_instance || pendingOwnedFeishu ? () => { onLoginChange(false); setRemove(true); } : undefined}
        cancelLabel={pendingOwnedFeishu ? "取消配置" : "取消安装"} />}
      {remove && !readOnly && <DeleteChannelModal account={account} targetConn={conn} onClose={() => setRemove(false)} onDeleted={async () => {
        onClose();
        await reload();
      }} />}
    </>
  );
}

function DeleteChannelModal({
  account,
  targetConn,
  showDevice,
  onClose,
  onDeleted,
}: {
  account: ChannelAccount;
  targetConn?: DeviceConn;
  showDevice?: boolean;
  onClose: () => void;
  onDeleted: () => Promise<void>;
}) {
  const scope = useScope();
  const conn = targetConn ?? scope.conn;
  const client = targetConn?.client ?? scope.client;
  const [busy, setBusy] = useState(false);
  const remove = async () => {
    if (busy || !conn?.canOperate) return;
    const gen = conn.generation;
    setBusy(true);
    try {
      await platform().stopDesktopWeChatBridge?.(account.id).catch(() => {});
      await client.deleteChannel(account.id);
      if (conn.generation === gen) {
        await onDeleted();
        toast("渠道账号已删除", "ok");
      }
    } catch (error) {
      toast(errText(error), "error");
    } finally {
      setBusy(false);
    }
  };
  return <Modal open title={`删除「${account.name}」？`} onClose={() => !busy && onClose()}>
    {showDevice && conn && (
      <div className="mb-3 flex items-center gap-2 text-2xs text-muted">
        所属服务端 <DeviceBadge name={conn.name} platform={conn.platform} />
      </div>
    )}
    <p className="text-muted">{account.managed_instance ? "删除后将卸载该账号的微信实例并清理登录数据，历史会话会保留。"
        : account.channel_type === "feishu" && account.config.cli_profile_owned === true
          ? `删除后将断开连接，并移除本机 lark-cli 配置「${String(account.config.cli_profile || "")}」。飞书开放平台上的应用不会删除，历史会话会保留。`
          : "删除后将断开连接并清理该账号的登录状态，历史会话会保留。"}</p>
    <div className="mt-4 flex justify-end gap-2">
      <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>取消</button>
      <button type="button" className="btn-danger" disabled={busy || !conn?.canOperate} onClick={() => void remove()}>
        {busy && <Spinner />}确认删除
      </button>
    </div>
  </Modal>;
}

const LOGIN_POLL_MS: Record<ChannelLoginStage, number> = {
  starting: 2000,
  qr_ready: 2500,
  confirm_on_phone: 2500,
  syncing: 2500,
  risk_notice: 5000,
  verify: 5000,
  quick_login: 5000,
  qr_expired: 5000,
  unavailable: 5000,
  connected: 5000,
  waiting_bridge: 2500,
  wechat_not_running: 2500,
  wechat_logged_out: 2500,
};

function loginStage(account: ChannelAccount, challenge?: ChannelLoginChallenge): ChannelLoginStage | undefined {
  if (isWeChatHomeBridge(account)) {
    if (challenge?.stage) return challenge.stage;
    if (account.status === "connected") return "connected";
    return "waiting_bridge";
  }
  if (account.status === "connected") return "connected";
  const feishuBound = account.channel_type === "feishu" && Boolean(account.config.cli_app_id);
  if (feishuBound) {
    if (challenge?.stage === "connected") return "connected";
    if (account.status === "error" || challenge?.stage === "unavailable") return "unavailable";
    return "syncing";
  }
  if (challenge?.stage) return challenge.stage;
  if (challenge?.qr_payload) return "qr_ready";
  if (account.status === "connecting" && account.capabilities.qr_login) return "starting";
  if (account.channel_type === "feishu" && account.capabilities.qr_login && account.status === "needs_auth") return "starting";
  return undefined;
}

function ChannelLoginModal({ account, conn, close, reload, cancelInstall, cancelLabel = "取消安装" }: {
  account: ChannelAccount; conn: DeviceConn; close: () => void; reload?: () => Promise<void>; cancelInstall?: () => void; cancelLabel?: string;
}) {
  const [challenge, setChallenge] = useState<ChannelLoginChallenge>();
  const [pollError, setPollError] = useState("");
  const [busyAction, setBusyAction] = useState<ChannelLoginAction | null>(null);
  const [actionError, setActionError] = useState("");
  const [cmdOs, setCmdOs] = useState<"unix" | "win">("unix");
  const [downloadingOs, setDownloadingOs] = useState<"macos" | "windows" | null>(null);
  const [editingServerUrl, setEditingServerUrl] = useState(false);
  const [serverUrlDraft, setServerUrlDraft] = useState("");
  const [savingServerUrl, setSavingServerUrl] = useState(false);
  const [replyModeLocal, setReplyModeLocal] = useState<string>(String(account.config.default_reply_mode || "bot"));
  const [savingReplyMode, setSavingReplyMode] = useState(false);
  const [testingSend, setTestingSend] = useState(false);
  const [testFeedback, setTestFeedback] = useState("");
  const desktopBridge = useDesktopWeChatBridge();
  const desktopSupported = Boolean(desktopBridge.available && desktopBridge.state?.supported);
  const desktopPerm = useDesktopPermissionGuide({ poll: isWeChatHomeBridge(account) && desktopSupported });
  const desktopEntry = desktopBridge.state?.bridges.find((b) => b.accountId === account.id);
  const desktopRunningHere = Boolean(desktopEntry?.running);
  const showBrowserDesktopTip = !desktopBridge.available;
  const modalPermGuide = desktopPerm.guide ?? desktopBridge.state?.permissionGuide ?? null;
  const showRichPermPanel = Boolean(
    desktopSupported && modalPermGuide && (!modalPermGuide.ready || modalPermGuide.needsRestart),
  );
  const needsMacAccessibility = Boolean(
    !showRichPermPanel && desktopSupported && desktopBridge.state?.platform === "darwin" && !desktopBridge.state.accessibilityGranted,
  );
  useEffect(() => {
    setReplyModeLocal(String(account.config.default_reply_mode || "bot"));
  }, [account.config.default_reply_mode]);
  const wechat = account.channel_type === "wechat";
  const homeBridge = isWeChatHomeBridge(account);
  const feishu = account.channel_type === "feishu";
  const feishuBound = feishu && Boolean(account.config.cli_app_id);
  const stage = loginStage(account, challenge);
  const needBridgePoll = homeBridge && account.enabled && (!challenge || challenge.stage !== "connected");
  const polling = needBridgePoll || (!homeBridge && (account.capabilities.qr_login || (feishuBound && stage === "syncing")) && account.enabled && account.status !== "connected" && challenge?.stage !== "connected");
  // 二维码与浏览器链接都只接受后端给出、且互相一致的飞书 / Lark 开放平台配置链接
  const validFeishuUrl = feishu && typeof challenge?.open_url === "string" && challenge.open_url === challenge?.qr_payload
    && /^https:\/\/open\.(feishu\.cn|larksuite\.com)\/page\/cli\?/.test(challenge.open_url) ? challenge.open_url : "";
  const desktopUrl = typeof account.config.novnc_url === "string" && /^https?:\/\//i.test(account.config.novnc_url)
    ? account.config.novnc_url : "";

  // 轮询只随账号、连接代次和是否需要轮询重启；操作期间暂停轮询，seq 防止迟到的旧轮询覆盖操作结果。
  const latest = useRef({ conn, reload, stage, status: account.status, hasChallenge: false, lastStage: undefined as ChannelLoginStage | undefined,
    lastStatus: undefined as ChannelAccountStatus | undefined, mounted: true, seq: 0, actionInFlight: false });
  latest.current.conn = conn;
  latest.current.reload = reload;
  latest.current.stage = stage;
  latest.current.status = account.status;
  latest.current.hasChallenge = challenge !== undefined;
  useEffect(() => {
    latest.current.mounted = true;
    return () => { latest.current.mounted = false; };
  }, []);

  const apply = useCallback((result: ChannelLoginChallenge) => {
    const ref = latest.current;
    const next = result.stage ?? (result.qr_payload ? "qr_ready" : undefined);
    const entered = (next === "connected" || next === "syncing") && next !== ref.lastStage;
    const changed = !!result.status && result.status !== ref.status && result.status !== ref.lastStatus;
    ref.stage = next ?? ref.stage;
    ref.lastStage = next;
    ref.lastStatus = result.status;
    setChallenge(result);
    if (entered || changed) void Promise.resolve(ref.reload?.()).catch(() => {});
  }, []);

  const generation = conn.generation;
  useEffect(() => {
    if (!polling) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const current = () => active && generation === latest.current.conn.generation;
    const refresh = async () => {
      if (!latest.current.actionInFlight) {
        const reqSeq = ++latest.current.seq;
        try {
          const result = await latest.current.conn.client.channelLoginChallenge(account.id);
          if (!current()) return;
          if (!latest.current.actionInFlight && reqSeq === latest.current.seq) {
            setPollError("");
            apply(result);
            if (result.stage === "connected") return;
          }
        } catch (e) {
          if (current() && !latest.current.actionInFlight && reqSeq === latest.current.seq) setPollError(errText(e));
        }
      }
      if (active) timer = setTimeout(refresh, LOGIN_POLL_MS[latest.current.stage ?? "unavailable"]);
    };
    if (latest.current.hasChallenge) {
      timer = setTimeout(refresh, LOGIN_POLL_MS[latest.current.stage ?? "unavailable"]);
    } else {
      void refresh();
    }
    return () => { active = false; clearTimeout(timer); };
  }, [account.id, generation, polling, apply]);

  const runLoginAction = async (action: ChannelLoginAction) => {
    if (busyAction) return;
    const ref = latest.current;
    const gen = ref.conn.generation;
    const reqSeq = ++ref.seq;
    ref.actionInFlight = true;
    setBusyAction(action);
    setActionError("");
    try {
      if ((action === "unbind_bridge" || action === "rotate_token") && desktopRunningHere) {
        await desktopBridge.stop(account.id).catch(() => {});
      }
      const result = await ref.conn.client.channelLoginAction(account.id, action);
      if (ref.mounted && gen === ref.conn.generation && reqSeq === ref.seq) {
        setPollError("");
        apply(result);
        if (action === "unbind_bridge" || action === "rotate_token") {
          void Promise.resolve(ref.reload?.()).catch(() => {});
        }
      }
    } catch (e) {
      if (ref.mounted && reqSeq === ref.seq) setActionError(errText(e));
    } finally {
      ref.actionInFlight = false;
      if (ref.mounted) setBusyAction(null);
    }
  };

  const canAction = (action: ChannelLoginAction) => !challenge?.actions || challenge.actions.includes(action);
  const actionButton = (label: string, action: ChannelLoginAction, primary = true) =>
    <button key={action} type="button" className={primary ? "btn-primary" : "btn-outline"} disabled={busyAction !== null}
      onClick={() => void runLoginAction(action)}>{busyAction === action && <Spinner />}{label}</button>;
  const waiting = (text: string) => <p role="status" className="flex items-center gap-2 text-muted"><Spinner />{text}</p>;
  const notice = challenge?.notice || challenge?.message;
  const nickname = challenge?.nickname;

  const title = !account.enabled ? (homeBridge ? "连接电脑上的微信" : "扫码登录")
    : homeBridge ? (stage === "connected" ? "电脑微信已连接" : "连接电脑上的微信")
    : feishu ? (stage === "starting" ? "准备飞书配置" : stage === "syncing" ? "正在连接" : stage === "connected" ? "已连接" : "扫码创建飞书应用")
    : stage === "starting" ? "安装微信"
    : stage === "quick_login" ? (nickname ? `登录「${nickname}」` : "重新登录微信")
    : stage === "risk_notice" ? "登录被微信拒绝"
    : stage === "verify" ? "需要安全验证"
    : stage === "syncing" ? "正在连接"
    : stage === "connected" ? "已连接"
    : "扫码登录";

  const copyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      toast("已复制启动命令", "ok");
    } catch {
      toast("复制失败", "error");
    }
  };

  const downloadLauncher = async (plat: "macos" | "windows", targetUrl: string) => {
    if (downloadingOs) return;
    setDownloadingOs(plat);
    setActionError("");
    try {
      const launcher = await conn.client.wechatBridgeLauncher(account.id, {
        platform: plat,
        ...(targetUrl ? { server_url: targetUrl } : {}),
      });
      triggerLauncherDownload(launcher);
      toast(
        plat === "macos"
          ? `已下载 ${launcher.filename}，双击解压后再双击里面的文件即可`
          : `已下载 ${launcher.filename}，直接双击运行即可`,
        "ok",
      );
    } catch (e) {
      setActionError(errText(e));
    } finally {
      setDownloadingOs(null);
    }
  };

  const saveServerUrl = async (nextUrl: string) => {
    if (savingServerUrl) return;
    const clean = nextUrl.trim().replace(/\/+$/, "");
    setSavingServerUrl(true);
    setActionError("");
    try {
      await conn.client.patchChannel(account.id, { config: { bridge_public_url: clean } });
      const fresh = await conn.client.channelLoginChallenge(account.id);
      if (latest.current.mounted) {
        apply(fresh);
        setEditingServerUrl(false);
        void Promise.resolve(reload?.()).catch(() => {});
        toast("服务端访问地址已保存", "ok");
      }
    } catch (e) {
      if (latest.current.mounted) setActionError(errText(e));
    } finally {
      if (latest.current.mounted) setSavingServerUrl(false);
    }
  };

  const saveReplyMode = async (nextMode: string) => {
    if (savingReplyMode) return;
    setReplyModeLocal(nextMode);
    setSavingReplyMode(true);
    setActionError("");
    try {
      await conn.client.patchChannel(account.id, { config: { default_reply_mode: nextMode } });
      if (latest.current.mounted) {
        void Promise.resolve(reload?.()).catch(() => {});
        toast("默认回复方式已更新", "ok");
      }
    } catch (e) {
      if (latest.current.mounted) {
        setReplyModeLocal(String(account.config.default_reply_mode || "bot"));
        setActionError(errText(e));
      }
    } finally {
      if (latest.current.mounted) setSavingReplyMode(false);
    }
  };

  const sendBridgeTest = async () => {
    if (testingSend) return;
    setTestingSend(true);
    setActionError("");
    setTestFeedback("");
    try {
      const res = await conn.client.wechatBridgeTest(account.id);
      if (latest.current.mounted) {
        setTestFeedback(`已向「${res.chat_name}」发送测试消息，请在电脑微信查看是否收到`);
        void Promise.resolve(reload?.()).catch(() => {});
      }
    } catch (e) {
      if (latest.current.mounted) setActionError(errText(e));
    } finally {
      if (latest.current.mounted) setTestingSend(false);
    }
  };

  const startOnThisDesktop = async (bridge: WeChatBridgeChallenge, directUrl: string) => {
    if (desktopBridge.busy) return;
    setActionError("");
    try {
      const req = buildDesktopBridgeStartRequest(account, conn, bridge, directUrl);
      await desktopBridge.start(req);
      toast("已启动本机微信连接，正在自动对接官方微信…", "ok");
      try {
        const fresh = await conn.client.channelLoginChallenge(account.id);
        if (latest.current.mounted) apply(fresh);
      } catch {
        /* 轮询会自动拉取最新状态 */
      }
    } catch (e) {
      if (latest.current.mounted) setActionError(errText(e));
    }
  };

  const stopOnThisDesktop = async () => {
    if (desktopBridge.busy) return;
    setActionError("");
    try {
      await desktopBridge.stop(account.id);
      toast("已停止当前桌面端的微信连接", "ok");
      void Promise.resolve(reload?.()).catch(() => {});
    } catch (e) {
      if (latest.current.mounted) setActionError(errText(e));
    }
  };

  let body: React.ReactNode;
  let actions: React.ReactNode = null;
  if (!account.enabled) {
    body = <p role="status" className="text-muted">账号已停用</p>;
  } else if (homeBridge) {
    const bridge = challenge?.bridge;
    const detected = bridge ? resolveBridgeServerUrl(bridge, conn.client.base()) : { url: "", ready: false };
    const needManualUrl = !!bridge && !detected.ready;
    const showUrlEditor = editingServerUrl || needManualUrl;
    const effectiveUrl = (editingServerUrl ? serverUrlDraft : (serverUrlDraft || detected.url)).trim();
    const resolved = bridge ? resolveBridgeCommands(bridge, effectiveUrl) : null;
    const activeCmd = resolved ? (cmdOs === "unix" ? resolved.unix : resolved.win) : "";
    const suggestedUrls = (bridge?.suggested_server_urls ?? []).filter((u) => !isLoopbackUrl(u));
    const networkHint = resolved?.ready ? detectBridgeNetworkHint(resolved.serverUrl) : null;

    const setupBlock = bridge ? (
      <div className="flex w-full flex-col gap-3">
        <ol className="flex flex-col gap-2.5 rounded-lg border border-line bg-panel p-3.5 text-[13px]">
          <li className="flex items-start gap-2.5">
            <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-sunken font-mono text-2xs font-medium text-fg">1</span>
            <span>在你平时挂微信的 <strong>Mac</strong> 或 <strong>Windows</strong> 电脑上，先登录官方桌面版微信。</span>
          </li>
          <li className="flex items-start gap-2.5">
            <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-sunken font-mono text-2xs font-medium text-fg">2</span>
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <span>下载对应电脑的一键连接器并双击运行（首次会自动安装所需组件）：</span>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="btn-primary"
                  disabled={downloadingOs !== null || !resolved?.ready}
                  onClick={() => void downloadLauncher("macos", resolved?.serverUrl ?? "")}
                >
                  {downloadingOs === "macos" ? <Spinner /> : <Download className="h-3.5 w-3.5" />}
                  下载 Mac 一键连接器（.zip）
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={downloadingOs !== null || !resolved?.ready}
                  onClick={() => void downloadLauncher("windows", resolved?.serverUrl ?? "")}
                >
                  {downloadingOs === "windows" ? <Spinner /> : <Download className="h-3.5 w-3.5" />}
                  下载 Windows 一键连接器（.bat）
                </button>
              </div>
              <div className="space-y-1 rounded-md bg-sunken px-2.5 py-2 text-2xs text-muted">
                <p><strong>Mac：</strong>双击解压后运行；若提示「无法验证开发者」，打开<strong>系统设置 → 隐私与安全性</strong>滑到底部点「仍要打开」；随后弹出「辅助功能」时勾选<strong>「终端（Terminal）」</strong>。</p>
                <p><strong>Windows：</strong>若浏览器提示拦截请点「保留」；双击若弹蓝色保护窗，点<strong>「更多信息 → 仍要运行」</strong>。运行后请将状态窗口<strong>最小化，切勿关闭</strong>。</p>
              </div>
            </div>
          </li>
          <li className="flex items-start gap-2.5">
            <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-sunken font-mono text-2xs font-medium text-fg">3</span>
            <span>连接器启动后，这里会自动变为<strong>「已连接」</strong>。</span>
          </li>
        </ol>

        <div className="flex flex-col gap-2 rounded-lg border border-line bg-sunken p-3 text-2xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <span className="text-faint">服务端访问地址：</span>
              {resolved?.ready ? (
                <code className="font-mono text-fg" translate="no">{resolved.serverUrl}</code>
              ) : (
                <span className="text-danger">尚未识别到电脑可直连的地址，请先填写</span>
              )}
            </div>
            {!needManualUrl && (
              <button
                type="button"
                className="text-action"
                onClick={() => {
                  setServerUrlDraft(resolved?.serverUrl ?? "");
                  setEditingServerUrl((v) => !v);
                }}
              >
                {editingServerUrl ? "收起" : "修改地址"}
              </button>
            )}
          </div>
          {networkHint && (
            <p className={cx("text-[12px] leading-relaxed", networkHint.tone === "warn" ? "text-warn" : "text-muted")}>
              {networkHint.text}
            </p>
          )}
          {showUrlEditor && (
            <div className="flex flex-col gap-2 pt-1">
              <div className="flex flex-wrap gap-2">
                <input
                  type="url"
                  aria-label="服务端访问地址"
                  className="input min-w-0 flex-1 font-mono"
                  placeholder="如 http://100.66.156.60:8787 或 https://你的域名"
                  value={editingServerUrl ? serverUrlDraft : (serverUrlDraft || detected.url)}
                  onChange={(e) => {
                    setEditingServerUrl(true);
                    setServerUrlDraft(e.target.value);
                  }}
                />
                <button
                  type="button"
                  className="btn-outline"
                  disabled={savingServerUrl || !effectiveUrl}
                  onClick={() => void saveServerUrl(effectiveUrl)}
                >
                  {savingServerUrl && <Spinner />}
                  保存地址
                </button>
              </div>
              {suggestedUrls.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-faint">
                  <span>检测到可用地址：</span>
                  {suggestedUrls.map((u) => (
                    <button key={u} type="button" className="rounded bg-panel px-1.5 py-0.5 font-mono text-fg ring-1 ring-line hover:bg-sunken"
                      onClick={() => setServerUrlDraft(u)}>
                      {u}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <details className="rounded-lg border border-line px-3 py-2 text-2xs">
          <summary className="cursor-pointer select-none font-medium text-muted hover:text-fg">
            高级：使用终端命令启动（适合开发者）
          </summary>
          <div className="mt-2.5 flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-faint">在已有源码仓库的电脑终端执行：</span>
              <div className="flex items-center gap-1" role="tablist" aria-label="系统命令">
                <button type="button" role="tab" aria-selected={cmdOs === "unix"}
                  className={cx("rounded px-2 py-0.5 text-2xs", cmdOs === "unix" ? "bg-panel font-medium text-fg ring-1 ring-line" : "text-muted hover:text-fg")}
                  onClick={() => setCmdOs("unix")}>
                  macOS / Linux
                </button>
                <button type="button" role="tab" aria-selected={cmdOs === "win"}
                  className={cx("rounded px-2 py-0.5 text-2xs", cmdOs === "win" ? "bg-panel font-medium text-fg ring-1 ring-line" : "text-muted hover:text-fg")}
                  onClick={() => setCmdOs("win")}>
                  Windows PowerShell
                </button>
              </div>
            </div>
            <pre className="w-full whitespace-pre-wrap break-all rounded-md border border-line bg-sunken p-2.5 font-mono text-[11px] leading-relaxed text-fg" aria-label="桥接启动命令" translate="no">
              {activeCmd}
            </pre>
            <div>
              <button type="button" className="btn-outline" onClick={() => void copyCommand(activeCmd)}>
                <Copy className="h-3.5 w-3.5" />
                复制命令
              </button>
            </div>
          </div>
        </details>

        {(!desktopSupported || stage === "connected") && (
          <div className="flex flex-wrap items-center gap-2">
            {bridge.bound_bridge_id && canAction("unbind_bridge") && actionButton("解除当前电脑绑定", "unbind_bridge", false)}
            {canAction("rotate_token") && actionButton("重置连接密钥", "rotate_token", false)}
          </div>
        )}
      </div>
    ) : null;

    if (stage === "connected" && bridge) {
      const hostLabel = bridge.host || bridge.bound_bridge_host || "已绑定电脑";
      const wxVer = bridge.wechat_version ? ` ${bridge.wechat_version}` : "";
      const wxWho = bridge.wechat_account ? ` · ${bridge.wechat_account}` : "";
      body = (
        <div className="flex w-full flex-col gap-3">
          <div role="status" className="flex flex-col gap-2 rounded-lg border border-ok/30 bg-ok/5 p-3.5">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-ok" aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-medium text-fg">
                  {desktopRunningHere
                    ? `已通过当前桌面端连上「${hostLabel}」的官方微信${wxVer}${wxWho}（托盘常驻）`
                    : `已连上「${hostLabel}」的官方微信${wxVer}${wxWho}`}
                </div>
                <p className="mt-0.5 text-2xs text-muted">
                  {desktopRunningHere
                    ? "关闭主窗口会自动最小化到系统托盘，微信继续在线；下面确认好接待方式就可以放心使用。"
                    : "连接器窗口最小化挂在后台即可，请勿关闭；下面确认好接待方式就可以放心使用。"}
                </p>
              </div>
            </div>
            {desktopRunningHere && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ok/20 pt-2 text-2xs">
                <label className="flex cursor-pointer items-center gap-1.5 text-fg">
                  <input
                    type="checkbox"
                    checked={Boolean(desktopBridge.state?.autoLaunch)}
                    onChange={(e) => void desktopBridge.setAutoLaunch(e.target.checked)}
                  />
                  <span>开机自动启动 ServiceAgent（推荐，重启电脑后微信自动重连）</span>
                </label>
                <button
                  type="button"
                  className="text-muted underline-offset-2 hover:text-fg hover:underline"
                  disabled={desktopBridge.busy}
                  onClick={() => void stopOnThisDesktop()}
                >
                  停止本机连接
                </button>
              </div>
            )}
          </div>

          {showRichPermPanel && modalPermGuide && (
            <DesktopPermissionPanel
              compact
              guide={modalPermGuide}
              busyAction={desktopPerm.busyAction}
              onRefresh={async (force) => {
                await desktopPerm.refresh(force);
                await desktopBridge.refresh();
              }}
              onOpenHelper={desktopPerm.openHelper}
              onOpenSettings={desktopPerm.openSettings}
              onRevealApp={desktopPerm.revealApp}
              onStartDragApp={desktopPerm.startDragApp}
              onRelaunch={desktopPerm.relaunchApp}
              onOpenFullModal={openPermissionOnboardingModal}
            />
          )}

          <div className="flex flex-col gap-3 rounded-lg border border-line bg-panel p-3.5">
            <div className="text-[13px] font-medium text-fg">开始使用前确认 3 件事</div>
            <div className="flex flex-col gap-1">
              <span className="flex items-center gap-1.5 text-2xs font-medium text-muted">
                <Bot className="h-3.5 w-3.5" aria-hidden />
                1. 负责接待的 AI 员工
              </span>
              <ChannelAgentPicker account={account} conn={conn} compact />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-2xs font-medium text-muted">2. 新消息默认回复方式（防误回熟人）</span>
              <Select
                aria-label="新消息默认回复方式"
                disabled={savingReplyMode}
                value={replyModeLocal}
                onChange={(v) => void saveReplyMode(v)}
                options={[
                  { value: "draft", label: optionLabel("default_reply_mode", "draft") },
                  { value: "bot", label: optionLabel("default_reply_mode", "bot") },
                  { value: "human", label: optionLabel("default_reply_mode", "human") },
                ]}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-2xs font-medium text-muted">3. 马上验证收发是否畅通（不打扰任何好友）</span>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className="btn-outline" disabled={testingSend} onClick={() => void sendBridgeTest()}>
                  {testingSend ? <Spinner /> : <Send className="h-3.5 w-3.5" />}
                  向「文件传输助手」发测试消息
                </button>
                {testFeedback && <span role="status" className="text-2xs text-ok">{testFeedback}</span>}
              </div>
            </div>
          </div>

          <details className="rounded-lg border border-line px-3 py-2 text-2xs">
            <summary className="cursor-pointer select-none font-medium text-muted hover:text-fg">
              换一台电脑连接 / 重新下载连接器 / 开发者选项
            </summary>
            <div className="mt-3">{setupBlock}</div>
          </details>
        </div>
      );
      actions = (
        <>
          <a className="btn-outline" href={href("inbox", undefined, conn.key)} onClick={close}>去会话页查看</a>
          <button type="button" className="btn-primary" onClick={close}>完成</button>
        </>
      );
    } else {
      body = <>
        {waiting(challenge?.message || "正在等待电脑端连接…")}
        {bridge ? (
          <div className="flex w-full flex-col gap-3">
            <div className="grid gap-2 rounded-lg border border-line bg-sunken p-3 text-2xs sm:grid-cols-2">
              <div>
                <span className="text-faint">已绑定电脑：</span>
                <span className="text-fg" translate="no">
                  {bridge.bound_bridge_host || "首次连接后自动锁定"}
                </span>
              </div>
              <div>
                <span className="text-faint">当前状态：</span>
                <span className="text-fg" translate="no">
                  {bridge.connected ? `${bridge.host}（已在线）` : "未连接"}
                </span>
              </div>
            </div>
            {desktopSupported ? (
              <>
                <div className="flex w-full flex-col gap-3 rounded-lg border border-line bg-panel p-4">
                  <div className="flex items-start gap-2.5">
                    <Laptop className="mt-0.5 h-4 w-4 shrink-0 text-action" aria-hidden />
                    <div className="min-w-0 flex-1">
                      <div className="text-[14px] font-medium text-fg">
                        直接连接这台电脑上的微信
                      </div>
                      <p className="mt-0.5 text-2xs text-muted">
                        由当前 ServiceAgent 桌面端内置托管：免装 Python、免配网络、走端到端加密通道直连，关闭窗口后在系统托盘常驻运行。
                      </p>
                    </div>
                  </div>
                  <ol className="flex flex-col gap-2.5 text-[13px]">
                    <li className="flex items-start gap-2.5">
                      <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-sunken font-mono text-2xs font-medium text-fg">1</span>
                      <span>在这台电脑上打开并登录官方桌面版微信。</span>
                    </li>
                    {showRichPermPanel && modalPermGuide && (
                      <li className="pl-[30px]">
                        <div className="min-w-0">
                          <DesktopPermissionPanel
                            compact
                            guide={modalPermGuide}
                            busyAction={desktopPerm.busyAction}
                            onRefresh={async (force) => {
                              await desktopPerm.refresh(force);
                              await desktopBridge.refresh();
                            }}
                            onOpenHelper={desktopPerm.openHelper}
                            onOpenSettings={desktopPerm.openSettings}
                            onRevealApp={desktopPerm.revealApp}
                            onStartDragApp={desktopPerm.startDragApp}
                            onRelaunch={desktopPerm.relaunchApp}
                            onOpenFullModal={openPermissionOnboardingModal}
                          />
                        </div>
                      </li>
                    )}
                    {needsMacAccessibility && (
                      <li className="pl-[30px]">
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 px-3 py-2">
                          <span className="text-[13px] font-medium text-fg">需要开启「ServiceAgent」辅助功能权限</span>
                          <div className="flex items-center gap-1">
                            <button type="button" className="btn-outline h-7 px-2.5 text-2xs" onClick={() => void desktopBridge.checkPermission(true)}>
                              去系统设置开启权限
                            </button>
                            <button type="button" className="text-action" onClick={() => void desktopBridge.checkPermission(false)}>
                              重新检测
                            </button>
                          </div>
                        </div>
                      </li>
                    )}
                    <li className="flex items-start gap-2.5">
                      <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-sunken font-mono text-2xs font-medium text-fg">2</span>
                      <div className="flex min-w-0 flex-1 flex-col gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            className="btn-primary"
                            disabled={desktopBridge.busy}
                            onClick={() => void startOnThisDesktop(bridge, resolved?.serverUrl || effectiveUrl)}
                          >
                            {desktopBridge.busy ? <Spinner /> : <Laptop className="h-3.5 w-3.5" />}
                            {desktopRunningHere ? "重新连接这台电脑上的微信" : "一键连接这台电脑上的微信"}
                          </button>
                          {desktopRunningHere && (
                            <button
                              type="button"
                              className="btn-outline"
                              disabled={desktopBridge.busy}
                              onClick={() => void stopOnThisDesktop()}
                            >
                              停止本机连接
                            </button>
                          )}
                        </div>
                        {desktopEntry && (
                          <div role="status" className="text-2xs text-muted">
                            {desktopEntry.error ? (
                              <span className="text-warn">{desktopEntry.error}</span>
                            ) : desktopEntry.wechatStatus === "not_running" ? (
                              "连接器已启动，检测到这台电脑尚未打开桌面版微信，请打开并登录微信。"
                            ) : desktopEntry.wechatStatus === "waiting_login" ? (
                              `已检测到桌面微信${desktopEntry.wechatVersion ? ` ${desktopEntry.wechatVersion}` : ""}，请在微信窗口扫码完成登录。`
                            ) : desktopEntry.connected ? (
                              `已连上服务端${desktopEntry.wechatVersion ? `（微信 ${desktopEntry.wechatVersion}）` : ""}，正在同步微信状态…`
                            ) : (
                              `正在启动内置连接器${desktopEntry.wechatVersion ? `（已识别微信 ${desktopEntry.wechatVersion}）` : ""}并建立安全通道…`
                            )}
                          </div>
                        )}
                      </div>
                    </li>
                  </ol>
                  {(bridge.bound_bridge_id && canAction("unbind_bridge")) || canAction("rotate_token") ? (
                    <div className="flex flex-wrap items-center gap-2 border-t border-line pt-2.5">
                      {bridge.bound_bridge_id && canAction("unbind_bridge") && actionButton("解除当前电脑绑定", "unbind_bridge", false)}
                      {canAction("rotate_token") && actionButton("重置连接密钥", "rotate_token", false)}
                    </div>
                  ) : null}
                </div>
                <details className="rounded-lg border border-line px-3 py-2 text-2xs">
                  <summary className="cursor-pointer select-none font-medium text-muted hover:text-fg">
                    或者在另一台电脑上连接微信（下载一键连接器 / 开发者命令）
                  </summary>
                  <div className="mt-3">{setupBlock}</div>
                </details>
              </>
            ) : (
              <>
                {showBrowserDesktopTip && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-action/25 bg-action/5 px-3.5 py-2.5 text-2xs">
                    <div className="min-w-0 flex-1 text-fg">
                      <strong>推荐使用 ServiceAgent 桌面端（Mac / Windows）：</strong>
                      <span className="text-muted">免装 Python、免配 Tailscale，打开即可一键直连本机微信并托盘常驻。</span>
                    </div>
                    <a className="btn-outline shrink-0" href={DESKTOP_RELEASE_URL} target="_blank" rel="noopener noreferrer">
                      <Download className="h-3.5 w-3.5" />
                      下载桌面端
                    </a>
                  </div>
                )}
                {setupBlock}
              </>
            )}
          </div>
        ) : (
          waiting("正在加载连接信息…")
        )}
      </>;
    }
  } else if (stage === "connected") {
    body = <p role="status">{wechat ? "微信已连接" : feishu ? "飞书已连接" : "已登录"}</p>;
    actions = <button type="button" className="btn-primary" onClick={close}>完成</button>;
  } else if (feishu) {
    if (stage === "qr_ready" && validFeishuUrl) {
      body = <>
        <p>用飞书扫码，按提示完成创建</p>
        <div className="self-center rounded-lg bg-white p-3"><QRCode value={validFeishuUrl} size={220} label="飞书创建应用二维码" /></div>
        <a className="btn-outline" href={validFeishuUrl} target="_blank" rel="noopener noreferrer">在浏览器中打开</a>
      </>;
    } else if (stage === "qr_ready") {
      body = <p role="status" className="text-muted">配置链接无效，请刷新重试</p>;
      actions = canAction("refresh_qr") ? actionButton("刷新二维码", "refresh_qr") : null;
    } else if (stage === "syncing") {
      body = waiting(challenge?.message || "应用已创建，正在连接飞书…");
    } else if (stage === "qr_expired") {
      body = <p role="status" className="text-muted">二维码已失效</p>;
      actions = canAction("refresh_qr") ? actionButton("刷新二维码", "refresh_qr") : null;
    } else if (stage === "unavailable") {
      const unavailableMsg = feishuBound
        ? (account.error || (challenge?.stage === "unavailable" ? challenge.message : "") || "连接飞书事件流失败")
        : (challenge?.message || "暂时无法发起扫码配置");
      body = <p role="status" className="text-muted">{unavailableMsg}</p>;
      actions = !feishuBound && challenge?.actions?.includes("refresh_qr") ? actionButton("重试", "refresh_qr") : null;
    } else if (stage === "starting" || !stage) {
      body = waiting(challenge?.message || "正在向飞书申请扫码配置链接…");
    } else {
      body = <p role="status" className="text-muted">{challenge?.message || "暂时无法发起扫码配置"}</p>;
    }
  } else if (!wechat && account.status === "connecting") {
    body = waiting("正在连接渠道…");
  } else if (stage === "starting") {
    body = waiting(challenge?.message || "正在启动微信实例…");
  } else if (stage === "qr_ready" && challenge?.qr_payload) {
    body = <>
      <p>打开手机微信扫一扫，在手机上确认登录。</p>
      <div className="self-center rounded-lg bg-white p-3"><QRCode value={challenge.qr_payload} size={220} label="微信登录二维码" /></div>
    </>;
  } else if (stage === "confirm_on_phone") {
    body = waiting(challenge?.message || "已扫码，请在手机微信确认登录");
  } else if (stage === "qr_expired") {
    body = <p role="status" className="text-muted">二维码已过期</p>;
    actions = canAction("refresh_qr") ? actionButton("刷新二维码", "refresh_qr") : null;
  } else if (stage === "quick_login") {
    body = challenge?.message ? <p role="status" className="text-muted">{challenge.message}</p> : null;
    const btns = [
      canAction("switch_to_qr") ? actionButton("换个账号扫码", "switch_to_qr", false) : null,
      canAction("quick_login") ? actionButton("在手机上确认", "quick_login") : null,
    ].filter(Boolean);
    actions = btns.length ? <>{btns}</> : null;
  } else if (stage === "risk_notice") {
    body = <div role="alert" className="channel-alert w-full flex-col items-start gap-1">
      {notice && <p className="whitespace-pre-line">{notice}</p>}
      <p className="text-fg">请先在手机微信查看安全提醒，再重新登录。</p>
    </div>;
    actions = challenge?.actions?.includes("switch_to_qr") ? actionButton("重新扫码", "switch_to_qr")
      : challenge?.actions?.includes("dismiss_notice") ? actionButton("我知道了", "dismiss_notice") : null;
  } else if (stage === "verify") {
    body = <p role="status" className="whitespace-pre-line">{notice || "请在手机微信完成安全验证"}</p>;
  } else if (stage === "syncing") {
    body = waiting(challenge?.message || "已登录，正在连接消息数据库…");
  } else if (account.login_state.qr_url) {
    body = <>
      <p>用手机扫描下方二维码，按平台提示确认登录。</p>
      <img src={conn.client.absUrl(account.login_state.qr_url)} alt="渠道登录二维码" className="h-56 w-56 self-center rounded-lg bg-white p-2 object-contain" />
    </>;
  } else {
    body = <>
      <p role="status" className="text-muted">{challenge?.message || account.login_state.qr_data || (desktopUrl ? "正在读取二维码…" : "正在等待登录二维码…")}</p>
      {desktopUrl && <p className="text-2xs text-muted">如果微信要求刷新二维码或填写验证码，请在登录窗口按提示操作。</p>}
    </>;
  }

  const showDesktop = !!desktopUrl && account.enabled && stage !== "syncing" && stage !== "connected";
  const showCancel = !!cancelInstall && stage !== "syncing" && stage !== "connected";
  const error = actionError || pollError;

  return <Modal open onClose={close} title={title} width={homeBridge ? 620 : undefined}>
    <div className="flex flex-col items-start gap-4">
      <DeviceBadge name={conn.name} platform={conn.platform} />
      {body}
      {showDesktop && <a className="btn-outline" href={desktopUrl} target="_blank" rel="noopener noreferrer">打开微信登录窗口</a>}
      {error && <p role="alert" className="text-danger">{error}</p>}
      {(showCancel || actions) && <div className="flex w-full flex-wrap items-center gap-2">
        {showCancel && <button type="button" className="btn-ghost text-danger" onClick={cancelInstall}>{cancelLabel}</button>}
        {actions && <div className="ml-auto flex flex-wrap gap-2">{actions}</div>}
      </div>}
    </div>
  </Modal>;
}
