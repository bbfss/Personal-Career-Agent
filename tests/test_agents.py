import json
import shutil
import sqlite3
import stat
from io import BytesIO
from pathlib import Path

import pytest
import yaml
from fastapi.testclient import TestClient

from core import agent, llm
from core.agents import DEFAULT_PERSONA, Staff
from core.channels import build_channels
from core.server import create_app
from core.store import Store
from core.tools import ToolContext

ROOT = Path(__file__).resolve().parent.parent
AGENT_KEYS = {"id", "name", "avatar", "enabled", "description", "default", "model", "tools", "skills", "channels",
              "conversations"}
MODEL_KEYS = {"id", "label", "base_url", "model", "supports_lora", "loras", "key_configured", "key_source"}


def make_client(tmp_path, monkeypatch, workspace=True):
    ws = tmp_path / "workspace"
    if workspace:
        shutil.copytree(ROOT / "examples" / "workspace", ws)
    monkeypatch.setenv("PCA_WORKSPACE", str(ws))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "data" / "console.db"))
    monkeypatch.setenv("PCA_BUBBLE_DELAY", "0")
    for k in ("LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY", "PCA_SECRETS", "VLLM_API_KEY"):
        monkeypatch.delenv(k, raising=False)
    app = create_app()
    c = TestClient(app)
    c.__enter__()
    c.state = app.state.pca
    return c


@pytest.fixture()
def client(tmp_path, monkeypatch):
    c = make_client(tmp_path, monkeypatch)
    yield c
    c.__exit__(None, None, None)


def ctx_of(client, cid):
    S = client.state
    return ToolContext(S.ws, S.store, build_channels(S.store, S.ws, S.config), cid, "agent", S.config, S.plugins)


def test_agents_crud_and_single_default(client):
    agents = client.get("/api/agents").json()
    assert {a["id"] for a in agents} == {"xiaoqi", "laozhan"}
    assert all(set(a) == AGENT_KEYS for a in agents)
    assert [a["id"] for a in agents if a["default"]] == ["xiaoqi"]
    assert set(agents[0]["model"]) == {"provider", "model", "lora", "temperature"}

    one = client.get("/api/agents/laozhan").json()
    assert set(one) == AGENT_KEYS | {"persona", "playbook"} and "老站长" in one["persona"]
    assert one["tools"] == ["search_wiki", "search_chat_history", "handoff_human"]
    assert client.get("/api/agents/nope").status_code == 404

    new = client.post("/api/agents", json={"name": "夜班小助手", "copy_from": "laozhan", "channels": []}).json()
    assert new["name"] == "夜班小助手" and new["default"] is False and new["channels"] == []
    assert new["tools"] == one["tools"] and new["persona"] == one["persona"]
    aid = new["id"]
    plain = client.post("/api/agents", json={"name": "空白", "id": "blank"}).json()
    assert plain["persona"] == DEFAULT_PERSONA and plain["tools"] == []
    assert client.post("/api/agents", json={"name": "x", "id": "blank"}).status_code == 409
    assert client.post("/api/agents", json={"name": " "}).status_code == 422
    assert client.post("/api/agents", json={"name": "x", "tools": ["no_such_tool"]}).status_code == 422

    persona = "新人设  \n第二行\n"
    p = client.patch(f"/api/agents/{aid}", json={"persona": persona, "playbook": "新规则", "avatar": "🌙",
                                                "model": {"temperature": 0.9}, "enabled": False}).json()
    assert p["persona"] == persona and p["playbook"] == "新规则" and p["avatar"] == "🌙" and p["enabled"] is False
    assert p["model"]["temperature"] == 0.9 and p["model"]["provider"] == "env"  # model 按键合并
    assert client.patch(f"/api/agents/{aid}", json={"model": {"provider": "nope"}}).status_code == 422
    assert client.patch(f"/api/agents/{aid}", json={"model": {"lora": "x"}}).status_code == 422  # env 不支持 LoRA

    # 改 default：始终只有一个
    client.patch(f"/api/agents/{aid}", json={"default": True})
    defaults = [a["id"] for a in client.get("/api/agents").json() if a["default"]]
    assert defaults == [aid]
    config = client.state.ws.root / "agents" / "xiaoqi" / "agent.yaml"
    assert yaml.safe_load(config.read_text())["default"] is False
    assert client.patch(f"/api/agents/{aid}", json={"default": False}).status_code == 422
    assert client.delete(f"/api/agents/{aid}").status_code == 409  # 不能删 default
    client.patch("/api/agents/xiaoqi", json={"default": True})
    assert [a["id"] for a in client.get("/api/agents").json() if a["default"]] == ["xiaoqi"]
    assert client.delete(f"/api/agents/{aid}").json()["ok"] is True
    assert client.get(f"/api/agents/{aid}").status_code == 404


def test_channel_assignment_reassign_and_delete(client):
    convs = {c["contact_id"]: c for c in client.get("/api/conversations").json()}
    assert convs["demo-r003"]["agent_id"] == "laozhan"  # qq → 老站长
    assert convs["demo-r001"]["agent_id"] == "xiaoqi"   # wechat → 小骑
    assert convs["demo-r004"]["agent_id"] == "xiaoqi"
    cid = client.post("/api/inbound", json={"name": "QQ 来的人", "text": "在吗", "channel": "qq"}).json()["contact_id"]
    assert client.get(f"/api/contacts/{cid}").json()["conversation"]["agent_id"] == "laozhan"
    staff = client.state.staff
    assert staff.for_channel("douyin")["id"] == "xiaoqi"  # 没人认领的渠道 → default
    client.patch("/api/agents/laozhan", json={"enabled": False})
    assert staff.for_channel("qq")["id"] == "xiaoqi"      # 停用的员工不参与按渠道分配
    client.patch("/api/agents/laozhan", json={"enabled": True})

    # 手动改派 + SSE 事件
    events = []
    unsub = client.state.store.subscribe(events.append)
    r = client.post("/api/contacts/demo-r001/assign", json={"agent_id": "laozhan"}).json()
    unsub()
    assert r["conversation"]["agent_id"] == "laozhan"
    assert {"type": "conversation", "contact_id": "demo-r001", "agent_id": "laozhan"} in events
    assert client.post("/api/contacts/demo-r001/assign", json={"agent_id": "nope"}).status_code == 404
    client.post("/api/contacts/demo-r001/status", json={"status": "resolved"})
    counts = {a["id"]: a["conversations"] for a in client.get("/api/agents").json()}
    assert counts["laozhan"] == 3

    # 删除员工：会话改派给 default
    res = client.delete("/api/agents/laozhan").json()
    assert res == {"ok": True, "reassigned_to": "xiaoqi", "reassigned": 3}
    assert {c["agent_id"] for c in client.get("/api/conversations").json()} == {"xiaoqi"}


def test_tool_whitelist_lora_and_persona(client, monkeypatch):
    # 给 laozhan 换到支持 LoRA 的 vLLM 服务
    client.patch("/api/models/vllm-local", json={"enabled": True})
    client.patch("/api/agents/laozhan", json={"model": {"provider": "vllm-local", "lora": "rider-aftersales-v1"}})
    seen = []

    def fake_chat(messages, tools=None, target=None, **kw):
        seen.append({"messages": list(messages), "tools": tools, "target": target})
        return {"role": "assistant", "content": "收到\n我帮你查一下"}

    monkeypatch.setattr(llm, "chat", fake_chat)
    res = agent.run_turn(ctx_of(client, "demo-r003"), "demo-r003", force=True)
    assert res["ok"] and res["agent_id"] == "laozhan"
    call = seen[-1]
    assert {t["function"]["name"] for t in call["tools"]} == {
        "search_wiki", "search_chat_history", "handoff_human", "read_skill",
    }
    assert call["target"].model == "rider-aftersales-v1" and call["target"].base_model == "Qwen/Qwen2.5-7B-Instruct"
    assert call["target"].base_url == "http://127.0.0.1:8000/v1"
    persona = client.get("/api/agents/laozhan").json()["persona"]
    sys_prompt = call["messages"][0]["content"]
    assert persona in sys_prompt and "投诉一律转人工" in sys_prompt and "demo-r003" in sys_prompt
    ai = [m for m in client.get("/api/contacts/demo-r003/messages").json() if m["role"] == "agent"]
    assert [m["text"] for m in ai] == ["收到", "我帮你查一下"]
    assert ai[0]["meta"] == {"agent_id": "laozhan", "provider": "vllm-local", "model": "rider-aftersales-v1",
                             "base_model": "Qwen/Qwen2.5-7B-Instruct", "lora": "rider-aftersales-v1"}

    # 小骑：工具不限
    agent.run_turn(ctx_of(client, "demo-r001"), "demo-r001", force=True)
    names = {t["function"]["name"] for t in seen[-1]["tools"]}
    assert {"send_message", "check_job_available", "contact_profile"} <= names
    assert "小骑" in seen[-1]["messages"][0]["content"]

    # 草稿：白名单 ∩ 只读
    agent.draft_reply(ctx_of(client, "demo-r003"), "demo-r003")
    assert {t["function"]["name"] for t in seen[-1]["tools"]} == {"search_wiki", "search_chat_history", "read_skill"}

    # 员工停用：不自动回复
    client.patch("/api/agents/laozhan", json={"enabled": False})
    n = len(seen)
    assert agent.run_turn(ctx_of(client, "demo-r003"), "demo-r003")["skipped"] == "agent_disabled"
    assert len(seen) == n


def test_llm_request_uses_lora_as_model(monkeypatch):
    captured = {}

    class Resp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return json.dumps({"choices": [{"message": {"role": "assistant", "content": "ok"}}]}).encode()

    def fake_urlopen(req, timeout=None):
        captured["url"] = req.full_url
        captured["body"] = json.loads(req.data)
        captured["auth"] = req.get_header("Authorization")
        return Resp()

    monkeypatch.setattr(llm.urllib.request, "urlopen", fake_urlopen)
    t = llm.Target("vllm", "http://x/v1/", "lora-a", "base", "lora-a", "sk-1", 0.3)
    assert llm.chat([{"role": "user", "content": "hi"}], target=t)["content"] == "ok"
    assert captured["url"] == "http://x/v1/chat/completions"
    assert captured["body"]["model"] == "lora-a" and captured["body"]["temperature"] == 0.3
    assert captured["auth"] == "Bearer sk-1"
    with pytest.raises(llm.LLMError):
        llm.chat([], target=llm.Target("none", "", ""))


def test_tool_messages_keep_model_metadata(client, monkeypatch):
    monkeypatch.setenv("LLM_BASE_URL", "http://env/v1")
    monkeypatch.setenv("LLM_MODEL", "demo-model")
    replies = iter([
        {"role": "assistant", "tool_calls": [
            {"id": "text", "function": {"name": "send_message", "arguments": '{"text": "请看入职资料"}'}},
            {"id": "file", "function": {"name": "send_file", "arguments": '{"path": "入职须知.md"}'}},
        ]},
        {"role": "assistant", "content": "已发送"},
    ])
    monkeypatch.setattr(llm, "chat", lambda messages, **kwargs: next(replies))
    cid = "demo-r001"
    assert agent.run_turn(ctx_of(client, cid), cid, force=True)["ok"]
    messages = [m for m in client.get(f"/api/contacts/{cid}/messages").json() if m["role"] == "agent"]
    assert [m["kind"] for m in messages] == ["text", "file"]
    for message in messages:
        assert message["meta"]["agent_id"] == "xiaoqi"
        assert message["meta"]["model"] == "demo-model"
        assert message["meta"]["lora"] is None


def test_models_never_leak_key(client, tmp_path, monkeypatch):
    models = client.get("/api/models").json()
    assert [m["id"] for m in models] == ["env", "vllm-local"]
    assert all(MODEL_KEYS <= set(m) for m in models)
    assert all(m["key_source"] == "none" and m["key_configured"] is False for m in models)
    assert client.get("/api/health").json()["llm"] is False

    r = client.patch("/api/models/vllm-local", json={"api_key": "sk-secret-123", "enabled": True})
    assert r.json()["key_source"] == "secrets" and r.json()["key_configured"] is True
    secrets_file = tmp_path / "data" / "secrets.json"
    assert stat.S_IMODE(secrets_file.stat().st_mode) == 0o600
    assert json.loads(secrets_file.read_text())["models"]["vllm-local"] == "sk-secret-123"
    assert "sk-secret-123" not in (client.state.ws.root / "models.yaml").read_text()
    assert client.get("/api/health").json()["llm"] is True

    created = client.post("/api/models", json={"id": "ds", "label": "DeepSeek", "base_url": "http://127.0.0.1:9/v1",
                                               "model": "deepseek-chat", "api_key": "sk-other-456"}).json()
    assert created["key_source"] == "secrets"
    assert client.post("/api/models", json={"id": "ds"}).status_code == 409
    for url in ("/api/models", "/api/models/ds", "/api/agents", "/api/health"):
        resp = client.get(url)
        assert "sk-secret-123" not in resp.text and "sk-other-456" not in resp.text

    # 环境变量来源；空字符串清除 secrets
    monkeypatch.setenv("VLLM_API_KEY", "sk-env")
    assert client.patch("/api/models/vllm-local", json={"api_key": ""}).json()["key_source"] == "env"
    assert "vllm-local" not in json.loads(secrets_file.read_text())["models"]
    assert stat.S_IMODE(secrets_file.stat().st_mode) == 0o600

    # 上游报错可能回显密钥，测试接口和草稿接口都不能透传。
    def rejected(req, timeout=None):
        auth = req.get_header("Authorization")
        raise llm.urllib.error.HTTPError(req.full_url, 401, "Unauthorized", {}, BytesIO(auth.encode()))

    monkeypatch.setattr(llm.urllib.request, "urlopen", rejected)
    r = client.post("/api/models/ds/test", json={})
    t = r.json()
    assert t["ok"] is False and t["model"] == "deepseek-chat" and "401" in t["error"] and t["latency_ms"] >= 0
    assert "sk-other-456" not in r.text
    client.patch("/api/agents/laozhan", json={"model": {"provider": "ds"}})
    r = client.post("/api/contacts/demo-r003/agent/draft")
    assert r.status_code == 502 and "401" in r.text and "sk-other-456" not in r.text
    client.patch("/api/agents/laozhan", json={"model": {"provider": "env"}})

    client.patch("/api/models/vllm-local", json={"enabled": False})
    monkeypatch.setattr(llm, "chat", lambda messages, **kw: {"role": "assistant", "content": "ok"})
    t = client.post("/api/models/vllm-local/test", json={"lora": "rider-recruit-v1"}).json()
    assert t["ok"] is True and t["model"] == "rider-recruit-v1"

    # 有员工在用的服务不能删；没人用的可以删
    assert client.delete("/api/models/env").status_code == 409
    assert client.delete("/api/models/ds").json() == {"ok": True}
    assert "ds" not in json.loads(secrets_file.read_text())["models"]


def test_env_virtual_service(tmp_path, monkeypatch):
    m = llm.Models(tmp_path, tmp_path / "secrets.json")
    monkeypatch.delenv("LLM_BASE_URL", raising=False)
    assert m.list() == [] and not m.any_usable()
    monkeypatch.setenv("LLM_BASE_URL", "http://env/v1")
    monkeypatch.setenv("LLM_MODEL", "gpt-x")
    monkeypatch.setenv("LLM_API_KEY", "sk-env")
    (only,) = m.list()
    assert only["id"] == "env" and m.public(only)["key_source"] == "env" and m.any_usable()
    t = m.target()
    assert (t.provider, t.base_url, t.model, t.api_key) == ("env", "http://env/v1", "gpt-x", "sk-env")


def test_default_agent_generated_from_legacy(tmp_path):
    (tmp_path / "persona.md").write_text("旧人设", encoding="utf-8")
    (tmp_path / "playbook.md").write_text("旧规则", encoding="utf-8")
    staff = Staff(tmp_path)
    (a,) = staff.list()
    assert a["id"] == "default" and a["default"] and a["tools"] == [] and a["enabled"]
    full = staff.default(full=True)
    assert full["persona"] == "旧人设" and full["playbook"] == "旧规则"
    assert (tmp_path / "agents" / "default" / "agent.yaml").exists()
    assert Staff(tmp_path / "empty").default(full=True)["persona"] == DEFAULT_PERSONA


def test_old_db_gets_agent_id_column(tmp_path, monkeypatch):
    db = tmp_path / "data" / "console.db"
    db.parent.mkdir(parents=True)
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE conversations (contact_id TEXT PRIMARY KEY, channel TEXT NOT NULL DEFAULT 'web', "
                "status TEXT NOT NULL DEFAULT 'bot', unread INTEGER NOT NULL DEFAULT 0, updated_at REAL NOT NULL)")
    con.execute("INSERT INTO conversations(contact_id, channel, updated_at) VALUES ('old-1', 'qq', 1)")
    con.commit()
    con.close()

    store = Store(db)
    assert "agent_id" in {r["name"] for r in store._db.execute("PRAGMA table_info(conversations)")}
    assert store.conversation("old-1")["agent_id"] is None
    store._db.close()

    # 服务器启动时按渠道补分配
    c = make_client(tmp_path, monkeypatch)
    try:
        assert c.state.store.conversation("old-1")["agent_id"] == "laozhan"
    finally:
        c.__exit__(None, None, None)
