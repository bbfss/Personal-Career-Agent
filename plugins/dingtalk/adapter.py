"""钉钉（DingTalk）渠道适配器插件。

特性：
1. 多账号完全隔离：每个账号拥有独立的 OAuth2 accessToken 缓存、sessionWebhook 缓存、HTTP 客户端与
   独立事件循环的 Stream 长连接线程，无模块级全局状态，可同时登录运行任意个钉钉企业内部应用机器人。
2. 双接入模式：
   - stream（默认）：原生实现钉钉 Stream 模式（/v1.0/gateway/connections/open + WebSocket JSON 帧 + PING/CALLBACK ACK + 自动重连），无需公网 IP。
   - webhook：支持钉钉企业机器人 HTTP 回调与 HMAC-SHA256（timestamp + "\\n" + client_secret）签名校验与时效检查。
3. 共享骑手会话支撑：完整提取 senderStaffId / senderUnionId / senderNick / mobile / conversationId，
   同骑手跨多钉钉应用可凭 senderUnionId 合并，跨飞书/钉钉/网页可凭归一化手机号合并到同一会话。
4. 全功能出站：
   - 文本：优先复用未过期的 sessionWebhook 极速回复，失效或主动触达时自动回落到 OpenAPI
     `/v1.0/robot/oToMessages/batchSend`（单聊）或 `/v1.0/robot/groupMessages/send`（群聊）；
   - 文件/图片：自动经 `oapi.dingtalk.com/media/upload` 上传换取 media_id 后发 `sampleFile` / `sampleImageMsg`；
   - 定位：发送带高德导航链接的 Markdown 卡片（`sampleMarkdown`）。
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any

import httpx
import websockets

from core.channels_adapter import (
    ChannelAdapter,
    ChannelCapabilities,
    ChannelDeliveryError,
    DeliveryReceipt,
    InboundEvent,
    register_channel_driver,
)

log = logging.getLogger(__name__)

DEFAULT_API_BASE = "https://api.dingtalk.com"
DEFAULT_OAPI_BASE = "https://oapi.dingtalk.com"
BOT_MESSAGE_TOPIC = "/v1.0/im/bot/messages/get"
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"}
WEBHOOK_MAX_SKEW_MS = 3600 * 1000  # 钉钉官方规范：回调时间戳允许偏差 1 小时内


def compute_dingtalk_signature(timestamp: str, secret: str) -> str:
    """按钉钉机器人回调规范计算 Base64(HMAC-SHA256(secret, timestamp + '\\n' + secret))。"""
    material = f"{timestamp}\n{secret}".encode("utf-8")
    digest = hmac.new(secret.encode("utf-8"), material, digestmod=hashlib.sha256).digest()
    return base64.b64encode(digest).decode("ascii")


def verify_dingtalk_webhook_signature(
    headers: dict[str, str],
    secret: str,
    *,
    now_ms: int | None = None,
) -> tuple[bool, str]:
    """校验钉钉企业机器人 HTTP 回调请求头 timestamp 与 sign。"""
    sig = headers.get("sign", "").strip()
    ts = headers.get("timestamp", "").strip()
    if not sig and not ts:
        return True, ""
    if not secret:
        return False, "未配置 Client Secret，无法校验签名"
    if not ts or not sig:
        return False, "缺少 timestamp 或 sign 请求头"
    try:
        ts_val = int(ts)
    except ValueError:
        return False, "timestamp 格式非法"
    current = int(time.time() * 1000) if now_ms is None else now_ms
    if abs(current - ts_val) > WEBHOOK_MAX_SKEW_MS:
        return False, "回调时间戳已过期"
    expected = compute_dingtalk_signature(ts, secret)
    # 兼容直接 Base64 与 URL-encoded 两种写法
    if hmac.compare_digest(expected, sig) or hmac.compare_digest(urllib.parse.quote_plus(expected), sig):
        return True, ""
    return False, "钉钉回调签名校验失败"


def parse_dingtalk_message_content(payload: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    """将钉钉机器人回调载荷解析为可读文本与结构化元信息。"""
    msgtype = str(payload.get("msgtype") or "text").strip()
    content = payload.get("content") if isinstance(payload.get("content"), dict) else {}

    if msgtype == "text":
        text_obj = payload.get("text") if isinstance(payload.get("text"), dict) else {}
        text = str(text_obj.get("content") or content.get("content") or "").strip()
        return text, {}

    if msgtype == "richText":
        items = content.get("richText") if isinstance(content.get("richText"), list) else []
        parts: list[str] = []
        for elem in items:
            if not isinstance(elem, dict):
                continue
            if "text" in elem and elem["text"]:
                parts.append(str(elem["text"]))
            elif elem.get("type") == "picture" or elem.get("downloadCode"):
                parts.append("[图片]")
        return "".join(parts).strip(), {"dingtalk_msgtype": "richText"}

    if msgtype == "picture":
        code = str(content.get("downloadCode") or "")
        return "[图片]", {"dingtalk_msgtype": "picture", "download_code": code}

    if msgtype == "file":
        fname = str(content.get("fileName") or "未命名文件")
        code = str(content.get("downloadCode") or "")
        return f"[文件] {fname}", {"dingtalk_msgtype": "file", "file_name": fname, "download_code": code}

    if msgtype == "audio":
        recognition = str(content.get("recognition") or "").strip()
        code = str(content.get("downloadCode") or "")
        return recognition or "[语音消息]", {"dingtalk_msgtype": "audio", "download_code": code}

    return f"[钉钉消息:{msgtype}]", {"dingtalk_msgtype": msgtype}


@register_channel_driver("dingtalk")
class DingTalkChannelAdapter(ChannelAdapter):
    """钉钉企业应用机器人渠道驱动：单账号独立连接、凭证与 sessionWebhook 隔离。"""

    driver_id = "dingtalk"
    channel_type = "dingtalk"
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
        self._access_token: str = ""
        self._token_expires_at: float = 0.0
        self._webhook_lock = threading.Lock()
        self._session_webhooks: dict[str, tuple[str, float]] = {}
        self._stop_event = threading.Event()
        self._ws_thread: threading.Thread | None = None
        self._ws_loop: asyncio.AbstractEventLoop | None = None
        self._ws_conn: Any = None
        self._http = httpx.Client(timeout=20.0)

    # ---- 配置读取 ----

    @property
    def client_id(self) -> str:
        return str(self.config.get("client_id") or "").strip()

    @property
    def client_secret(self) -> str:
        return str(self.config.get("client_secret") or "").strip()

    @property
    def robot_code(self) -> str:
        return str(self.config.get("robot_code") or "").strip() or self.client_id

    @property
    def connection_mode(self) -> str:
        mode = str(self.config.get("connection_mode") or "stream").strip().lower()
        return mode if mode in ("stream", "webhook") else "stream"

    @property
    def api_base(self) -> str:
        return str(self.config.get("api_base") or DEFAULT_API_BASE).strip().rstrip("/")

    @property
    def oapi_base(self) -> str:
        return str(self.config.get("oapi_base") or DEFAULT_OAPI_BASE).strip().rstrip("/")

    # ---- 生命周期（单账号隔离） ----

    def start(self) -> None:
        if not self.client_id or not self.client_secret:
            self.set_state("needs_auth", error="请配置 Client ID (AppKey) 和 Client Secret (AppSecret)")
            return
        self.session_dir.mkdir(parents=True, exist_ok=True)
        self._stop_event.clear()
        if self.connection_mode == "webhook":
            self.set_state("connected", account_label=f"Webhook · {self.client_id}")
            return
        self.set_state("connecting", account_label=f"Stream · {self.client_id}")
        self._ws_thread = threading.Thread(
            target=self._run_stream_thread,
            name=f"dingtalk-stream-{self.account_id}",
            daemon=True,
        )
        self._ws_thread.start()

    def stop_receiving(self) -> None:
        """仅停止 Stream 入站连接，保留 access_token、session_webhooks 与 _http 以便在途回复发出。"""
        self._stop_event.set()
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
            self._access_token = ""
            self._token_expires_at = 0.0
        with self._webhook_lock:
            self._session_webhooks.clear()
        try:
            self._http.close()
        except Exception:
            pass
        self._http = httpx.Client(timeout=20.0)
        self.set_state("disconnected")

    # ---- 账号独立 OAuth2 AccessToken ----

    def get_access_token(self, *, force_refresh: bool = False) -> str:
        with self._token_lock:
            now = time.time()
            if not force_refresh and self._access_token and now < self._token_expires_at:
                return self._access_token
            url = f"{self.api_base}/v1.0/oauth2/accessToken"
            try:
                resp = self._http.post(
                    url,
                    json={"appKey": self.client_id, "appSecret": self.client_secret},
                )
                data = resp.json()
            except Exception as exc:
                raise ChannelDeliveryError(f"获取钉钉 accessToken 失败：{exc}") from exc
            if resp.status_code != 200 or not data.get("accessToken"):
                msg = data.get("message") or data.get("errmsg") or f"HTTP {resp.status_code}"
                raise ChannelDeliveryError(f"钉钉鉴权失败：{msg}")
            token = str(data["accessToken"])
            expire_in = int(data.get("expireIn") or 7200)
            self._access_token = token
            self._token_expires_at = now + max(60, expire_in - 120)
            return token

    def _request_openapi(self, method: str, path: str, *, json_body: dict[str, Any]) -> dict[str, Any]:
        url = f"{self.api_base}{path}"
        for attempt in range(2):
            token = self.get_access_token(force_refresh=(attempt > 0))
            try:
                resp = self._http.request(
                    method,
                    url,
                    headers={"x-acs-dingtalk-access-token": token},
                    json=json_body,
                )
                payload = resp.json() if resp.content else {}
            except Exception as exc:
                raise ChannelDeliveryError(f"钉钉 OpenAPI 请求失败（{path}）：{exc}") from exc
            if 200 <= resp.status_code < 300:
                return payload if isinstance(payload, dict) else {}
            if attempt == 0 and resp.status_code == 401:
                continue
            msg = (payload.get("message") if isinstance(payload, dict) else None) or f"HTTP {resp.status_code}"
            raise ChannelDeliveryError(f"钉钉接口返回错误（{resp.status_code}）：{msg}")
        raise ChannelDeliveryError(f"钉钉接口重试失败：{path}")

    # ---- Stream 模式长连接客户端（独立事件循环） ----

    def _open_stream_connection(self) -> tuple[str, str]:
        url = f"{self.api_base}/v1.0/gateway/connections/open"
        resp = self._http.post(
            url,
            json={
                "clientId": self.client_id,
                "clientSecret": self.client_secret,
                "subscriptions": [{"type": "CALLBACK", "topic": BOT_MESSAGE_TOPIC}],
                "ua": "personal-career-agent-dingtalk/1.0",
            },
        )
        data = resp.json()
        if resp.status_code != 200 or not data.get("endpoint") or not data.get("ticket"):
            msg = data.get("message") or f"HTTP {resp.status_code}"
            raise RuntimeError(f"注册钉钉 Stream 连接失败：{msg}")
        return str(data["endpoint"]), str(data["ticket"])

    def _run_stream_thread(self) -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        self._ws_loop = loop
        try:
            loop.run_until_complete(self._stream_forever())
        except Exception:
            if not self._stop_event.is_set():
                log.warning("钉钉 Stream 线程异常退出（account_id=%s）", self.account_id, exc_info=True)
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

    async def _stream_forever(self) -> None:
        backoff = 1.0
        while not self._stop_event.is_set():
            try:
                endpoint, ticket = await asyncio.to_thread(self._open_stream_connection)
                sep = "&" if "?" in endpoint else "?"
                ws_url = f"{endpoint}{sep}ticket={urllib.parse.quote(ticket, safe='')}"
                async with websockets.connect(ws_url, ping_interval=30, ping_timeout=15) as conn:
                    self._ws_conn = conn
                    backoff = 1.0
                    self.set_state("connected", account_label=f"Stream · {self.client_id}")
                    try:
                        async for raw in conn:
                            if self._stop_event.is_set():
                                break
                            text_frame = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw)
                            should_disconnect = await self._handle_stream_frame(conn, text_frame)
                            if should_disconnect:
                                break
                    finally:
                        self._ws_conn = None
            except asyncio.CancelledError:
                break
            except Exception as exc:
                if self._stop_event.is_set():
                    break
                log.warning("钉钉 Stream 长连接断开（account_id=%s）：%s", self.account_id, exc)
                self.set_state("error", error=str(exc))
                deadline = time.monotonic() + backoff
                while not self._stop_event.is_set() and time.monotonic() < deadline:
                    await asyncio.sleep(min(0.25, deadline - time.monotonic()))
                backoff = min(60.0, backoff * 2)

    async def _handle_stream_frame(self, conn: Any, raw_text: str) -> bool:
        """处理单条钉钉 Stream JSON 帧；返回 True 表示服务端通知优雅断开重连。"""
        try:
            frame = json.loads(raw_text)
        except json.JSONDecodeError:
            log.debug("忽略非法钉钉 Stream 帧（account_id=%s）", self.account_id)
            return False
        if not isinstance(frame, dict):
            return False

        ftype = str(frame.get("type") or "").upper()
        headers = frame.get("headers") if isinstance(frame.get("headers"), dict) else {}
        topic = str(headers.get("topic") or "")
        message_id = str(headers.get("messageId") or "")
        raw_data = frame.get("data")

        if ftype == "SYSTEM":
            if topic.lower() == "ping":
                ack = {
                    "code": 200,
                    "headers": {"contentType": "application/json", "messageId": message_id},
                    "message": "OK",
                    "data": raw_data if isinstance(raw_data, str) else json.dumps(raw_data or {}),
                }
                await conn.send(json.dumps(ack, ensure_ascii=False))
                return False
            if topic.lower() == "disconnect":
                return True
            return False

        if ftype in ("CALLBACK", "EVENT"):
            code = 200
            msg = "OK"
            try:
                payload = json.loads(raw_data) if isinstance(raw_data, str) else (raw_data or {})
                if isinstance(payload, dict) and (not topic or topic == BOT_MESSAGE_TOPIC):
                    await asyncio.to_thread(self._dispatch_bot_message, payload)
            except Exception as exc:
                log.warning("处理钉钉 Stream 回调失败（account_id=%s）：%s", self.account_id, exc, exc_info=True)
                code = 500
                msg = str(exc)
            ack = {
                "code": code,
                "headers": {"contentType": "application/json", "messageId": message_id},
                "message": msg,
                "data": json.dumps({"response": None}),
            }
            await conn.send(json.dumps(ack, ensure_ascii=False))
        return False

    # ---- Webhook 回调处理 ----

    def handle_webhook(
        self,
        headers: dict[str, str],
        body: bytes,
        query: dict[str, str],
        method: str = "POST",
    ) -> dict[str, Any]:
        if method.upper() != "POST":
            return {"status_code": 200, "body": {"ok": True, "account_id": self.account_id}}
        ok, err = verify_dingtalk_webhook_signature(headers, self.client_secret)
        if not ok:
            return {"status_code": 403, "body": {"error": err}}
        try:
            payload = json.loads(body.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            return {"status_code": 400, "body": {"error": "回调 JSON 格式错误"}}
        if not isinstance(payload, dict):
            return {"status_code": 400, "body": {"error": "回调载荷必须为对象"}}
        res = self._dispatch_bot_message(payload)
        return {"ok": True, **res}

    # ---- 统一入站消息归一化 ----

    def _remember_session_webhook(self, peer_key: str, url: str, expired_ms: Any) -> float:
        if not peer_key or not url:
            return 0.0
        try:
            exp_sec = float(expired_ms) / 1000.0 if expired_ms else (time.time() + 1800.0)
        except (TypeError, ValueError):
            exp_sec = time.time() + 1800.0
        with self._webhook_lock:
            self._session_webhooks[peer_key] = (url, exp_sec)
        return exp_sec

    def _active_session_webhook(self, target: dict[str, Any]) -> str:
        peer_key = str(target.get("external_chat_id") or target.get("external_user_id") or "").strip()
        now = time.time()
        if peer_key:
            with self._webhook_lock:
                cached = self._session_webhooks.get(peer_key)
                if cached and cached[1] > now + 10:
                    return cached[0]
        meta = target.get("meta") if isinstance(target.get("meta"), dict) else {}
        url = str(meta.get("dingtalk_session_webhook") or "").strip()
        exp = float(meta.get("dingtalk_session_webhook_exp") or 0.0)
        if url and exp > now + 10:
            return url
        return ""

    def _dispatch_bot_message(self, payload: dict[str, Any]) -> dict[str, Any]:
        sender_staff_id = str(payload.get("senderStaffId") or "").strip()
        sender_id = str(payload.get("senderId") or "").strip()
        union_id = str(payload.get("senderUnionId") or payload.get("unionId") or "").strip()
        external_user_id = sender_staff_id or sender_id or union_id
        if not external_user_id:
            return {"ok": True, "ignored": "missing_sender_id"}

        conv_type_raw = str(payload.get("conversationType") or "1").strip()
        is_group = conv_type_raw == "2"
        chat_type = "group" if is_group else "direct"
        conversation_id = str(payload.get("conversationId") or "").strip()
        # 群聊出站以 openConversationId 为目标；单聊出站以 senderStaffId 为目标
        external_chat_id = conversation_id if (is_group and conversation_id) else external_user_id

        text, extra_meta = parse_dingtalk_message_content(payload)
        if not text:
            return {"ok": True, "ignored": "empty_text"}

        msg_id = str(payload.get("msgId") or "").strip()
        sender_name = str(payload.get("senderNick") or "").strip()
        phone = str(payload.get("senderMobile") or payload.get("mobile") or "").strip()
        session_webhook = str(payload.get("sessionWebhook") or "").strip()
        webhook_exp = self._remember_session_webhook(
            external_chat_id,
            session_webhook,
            payload.get("sessionWebhookExpiredTime"),
        )

        create_at = payload.get("createAt")
        try:
            timestamp = float(create_at) / 1000.0 if create_at else time.time()
        except (TypeError, ValueError):
            timestamp = time.time()

        inbound = InboundEvent(
            account_id=self.account_id,
            driver=self.channel_type,
            external_event_id=msg_id,
            external_user_id=external_user_id,
            external_chat_id=external_chat_id,
            text=text,
            kind="text",
            sender_name=sender_name,
            phone=phone,
            union_id=union_id,
            chat_type=chat_type,
            meta={
                "dingtalk_msg_id": msg_id,
                "dingtalk_chat_type": chat_type,
                "dingtalk_conversation_id": conversation_id,
                "dingtalk_sender_staff_id": sender_staff_id,
                "dingtalk_sender_id": sender_id,
                **({"dingtalk_session_webhook": session_webhook, "dingtalk_session_webhook_exp": webhook_exp} if session_webhook else {}),
                **extra_meta,
            },
            timestamp=timestamp,
        )
        return self.emit_inbound(inbound)

    # ---- 出站投递 ----

    def _send_via_openapi(self, target: dict[str, Any], msg_key: str, msg_param: dict[str, Any]) -> DeliveryReceipt:
        meta = target.get("meta") if isinstance(target.get("meta"), dict) else {}
        is_group = meta.get("dingtalk_chat_type") == "group"
        param_str = json.dumps(msg_param, ensure_ascii=False)
        if is_group:
            conv_id = str(meta.get("dingtalk_conversation_id") or target.get("external_chat_id") or "").strip()
            if not conv_id:
                raise ChannelDeliveryError("缺少钉钉群聊 openConversationId")
            res = self._request_openapi(
                "POST",
                "/v1.0/robot/groupMessages/send",
                json_body={
                    "robotCode": self.robot_code,
                    "openConversationId": conv_id,
                    "msgKey": msg_key,
                    "msgParam": param_str,
                },
            )
        else:
            user_id = str(
                meta.get("dingtalk_sender_staff_id")
                or target.get("external_user_id")
                or target.get("external_chat_id")
                or ""
            ).strip()
            if not user_id:
                raise ChannelDeliveryError("缺少钉钉单聊目标 userId")
            res = self._request_openapi(
                "POST",
                "/v1.0/robot/oToMessages/batchSend",
                json_body={
                    "robotCode": self.robot_code,
                    "userIds": [user_id],
                    "msgKey": msg_key,
                    "msgParam": param_str,
                },
            )
        ext_id = str(res.get("processQueryKey") or "") or None
        return DeliveryReceipt(ok=True, external_msg_id=ext_id)

    def _post_session_webhook(self, url: str, body: dict[str, Any]) -> bool:
        try:
            resp = self._http.post(url, json=body)
            data = resp.json() if resp.content else {}
            if resp.status_code == 200 and (not isinstance(data, dict) or data.get("errcode", 0) == 0):
                return True
        except Exception:
            log.debug("钉钉 sessionWebhook 回复失败，自动回落 OpenAPI", exc_info=True)
        return False

    def deliver_text(self, target: dict[str, Any], text: str) -> DeliveryReceipt:
        webhook_url = self._active_session_webhook(target)
        if webhook_url:
            ok = self._post_session_webhook(
                webhook_url,
                {"msgtype": "text", "text": {"content": str(text)}},
            )
            if ok:
                return DeliveryReceipt(ok=True, delivery="session_webhook")
        return self._send_via_openapi(target, "sampleText", {"content": str(text)})

    def _upload_media(self, file_path: Path, media_type: str) -> str:
        token = self.get_access_token()
        url = f"{self.oapi_base}/media/upload"
        try:
            with file_path.open("rb") as fh:
                resp = self._http.post(
                    url,
                    params={"access_token": token, "type": media_type},
                    files={"media": (file_path.name, fh, "application/octet-stream")},
                )
            data = resp.json()
        except Exception as exc:
            raise ChannelDeliveryError(f"钉钉媒体上传失败：{exc}") from exc
        if resp.status_code != 200 or data.get("errcode", 0) != 0 or not data.get("media_id"):
            msg = data.get("errmsg") or f"HTTP {resp.status_code}"
            raise ChannelDeliveryError(f"钉钉媒体上传返回错误：{msg}")
        return str(data["media_id"])

    def deliver_file(self, target: dict[str, Any], file_path: Path, caption: str = "") -> DeliveryReceipt:
        p = Path(file_path)
        if not p.is_file():
            raise ChannelDeliveryError(f"待发送文件不存在：{p}")
        ext = p.suffix.lower()
        if ext in IMAGE_EXTS:
            media_id = self._upload_media(p, "image")
            receipt = self._send_via_openapi(target, "sampleImageMsg", {"photoURL": media_id})
        else:
            media_id = self._upload_media(p, "file")
            file_type = ext.lstrip(".") or "file"
            receipt = self._send_via_openapi(
                target,
                "sampleFile",
                {"mediaId": media_id, "fileName": p.name, "fileType": file_type},
            )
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
        heading = f"📍 {title or '位置信息'}"
        lines = [
            f"### {heading}",
            f"- **地址**：{address or '未填写'}",
            f"- **坐标**：`{longitude}, {latitude}`",
        ]
        if map_url:
            lines.append(f"\n[打开高德地图导航]({map_url})")
        md_text = "\n".join(lines)
        webhook_url = self._active_session_webhook(target)
        if webhook_url:
            ok = self._post_session_webhook(
                webhook_url,
                {"msgtype": "markdown", "markdown": {"title": heading, "text": md_text}},
            )
            if ok:
                return DeliveryReceipt(ok=True, delivery="session_webhook")
        return self._send_via_openapi(target, "sampleMarkdown", {"title": heading, "text": md_text})
