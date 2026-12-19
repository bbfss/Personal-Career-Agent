import json
import shutil
import sqlite3
import stat
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from core.channels_adapter import (
    CHANNEL_DRIVERS,
    BoundAccountChannel,
    ChannelAdapter,
    ChannelCapabilities,
    ChannelDeliveryError,
    DeliveryReceipt,
    InboundEvent,
    LoginState,
    register_channel_driver,
)
from core.server import create_app
from core.store import Store

ROOT = Path(__file__).resolve().parent.parent


class FakeIMAdapter(ChannelAdapter):
    driver_id = "fake_im"
    channel_type = "fake_im"
    display_name = "模拟IM"
    description = "测试多账号隔离驱动"
    auth_mode = "api_key"
    config_schema = [
        {"name": "endpoint", "label": "接口地址", "type": "string", "required": False},
        {"name": "api_secret", "label": "API Secret", "type": "password", "secret": True, "required": True},
    ]
    capabilities_spec = ChannelCapabilities(
        text=True,
        file=True,
        image=True,
        location=True,
        webhook=True,
        long_connection=True,
        qr_login=True,
        group_chat=True,
    )

    instances: dict[str, "FakeIMAdapter"] = {}
    fail_accounts: set[str] = set()

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.sent_texts: list[dict] = []
        self.sent_files: list[dict] = []
        self.sent_locations: list[dict] = []
        self.started = False
        self.stopped = False
        self.instances[self.account_id] = self

    def start(self) -> None:
        if self.account_id in self.fail_accounts:
            self.set_state("error", error="simulated boot failure")
            raise RuntimeError("simulated boot failure")
        if not self.config.get("api_secret"):
            self.set_state("needs_auth")
            return
        self.started = True
        self.stopped = False
        self.session_dir.mkdir(parents=True, exist_ok=True)
        (self.session_dir / "session.token").write_text(f"tok-{self.account_id}", encoding="utf-8")
        self.set_state("connected", account_label=f"bot@{self.account_id}")

    def stop(self) -> None:
        self.stopped = True
        self.started = False
        self.set_state("disconnected")

    def start_login(self) -> LoginState:
        return self.set_state(
            "qr_pending",
            qr_url=f"https://qr.example/{self.account_id}",
            qr_data=f"qr://{self.account_id}",
        )

    def deliver_text(self, target: dict, text: str) -> DeliveryReceipt:
        if self.state().status != "connected":
            raise ChannelDeliveryError(f"{self.account_id} not connected")
        msg_id = f"{self.account_id}-msg-{len(self.sent_texts) + 1}"
        self.sent_texts.append(
            {"peer_id": target["external_chat_id"], "text": text, "target": target, "msg_id": msg_id}
        )
        return DeliveryReceipt(ok=True, external_msg_id=msg_id, meta={"account": self.account_id})

    def deliver_file(self, target: dict, file_path: Path, caption: str = "") -> DeliveryReceipt:
        if self.state().status != "connected":
            raise ChannelDeliveryError(f"{self.account_id} not connected")
        msg_id = f"{self.account_id}-file-{len(self.sent_files) + 1}"
        self.sent_files.append(
            {"peer_id": target["external_chat_id"], "path": str(file_path), "name": file_path.name, "caption": caption}
        )
        return DeliveryReceipt(ok=True, external_msg_id=msg_id)

    def deliver_location(
        self,
        target: dict,
        *,
        title: str,
        address: str,
        longitude: float,
        latitude: float,
        map_url: str,
    ) -> DeliveryReceipt:
        if self.state().status != "connected":
            raise ChannelDeliveryError(f"{self.account_id} not connected")
        msg_id = f"{self.account_id}-loc-{len(self.sent_locations) + 1}"
        self.sent_locations.append(
            {"peer_id": target["external_chat_id"], "title": title, "address": address, "lng": longitude, "lat": latitude, "map_url": map_url}
        )
        return DeliveryReceipt(ok=True, external_msg_id=msg_id)

    def handle_webhook(self, headers: dict[str, str], body: bytes, query: dict[str, str], method: str = "POST") -> dict:
        payload = json.loads(body.decode("utf-8"))
        if payload.get("challenge"):
            return {"challenge": payload["challenge"]}
        res = self.emit_inbound(
            InboundEvent(
                account_id=self.account_id,
                driver=self.channel_type,
                external_event_id=str(payload["event_id"]),
                external_user_id=str(payload["user_id"]),
                external_chat_id=str(payload.get("chat_id") or payload["user_id"]),
                text=str(payload.get("text") or ""),
                sender_name=str(payload.get("sender_name") or ""),
                union_id=str(payload.get("union_id") or ""),
                phone=str(payload.get("phone") or ""),
            )
        )
        return {"ok": True, **res}


class OtherIMAdapter(FakeIMAdapter):
    driver_id = "other_im"
    channel_type = "other_im"
    display_name = "另一渠道"
    description = "测试跨渠道共享骑手会话"
    instances: dict[str, "OtherIMAdapter"] = {}
    fail_accounts: set[str] = set()


@pytest.fixture()
def fake_drivers():
    FakeIMAdapter.instances.clear()
    FakeIMAdapter.fail_accounts.clear()
    OtherIMAdapter.instances.clear()
    OtherIMAdapter.fail_accounts.clear()

    register_channel_driver("fake_im")(FakeIMAdapter)
    register_channel_driver("other_im")(OtherIMAdapter)
    try:
        yield
    finally:
        CHANNEL_DRIVERS.pop("fake_im", None)
        CHANNEL_DRIVERS.pop("other_im", None)
        FakeIMAdapter.instances.clear()
        FakeIMAdapter.fail_accounts.clear()
        OtherIMAdapter.instances.clear()
        OtherIMAdapter.fail_accounts.clear()


@pytest.fixture()
def client(tmp_path, monkeypatch, fake_drivers):
    ws = tmp_path / "workspace"
    shutil.copytree(ROOT / "examples" / "workspace", ws)
    (ws / "files").mkdir(exist_ok=True)
    (ws / "files" / "说明.txt").write_text("rider-doc", encoding="utf-8")
    monkeypatch.setenv("PCA_WORKSPACE", str(ws))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "data" / "console.db"))
    monkeypatch.setenv("PCA_BUBBLE_DELAY", "0")
    monkeypatch.setenv("PCA_INBOUND_DEBOUNCE", "0")
    for k in ("LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY", "PCA_SECRETS"):
        monkeypatch.delenv(k, raising=False)
    app = create_app()
    with TestClient(app, client=("127.0.0.1", 50000)) as c:
        c.state = app.state.pca
        c.tmp_root = tmp_path
        yield c


def test_multi_account_isolation_secrets_sessions_and_fault_boundary(client):
    drivers = {d["id"]: d for d in client.get("/api/channel-drivers").json()}
    assert drivers["web-channel"]["builtin"] is True and drivers["web-channel"]["implemented"] is True
    assert drivers["fake_im"]["implemented"] is True
    assert drivers["other_im"]["implemented"] is True

    # 同时创建同驱动的两个账号
    a = client.post("/api/channels", json={
        "driver": "fake_im",
        "id": "fake-a",
        "name": "模拟号A",
        "config": {"endpoint": "https://a.example", "api_secret": "secret-A-only"},
    })
    assert a.status_code == 200, a.text
    a_data = a.json()
    assert a_data["status"] == "connected"
    assert a_data["config"] == {"endpoint": "https://a.example", "api_secret": "***"}
    assert a_data["webhook_path"] == "/api/channels/fake-a/webhook"

    b = client.post("/api/channels", json={
        "driver": "fake_im",
        "id": "fake-b",
        "name": "模拟号B",
        "config": {"endpoint": "https://b.example", "api_secret": "secret-B-only"},
    })
    assert b.status_code == 200, b.text
    b_data = b.json()
    assert b_data["status"] == "connected"
    assert b_data["config"] == {"endpoint": "https://b.example", "api_secret": "***"}

    # 凭据文件 0600 权限且按账号隔离；channels.yaml 不含明文密钥
    secrets_path = client.tmp_root / "data" / "secrets.json"
    assert stat.S_IMODE(secrets_path.stat().st_mode) == 0o600
    secrets = json.loads(secrets_path.read_text(encoding="utf-8"))
    assert secrets["channels"]["fake-a"]["api_secret"] == "secret-A-only"
    assert secrets["channels"]["fake-b"]["api_secret"] == "secret-B-only"
    yaml_text = (client.tmp_root / "workspace" / "channels.yaml").read_text(encoding="utf-8")
    assert "secret-A-only" not in yaml_text and "secret-B-only" not in yaml_text

    # 独立 session 目录与独立实例
    assert FakeIMAdapter.instances["fake-a"] is not FakeIMAdapter.instances["fake-b"]
    dir_a = client.tmp_root / "data" / "channel_sessions" / "fake-a"
    dir_b = client.tmp_root / "data" / "channel_sessions" / "fake-b"
    assert (dir_a / "session.token").read_text() == "tok-fake-a"
    assert (dir_b / "session.token").read_text() == "tok-fake-b"

    # QR 登录与退出登录只影响目标账号
    qr = client.post("/api/channels/fake-a/login").json()
    assert qr["status"] == "qr_pending"
    assert qr["login_state"]["qr_url"] == "https://qr.example/fake-a"
    assert client.get("/api/channels/fake-b").json()["status"] == "connected"

    out = client.post("/api/channels/fake-a/logout").json()
    assert out["status"] == "disabled" and out["enabled"] is False
    assert not dir_a.exists()
    assert (dir_b / "session.token").exists()

    # 故障隔离：fake-c 启动异常不会影响 fake-b
    FakeIMAdapter.fail_accounts.add("fake-c")
    c = client.post("/api/channels", json={
        "driver": "fake_im",
        "id": "fake-c",
        "name": "异常号C",
        "config": {"api_secret": "sec-c"},
    }).json()
    assert c["status"] == "error" and "simulated boot failure" in (c["error"] or "")
    assert client.get("/api/channels/fake-b").json()["status"] == "connected"

    # 内置 web 账号不能停用或删除
    assert client.post("/api/channels/web/disable").status_code == 409
    assert client.delete("/api/channels/web").status_code == 409

    # 删除 fake-c 后清理配置与密钥
    assert client.delete("/api/channels/fake-c").status_code == 200
    assert client.get("/api/channels/fake-c").status_code == 404
    assert "fake-c" not in json.loads(secrets_path.read_text(encoding="utf-8"))["channels"]


def test_shared_rider_conversation_across_accounts_and_channels(client):
    # 创建同平台 2 个账号 + 跨平台 1 个账号
    for body in (
        {"driver": "fake_im", "id": "im-1", "name": "招聘1号", "config": {"api_secret": "s1"}},
        {"driver": "fake_im", "id": "im-2", "name": "招聘2号", "config": {"api_secret": "s2"}},
        {"driver": "other_im", "id": "oth-1", "name": "另一渠道号", "config": {"api_secret": "s3"}},
    ):
        assert client.post("/api/channels", json=body).status_code == 200

    # Webhook challenge 透传
    ch = client.post("/api/channels/im-1/webhook", json={"challenge": "hello-verify"})
    assert ch.status_code == 200 and ch.json() == {"challenge": "hello-verify"}

    # 1) 骑手从 im-1 发消息（带 union_id 与 phone）
    r1 = client.post("/api/channels/im-1/webhook", json={
        "event_id": "evt-1",
        "user_id": "u-im1-001",
        "chat_id": "chat-im1-001",
        "union_id": "union-rider-42",
        "phone": "138-0013-8000",
        "sender_name": "张师傅",
        "text": "你好，上城区招全职吗？",
    })
    assert r1.status_code == 200
    assert r1.json()["ok"] is True and not r1.json().get("duplicate")

    # 同一 event_id 重复投递必须幂等去重
    r1_dup = client.post("/api/channels/im-1/webhook", json={
        "event_id": "evt-1",
        "user_id": "u-im1-001",
        "chat_id": "chat-im1-001",
        "union_id": "union-rider-42",
        "phone": "138-0013-8000",
        "sender_name": "张师傅",
        "text": "你好，上城区招全职吗？",
    })
    assert r1_dup.status_code == 200
    assert r1_dup.json()["duplicate"] is True

    convs = client.get("/api/conversations", params={"account_id": "im-1"}).json()
    assert len(convs) == 1
    cid = convs[0]["contact_id"]
    assert convs[0]["channel"] == "fake_im"
    assert convs[0]["channel_account_id"] == "im-1"
    assert convs[0]["account_name"] == "招聘1号"

    # 2) 同一骑手通过 im-2（同平台另一账号，相同 union_id，无手机号）继续发消息 → 共享同一会话！
    r2 = client.post("/api/channels/im-2/webhook", json={
        "event_id": "evt-2",
        "user_id": "u-im2-999",
        "chat_id": "chat-im2-999",
        "union_id": "union-rider-42",
        "sender_name": "张师傅",
        "text": "我又加了你们2号",
    })
    assert r2.status_code == 200 and r2.json()["contact_id"] == cid

    # 3) 同一骑手通过 oth-1（不同平台渠道，手机号格式不同但归一化后相同）发消息 → 依然共享同一会话！
    r3 = client.post("/api/channels/oth-1/webhook", json={
        "event_id": "evt-3",
        "user_id": "u-oth-777",
        "chat_id": "chat-oth-777",
        "phone": "+86 138 0013 8000",
        "sender_name": "张师傅",
        "text": "这边也可以聊吗？",
    })
    assert r3.status_code == 200 and r3.json()["contact_id"] == cid

    # 检查只有一个联系人、三条客户消息在同一会话里、三条跨渠道身份都挂在该联系人下
    contact = client.get(f"/api/contacts/{cid}").json()
    assert contact["conversation"]["channel"] == "other_im"
    assert contact["conversation"]["channel_account_id"] == "oth-1"
    assert {i["account_id"] for i in contact["identities"]} == {"im-1", "im-2", "oth-1"}

    msgs = client.get(f"/api/contacts/{cid}/messages").json()
    customer_msgs = [m for m in msgs if m["role"] == "customer"]
    assert [m["text"] for m in customer_msgs] == ["你好，上城区招全职吗？", "我又加了你们2号", "这边也可以聊吗？"]
    assert [m["meta"]["account_id"] for m in customer_msgs] == ["im-1", "im-2", "oth-1"]

    # 4) 默认出站回复走最新活跃账号 oth-1
    sent = client.post(f"/api/contacts/{cid}/messages", json={"text": "可以的<sep>马上发您岗位"}).json()
    assert len(sent) == 2
    assert all(m["meta"]["account_id"] == "oth-1" for m in sent)
    assert all(m["meta"]["external_msg_id"].startswith("oth-1-msg-") for m in sent)
    assert [x["peer_id"] for x in OtherIMAdapter.instances["oth-1"].sent_texts] == ["chat-oth-777", "chat-oth-777"]
    assert FakeIMAdapter.instances["im-1"].sent_texts == []

    # 5) 支持显式指定另一个已绑定账号回发
    sent_override = client.post(
        f"/api/contacts/{cid}/messages",
        json={"text": "从1号补发一条", "account_id": "im-1"},
    ).json()
    assert len(sent_override) == 1
    assert sent_override[0]["meta"]["account_id"] == "im-1"
    assert FakeIMAdapter.instances["im-1"].sent_texts[0]["peer_id"] == "chat-im1-001"

    # 6) 文件和定位卡片也严格走活跃账号 oth-1
    f_res = client.post(f"/api/contacts/{cid}/files", json={"path": "说明.txt"})
    assert f_res.status_code == 200
    assert f_res.json()["meta"]["account_id"] == "oth-1"
    assert OtherIMAdapter.instances["oth-1"].sent_files[0]["peer_id"] == "chat-oth-777"

    jobs = client.get("/api/jobs").json()
    job_with_loc = next(j for j in jobs if j.get("location"))
    loc_res = client.post(
        "/api/tools/send_map_location",
        json={"arguments": {"job_id": job_with_loc["id"]}, "contact_id": cid},
    ).json()
    assert loc_res["ok"] is True
    assert OtherIMAdapter.instances["oth-1"].sent_locations[0]["peer_id"] == "chat-oth-777"

    # 7) 严禁静默回退 WebChannel：停用活跃账号 oth-1 后发消息与发文件返回 502 且不写入假成功消息
    before_count = len(client.get(f"/api/contacts/{cid}/messages").json())
    assert client.post("/api/channels/oth-1/disable").status_code == 200
    fail_msg = client.post(f"/api/contacts/{cid}/messages", json={"text": "不应该发出"})
    assert fail_msg.status_code == 502
    fail_file = client.post(f"/api/contacts/{cid}/files", json={"path": "说明.txt"})
    assert fail_file.status_code == 502
    after_count = len(client.get(f"/api/contacts/{cid}/messages").json())
    assert after_count == before_count


def test_manual_identity_bind_and_contact_merge(client):
    assert client.post("/api/channels", json={
        "driver": "fake_im", "id": "im-a", "name": "账号A", "config": {"api_secret": "s1"},
    }).status_code == 200
    assert client.post("/api/channels", json={
        "driver": "other_im", "id": "oth-a", "name": "账号B", "config": {"api_secret": "s2"},
    }).status_code == 200

    # 两个没有手机号/union_id 的匿名消息会先建两条独立档案
    client.post("/api/channels/im-a/webhook", json={
        "event_id": "m1", "user_id": "u-1", "chat_id": "c-1", "sender_name": "李骑手", "text": "第一条",
    })
    client.post("/api/channels/oth-a/webhook", json={
        "event_id": "m2", "user_id": "u-2", "chat_id": "c-2", "sender_name": "小李", "text": "第二条",
    })
    c1 = client.get("/api/conversations", params={"account_id": "im-a"}).json()[0]["contact_id"]
    c2 = client.get("/api/conversations", params={"account_id": "oth-a"}).json()[0]["contact_id"]
    assert c1 != c2

    # 合并 c2 到 c1
    merged = client.post(f"/api/contacts/{c1}/merge", json={"source_contact_id": c2})
    assert merged.status_code == 200
    assert client.get(f"/api/contacts/{c2}").status_code == 404
    idents = client.get(f"/api/contacts/{c1}/identities").json()
    assert {(i["account_id"], i["external_user_id"]) for i in idents} == {("im-a", "u-1"), ("oth-a", "u-2")}
    texts = [m["text"] for m in client.get(f"/api/contacts/{c1}/messages").json() if m["role"] == "customer"]
    assert texts == ["第一条", "第二条"]

    # 手动绑定额外身份
    bound = client.post(f"/api/contacts/{c1}/identities", json={
        "account_id": "im-a", "external_user_id": "u-extra", "external_chat_id": "c-extra", "phone": "13900001111",
    })
    assert bound.status_code == 200
    assert len(client.get(f"/api/contacts/{c1}/identities").json()) == 3


def test_per_account_staff_routing_and_mid_turn_interruption(client):
    assert client.post("/api/channels", json={
        "driver": "fake_im", "id": "im-general", "name": "通用号", "config": {"api_secret": "s1"},
    }).status_code == 200
    assert client.post("/api/channels", json={
        "driver": "fake_im", "id": "im-vip", "name": "专享号", "config": {"api_secret": "s2"},
    }).status_code == 200

    a_type = client.post("/api/agents", json={"name": "渠道类型专员", "channels": ["fake_im"]}).json()
    a_exact = client.post("/api/agents", json={"name": "指定账号专员", "channels": ["im-vip"]}).json()

    client.post("/api/channels/im-general/webhook", json={
        "event_id": "st-1", "user_id": "u-gen", "union_id": "u-route-test", "sender_name": "普通骑手", "text": "咨询",
    })
    client.post("/api/channels/im-vip/webhook", json={
        "event_id": "st-2", "user_id": "u-vip", "sender_name": "专享骑手", "text": "咨询",
    })

    cid_gen = client.get("/api/conversations", params={"account_id": "im-general"}).json()[0]["contact_id"]
    cid_vip = client.get("/api/conversations", params={"account_id": "im-vip"}).json()[0]["contact_id"]
    assert client.get(f"/api/contacts/{cid_gen}").json()["conversation"]["agent_id"] == a_type["id"]
    assert client.get(f"/api/contacts/{cid_vip}").json()["conversation"]["agent_id"] == a_exact["id"]

    # 已存在骑手改从 im-vip（绑定给 a_exact）发消息时，共享同一会话且自动路由给认领该渠道的员工
    client.post("/api/channels/im-vip/webhook", json={
        "event_id": "st-3", "user_id": "u-gen-vip", "union_id": "u-route-test", "sender_name": "普通骑手", "text": "换号咨询",
    })
    assert client.get(f"/api/contacts/{cid_gen}").json()["conversation"]["agent_id"] == a_exact["id"]

    # 中途打断：第 1 条发出后 control_version 变化，第 2 条不得再做外部投递，已发出的第 1 条必须保留在 DB
    adapter = FakeIMAdapter.instances["im-vip"]
    orig_deliver = adapter.deliver_text
    calls = []

    def interrupt_after_first(target: dict, text: str):
        receipt = orig_deliver(target, text)
        calls.append(text)
        if len(calls) == 1:
            client.state.store.set_status(cid_vip, "human")  # bumps control_version
        return receipt

    adapter.deliver_text = interrupt_after_first
    ch = client.state.channels.bound_channels("agent")["im-vip"]
    assert isinstance(ch, BoundAccountChannel)
    ch.turn_version = client.state.store.turn_version(cid_vip)
    ch.control_version = client.state.store.control_version(cid_vip)
    sent_msgs = ch.send_text(cid_vip, "第一气泡<sep>第二气泡")
    assert len(sent_msgs) == 1
    assert calls == ["第一气泡"]
    agent_msgs = [m for m in client.state.store.messages(cid_vip) if m["role"] == "agent"]
    assert [m["text"] for m in agent_msgs] == ["第一气泡"]


def test_restart_persistence_and_sqlite_v4_migration(tmp_path, monkeypatch, fake_drivers):
    ws = tmp_path / "workspace"
    shutil.copytree(ROOT / "examples" / "workspace", ws)
    db_path = tmp_path / "data" / "console.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)

    # 先手工构造一个 user_version=4 的旧库（无 channel_account_id / channel_identities / channel_inbound_events）
    con = sqlite3.connect(db_path)
    con.executescript(
        """
        CREATE TABLE conversations (
            contact_id TEXT PRIMARY KEY,
            channel TEXT NOT NULL DEFAULT 'web',
            status TEXT NOT NULL DEFAULT 'bot',
            unread INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0,
            agent_id TEXT
        );
        INSERT INTO conversations (contact_id, channel, status, unread, updated_at)
        VALUES ('legacy-1', 'web', 'bot', 0, 100);
        PRAGMA user_version = 4;
        """
    )
    con.commit()
    con.close()

    store = Store(db_path)
    assert store._db.execute("PRAGMA user_version").fetchone()[0] == 5
    row = store.conversation("legacy-1")
    assert row["channel_account_id"] == ""
    store._db.close()

    # 创建账号与身份后重启整个 FastAPI 应用验证持久化
    monkeypatch.setenv("PCA_WORKSPACE", str(ws))
    monkeypatch.setenv("PCA_DB", str(db_path))
    monkeypatch.setenv("PCA_BUBBLE_DELAY", "0")
    monkeypatch.setenv("PCA_INBOUND_DEBOUNCE", "0")
    for k in ("LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY", "PCA_SECRETS"):
        monkeypatch.delenv(k, raising=False)

    with TestClient(create_app(), client=("127.0.0.1", 50000)) as c1:
        assert c1.post("/api/channels", json={
            "driver": "fake_im", "id": "persist-1", "name": "持久化号", "config": {"api_secret": "keep-me"},
        }).status_code == 200
        assert c1.post("/api/channels/persist-1/webhook", json={
            "event_id": "p-evt-1", "user_id": "u-p1", "sender_name": "老周", "text": "重启测试",
        }).status_code == 200
        cid = c1.get("/api/conversations", params={"account_id": "persist-1"}).json()[0]["contact_id"]

    with TestClient(create_app(), client=("127.0.0.1", 50000)) as c2:
        acc = c2.get("/api/channels/persist-1").json()
        assert acc["name"] == "持久化号" and acc["status"] == "connected"
        assert acc["config"]["api_secret"] == "***"
        contact = c2.get(f"/api/contacts/{cid}").json()
        assert contact["conversation"]["channel_account_id"] == "persist-1"
        assert contact["identities"][0]["external_user_id"] == "u-p1"


def test_channel_inbound_separates_nickname_from_real_name(client):
    from core import agent_loop
    from core.channels_adapter import build_channels
    from core.tools import ToolContext

    assert client.post("/api/channels", json={
        "driver": "fake_im", "id": "im-nick", "name": "微信招聘号", "config": {"api_secret": "s1"},
    }).status_code == 200

    # 1) 渠道首条消息建档：sender_name 写入 nickname，真实姓名 name 保持为空
    r1 = client.post("/api/channels/im-nick/webhook", json={
        "event_id": "nick-evt-1",
        "user_id": "u-nick-1",
        "chat_id": "chat-nick-1",
        "sender_name": "阳光男孩",
        "text": "可以的，我等一下方便的时候过去",
    })
    assert r1.status_code == 200
    cid = r1.json()["contact_id"]

    contact = client.get(f"/api/contacts/{cid}").json()
    assert contact["meta"]["nickname"] == "阳光男孩"
    assert not contact["meta"].get("name")

    # 会话列表兼容展示 nickname，并支持按昵称搜索
    convs = client.get("/api/conversations", params={"q": "阳光男孩"}).json()
    assert len(convs) == 1
    assert convs[0]["contact_id"] == cid
    assert convs[0]["name"] == "阳光男孩"

    # <contact-profile> 明确告知 AI 这只是平台昵称且 name 尚未了解
    S = client.state
    ctx = ToolContext(S.ws, S.store, build_channels(S.store, S.ws, S.config), cid, "agent", S.config, S.plugins)
    summary = agent_loop.profile_summary(ctx, cid)
    assert "渠道昵称（nickname）：阳光男孩（仅平台昵称，并非已核实真实姓名）" in summary
    assert "尚未了解的字段：" in summary and "name" in summary.split("尚未了解的字段：", 1)[1]

    # 2) 登记真实姓名后：name 与 nickname 各自保留，列表改显真实姓名且仍可搜昵称
    updated = client.patch(f"/api/contacts/{cid}", json={"updates": {"name": "王小明"}})
    assert updated.status_code == 200
    assert updated.json()["meta"]["name"] == "王小明"
    assert updated.json()["meta"]["nickname"] == "阳光男孩"

    convs_by_nick = client.get("/api/conversations", params={"q": "阳光男孩"}).json()
    assert len(convs_by_nick) == 1 and convs_by_nick[0]["name"] == "王小明"

    # 3) 对方微信改名发来新消息时，只同步更新 nickname，绝不覆盖已登记的真实姓名 name
    r2 = client.post("/api/channels/im-nick/webhook", json={
        "event_id": "nick-evt-2",
        "user_id": "u-nick-1",
        "chat_id": "chat-nick-1",
        "sender_name": "阳光男孩2026",
        "text": "我出发了",
    })
    assert r2.status_code == 200
    contact2 = client.get(f"/api/contacts/{cid}").json()
    assert contact2["meta"]["nickname"] == "阳光男孩2026"
    assert contact2["meta"]["name"] == "王小明"

    # 4) nickname 为受保护只读系统字段：不可停用、不可改为可编辑
    rev = client.get("/api/client-schema").json()["revision"]
    assert client.patch("/api/client-schema/fields/nickname", json={"revision": rev, "changes": {"hidden": True}}).status_code == 422
    assert client.patch("/api/client-schema/fields/nickname", json={"revision": rev, "changes": {"editable": True}}).status_code == 422

