"""工具插件接口：每个插件一个 plugins/<id>/plugin.yaml，用 @tool 声明工具。

工具描述与参数是给模型读的（OpenAI function calling 格式），写清楚“什么时候用 / 什么时候别用”。
运行时依赖通过 ToolContext 注入，工具本身不直接 import 服务器或渠道。
"""

from __future__ import annotations

import importlib
import logging
import os
import secrets
import threading
import time
from dataclasses import dataclass, field, replace
from functools import cache
from pathlib import Path
from typing import Any, Callable, Protocol
from urllib.parse import urlsplit

import yaml

from . import oauth
from .mcp_client import MCPClient, error_detail
from .secrets import read_secrets, set_secret
from .store import Store
from .workspace_config import config as workspace_config
from .workspace import Workspace


class Channel(Protocol):
    """渠道适配器：把消息真正发出去（web 控制台 / 飞书 / QQ …）。"""
    name: str

    def send_text(self, contact_id: str, text: str) -> None: ...

    def send_file(self, contact_id: str, path: str, caption: str = "") -> None: ...


@dataclass
class ToolContext:
    workspace: Workspace
    store: Store
    channels: dict[str, Channel] = field(default_factory=dict)
    contact_id: str | None = None          # 当前对话对象；工具参数没给 contact_id 时用它
    actor: str = "agent"                   # agent（AI）/ human（人工在控制台操作）
    config: dict[str, Any] = field(default_factory=dict)
    plugins: PluginRegistry | None = None
    turn_version: int | None = None
    control_version: int | None = None

    def registry(self) -> PluginRegistry:
        if self.plugins is not None:
            return self.plugins
        registry = getattr(self.workspace, "_standalone_plugins", None)
        if registry is None:
            registry = PluginRegistry(self.workspace.root)
            registry.start()
            self.workspace._standalone_plugins = registry
        return registry

    def turn_current(self) -> bool:
        if self.turn_version is not None and self.store.turn_version(self.contact_id) != self.turn_version:
            return False
        if self.control_version is not None and self.store.control_version(self.contact_id) != self.control_version:
            return False
        return True

    def control_current(self) -> bool:
        if self.control_version is not None and self.store.control_version(self.contact_id) != self.control_version:
            return False
        return True

    def channel_for(self, contact_id: str, *, account_id: str | None = None) -> Channel:
        conv = self.store.ensure_conversation(contact_id)
        explicit = str(account_id or conv.get("channel_account_id") or "").strip()
        if explicit and explicit != "web":
            ch = self.channels.get(explicit)
            if ch is None:
                raise RuntimeError(f"渠道账号不可用或未连接：{explicit}")
            return ch
        ch = self.channels.get(conv["channel"]) or self.channels.get("web")
        if ch is None:
            raise RuntimeError(f"没有可用渠道：{conv['channel']}")
        return ch


class PluginConflict(ValueError):
    pass


class ToolError(Exception):
    """可预期的失败（参数不对、查不到）；内容会原样返回给模型，让它换做法。"""


@dataclass
class Tool:
    name: str
    description: str
    parameters: dict[str, Any]             # JSON Schema（type=object）
    fn: Callable[..., Any]
    writes: bool = False                   # 会改数据或对外发送：前端/审批规则据此提示

    def schema(self) -> dict[str, Any]:
        return {"type": "function", "function": {
            "name": self.name, "description": self.description, "parameters": self.parameters}}

    def __call__(self, ctx: ToolContext, **kwargs: Any) -> dict[str, Any]:
        """统一返回 {"ok": bool, "result"|"error": ...}，异常不外抛给 agent 循环。"""
        try:
            return {"ok": True, "result": self.fn(ctx, **kwargs)}
        except ToolError as e:
            return {"ok": False, "error": str(e)}
        except (ValueError, KeyError, TypeError) as e:
            return {"ok": False, "error": f"{type(e).__name__}: {e}"}


PLUGIN_DIR = Path(__file__).resolve().parents[1] / "plugins"
PUBLIC_FIELDS = ("id", "name", "icon", "category", "description", "version", "kind", "auth", "config_schema")
MCP_FIELDS = ("transport", "command", "args", "url", "env")
log = logging.getLogger(__name__)
REGISTRY: dict[str, Tool] = {}


def tool(name: str, description: str, parameters: dict[str, Any], writes: bool = False):
    def deco(fn: Callable[..., Any]) -> Callable[..., Any]:
        fn.__tool__ = Tool(name, description, parameters, fn, writes)
        return fn
    return deco


@tool(
    "read_skill",
    "按需读取指定业务技能（SOP）的完整步骤与注意事项。当对话命中系统提示列出的某个技能场景时，先调用本工具读取 SOP 正文，再按步骤调用底座工具或回复。",
    {
        "type": "object",
        "properties": {
            "skill_id": {"type": "string", "description": "技能目录中的技能 ID，如 interview-booking"},
        },
        "required": ["skill_id"],
    },
    writes=False,
)
def _read_skill(ctx: ToolContext, skill_id: str = "") -> dict[str, Any]:
    sid = (skill_id or "").strip()
    if not sid:
        raise ToolError("请提供 skill_id")
    allowed = ctx.config.get("allowed_skills")
    if allowed is not None and sid not in allowed:
        raise ToolError(f"当前员工未启用技能：{sid}")
    try:
        skill = ctx.workspace.skill(sid)
    except ValueError as e:
        raise ToolError(str(e)) from None
    if skill is None or not skill["enabled"]:
        raise ToolError(f"技能不存在或已停用：{sid}")
    return skill


READ_SKILL_TOOL: Tool = _read_skill.__tool__


def general_tool(t: Tool) -> Tool:
    """通用预设下改写内置工具说明：不假设对方是骑手、客户或求职者，业务细节交给知识库与员工配置。"""
    from copy import deepcopy

    descriptions = {
        "search_wiki": "按关键词检索公司知识库，返回相关文档小节；需要上下文时用 read_wiki 读取完整文档。对方一次问多个主题时，可在单次调用中用 queries 数组合并检索，不必拆成多轮。涉及业务事实、价格、政策或流程时先查再答。",
        "search_chat_history": "按关键词查找聊天记录。对方提到“之前说过”或需要核对以前聊过的信息时用；AI 只可查询当前会话。",
        "send_message": "所有给对方看的话必须通过 send_message 的 messages 数组按顺序发送；直接输出的纯文本对方看不到。只发纯文本，禁止 Markdown。continuing=false（默认）发完即结束本轮，若还需调用 handoff_human 等工具，必须先调用或与本工具同轮调用，不要先单独发 continuing=false；查知识库查完直接发最终回复，不要先发“我帮你看看/查一下”等过场消息（仅耗时较长时才偶用 continuing=true）。",
        "send_file": "列出可发送的文件，或向当前对方发送指定文件。对方要资料、或文字说明太长时用；简单问题直接用 send_message 回答。",
        "send_map_location": "向对方发送结构化地图定位卡片（如门店、办公点或约定见面地点）。需提供地点名称 title，并传入经纬度 longitude/latitude 或已核实的 address（可配合 city 解析坐标）。发送定位后仍需同轮或随后用 send_message 简短说明。支持定位的渠道发原生位置消息，控制台写入带地图链接的本地卡片。",
        "handoff_human": "把当前会话转给人工同事，之后 AI 不再自动回复。仅在对方明确要求人工、投诉或纠纷、要求破例或特殊安排、超出职责或确需人工协调时使用；常规问题缺细节先问清。转人工时必须与 send_message(..., continuing=false) 同轮调用，或先调用 handoff_human 再调用 send_message(..., continuing=false) 简短告知对方（如“我让同事跟进下”）；不要先单独发送 continuing=false 的 send_message（发完本轮会立刻结束，导致漏掉转人工）。",
        "amap_query": "查询地址、周边设施、距离与出行路线。",
    }
    if t.name not in descriptions:
        return t
    if t.name == "send_map_location":
        return replace(
            t,
            description=descriptions[t.name],
            parameters={
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "地点名称（如门店名、办公楼名或地标）"},
                    "address": {"type": "string", "description": "详细地址；未传经纬度时将通过高德地图解析坐标"},
                    "city": {"type": "string", "description": "可选，所在城市，用于提高地址解析准确度"},
                    "longitude": {"type": "number", "description": "可选，经度（-180 到 180），与 latitude 成对传入时跳过地址解析"},
                    "latitude": {"type": "number", "description": "可选，纬度（-90 到 90），与 longitude 成对传入时跳过地址解析"},
                    "contact_id": {"type": "string", "description": "联系人编号，省略则为当前对话联系人"},
                },
                "required": ["title"],
            },
        )
    params = deepcopy(t.parameters)
    props = params["properties"]
    for prop in props.values():
        if "description" in prop:
            prop["description"] = prop["description"].replace("骑手", "联系人").replace("入职须知", "使用说明")
    if t.name == "search_wiki":
        props["category"] = {"type": ["string", "null"], "description": "按分类编号筛选"}
        props["query"]["description"] = "单主题业务关键词或问题（与 queries 二选一）"
        if "queries" in props:
            props["queries"]["description"] = "多主题批量检索词列表（最多 4 组），一次调用合并去重返回"
    if t.name == "search_chat_history" and "query" in props:
        props["query"]["description"] = "关键词，空格分隔"
    if t.name == "handoff_human" and "urgency" in props:
        props["urgency"]["description"] = "high：投诉、事故或需要马上处理；low：不急的咨询"
    return replace(t, description=descriptions[t.name], parameters=params)


class PluginRegistry:
    """每个工作区独立维护启停状态和工具。模块导入只声明工具，不直接开放调用。"""

    def __init__(self, root: Path | None = None, secrets_file: Path | None = None,
                 publish: Callable[[dict], None] | None = None):
        self.path = root / "plugins.yaml" if root is not None else None
        self.preset = workspace_config(root)["preset"] if root else "rider"
        self.secrets_file = secrets_file
        self._publish = publish
        self._lock = threading.RLock()
        self._oauth = oauth.OAuth()
        self._mcp: dict[str, MCPClient] = {}
        self._tools: dict[str, dict[str, Tool]] = {}
        self._errors: dict[str, str] = {}
        state = yaml.safe_load(self.path.read_text(encoding="utf-8")) if self.path and self.path.exists() else {}
        self._state = (state or {}).get("plugins") or {}
        self._plugins = {}
        for path in sorted(PLUGIN_DIR.glob("*/plugin.yaml")):
            manifest = yaml.safe_load(path.read_text(encoding="utf-8"))
            if manifest["id"] != path.parent.name:
                log.error("插件 ID 与目录名不一致：%s", path)
                continue
            self._plugins[manifest["id"]] = manifest
        for pid, entry in self._state.items():
            if entry.get("kind") == "mcp" and pid not in self._plugins:
                self._plugins[pid] = self._mcp_manifest(pid, entry["name"])

    def start(self) -> None:
        if self.path and not self.path.exists():
            self._save()
        for plugin in self._plugins.values():
            if self._enabled(plugin) or plugin.get("tools"):
                self._activate(plugin)

    def close(self) -> None:
        with self._lock:
            for pid in list(self._mcp):
                self._stop_mcp(pid)

    @staticmethod
    def _mcp_manifest(pid: str, name: str) -> dict:
        return {"id": pid, "name": name, "icon": "🔌", "category": "mcp", "description": "MCP 工具服务器",
                "version": "1.0", "kind": "mcp", "auth": "none", "config_schema": [], "default_enabled": True}

    def _enabled(self, plugin: dict) -> bool:
        pid = plugin["id"]
        default = plugin["default_enabled"]
        if pid in ("riders", "customers"):
            default = pid == ("riders" if self.preset == "rider" else "customers")
        return pid == "web-channel" or self._state.get(pid, {}).get("enabled", default)

    def _plugin(self, pid: str) -> dict:
        if pid not in self._plugins:
            raise KeyError(pid)
        return self._plugins[pid]

    def _save(self) -> None:
        if self.path is None:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".yaml.tmp")
        tmp.write_text(yaml.safe_dump({"plugins": self._state}, allow_unicode=True, sort_keys=False), encoding="utf-8")
        tmp.replace(self.path)

    def _saved_secrets(self, pid: str) -> dict:
        if self.secrets_file is None:
            return {}
        return (read_secrets(self.secrets_file).get("plugins") or {}).get(pid) or {}

    def _write_credentials(self, pid: str, credentials: dict) -> None:
        if self.secrets_file is not None:
            set_secret(self.secrets_file, "plugins", pid, credentials)

    def _config(self, pid: str) -> dict:
        return {**self._state.get(pid, {}).get("config", {}), **self._saved_secrets(pid).get("config", {})}

    def config_for(self, pid: str) -> dict:
        with self._lock:
            return self._config(pid) if self._enabled(self._plugin(pid)) else {}

    def enabled(self, pid: str) -> bool:
        with self._lock:
            return self._enabled(self._plugin(pid))

    def _status(self, plugin: dict) -> str:
        pid = plugin["id"]
        if not self._enabled(plugin):
            return "disabled"
        if pid in self._errors:
            return "error"
        if plugin["auth"] == "oauth2" and not self._saved_secrets(pid).get("token"):
            return "needs_auth"
        if plugin["auth"] == "api_key":
            config = self._config(pid)
            if pid == "amap" and os.environ.get("AMAP_KEY"):
                return "enabled"
            required_fields = [field for field in plugin["config_schema"] if field.get("required")]
            if required_fields:
                if any(not config.get(field["name"]) for field in required_fields):
                    return "needs_auth"
            elif not any(config.get(field["name"]) for field in plugin["config_schema"]):
                return "needs_auth"
        if plugin["kind"] == "connector" and not self._tools.get(pid):
            return "disabled"
        return "enabled"

    def _active_tools(self, plugin: dict) -> dict[str, Tool]:
        status = self._status(plugin)
        # 高德工具仍可说明缺少 API key，维持原有调用行为。
        if status == "enabled" or (plugin["id"] == "amap" and status == "needs_auth"):
            return self._tools.get(plugin["id"], {})
        return {}

    def available(self) -> dict[str, Tool]:
        with self._lock:
            tools = {name: tool for plugin in self._plugins.values()
                     for name, tool in self._active_tools(plugin).items()}
            for action in ("get", "update"):
                rider, customer = f"{action}_rider_profile", f"{action}_customer_profile"
                if rider in tools and customer in tools:
                    del tools[customer if self.preset == "rider" else rider]
            return tools

    def resolve(self, name: str) -> str:
        for action in ("get", "update"):
            rider = f"{action}_rider_profile"
            customer = f"{action}_customer_profile"
            if name in (rider, customer):
                available = self.available()
                other = customer if name == rider else rider
                if name not in available and other in available:
                    return other
        return name

    def external_tool(self, name: str) -> bool:
        with self._lock:
            return any(plugin["kind"] in {"connector", "mcp"} and name in self._tools.get(pid, {})
                       for pid, plugin in self._plugins.items())

    def _payload(self, plugin: dict) -> dict:
        pid = plugin["id"]
        status = self._status(plugin)
        config = self._config(pid)
        secret_fields = [field["name"] for field in plugin["config_schema"] if field.get("secret")]
        if plugin["kind"] == "mcp":
            secret_fields.append("env")
        for name in secret_fields:
            config[name] = "***" if config.get(name) else None
        if pid == "amap" and os.environ.get("AMAP_KEY"):
            config["api_key"] = "***"
        active = self._active_tools(plugin)
        declared = self._tools.get(pid, {}) if plugin.get("tools") else {}
        tools = [{"name": t.name, "description": t.description, "writes": t.writes, "parameters": t.parameters,
                  "available": t.name in active}
                 for t in {**{name: declared[name] for name in plugin.get("tools", []) if name in declared},
                            **active}.values()]
        data = {**{key: plugin[key] for key in PUBLIC_FIELDS}, "status": status, "config": config, "tools": tools}
        account = self._state.get(pid, {}).get("account")
        if account:
            data["account"] = account
        if status == "error":
            data["error"] = self._errors[pid]
        return data

    def list(self) -> list[dict]:
        with self._lock:
            return [self._payload(plugin) for plugin in self._plugins.values()]

    def _notify(self, pid: str) -> None:
        if self._publish is not None:
            self._publish({"type": "plugin", "id": pid})

    def call(self, ctx: ToolContext, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        name = self.resolve(name)
        if name == READ_SKILL_TOOL.name:
            return READ_SKILL_TOOL(replace(ctx, plugins=self), **(arguments or {}))
        with self._lock:
            for plugin in self._plugins.values():
                t = self._active_tools(plugin).get(name)
                if t:
                    config = self._config(plugin["id"])
                    break
            else:
                return {"ok": False, "error": f"没有这个工具：{name}；可用：{', '.join(self.available())}"}
        if ctx.plugins is None:
            config = {**ctx.config, **config}
        elif ctx.config.get("enforce_contact_scope"):
            config = {**config, "enforce_contact_scope": True}
        return t(replace(ctx, config=config, plugins=self), **(arguments or {}))

    def _activate(self, plugin: dict) -> None:
        pid = plugin["id"]
        self._errors.pop(pid, None)
        try:
            if plugin["kind"] == "mcp":
                self._stop_mcp(pid)
                client = MCPClient(self._config(pid))
                self._mcp[pid] = client
                tools = {t.name: t for t in (self._mcp_tool(pid, client, spec) for spec in client.tools)}
            elif pid in self._tools:
                return
            else:
                tools = {}
                for path in sorted((PLUGIN_DIR / pid).glob("*.py")):
                    if path.name.startswith("_"):
                        continue
                    module = importlib.import_module(f"plugins.{pid}.{path.stem}")
                    for value in vars(module).values():
                        definition = getattr(value, "__tool__", None)
                        if isinstance(definition, Tool) and value.__module__ == module.__name__:
                            tools[definition.name] = definition
            if self.preset == "rider" and pid == "knowledge":
                tools.pop("read_wiki", None)
            if self.preset == "general":
                tools = {n: general_tool(t) for n, t in tools.items()}
            names = {name for other, definitions in self._tools.items() if other != pid for name in definitions}
            duplicates = names.intersection(tools)
            if duplicates:
                raise PluginConflict(f"重复的工具名称：{', '.join(sorted(duplicates))}")
            self._tools[pid] = tools
        except Exception as e:
            self._stop_mcp(pid)
            self._errors[pid] = ("MCP 服务器连接失败，请检查启动参数或服务器地址"
                                 if plugin["kind"] == "mcp" and not isinstance(e, PluginConflict) else error_detail(e))
            log.warning("插件 %s 加载失败：%s", pid, self._errors[pid])

    def set_enabled(self, pid: str, enabled: bool) -> None:
        with self._lock:
            plugin = self._plugin(pid)
            if not enabled and pid == "web-channel":
                raise PluginConflict("网页会话是内置渠道，不能停用")
            if enabled and plugin["kind"] == "connector" and plugin["category"] == "channel":
                raise PluginConflict("该渠道接入开发中")
            self._state.setdefault(pid, {})["enabled"] = enabled
            self._save()
            if enabled:
                self._activate(plugin)
            else:
                self._oauth.cancel(pid)
                self._stop_mcp(pid)
            self._notify(pid)

    def patch(self, pid: str, updates: dict) -> None:
        with self._lock:
            plugin = self._plugin(pid)
            if plugin["kind"] == "mcp":
                self._patch_mcp(pid, updates)
            else:
                self._patch_static(plugin, updates)
            self._notify(pid)

    def _patch_static(self, plugin: dict, updates: dict) -> None:
        pid = plugin["id"]
        fields = {field["name"]: field for field in plugin["config_schema"]}
        for name, value in updates.items():
            if name not in fields:
                raise ToolError(f"未知配置项：{name}")
            if fields[name].get("secret") and not isinstance(value, str):
                raise ToolError(f"{fields[name]['label']} 需要是文本")
        entry = self._state.setdefault(pid, {})
        credentials = self._saved_secrets(pid)
        config = entry.setdefault("config", {})
        private = credentials.setdefault("config", {})
        changed = False
        for name, value in updates.items():
            if not fields[name].get("secret"):
                config[name] = value
            elif value != "***" and (private.get(name) or "") != value:
                changed = True
                if value:
                    private[name] = value
                else:
                    private.pop(name, None)
        if changed and plugin["auth"] == "oauth2":
            self._oauth.cancel(pid)
            self._forget_account(pid, credentials)
        elif changed:
            self._write_credentials(pid, credentials)
        self._save()

    def connect(self, pid: str, redirect_uri: str) -> str:
        with self._lock:
            plugin = self._plugin(pid)
            if not plugin.get("oauth"):
                raise ToolError("该插件未提供 OAuth 连接")
            return self._oauth.begin(plugin, self._config(pid), redirect_uri)

    def complete_oauth(self, state: str, code: str, error: str) -> None:
        with self._lock:
            grant = self._oauth.consume(state)
            if error or not code:
                raise oauth.OAuthError("服务商未完成授权，请返回插件页面重试")
            pid = grant.plugin_id
            plugin = self._plugin(pid)
            token = oauth.exchange(plugin, self._config(pid), grant_type="authorization_code", code=code,
                                   redirect_uri=grant.redirect_uri, code_verifier=grant.verifier)
            account = oauth.account_name(plugin, token["access_token"])
            credentials = self._saved_secrets(pid)
            credentials["token"] = token
            self._write_credentials(pid, credentials)
            self._state.setdefault(pid, {}).update(account=account, enabled=True)
            self._save()
            self._activate(plugin)
            self._oauth.cancel(pid)
            self._notify(pid)

    def _forget_account(self, pid: str, credentials: dict) -> None:
        credentials.pop("token", None)
        self._write_credentials(pid, credentials)
        self._state.setdefault(pid, {}).pop("account", None)

    def disconnect(self, pid: str) -> None:
        with self._lock:
            if not self._plugin(pid).get("oauth"):
                raise ToolError("该插件未提供 OAuth 连接")
            self._oauth.cancel(pid)
            self._forget_account(pid, self._saved_secrets(pid))
            self._state[pid]["enabled"] = True
            self._save()
            self._notify(pid)

    def account_for(self, pid: str) -> str:
        with self._lock:
            account = self._state.get(pid, {}).get("account")
            if not account:
                raise ToolError("请先连接插件账号")
            return account

    def access_token(self, pid: str) -> str:
        with self._lock:
            plugin = self._plugin(pid)
            credentials = self._saved_secrets(pid)
            token = credentials.get("token")
            if not self._enabled(plugin) or not token:
                raise ToolError("请先连接插件账号")
            if token["expires_at"] <= time.time() + 30:
                if not token.get("refresh_token"):
                    raise ToolError("访问令牌已过期，请重新连接插件账号")
                token = oauth.exchange(plugin, self._config(pid), grant_type="refresh_token",
                                       refresh_token=token["refresh_token"])
                credentials["token"] = token
                self._write_credentials(pid, credentials)
            return token["access_token"]

    @staticmethod
    def _validate_mcp(config: dict) -> dict:
        transport = config.get("transport")
        if transport == "stdio":
            command = config.get("command")
            args = config.get("args", [])
            env = config.get("env", {})
            if not isinstance(command, str) or not command.strip():
                raise ToolError("stdio 传输需要启动命令")
            if not isinstance(args, list) or not all(isinstance(arg, str) for arg in args):
                raise ToolError("args 需要是文本列表")
            if not isinstance(env, dict) or not all(isinstance(value, str) for value in env.values()):
                raise ToolError("env 需要是键值均为文本的对象")
            return {"transport": transport, "command": command.strip(), "args": args, "env": env}
        if transport == "http":
            url = config.get("url")
            parsed = urlsplit(url.strip()) if isinstance(url, str) else None
            if not parsed or parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username:
                raise ToolError("请提供 HTTP 或 HTTPS 的 MCP 服务器 URL")
            return {"transport": transport, "url": url.strip()}
        raise ToolError("transport 需要是 stdio 或 http")

    def add_mcp(self, name: str, config: dict) -> dict:
        with self._lock:
            if not name.strip():
                raise ToolError("请输入服务器名称")
            config = self._validate_mcp(config)
            pid = f"mcp-{secrets.token_hex(4)}"
            plugin = self._mcp_manifest(pid, name.strip())
            self._state[pid] = {"name": name.strip(), "kind": "mcp", "enabled": True}
            self._plugins[pid] = plugin
            self._patch_mcp(pid, config)
            self._notify(pid)
            return self._payload(plugin)

    def _patch_mcp(self, pid: str, updates: dict) -> None:
        for name in updates:
            if name not in (*MCP_FIELDS, "name"):
                raise ToolError(f"未知配置项：{name}")
        updates = dict(updates)
        if "name" in updates:
            clean_name = str(updates.pop("name") or "").strip()
            if not clean_name:
                raise ToolError("请输入服务器名称")
            self._state[pid]["name"] = clean_name
            self._plugins[pid]["name"] = clean_name
        if "env" in updates:
            if updates["env"] == "***":
                del updates["env"]
            elif updates["env"] == "":
                updates["env"] = {}
        current = dict(self._config(pid))
        if updates.get("transport") == "http":
            current.pop("command", None)
            current.pop("args", None)
            current.pop("env", None)
        elif updates.get("transport") == "stdio":
            current.pop("url", None)
        config = self._validate_mcp({**current, **updates})
        env = config.pop("env", {})
        self._write_credentials(pid, {"config": {"env": env}} if env else {})
        self._state[pid]["config"] = config
        self._save()
        if self._enabled(self._plugin(pid)):
            self._activate(self._plugin(pid))

    def delete_mcp(self, pid: str) -> None:
        with self._lock:
            if self._plugin(pid)["kind"] != "mcp":
                raise PluginConflict("只能删除 MCP 插件")
            self._stop_mcp(pid)
            self._tools.pop(pid, None)
            self._errors.pop(pid, None)
            del self._plugins[pid]
            del self._state[pid]
            self._write_credentials(pid, {})
            self._save()
            self._notify(pid)

    def _stop_mcp(self, pid: str) -> None:
        client = self._mcp.pop(pid, None)
        if client is not None:
            self._tools.pop(pid, None)
            client.close()

    def _mcp_tool(self, pid: str, client: MCPClient, spec) -> Tool:
        name = f"mcp_{pid}__{spec.name}"

        def invoke(ctx: ToolContext, **arguments):
            try:
                result = client.call(spec.name, arguments)
            except Exception as e:
                message = ("连接或响应超时" if error_detail(e) == "连接或响应超时"
                           else "MCP 连接已断开，请重新启用插件")
                with self._lock:
                    if self._mcp.get(pid) is client:
                        self._stop_mcp(pid)
                        self._errors[pid] = message
                        self._notify(pid)
                raise ToolError(f"MCP 工具调用失败：{message}") from None
            if result.isError:
                message = "；".join(part.text for part in result.content if part.type == "text")
                raise ToolError(message or "MCP 工具执行失败")
            return result.model_dump(mode="json", by_alias=True, exclude_none=True)

        writes = not bool(spec.annotations and spec.annotations.readOnlyHint)
        return Tool(name, spec.description or spec.name, spec.inputSchema, invoke, writes)


@cache
def _default_plugins() -> PluginRegistry:
    registry = PluginRegistry()
    registry.start()
    REGISTRY.update(registry.available())
    REGISTRY[READ_SKILL_TOOL.name] = READ_SKILL_TOOL
    return registry


def load_tools() -> dict[str, Tool]:
    """载入默认内置工具，供脱离服务的工具调用使用。"""
    _default_plugins()
    return REGISTRY


def call_tool(ctx: ToolContext, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
    return ctx.registry().call(ctx, name, arguments)
