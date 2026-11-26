import { useMemo, useState, type FormEvent } from "react";
import { ArrowLeft, BookOpen, CalendarDays, ChevronDown, Copy, Globe, LogOut, Mail, MapPin, MessagesSquare, Play, Plug, Plus, QrCode, RefreshCw, Search, Server, Users, Workflow, type LucideIcon } from "lucide-react";
import { absUrl, api, apiBase, isMock, useConvStore, type AgentSummary, type ChannelAccount, type ChannelAccountStatus, type ChannelDriver, type JsonSchema, type McpSettings, type Plugin, type PluginField, type PluginTool, type ToolResult } from "../core";
import { useChannels, usePlugins } from "../management";
import { cx, Empty, errText, go, href, Modal, Spinner, Switch, TagInput, toast } from "../ui";
import { Field } from "./Inbox";

export type ToolSection = "channels" | "mcp" | "plugins";

const PLUGIN_CATEGORIES = [
  ["all", "全部"], ["enabled", "已启用"], ["knowledge", "知识"], ["rider", "骑手"],
  ["communication", "沟通"], ["workflow", "流程"], ["map", "地图"], ["calendar", "日历"], ["email", "邮箱"],
] as const;

const CHANNEL_FALLBACKS: Plugin[] = [
  ["web-channel", "网页会话", "channel", "接收和发送网页控制台的骑手会话消息。", "enabled"],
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
  const [failed, setFailed] = useState(false);
  const Icon = ICONS[plugin.category] ?? Plug;
  const url = /^(https?:\/\/|\/(?!\/))/i.test(plugin.icon);
  return <span aria-hidden className="plugin-icon">
    {url && !failed ? <img src={absUrl(plugin.icon)} alt="" width={22} height={22} className="rounded object-contain" onError={() => setFailed(true)} />
      : plugin.icon && !url ? <span>{plugin.icon}</span> : <Icon className="h-[19px] w-[19px]" />}
  </span>;
}

function PluginStatus({ status }: { status: Plugin["status"] }) {
  return <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs text-muted">
    <span className={cx("h-1.5 w-1.5 rounded-full", status === "enabled" ? "bg-ok" : status === "error" ? "bg-danger" : status === "needs_auth" ? "bg-warn" : "bg-faint")} />
    {STATUS[status]}
  </span>;
}

export default function Tools({ section = "plugins", routeId, agents }: { section?: ToolSection; routeId?: string; agents: AgentSummary[] }) {
  if (section === "channels") {
    return <ChannelsView routeId={routeId} agents={agents} />;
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
        key={current.id}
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
          {section === "mcp" && (
            <button type="button" className="btn-primary" onClick={() => setAdd(true)}>
              <Plus className="h-4 w-4" />
              添加 MCP 服务
            </button>
          )}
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
                {PLUGIN_CATEGORIES.map(([key, label]) => (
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
            <a className="btn-outline" href={href(section)}>返回{meta.title}</a>
          </Empty>
        ) : !filtered.length ? (
          <Empty icon={<SectionIcon className="h-6 w-6" />} title={keyword || (section === "plugins" && filter !== "all") ? `没有匹配的${meta.title}` : meta.empty}>
            {section === "mcp" && !keyword && (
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
                      <a className="plugin-card-link" href={href(section, p.id)}>{p.name}</a>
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
      {add && <AddMcp onClose={() => setAdd(false)} reload={reload} />}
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
  const [busy, setBusy] = useState(false);
  const [disconnect, setDisconnect] = useState(false);
  const enabled = plugin.status === "enabled";
  const needsConfig = plugin.auth !== "none" && plugin.config_schema.some((f) => f.required && (plugin.config[f.name] == null || plugin.config[f.name] === ""));

  const openConfig = () => {
    if (compact) go(section, plugin.id);
    else document.getElementById("plugin-configuration")?.querySelector<HTMLInputElement>("input")?.focus();
  };

  const run = async (action: "enable" | "disable" | "connect" | "disconnect" | "reconnect") => {
    if (busy) return;
    setBusy(true);
    try {
      if (action === "connect") {
        if (needsConfig) { openConfig(); return; }
        const { auth_url } = await api.connectPlugin(plugin.id);
        if (isMock()) {
          void reload();
          go(section, plugin.id);
          return;
        }
        const url = new URL(auth_url, location.href);
        if (!/^https?:$/.test(url.protocol)) throw new Error("授权链接无效");
        if (window.pcaDesktop) window.open(url.href, "_blank", "noopener,noreferrer");
        else location.assign(url.href);
        return;
      }
      if (action === "enable" || action === "reconnect") await api.enablePlugin(plugin.id);
      if (action === "disable") await api.disablePlugin(plugin.id);
      if (action === "disconnect") await api.disconnectPlugin(plugin.id);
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
            disabled={busy}
            aria-label={`重连 ${plugin.name}`}
            title="重连"
          >
            <RefreshCw className={cx("h-3.5 w-3.5", busy && "animate-spin")} />
          </button>
        )}
        <Switch label={`启用 ${plugin.name}`} checked={enabled || plugin.status === "error"} disabled={busy} onChange={(on) => run(on ? "enable" : "disable")} />
      </div>
    );
  }
  if (plugin.id === "web-channel") {
    return <span className="quiet-badge">内置常驻</span>;
  }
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
  const [remove, setRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const sectionTitle = SECTION_META[section].title;

  return (
    <div className="h-full overflow-y-auto">
      <div className="page-content settings-form">
        <a className="btn-ghost -ml-2 self-start" href={href(section)}>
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
          {!directoryOnly && <PluginAction plugin={plugin} section={section} reload={reload} />}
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
        {plugin.kind === "mcp" && (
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
                await api.deletePlugin(plugin.id);
                go("mcp");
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
    if (busy) return;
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
      await api.patchPlugin(plugin.id, patch);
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
            <select className="input" name="transport" value={transport} onChange={(e) => setTransport(e.target.value as McpSettings["transport"])}>
              <option value="stdio">本地进程（stdio）</option>
              <option value="http">Streamable HTTP</option>
            </select>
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
        <button className="btn-primary self-start" disabled={busy || !dirty}>
          {busy && <Spinner />}
          保存并重连
        </button>
      </form>
    </section>
  );
}

function PluginConfiguration({ plugin, reload }: { plugin: Plugin; reload: () => Promise<void> }) {
  const [fields, setFields] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.patchPlugin(plugin.id, fields);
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
          {field.options?.length && !field.secret ? <select className="input" required={required} name={field.name} value={value} onChange={(e) => set(e.target.value)}>
            <option value="">请选择</option>
            {field.options.map((option) => <option key={option}>{option}</option>)}
          </select> : <input className="input" required={required} name={field.name} value={value}
            type={field.secret ? "password" : ["integer", "number"].includes(field.type) ? "number" : ["url", "email"].includes(field.type) ? field.type : "text"}
            step={field.type === "integer" ? 1 : "any"} autoComplete={field.secret ? "new-password" : "off"} spellCheck={!field.secret}
            onChange={(e) => set(e.target.type === "number" && e.target.value !== "" ? e.target.valueAsNumber : e.target.value)} />}
        </Field>;
      })}
      {error && <p className="text-danger" role="alert">{error}</p>}
      <button className="btn-primary self-start" disabled={busy || Object.keys(fields).length === 0}>{busy && <Spinner />}保存配置</button>
    </form>
  </section>;
}

function AddMcp({ onClose, reload }: { onClose: () => void; reload: () => Promise<void> }) {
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
      const plugin = await api.createMcp(config);
      await reload();
      onClose();
      if (plugin?.id) go("mcp", plugin.id);
      toast("MCP 服务器已添加", "ok");
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  };
  return <Modal open onClose={() => !busy && onClose()} title="添加 MCP 服务" width={520}>
    <form onSubmit={submit} className="space-y-4">
      <Field label="名称" required><input name="name" data-autofocus autoComplete="off" required className="input" /></Field>
      <Field label="传输方式"><select name="transport" className="input" value={transport} onChange={(e) => setTransport(e.target.value as McpSettings["transport"])}>
        <option value="stdio">本地进程（stdio）</option><option value="http">Streamable HTTP</option>
      </select></Field>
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
  const convs = useConvStore((s) => s.convs);
  const contacts = useMemo(() => (convs ?? []).map((c) => ({ id: c.contact_id, name: c.name })), [convs]);

  const set = (k: string, v: unknown) =>
    setVals((p) => {
      const n = { ...p };
      if (v === undefined || v === "") delete n[k];
      else n[k] = v;
      return n;
    });

  const run = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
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
      const data = await api.runTool(tool.name, args, contactId || undefined);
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
        <ParamRow name="contact_id" hint="上下文骑手">
          <select className="input" value={contactId} onChange={(e) => setContactId(e.target.value)} aria-label="上下文骑手">
            <option value="">不指定</option>
            {contacts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}（{c.id}）
              </option>
            ))}
          </select>
        </ParamRow>
        <div className="h-px bg-line" />
        {props.length === 0 && <p className="text-2xs text-faint">无参数</p>}
        {props.map(([k, s]) => (
          <ParamRow key={k} name={k} type={typeOf(s)} required={required.has(k)} hint={s.description}>
            <ParamInput name={k} schema={s} value={vals[k]} raw={raw[k]} onValue={(v) => set(k, v)} onRaw={(t) => setRaw((r) => ({ ...r, [k]: t }))} />
          </ParamRow>
        ))}
        <div className="flex items-center gap-2 pt-1">
          <button className={tool.writes ? "btn-danger" : "btn-primary"} disabled={busy}>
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
        <div className="font-mono text-[12.5px] text-fg">
          {name}
          {required && <span className="text-danger"> *</span>}
        </div>
        {type && <div className="font-mono text-[10.5px] text-faint">{type}</div>}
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
      <select
        className="input"
        aria-label={name}
        value={value === undefined || value === null ? "" : String(value)}
        onChange={(e) => onValue(e.target.value === "" ? undefined : schema.enum!.find((x) => String(x) === e.target.value))}
      >
        <option value="">—</option>
        {schema.enum.filter((x) => x !== null).map((o) => (
          <option key={String(o)} value={String(o)}>
            {String(o)}
          </option>
        ))}
      </select>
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

const CHANNEL_STATUS_META: Record<ChannelAccountStatus, { label: string; dot: string }> = {
  connected: { label: "已连接", dot: "bg-ok" },
  connecting: { label: "连接中", dot: "bg-warn" },
  qr_pending: { label: "待扫码", dot: "bg-warn" },
  needs_auth: { label: "待配置", dot: "bg-warn" },
  disconnected: { label: "未连接", dot: "bg-faint" },
  disabled: { label: "已停用", dot: "bg-faint" },
  error: { label: "异常", dot: "bg-danger" },
};

const DEFAULT_MODE_LABELS: Record<"bot" | "draft" | "human", string> = {
  bot: "AI 自动回复",
  draft: "AI 审阅模式",
  human: "人工接待",
};

function ChannelStatusBadge({ status }: { status: ChannelAccountStatus }) {
  const meta = CHANNEL_STATUS_META[status] ?? { label: status, dot: "bg-faint" };
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs text-muted">
      <span className={cx("h-1.5 w-1.5 rounded-full", meta.dot)} />
      {meta.label}
    </span>
  );
}

function ChannelIcon({ icon }: { icon: string }) {
  const [failed, setFailed] = useState(false);
  const url = /^(https?:\/\/|\/(?!\/))/i.test(icon);
  return (
    <span aria-hidden className="plugin-icon">
      {url && !failed ? (
        <img src={absUrl(icon)} alt="" width={22} height={22} className="rounded object-contain" onError={() => setFailed(true)} />
      ) : icon && !url ? (
        <span>{icon}</span>
      ) : (
        <Globe className="h-[19px] w-[19px]" />
      )}
    </span>
  );
}

function ChannelsView({ routeId, agents }: { routeId?: string; agents: AgentSummary[] }) {
  const { accounts, drivers, error, reload } = useChannels();
  const [q, setQ] = useState("");
  const [addDriver, setAddDriver] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const current = accounts?.find((a) => a.id === routeId);
  if (current) {
    const driver = drivers?.find((d) => d.id === current.driver);
    return <ChannelAccountDetail key={current.id} account={current} driver={driver} agents={agents} reload={reload} />;
  }

  const externalDrivers = (drivers ?? []).filter((d) => !d.builtin);
  const creatableDrivers = externalDrivers.filter((d) => d.implemented);
  const keyword = q.trim().toLowerCase();
  const filteredAccounts = accounts?.filter((a) => {
    if (!keyword) return true;
    return [a.name, a.id, a.driver_name, a.channel_type, a.login_state.account_label ?? ""].join(" ").toLowerCase().includes(keyword);
  });

  const runQuick = async (account: ChannelAccount, action: "enable" | "disable" | "reconnect") => {
    if (busyId) return;
    setBusyId(account.id);
    try {
      if (action === "enable") await api.enableChannel(account.id);
      if (action === "disable") await api.disableChannel(account.id);
      if (action === "reconnect") {
        await api.reconnectChannel(account.id);
        toast("已重新连接", "ok");
      }
      await reload();
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="page-content page-wide">
        <header className="page-heading">
          <h1>渠道</h1>
          <button
            type="button"
            className="btn-primary"
            disabled={creatableDrivers.length === 0}
            title={creatableDrivers.length === 0 ? "暂无可添加的外部渠道驱动" : undefined}
            onClick={() => setAddDriver(creatableDrivers[0]?.id ?? "")}
          >
            <Plus className="h-4 w-4" />
            添加渠道账号
          </button>
        </header>

        {accounts && accounts.length > 0 && (
          <div className="plugin-toolbar">
            <label className="relative block w-full sm:w-64">
              <Search className="search-icon" />
              <input
                type="search"
                name="channels-search"
                className="input pl-8"
                aria-label="搜索渠道账号…"
                placeholder="搜索渠道账号…"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </label>
          </div>
        )}

        {error ? (
          <p role="alert" className="text-danger">{error} <button className="btn-outline" onClick={reload}>重试</button></p>
        ) : !filteredAccounts ? (
          <Spinner />
        ) : routeId ? (
          <Empty title="未找到渠道账号">
            <a className="btn-outline" href={href("channels")}>返回渠道</a>
          </Empty>
        ) : (
          <div className="space-y-8">
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">已接入账号</h2>
                <span className="text-2xs text-muted">{filteredAccounts.length} 个</span>
              </div>
              {!filteredAccounts.length ? (
                <Empty icon={<Globe className="h-6 w-6" />} title="没有匹配的渠道账号" />
              ) : (
                <ul className="plugin-grid">
                  {filteredAccounts.map((acc) => {
                    const busy = busyId === acc.id;
                    return (
                      <li key={acc.id} className="plugin-card">
                        <div className="flex items-center gap-3">
                          <ChannelIcon icon={acc.icon} />
                          <div className="min-w-0 flex-1">
                            <h3 className="truncate font-semibold" title={acc.name}>
                              <a className="plugin-card-link" href={href("channels", acc.id)}>{acc.name}</a>
                            </h3>
                            <div className="mt-0.5 flex items-center gap-1.5 text-2xs text-muted">
                              <span>{acc.driver_name}</span>
                              <span>·</span>
                              <span className="truncate font-mono" translate="no">{acc.id}</span>
                            </div>
                          </div>
                          {acc.builtin ? (
                            <span className="quiet-badge relative z-10">内置</span>
                          ) : (
                            <div className="relative z-10 flex items-center gap-1.5">
                              {acc.enabled && (
                                <button
                                  type="button"
                                  className="icon-btn h-7 w-7"
                                  disabled={busy}
                                  aria-label={`重连 ${acc.name}`}
                                  title="重连"
                                  onClick={() => runQuick(acc, "reconnect")}
                                >
                                  <RefreshCw className={cx("h-3.5 w-3.5", busy && "animate-spin")} />
                                </button>
                              )}
                              <Switch
                                label={`启用 ${acc.name}`}
                                checked={acc.enabled}
                                disabled={busy}
                                onChange={(on) => runQuick(acc, on ? "enable" : "disable")}
                              />
                            </div>
                          )}
                        </div>
                        {acc.error ? (
                          <p className="line-clamp-2 text-[13px] leading-5 text-danger">{acc.error}</p>
                        ) : acc.login_state.account_label ? (
                          <p className="truncate text-[13px] leading-5 text-muted">{acc.login_state.account_label}</p>
                        ) : null}
                        <div className="mt-auto flex items-center justify-between gap-2 border-t border-line pt-3">
                          <ChannelStatusBadge status={acc.status} />
                          <span className="text-2xs text-muted">{DEFAULT_MODE_LABELS[acc.default_status]}</span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            {externalDrivers.length > 0 && (
              <section className="space-y-3">
                <h2 className="text-sm font-semibold">渠道驱动</h2>
                <ul className="plugin-grid">
                  {externalDrivers.map((drv) => (
                    <li key={drv.id} className="plugin-card">
                      <div className="flex items-center gap-3">
                        <ChannelIcon icon={drv.icon} />
                        <div className="min-w-0 flex-1">
                          <h3 className="truncate font-semibold">{drv.name}</h3>
                          <span className="text-2xs font-mono text-faint" translate="no">{drv.id}</span>
                        </div>
                        {drv.implemented ? (
                          <button
                            type="button"
                            className="btn-outline relative z-10"
                            onClick={() => setAddDriver(drv.id)}
                          >
                            <Plus className="h-3.5 w-3.5" />
                            添加账号
                          </button>
                        ) : (
                          <span className="quiet-badge">开发中</span>
                        )}
                      </div>
                      <p className="line-clamp-2 text-[13px] leading-5 text-muted">{drv.description}</p>
                      <div className="mt-auto flex items-center justify-between gap-2 border-t border-line pt-3 text-2xs text-muted">
                        <span>{drv.implemented ? "支持多账号并行" : "待接入驱动"}</span>
                        <span>{drv.account_count} 个账号</span>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
      </div>

      {addDriver !== null && (
        <AddChannelModal
          drivers={creatableDrivers}
          initialDriver={addDriver}
          onClose={() => setAddDriver(null)}
          reload={reload}
        />
      )}
    </div>
  );
}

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
  return (
    <>
      {schema.map((field) => {
        const hasSavedSecret = !!field.secret && savedConfig?.[field.name] === "***";
        const current = field.secret ? values[field.name] : values[field.name] ?? savedConfig?.[field.name];
        const required = !!field.required && !hasSavedSecret;
        if (!field.secret && (field.type === "boolean" || field.type === "bool")) {
          return (
            <label className="check-row" key={field.name}>
              <input
                type="checkbox"
                name={field.name}
                checked={current === true}
                onChange={(e) => onChange(field.name, e.target.checked)}
              />
              {field.label}
            </label>
          );
        }
        const label = field.secret && savedConfig
          ? `${field.label} · ${hasSavedSecret ? "已配置" : "未配置"}`
          : field.label;
        const value = current == null ? "" : String(current);
        return (
          <Field key={field.name} label={label} required={required}>
            {field.options?.length && !field.secret ? (
              <select
                className="input"
                required={required}
                name={field.name}
                value={value}
                onChange={(e) => onChange(field.name, e.target.value)}
              >
                <option value="">请选择</option>
                {field.options.map((option) => (
                  <option key={option} value={option}>{option}</option>
                ))}
              </select>
            ) : (
              <input
                className="input"
                required={required}
                name={field.name}
                value={value}
                placeholder={hasSavedSecret ? "留空保持原配置" : undefined}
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
                spellCheck={!field.secret}
                onChange={(e) =>
                  onChange(
                    field.name,
                    e.target.type === "number" && e.target.value !== "" ? e.target.valueAsNumber : e.target.value,
                  )
                }
              />
            )}
          </Field>
        );
      })}
    </>
  );
}

function AddChannelModal({
  drivers,
  initialDriver,
  onClose,
  reload,
}: {
  drivers: ChannelDriver[];
  initialDriver: string;
  onClose: () => void;
  reload: () => Promise<void>;
}) {
  const [driverId, setDriverId] = useState(initialDriver || drivers[0]?.id || "");
  const [name, setName] = useState("");
  const [accountId, setAccountId] = useState("");
  const [defaultStatus, setDefaultStatus] = useState<"bot" | "draft" | "human">("bot");
  const [enabled, setEnabled] = useState(true);
  const [config, setConfig] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const driver = drivers.find((d) => d.id === driverId);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !driver) return;
    if (!name.trim()) return setError("请输入账号名称");
    setBusy(true);
    setError("");
    try {
      const created = await api.createChannel({
        driver: driver.id,
        name: name.trim(),
        id: accountId.trim() || undefined,
        default_status: defaultStatus,
        enabled,
        config,
      });
      await reload();
      onClose();
      go("channels", created.id);
      toast("渠道账号已添加", "ok");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={() => !busy && onClose()} title="添加渠道账号" width={520}>
      {!drivers.length ? (
        <p className="text-muted">暂无可添加的外部渠道驱动。</p>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="渠道类型" required>
              <select
                className="input"
                name="driver"
                value={driverId}
                onChange={(e) => {
                  setDriverId(e.target.value);
                  setConfig({});
                }}
              >
                {drivers.map((d) => (
                  <option key={d.id} value={d.id}>{d.name}</option>
                ))}
              </select>
            </Field>
            <Field label="默认接待模式">
              <select
                className="input"
                name="default_status"
                value={defaultStatus}
                onChange={(e) => setDefaultStatus(e.target.value as "bot" | "draft" | "human")}
              >
                <option value="bot">AI 自动回复</option>
                <option value="draft">AI 审阅模式</option>
                <option value="human">人工接待</option>
              </select>
            </Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="账号名称" required>
              <input
                name="name"
                data-autofocus
                required
                autoComplete="off"
                className="input"
                placeholder={driver ? `如：${driver.name}-杭州招聘` : ""}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field label="账号 ID（可选）">
              <input
                name="id"
                autoComplete="off"
                spellCheck={false}
                className="input font-mono"
                placeholder="留空自动生成"
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
              />
            </Field>
          </div>
          {driver && driver.config_schema.length > 0 && (
            <ChannelSchemaFields
              schema={driver.config_schema}
              values={config}
              onChange={(k, v) => setConfig((prev) => ({ ...prev, [k]: v }))}
            />
          )}
          <label className="check-row">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            创建后立即启用
          </label>
          {error && <p className="text-danger" role="alert">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>取消</button>
            <button className="btn-primary" disabled={busy}>{busy && <Spinner />}添加</button>
          </div>
        </form>
      )}
    </Modal>
  );
}

function ChannelAccountDetail({
  account,
  driver,
  agents,
  reload,
}: {
  account: ChannelAccount;
  driver?: ChannelDriver;
  agents: AgentSummary[];
  reload: () => Promise<void>;
}) {
  const [name, setName] = useState(account.name);
  const [defaultStatus, setDefaultStatus] = useState<"bot" | "draft" | "human">(account.default_status);
  const [fields, setFields] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [remove, setRemove] = useState(false);
  const [error, setError] = useState("");

  const dirty = name.trim() !== account.name || defaultStatus !== account.default_status || Object.keys(fields).length > 0;
  const webhookUrl = account.webhook_path
    ? `${apiBase() || location.origin}${account.webhook_path}`
    : "";

  const matchedAgents = agents.filter(
    (a) => a.enabled && (a.channels.includes(account.id) || a.channels.includes(account.channel_type)),
  );

  const runAction = async (action: "enable" | "disable" | "reconnect" | "login" | "logout") => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      if (action === "enable") await api.enableChannel(account.id);
      if (action === "disable") await api.disableChannel(account.id);
      if (action === "reconnect") {
        await api.reconnectChannel(account.id);
        toast("已重新连接", "ok");
      }
      if (action === "login") await api.loginChannel(account.id);
      if (action === "logout") {
        await api.logoutChannel(account.id);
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
    if (busy || !dirty) return;
    if (!name.trim()) return setError("账号名称不能为空");
    setBusy(true);
    setError("");
    try {
      const patch: { name?: string; default_status?: "bot" | "draft" | "human"; config?: Record<string, unknown> } = {};
      if (name.trim() !== account.name) patch.name = name.trim();
      if (defaultStatus !== account.default_status) patch.default_status = defaultStatus;
      if (Object.keys(fields).length > 0) patch.config = fields;
      await api.patchChannel(account.id, patch);
      setFields({});
      await reload();
      toast("渠道配置已保存", "ok");
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const copyWebhook = async () => {
    try {
      await navigator.clipboard.writeText(webhookUrl);
      toast("已复制回调地址", "ok");
    } catch {
      toast("复制失败", "error");
    }
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="page-content settings-form">
        <a className="btn-ghost -ml-2 self-start" href={href("channels")}>
          <ArrowLeft className="h-4 w-4" />
          渠道
        </a>
        <header className="flex flex-wrap items-start gap-3">
          <ChannelIcon icon={account.icon} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="break-words text-2xl font-semibold">{account.name}</h1>
              <span className="quiet-badge">{account.driver_name}</span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-2xs text-muted">
              <span className="font-mono" translate="no">{account.id}</span>
              <span>·</span>
              <ChannelStatusBadge status={account.status} />
              {account.login_state.account_label && (
                <>
                  <span>·</span>
                  <span>{account.login_state.account_label}</span>
                </>
              )}
            </div>
            {driver?.description && <p className="mt-1 text-[13px] text-muted">{driver.description}</p>}
          </div>
          {account.builtin ? (
            <span className="quiet-badge">内置常驻</span>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {account.enabled && (
                <button type="button" className="btn-outline" disabled={actionBusy} onClick={() => runAction("reconnect")}>
                  <RefreshCw className={cx("h-3.5 w-3.5", actionBusy && "animate-spin")} />
                  重连
                </button>
              )}
              {account.capabilities.qr_login && account.enabled && (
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
              <Switch
                label={`启用 ${account.name}`}
                checked={account.enabled}
                disabled={actionBusy}
                onChange={(on) => runAction(on ? "enable" : "disable")}
              />
            </div>
          )}
        </header>

        {account.error && <p className="text-danger" role="alert">{account.error}</p>}

        {account.login_state.status === "qr_pending" && (account.login_state.qr_url || account.login_state.qr_data) && (
          <section>
            <h2>扫码登录</h2>
            {account.login_state.qr_url && (
              <img
                src={account.login_state.qr_url}
                alt="渠道登录二维码"
                className="h-48 w-48 rounded-lg border border-line bg-white p-2 object-contain"
              />
            )}
            {account.login_state.qr_data && (
              <pre className="max-w-full overflow-auto rounded-md bg-sunken p-3 font-mono text-2xs">{account.login_state.qr_data}</pre>
            )}
          </section>
        )}

        {webhookUrl && (
          <section>
            <h2>事件回调地址（Webhook）</h2>
            <div className="flex items-center gap-2">
              <input readOnly className="input font-mono text-[12px]" value={webhookUrl} aria-label="Webhook URL" />
              <button type="button" className="btn-outline shrink-0" onClick={copyWebhook}>
                <Copy className="h-3.5 w-3.5" />
                复制
              </button>
            </div>
          </section>
        )}

        {!account.builtin && (
          <section>
            <h2>账号与连接配置</h2>
            <form className="flex flex-col gap-4" onSubmit={submit}>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="账号名称" required>
                  <input className="input" required value={name} onChange={(e) => setName(e.target.value)} />
                </Field>
                <Field label="默认接待模式">
                  <select
                    className="input"
                    value={defaultStatus}
                    onChange={(e) => setDefaultStatus(e.target.value as "bot" | "draft" | "human")}
                  >
                    <option value="bot">AI 自动回复</option>
                    <option value="draft">AI 审阅模式</option>
                    <option value="human">人工接待</option>
                  </select>
                </Field>
              </div>
              {account.config_schema.length > 0 && (
                <ChannelSchemaFields
                  schema={account.config_schema}
                  savedConfig={account.config}
                  values={fields}
                  onChange={(k, v) => setFields((prev) => ({ ...prev, [k]: v }))}
                />
              )}
              {error && <p className="text-danger" role="alert">{error}</p>}
              <button className="btn-primary self-start" disabled={busy || !dirty}>
                {busy && <Spinner />}
                保存配置
              </button>
            </form>
          </section>
        )}

        <section>
          <h2>自动分配 AI 员工</h2>
          <p className="text-[13px] text-muted">
            {matchedAgents.length ? matchedAgents.map((a) => a.name).join("、") : "使用默认 AI 员工"}
          </p>
        </section>

        {!account.builtin && (
          <section className="flex-row items-center justify-between gap-3">
            <h2>删除账号</h2>
            <button type="button" className="btn-outline text-danger" onClick={() => setRemove(true)}>删除</button>
          </section>
        )}
      </div>

      <Modal open={remove} title={`删除「${account.name}」？`} onClose={() => !busy && setRemove(false)}>
        <p className="text-muted">删除后将断开连接并清理该账号本地登录态，骑手历史会话保留。</p>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className="btn-ghost" disabled={busy} onClick={() => setRemove(false)}>取消</button>
          <button
            type="button"
            className="btn-danger"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await api.deleteChannel(account.id);
                go("channels");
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
