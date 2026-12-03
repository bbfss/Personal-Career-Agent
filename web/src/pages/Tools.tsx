import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, BookOpen, CalendarDays, ChevronDown, Copy, Globe, LogOut, Mail, MapPin, MessagesSquare, Play, Plug, Plus, QrCode, RefreshCw, Search, Server, Users, Workflow, type LucideIcon } from "lucide-react";
import { isMock, refKey, useConnections, useDeviceResources, useClient, useConvStore, useDeviceAgents, useDeviceConn, useDeviceKey, type AgentSummary, type ChannelAccount, type ChannelAccountStatus, type ChannelDriver, type DeviceConn, type ResourceSpec, type JsonSchema, type McpSettings, type Plugin, type PluginField, type PluginTool, type ToolResult } from "../core";
import { CHANNELS, usePlugins } from "../management";
import { cx, DeviceBadge, DeviceScopeSelect, Empty, errText, go, href, Modal, ReadOnlyBadge, Select, SourceEmpty, SourceErrors, Spinner, Switch, TagInput, toast } from "../ui";
import { Field } from "./Inbox";
import { QRCode } from "../components/EnrollWait";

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

/** 解析设备内 /api 图片地址；媒体票据刷新后重新计算，失败状态按解析后的地址记录 */
function useImageSrc(path?: string) {
  const { conn, client } = useScope();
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

const typeOf = (s: JsonSchema): string => {
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== "null") : s.type;
  return t ?? (s.enum ? "string" : s.properties ? "object" : "string");
};

function PluginIcon({ plugin }: { plugin: Plugin }) {
  const img = useImageSrc(plugin.icon);
  if (brandOf(plugin.id)) return <ChannelMark id={plugin.id} size={36} muted={plugin.status !== "enabled"} />;
  const Icon = ICONS[plugin.category] ?? Plug;
  return <span aria-hidden className="plugin-icon">
    {img.ok ? <img src={img.src} alt="" width={22} height={22} className="rounded object-contain" onError={img.onError} />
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
  const { device, readOnly } = useScope();
  const { agents: deviceAgents } = useDeviceAgents();
  const agents = deviceAgents ?? agentsProp ?? [];
  if (section === "channels") {
    return <ChannelsView routeId={routeId} />;
  }
  const { plugins: remote, error, reload } = usePlugins();
  const supplemental = remote ? CHANNEL_FALLBACKS.filter((p) => !remote.some((other) => other.id === p.id)) : [];
  const allPlugins = remote && [...remote, ...supplemental];
  const directoryOnly = (plugin: Plugin) => supplemental.some((p) => p.id === plugin.id);

  const [filter, setFilter] = useState<string>("all");
  const [q, setQ] = useState("");
  const [add, setAdd] = useState(false);

  const current = allPlugins?.find((p) => p.id === routeId) ?? allPlugins?.find((p) => p.tools.some((t) => t.name === routeId));
  if (current) {
    return (
      <PluginDetail
        key={`${device}:${current.id}`}
        plugin={current}
        section={sectionOfPlugin(current)}
        agents={agents}
        reload={reload}
        directoryOnly={directoryOnly(current)}
        openTool={current.id !== routeId ? routeId : undefined}
      />
    );
  }

  const meta = SECTION_META[section];
  const SectionIcon = meta.icon;
  const scoped = allPlugins?.filter((p) => p.category !== "model" && sectionOfPlugin(p) === section);
  const keyword = q.trim().toLowerCase();
  const filtered = scoped?.filter((p) => {
    const category = p.category === "mail" ? "email" : p.category === "messaging" ? "communication" : p.category;
    const matchCategory = section !== "plugins"
      || filter === "all"
      || filter === category
      || (filter === "calendar" && p.id === "outlook")
      || (filter === "enabled" && p.status === "enabled");
    const matchKeyword = !keyword || [p.name, p.description, String(p.config.url ?? ""), String(p.config.command ?? ""), ...p.tools.map((t) => t.name)].join(" ").toLowerCase().includes(keyword);
    return matchCategory && matchKeyword;
  });

  return (
    <div className="h-full overflow-y-auto">
      <div className="page-content page-wide">
        <header className="page-heading">
          <h1>{meta.title}</h1>
          <div className="flex items-center gap-2">
            <DeviceScopeSelect page={section} />
            {readOnly ? <ReadOnlyBadge /> : section === "mcp" && (
              <button type="button" className="btn-primary" onClick={() => setAdd(true)}>
                <Plus className="h-4 w-4" />
                添加 MCP 服务
              </button>
            )}
          </div>
        </header>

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
                {PLUGIN_CATEGORIES.filter(([key]) => key !== "rider" || scoped?.some((p) => p.category === "rider")).map(([key, label]) => (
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
          <p role="alert" className="text-danger">{error} <button className="btn-outline" onClick={reload}>重试</button></p>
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
            {filtered.map((p) => {
              const mcpMeta = p.kind === "mcp"
                ? (p.config.transport === "http" ? `HTTP · ${String(p.config.url ?? "")}` : `stdio · ${String(p.config.command ?? "")}`)
                : "";
              return (
                <li key={p.id} className="plugin-card">
                  <div className="flex items-center gap-3">
                    <PluginIcon plugin={p} />
                    <h2 className="min-w-0 flex-1 truncate font-semibold" title={p.name}>
                      <a className="plugin-card-link" href={href(section, p.id, device)}>{p.name}</a>
                    </h2>
                    {!directoryOnly(p) && <PluginAction plugin={p} section={section} reload={reload} compact />}
                  </div>
                  <p className={cx("line-clamp-2 text-[13px] leading-5 text-muted", mcpMeta && "font-mono text-2xs")}>
                    {mcpMeta || p.description}
                  </p>
                  <div className="mt-auto flex items-center justify-between gap-2 border-t border-line pt-3">
                    <PluginStatus status={p.status} />
                    {p.kind === "mcp" ? (
                      <span className="text-2xs text-muted">{p.tools.length} 个工具</span>
                    ) : p.tools.length > 0 ? (
                      <span className="text-2xs text-muted">
                        {p.tools.length} 个工具{p.status === "needs_auth" && " · 授权后可用"}
                      </span>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {add && !readOnly && <AddMcp onClose={() => setAdd(false)} reload={reload} />}
    </div>
  );
}

function PluginAction({
  plugin,
  section,
  reload,
  compact,
}: {
  plugin: Plugin;
  section: ToolSection;
  reload: () => Promise<void>;
  compact?: boolean;
}) {
  const { device, client, readOnly } = useScope();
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
  const { device, client, readOnly } = useScope();
  const [remove, setRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const sectionTitle = SECTION_META[section].title;

  return (
    <div className="h-full overflow-y-auto">
      <div className="page-content settings-form">
        <a className="btn-ghost -ml-2 self-start" href={href(section, undefined, device)}>
          <ArrowLeft className="h-4 w-4" />
          {sectionTitle}
        </a>
        <header className="flex flex-wrap items-start gap-3">
          <PluginIcon plugin={plugin} />
          <div className="min-w-0 flex-1">
            <h1 className="break-words text-2xl font-semibold">{plugin.name}</h1>
            <p className="mt-1 text-[13px] text-muted">{plugin.description}</p>
            <div className="mt-2"><PluginStatus status={plugin.status} /></div>
          </div>
          {readOnly ? <ReadOnlyBadge /> : !directoryOnly && <PluginAction plugin={plugin} section={section} reload={reload} />}
        </header>
        {plugin.error && <p className="text-danger" role="alert">{plugin.error}</p>}
        {plugin.auth === "oauth2" && plugin.account && (
          <section>
            <h2>已连接账号</h2>
            <p className="break-words text-muted">{plugin.account}</p>
          </section>
        )}
        {plugin.kind === "mcp" && <McpConfiguration plugin={plugin} reload={reload} />}
        {plugin.config_schema.length > 0 && <PluginConfiguration plugin={plugin} reload={reload} />}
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

function AddMcp({ onClose, reload }: { onClose: () => void; reload: () => Promise<void> }) {
  const { device, client } = useScope();
  const [transport, setTransport] = useState<McpSettings["transport"]>("stdio");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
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
      const plugin = await client.createMcp(config);
      await reload();
      onClose();
      if (plugin?.id) go("mcp", plugin.id, device);
      toast("MCP 服务器已添加", "ok");
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  };
  return <Modal open onClose={() => !busy && onClose()} title="添加 MCP 服务" width={520}>
    <form onSubmit={submit} className="space-y-4">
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
  disconnected: { label: "未连接", dot: "bg-faint" },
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

/** 接入摘要：优先使用驱动上报的登录标签（如 “Webhook · cli_xxx”），否则由配置推导 */
function accessSummary(account: ChannelAccount) {
  if (account.login_state.account_label) return account.login_state.account_label;
  if (account.builtin) return "控制台内置";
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
            : "";
  return [modeText, ident].filter(Boolean).join(" · ");
}

function capabilitySummary(driver: ChannelDriver) {
  const c = driver.capabilities;
  return [
    c.long_connection && "长连接",
    c.webhook && "Webhook",
    c.qr_login && "扫码登录",
    c.group_chat && "群聊",
    [c.image && "图片", c.file && "文件", c.location && "定位"].filter(Boolean).join(" / "),
  ].filter(Boolean).join(" · ");
}

const CHANNEL_ROUTING = "routing/edit";
const channelSpec: ResourceSpec<{ accounts: ChannelAccount[]; drivers: ChannelDriver[] }> = {
  async load(conn) {
    const [accounts, drivers] = await Promise.all([conn.client.channels(), conn.client.channelDrivers()]);
    return { accounts, drivers };
  },
  stale: (event) => event.type === "channel",
};

function ChannelsView({ routeId }: { routeId?: string }) {
  const device = useDeviceKey();
  const connections = useConnections();
  const conns = useMemo(() => connections.filter((c) => c.enabled), [connections]);
  const { sources, reload } = useDeviceResources(conns, channelSpec);
  const [query, setQuery] = useState("");
  const [addDriver, setAddDriver] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const current = routeId ? sources.find(({ conn }) => conn.key === device) : undefined;
  if (routeId && current?.data && routeId === CHANNEL_ROUTING) {
    return <ChannelRouting key={current.conn.identityKey} conn={current.conn} {...current.data} />;
  }
  const account = current?.data?.accounts.find((a) => a.id === routeId && !a.builtin);
  if (current && account) {
    const driver = current.data?.drivers.find((d) => d.id === account.driver);
    return <ChannelAccountDetail key={refKey({ device: current.conn.identityKey, id: account.id })} account={account} driver={driver} reload={() => reload(current.conn)} />;
  }
  if (routeId) return <div className="page-content channel-page">
    <a className="btn-ghost self-start" href={href("channels")}><ArrowLeft className="h-4 w-4" />渠道</a>
    <SourceErrors sources={current ? [current] : []} onRetry={reload} />
    {current?.loading ? <Spinner /> : !current?.error && <Empty title={current?.data ? "未找到渠道账号" : "设备未连接"} />}
  </div>;

  const accounts = sources.flatMap(({ conn, data }) => (data?.accounts ?? []).filter((a) => !a.builtin).map((account) => ({ conn, account })));
  const targets = sources.filter(({ conn, data, error }) => conn.canOperate && !error && data?.drivers.some((d) => !d.builtin && d.implemented));
  const platformById = new Map<string, ChannelDriver>();
  for (const { data } of sources) for (const driver of data?.drivers ?? []) {
    if (!driver.builtin && (driver.implemented || !platformById.has(driver.id))) platformById.set(driver.id, driver);
  }
  const platforms = [...platformById.values()];
  const filtered = accounts.filter(({ account: a, conn }) => (
    [a.name, a.id, a.driver_name, conn.name, a.login_state.account_label ?? ""].join(" ").toLowerCase().includes(query.trim().toLowerCase())
  ));
  const runQuick = async (conn: DeviceConn, a: ChannelAccount, action: "enable" | "disable" | "reconnect") => {
    if (busy || !conn.canOperate) return;
    setBusy(refKey({ device: conn.key, id: a.id }));
    try {
      if (action === "enable") await conn.client.enableChannel(a.id);
      if (action === "disable") await conn.client.disableChannel(a.id);
      if (action === "reconnect") {
        await conn.client.reconnectChannel(a.id);
        toast("已重新连接", "ok");
      }
      await reload(conn);
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(null);
    }
  };

  return <div className="h-full overflow-y-auto">
    <div className="page-content channel-page">
      <header className="page-heading">
        <h1>渠道</h1>
        <button type="button" className="btn-primary" disabled={!targets.length} onClick={() => setAddDriver("")}>
          <Plus className="h-4 w-4" />添加账号
        </button>
      </header>
      <SourceErrors sources={sources} onRetry={reload} />
      {sources.filter(({ conn, loading }) => !loading && conn.status.phase !== "online").map(({ conn }) => (
        <div key={conn.key} className="text-2xs text-muted">{conn.name} · 设备未连接</div>
      ))}
      <section aria-labelledby="channel-accounts">
        <div className="channel-section-head">
          <h2 id="channel-accounts">已接入账号</h2>
          {accounts.length > 2 && <label className="relative block w-full sm:w-60">
            <Search className="search-icon" />
            <input type="search" className="input pl-8" aria-label="搜索账号" placeholder="搜索账号、平台或设备" value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>}
        </div>
        {!accounts.length ? <SourceEmpty sources={sources} icon={<Globe className="h-6 w-6" />} title="尚未添加渠道账号" />
          : !filtered.length ? <Empty title="没有匹配的渠道账号" />
          : <ul className="channel-card-grid">
            {filtered.map(({ conn, account: a }) => {
              const key = refKey({ device: conn.key, id: a.id });
              const writable = conn.canOperate && !busy;
              return <li key={key} className={cx("channel-card", !a.enabled && "channel-card-off")}>
                <div className="channel-card-edge">
                  <ChannelMark id={a.driver} type={a.channel_type} icon={a.icon} size={36} muted={!a.enabled} />
                  <Switch label={`启用 ${conn.name} 上的 ${a.name}`} checked={a.enabled} disabled={!writable}
                    onChange={(on) => runQuick(conn, a, on ? "enable" : "disable")} />
                </div>
                <div className="min-w-0">
                  <a className="channel-card-link" href={href("channels", a.id, conn.key)} title={a.name}><span className="truncate">{a.name}</span></a>
                  <div className="mt-1"><DeviceBadge name={conn.name} platform={conn.platform} offline={conn.status.phase !== "online"} /></div>
                  {a.error ? <span className="channel-card-meta text-danger" title={a.error}>{a.error}</span>
                    : a.login_state.account_label && <span className="channel-card-meta">{a.login_state.account_label}</span>}
                </div>
                <div className="channel-card-edge">
                  <ChannelStatusBadge status={a.status} />
                  <button type="button" className="icon-btn -my-1 h-8 w-8" disabled={!writable || !a.enabled}
                    aria-label={`重连 ${conn.name} 上的 ${a.name}`} title="重连" onClick={() => runQuick(conn, a, "reconnect")}>
                    <RefreshCw className={cx("h-3.5 w-3.5", busy === key && "animate-spin")} />
                  </button>
                </div>
              </li>;
            })}
          </ul>}
      </section>
      {platforms.length > 0 && <section aria-labelledby="channel-drivers">
        <div className="channel-section-head"><h2 id="channel-drivers">可接入平台</h2></div>
        <ul className="channel-card-grid">
          {platforms.map((d) => <li key={d.id} className="channel-card">
            <div className="channel-card-edge"><ChannelMark id={d.id} type={d.channel_type} icon={d.icon} size={36} muted={!d.implemented} /></div>
            <div className="font-medium">{d.name}</div>
            <div className="channel-card-meta">{d.implemented ? capabilitySummary(d) : "开发中"}</div>
            {d.implemented && <button type="button" className="btn-outline self-start"
              disabled={!targets.some(({ data }) => data?.drivers.some((drv) => drv.id === d.id && drv.implemented))}
              onClick={() => setAddDriver(d.id)}><Plus className="h-3.5 w-3.5" />添加账号<span className="sr-only">：{d.name}</span></button>}
          </li>)}
        </ul>
      </section>}
      {sources.some(({ data }) => data) && <section aria-labelledby="channel-routing">
        <div className="channel-section-head"><h2 id="channel-routing">接待分配</h2></div>
        <div className="flex flex-wrap gap-2">{sources.filter(({ data }) => data).map(({ conn }) =>
          <a key={conn.key} className="btn-outline" href={href("channels", CHANNEL_ROUTING, conn.key)}><Server className="h-4 w-4" />{conn.name}</a>
        )}</div>
      </section>}
    </div>
    {addDriver !== null && <AddChannelModal targets={targets} initialDriver={addDriver} onClose={() => setAddDriver(null)} reload={reload} />}
  </div>;
}

function ChannelRouting({ conn, accounts, drivers }: { conn: DeviceConn; accounts: ChannelAccount[]; drivers: ChannelDriver[] }) {
  const { agents, error, refresh: reload } = useDeviceAgents(conn.key);
  const [agentId, setAgentId] = useState("");
  const agent = agents?.find((a) => a.id === agentId) ?? agents?.[0];
  const names = new Map(CHANNELS.map(({ id, name }) => [id, name]));
  for (const driver of drivers) names.set(driver.channel_type, driver.name);
  const external = accounts.filter((a) => !a.builtin);

  return <div className="h-full overflow-y-auto"><div className="page-content settings-form">
    <a className="btn-ghost self-start" href={href("channels")}><ArrowLeft className="h-4 w-4" />渠道</a>
    <header className="page-heading"><h1>接待分配</h1><DeviceBadge name={conn.name} platform={conn.platform} /></header>
    {error ? <p role="alert">{error} <button type="button" className="btn-outline" onClick={reload}>重试</button></p>
      : !agents ? <Spinner /> : !agent ? <Empty title="暂无员工" /> : <>
        <FieldShell label="接待员工">
          <Select aria-label="接待员工" value={agent.id} onChange={setAgentId}
            options={agents.map((a) => ({ value: a.id, label: a.name }))} />
        </FieldShell>
        <ChannelRoutingForm key={agent.id} conn={conn} agent={agent} platforms={[...names]} accounts={external} reload={reload} />
      </>}
  </div></div>;
}

function ChannelRoutingForm({ conn, agent, platforms, accounts, reload }: {
  conn: DeviceConn; agent: AgentSummary; platforms: [string, string][]; accounts: ChannelAccount[]; reload: () => unknown;
}) {
  const [changes, setChanges] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const choice = (key: string, name: string) => <label key={key} className="check-row">
    <input type="checkbox" checked={changes[key] ?? agent.channels.includes(key)}
      onChange={(e) => setChanges({ ...changes, [key]: e.target.checked })} />{name}
  </label>;
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !conn.canOperate) return;
    setBusy(true);
    const generation = conn.generation;
    try {
      const current = await conn.client.agent(agent.id);
      if (!conn.canOperate || generation !== conn.generation) throw new Error("设备连接已变化，请重试");
      const next = new Set(current.channels);
      for (const [id, on] of Object.entries(changes)) {
        if (on) next.add(id);
        else next.delete(id);
      }
      await conn.client.patchAgent(agent.id, { channels: [...next], expected_settings_revision: current.settings_revision });
      await reload();
      setChanges({});
      toast("接待分配已保存", "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return <form onSubmit={save}><fieldset disabled={!conn.canOperate || busy} className="flex flex-col gap-5">
    <fieldset className="channel-fieldset"><legend>按平台</legend>{platforms.map(([key, name]) => choice(key, name))}</fieldset>
    {accounts.length > 0 && <fieldset className="channel-fieldset"><legend>指定账号（优先于平台）</legend>
      {accounts.map((a) => choice(a.id, a.name))}
    </fieldset>}
    <button className="btn-primary self-start" disabled={!Object.keys(changes).length}>保存分配</button>
  </fieldset></form>;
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

function AddChannelModal({
  targets,
  initialDriver,
  onClose,
  reload,
}: {
  targets: { conn: DeviceConn; data: { drivers: ChannelDriver[] } | null }[];
  initialDriver: string;
  onClose: () => void;
  reload: (conn: DeviceConn) => Promise<void>;
}) {
  const eligible = targets.filter(({ data }) => !initialDriver || data?.drivers.some((d) => d.id === initialDriver && d.implemented));
  const [target, setTarget] = useState(eligible.length === 1 ? eligible[0].conn.identityKey : "");
  const selected = eligible.find(({ conn }) => conn.identityKey === target);
  const drivers = (selected?.data?.drivers ?? []).filter((d) => !d.builtin && d.implemented);
  const [pickedDriver, setDriverId] = useState(initialDriver);
  const driverId = drivers.find((d) => d.id === pickedDriver)?.id ?? drivers[0]?.id ?? "";
  const [name, setName] = useState("");
  const [accountId, setAccountId] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [config, setConfig] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const driver = drivers.find((d) => d.id === driverId);
  const required = driver?.config_schema.filter((f) => f.required) ?? [];
  const optional = driver?.config_schema.filter((f) => !f.required) ?? [];

  const pick = (id: string) => {
    if (id === driverId) return;
    setDriverId(id);
    setConfig({});
    setError("");
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const conn = selected?.conn;
    if (busy || !driver || !conn?.canOperate) return;
    if (!name.trim()) return setError("请输入账号名称");
    setBusy(true);
    setError("");
    try {
      const generation = conn.generation;
      const created = await conn.client.createChannel({
        driver: driver.id,
        name: name.trim(),
        id: accountId.trim() || undefined,
        enabled,
        config,
      });
      await reload(conn);
      onClose();
      if (conn.generation === generation) go("channels", created.id, conn.key);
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
      <div className="mb-5">
        <FieldShell label="托管设备" required>
          <select className="input" aria-label="托管设备" value={selected ? target : ""} disabled={busy} onChange={(event) => {
            setTarget(event.target.value);
            setDriverId(initialDriver);
            setConfig({});
            setError("");
          }}>
            <option value="" disabled>选择设备</option>
            {eligible.map(({ conn }) => <option key={conn.identityKey} value={conn.identityKey}>{conn.name}</option>)}
          </select>
        </FieldShell>
      </div>
      {!selected ? (target || !eligible.length) && <p className="text-muted">请选择在线且可操作的设备。</p> : (
        <form onSubmit={submit} className="flex flex-col gap-5">
          <div role="radiogroup" aria-label="平台" className={cx("grid gap-2", drivers.length > 1 && "grid-cols-2", drivers.length > 2 && "sm:grid-cols-3")}>
            {drivers.map((d) => {
              const on = d.id === driverId;
              return (
                <button
                  key={d.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  className={cx("kind-option min-h-12", on && "kind-option-on")}
                  onClick={() => pick(d.id)}
                >
                  <ChannelMark id={d.id} type={d.channel_type} icon={d.icon} size={28} />
                  <span className="min-w-0 flex-1 truncate font-medium">{d.name}</span>
                  <span className={cx("choice-radio", on && "choice-radio-on")} aria-hidden />
                </button>
              );
            })}
          </div>

          <div key={driverId} className="anim-in flex flex-col gap-5">
            <FieldShell label="账号名称" required>
              <input
                name="name"
                data-autofocus
                required
                autoComplete="off"
                className="input"
                placeholder={driver ? `如：${driver.name}主号` : ""}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </FieldShell>

            {required.length > 0 && (
              <fieldset className="channel-fieldset">
                <legend>连接凭据</legend>
                <p className="text-2xs text-muted">{driver?.channel_type === "wechat" ? "填写托管设备能访问的 MimicWX 服务地址。添加后在此控制台完成扫码。" : "从平台的应用管理后台复制以下凭据。保存后由所选设备连接。"}</p>
                <ChannelSchemaFields schema={required} values={config} onChange={setField} />
              </fieldset>
            )}

            <AdvancedFields summary={advancedSummary(optional, config)}>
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
            </AdvancedFields>
          </div>

          {error && <p className="text-danger" role="alert">{error}</p>}
          <div className="-mx-4 -mb-4 flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3">
            <label className="check-row">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              创建后立即启用
            </label>
            <div className="flex gap-2">
              <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>取消</button>
              <button className="btn-primary" disabled={busy}>{busy && <Spinner />}添加账号</button>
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
  reload,
}: {
  account: ChannelAccount;
  driver?: ChannelDriver;
  reload: () => Promise<void>;
}) {
  const { device, client, conn } = useScope();
  const readOnly = !conn?.canOperate;
  const [showLogin, setShowLogin] = useState(false);
  const [name, setName] = useState(account.name);
  const [fields, setFields] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [remove, setRemove] = useState(false);
  const [error, setError] = useState("");

  const schema = account.config_schema;
  const requiredFields = schema.filter((f) => f.required);
  const optionalFields = schema.filter((f) => !f.required);
  const dirty = name.trim() !== account.name || Object.keys(fields).length > 0;
  const hasModeField = schema.some((f) => f.name === "connection_mode");
  const mode = String(account.config.connection_mode ?? "");
  const webhookUrl = account.webhook_path && (!hasModeField || mode === "webhook")
    ? `${client.base() || location.origin}${account.webhook_path}`
    : "";
  const summary = accessSummary(account);

  const runAction = async (action: "enable" | "disable" | "reconnect" | "login" | "logout") => {
    if (actionBusy || readOnly) return;
    setActionBusy(true);
    try {
      if (action === "enable") await client.enableChannel(account.id);
      if (action === "disable") await client.disableChannel(account.id);
      if (action === "reconnect") {
        await client.reconnectChannel(account.id);
        toast("已重新连接", "ok");
      }
      if (action === "login") {
        setShowLogin(true);
        await client.loginChannel(account.id);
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

  return (
    <div className="h-full overflow-y-auto">
      <div className="page-content settings-form">
        <div className="flex flex-col gap-4">
          <a className="btn-ghost -ml-2.5 self-start" href={href("channels", undefined, device)}>
            <ArrowLeft className="h-4 w-4" />
            渠道
          </a>
          <header className="flex flex-wrap items-center gap-x-4 gap-y-3">
            <ChannelMark id={account.driver} type={account.channel_type} icon={account.icon || driver?.icon} size={40} muted={!account.enabled} />
            <div className="min-w-0 flex-1">
              <h1 className="break-words text-[22px] font-semibold leading-7 tracking-tight">{account.name}</h1>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-muted">
                {conn && <DeviceBadge name={conn.name} platform={conn.platform} offline={conn.status.phase !== "online"} />}
                <span>{account.driver_name}</span>
                <span className="font-mono text-faint" translate="no">{account.id}</span>
                <span className="text-line" aria-hidden>|</span>
                <ChannelStatusBadge status={account.status} />
                {summary && !account.builtin && <span className="font-mono text-faint" translate="no">{summary}</span>}
              </div>
            </div>
            {account.builtin ? (
              <span className="text-2xs text-faint">内置常驻</span>
            ) : readOnly ? (
              <ReadOnlyBadge />
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                {account.capabilities.qr_login && account.enabled && account.status !== "connected" && (
                  <button type="button" className="btn-outline" disabled={actionBusy} onClick={() => runAction("login")}>
                    <QrCode className="h-3.5 w-3.5" />
                    扫码登录
                  </button>
                )}
                {(account.status === "connected" || account.status === "qr_pending") && account.capabilities.qr_login && (
                  <button type="button" className="btn-outline" disabled={actionBusy} onClick={() => runAction("logout")}>
                    <LogOut className="h-3.5 w-3.5" />
                    退出登录
                  </button>
                )}
                <button type="button" className="btn-outline" disabled={actionBusy || !account.enabled} onClick={() => runAction("reconnect")}>
                  <RefreshCw className={cx("h-3.5 w-3.5", actionBusy && "animate-spin")} />
                  重连
                </button>
                <span className="mx-1 h-5 w-px bg-line" aria-hidden />
                <Switch
                  label={`启用 ${account.name}`}
                  checked={account.enabled}
                  disabled={actionBusy}
                  onChange={(on) => runAction(on ? "enable" : "disable")}
                />
              </div>
            )}
          </header>

          {account.error && <div className="channel-alert" role="alert">{account.error}</div>}

          {webhookUrl && (
            <div className="channel-copybar">
              <span className="shrink-0 text-2xs text-faint">回调地址</span>
              <code className="min-w-0 flex-1 truncate text-[12px]" title={webhookUrl}>{webhookUrl}</code>
              <button type="button" className="icon-btn h-7 w-7 shrink-0" onClick={copyWebhook} aria-label="复制回调地址" title="复制">
                <Copy className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>

        {!account.builtin && (
          <section>
            <form className="flex flex-col gap-6" onSubmit={submit}>
              <fieldset className="channel-fieldset">
                <legend>基本信息</legend>
                <FieldShell label="账号名称" required>
                  <input className="input" name="name" required value={name} onChange={(e) => setName(e.target.value)} />
                </FieldShell>
              </fieldset>
              {requiredFields.length > 0 && (
                <fieldset className="channel-fieldset">
                  <legend>凭据</legend>
                  <ChannelSchemaFields schema={requiredFields} savedConfig={account.config} values={fields} onChange={setField} />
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

      {showLogin && conn?.canOperate && <ChannelLoginModal account={account} conn={conn} close={() => setShowLogin(false)} />}
      <Modal open={remove} title={`删除「${account.name}」？`} onClose={() => !busy && setRemove(false)}>
        <p className="text-muted">删除后将断开连接并清理该账号本地登录态，历史会话保留。</p>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className="btn-ghost" disabled={busy} onClick={() => setRemove(false)}>取消</button>
          <button
            type="button"
            className="btn-danger"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await client.deleteChannel(account.id);
                go("channels", undefined, device);
                void reload();
                toast("渠道账号已删除", "ok");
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


function ChannelLoginModal({ account, conn, close }: { account: ChannelAccount; conn: DeviceConn; close: () => void }) {
  const [challenge, setChallenge] = useState<{ qr_payload?: string; message?: string }>();
  const pending = account.status !== "connected" && account.status !== "connecting" && account.enabled;
  const desktopUrl = typeof account.config.novnc_url === "string" && /^https?:\/\//i.test(account.config.novnc_url)
    ? account.config.novnc_url : "";
  useEffect(() => {
    if (!pending || account.channel_type !== "wechat") return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const generation = conn.generation;
      try {
        const result = await conn.client.channelLoginChallenge(account.id);
        if (active && generation === conn.generation) setChallenge(result);
      } catch (e) {
        if (active && generation === conn.generation) setChallenge({ message: errText(e) });
      }
      if (active) timer = setTimeout(refresh, 5000);
    };
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [account.id, account.channel_type, conn, pending]);

  return <Modal open onClose={close} title="扫码登录">
    <div className="flex flex-col items-start gap-4">
      <DeviceBadge name={conn.name} platform={conn.platform} />
      {account.status === "connected" ? <p role="status">已登录</p>
        : account.status === "connecting" ? <p role="status">正在连接渠道…</p>
        : pending && <>
          {challenge?.qr_payload ? <>
            <p>打开手机微信扫一扫，扫描下方二维码后在手机上确认登录。</p>
            <div className="self-center rounded-lg bg-white p-3"><QRCode value={challenge.qr_payload} size={220} label="微信登录二维码" /></div>
          </> : account.login_state.qr_url ? <>
            <p>用手机扫描下方二维码，按平台提示确认登录。</p>
            <img src={conn.client.absUrl(account.login_state.qr_url)} alt="渠道登录二维码" className="h-56 w-56 self-center rounded-lg bg-white p-2 object-contain" />
          </> : <p role="status" className="text-muted">{challenge?.message ?? account.login_state.qr_data ?? "正在等待登录二维码…"}</p>}
          {desktopUrl && <a className="btn-outline" href={desktopUrl} target="_blank" rel="noopener noreferrer">打开微信登录窗口</a>}
          {desktopUrl && !challenge?.qr_payload && <p className="text-2xs text-muted">如果微信要求刷新二维码或填写验证码，请在登录窗口按提示操作。</p>}
        </>}
      <button type="button" className="btn-ghost self-end" onClick={close}>关闭</button>
    </div>
  </Modal>;
}
