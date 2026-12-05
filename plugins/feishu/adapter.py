"""飞书（Feishu / Lark）渠道适配器插件。

特性：
1. 多账号完全隔离：每个账号拥有独立的凭证配置、HTTP 客户端与独立接收线程，
   凭证与 profile 均从运行期配置读取。
2. 三种接入模式：
   - websocket（默认）：原生实现飞书 PBBP2 Protobuf 二进制帧协议 + /callback/ws/endpoint 握手 + 心跳 + 分片重组 + 自动重连，无需公网地址。
   - webhook：支持 url_verification 握手、AES-256-CBC 回调解密（Encrypt Key）、X-Lark-Signature SHA-256 验签与 Verification Token 校验。
   - lark_cli：托管调用本机已登录的 lark-cli（event consume + OpenAPI / im +messages-send），密钥仅由 lark-cli 本机加密存储管理，无需明文保存 App Secret。
3. 共享骑手会话支撑：入站完整提取 open_id / union_id / chat_id，同一骑手跨多个飞书应用账号时可凭 union_id 自动归并到同一会话。
4. 全功能出站：支持纯文本、图片上传与发送、文件上传与发送、互动卡片定位消息（带高德地图导航链接）。
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import shutil
import signal
import subprocess
import threading
import time
import urllib.parse
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

try:
    import pwd
except ImportError:  # Windows
    pwd = None  # type: ignore[assignment]

import httpx
import websockets
from cryptography.hazmat.primitives import padding as sym_padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from core.channels_adapter import (
    ChannelAdapter,
    ChannelCapabilities,
    ChannelConflict,
    ChannelDeliveryError,
    ChannelError,
    LoginState,
    DeliveryReceipt,
    InboundEvent,
    register_channel_driver,
)

log = logging.getLogger(__name__)

FEISHU_DOMAINS = {
    "feishu": "https://open.feishu.cn",
    "lark": "https://open.larksuite.com",
}

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tiff"}
FILE_TYPE_MAP = {
    ".opus": "opus",
    ".mp4": "mp4",
    ".pdf": "pdf",
    ".doc": "doc",
    ".docx": "doc",
    ".xls": "xls",
    ".xlsx": "xls",
    ".ppt": "ppt",
    ".pptx": "ppt",
}

MENTION_RE = re.compile(r"@_user_\d+\s*")

# ---- 飞书长连接 PBBP2 Protobuf 编解码（零额外依赖、线程安全） ----

FRAME_CONTROL = 0
FRAME_DATA = 1


@dataclass
class Pbbp2Frame:
    seq_id: int = 0
    log_id: int = 0
    service: int = 0
    method: int = 0
    headers: list[tuple[str, str]] = field(default_factory=list)
    payload_encoding: str = ""
    payload_type: str = ""
    payload: bytes = b""
    log_id_new: str = ""

    def header_map(self) -> dict[str, str]:
        return {k: v for k, v in self.headers}

    def header(self, key: str, default: str = "") -> str:
        for k, v in self.headers:
            if k == key:
                return v
        return default


def _encode_varint(value: int) -> bytes:
    if value < 0:
        value &= (1 << 64) - 1
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            break
    return bytes(out)


def _decode_varint(buf: bytes, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    length = len(buf)
    while pos < length:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7
        if shift > 64:
            raise ValueError("protobuf varint overflow")
    raise ValueError("truncated protobuf varint")


def _encode_field_varint(field_num: int, value: int) -> bytes:
    if not value:
        return b""
    return _encode_varint((field_num << 3) | 0) + _encode_varint(value)


def _encode_field_bytes(field_num: int, value: bytes) -> bytes:
    if not value:
        return b""
    return _encode_varint((field_num << 3) | 2) + _encode_varint(len(value)) + value


def _encode_header(key: str, value: str) -> bytes:
    return _encode_field_bytes(1, key.encode("utf-8")) + _encode_field_bytes(2, value.encode("utf-8"))


def _decode_header(buf: bytes) -> tuple[str, str]:
    pos = 0
    end = len(buf)
    key = ""
    val = ""
    while pos < end:
        tag, pos = _decode_varint(buf, pos)
        field_num, wire = tag >> 3, tag & 7
        if wire == 2:
            size, pos = _decode_varint(buf, pos)
            raw = buf[pos : pos + size]
            pos += size
            if field_num == 1:
                key = raw.decode("utf-8", errors="replace")
            elif field_num == 2:
                val = raw.decode("utf-8", errors="replace")
        elif wire == 0:
            _, pos = _decode_varint(buf, pos)
        elif wire == 1:
            pos += 8
        elif wire == 5:
            pos += 4
        else:
            raise ValueError(f"unsupported wire type {wire}")
    return key, val


def encode_pbbp2_frame(frame: Pbbp2Frame) -> bytes:
    parts = [
        _encode_field_varint(1, frame.seq_id),
        _encode_field_varint(2, frame.log_id),
        _encode_field_varint(3, frame.service),
        _encode_field_varint(4, frame.method),
    ]
    for k, v in frame.headers:
        hb = _encode_header(k, v)
        parts.append(_encode_varint((5 << 3) | 2) + _encode_varint(len(hb)) + hb)
    if frame.payload_encoding:
        parts.append(_encode_field_bytes(6, frame.payload_encoding.encode("utf-8")))
    if frame.payload_type:
        parts.append(_encode_field_bytes(7, frame.payload_type.encode("utf-8")))
    if frame.payload:
        parts.append(_encode_field_bytes(8, frame.payload))
    if frame.log_id_new:
        parts.append(_encode_field_bytes(9, frame.log_id_new.encode("utf-8")))
    return b"".join(parts)


def decode_pbbp2_frame(buf: bytes) -> Pbbp2Frame:
    pos = 0
    end = len(buf)
    frame = Pbbp2Frame()
    while pos < end:
        tag, pos = _decode_varint(buf, pos)
        field_num, wire = tag >> 3, tag & 7
        if wire == 0:
            val, pos = _decode_varint(buf, pos)
            if field_num == 1:
                frame.seq_id = val
            elif field_num == 2:
                frame.log_id = val
            elif field_num == 3:
                frame.service = val
            elif field_num == 4:
                frame.method = val
        elif wire == 2:
            size, pos = _decode_varint(buf, pos)
            raw = buf[pos : pos + size]
            pos += size
            if field_num == 5:
                frame.headers.append(_decode_header(raw))
            elif field_num == 6:
                frame.payload_encoding = raw.decode("utf-8", errors="replace")
            elif field_num == 7:
                frame.payload_type = raw.decode("utf-8", errors="replace")
            elif field_num == 8:
                frame.payload = raw
            elif field_num == 9:
                frame.log_id_new = raw.decode("utf-8", errors="replace")
        elif wire == 1:
            pos += 8
        elif wire == 5:
            pos += 4
        else:
            raise ValueError(f"unsupported wire type {wire}")
    return frame


# ---- Webhook 加解密与验签 ----

def decrypt_feishu_payload(encrypt_b64: str, encrypt_key: str) -> dict[str, Any]:
    """按飞书开放平台规范执行 AES-256-CBC 解密（key = sha256(encrypt_key)，前 16 字节为 IV）。"""
    if not encrypt_key:
        raise ValueError("收到加密回调但未配置 encrypt_key")
    raw = base64.b64decode(encrypt_b64)
    if len(raw) < 32:
        raise ValueError("密文长度不合法")
    key = hashlib.sha256(encrypt_key.encode("utf-8")).digest()
    iv, ciphertext = raw[:16], raw[16:]
    cipher = Cipher(algorithms.AES(key), modes.CBC(iv))
    decryptor = cipher.decryptor()
    padded = decryptor.update(ciphertext) + decryptor.finalize()
    unpadder = sym_padding.PKCS7(128).unpadder()
    plaintext = unpadder.update(padded) + unpadder.finalize()
    return json.loads(plaintext.decode("utf-8"))


def verify_feishu_signature(headers: dict[str, str], raw_body: bytes, encrypt_key: str) -> bool:
    """校验 X-Lark-Signature = sha256(timestamp + nonce + encrypt_key + raw_body)。"""
    sig = headers.get("x-lark-signature", "")
    ts = headers.get("x-lark-request-timestamp", "")
    nonce = headers.get("x-lark-request-nonce", "")
    if not sig:
        return True
    if not encrypt_key:
        return False
    material = (ts + nonce + encrypt_key).encode("utf-8") + raw_body
    expected = hashlib.sha256(material).hexdigest()
    return hmac.compare_digest(expected, sig)


def _extract_post_text(content: dict[str, Any]) -> str:
    """提取飞书富文本（post）消息中的可读纯文本。"""
    # 支持 {"zh_cn": {"title": ..., "content": [...]}} 或直接 {"title": ..., "content": [...]}
    locale_block = content
    if "content" not in content:
        for key in ("zh_cn", "en_us", "ja_jp"):
            if isinstance(content.get(key), dict):
                locale_block = content[key]
                break
        else:
            for val in content.values():
                if isinstance(val, dict) and "content" in val:
                    locale_block = val
                    break
    lines: list[str] = []
    title = str(locale_block.get("title") or "").strip()
    if title:
        lines.append(title)
    for row in locale_block.get("content") or []:
        if not isinstance(row, list):
            continue
        segs: list[str] = []
        for elem in row:
            if not isinstance(elem, dict):
                continue
            tag = elem.get("tag")
            if tag in ("text", "a"):
                txt = str(elem.get("text") or "")
                if txt:
                    segs.append(txt)
            elif tag == "at":
                name = str(elem.get("user_name") or "").strip()
                if name:
                    segs.append(f"@{name}")
            elif tag == "img":
                segs.append("[图片]")
        line = "".join(segs).strip()
        if line:
            lines.append(line)
    return "\n".join(lines).strip()


def parse_feishu_message_content(msg_type: str, raw_content: str) -> tuple[str, dict[str, Any]]:
    """将飞书 message.content JSON 解析为可读文本与结构化元信息。"""
    try:
        parsed = json.loads(raw_content) if isinstance(raw_content, str) and raw_content.strip() else {}
    except json.JSONDecodeError:
        parsed = {}
    if not isinstance(parsed, dict):
        parsed = {}

    if msg_type == "text":
        text = MENTION_RE.sub("", str(parsed.get("text") or "")).strip()
        return text, {}
    if msg_type == "post":
        return _extract_post_text(parsed), {"feishu_msg_type": "post"}
    if msg_type == "image":
        key = str(parsed.get("image_key") or "")
        return "[图片]", {"feishu_msg_type": "image", "image_key": key}
    if msg_type == "file":
        fname = str(parsed.get("file_name") or "未命名文件")
        fkey = str(parsed.get("file_key") or "")
        return f"[文件] {fname}", {"feishu_msg_type": "file", "file_name": fname, "file_key": fkey}
    if msg_type == "audio":
        return "[语音消息]", {"feishu_msg_type": "audio", "file_key": str(parsed.get("file_key") or "")}
    if msg_type == "location":
        name = str(parsed.get("name") or "").strip()
        return f"[位置] {name}" if name else "[位置]", {
            "feishu_msg_type": "location",
            "longitude": parsed.get("longitude"),
            "latitude": parsed.get("latitude"),
        }
    return f"[飞书消息:{msg_type}]", {"feishu_msg_type": msg_type}


def parse_lark_cli_message_content(msg_type: str, raw_content: Any) -> tuple[str, dict[str, Any]]:
    """解析 lark-cli event consume 输出的 content（预渲染纯文本或 JSON 字符串）。"""
    if isinstance(raw_content, dict):
        return parse_feishu_message_content(msg_type, json.dumps(raw_content, ensure_ascii=False))
    raw = str(raw_content or "").strip()
    if raw.startswith("{"):
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            parsed = None
        if isinstance(parsed, dict):
            return parse_feishu_message_content(msg_type, raw)

    cleaned = MENTION_RE.sub("", raw).strip()
    if cleaned:
        if msg_type == "text":
            return cleaned, {}
        return cleaned, {"feishu_msg_type": msg_type}
    if msg_type == "text":
        return "", {}
    fallback = {
        "image": "[图片]",
        "file": "[文件]",
        "audio": "[语音消息]",
        "location": "[位置]",
    }
    return fallback.get(msg_type, f"[飞书消息:{msg_type}]"), {"feishu_msg_type": msg_type}


def _parse_cli_json(raw: str) -> dict[str, Any]:
    text = (raw or "").strip()
    if not text:
        return {}
    try:
        obj = json.loads(text)
        return obj if isinstance(obj, dict) else {}
    except json.JSONDecodeError:
        pass
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        try:
            obj = json.loads(text[start : end + 1])
            return obj if isinstance(obj, dict) else {}
        except json.JSONDecodeError:
            return {}
    return {}


def _extract_cli_error(payload: dict[str, Any], fallback: str = "") -> str:
    err = payload.get("error")
    if isinstance(err, dict):
        msg = str(err.get("message") or err.get("msg") or "").strip()
        code = err.get("code")
        if msg and code is not None:
            return f"{msg} (code={code})"
        if msg:
            return msg
    elif isinstance(err, str) and err.strip():
        return err.strip()
    msg = str(payload.get("msg") or payload.get("message") or "").strip()
    return msg or fallback


def _extract_cli_message_id(payload: dict[str, Any]) -> str:
    data = payload.get("data")
    if isinstance(data, dict):
        direct = str(data.get("message_id") or "").strip()
        if direct:
            return direct
        nested = data.get("data")
        if isinstance(nested, dict):
            return str(nested.get("message_id") or "").strip()
    return str(payload.get("message_id") or "").strip()


# ---- 飞书多账号适配器实现 ----

_PROFILE_CACHE_TTL = 15.0
_PROFILE_CACHE: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}
_PROFILE_LOCK = threading.Lock()
_INIT_TIMEOUT_SEC = 600.0
_REFRESH_COOLDOWN_SEC = 5.0


def _invalidate_profile_cache() -> None:
    with _PROFILE_LOCK:
        _PROFILE_CACHE.clear()


def _format_init_error(lines: list[str]) -> str:
    joined = "\n".join(lines)
    parsed = _parse_cli_json(joined)
    if parsed:
        extracted = _extract_cli_error(parsed)
        if extracted:
            return extracted[:200]
    for raw in reversed(lines):
        line = "".join(c for c in raw.strip() if c.isprintable())
        if not line or "http" in line.lower() or any(ch in line for ch in "█▄▀"):
            continue
        if line.startswith(("{", "}", "[", "]")):
            continue
        return line[:200]
    return "飞书扫码配置启动失败，请重试"


def _spawn_cli(
    cmd: list[str], *, stdin: int, stdout: int, stderr: int, env: dict[str, str], cwd: str | None = None
) -> subprocess.Popen[str]:
    group = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {"start_new_session": True}
    return subprocess.Popen(cmd, stdin=stdin, stdout=stdout, stderr=stderr, env=env, cwd=cwd,
                            text=True, encoding="utf-8", errors="replace", bufsize=1, **group)


def _terminate_proc_group(proc: subprocess.Popen[str], timeout: float = 3.0) -> None:
    pid = getattr(proc, "pid", None)
    if isinstance(pid, int) and pid > 0:
        if os.name == "nt":
            try:
                subprocess.run(
                    ["taskkill", "/T", "/F", "/PID", str(pid)],
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    timeout=timeout,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
            except (OSError, subprocess.TimeoutExpired):
                pass
        else:
            try:
                os.killpg(pid, signal.SIGTERM)
                try:
                    proc.wait(timeout=timeout)
                except subprocess.TimeoutExpired:
                    pass
                # A wrapper can exit before a descendant that still owns its pipes.
                try:
                    os.killpg(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait(timeout=timeout)
                return
            except (ProcessLookupError, PermissionError):
                pass
    if proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=timeout)
        except ProcessLookupError:
            pass


def _cli_run(
    exe: str, args: list[str], timeout: int, *, home_dir: Path | None = None
) -> subprocess.CompletedProcess[str]:
    extra = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)} if os.name == "nt" else {}
    return subprocess.run(
        [exe, *args],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=FeishuChannelAdapter._cli_env(home_dir=home_dir),
        **extra,
    )


_CLI_CREDENTIAL_ENV_VARS = frozenset({
    "LARKSUITE_CLI_APP_ID",
    "LARKSUITE_CLI_APP_SECRET",
    "LARKSUITE_CLI_BRAND",
    "LARKSUITE_CLI_USER_ACCESS_TOKEN",
    "LARKSUITE_CLI_TENANT_ACCESS_TOKEN",
    "LARKSUITE_CLI_TENANT_ACCESS_TOKEN_SOURCE",
    "LARKSUITE_CLI_TOKEN_ONLY",
    "LARKSUITE_CLI_DEFAULT_AS",
    "LARKSUITE_CLI_PROFILE",
    "LARKSUITE_CLI_STRICT_MODE",
    "LARKSUITE_CLI_AUTH_PROXY",
    "LARKSUITE_CLI_PROXY_KEY",
    "FEISHU_APP_ID",
    "FEISHU_APP_SECRET",
    "FEISHU_DOMAIN",
    "FEISHU_PROFILE",
})
_CLI_WORKSPACE_ENV_PREFIXES = ("OPENCLAW_", "HERMES_")
_CLI_WORKSPACE_ENV_VARS = frozenset({"LARK_CHANNEL", "LARK_CHANNEL_CONFIG"})


def _query_lark_cli_profiles(
    cli_bin: str = "lark-cli", *, use_cache: bool = True, home_dir: Path | None = None
) -> dict[str, Any]:
    exe = FeishuChannelAdapter._find_cli_bin(cli_bin)
    if not exe:
        return {"available": False, "profiles": [], "error": "未找到 lark-cli"}
    if home_dir is not None:
        scope_key = str(home_dir.resolve())
    else:
        raw_cfg = os.environ.get("LARKSUITE_CLI_CONFIG_DIR", "").strip()
        scope_key = f"host:{Path(raw_cfg).expanduser().resolve()}" if raw_cfg else "host:"
    cache_key = (exe, scope_key)
    with _PROFILE_LOCK:
        cached = _PROFILE_CACHE.get(cache_key)
        if use_cache and cached and time.monotonic() - cached[0] < _PROFILE_CACHE_TTL:
            return cached[1]
        result = {"available": True, "profiles": [], "external_active_app_ids": set(), "error": None}
        try:
            res = _cli_run(exe, ["profile", "list"], 5, home_dir=home_dir)
            profiles = json.loads(res.stdout)
            if res.returncode or not isinstance(profiles, list):
                raise ValueError
            result["profiles"] = [
                {"name": p["name"], "app_id": p.get("appId") or "", "brand": p.get("brand") or "",
                 "active": bool(p.get("active"))}
                for p in profiles if isinstance(p, dict) and isinstance(p.get("name"), str)
            ]
        except (OSError, subprocess.TimeoutExpired, ValueError):
            result["error"] = "无法读取 lark-cli Profile 列表"
        if home_dir is None:
            try:
                res = _cli_run(exe, ["event", "status", "--json"], 5)
                if not res.returncode:
                    apps = json.loads(res.stdout)["apps"]
                    result["external_active_app_ids"] = {
                        a["app_id"] for a in apps if a.get("active_consumers", 0) > 0
                    }
            except (OSError, subprocess.TimeoutExpired, ValueError, KeyError, AttributeError, TypeError):
                pass
        if result["error"] is None:
            _PROFILE_CACHE[cache_key] = time.monotonic(), result
        return result


def _validate_feishu_cli_url(raw_line: str, domain: str) -> str | None:
    clean = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", raw_line)
    match = re.search(r"https://open\.(?:feishu\.cn|larksuite\.com)/page/cli\?[^\s\"'<>]+", clean)
    if match:
        url = match.group()
        parts = urllib.parse.urlsplit(url)
        host = "open.larksuite.com" if domain == "lark" else "open.feishu.cn"
        code = urllib.parse.parse_qs(parts.query).get("user_code") or [""]
        if parts.scheme == "https" and parts.netloc == host and parts.path == "/page/cli" and code[0].strip():
            return url
    return None


@register_channel_driver("feishu")
class FeishuChannelAdapter(ChannelAdapter):
    """飞书应用机器人渠道驱动：每个账号独立运行、凭证隔离、支持长连接、Webhook 与 lark-cli 托管模式。"""

    driver_id = "feishu"
    channel_type = "feishu"
    capabilities_spec = ChannelCapabilities(
        text=True,
        file=True,
        image=True,
        location=True,
        webhook=True,
        long_connection=True,
        qr_login=False,
        group_chat=True,
    )

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._token_lock = threading.Lock()
        self._tenant_token: str = ""
        self._token_expires_at: float = 0.0
        self._stop_event = threading.Event()
        self._ws_thread: threading.Thread | None = None
        self._ws_loop: asyncio.AbstractEventLoop | None = None
        self._ws_conn: Any = None
        self._setup_lock = threading.RLock()
        self._init_proc: subprocess.Popen[str] | None = None
        self._init_timer: threading.Timer | None = None
        self._init_stage = "idle"
        self._init_message = ""
        self._init_url = ""
        self._init_url_event = threading.Event()
        self._init_gen = 0
        self._last_refresh_at = float("-inf")
        self._cli_lock = threading.Lock()
        self._cli_proc: subprocess.Popen[str] | None = None
        self._cli_thread: threading.Thread | None = None
        self._chunk_cache: dict[str, dict[str, Any]] = {}
        self._http = httpx.Client(timeout=20.0)

    # ---- 配置读取 ----

    @property
    def app_id(self) -> str:
        return str(self.config.get("app_id") or "").strip()

    @property
    def app_secret(self) -> str:
        return str(self.config.get("app_secret") or "").strip()

    @property
    def connection_mode(self) -> str:
        mode = str(self.config.get("connection_mode") or "websocket").strip().lower()
        return mode if mode in ("websocket", "webhook", "lark_cli") else "websocket"

    @property
    def cli_profile(self) -> str:
        return str(self.config.get("cli_profile") or "").strip()

    @property
    def cli_bin(self) -> str:
        return str(self.config.get("cli_bin") or "lark-cli").strip() or "lark-cli"

    @property
    def cli_profile_owned(self) -> bool:
        return self.config.get("cli_profile_owned") is True

    @property
    def cli_app_id(self) -> str:
        return str(self.config.get("cli_app_id") or "").strip()

    @classmethod
    def _find_cli_bin(cls, cli_bin: str = "lark-cli") -> str | None:
        exe = cli_bin if Path(cli_bin).is_file() else shutil.which(cli_bin)
        if not exe:
            return None
        path = Path(exe).resolve()
        candidates = []
        if path.parts[-4:] == ("@larksuite", "cli", "scripts", "run.js"):
            candidates.append(path.parent.parent / "bin")
        elif path.name.lower() == "lark-cli.cmd":
            candidates.extend([path.parent / "node_modules/@larksuite/cli/bin",
                               path.parent.parent / "@larksuite/cli/bin", path.parent.parent / "bin"])
        for directory in candidates:
            binary = directory / ("lark-cli.exe" if os.name == "nt" else "lark-cli")
            if binary.is_file() and os.access(binary, os.X_OK):
                return str(binary)
        return str(path)

    def _resolve_cli_bin(self) -> str | None:
        return self._find_cli_bin(self.cli_bin)

    @staticmethod
    def _isolated_home_dir(session_dir: Path) -> Path:
        return Path(session_dir).resolve() / "lark_cli_home"

    @staticmethod
    def _short_runtime_link(real_cfg: Path) -> Path | None:
        if os.name == "nt" or len(str(real_cfg).encode("utf-8")) <= 50:
            return None
        uid = os.getuid() if hasattr(os, "getuid") else 0
        bases: list[Path] = []
        xdg = os.environ.get("XDG_RUNTIME_DIR", "").strip()
        if xdg:
            xdg_path = Path(xdg)
            if xdg_path.is_absolute():
                cand = xdg_path / "pca-lc"
                if len(str(cand).encode("utf-8")) <= 30:
                    bases.append(cand)
        tmp_base = Path(f"/tmp/pca-lc-{uid}")
        if tmp_base not in bases:
            bases.append(tmp_base)
        digest = hashlib.sha256(str(real_cfg).encode("utf-8")).hexdigest()[:12]
        for base in bases:
            try:
                if base.is_symlink():
                    continue
                base.mkdir(mode=0o700, parents=True, exist_ok=True)
                st = base.lstat()
                if hasattr(os, "getuid") and st.st_uid != uid:
                    continue
                os.chmod(base, 0o700)
                link = base / digest
                if link.is_symlink():
                    if os.readlink(link) != str(real_cfg):
                        link.unlink()
                        link.symlink_to(real_cfg)
                elif not link.exists():
                    link.symlink_to(real_cfg)
                else:
                    continue
                return link
            except OSError:
                continue
        return None

    @classmethod
    def _isolated_config_dir(cls, home_dir: Path, *, create: bool = True) -> Path:
        real_cfg = Path(home_dir).resolve() / ".lark-cli"
        if create:
            real_cfg.mkdir(mode=0o700, parents=True, exist_ok=True)
            short = cls._short_runtime_link(real_cfg)
            if short is not None:
                return short
        return real_cfg

    @classmethod
    def _cleanup_short_runtime_link(cls, home_dir: Path) -> None:
        if os.name == "nt":
            return
        real_cfg = Path(home_dir).resolve() / ".lark-cli"
        uid = os.getuid() if hasattr(os, "getuid") else 0
        digest = hashlib.sha256(str(real_cfg).encode("utf-8")).hexdigest()[:12]
        bases = [Path(f"/tmp/pca-lc-{uid}")]
        xdg = os.environ.get("XDG_RUNTIME_DIR", "").strip()
        if xdg and Path(xdg).is_absolute():
            bases.insert(0, Path(xdg) / "pca-lc")
        for base in bases:
            link = base / digest
            try:
                if link.is_symlink() and os.readlink(link) == str(real_cfg):
                    link.unlink(missing_ok=True)
            except OSError:
                pass

    def _cli_home_dir(self) -> Path | None:
        return self._isolated_home_dir(self.session_dir) if self.cli_profile_owned else None

    @staticmethod
    def _resolve_profile_entry(profiles: list[dict[str, Any]], selector: str) -> dict[str, Any] | None:
        clean = selector.strip()
        if not clean:
            return None
        for profile in profiles:
            if profile.get("name") == clean:
                return profile
        for profile in profiles:
            if profile.get("app_id") == clean:
                return profile
        return None

    @classmethod
    def _bindings(cls, accounts: list[dict], profiles: list[dict]) -> tuple[dict[str, dict], dict[str, dict]]:
        by_profile, by_app = {}, {}
        for account in accounts:
            config = account["config"]
            if account["driver"] != "feishu":
                continue
            is_cli = str(config.get("connection_mode")).strip().lower() == "lark_cli"
            is_owned = config.get("cli_profile_owned") is True
            if not is_cli and not is_owned:
                continue
            profile = str(config.get("cli_profile") or "").strip()
            if is_cli and not is_owned and profile:
                by_profile[profile] = account
                entry = cls._resolve_profile_entry(profiles, profile)
                if entry is not None:
                    by_profile[entry["name"]] = account
                    if entry.get("app_id"):
                        by_app[entry["app_id"]] = account
                elif profile.startswith("cli_"):
                    by_app[profile] = account
            if config.get("cli_app_id"):
                by_app[str(config["cli_app_id"]).strip()] = account
        return by_profile, by_app

    @classmethod
    def driver_info(cls, accounts: list[dict[str, Any]]) -> dict[str, Any]:
        info = _query_lark_cli_profiles()
        by_profile, by_app = cls._bindings(accounts, info["profiles"])
        profiles = []
        for profile in info["profiles"]:
            account = by_profile.get(profile["name"]) or by_app.get(profile["app_id"])
            external = profile["app_id"] in info.get("external_active_app_ids", ())
            profiles.append({
                **profile, "in_use": "account" if account else "external" if external else None,
                "bound_account": {"id": account["id"], "name": account["name"]} if account else None,
            })
        return {"lark_cli": {"available": info["available"], "profiles": profiles, "error": info["error"]}}

    @classmethod
    def prepare_account(
        cls, account_id: str, config: dict[str, Any], setup: str | None, accounts: list[dict[str, Any]]
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        config = dict(config)
        cli_bin = str(config.get("cli_bin") or "lark-cli").strip() or "lark-cli"
        profile = str(config.get("cli_profile") or "").strip()
        if setup == "new":
            if not cls._find_cli_bin(cli_bin):
                raise ChannelConflict("这台设备未安装 lark-cli")
            if profile:
                raise ChannelError("扫码新建飞书应用不支持手动指定 cli_profile")
            domain = str(config.get("domain") or "feishu").strip().lower()
            if domain not in ("feishu", "lark"):
                raise ChannelError("服务区域仅支持 feishu 或 lark")
            profile = f"pca-{account_id}"
            config.update(connection_mode="lark_cli", cli_profile=profile, domain=domain)
            _invalidate_profile_cache()
            return config, {"cli_profile_owned": True}
        if setup is not None:
            raise ChannelError(f"不支持的 cli_setup：{setup}")
        if str(config.get("connection_mode") or "").strip().lower() == "lark_cli" and profile and config.get("cli_profile_owned") is not True:
            others = [a for a in accounts if a["id"] != account_id]
            by_profile, _ = cls._bindings(others, [])
            if other := by_profile.get(profile):
                raise ChannelConflict(f"该飞书配置已被「{other['name']}」使用")
            info = _query_lark_cli_profiles(cli_bin, use_cache=False)
            if info["available"] and info["error"] is None:
                entry = cls._resolve_profile_entry(info["profiles"], profile)
                if entry is None:
                    raise ChannelError(f"未找到 lark-cli Profile：{profile}")
                by_profile_resolved, by_app = cls._bindings(others, info["profiles"])
                if other := by_profile_resolved.get(entry["name"]):
                    raise ChannelConflict(f"该飞书配置已被「{other['name']}」使用")
                if entry["app_id"] and (other := by_app.get(entry["app_id"])):
                    raise ChannelConflict(f"该飞书应用已被「{other['name']}」使用")
                if entry["brand"] and not config.get("domain"):
                    config["domain"] = entry["brand"]
                _invalidate_profile_cache()
        return config, {}

    @classmethod
    def check_update(
        cls, current_config: dict[str, Any], updates: dict[str, Any], accounts: list[dict[str, Any]], account_id: str
    ) -> None:
        is_owned = current_config.get("cli_profile_owned") is True
        old_prof = str(current_config.get("cli_profile") or "").strip()
        if "cli_profile" in updates and str(updates["cli_profile"] or "").strip() != old_prof and is_owned:
            raise ChannelConflict("此账号的 lark-cli 配置由控制台创建，不能更换；请新建账号")
        merged = dict(current_config)
        for k, v in (updates or {}).items():
            if v is None:
                merged.pop(k, None)
            else:
                merged[k] = v
        old_mode = str(current_config.get("connection_mode") or "websocket").strip().lower()
        new_mode = str(merged.get("connection_mode") or "websocket").strip().lower()
        new_prof = str(merged.get("cli_profile") or "").strip()
        if new_mode == "lark_cli" and new_prof and not is_owned:
            if old_mode != "lark_cli" or new_prof != old_prof or "cli_bin" in updates:
                cls.prepare_account(account_id, merged, None, accounts)

    @classmethod
    def release_account(cls, config: dict[str, Any], session_dir: Path | None = None) -> None:
        name = str(config.get("cli_profile") or "").strip()
        if config.get("cli_profile_owned") is not True:
            if name:
                _invalidate_profile_cache()
            return
        if session_dir is None:
            return
        isolated_home = cls._isolated_home_dir(session_dir)
        if not isolated_home.exists():
            cls._cleanup_short_runtime_link(isolated_home)
            return
        cli_bin = str(config.get("cli_bin") or "lark-cli").strip() or "lark-cli"
        exe = cls._find_cli_bin(cli_bin)
        recorded = str(config.get("cli_app_id") or "").strip()
        cfg_root = isolated_home / ".lark-cli"
        has_saved_cfg = (cfg_root / "config.json").is_file() or (cfg_root / "profiles.json").is_file()
        if exe:
            try:
                _cli_run(exe, ["event", "stop", "--all", "--force"], 10, home_dir=isolated_home)
            except (OSError, subprocess.TimeoutExpired):
                pass
            info = _query_lark_cli_profiles(cli_bin, use_cache=False, home_dir=isolated_home)
            if info["error"] is not None:
                if has_saved_cfg:
                    raise ChannelDeliveryError(f"读取本地飞书配置失败，无法清理凭据：{name or isolated_home.name}")
            elif name:
                entry = next((p for p in info["profiles"] if p["name"] == name), None)
                if entry is not None:
                    actual_app = str(entry.get("app_id") or "").strip()
                    if not recorded or actual_app == recorded:
                        remove_args = ["profile", "remove", "--", name] if len(info["profiles"]) > 1 else ["config", "remove"]
                        try:
                            res = _cli_run(exe, remove_args, 10, home_dir=isolated_home)
                        except (OSError, subprocess.TimeoutExpired) as exc:
                            raise ChannelDeliveryError(f"清理本地飞书凭据失败：{name}") from exc
                        if res.returncode != 0:
                            raise ChannelDeliveryError(f"清理本地飞书凭据失败：{name}")
        elif has_saved_cfg:
            raise ChannelDeliveryError(f"未找到 lark-cli，无法清理本机飞书凭据：{name or isolated_home.name}")
        try:
            shutil.rmtree(isolated_home)
        except OSError as exc:
            raise ChannelDeliveryError(f"清理本地飞书配置失败：{name or isolated_home.name}") from exc
        cls._cleanup_short_runtime_link(isolated_home)
        _invalidate_profile_cache()

    @classmethod
    def account_qr_login(cls, config: dict[str, Any]) -> bool:
        return config.get("cli_profile_owned") is True and not str(config.get("cli_app_id") or "").strip()

    @classmethod
    def allows_logout(cls, config: dict[str, Any]) -> bool:
        return config.get("cli_profile_owned") is not True

    @classmethod
    def _cli_env(cls, home_dir: Path | None = None) -> dict[str, str]:
        """构造 lark-cli 子进程环境变量；托管扫码账号隔离到独占目录，复用本机账号自动补全 HOME 并剥离凭据覆盖。"""
        env = dict(os.environ)
        if home_dir is not None:
            resolved = Path(home_dir).resolve()
            resolved.mkdir(mode=0o700, parents=True, exist_ok=True)
            for key in list(env):
                if (
                    key.startswith(("LARKSUITE_CLI_", "LARK_CLI_", "FEISHU_CLI_"))
                    or key.startswith(_CLI_WORKSPACE_ENV_PREFIXES)
                    or key in _CLI_CREDENTIAL_ENV_VARS
                    or key in _CLI_WORKSPACE_ENV_VARS
                ):
                    env.pop(key, None)
            cfg_dir = cls._isolated_config_dir(resolved, create=True)
            home_str = str(resolved)
            env["HOME"] = home_str
            env["USERPROFILE"] = home_str
            env["LARKSUITE_CLI_CONFIG_DIR"] = str(cfg_dir)
            env["XDG_DATA_HOME"] = str(resolved / ".local" / "share")
            env["XDG_CONFIG_HOME"] = str(resolved / ".config")
            env["XDG_CACHE_HOME"] = str(resolved / ".cache")
            env["APPDATA"] = str(resolved / "AppData" / "Roaming")
            env["LOCALAPPDATA"] = str(resolved / "AppData" / "Local")
            return env
        for key in _CLI_CREDENTIAL_ENV_VARS:
            env.pop(key, None)
        for path_key in ("LARKSUITE_CLI_CONFIG_DIR", "LARKSUITE_CLI_CA_PATH"):
            raw_path = env.get(path_key, "").strip()
            if raw_path:
                env[path_key] = str(Path(raw_path).expanduser().resolve())
        if not env.get("HOME"):
            home = ""
            if pwd is not None and hasattr(os, "getuid"):
                try:
                    home = pwd.getpwuid(os.getuid()).pw_dir
                except Exception:
                    home = ""
            if not home:
                try:
                    home = str(Path.home())
                except Exception:
                    home = ""
            if home:
                env["HOME"] = home
        return env

    @property
    def encrypt_key(self) -> str:
        return str(self.config.get("encrypt_key") or "").strip()

    @property
    def verification_token(self) -> str:
        return str(self.config.get("verification_token") or "").strip()

    @property
    def api_base(self) -> str:
        custom = str(self.config.get("api_base") or "").strip().rstrip("/")
        if custom:
            return custom
        domain = str(self.config.get("domain") or "feishu").strip().lower()
        return FEISHU_DOMAINS.get(domain, FEISHU_DOMAINS["feishu"])

    # ---- 生命周期（单账号隔离） ----

    def _recover_isolated_binding(self) -> str:
        if not self.cli_profile_owned or not self.cli_profile:
            return ""
        home_dir = self._cli_home_dir()
        if home_dir is None or not home_dir.exists():
            return ""
        info = _query_lark_cli_profiles(self.cli_bin, use_cache=False, home_dir=home_dir)
        if not info["available"] or info["error"]:
            return ""
        return next((str(p["app_id"] or "").strip() for p in info["profiles"] if p["name"] == self.cli_profile), "")

    def _commit_cli_app_id(self, app_id: str) -> bool:
        if not app_id:
            return False
        if not self.persist_config({"cli_app_id": app_id}):
            return False
        _invalidate_profile_cache()
        return True

    def _verify_cli_binding(self) -> str | None:
        recorded = self.cli_app_id
        if not recorded:
            return None
        info = _query_lark_cli_profiles(self.cli_bin, use_cache=False, home_dir=self._cli_home_dir())
        if not info["available"]:
            return f"未找到 lark-cli 可执行文件：{self.cli_bin}"
        if info["error"]:
            return str(info["error"])
        entry = (
            next((p for p in info["profiles"] if p["name"] == self.cli_profile), None)
            if self.cli_profile_owned
            else self._resolve_profile_entry(info["profiles"], self.cli_profile)
        )
        actual = str(entry["app_id"] or "").strip() if entry else ""
        if not actual:
            return f"本地飞书配置「{self.cli_profile}」不存在或已失效"
        if actual != recorded:
            return f"本地飞书配置「{self.cli_profile}」的应用 ID 已变更（期望 {recorded}，实际 {actual}），已停止使用"
        return None

    def _stop_init_process(self) -> None:
        with self._setup_lock:
            self._init_gen += 1
            if self._init_timer:
                self._init_timer.cancel()
                self._init_timer = None
            if self._init_proc is not None:
                _terminate_proc_group(self._init_proc)
                self._init_proc = None
            self._init_url = ""
            self._init_stage = "idle"
            self._init_url_event.set()

    def _expire_init(self, proc: subprocess.Popen[str], gen: int) -> None:
        with self._setup_lock:
            if self._init_gen == gen and self._init_proc is proc and self._init_timer is not None:
                _terminate_proc_group(proc)
                self._init_stage = "qr_expired"
                self._init_url = ""
                self._init_message = "二维码已失效，请刷新重新扫码"
                self._init_url_event.set()

    def start_login(self) -> LoginState:
        if self.connection_mode != "lark_cli" or not self.cli_profile_owned or self.cli_app_id:
            return super().start_login()
        with self._setup_lock:
            if self._init_proc is not None or self._stop_event.is_set():
                return self.state()
            exe = self._resolve_cli_bin()
            if not exe:
                self._init_stage = "unavailable"
                self._init_message = f"未找到 lark-cli 可执行文件：{self.cli_bin}"
                self._init_url_event.set()
                return self.state()
        recovered = self._recover_isolated_binding()
        if recovered:
            if self._commit_cli_app_id(recovered):
                with self._setup_lock:
                    self._init_stage = "syncing"
                    self._init_url = ""
                    self._init_message = "应用已创建，正在连接飞书…"
                    self._init_url_event.set()
                self._start_cli_consumer()
            return self.state()
        with self._setup_lock:
            if self._init_proc is not None or self._stop_event.is_set() or self.cli_app_id:
                return self.state()
            try:
                domain = str(self.config.get("domain") or "feishu").strip().lower()
                cmd = [exe, "config", "init", "--new", f"--name={self.cli_profile}", f"--brand={domain}",
                       "--lang", "zh_cn"]
                env = self._cli_env(home_dir=self._cli_home_dir())
                proc = _spawn_cli(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                  stderr=subprocess.STDOUT, env=env)
            except OSError:
                self._init_stage = "unavailable"
                self._init_message = "无法启动 lark-cli"
                self._init_url_event.set()
                return self.state()
            self._init_gen += 1
            gen = self._init_gen
            self._init_proc = proc
            self._init_stage = "starting"
            self._init_url = ""
            self._init_message = "正在向飞书申请扫码配置链接…"
            self._init_started_at = time.monotonic()
            self._init_url_event.clear()
        self.set_state("qr_pending", account_label="lark-cli · 待扫码")
        with self._setup_lock:
            if gen == self._init_gen:
                self._init_timer = threading.Timer(_INIT_TIMEOUT_SEC, self._expire_init, args=(proc, gen))
                self._init_timer.daemon = True
                self._init_timer.start()
                threading.Thread(target=self._run_init_thread, args=(proc, domain, gen),
                                 name=f"feishu-init-{self.account_id}", daemon=True).start()
        return self.state()

    def _run_init_thread(self, proc: subprocess.Popen[str], domain: str, gen: int) -> None:
        recent = deque(maxlen=20)
        try:
            for line in proc.stdout:
                url = _validate_feishu_cli_url(line, domain)
                if url:
                    with self._setup_lock:
                        if gen == self._init_gen and self._init_stage == "starting":
                            self._init_stage = "qr_ready"
                            self._init_url = url
                            self._init_message = ""
                            self._init_url_event.set()
                elif "http" not in line.lower():
                    recent.append("".join(c for c in line.strip() if c.isprintable())[:200])
            rc = proc.wait()
            with self._setup_lock:
                if gen != self._init_gen or self._stop_event.is_set():
                    return
                if self._init_timer:
                    self._init_timer.cancel()
                    self._init_timer = None
                prev_stage = self._init_stage
                timed_out = prev_stage == "qr_expired"
                if not timed_out:
                    self._init_stage = "starting"
                    self._init_url = ""
                    self._init_message = "正在保存飞书应用配置…"
            # Even if the CLI exited nonzero during its post-save probe, recover any profile saved in our isolated home.
            app_id = "" if timed_out else self._recover_isolated_binding()
            with self._setup_lock:
                if gen != self._init_gen or self._stop_event.is_set():
                    return
                if not app_id:
                    if timed_out or (rc and prev_stage != "starting"):
                        self._init_stage = "qr_expired"
                        self._init_url = ""
                        self._init_message = "二维码已失效，请刷新重新扫码"
                    elif rc:
                        self._init_stage = "unavailable"
                        self._init_url = ""
                        self._init_message = _format_init_error(list(recent))
                    else:
                        self._init_stage = "unavailable"
                        self._init_url = ""
                        self._init_message = "飞书应用创建未写入本地配置，请重试"
                    return
            if not self._commit_cli_app_id(app_id):
                return
            with self._setup_lock:
                if gen != self._init_gen or self._stop_event.is_set():
                    return
                self._init_stage = "syncing"
                self._init_url = ""
                self._init_message = "应用已创建，正在连接飞书…"
            self._start_cli_consumer()
        except (OSError, ValueError, subprocess.SubprocessError):
            with self._setup_lock:
                if gen == self._init_gen:
                    self._init_stage = "unavailable"
                    self._init_url = ""
                    self._init_message = "读取或保存飞书应用配置失败"
        finally:
            if hasattr(proc.stdout, "close"):
                proc.stdout.close()
            with self._setup_lock:
                if self._init_gen == gen:
                    if self._init_timer:
                        self._init_timer.cancel()
                        self._init_timer = None
                    self._init_proc = None
                    self._init_url_event.set()

    def login_challenge(self) -> dict[str, Any]:
        st = self.state()
        if st.status == "connected":
            return {"stage": "connected", "status": "connected"}
        if self.connection_mode != "lark_cli":
            return {}
        if self.cli_app_id or not self.cli_profile_owned:
            if st.status == "error":
                return {"stage": "unavailable", "status": "error",
                        "message": st.error or ("连接飞书事件流失败" if self.cli_app_id else "")}
            payload = {"stage": "syncing", "status": st.status}
            if self.cli_app_id:
                payload["message"] = "应用已创建，正在连接飞书…"
            return payload
        if self._init_stage == "idle":
            self.start_login()
            self._init_url_event.wait(2.0)
        st = self.state()
        if st.status == "connected":
            return {"stage": "connected", "status": "connected"}
        if self.cli_app_id:
            if st.status == "error":
                return {"stage": "unavailable", "status": "error", "message": st.error or "连接飞书事件流失败"}
            return {"stage": "syncing", "status": st.status, "message": "应用已创建，正在连接飞书…"}
        with self._setup_lock:
            stage = self._init_stage
            payload = {"stage": stage, "status": self.state().status}
            if stage == "qr_ready":
                payload.update(qr_payload=self._init_url, open_url=self._init_url)
            else:
                payload["message"] = self._init_message
            if stage in ("qr_expired", "unavailable"):
                payload["actions"] = ["refresh_qr"]
            return payload

    def login_action(self, action: str) -> dict[str, Any]:
        if action != "refresh_qr":
            raise ChannelError(f"不支持的登录操作：{action}")
        with self._setup_lock:
            if self.connection_mode != "lark_cli" or not self.cli_profile_owned or self.cli_app_id:
                raise ChannelConflict("当前账号不需要刷新二维码")
            if self._init_stage not in ("qr_expired", "unavailable", "qr_ready"):
                raise ChannelConflict("当前状态暂不支持刷新二维码")
            now = time.monotonic()
            if now - self._last_refresh_at < _REFRESH_COOLDOWN_SEC:
                raise ChannelConflict("刷新过于频繁，请稍后再试")
            self._last_refresh_at = now
            self._stop_init_process()
        self.start_login()
        self._init_url_event.wait(2.0)
        return self.login_challenge()

    def _start_cli_consumer(self) -> None:
        with self._cli_lock:
            if self._stop_event.is_set() or (self._cli_thread and self._cli_thread.is_alive()):
                return
        self.set_state("connecting", account_label=f"lark-cli · {self.cli_profile}")
        with self._cli_lock:
            if self._stop_event.is_set() or (self._cli_thread and self._cli_thread.is_alive()):
                return
            self._cli_thread = threading.Thread(target=self._run_lark_cli_thread,
                                                name=f"feishu-cli-{self.account_id}", daemon=True)
            self._cli_thread.start()

    def start(self) -> None:
        self.session_dir.mkdir(parents=True, exist_ok=True)
        self._stop_event.clear()
        if self.connection_mode == "lark_cli":
            if self.cli_profile_owned and not self.cli_app_id:
                recovered = self._recover_isolated_binding()
                if recovered and self._commit_cli_app_id(recovered):
                    self._start_cli_consumer()
                    return
                self.set_state("needs_auth", account_label="lark-cli · 待扫码")
                return
            if not self.cli_profile:
                self.set_state("needs_auth", error="请配置 lark-cli Profile 名称（cli_profile）")
                return
            if not self._resolve_cli_bin():
                self.set_state("error", error=f"未找到 lark-cli 可执行文件：{self.cli_bin}")
                return
            self._start_cli_consumer()
            return
        if not self.app_id or not self.app_secret:
            self.set_state("needs_auth", error="请配置 App ID 和 App Secret")
            return
        if self.connection_mode == "webhook":
            self.set_state("connected", account_label=f"Webhook · {self.app_id}")
            return
        self.set_state("connecting", account_label=f"长连接 · {self.app_id}")
        self._ws_thread = threading.Thread(
            target=self._run_ws_thread,
            name=f"feishu-ws-{self.account_id}",
            daemon=True,
        )
        self._ws_thread.start()

    def stop_receiving(self) -> None:
        """仅停止 lark-cli 事件消费与 WS 长连接，保留 tenant_token 与 _http 以便在途回复发出。"""
        self._stop_event.set()
        self._stop_init_process()
        with self._cli_lock:
            proc = self._cli_proc
        if proc is not None:
            try:
                if proc.stdin and not proc.stdin.closed:
                    proc.stdin.close()
            except Exception:
                pass
            _terminate_proc_group(proc)
        cli_thread = self._cli_thread
        if cli_thread is not None and cli_thread.is_alive() and cli_thread is not threading.current_thread():
            cli_thread.join(timeout=3.5)
        self._cli_thread = None
        with self._cli_lock:
            self._cli_proc = None

        loop = self._ws_loop
        conn = self._ws_conn
        if loop is not None and not loop.is_closed():
            if conn is not None:
                try:
                    asyncio.run_coroutine_threadsafe(conn.close(), loop)
                except Exception:
                    pass
            try:
                loop.call_soon_threadsafe(loop.stop)
            except Exception:
                pass
        thread = self._ws_thread
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=3.0)
        self._ws_thread = None
        self._ws_conn = None
        self._ws_loop = None

    def stop(self) -> None:
        self.stop_receiving()
        with self._token_lock:
            self._tenant_token = ""
            self._token_expires_at = 0.0
        try:
            self._http.close()
        except Exception:
            pass
        self._http = httpx.Client(timeout=20.0)
        self.set_state("disconnected")

    # ---- 账号独立 Token 管理 ----

    def get_tenant_access_token(self, *, force_refresh: bool = False) -> str:
        with self._token_lock:
            now = time.time()
            if not force_refresh and self._tenant_token and now < self._token_expires_at:
                return self._tenant_token
            url = f"{self.api_base}/open-apis/auth/v3/tenant_access_token/internal"
            try:
                resp = self._http.post(
                    url,
                    json={"app_id": self.app_id, "app_secret": self.app_secret},
                )
                data = resp.json()
            except Exception as exc:
                raise ChannelDeliveryError(f"获取飞书 tenant_access_token 失败：{exc}") from exc
            if resp.status_code != 200 or data.get("code") != 0:
                msg = data.get("msg") or f"HTTP {resp.status_code}"
                raise ChannelDeliveryError(f"飞书鉴权失败（code={data.get('code')}）：{msg}")
            token = str(data.get("tenant_access_token") or "")
            expire = int(data.get("expire") or 7200)
            if not token:
                raise ChannelDeliveryError("飞书鉴权未返回 tenant_access_token")
            self._tenant_token = token
            self._token_expires_at = now + max(60, expire - 120)
            return token

    def _request_api(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
        data: dict[str, Any] | None = None,
        files: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """调用飞书开放平台接口并在 token 失效时自动刷新重试一次。"""
        url = f"{self.api_base}{path}"
        for attempt in range(2):
            token = self.get_tenant_access_token(force_refresh=(attempt > 0))
            headers = {"Authorization": f"Bearer {token}"}
            try:
                resp = self._http.request(
                    method,
                    url,
                    headers=headers,
                    params=params,
                    json=json_body,
                    data=data,
                    files=files,
                )
                payload = resp.json()
            except Exception as exc:
                raise ChannelDeliveryError(f"飞书接口请求失败（{path}）：{exc}") from exc
            code = payload.get("code")
            if resp.status_code == 200 and code == 0:
                return payload
            if attempt == 0 and code in (99991661, 99991663, 99991668):
                continue
            msg = payload.get("msg") or f"HTTP {resp.status_code}"
            raise ChannelDeliveryError(f"飞书接口返回错误（code={code}）：{msg}")
        raise ChannelDeliveryError(f"飞书接口重试失败：{path}")

    # ---- WebSocket 长连接客户端（独立事件循环 + PBBP2 帧协议） ----

    def _fetch_ws_endpoint(self) -> tuple[str, dict[str, Any]]:
        url = f"{self.api_base}/callback/ws/endpoint"
        resp = self._http.post(
            url,
            headers={"locale": "zh"},
            json={"AppID": self.app_id, "AppSecret": self.app_secret},
        )
        data = resp.json()
        if resp.status_code != 200 or data.get("code") != 0:
            msg = data.get("msg") or f"HTTP {resp.status_code}"
            raise RuntimeError(f"获取飞书长连接地址失败（code={data.get('code')}）：{msg}")
        inner = data.get("data") or {}
        ws_url = str(inner.get("URL") or "").strip()
        if not ws_url:
            raise RuntimeError("飞书未返回长连接 URL")
        return ws_url, dict(inner.get("ClientConfig") or {})

    def _run_ws_thread(self) -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        self._ws_loop = loop
        try:
            loop.run_until_complete(self._ws_forever())
        except Exception:
            if not self._stop_event.is_set():
                log.warning("飞书长连接线程异常退出（account_id=%s）", self.account_id, exc_info=True)
        finally:
            try:
                pending = asyncio.all_tasks(loop)
                for t in pending:
                    t.cancel()
                if pending:
                    loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
            except Exception:
                pass
            loop.close()

    async def _ws_forever(self) -> None:
        backoff = 1.0
        while not self._stop_event.is_set():
            try:
                ws_url, client_cfg = await asyncio.to_thread(self._fetch_ws_endpoint)
                parsed = urllib.parse.urlsplit(ws_url)
                qs = urllib.parse.parse_qs(parsed.query)
                service_id = int((qs.get("service_id") or ["0"])[0])
                ping_interval = max(15, int(client_cfg.get("PingInterval") or 120))
                async with websockets.connect(ws_url, ping_interval=None, max_size=16 * 1024 * 1024) as conn:
                    self._ws_conn = conn
                    backoff = 1.0
                    self.set_state("connected", account_label=f"长连接 · {self.app_id}")
                    ping_task = asyncio.create_task(self._ws_ping_loop(conn, service_id, ping_interval))
                    try:
                        async for raw in conn:
                            if self._stop_event.is_set():
                                break
                            if isinstance(raw, bytes):
                                await self._handle_pbbp2_binary(conn, raw)
                    finally:
                        ping_task.cancel()
                        self._ws_conn = None
            except asyncio.CancelledError:
                break
            except Exception as exc:
                if self._stop_event.is_set():
                    break
                log.warning("飞书长连接断开（account_id=%s）：%s", self.account_id, exc)
                self.set_state("error", error=str(exc))
                # 可中断退避等待
                deadline = time.monotonic() + backoff
                while not self._stop_event.is_set() and time.monotonic() < deadline:
                    await asyncio.sleep(min(0.25, deadline - time.monotonic()))
                backoff = min(60.0, backoff * 2)

    async def _ws_ping_loop(self, conn: Any, service_id: int, interval: int) -> None:
        while not self._stop_event.is_set():
            await asyncio.sleep(interval)
            if self._stop_event.is_set():
                break
            ping = Pbbp2Frame(
                service=service_id,
                method=FRAME_CONTROL,
                headers=[("type", "ping")],
            )
            await conn.send(encode_pbbp2_frame(ping))

    def _reassemble_payload(self, frame: Pbbp2Frame) -> bytes | None:
        h = frame.header_map()
        total = int(h.get("sum") or "1")
        if total <= 1:
            return frame.payload
        msg_id = h.get("message_id") or ""
        seq = int(h.get("seq") or "0")
        if not msg_id:
            return frame.payload
        now = time.time()
        # 清理 60 秒前的陈旧分片，防止内存增长
        stale = [k for k, v in self._chunk_cache.items() if now - v["ts"] > 60]
        for k in stale:
            self._chunk_cache.pop(k, None)
        entry = self._chunk_cache.setdefault(msg_id, {"total": total, "parts": {}, "ts": now})
        entry["parts"][seq] = frame.payload
        if len(entry["parts"]) < entry["total"]:
            return None
        self._chunk_cache.pop(msg_id, None)
        return b"".join(entry["parts"][i] for i in range(entry["total"]) if i in entry["parts"])

    async def _handle_pbbp2_binary(self, conn: Any, raw: bytes) -> None:
        frame = decode_pbbp2_frame(raw)
        frame_type = frame.header("type")
        if frame.method == FRAME_CONTROL:
            if frame_type == "ping":
                pong = Pbbp2Frame(
                    seq_id=frame.seq_id,
                    log_id=frame.log_id,
                    service=frame.service,
                    method=FRAME_CONTROL,
                    headers=[("type", "pong")],
                )
                await conn.send(encode_pbbp2_frame(pong))
            return

        if frame.method != FRAME_DATA:
            return

        payload_bytes = self._reassemble_payload(frame)
        if payload_bytes is None:
            return

        t0 = time.monotonic()
        status_code = 200
        try:
            event_dict = json.loads(payload_bytes.decode("utf-8"))
            if frame_type in ("event", ""):
                await asyncio.to_thread(self._dispatch_event_dict, event_dict)
        except Exception:
            log.warning("处理飞书长连接事件失败（account_id=%s）", self.account_id, exc_info=True)
            status_code = 500

        biz_rt = str(int((time.monotonic() - t0) * 1000))
        ack_headers = list(frame.headers) + [("biz_rt", biz_rt)]
        ack = Pbbp2Frame(
            seq_id=frame.seq_id,
            log_id=frame.log_id,
            service=frame.service,
            method=FRAME_DATA,
            headers=ack_headers,
            payload=json.dumps({"code": status_code}).encode("utf-8"),
        )
        await conn.send(encode_pbbp2_frame(ack))

    # ---- Webhook 回调处理 ----

    def handle_webhook(
        self,
        headers: dict[str, str],
        body: bytes,
        query: dict[str, str],
        method: str = "POST",
    ) -> dict[str, Any]:
        if self.connection_mode != "webhook":
            return {"status_code": 403, "body": {"error": "当前飞书账号未启用 Webhook 回调模式"}}
        if method.upper() != "POST":
            return {"status_code": 200, "body": {"ok": True, "account_id": self.account_id}}
        if self.encrypt_key and not verify_feishu_signature(headers, body, self.encrypt_key):
            return {"status_code": 403, "body": {"error": "飞书回调签名校验失败"}}
        try:
            payload = json.loads(body.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            return {"status_code": 400, "body": {"error": "回调 JSON 格式错误"}}
        if isinstance(payload, dict) and payload.get("encrypt"):
            try:
                payload = decrypt_feishu_payload(str(payload["encrypt"]), self.encrypt_key)
            except Exception as exc:
                return {"status_code": 400, "body": {"error": f"回调解密失败：{exc}"}}
        if not isinstance(payload, dict):
            return {"status_code": 400, "body": {"error": "回调载荷必须为对象"}}

        # Token 校验（支持 v1 顶层 token 与 v2 header.token）
        if self.verification_token:
            incoming_token = str(payload.get("token") or (payload.get("header") or {}).get("token") or "")
            if not hmac.compare_digest(incoming_token, self.verification_token):
                return {"status_code": 403, "body": {"error": "Verification Token 不匹配"}}

        if payload.get("type") == "url_verification":
            return {"challenge": payload.get("challenge", "")}

        result = self._dispatch_event_dict(payload)
        return {"code": 0, **result}

    # ---- 事件归一化与入站分发 ----

    def _dispatch_event_dict(self, payload: dict[str, Any]) -> dict[str, Any]:
        header = payload.get("header") or {}
        event_type = str(header.get("event_type") or "")
        if event_type != "im.message.receive_v1":
            return {"ok": True, "ignored": event_type or "non_message"}

        ev = payload.get("event") or {}
        sender = ev.get("sender") or {}
        if str(sender.get("sender_type") or "").lower() == "app":
            return {"ok": True, "ignored": "self_app_message"}

        sender_id = sender.get("sender_id") or {}
        open_id = str(sender_id.get("open_id") or "").strip()
        union_id = str(sender_id.get("union_id") or "").strip()
        user_id = str(sender_id.get("user_id") or "").strip()
        external_user_id = open_id or union_id or user_id
        if not external_user_id:
            return {"ok": True, "ignored": "missing_sender_id"}

        msg = ev.get("message") or {}
        message_id = str(msg.get("message_id") or "").strip()
        event_id = str(header.get("event_id") or message_id or "").strip()
        chat_id = str(msg.get("chat_id") or "").strip()
        chat_type = "direct" if str(msg.get("chat_type") or "p2p") == "p2p" else "group"
        msg_type = str(msg.get("message_type") or "text")
        text, extra_meta = parse_feishu_message_content(msg_type, str(msg.get("content") or ""))
        if not text:
            return {"ok": True, "ignored": "empty_text"}

        ts_ms = msg.get("create_time") or header.get("create_time")
        try:
            timestamp = float(ts_ms) / 1000.0 if ts_ms else time.time()
        except (TypeError, ValueError):
            timestamp = time.time()

        sender_name = str(sender.get("sender_name") or "").strip()
        phone = str(sender.get("mobile") or "").strip()

        inbound = InboundEvent(
            account_id=self.account_id,
            driver=self.channel_type,
            external_event_id=event_id,
            external_user_id=external_user_id,
            external_chat_id=chat_id or external_user_id,
            text=text,
            kind="text",
            sender_name=sender_name,
            phone=phone,
            union_id=union_id,
            chat_type=chat_type,
            meta={
                "feishu_message_id": message_id,
                "feishu_chat_id": chat_id,
                "feishu_open_id": open_id,
                "feishu_union_id": union_id,
                **extra_meta,
            },
            timestamp=timestamp,
        )
        return self.emit_inbound(inbound)

    # ---- lark-cli 本机凭证托管模式（入站事件流 + 出站命令封装） ----

    def _run_lark_cli_thread(self) -> None:
        backoff = 1.0
        while not self._stop_event.is_set():
            exe = self._resolve_cli_bin()
            if not exe:
                self.set_state("error", error=f"未找到 lark-cli 可执行文件：{self.cli_bin}")
                break
            if binding_err := self._verify_cli_binding():
                self.set_state("error", error=binding_err)
                break
            cmd = [
                exe,
                "event",
                "consume",
                "im.message.receive_v1",
                f"--profile={self.cli_profile}",
                "--as",
                "bot",
            ]
            started_at = time.monotonic()
            proc: subprocess.Popen[str] | None = None
            err_box: dict[str, Any] = {"ready": False, "last_error": "", "stderr_lines": []}
            stderr_thread: threading.Thread | None = None
            try:
                proc = _spawn_cli(
                    cmd,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    env=self._cli_env(home_dir=self._cli_home_dir()),
                )
                with self._cli_lock:
                    if self._stop_event.is_set():
                        try:
                            if proc.stdin and not proc.stdin.closed:
                                proc.stdin.close()
                        except Exception:
                            pass
                        break
                    self._cli_proc = proc

                if proc.stderr is not None:
                    stderr_thread = threading.Thread(
                        target=self._read_cli_stderr,
                        args=(proc.stderr, err_box),
                        name=f"feishu-cli-err-{self.account_id}",
                        daemon=True,
                    )
                    stderr_thread.start()

                if proc.stdout is not None:
                    for raw_line in proc.stdout:
                        if self._stop_event.is_set():
                            break
                        line = raw_line.strip()
                        if not line:
                            continue
                        try:
                            data = json.loads(line)
                        except json.JSONDecodeError:
                            log.debug("忽略非 JSON lark-cli 输出（account_id=%s）：%s", self.account_id, line[:200])
                            continue
                        if not isinstance(data, dict):
                            continue
                        if data.get("ok") is False:
                            err_msg = _extract_cli_error(data, "lark-cli 返回失败")
                            err_box["last_error"] = err_msg
                            log.warning("lark-cli 事件流返回错误（account_id=%s）：%s", self.account_id, err_msg)
                            continue
                        try:
                            self._dispatch_lark_cli_event(data)
                        except Exception:
                            log.warning("处理 lark-cli 飞书消息失败（account_id=%s）", self.account_id, exc_info=True)
            except Exception as exc:
                if not self._stop_event.is_set():
                    err_box["last_error"] = str(exc)
                    log.warning("启动或监听 lark-cli 进程失败（account_id=%s）：%s", self.account_id, exc)
            finally:
                if proc is not None:
                    try:
                        if proc.stdin and not proc.stdin.closed:
                            proc.stdin.close()
                    except Exception:
                        pass
                    _terminate_proc_group(proc)
                if stderr_thread is not None and stderr_thread.is_alive():
                    stderr_thread.join(timeout=1.0)
                with self._cli_lock:
                    if self._cli_proc is proc:
                        self._cli_proc = None

            if self._stop_event.is_set():
                break

            if err_box["ready"] or (time.monotonic() - started_at) >= 15.0:
                backoff = 1.0
            rc = proc.returncode if proc is not None else -1
            reason = self._summarize_cli_stderr(err_box, rc)
            log.warning("飞书 lark-cli 连接断开（account_id=%s）：%s", self.account_id, reason)
            self.set_state("error", error=reason)
            if self._stop_event.wait(backoff):
                break
            backoff = min(60.0, backoff * 2)

    @staticmethod
    def _summarize_cli_stderr(err_box: dict[str, Any], returncode: int) -> str:
        lines = err_box.get("stderr_lines") or []
        if lines:
            joined = "\n".join(lines)
            parsed = _parse_cli_json(joined)
            if parsed:
                extracted = _extract_cli_error(parsed)
                if extracted:
                    return extracted
        if err_box.get("last_error"):
            return str(err_box["last_error"])
        if lines:
            return lines[-1]
        return f"lark-cli 事件监听进程退出（code={returncode}）"

    def _read_cli_stderr(self, stream: Any, err_box: dict[str, Any]) -> None:
        lines: list[str] = err_box.setdefault("stderr_lines", [])
        try:
            for raw_line in stream:
                line = raw_line.strip()
                if not line:
                    continue
                lower = line.lower()
                if "[event] ready" in lower or "feishu-websocket: connected" in lower:
                    err_box["ready"] = True
                    if not self._stop_event.is_set():
                        self.set_state("connected", account_label=f"lark-cli · {self.cli_profile}")
                    continue
                if "feishu-websocket: disconnected" in lower or "reconnecting" in lower:
                    if not self._stop_event.is_set():
                        self.set_state("connecting", account_label=f"lark-cli · {self.cli_profile}")
                    continue
                if line.startswith(("[event]", "[source]", "[notice]")):
                    continue
                lines.append(line)
                if len(lines) > 80:
                    del lines[:-80]
                if line.startswith("{") and line.endswith("}"):
                    parsed = _parse_cli_json(line)
                    if parsed.get("ok") is False:
                        err_box["last_error"] = _extract_cli_error(parsed, line)
        except Exception:
            pass

    def _dispatch_lark_cli_event(self, payload: dict[str, Any]) -> dict[str, Any]:
        if "header" in payload and "event" in payload:
            return self._dispatch_event_dict(payload)
        event_type = str(payload.get("type") or "").strip()
        if event_type and event_type != "im.message.receive_v1":
            return {"ok": True, "ignored": event_type}

        sender_type = str(payload.get("sender_type") or "").strip().lower()
        if sender_type in ("app", "bot"):
            return {"ok": True, "ignored": "self_app_message"}

        open_id = str(payload.get("sender_id") or "").strip()
        union_id = str(payload.get("union_id") or "").strip()
        external_user_id = open_id or union_id
        if not external_user_id:
            return {"ok": True, "ignored": "missing_sender_id"}

        message_id = str(payload.get("message_id") or payload.get("id") or "").strip()
        event_id = str(payload.get("event_id") or "").strip()
        dedup_id = message_id or event_id
        chat_id = str(payload.get("chat_id") or "").strip()
        chat_type = "direct" if str(payload.get("chat_type") or "p2p") == "p2p" else "group"
        msg_type = str(payload.get("message_type") or "text").strip() or "text"
        text, extra_meta = parse_lark_cli_message_content(msg_type, payload.get("content"))
        if not text:
            return {"ok": True, "ignored": "empty_text"}

        ts_ms = payload.get("create_time") or payload.get("timestamp")
        try:
            timestamp = float(ts_ms) / 1000.0 if ts_ms else time.time()
        except (TypeError, ValueError):
            timestamp = time.time()

        sender_name = str(payload.get("sender_name") or "").strip()
        inbound = InboundEvent(
            account_id=self.account_id,
            driver=self.channel_type,
            external_event_id=dedup_id,
            external_user_id=external_user_id,
            external_chat_id=chat_id or external_user_id,
            text=text,
            kind="text",
            sender_name=sender_name,
            phone="",
            union_id=union_id,
            chat_type=chat_type,
            meta={
                "feishu_message_id": message_id,
                "feishu_chat_id": chat_id,
                "feishu_open_id": open_id,
                "feishu_union_id": union_id,
                **extra_meta,
            },
            timestamp=timestamp,
        )
        return self.emit_inbound(inbound)

    def _run_lark_cli_json(
        self,
        args: list[str],
        *,
        stdin_text: str | None = None,
        cwd: str | None = None,
    ) -> dict[str, Any]:
        if not self.cli_profile:
            raise ChannelDeliveryError("未配置 lark-cli Profile 名称（cli_profile）")
        exe = self._resolve_cli_bin()
        if not exe:
            raise ChannelDeliveryError(f"未找到 lark-cli 可执行文件：{self.cli_bin}")
        if binding_err := self._verify_cli_binding():
            raise ChannelDeliveryError(binding_err)
        cmd = [exe, *args, f"--profile={self.cli_profile}", "--as", "bot"]
        try:
            res = subprocess.run(
                cmd,
                input=stdin_text,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=30.0,
                cwd=cwd,
                env=self._cli_env(home_dir=self._cli_home_dir()),
                check=False,
            )
        except Exception as exc:
            raise ChannelDeliveryError(f"调用 lark-cli 失败：{exc}") from exc

        payload = _parse_cli_json(res.stdout) or _parse_cli_json(res.stderr)
        if res.returncode == 0 and payload.get("ok") is True:
            return payload
        fallback = (res.stderr or res.stdout or f"exit={res.returncode}").strip()
        err_msg = _extract_cli_error(payload, fallback)
        raise ChannelDeliveryError(f"lark-cli 发送失败：{err_msg}")

    # ---- 出站投递 ----

    @staticmethod
    def _receive_target(target: dict[str, Any]) -> tuple[str, str]:
        chat_id = str(target.get("external_chat_id") or "").strip()
        user_id = str(target.get("external_user_id") or "").strip()
        if chat_id.startswith("oc_"):
            return "chat_id", chat_id
        if chat_id.startswith("ou_"):
            return "open_id", chat_id
        if chat_id.startswith("on_"):
            return "union_id", chat_id
        if user_id.startswith("ou_"):
            return "open_id", user_id
        if user_id.startswith("on_"):
            return "union_id", user_id
        if chat_id:
            return "chat_id", chat_id
        if user_id:
            return "open_id", user_id
        raise ChannelDeliveryError("缺少飞书接收目标（chat_id / open_id）")

    def _send_im_message(self, target: dict[str, Any], msg_type: str, content: dict[str, Any]) -> DeliveryReceipt:
        receive_id_type, receive_id = self._receive_target(target)
        body = {
            "receive_id": receive_id,
            "msg_type": msg_type,
            "content": json.dumps(content, ensure_ascii=False),
        }
        if self.connection_mode == "lark_cli":
            res = self._run_lark_cli_json(
                [
                    "api",
                    "POST",
                    "/open-apis/im/v1/messages",
                    "--params",
                    json.dumps({"receive_id_type": receive_id_type}, ensure_ascii=False),
                    "--data",
                    "-",
                ],
                stdin_text=json.dumps(body, ensure_ascii=False),
            )
            msg_id = _extract_cli_message_id(res)
            return DeliveryReceipt(ok=True, external_msg_id=msg_id or None)

        res = self._request_api(
            "POST",
            "/open-apis/im/v1/messages",
            params={"receive_id_type": receive_id_type},
            json_body=body,
        )
        msg_id = str((res.get("data") or {}).get("message_id") or "")
        return DeliveryReceipt(ok=True, external_msg_id=msg_id or None)

    def deliver_text(self, target: dict[str, Any], text: str) -> DeliveryReceipt:
        return self._send_im_message(target, "text", {"text": str(text)})

    def deliver_file(self, target: dict[str, Any], file_path: Path, caption: str = "") -> DeliveryReceipt:
        p = Path(file_path)
        if not p.is_file():
            raise ChannelDeliveryError(f"待发送文件不存在：{p}")
        ext = p.suffix.lower()
        if self.connection_mode == "lark_cli":
            receive_id_type, receive_id = self._receive_target(target)
            if receive_id_type == "chat_id":
                target_args = ["--chat-id", receive_id]
            elif receive_id_type == "open_id":
                target_args = ["--user-id", receive_id]
            else:
                raise ChannelDeliveryError(
                    f"lark_cli 模式发送文件/图片仅支持 chat_id 或 open_id，当前为：{receive_id_type}"
                )
            media_flag = "--image" if ext in IMAGE_EXTS else "--file"
            res = self._run_lark_cli_json(
                ["im", "+messages-send", *target_args, media_flag, p.name],
                cwd=str(p.resolve().parent),
            )
            msg_id = _extract_cli_message_id(res)
            receipt = DeliveryReceipt(ok=True, external_msg_id=msg_id or None)
        elif ext in IMAGE_EXTS:
            with p.open("rb") as fh:
                up = self._request_api(
                    "POST",
                    "/open-apis/im/v1/images",
                    data={"image_type": "message"},
                    files={"image": (p.name, fh, "application/octet-stream")},
                )
            image_key = str((up.get("data") or {}).get("image_key") or "")
            if not image_key:
                raise ChannelDeliveryError("飞书图片上传未返回 image_key")
            receipt = self._send_im_message(target, "image", {"image_key": image_key})
        else:
            file_type = FILE_TYPE_MAP.get(ext, "stream")
            with p.open("rb") as fh:
                up = self._request_api(
                    "POST",
                    "/open-apis/im/v1/files",
                    data={"file_type": file_type, "file_name": p.name},
                    files={"file": (p.name, fh, "application/octet-stream")},
                )
            file_key = str((up.get("data") or {}).get("file_key") or "")
            if not file_key:
                raise ChannelDeliveryError("飞书文件上传未返回 file_key")
            receipt = self._send_im_message(target, "file", {"file_key": file_key})
        clean_caption = (caption or "").strip()
        if clean_caption and clean_caption != p.name:
            self.deliver_text(target, clean_caption)
        return receipt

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
        card = {
            "config": {"wide_screen_mode": True},
            "header": {
                "title": {"tag": "plain_text", "content": f"📍 {title or '位置信息'}"},
                "template": "blue",
            },
            "elements": [
                {
                    "tag": "markdown",
                    "content": f"**地址**：{address or '未填写'}\n**坐标**：`{longitude}, {latitude}`",
                },
                *(
                    [
                        {
                            "tag": "action",
                            "actions": [
                                {
                                    "tag": "button",
                                    "text": {"tag": "plain_text", "content": "打开地图导航"},
                                    "type": "primary",
                                    "url": map_url,
                                }
                            ],
                        }
                    ]
                    if map_url
                    else []
                ),
            ],
        }
        return self._send_im_message(target, "interactive", card)
