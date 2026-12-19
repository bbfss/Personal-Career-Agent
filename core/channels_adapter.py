"""渠道适配器底座与多账号隔离管理器。

设计分层：
1. ChannelDriver（渠道驱动插件）：plugins/<driver>/plugin.yaml（category: channel）+ adapter.py（继承 ChannelAdapter 并用
   @register_channel_driver 注册）。新增插件目录即自动发现，无需修改核心代码。
2. ChannelAccount（多账号实例）：同一驱动可创建任意个独立账号（如 feishu-hz-01、feishu-sh-02、dingtalk-01），
   每个账号拥有独立的配置（workspace/channels.yaml）、密钥（data/secrets.json["channels"][account_id]）、
   会话/登录态目录（data/channel_sessions/<account_id>/）、运行连接与故障边界。
3. 共享骑手会话：同一骑手跨不同渠道或不同账号发消息时，通过 (account_id, external_user_id) / phone / union_id
   归并到同一个 contact_id 与同一段会话历史；每次回复默认严格按当前会话的 channel_account_id 原路发回，
   绝不在外部账号掉线/停用时静默回落到 WebChannel。
"""

from __future__ import annotations

import hmac
import importlib
import inspect
import json
import logging
import re
import secrets
import shutil
import threading
import time
import urllib.parse
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import yaml

from .prompt.prompt_data import contact_noun
from .reply_delivery import deliver_text
from .secrets import read_secrets, secrets_path, set_secret
from .store import Store
from .workspace import Workspace

log = logging.getLogger(__name__)

PLUGIN_DIR = Path(__file__).resolve().parents[1] / "plugins"
ACCOUNT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_\-.]{0,63}$")
_HEADER = "# 渠道账号实例配置（不含密钥；密钥存 data/secrets.json，登录态存 data/channel_sessions/<account_id>/）。\n"


class ChannelError(ValueError):
    """渠道配置、参数或驱动不合法。"""


class ChannelConflict(ValueError):
    """渠道账号冲突或受保护资源不可修改。"""


class ChannelDeliveryError(RuntimeError):
    """外部渠道出站投递失败、账号未连接或已停用（严禁静默回落 Web）。"""


@dataclass(frozen=True)
class ChannelCapabilities:
    """渠道驱动声明的能力集。"""

    text: bool = True
    file: bool = False
    image: bool = False
    location: bool = False
    webhook: bool = False
    long_connection: bool = False
    qr_login: bool = False
    group_chat: bool = False

    def to_dict(self) -> dict[str, bool]:
        return {
            "text": self.text,
            "file": self.file,
            "image": self.image,
            "location": self.location,
            "webhook": self.webhook,
            "long_connection": self.long_connection,
            "qr_login": self.qr_login,
            "group_chat": self.group_chat,
        }


@dataclass
class InboundEvent:
    """任意外部渠道归一化后的标准入站事件。"""

    account_id: str
    driver: str
    external_event_id: str
    external_user_id: str
    text: str = ""
    external_chat_id: str = ""
    kind: str = "text"
    sender_name: str = ""
    phone: str = ""
    union_id: str = ""
    chat_type: str = "direct"
    meta: dict[str, Any] = field(default_factory=dict)
    timestamp: float = field(default_factory=time.time)

    def __post_init__(self) -> None:
        if not self.external_chat_id:
            self.external_chat_id = self.external_user_id


@dataclass
class DeliveryReceipt:
    """单条出站气泡/文件/定位的平台投递回执。"""

    ok: bool
    external_msg_id: str | None = None
    delivery: str = "channel"
    error: str | None = None
    meta: dict[str, Any] = field(default_factory=dict)


@dataclass
class LoginState:
    """单账号独立的登录与连接状态（支持凭证直连、长连接、扫码登录与 OAuth）。"""

    status: str = "disconnected"  # disabled | disconnected | needs_auth | qr_pending | connecting | connected | error
    qr_url: str | None = None
    qr_data: str | None = None
    account_label: str | None = None
    error: str | None = None
    updated_at: float = field(default_factory=time.time)

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "status": self.status,
            "updated_at": self.updated_at,
        }
        if self.qr_url:
            out["qr_url"] = self.qr_url
        if self.qr_data:
            out["qr_data"] = self.qr_data
        if self.account_label:
            out["account_label"] = self.account_label
        if self.error:
            out["error"] = self.error
        return out


class ChannelAdapter:
    """渠道驱动基类：每个启用的渠道账号实例化一个完全隔离的 Adapter 对象。"""

    driver_id: str = ""
    channel_type: str = ""
    capabilities_spec: ChannelCapabilities = ChannelCapabilities()

    def __init__(
        self,
        *,
        account_id: str,
        name: str,
        config: dict[str, Any],
        session_dir: Path,
        store: Store,
        workspace: Workspace,
        runtime_config: dict[str, Any] | None = None,
        on_inbound: Callable[[InboundEvent], dict[str, Any]] | None = None,
        on_status: Callable[[str, LoginState], None] | None = None,
        on_config: Callable[[ChannelAdapter, dict[str, Any]], bool] | None = None,
    ) -> None:
        self.account_id = account_id
        self.name = name
        self.config = dict(config or {})
        self.session_dir = Path(session_dir)
        self.store = store
        self.workspace = workspace
        self.runtime_config = dict(runtime_config or {})
        self._on_inbound = on_inbound
        self._on_config = on_config
        self._on_status = on_status
        self._state = LoginState(status="disconnected")
        self._state_lock = threading.RLock()

    @classmethod
    def capabilities(cls) -> ChannelCapabilities:
        return cls.capabilities_spec

    @classmethod
    def driver_info(cls, accounts: list[dict[str, Any]]) -> dict[str, Any]:
        return {}

    @classmethod
    def prepare_account(
        cls, account_id: str, config: dict[str, Any], setup: str | None, accounts: list[dict[str, Any]]
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        return dict(config), {}

    @classmethod
    def check_update(
        cls, current_config: dict[str, Any], updates: dict[str, Any], accounts: list[dict[str, Any]], account_id: str
    ) -> None:
        return None

    @classmethod
    def release_account(cls, config: dict[str, Any], session_dir: Path | None = None) -> None:
        return None

    @classmethod
    def account_qr_login(cls, config: dict[str, Any]) -> bool:
        return False

    @classmethod
    def allows_logout(cls, config: dict[str, Any]) -> bool:
        return True

    def persist_config(self, updates: dict[str, Any]) -> bool:
        if self._on_config is not None:
            if not self._on_config(self, updates):
                return False
        for key, value in updates.items():
            if value is None:
                self.config.pop(key, None)
            else:
                self.config[key] = value
        return True

    def public_meta(self) -> dict[str, Any]:
        """返回只读运行态扩展摘要（绝不含凭据），合并进渠道账号公开视图。"""
        return {}

    def state(self) -> LoginState:
        with self._state_lock:
            return LoginState(
                status=self._state.status,
                qr_url=self._state.qr_url,
                qr_data=self._state.qr_data,
                account_label=self._state.account_label,
                error=self._state.error,
                updated_at=self._state.updated_at,
            )

    def set_state(
        self,
        status: str,
        *,
        qr_url: str | None = None,
        qr_data: str | None = None,
        account_label: str | None = None,
        error: str | None = None,
    ) -> LoginState:
        with self._state_lock:
            prev_label = self._state.account_label
            self._state = LoginState(
                status=status,
                qr_url=qr_url,
                qr_data=qr_data,
                account_label=account_label if account_label is not None else prev_label,
                error=error,
                updated_at=time.time(),
            )
            snapshot = self.state()
        if self._on_status is not None:
            try:
                self._on_status(self.account_id, snapshot)
            except Exception:
                log.debug("通知渠道状态变更失败（account_id=%s）", self.account_id, exc_info=True)
        return snapshot

    def emit_inbound(self, event: InboundEvent) -> dict[str, Any]:
        """由具体插件在长连接或 Webhook 中调用，把标准事件注入统一入站管线。"""
        if self._on_inbound is None:
            return {"ok": False, "error": "inbound handler not wired"}
        if not event.account_id:
            event.account_id = self.account_id
        if not event.driver:
            event.driver = self.channel_type or self.driver_id
        return self._on_inbound(event)

    def start(self) -> None:
        self.session_dir.mkdir(parents=True, exist_ok=True)
        self.set_state("connected")

    def stop(self) -> None:
        self.set_state("disconnected")

    def start_login(self) -> LoginState:
        """扫码/会话登录入口；默认凭证类渠道直接重连启动。"""
        self.start()
        return self.state()

    @classmethod
    def supports_managed_instances(cls) -> bool:
        return False

    @classmethod
    def provision_instance(cls, account_id: str, state_dir: Path) -> dict[str, str]:
        raise ChannelError("此渠道不支持自动安装")

    @classmethod
    def remove_managed_instance(cls, state_dir: Path) -> None:
        raise ChannelError("此渠道不支持自动卸载")

    def login_challenge(self) -> dict[str, Any]:
        return {}

    def login_action(self, action: str) -> dict[str, Any]:
        raise ChannelConflict("此渠道不支持登录操作")

    def logout(self) -> None:
        """登出当前账号并清空该账号独占的登录态目录，不影响任何其他账号。"""
        self.stop()
        if self.session_dir.exists():
            shutil.rmtree(self.session_dir, ignore_errors=True)
        self.set_state("disconnected", account_label="")

    def handle_webhook(
        self,
        headers: dict[str, str],
        body: bytes,
        query: dict[str, str],
        method: str = "POST",
    ) -> dict[str, Any]:
        raise ChannelError(f"渠道驱动 {self.driver_id} 不支持 Webhook 回调")

    def handle_bridge(
        self,
        action: str,
        *,
        headers: dict[str, str],
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        raise ChannelError(f"渠道驱动 {self.driver_id} 不支持边缘桥接协议")

    def bridge_launcher(self, platform_name: str, *, server_url: str = "") -> dict[str, Any]:
        raise ChannelError(f"渠道驱动 {self.driver_id} 不支持生成本机一键连接器")

    def deliver_text(self, target: dict[str, Any], text: str) -> DeliveryReceipt:
        raise ChannelDeliveryError(f"渠道驱动 {self.driver_id} 未实现文本发送")

    def deliver_file(self, target: dict[str, Any], file_path: Path, caption: str = "") -> DeliveryReceipt:
        raise ChannelDeliveryError(f"渠道驱动 {self.driver_id} 不支持发送文件")

    def deliver_location(
        self,
        target: dict[str, Any],
        *,
        title: str,
        address: str,
        longitude: float,
        latitude: float,
        map_url: str,
    ) -> DeliveryReceipt:
        """默认降级为带高德地图链接的文本发送；支持原生定位卡片的渠道可重写此方法。"""
        lines = [p for p in (title, address, map_url) if p]
        return self.deliver_text(target, "\n".join(lines))


# ---- 内置 WebChannel（保持 100% 向后兼容） ----

class WebChannel:
    """core.tools.Channel 的 web 实现。role：agent（AI）/ human（人工），由调用方决定。
    meta：附加到本渠道写出的每条消息上（AI 回复时记 agent_id 与实际模型/LoRA）。"""

    name = "web"
    account_id = "web"

    def __init__(
        self,
        store: Store,
        workspace: Workspace,
        config: dict[str, Any] | None = None,
        role: str = "agent",
    ) -> None:
        self.store = store
        self.workspace = workspace
        self.config = config or {}
        self.role = role
        self.meta: dict[str, Any] = {}
        self.turn_version: int | None = None
        self.control_version: int | None = None

    def send_one_text(self, contact_id: str, text: str, role: str | None = None) -> dict | None:
        """纯单条发送原语：只写单条消息到 Store 并检查 turn_version，不含拆气泡与停顿。"""
        if self.control_version is not None and self.store.control_version(contact_id) != self.control_version:
            return None
        message = self.store.add_message(
            contact_id,
            role or self.role,
            str(text),
            meta=dict(self.meta) or None,
            turn_version=self.turn_version,
        )
        return message or None

    def send_text(self, contact_id: str, text: str, role: str | None = None) -> list[dict]:
        """薄兼容入口：委托统一出站投递层拆气泡并逐条发送。"""
        return deliver_text(self, contact_id, text, role=role)

    def send_file(self, contact_id: str, path: str, caption: str = "", role: str | None = None) -> dict:
        if self.control_version is not None and self.store.control_version(contact_id) != self.control_version:
            return {}
        p = self.workspace.safe_file(path)
        rel = p.relative_to(self.workspace.files_dir.resolve()).as_posix()
        meta = {
            **self.meta,
            "path": rel,
            "name": p.name,
            "size": p.stat().st_size,
            "url": "/api/files/" + urllib.parse.quote(rel),
        }
        return self.store.add_message(
            contact_id,
            role or self.role,
            caption or p.name,
            kind="file",
            meta=meta,
            turn_version=self.turn_version,
        )


# 兼容旧注册表与工厂（供单测及脱离服务工具直接调用）
CHANNELS: dict[str, type] = {"web": WebChannel}


def register_channel(name: str, cls: type) -> None:
    CHANNELS[name] = cls


def build_channels(store: Store, workspace: Workspace, config: dict[str, Any], role: str = "agent") -> dict:
    return {name: cls(store, workspace, config, role) for name, cls in CHANNELS.items()}


# ---- 渠道驱动注册表与自动发现 ----

CHANNEL_DRIVERS: dict[str, type[ChannelAdapter]] = {}


def register_channel_driver(driver_id: str) -> Callable[[type[ChannelAdapter]], type[ChannelAdapter]]:
    """声明并注册一个渠道驱动适配器类（放在 plugins/<driver_id>/adapter.py 中）。"""
    clean = str(driver_id or "").strip()
    if not clean:
        raise ValueError("driver_id 不能为空")

    def deco(cls: type[ChannelAdapter]) -> type[ChannelAdapter]:
        if not issubclass(cls, ChannelAdapter):
            raise TypeError(f"{cls.__name__} 必须继承 ChannelAdapter")
        cls.driver_id = clean
        if not cls.channel_type:
            cls.channel_type = clean.removesuffix("-channel")
        cls.__channel_driver__ = clean  # type: ignore[attr-defined]
        CHANNEL_DRIVERS[clean] = cls
        return cls

    return deco


@register_channel_driver("web-channel")
class WebChannelAdapter(ChannelAdapter):
    """内置网页会话驱动（不可删除/停用）。"""

    driver_id = "web-channel"
    channel_type = "web"
    capabilities_spec = ChannelCapabilities(text=True, file=True, image=False, location=False)

    def start(self) -> None:
        self.set_state("connected", account_label="控制台内置")

    def stop(self) -> None:
        self.set_state("connected", account_label="控制台内置")


@dataclass
class ChannelDriverSpec:
    id: str
    channel_type: str
    name: str
    icon: str
    description: str
    version: str
    auth: str
    config_schema: list[dict[str, Any]]
    capabilities: ChannelCapabilities
    adapter_cls: type[ChannelAdapter] | None = None
    builtin: bool = False

    @property
    def implemented(self) -> bool:
        return self.adapter_cls is not None

    def public(self, account_count: int = 0) -> dict[str, Any]:
        return {
            "id": self.id,
            "channel_type": self.channel_type,
            "name": self.name,
            "icon": self.icon,
            "description": self.description,
            "version": self.version,
            "auth": self.auth,
            "config_schema": self.config_schema,
            "capabilities": self.capabilities.to_dict(),
            "implemented": self.implemented,
            "builtin": self.builtin,
            "account_count": account_count,
        }


def _find_plugin_adapter(plugin_dir: Path, driver_id: str) -> type[ChannelAdapter] | None:
    if driver_id in CHANNEL_DRIVERS:
        return CHANNEL_DRIVERS[driver_id]
    if not plugin_dir.is_dir():
        return None
    for py_path in sorted(plugin_dir.glob("*.py")):
        if py_path.name.startswith("_"):
            continue
        module_name = f"plugins.{plugin_dir.name}.{py_path.stem}"
        try:
            mod = importlib.import_module(module_name)
        except Exception:
            log.warning("加载渠道插件模块失败：%s", module_name, exc_info=True)
            continue
        if driver_id in CHANNEL_DRIVERS:
            return CHANNEL_DRIVERS[driver_id]
        for value in vars(mod).values():
            if (
                inspect.isclass(value)
                and issubclass(value, ChannelAdapter)
                and value is not ChannelAdapter
                and value.__module__ == mod.__name__
            ):
                if getattr(value, "__channel_driver__", None) in (None, driver_id):
                    value.driver_id = driver_id
                    if not value.channel_type:
                        value.channel_type = driver_id.removesuffix("-channel")
                    CHANNEL_DRIVERS[driver_id] = value
                    return value
    return CHANNEL_DRIVERS.get(driver_id)


def discover_channel_drivers(plugin_dir: Path | None = None) -> dict[str, ChannelDriverSpec]:
    """扫描 plugins/*/plugin.yaml 中 category=='channel' 的插件目录并自动绑定对应适配器类。"""
    root = Path(plugin_dir) if plugin_dir is not None else PLUGIN_DIR
    specs: dict[str, ChannelDriverSpec] = {}
    if root.is_dir():
        for manifest_path in sorted(root.glob("*/plugin.yaml")):
            try:
                manifest = yaml.safe_load(manifest_path.read_text(encoding="utf-8")) or {}
            except (OSError, yaml.YAMLError):
                log.warning("读取渠道清单失败：%s", manifest_path, exc_info=True)
                continue
            if not isinstance(manifest, dict) or manifest.get("category") != "channel":
                continue
            did = str(manifest.get("id") or "").strip()
            if not did or did != manifest_path.parent.name:
                continue
            adapter_cls = _find_plugin_adapter(manifest_path.parent, did)
            channel_type = str(
                manifest.get("channel_type")
                or (adapter_cls.channel_type if adapter_cls and adapter_cls.channel_type else "")
                or did.removesuffix("-channel")
            ).strip()
            caps = adapter_cls.capabilities() if adapter_cls is not None else ChannelCapabilities()
            specs[did] = ChannelDriverSpec(
                id=did,
                channel_type=channel_type,
                name=str(manifest.get("name") or did),
                icon=str(manifest.get("icon") or ""),
                description=str(manifest.get("description") or ""),
                version=str(manifest.get("version") or "1.0"),
                auth=str(manifest.get("auth") or "none"),
                config_schema=list(manifest.get("config_schema") or []),
                capabilities=caps,
                adapter_cls=adapter_cls,
                builtin=(did == "web-channel"),
            )
    # 兼容通过 @register_channel_driver 动态注册（例如测试驱动）但未落盘 plugin.yaml 的驱动
    for did, cls in list(CHANNEL_DRIVERS.items()):
        if did in specs:
            continue
        specs[did] = ChannelDriverSpec(
            id=did,
            channel_type=cls.channel_type or did.removesuffix("-channel"),
            name=getattr(cls, "display_name", did),
            icon=getattr(cls, "icon", ""),
            description=getattr(cls, "description", ""),
            version=getattr(cls, "version", "1.0"),
            auth=getattr(cls, "auth_mode", "api_key"),
            config_schema=list(getattr(cls, "config_schema", ())),
            capabilities=cls.capabilities(),
            adapter_cls=cls,
            builtin=(did == "web-channel"),
        )
    return specs


# ---- 单轮隔离出站代理（严格路由 + 先验中断 + 实发后镜像入库） ----

class BoundAccountChannel:
    """绑定到具体渠道账号实例的单轮出站通道（浅拷贝安全，支持并发轮次互不干扰）。"""

    def __init__(
        self,
        manager: ChannelManager,
        account_id: str,
        store: Store,
        workspace: Workspace,
        config: dict[str, Any] | None = None,
        role: str = "agent",
    ) -> None:
        self._manager = manager
        self.account_id = account_id
        self.name = account_id
        self.store = store
        self.workspace = workspace
        self.config = config or {}
        self.role = role
        self.meta: dict[str, Any] = {}
        self.turn_version: int | None = None
        self.control_version: int | None = None

    def _turn_current(self, contact_id: str) -> bool:
        if self.turn_version is not None and self.store.turn_version(contact_id) != self.turn_version:
            return False
        if self.control_version is not None and self.store.control_version(contact_id) != self.control_version:
            return False
        return True

    def _resolve_live(self, contact_id: str) -> tuple[ChannelAdapter, dict[str, Any]]:
        adapter = self._manager.live_adapter(self.account_id)
        if adapter is None:
            raise ChannelDeliveryError(f"渠道账号不可用或未连接：{self.account_id}")
        st = adapter.state()
        if st.status not in ("connected",):
            detail = f"（{st.error}）" if st.error else f"（状态：{st.status}）"
            raise ChannelDeliveryError(f"渠道账号未就绪：{self.account_id}{detail}")
        identity = self.store.channel_identity_for_contact(self.account_id, contact_id)
        if identity is None:
            raise ChannelDeliveryError(f"{contact_noun(self.workspace.preset)}尚未与渠道账号 {self.account_id} 建立身份绑定")
        return adapter, identity

    def send_one_text(self, contact_id: str, text: str, role: str | None = None) -> dict | None:
        """发一条气泡到外部平台并镜像写库：发前检查中断；一旦外部送达必落本地记录。"""
        if not self._turn_current(contact_id):
            return None
        adapter, target = self._resolve_live(contact_id)
        receipt = adapter.deliver_text(target, str(text))
        if not receipt.ok:
            raise ChannelDeliveryError(receipt.error or f"渠道 {self.account_id} 发送失败")
        mirror_meta = {
            **self.meta,
            "channel": adapter.channel_type,
            "account_id": self.account_id,
            "account_name": adapter.name,
            "delivery": receipt.delivery,
            **({"external_msg_id": receipt.external_msg_id} if receipt.external_msg_id else {}),
            **(receipt.meta or {}),
        }
        msg = self.store.add_message(
            contact_id,
            role or self.role,
            str(text),
            meta=mirror_meta,
        )
        return msg or None

    def send_text(self, contact_id: str, text: str, role: str | None = None) -> list[dict]:
        return deliver_text(self, contact_id, text, role=role)

    def send_file(self, contact_id: str, path: str, caption: str = "", role: str | None = None) -> dict:
        if not self._turn_current(contact_id):
            return {}
        p = self.workspace.safe_file(path)
        adapter, target = self._resolve_live(contact_id)
        receipt = adapter.deliver_file(target, p, caption or "")
        if not receipt.ok:
            raise ChannelDeliveryError(receipt.error or f"渠道 {self.account_id} 发送文件失败")
        rel = p.relative_to(self.workspace.files_dir.resolve()).as_posix()
        mirror_meta = {
            **self.meta,
            "path": rel,
            "name": p.name,
            "size": p.stat().st_size,
            "url": "/api/files/" + urllib.parse.quote(rel),
            "channel": adapter.channel_type,
            "account_id": self.account_id,
            "account_name": adapter.name,
            "delivery": receipt.delivery,
            **({"external_msg_id": receipt.external_msg_id} if receipt.external_msg_id else {}),
            **(receipt.meta or {}),
        }
        return self.store.add_message(
            contact_id,
            role or self.role,
            caption or p.name,
            kind="file",
            meta=mirror_meta,
        )

    def send_location(
        self,
        contact_id: str,
        *,
        title: str,
        address: str,
        longitude: float,
        latitude: float,
        map_url: str = "",
        role: str | None = None,
    ) -> dict:
        if not self._turn_current(contact_id):
            return {}
        adapter, target = self._resolve_live(contact_id)
        resolved_url = map_url or (
            "https://uri.amap.com/marker?"
            + urllib.parse.urlencode({"position": f"{longitude},{latitude}", "name": title})
        )
        receipt = adapter.deliver_location(
            target,
            title=title,
            address=address,
            longitude=longitude,
            latitude=latitude,
            map_url=resolved_url,
        )
        if not receipt.ok:
            raise ChannelDeliveryError(receipt.error or f"渠道 {self.account_id} 发送定位失败")
        text = "\n".join(part for part in (title, address, resolved_url) if part)
        mirror_meta = {
            **self.meta,
            "title": title,
            "address": address,
            "longitude": longitude,
            "latitude": latitude,
            "map_url": resolved_url,
            "channel": adapter.channel_type,
            "account_id": self.account_id,
            "account_name": adapter.name,
            "delivery": receipt.delivery,
            **({"external_msg_id": receipt.external_msg_id} if receipt.external_msg_id else {}),
            **(receipt.meta or {}),
        }
        return self.store.add_message(
            contact_id,
            role or self.role,
            text,
            kind="location",
            meta=mirror_meta,
        )


# ---- 多账号渠道管理器 ----

def _valid_account_id(aid: str) -> str:
    clean = str(aid or "").strip()
    if not ACCOUNT_ID_RE.fullmatch(clean):
        raise ChannelError("账号 ID 只能包含字母、数字、下划线、- 和 .，且以字母或数字开头")
    return clean


class ChannelManager:
    """工作区级多账号渠道管理器：插件驱动发现 + 独立凭据/登录态目录 + 独立运行生命周期。"""

    def __init__(
        self,
        workspace: Workspace,
        store: Store,
        *,
        secrets_file: str | Path | None = None,
        sessions_root: str | Path | None = None,
        runtime_config: dict[str, Any] | None = None,
        plugin_dir: Path | None = None,
        on_inbound: Callable[[InboundEvent], dict[str, Any]] | None = None,
        publish: Callable[[dict[str, Any]], None] | None = None,
    ) -> None:
        self.workspace = workspace
        self.store = store
        self.path = Path(workspace.root) / "channels.yaml"
        self.secrets_file = Path(secrets_file) if secrets_file else secrets_path()
        self.sessions_root = (
            Path(sessions_root)
            if sessions_root
            else self.secrets_file.parent / "channel_sessions"
        )
        self.runtime_config = dict(runtime_config or {})
        self.plugin_dir = Path(plugin_dir) if plugin_dir is not None else PLUGIN_DIR
        self._on_inbound = on_inbound
        self._publish = publish
        self._lock = threading.RLock()
        self._drivers: dict[str, ChannelDriverSpec] = {}
        self._accounts: dict[str, dict[str, Any]] = {}
        self._adapters: dict[str, ChannelAdapter] = {}
        self._states: dict[str, LoginState] = {}
        self._started = False
        self._accepting_inbound = True
        self.reload_drivers()
        self._load_accounts()

    def _dispatch_inbound(self, event: InboundEvent) -> dict[str, Any]:
        # 不在分发层静默丢弃：已在途或 webhook 到达的消息必须落库并交由 InboundDebouncer.drain() 持久化，
        # 下次启动时由 Updater.ready() 自动补发，避免外部游标前进后永久漏消息。
        if self._on_inbound is not None:
            res = self._on_inbound(event)
            return res if isinstance(res, dict) else {}
        return {}

    def reload_drivers(self) -> dict[str, ChannelDriverSpec]:
        with self._lock:
            self._drivers = discover_channel_drivers(self.plugin_dir)
            return dict(self._drivers)

    def _load_accounts(self) -> None:
        with self._lock:
            items: list[dict[str, Any]] = []
            if self.path.is_file():
                try:
                    raw = yaml.safe_load(self.path.read_text(encoding="utf-8")) or {}
                    loaded = raw.get("channels", []) if isinstance(raw, dict) else raw
                    if isinstance(loaded, list):
                        items = [dict(x) for x in loaded if isinstance(x, dict) and x.get("id")]
                except (OSError, yaml.YAMLError):
                    log.warning("读取 channels.yaml 失败", exc_info=True)
            accounts: dict[str, dict[str, Any]] = {
                "web": {
                    "id": "web",
                    "driver": "web-channel",
                    "name": "网页会话",
                    "enabled": True,
                    "config": {},
                    "builtin": True,
                }
            }
            for item in items:
                aid = str(item.get("id") or "").strip()
                if not aid or aid == "web":
                    continue
                driver_id = str(item.get("driver") or "").strip()
                if not driver_id:
                    continue
                accounts[aid] = {
                    "id": aid,
                    "driver": driver_id,
                    "name": str(item.get("name") or aid).strip() or aid,
                    "enabled": item.get("enabled", True) is not False,
                    "config": dict(item.get("config") or {}),
                    "managed_instance": item.get("managed_instance") is True,
                    "builtin": False,
                }
            self._accounts = accounts

    def _save_accounts(self) -> None:
        serializable = [
            {
                "id": a["id"],
                "driver": a["driver"],
                "name": a["name"],
                "enabled": bool(a["enabled"]),
                "config": dict(a.get("config") or {}),
                **({"managed_instance": True} if a.get("managed_instance") else {}),
            }
            for a in self._accounts.values()
            if not a.get("builtin")
        ]
        self.path.parent.mkdir(parents=True, exist_ok=True)
        body = yaml.safe_dump({"channels": serializable}, allow_unicode=True, sort_keys=False)
        tmp = self.path.with_suffix(".yaml.tmp")
        tmp.write_text(_HEADER + body, encoding="utf-8")
        tmp.replace(self.path)

    def _saved_secrets(self, account_id: str) -> dict[str, Any]:
        return dict((read_secrets(self.secrets_file).get("channels") or {}).get(account_id) or {})

    def _write_secrets(self, account_id: str, values: dict[str, Any]) -> None:
        clean = {k: v for k, v in values.items() if v not in (None, "")}
        set_secret(self.secrets_file, "channels", account_id, clean if clean else None)

    def _merged_config(self, account_id: str) -> dict[str, Any]:
        acct = self._accounts[account_id]
        return {**acct.get("config", {}), **self._saved_secrets(account_id)}

    def _managed_dir(self, account_id: str) -> Path:
        return self.sessions_root.resolve().parent / "managed_wechat" / _valid_account_id(account_id)

    def _session_dir(self, account_id: str) -> Path:
        return self.sessions_root / account_id

    def _notify(self, account_id: str, *, deleted: bool = False) -> None:
        if self._publish is not None:
            event: dict[str, Any] = {"type": "channel", "account_id": account_id}
            if deleted:
                event["deleted"] = True
            self._publish(event)

    def _on_adapter_config(self, adapter: ChannelAdapter, updates: dict[str, Any]) -> bool:
        account_id = adapter.account_id
        with self._lock:
            if self._adapters.get(account_id) is not adapter or account_id not in self._accounts:
                return False
            acct = self._accounts[account_id]
            spec = self._drivers.get(acct["driver"])
            secret_names = {
                f["name"] for f in (spec.config_schema if spec else []) if isinstance(f, dict) and f.get("secret")
            }
            pub_changed = False
            sec_changed = False
            sec_cfg = self._saved_secrets(account_id) if any(k in secret_names for k in updates) else {}
            for key, value in updates.items():
                if key in secret_names:
                    sec_changed = True
                    if value in (None, ""):
                        sec_cfg.pop(key, None)
                    else:
                        sec_cfg[key] = value
                else:
                    pub_changed = True
                    if value is None:
                        acct["config"].pop(key, None)
                    else:
                        acct["config"][key] = value
            if sec_changed:
                self._write_secrets(account_id, sec_cfg)
            if pub_changed:
                self._save_accounts()
            self._notify(account_id)
            return True

    def _on_adapter_status(self, account_id: str, state: LoginState) -> None:
        with self._lock:
            self._states[account_id] = state
        self._notify(account_id)

    def _validate_and_split_config(
        self,
        spec: ChannelDriverSpec,
        updates: dict[str, Any],
        *,
        existing_public: dict[str, Any] | None = None,
        existing_secrets: dict[str, Any] | None = None,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        fields = {f["name"]: f for f in spec.config_schema if isinstance(f, dict) and f.get("name")}
        pub = dict(existing_public or {})
        sec = dict(existing_secrets or {})
        for key, value in (updates or {}).items():
            if fields and key not in fields:
                raise ChannelError(f"未知配置项：{key}")
            schema = fields.get(key, {})
            if schema.get("secret"):
                if value is None:
                    continue
                if not isinstance(value, str):
                    raise ChannelError(f"{schema.get('label') or key} 需要是文本")
                if value == "***":
                    continue
                if value == "":
                    sec.pop(key, None)
                else:
                    sec[key] = value
            else:
                if value is None:
                    pub.pop(key, None)
                else:
                    pub[key] = value
        return pub, sec

    def _missing_required(self, spec: ChannelDriverSpec, merged: dict[str, Any]) -> list[str]:
        missing: list[str] = []
        for field_spec in spec.config_schema:
            if field_spec.get("required") and merged.get(field_spec["name"]) in (None, ""):
                missing.append(str(field_spec.get("label") or field_spec["name"]))
        return missing

    def _start_account_unlocked(self, account_id: str) -> None:
        self._stop_account_unlocked(account_id)
        acct = self._accounts[account_id]
        if not acct["enabled"]:
            self._states[account_id] = LoginState(status="disabled")
            return
        spec = self._drivers.get(acct["driver"])
        if spec is None or spec.adapter_cls is None:
            self._states[account_id] = LoginState(
                status="error",
                error=f"渠道驱动未安装或开发中：{acct['driver']}",
            )
            return
        merged = self._merged_config(account_id)
        missing = self._missing_required(spec, merged)
        if missing and spec.auth != "qr_login":
            self._states[account_id] = LoginState(
                status="needs_auth",
                error=f"缺少必填配置：{', '.join(missing)}",
            )
            return
        if acct.get("managed_instance"):
            merged["managed_container"] = f"pca-{account_id}"
            merged["managed_state_dir"] = str(self._managed_dir(account_id))
        adapter = spec.adapter_cls(
            account_id=account_id,
            name=acct["name"],
            config=merged,
            session_dir=self._session_dir(account_id),
            store=self.store,
            workspace=self.workspace,
            runtime_config=self.runtime_config,
            on_inbound=self._dispatch_inbound,
            on_status=self._on_adapter_status,
            on_config=self._on_adapter_config,
        )
        self._adapters[account_id] = adapter
        try:
            adapter.start()
            self._states[account_id] = adapter.state()
        except Exception as e:
            log.warning("启动渠道账号 %s 失败：%s", account_id, e, exc_info=True)
            adapter.set_state("error", error=str(e) or type(e).__name__)
            self._states[account_id] = adapter.state()

    def _stop_account_unlocked(self, account_id: str) -> None:
        adapter = self._adapters.pop(account_id, None)
        if adapter is not None:
            try:
                adapter.stop()
            except Exception:
                log.warning("停止渠道账号 %s 失败", account_id, exc_info=True)

    # ---- 生命周期 ----

    def start(self, *, external: bool = True) -> None:
        with self._lock:
            self._started = True
            self._accepting_inbound = True
            for aid in list(self._accounts):
                if not external and not self._accounts[aid].get("builtin"):
                    self._states[aid] = LoginState(status="disabled", error="设备已移出账号，已停止对外渠道")
                    continue
                self._start_account_unlocked(aid)

    def stop_receiving(self) -> None:
        """停止接收新的外部入站消息，但保留出站发送能力以便正在进行的回复安全发完。"""
        with self._lock:
            self._accepting_inbound = False
            adapters = list(self._adapters.values())
        for adapter in adapters:
            fn = getattr(adapter, "stop_receiving", None)
            if callable(fn):
                try:
                    fn()
                except Exception:
                    log.warning("停止渠道入站接收失败", exc_info=True)

    def close(self) -> None:
        with self._lock:
            self._started = False
            for aid in list(self._adapters):
                self._stop_account_unlocked(aid)

    def stop_external_channels(self) -> int:
        """停止全部非内置外部渠道适配器（用于账号移除证明核验后的自动停服）。"""
        stopped = 0
        with self._lock:
            for aid in list(self._adapters):
                acct = self._accounts.get(aid)
                if acct and acct.get("builtin"):
                    continue
                self._stop_account_unlocked(aid)
                if acct is not None:
                    self._states[aid] = LoginState(status="disabled", error="设备已移出账号，已停止对外渠道")
                    self._notify(aid)
                stopped += 1
        return stopped

    # ---- 查询 ----

    def _available_wechat_instances(self) -> dict[str, dict[str, Any]]:
        # Deployment-owned settings, read only on the selected runner.
        try:
            entries = json.loads(self.secrets_file.with_name("wechat_instances.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        if not isinstance(entries, dict):
            return {}
        in_use = {
            str(account["config"].get("base_url") or "").strip().rstrip("/")
            for account in self._accounts.values() if account["driver"] == "wechat-channel"
        }
        available = {}
        for aid, instance in entries.items():
            if not ACCOUNT_ID_RE.fullmatch(aid) or aid in self._accounts or not isinstance(instance, dict):
                continue
            config = instance.get("config")
            base_url = config.get("base_url") if isinstance(config, dict) else None
            if not isinstance(base_url, str) or not base_url.strip() or base_url.strip().rstrip("/") in in_use:
                continue
            available[aid] = instance
        return available

    def _accounts_snapshot(self) -> list[dict[str, Any]]:
        return [
            {"id": a["id"], "driver": a["driver"], "name": a["name"], "enabled": a["enabled"],
             "config": dict(a.get("config") or {}), "builtin": a.get("builtin", False)}
            for a in self._accounts.values()
        ]

    def drivers(self) -> list[dict[str, Any]]:
        with self._lock:
            counts: dict[str, int] = {}
            for a in self._accounts.values():
                counts[a["driver"]] = counts.get(a["driver"], 0) + 1
            result = [spec.public(counts.get(spec.id, 0)) for spec in self._drivers.values()]
            for driver in result:
                if driver["id"] == "wechat-channel":
                    adapter = self._drivers[driver["id"]].adapter_cls
                    driver["can_install"] = bool(adapter and adapter.supports_managed_instances())
                    driver["configured_instances"] = [
                        {"id": aid, "name": str(instance.get("name") or aid)}
                        for aid, instance in self._available_wechat_instances().items()
                    ]
            snapshot = self._accounts_snapshot()
            pairs = [(entry, self._drivers[entry["id"]].adapter_cls) for entry in result]
        for entry, adapter in pairs:
            if adapter:
                for key, value in adapter.driver_info(snapshot).items():
                    entry.setdefault(key, value)
        return result

    def _public_account(self, account_id: str) -> dict[str, Any]:
        acct = self._accounts[account_id]
        spec = self._drivers.get(acct["driver"])
        merged = self._merged_config(account_id)
        secret_names = {
            f["name"] for f in (spec.config_schema if spec else []) if isinstance(f, dict) and f.get("secret")
        }
        masked: dict[str, Any] = {}
        for k, v in merged.items():
            if k in secret_names:
                masked[k] = "***" if v else None
            else:
                masked[k] = v
        for k in secret_names:
            masked.setdefault(k, None)
        state = self._states.get(account_id)
        if state is None:
            if not acct["enabled"]:
                state = LoginState(status="disabled")
            elif acct.get("builtin"):
                state = LoginState(status="connected", account_label="控制台内置")
            else:
                state = LoginState(status="disconnected")
        caps = spec.capabilities.to_dict() if spec else ChannelCapabilities().to_dict()
        if spec and spec.adapter_cls:
            caps["qr_login"] = bool(caps["qr_login"] or spec.adapter_cls.account_qr_login(merged))
        live = self._adapters.get(account_id)
        extra_meta = live.public_meta() if live is not None else {}
        return {
            "id": acct["id"],
            "driver": acct["driver"],
            "driver_name": spec.name if spec else acct["driver"],
            "channel_type": spec.channel_type if spec else acct["driver"].removesuffix("-channel"),
            "icon": spec.icon if spec else "",
            "name": acct["name"],
            "enabled": bool(acct["enabled"]),
            "builtin": bool(acct.get("builtin")),
            "managed_instance": bool(acct.get("managed_instance")),
            "status": state.status,
            "login_state": state.to_dict(),
            "error": state.error,
            "auth": spec.auth if spec else "none",
            "config_schema": spec.config_schema if spec else [],
            "config": masked,
            "capabilities": caps,
            "webhook_path": f"/api/channels/{urllib.parse.quote(acct['id'])}/webhook" if caps.get("webhook") else None,
            **extra_meta,
        }

    def list(self) -> list[dict[str, Any]]:
        with self._lock:
            return [self._public_account(aid) for aid in self._accounts]

    def get(self, account_id: str) -> dict[str, Any] | None:
        with self._lock:
            if account_id not in self._accounts:
                return None
            return self._public_account(account_id)

    def live_adapter(self, account_id: str) -> ChannelAdapter | None:
        with self._lock:
            return self._adapters.get(account_id)

    def has_account(self, account_id: str) -> bool:
        with self._lock:
            return account_id in self._accounts

    # ---- 多账号 CRUD & 登录管理 ----

    def create(self, fields: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            driver_id = str(fields.get("driver") or "").strip()
            spec = self._drivers.get(driver_id)
            if spec is None:
                raise ChannelError(f"未知渠道驱动：{driver_id}")
            if spec.builtin:
                raise ChannelConflict("网页会话为内置单实例渠道，不能重复创建")
            if not spec.implemented:
                raise ChannelConflict(f"渠道驱动「{spec.name}」尚未实现适配器")
            name = str(fields.get("name") or "").strip()
            if not name:
                raise ChannelError("请输入渠道账号名称")
            raw_id = str(fields.get("id") or "").strip()
            config = fields.get("config") or {}
            if instance_id := fields.get("configured_instance"):
                instance = self._available_wechat_instances().get(instance_id) if driver_id == "wechat-channel" else None
                if instance is None:
                    raise ChannelConflict("该微信实例不可用，请刷新后重选")
                raw_id = instance_id
                config = instance["config"]
            managed = fields.get("managed_instance") is True
            adapter = spec.adapter_cls
            if managed and (not adapter or not adapter.supports_managed_instances()):
                raise ChannelConflict("这台设备尚未启用微信实例自动安装")
            aid = f"{spec.channel_type}-{secrets.token_hex(6)}" if managed else (
                _valid_account_id(raw_id) if raw_id else f"{spec.channel_type}-{secrets.token_hex(4)}"
            )
            if aid.casefold() == "web" or any(existing.casefold() == aid.casefold() for existing in self._accounts):
                raise ChannelConflict(f"渠道账号已存在：{aid}")
            enabled = fields.get("enabled", True) is not False
            if managed:
                config = adapter.provision_instance(aid, self._managed_dir(aid))
            try:
                owned = {}
                if adapter:
                    config, owned = adapter.prepare_account(aid, config, fields.get("cli_setup"), self._accounts_snapshot())
                pub_cfg, sec_cfg = self._validate_and_split_config(spec, config)
                pub_cfg.update(owned)
                self._accounts[aid] = {
                    "id": aid, "driver": driver_id, "name": name, "enabled": enabled,
                    "config": pub_cfg, "builtin": False, "managed_instance": managed,
                }
                self._write_secrets(aid, sec_cfg)
                self._save_accounts()
            except Exception:
                self._accounts.pop(aid, None)
                if managed:
                    adapter.remove_managed_instance(self._managed_dir(aid))
                    self._write_secrets(aid, {})
                raise
            if self._started:
                self._start_account_unlocked(aid)
            self._notify(aid)
            return self._public_account(aid)

    def update(self, account_id: str, fields: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            if account_id not in self._accounts:
                raise KeyError(account_id)
            acct = self._accounts[account_id]
            if acct.get("builtin"):
                raise ChannelConflict("内置网页会话不可修改配置")
            spec = self._drivers.get(acct["driver"])
            if "name" in fields and fields["name"] is not None:
                clean_name = str(fields["name"]).strip()
                if not clean_name:
                    raise ChannelError("渠道账号名称不能为空")
            if "config" in fields and fields["config"] is not None:
                if not isinstance(fields["config"], dict):
                    raise ChannelError("config 必须是对象")
                if acct.get("managed_instance"):
                    cur_pub = acct.get("config") or {}
                    for locked in ("base_url", "api_token", "novnc_url", "connection_mode"):
                        if locked not in fields["config"]:
                            continue
                        val = fields["config"][locked]
                        if locked == "api_token":
                            if val != "***":
                                raise ChannelConflict("自动安装的微信实例不支持修改服务地址或凭据")
                        elif locked == "connection_mode":
                            if str(val or "mimicwx").strip().lower() != str(cur_pub.get("connection_mode") or "mimicwx").strip().lower():
                                raise ChannelConflict("自动安装的微信实例不支持切换接入方式")
                        elif val != cur_pub.get(locked):
                            raise ChannelConflict("自动安装的微信实例不支持修改服务地址或凭据")
                if spec is not None:
                    pub_cfg, sec_cfg = self._validate_and_split_config(
                        spec,
                        fields["config"],
                        existing_public=acct.get("config"),
                        existing_secrets=self._saved_secrets(account_id),
                    )
                    if spec.adapter_cls:
                        spec.adapter_cls.check_update(
                            self._merged_config(account_id), fields["config"], self._accounts_snapshot(), account_id
                        )
                    acct["config"] = pub_cfg
                    self._write_secrets(account_id, sec_cfg)
            if fields.get("name") is not None:
                acct["name"] = clean_name
            if "enabled" in fields and fields["enabled"] is not None:
                acct["enabled"] = bool(fields["enabled"])
            self._save_accounts()
            if self._started:
                self._start_account_unlocked(account_id)
            self._notify(account_id)
            return self._public_account(account_id)

    def set_enabled(self, account_id: str, enabled: bool) -> dict[str, Any]:
        with self._lock:
            if account_id not in self._accounts:
                raise KeyError(account_id)
            acct = self._accounts[account_id]
            if acct.get("builtin") and not enabled:
                raise ChannelConflict("网页会话是内置渠道，不能停用")
            acct["enabled"] = bool(enabled)
            self._save_accounts()
            if self._started:
                self._start_account_unlocked(account_id)
            else:
                self._states[account_id] = LoginState(status="disabled" if not enabled else "disconnected")
            self._notify(account_id)
            return self._public_account(account_id)

    def reconnect(self, account_id: str) -> dict[str, Any]:
        with self._lock:
            if account_id not in self._accounts:
                raise KeyError(account_id)
            acct = self._accounts[account_id]
            if not acct["enabled"]:
                acct["enabled"] = True
                self._save_accounts()
            self._start_account_unlocked(account_id)
            self._notify(account_id)
            return self._public_account(account_id)

    def start_login(self, account_id: str) -> dict[str, Any]:
        with self._lock:
            if account_id not in self._accounts:
                raise KeyError(account_id)
            acct = self._accounts[account_id]
            if acct.get("builtin"):
                return self._public_account(account_id)
            if not acct["enabled"]:
                acct["enabled"] = True
                self._save_accounts()
            adapter = self._adapters.get(account_id)
            if adapter is None:
                self._start_account_unlocked(account_id)
                adapter = self._adapters.get(account_id)
            if adapter is not None:
                state = adapter.start_login()
                self._states[account_id] = state
            self._notify(account_id)
            return self._public_account(account_id)

    def login_challenge(self, account_id: str) -> dict[str, Any]:
        return self._login_request(account_id)

    def login_action(self, account_id: str, action: str) -> dict[str, Any]:
        return self._login_request(account_id, action)

    def _login_request(self, account_id: str, action: str | None = None) -> dict[str, Any]:
        with self._lock:
            if account_id not in self._accounts:
                raise KeyError(account_id)
            adapter = self._adapters.get(account_id)
        if adapter is None:
            raise ChannelConflict("请先启用渠道账号")
        challenge = adapter.login_challenge() if action is None else adapter.login_action(action)
        with self._lock:
            if self._adapters.get(account_id) is not adapter:
                raise ChannelConflict("渠道连接已变化，请重新打开登录窗口")
        return challenge

    def logout(self, account_id: str) -> dict[str, Any]:
        with self._lock:
            if account_id not in self._accounts:
                raise KeyError(account_id)
            acct = self._accounts[account_id]
            if acct.get("builtin"):
                raise ChannelConflict("内置网页会话不支持登出")
            merged_cfg = self._merged_config(account_id)
            if merged_cfg.get("cli_profile_owned") is True:
                raise ChannelConflict("控制台托管创建的飞书账号不支持退出登录，请直接停用或删除账号")
            spec = self._drivers.get(acct["driver"])
            if spec and spec.adapter_cls and not spec.adapter_cls.allows_logout(merged_cfg):
                raise ChannelConflict("控制台托管创建的飞书账号不支持退出登录，请直接停用或删除账号")
            adapter = self._adapters.get(account_id)
            if adapter is not None:
                try:
                    adapter.logout()
                finally:
                    self._adapters.pop(account_id, None)
            else:
                sdir = self._session_dir(account_id)
                if sdir.exists():
                    shutil.rmtree(sdir, ignore_errors=True)
            acct["enabled"] = False
            self._states[account_id] = LoginState(status="disabled")
            self._save_accounts()
            self._notify(account_id)
            return self._public_account(account_id)

    def delete(self, account_id: str) -> None:
        with self._lock:
            if account_id not in self._accounts:
                raise KeyError(account_id)
            if self._accounts[account_id].get("builtin"):
                raise ChannelConflict("内置网页会话不能删除")
            self._stop_account_unlocked(account_id)
            account = self._accounts[account_id]
            spec = self._drivers.get(account["driver"])
            try:
                merged_cfg = self._merged_config(account_id)
                if account.get("managed_instance"):
                    if spec is None or spec.adapter_cls is None:
                        raise ChannelConflict("请恢复渠道驱动后再卸载微信实例")
                    spec.adapter_cls.remove_managed_instance(self._managed_dir(account_id))
                if merged_cfg.get("cli_profile_owned") is True and (spec is None or spec.adapter_cls is None):
                    raise ChannelConflict("请恢复渠道驱动后再删除托管飞书账号")
                if spec and spec.adapter_cls:
                    spec.adapter_cls.release_account(merged_cfg, self._session_dir(account_id))
            except (ChannelError, ChannelConflict, ChannelDeliveryError, OSError):
                self._start_account_unlocked(account_id)
                raise
            self._accounts.pop(account_id, None)
            self._states.pop(account_id, None)
            self._write_secrets(account_id, {})
            sdir = self._session_dir(account_id)
            if sdir.exists():
                shutil.rmtree(sdir, ignore_errors=True)
            self._save_accounts()
            self._notify(account_id, deleted=True)

    def handle_webhook(
        self,
        account_id: str,
        *,
        headers: dict[str, str],
        body: bytes,
        query: dict[str, str],
        method: str = "POST",
    ) -> dict[str, Any]:
        with self._lock:
            if account_id not in self._accounts:
                raise KeyError(account_id)
            acct = self._accounts[account_id]
            if not acct["enabled"]:
                raise ChannelConflict(f"渠道账号已停用：{account_id}")
            adapter = self._adapters.get(account_id)
        if adapter is None:
            raise ChannelDeliveryError(f"渠道账号未就绪：{account_id}")
        return adapter.handle_webhook(headers=headers, body=body, query=query, method=method)

    def bridge_launcher(self, account_id: str, platform_name: str, *, server_url: str = "") -> dict[str, Any]:
        with self._lock:
            if account_id not in self._accounts:
                raise KeyError(account_id)
            adapter = self._adapters.get(account_id)
        if adapter is None:
            raise ChannelConflict("请先启用渠道账号")
        return adapter.bridge_launcher(platform_name, server_url=server_url)

    def send_bridge_test(self, account_id: str, *, chat_name: str = "文件传输助手", text: str = "") -> dict[str, Any]:
        with self._lock:
            if account_id not in self._accounts:
                raise KeyError(account_id)
            adapter = self._adapters.get(account_id)
        if adapter is None:
            raise ChannelConflict("请先启用渠道账号")
        fn = getattr(adapter, "send_bridge_test_message", None)
        if not callable(fn):
            raise ChannelConflict("该渠道暂不支持一键连通测试")
        return fn(chat_name=chat_name, text=text)

    def handle_bridge(
        self,
        account_id: str,
        action: str,
        *,
        headers: dict[str, str],
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        with self._lock:
            if account_id not in self._accounts:
                return {"status_code": 401, "body": {"error": "桥接令牌无效"}}
            acct = self._accounts[account_id]
            merged = self._merged_config(account_id)
            enabled = bool(acct["enabled"])
            adapter = self._adapters.get(account_id)
        if not enabled or adapter is None:
            # 停用或未就绪前先验证 bridge_token，避免未鉴权请求探测账号存在性或启停状态
            expected = str(merged.get("bridge_token") or "").strip()
            provided = str(headers.get("x-pca-bridge-token") or "").strip()
            if not provided:
                auth = str(headers.get("authorization") or "")
                scheme, _, bearer_tok = auth.partition(" ")
                if scheme.lower() == "bearer":
                    provided = bearer_tok.strip()
            if not expected or not provided or not hmac.compare_digest(provided, expected):
                return {"status_code": 401, "body": {"error": "桥接令牌无效"}}
            if not enabled:
                return {"status_code": 409, "body": {"error": f"渠道账号已停用：{account_id}"}}
            raise ChannelDeliveryError(f"渠道账号未就绪：{account_id}")
        return adapter.handle_bridge(action, headers=headers, payload=payload)

    def bound_channels(self, role: str = "agent") -> dict[str, Any]:
        """构造供单轮 ToolContext 使用的通道映射（web 返回真 WebChannel 以完全兼容既有单测与扩展）。"""
        out: dict[str, Any] = build_channels(self.store, self.workspace, self.runtime_config, role)
        with self._lock:
            for aid, acct in self._accounts.items():
                if aid == "web" or acct.get("builtin"):
                    continue
                out[aid] = BoundAccountChannel(
                    self,
                    aid,
                    self.store,
                    self.workspace,
                    config=self.runtime_config,
                    role=role,
                )
        return out
