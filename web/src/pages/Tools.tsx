import { useMemo, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  BookOpen,
  CalendarDays,
  ChevronDown,
  Globe,
  Mail,
  MapPin,
  MessagesSquare,
  Play,
  Plug,
  Plus,
  Search,
  Server,
  Users,
  type LucideIcon,
} from "lucide-react";
import {
  absUrl,
  api,
  isMock,
  useConvStore,
  type AgentSummary,
  type JsonSchema,
  type McpSettings,
  type Plugin,
  type PluginTool,
  type ToolResult,
} from "../core";
import { usePlugins } from "../management";
import { cx, Empty, errText, go, href, Modal, Spinner, Switch, TagInput, toast } from "../ui";
import { Field } from "./Inbox";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";

const NONE_SENTINEL = "__none__";

const CATEGORIES = [
  ["all", "全部"],
  ["enabled", "已启用"],
  ["knowledge", "知识"],
  ["rider", "骑手"],
  ["communication", "沟通"],
  ["map", "地图"],
  ["calendar", "日历"],
  ["email", "邮箱"],
  ["channel", "渠道"],
  ["mcp", "MCP"],
] as const;

const DIRECTORY_ENTRIES: Plugin[] = [
  ["web-channel", "网页会话", "channel", "接收来自网页的骑手消息。", "enabled"],
  ["qq-channel", "QQ", "channel", "QQ 消息渠道尚未接入。", "disabled"],
  ["wechat-channel", "微信", "channel", "微信消息渠道尚未接入。", "disabled"],
  ["models", "模型服务", "model", "为 AI 员工配置模型与 LoRA。", "enabled"],
].map(([id, name, category, description, status]) => ({
  id,
  name,
  category,
  description,
  status: status as Plugin["status"],
  icon: "",
  version: "",
  kind: "builtin",
  auth: "none",
  config_schema: [],
  config: {},
  tools: [],
}));

const ICONS: Record<string, LucideIcon> = {
  knowledge: BookOpen,
  rider: Users,
  communication: MessagesSquare,
  map: MapPin,
  calendar: CalendarDays,
  email: Mail,
  channel: Globe,
  model: Server,
  mcp: Plug,
  workflow: MessagesSquare,
};
const STATUS = { enabled: "已启用", disabled: "未启用", needs_auth: "需要授权", error: "出错" };

const typeOf = (s: JsonSchema): string => {
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== "null") : s.type;
  return t ?? (s.enum ? "string" : s.properties ? "object" : "string");
};

function PluginIcon({ plugin }: { plugin: Plugin }) {
  const [failed, setFailed] = useState(false);
  const Icon = ICONS[plugin.category] ?? Plug;
  const url = /^(https?:\/\/|\/(?!\/))/i.test(plugin.icon);
  return (
    <span aria-hidden className="plugin-icon">
      {url && !failed ? (
        <img
          src={absUrl(plugin.icon)}
          alt=""
          width={22}
          height={22}
          className="rounded object-contain"
          onError={() => setFailed(true)}
        />
      ) : plugin.icon && !url ? (
        <span>{plugin.icon}</span>
      ) : (
        <Icon className="size-5" strokeWidth={1.75} />
      )}
    </span>
  );
}

function PluginStatus({ status }: { status: Plugin["status"] }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-[13px] text-muted-foreground">
      <span
        className={cx(
          "size-2 rounded-full",
          status === "enabled"
            ? "bg-success"
            : status === "error"
              ? "bg-destructive"
              : status === "needs_auth"
                ? "bg-warning"
                : "bg-faint",
        )}
      />
      {STATUS[status]}
    </span>
  );
}

export default function Tools({ routeId, agents }: { routeId?: string; agents: AgentSummary[] }) {
  const { plugins: remote, error, reload } = usePlugins();
  const supplemental = remote
    ? DIRECTORY_ENTRIES.filter((p) => !remote.some((other) => other.id === p.id || (p.category === "model" && other.category === "model")))
    : [];
  const plugins = remote && [...remote, ...supplemental];
  const directoryOnly = (plugin: Plugin) => supplemental.some((p) => p.id === plugin.id);
  const [filter, setFilter] = useState<string>("all");
  const [q, setQ] = useState("");
  const [add, setAdd] = useState(false);

  const current = plugins?.find((p) => p.id === routeId) ?? plugins?.find((p) => p.tools.some((t) => t.name === routeId));
  if (current) {
    return (
      <PluginDetail
        key={current.id}
        plugin={current}
        agents={agents}
        reload={reload}
        directoryOnly={directoryOnly(current)}
        openTool={current.id !== routeId ? routeId : undefined}
      />
    );
  }

  const keyword = q.trim().toLowerCase();
  const filtered = plugins?.filter((p) => {
    const category = p.category === "mail" ? "email" : p.category === "messaging" ? "communication" : p.category;
    return (
      (filter === "all" ||
        filter === category ||
        (filter === "calendar" && p.id === "outlook") ||
        (filter === "mcp" && p.kind === "mcp") ||
        (filter === "enabled" && p.status === "enabled")) &&
      (!keyword || [p.name, p.description, ...p.tools.map((t) => t.name)].join(" ").toLowerCase().includes(keyword))
    );
  });

  return (
    <div className="h-full overflow-y-auto bg-background">
      <div className="page-content page-wide">
        <header className="page-heading">
          <h1>插件</h1>
          <Button variant="default" onClick={() => setAdd(true)}>
            <Plus strokeWidth={1.75} />
            添加 MCP 服务器
          </Button>
        </header>

        <div className="plugin-toolbar">
          <label className="relative block w-full sm:w-72">
            <Search className="search-icon" />
            <Input
              type="search"
              name="plugin-search"
              className="h-10 bg-muted/40 pl-9"
              aria-label="搜索插件"
              placeholder="搜索插件…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </label>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="插件类别">
            {CATEGORIES.map(([key, label]) => (
              <Button
                key={key}
                type="button"
                variant={filter === key ? "secondary" : "ghost"}
                size="sm"
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
                className={cx(filter === key && "bg-primary-soft text-primary-text hover:bg-primary-soft")}
              >
                {label}
              </Button>
            ))}
          </div>
        </div>

        {error ? (
          <div role="alert" className="flex items-center gap-3 rounded-xl border border-destructive/20 bg-destructive-soft p-4 text-[14px] text-destructive-text">
            <span>{error}</span>
            <Button variant="outline" size="sm" onClick={reload}>
              重试
            </Button>
          </div>
        ) : !filtered ? (
          <div className="flex justify-center py-12 text-muted-foreground">
            <Spinner />
          </div>
        ) : routeId ? (
          <Empty title="未找到插件">
            <Button variant="outline" size="sm" asChild>
              <a href={href("plugins")}>返回插件</a>
            </Button>
          </Empty>
        ) : !filtered.length ? (
          <Empty icon={<Plug className="size-7" />} title={keyword || filter !== "all" ? "没有匹配的插件" : "暂无插件"} />
        ) : (
          <ul className="plugin-grid">
            {filtered.map((p) => (
              <li key={p.id} className="plugin-card">
                <div className="flex items-center gap-3">
                  <PluginIcon plugin={p} />
                  <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold text-foreground" title={p.name}>
                    <a className="plugin-card-link" href={href("plugins", p.id)}>
                      {p.name}
                    </a>
                  </h2>
                  {p.category === "model" ? (
                    <Button variant="secondary" size="sm" asChild className="relative z-10">
                      <a href={href("models")}>管理</a>
                    </Button>
                  ) : (
                    !directoryOnly(p) && <PluginAction plugin={p} reload={reload} compact />
                  )}
                </div>
                <p className="line-clamp-2 text-[14px] leading-relaxed text-muted-foreground">{p.description}</p>
                <div className="mt-auto flex items-center justify-between gap-2 border-t border-border pt-3">
                  <PluginStatus status={p.status} />
                  {p.tools.length > 0 && (
                    <span className="text-[12.5px] text-muted-foreground">
                      {p.tools.length} 个工具{p.status === "needs_auth" && " · 授权后可用"}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      {add && <AddMcp onClose={() => setAdd(false)} reload={reload} />}
    </div>
  );
}

function PluginAction({ plugin, reload, compact }: { plugin: Plugin; reload: () => Promise<void>; compact?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [disconnect, setDisconnect] = useState(false);
  const enabled = plugin.status === "enabled";

  const run = async (action: "enable" | "disable" | "connect" | "disconnect") => {
    if (busy) return;
    setBusy(true);
    try {
      if (action === "connect") {
        if (needsConfig) {
          openConfig();
          return;
        }
        const { auth_url } = await api.connectPlugin(plugin.id);
        if (isMock()) {
          void reload();
          go("plugins", plugin.id);
          return;
        }
        const url = new URL(auth_url, location.href);
        if (!/^https?:$/.test(url.protocol)) throw new Error("授权链接无效");
        if (window.pcaDesktop) window.open(url.href, "_blank", "noopener,noreferrer");
        else location.assign(url.href);
        return;
      }
      if (action === "enable") await api.enablePlugin(plugin.id);
      if (action === "disable") await api.disablePlugin(plugin.id);
      if (action === "disconnect") await api.disconnectPlugin(plugin.id);
      await reload();
      setDisconnect(false);
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const openConfig = () => {
    if (compact) go("plugins", plugin.id);
    else document.getElementById("plugin-configuration")?.querySelector<HTMLInputElement>("input")?.focus();
  };

  const needsConfig =
    plugin.auth !== "none" &&
    plugin.config_schema.some((f) => f.required && (plugin.config[f.name] == null || plugin.config[f.name] === ""));

  if (plugin.kind === "connector" && plugin.auth === "none" && !enabled) {
    return (
      <Button variant="secondary" size="sm" className="relative z-10" disabled title="渠道尚未接入" aria-label={`连接 ${plugin.name}（尚未接入）`}>
        连接
      </Button>
    );
  }
  if (compact && (plugin.auth === "none" || enabled)) {
    return (
      <div className="relative z-10">
        <Switch label={`启用 ${plugin.name}`} checked={enabled} disabled={busy} onChange={(on) => run(on ? "enable" : "disable")} />
      </div>
    );
  }
  return (
    <>
      {plugin.auth === "oauth2" && enabled ? (
        <Button variant="secondary" size="sm" className="relative z-10" onClick={() => setDisconnect(true)} disabled={busy}>
          断开
        </Button>
      ) : plugin.auth === "oauth2" && plugin.account ? (
        <Button variant="secondary" size="sm" className="relative z-10" onClick={() => run("enable")} disabled={busy}>
          {busy && <Spinner className="size-3.5" />}启用
        </Button>
      ) : plugin.auth === "oauth2" ? (
        <Button variant="secondary" size="sm" className="relative z-10" onClick={() => run("connect")} disabled={busy} aria-label={`连接 ${plugin.name}`}>
          {busy && <Spinner className="size-3.5" />}连接
        </Button>
      ) : needsConfig ? (
        <Button variant="secondary" size="sm" className="relative z-10" onClick={openConfig} aria-label={`连接 ${plugin.name}`}>
          连接
        </Button>
      ) : (
        <Button variant="secondary" size="sm" className="relative z-10" onClick={() => run(enabled ? "disable" : "enable")} disabled={busy}>
          {busy && <Spinner className="size-3.5" />}
          {enabled ? "停用" : plugin.auth === "api_key" ? "连接" : "启用"}
        </Button>
      )}
      <Modal open={disconnect} title={`断开「${plugin.name}」？`} onClose={() => !busy && setDisconnect(false)}>
        <p className="text-[14px] text-muted-foreground">断开后，员工将无法使用此账号提供的工具。</p>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setDisconnect(false)} disabled={busy}>
            取消
          </Button>
          <Button variant="destructive-solid" onClick={() => run("disconnect")} disabled={busy}>
            {busy && <Spinner className="size-3.5" />}
            确认断开
          </Button>
        </div>
      </Modal>
    </>
  );
}

function PluginDetail({
  plugin,
  agents,
  reload,
  openTool,
  directoryOnly,
}: {
  plugin: Plugin;
  agents: AgentSummary[];
  reload: () => Promise<void>;
  openTool?: string;
  directoryOnly: boolean;
}) {
  const [remove, setRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <div className="h-full overflow-y-auto bg-background">
      <div className="page-content settings-form">
        <Button variant="ghost" size="sm" asChild className="-ml-2 self-start">
          <a href={href("plugins")}>
            <ArrowLeft strokeWidth={1.75} />
            插件
          </a>
        </Button>
        <header className="flex flex-wrap items-start gap-4">
          <PluginIcon plugin={plugin} />
          <div className="min-w-0 flex-1">
            <h1 className="break-words text-[20px] font-semibold tracking-tight text-foreground sm:text-[22px]">
              {plugin.name}
            </h1>
            <p className="mt-1 text-[14px] text-muted-foreground">{plugin.description}</p>
            <div className="mt-2.5">
              <PluginStatus status={plugin.status} />
            </div>
          </div>
          {plugin.category === "model" ? (
            <Button asChild>
              <a href={href("models")}>管理模型服务</a>
            </Button>
          ) : (
            !directoryOnly && <PluginAction plugin={plugin} reload={reload} />
          )}
        </header>

        {plugin.error && (
          <p className="rounded-xl border border-destructive/20 bg-destructive-soft p-3.5 text-[14px] text-destructive-text" role="alert">
            {plugin.error}
          </p>
        )}

        {plugin.auth === "oauth2" && plugin.account && (
          <section>
            <h2>已连接的账号</h2>
            <p className="break-words text-[14px] text-muted-foreground">{plugin.account}</p>
          </section>
        )}

        {plugin.config_schema.length > 0 && <PluginConfiguration plugin={plugin} reload={reload} />}

        {plugin.tools.length > 0 && (
          <section>
            <h2>提供的工具</h2>
            <div className="divide-y divide-border">
              {plugin.tools.map((tool) => {
                const available = tool.available ?? plugin.status === "enabled";
                const users = agents.filter((a) => a.enabled && (a.tools.includes(tool.name) || a.tools.length === 0));
                return (
                  <details className="group" key={tool.name} open={openTool === tool.name ? true : undefined}>
                    <summary className="flex cursor-pointer list-none items-start gap-3 py-3.5 [&::-webkit-details-marker]:hidden">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="break-all font-mono text-[14px] font-medium text-foreground" translate="no">
                            {tool.name}
                          </span>
                          {tool.writes && <Badge variant="warning">写操作</Badge>}
                        </div>
                        <p className="mt-1 text-[13.5px] text-muted-foreground">{tool.description}</p>
                        <p className="mt-1 text-[12.5px] text-faint">
                          {!available
                            ? plugin.status === "needs_auth"
                              ? "授权后可用"
                              : "启用后可用"
                            : users.length
                              ? users.map((a) => a.name).join("、")
                              : "未分配给员工"}
                        </p>
                      </div>
                      <ChevronDown className="mt-1 size-4 shrink-0 text-faint transition-transform group-open:rotate-180" />
                    </summary>
                    {available ? (
                      <ToolRunner tool={tool} />
                    ) : (
                      <pre
                        aria-label="参数"
                        className="mb-3 max-h-48 overflow-auto rounded-lg bg-muted p-3 font-mono text-[12px] text-muted-foreground"
                      >
                        {JSON.stringify(tool.parameters, null, 2)}
                      </pre>
                    )}
                  </details>
                );
              })}
            </div>
          </section>
        )}

        {plugin.kind === "mcp" && (
          <section className="flex-row items-center justify-between gap-3">
            <h2>删除 MCP 服务器</h2>
            <Button variant="destructive" onClick={() => setRemove(true)}>
              删除
            </Button>
          </section>
        )}
      </div>

      <Modal open={remove} title={`删除「${plugin.name}」？`} onClose={() => !busy && setRemove(false)}>
        <p className="text-[14px] text-muted-foreground">删除后，此服务器的配置和工具将从插件目录移除。</p>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" disabled={busy} onClick={() => setRemove(false)}>
            取消
          </Button>
          <Button
            variant="destructive-solid"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await api.deletePlugin(plugin.id);
                go("plugins");
                void reload();
                toast("MCP 服务器已删除", "ok");
              } catch (e) {
                toast(errText(e), "error");
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <Spinner className="size-3.5" />}
            确认删除
          </Button>
        </div>
      </Modal>
    </div>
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
      toast("插件配置已保存", "ok");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section id="plugin-configuration">
      <h2>配置</h2>
      <form className="flex flex-col gap-4" onSubmit={submit}>
        {plugin.config_schema.map((field) => {
          const set = (value: unknown) => setFields((prev) => ({ ...prev, [field.name]: value }));
          const current = field.secret ? fields[field.name] : fields[field.name] ?? plugin.config[field.name];
          const required = !!field.required && !(field.secret && plugin.config[field.name] === "***");
          if (!field.secret && (field.type === "boolean" || field.type === "bool")) {
            return (
              <label className="check-row" key={field.name}>
                <input
                  type="checkbox"
                  name={field.name}
                  checked={current === true}
                  onChange={(e) => set(e.target.checked)}
                />
                {field.label}
              </label>
            );
          }
          const label = field.secret
            ? `${field.label} · ${plugin.config[field.name] === "***" ? "已配置" : "未配置"}`
            : field.label;
          const value = current == null ? "" : String(current);
          return (
            <Field key={field.name} label={label} required={required}>
              {field.options?.length && !field.secret ? (
                <Select value={value || NONE_SENTINEL} onValueChange={(v) => set(v === NONE_SENTINEL ? "" : v)}>
                  <SelectTrigger className="h-10" aria-label={label}>
                    <SelectValue placeholder="请选择" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={NONE_SENTINEL}>请选择</SelectItem>
                      {field.options.map((option) => (
                        <SelectItem key={option} value={option}>
                          {option}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  className="h-10"
                  required={required}
                  name={field.name}
                  value={value}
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
                    set(e.target.type === "number" && e.target.value !== "" ? e.target.valueAsNumber : e.target.value)
                  }
                />
              )}
            </Field>
          );
        })}
        {error && (
          <p className="text-[13.5px] text-destructive-text" role="alert">
            {error}
          </p>
        )}
        <Button type="submit" className="self-start" disabled={busy || Object.keys(fields).length === 0}>
          {busy && <Spinner className="size-3.5" />}
          保存配置
        </Button>
      </form>
    </section>
  );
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
      config.args = String(data.get("args") ?? "")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const env: Record<string, string> = {};
      for (const line of String(data.get("env") ?? "")
        .split("\n")
        .filter((s) => s.trim())) {
        const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trimStart());
        if (!match) return setError("环境变量请每行输入一个 NAME=value");
        env[match[1]] = match[2];
      }
      if (Object.keys(env).length) config.env = env;
    }
    setBusy(true);
    setError("");
    try {
      const plugin = await api.createMcp(config);
      await reload();
      onClose();
      if (plugin?.id) go("plugins", plugin.id);
      toast("MCP 服务器已添加", "ok");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={() => !busy && onClose()} title="添加 MCP 服务器" width={540}>
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="名称" required>
          <Input name="name" autoComplete="off" required className="h-10" />
        </Field>
        <Field label="传输方式">
          <Select value={transport} onValueChange={(v) => setTransport(v as McpSettings["transport"])}>
            <SelectTrigger className="h-10" aria-label="传输方式">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="stdio">本地命令（stdio）</SelectItem>
                <SelectItem value="http">HTTP</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
        {transport === "http" ? (
          <Field label="服务器 URL" required>
            <Input type="url" name="url" required spellCheck={false} autoComplete="off" className="h-10" placeholder="https://example.com/mcp" />
          </Field>
        ) : (
          <>
            <Field label="启动命令" required>
              <Input name="command" required autoComplete="off" spellCheck={false} className="h-10 font-mono" />
            </Field>
            <Field label="参数（每行一个）">
              <Textarea name="args" rows={2} autoComplete="off" spellCheck={false} className="min-h-16 font-mono text-[13px]" />
            </Field>
            <Field label="环境变量（每行一个 NAME=value）">
              <Textarea name="env" rows={2} autoComplete="off" spellCheck={false} className="min-h-16 font-mono text-[13px]" />
            </Field>
          </>
        )}
        {error && (
          <p className="text-[13.5px] text-destructive-text" role="alert">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" disabled={busy}>
            {busy && <Spinner className="size-3.5" />}
            添加服务器
          </Button>
        </div>
      </form>
    </Modal>
  );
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
    <div className="mb-4 rounded-xl border border-border bg-muted/35 p-4">
      <details className="mb-3">
        <summary className="cursor-pointer text-[13.5px] font-medium text-muted-foreground hover:text-foreground">
          参数 schema
        </summary>
        <pre className="mt-2 max-h-56 overflow-auto rounded-lg bg-background p-3 font-mono text-[12px]" translate="no">
          {JSON.stringify(params, null, 2)}
        </pre>
      </details>
      <form onSubmit={run} className="flex flex-col gap-3.5">
        <ParamRow name="contact_id" hint="上下文骑手">
          <Select value={contactId || NONE_SENTINEL} onValueChange={(v) => setContactId(v === NONE_SENTINEL ? "" : v)}>
            <SelectTrigger aria-label="上下文骑手">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value={NONE_SENTINEL}>不指定</SelectItem>
                {contacts.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}（{c.id}）
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </ParamRow>
        <Separator />
        {props.length === 0 && <p className="text-[13px] text-faint">无参数</p>}
        {props.map(([k, s]) => (
          <ParamRow key={k} name={k} type={typeOf(s)} required={required.has(k)} hint={s.description}>
            <ParamInput
              name={k}
              schema={s}
              value={vals[k]}
              raw={raw[k]}
              onValue={(v) => set(k, v)}
              onRaw={(t) => setRaw((r) => ({ ...r, [k]: t }))}
            />
          </ParamRow>
        ))}
        <div className="flex items-center gap-3 pt-1">
          <Button variant={tool.writes ? "destructive-solid" : "default"} size="sm" disabled={busy}>
            {busy ? <Spinner className="size-3.5" /> : <Play className="size-3.5" />}
            试运行
          </Button>
          {res && (
            <span role="status" className={cx("text-[13px]", res.data?.ok ? "text-success-text" : "text-destructive-text")}>
              {res.data ? (res.data.ok ? "成功" : "失败") : "请求出错"} · {res.ms} ms
            </span>
          )}
        </div>
      </form>

      {res && (
        <pre
          className={cx(
            "mt-4 max-h-[60vh] overflow-auto rounded-lg border p-3.5 font-mono text-[12.5px] leading-relaxed",
            res.data?.ok ? "border-border bg-background" : "border-destructive/25 bg-destructive-soft",
          )}
          aria-label="执行结果"
        >
          {res.err ?? JSON.stringify(res.data, null, 2)}
        </pre>
      )}
    </div>
  );
}

function ParamRow({
  name,
  type,
  required,
  hint,
  children,
}: {
  name: string;
  type?: string;
  required?: boolean;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid gap-1.5 sm:grid-cols-[160px_1fr] sm:gap-3">
      <div className="pt-1.5">
        <div className="font-mono text-[13px] text-foreground">
          {name}
          {required && <span className="text-destructive-text"> *</span>}
        </div>
        {type && <div className="font-mono text-[11px] text-faint">{type}</div>}
      </div>
      <div className="min-w-0">
        {children}
        {hint && <p className="mt-1 text-[12px] text-faint">{hint}</p>}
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
  if (schema.enum) {
    const val = value === undefined || value === null ? NONE_SENTINEL : String(value);
    return (
      <Select
        value={val}
        onValueChange={(v) =>
          onValue(v === NONE_SENTINEL ? undefined : schema.enum!.find((x) => String(x) === v))
        }
      >
        <SelectTrigger aria-label={name}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectItem value={NONE_SENTINEL}>—</SelectItem>
            {schema.enum
              .filter((x) => x !== null)
              .map((o) => (
                <SelectItem key={String(o)} value={String(o)}>
                  {String(o)}
                </SelectItem>
              ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    );
  }
  if (t === "boolean") return <Switch checked={!!value} onChange={onValue} label={name} />;
  if (t === "integer" || t === "number") {
    return (
      <Input
        aria-label={name}
        type="number"
        step={t === "integer" ? 1 : "any"}
        min={schema.minimum}
        max={schema.maximum}
        value={value === undefined ? "" : String(value)}
        onChange={(e) => onValue(e.target.value === "" ? undefined : Number(e.target.value))}
      />
    );
  }
  if (t === "array" && (!schema.items || typeOf(schema.items) === "string")) {
    return (
      <TagInput
        label={name}
        value={Array.isArray(value) ? value.map(String) : []}
        onChange={(v) => onValue(v.length ? v : undefined)}
      />
    );
  }
  if (t === "object" || t === "array") {
    return (
      <Textarea
        className="min-h-24 resize-y font-mono text-[13px]"
        aria-label={name}
        placeholder={t === "object" ? "{ }" : "[ ]"}
        value={raw ?? ""}
        onChange={(e) => onRaw(e.target.value)}
      />
    );
  }
  return <Input aria-label={name} value={value === undefined ? "" : String(value)} onChange={(e) => onValue(e.target.value)} />;
}
