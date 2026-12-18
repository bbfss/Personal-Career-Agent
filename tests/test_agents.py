import json
import shutil
import sqlite3
import stat
from io import BytesIO
from pathlib import Path

import pytest
import yaml
from fastapi.testclient import TestClient

from core import agent_loop, llm
from core.channels_adapter import build_channels
from core.embeddings import Embeddings
from core.server import create_app
from core.agent_registry import DEFAULT_PERSONA, Staff, migrate_personas_into_agents
from core.store import Store
from core.workspace import Workspace
from core.tools import ToolContext

ROOT = Path(__file__).resolve().parent.parent
AGENT_KEYS = {"id", "name", "avatar", "enabled", "description", "default", "persona_id", "persona_version", "persona_name", "model",
              "tools", "skills", "channels", "conversations", "active_version", "versions"}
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
    c = TestClient(app, client=("127.0.0.1", 50000))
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
    assert "agent_versions_v1" in client.get("/api/env/info").json()["capabilities"]
    agents = client.get("/api/agents").json()
    assert {a["id"] for a in agents} == {"xiaoqi", "laozhan"}
    assert all(set(a) == AGENT_KEYS for a in agents)
    assert [a["id"] for a in agents if a["default"]] == ["xiaoqi"]
    assert set(agents[0]["model"]) == {"provider", "model", "lora", "temperature", "embedding"}

    one = client.get("/api/agents/laozhan").json()
    assert set(one) == AGENT_KEYS | {"version_revision", "settings_revision", "persona", "playbook", "active_model", "version"} and "老站长" in one["persona"]
    assert one["tools"] == ["search_wiki", "search_chat_history", "handoff_human"]
    assert client.get("/api/agents/nope").status_code == 404

    new = client.post("/api/agents", json={"name": "夜班小助手", "copy_from": "laozhan", "channels": []}).json()
    assert new["name"] == "夜班小助手" and new["default"] is False and new["channels"] == []
    assert new["tools"] == one["tools"] and new["persona"] == one["persona"]
    assert (new["persona_id"], new["persona_version"]) == (new["id"], "v0")
    aid = new["id"]
    plain = client.post("/api/agents", json={"name": "空白", "id": "blank"}).json()
    assert plain["persona"] == "" and plain["tools"] == []
    assert client.post("/api/agents", json={"name": "x", "id": "blank"}).status_code == 409
    assert client.post("/api/agents", json={"name": " "}).status_code == 422
    assert client.post("/api/agents", json={"name": "x", "tools": ["no_such_tool"]}).status_code == 422

    persona = "新人设  \n第二行\n"
    p = client.patch(f"/api/agents/{aid}", json={"persona": persona, "playbook": "新规则", "avatar": "🌙",
                                                "model": {"temperature": 0.9}, "enabled": False}).json()
    assert p["persona"] == persona and p["playbook"] == "新规则" and p["avatar"] == "🌙" and p["enabled"] is False
    assert p["model"]["temperature"] == 0.9 and p["model"]["provider"] == "env"  # model 按键合并
    assert client.get("/api/agents/laozhan").json()["persona"] == one["persona"]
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
    assert any({"type": "conversation", "contact_id": "demo-r001", "agent_id": "laozhan"}.items() <= ev.items() for ev in events)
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
        return {"role": "assistant", "content": "收到<sep>我帮你查一下"}

    monkeypatch.setattr(llm, "chat", fake_chat)
    res = agent_loop.run_turn(ctx_of(client, "demo-r003"), "demo-r003", force=True)
    assert res["ok"] and res["agent_id"] == "laozhan"
    call = seen[-1]
    assert {t["function"]["name"] for t in call["tools"]} == {
        "search_wiki", "search_chat_history", "handoff_human", "read_skill",
    }
    assert call["target"].model == "rider-aftersales-v1" and call["target"].base_model == "Qwen/Qwen2.5-7B-Instruct"
    assert call["target"].base_url == "http://127.0.0.1:8000/v1"
    laozhan_info = client.get("/api/agents/laozhan").json()
    sys_prompt = call["messages"][0]["content"]
    assert "<persona>" not in sys_prompt
    assert laozhan_info["description"] in sys_prompt and "投诉一律转人工" in sys_prompt
    assert "<contact-profile>" in sys_prompt and "demo-r003" in sys_prompt
    assert call["messages"][-1]["role"] == "user"
    assert "<contact-profile-update>" not in call["messages"][-1]["content"]
    ai = [m for m in client.get("/api/contacts/demo-r003/messages").json() if m["role"] == "agent"]
    assert [m["text"] for m in ai] == ["收到", "我帮你查一下"]
    assert ai[0]["meta"]["turn_id"] == res["turn_id"] == ai[1]["meta"]["turn_id"]
    assert len(ai[0]["meta"]["prompt_sha"]) == 12
    assert {k: ai[0]["meta"][k] for k in ("agent_id", "persona_id", "persona_version", "provider", "model", "base_model", "lora")} == {
        "agent_id": "laozhan",
        "persona_id": "laozhan",
        "persona_version": "v0",
        "provider": "vllm-local",
        "model": "rider-aftersales-v1",
        "base_model": "Qwen/Qwen2.5-7B-Instruct",
        "lora": "rider-aftersales-v1",
    }

    # 小骑：工具不限
    agent_loop.run_turn(ctx_of(client, "demo-r001"), "demo-r001", force=True)
    names = {t["function"]["name"] for t in seen[-1]["tools"]}
    assert {"send_message", "check_job_available", "get_rider_profile", "update_rider_profile"} <= names
    assert "小骑" in seen[-1]["messages"][0]["content"]

    # 草稿模式与自动回复共用完整工具 Schema（含写工具），但写工具被暂存而不直接执行
    agent_loop.draft_reply(ctx_of(client, "demo-r003"), "demo-r003")
    assert {t["function"]["name"] for t in seen[-1]["tools"]} == {
        "search_wiki", "search_chat_history", "handoff_human", "read_skill",
    }

    # 员工停用：不自动回复
    client.patch("/api/agents/laozhan", json={"enabled": False})
    n = len(seen)
    assert agent_loop.run_turn(ctx_of(client, "demo-r003"), "demo-r003")["skipped"] == "agent_disabled"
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
    assert agent_loop.run_turn(ctx_of(client, cid), cid, force=True)["ok"]
    messages = [m for m in client.get(f"/api/contacts/{cid}/messages").json() if m["role"] == "agent"]
    assert [m["kind"] for m in messages] == ["text", "file"]
    for message in messages:
        assert message["meta"]["agent_id"] == "xiaoqi"
        assert message["meta"]["model"] == "demo-model"
        assert message["meta"]["lora"] is None


@pytest.mark.parametrize("url,kind", [
    ("http://127.0.0.1:8000/v1", "local"), ("http://localhost:11434/v1", "local"), ("http://192.168.1.20:8000/v1", "local"),
    ("http://172.20.0.5/v1", "local"), ("http://gpu-box.local:8000/v1", "local"), ("https://api.deepseek.com/v1", "remote"),
    ("https://172.40.0.1/v1", "remote"), ("", "remote"),
])
def test_model_kind_guessed_from_base_url(url, kind):
    assert llm.guess_kind(url) == kind


def test_model_kind_explicit_and_validated(client):
    assert {m["id"]: m["kind"] for m in client.get("/api/models").json()}["vllm-local"] == "local"
    created = client.post("/api/models", json={"id": "gw", "label": "内网网关", "kind": "remote",
                                               "base_url": "http://127.0.0.1:9/v1", "model": "m"}).json()
    assert created["kind"] == "remote"
    assert client.patch("/api/models/gw", json={"kind": "local"}).json()["kind"] == "local"
    assert client.patch("/api/models/gw", json={"kind": "cloud"}).status_code == 422


def test_model_service_tier_persisted_and_forwarded(client, monkeypatch):
    created = client.post("/api/models", json={
        "id": "codex-fast", "label": "Codex Fast", "kind": "local",
        "base_url": "http://127.0.0.1:3425/v1", "model": "codex/gpt-6.2-sol", "service_tier": "priority",
    }).json()
    assert created["service_tier"] == "priority"
    assert client.patch("/api/models/codex-fast", json={"service_tier": 123}).status_code == 422

    captured: list[dict] = []

    class Resp:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self): return json.dumps({"choices": [{"message": {"role": "assistant", "content": "ok"}}]}).encode()

    def fake_urlopen(req, timeout=None):
        captured.append(json.loads(req.data))
        return Resp()

    monkeypatch.setattr(llm.urllib.request, "urlopen", fake_urlopen)
    target = client.state.models.target("codex-fast")
    assert target.service_tier == "priority"
    assert llm.chat([{"role": "user", "content": "hi"}], target=target)["content"] == "ok"
    assert captured[-1]["service_tier"] == "priority"

    client.patch("/api/models/codex-fast", json={"service_tier": None}).raise_for_status()
    target_default = client.state.models.target("codex-fast")
    assert target_default.service_tier is None
    assert llm.chat([{"role": "user", "content": "hi"}], target=target_default)["content"] == "ok"
    assert "service_tier" not in captured[-1]

    # env_target inherits LLM_SERVICE_TIER, while explicit null on env overrides it.
    monkeypatch.setenv("LLM_BASE_URL", "http://127.0.0.1:3425/v1")
    monkeypatch.setenv("LLM_MODEL", "codex/gpt-6.2-sol")
    monkeypatch.setenv("LLM_SERVICE_TIER", "priority")
    assert llm.chat([{"role": "user", "content": "hi"}])["content"] == "ok"
    assert captured[-1]["service_tier"] == "priority"
    assert client.state.models.target("env").service_tier == "priority"
    cleared_env = client.patch("/api/models/env", json={"service_tier": None}).json()
    assert cleared_env["service_tier"] is None
    assert client.state.models.target("env").service_tier is None
    assert llm.chat([{"role": "user", "content": "hi"}], target=client.state.models.target("env"))["content"] == "ok"
    assert "service_tier" not in captured[-1]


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
    assert Staff(tmp_path / "empty").default(full=True)["persona"] == ""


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
    cols = {r["name"] for r in store._db.execute("PRAGMA table_info(conversations)")}
    assert {"agent_id", "prompt_baselines"} <= cols
    assert store.conversation("old-1")["agent_id"] is None
    assert store.get_prompt_baseline("old-1", "contact_profile") is None
    store._db.close()

    # 服务器启动时按渠道补分配
    c = make_client(tmp_path, monkeypatch)
    try:
        assert c.state.store.conversation("old-1")["agent_id"] == "laozhan"
    finally:
        c.__exit__(None, None, None)


def test_versioned_persona_cli_publish_and_dynamic_examples(client, tmp_path, monkeypatch):
    from data import cli as data_cli

    ws = client.state.ws.root
    # 1) 旧结构自动迁移至员工自己的版本目录
    assert not (ws / "agents" / "xiaoqi" / "persona.md").exists()
    assert not (ws / "personas").exists()
    assert (ws / "agents" / "xiaoqi" / "versions" / "v0" / "persona.md").is_file()
    assert (ws / "agents" / "xiaoqi" / "versions" / "v0" / "playbook.md").is_file()
    meta = yaml.safe_load((ws / "agents" / "xiaoqi" / "agent.yaml").read_text(encoding="utf-8"))
    assert meta["active_version"] == "v0" and {"persona_id", "persona_version"}.isdisjoint(meta)

    out_root = tmp_path / "data_out"
    raw = tmp_path / "xiaoli.jsonl"
    rows = [
        {"conversation_id": "c1", "time": "2026-11-01 09:00:00", "role": "customer", "text": "站点租电动车押金多少钱"},
        {"conversation_id": "c1", "time": "2026-11-01 09:01:00", "role": "staff", "text": "自备车不用押金哈"},
        {"conversation_id": "c1", "time": "2026-11-01 09:01:30", "role": "staff", "text": "站里租车押金按政策退"},
        {"conversation_id": "c2", "time": "2026-11-01 10:00:00", "role": "customer", "text": "晚班兼职几点到几点"},
        {"conversation_id": "c2", "time": "2026-11-01 10:01:00", "role": "staff", "text": "晚高峰五点到九点就行"},
    ]
    raw.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")

    # 2) 全新员工跑 data.cli：落盘 data_out/xiaoli/v1 + workspace/agents/xiaoli/versions/v1，默认停用
    rc = data_cli.main([
        "--input", str(raw),
        "--agent", "xiaoli",
        "--agent-name", "小李",
        "--workspace", str(ws),
        "--out-root", str(out_root),
        "--no-llm",
    ])
    assert rc == 0
    assert (out_root / "xiaoli" / "v1" / "samples.jsonl").is_file()
    assert not (ws / "agents" / "xiaoli" / "persona.md").exists()
    v1_persona = (ws / "agents" / "xiaoli" / "versions" / "v1" / "persona.md").read_text(encoding="utf-8")
    assert "## 说话规律" in v1_persona and "## 示范" not in v1_persona and "## 身份" not in v1_persona
    assert (ws / "agents" / "xiaoli" / "versions" / "v1" / "examples.jsonl").is_file()

    xiaoli = client.get("/api/agents/xiaoli").json()
    assert xiaoli["enabled"] is False and xiaoli["default"] is False
    assert (xiaoli["persona_id"], xiaoli["persona_version"], xiaoli["persona_name"]) == ("xiaoli", "v1", "小李")

    # 3) 已有线上员工 xiaoqi 连跑两次：依次生成 v1、v2，不抢占正在生效的 v0，且共享 llm_cache
    for expected_ver in ("v1", "v2"):
        assert data_cli.main([
            "--input", str(raw),
            "--agent", "xiaoqi",
            "--workspace", str(ws),
            "--out-root", str(out_root),
            "--no-llm",
        ]) == 0
        assert (out_root / "xiaoqi" / expected_ver / "samples.jsonl").is_file()
        assert (ws / "agents" / "xiaoqi" / "versions" / expected_ver / "persona.md").is_file()

    xiaoqi_v0 = client.get("/api/agents/xiaoqi").json()
    assert xiaoqi_v0["enabled"] is True and xiaoqi_v0["persona_version"] == "v0"
    assert xiaoqi_v0["versions"] == ["v0", "v1", "v2"]
    assert client.get("/api/personas/xiaoqi").status_code == 404
    v0_text = xiaoqi_v0["persona"]

    # 预览 v1 并手动切换到 v1，修改 v1 不影响 v0
    preview_v1 = client.get("/api/agents/xiaoqi?version=v1").json()
    assert preview_v1["persona_version"] == "v0" and "## 说话规律" in preview_v1["persona"]
    assert client.get("/api/agents/xiaoqi?version=v99").status_code == 422

    switched = client.patch("/api/agents/xiaoqi", json={"persona_version": "v1", "persona": preview_v1["persona"] + "\n- 补充口癖\n"}).json()
    assert switched["persona_version"] == "v1" and "补充口癖" in switched["persona"]
    assert client.get("/api/agents/xiaoqi?version=v0").json()["persona"] == v0_text

    # 4) 运行时自动按客户问题纯向量检索 v1 的 examples.jsonl（贴在最后一条 user 尾，不污染 [0] system），支持 <sep> 拆气泡 + 保留气泡内换行
    def fake_embed(self, texts, eid=None):
        def vec(t: str) -> list[float]:
            return [
                1.0 if ("押金" in t or "电动车" in t or "租" in t) else 0.0,
                1.0 if ("晚班" in t or "兼职" in t or "几点" in t) else 0.0,
                0.05,
            ]
        return [vec(str(t)) for t in texts]

    monkeypatch.setattr(Embeddings, "embed", fake_embed)
    cid = client.post("/api/inbound", json={"name": "骑手小陈", "text": "请问租电动车要交押金吗"}).json()["contact_id"]
    seen = []
    monkeypatch.setattr(llm, "chat", lambda messages, **kw: seen.append(list(messages)) or {
        "role": "assistant",
        "content": "",
        "tool_calls": [
            {
                "id": "sm-1",
                "function": {
                    "name": "send_message",
                    "arguments": json.dumps(
                        {
                            "messages": [
                                {"text": "自备车免押金哈", "pause": "none"},
                                {"text": "站点租车清单：\n车架押金可退\n头盔免费发", "pause": "brief"},
                            ],
                            "continuing": False,
                        },
                        ensure_ascii=False,
                    ),
                },
            }
        ],
    })
    res = agent_loop.run_turn(ctx_of(client, cid), cid, force=True)
    assert res["ok"] is True
    sys_prompt = seen[0][0]["content"]
    last_user_msg = seen[0][-1]["content"]
    assert "<golden-examples>" not in sys_prompt and "自备车不用押金哈" not in sys_prompt
    assert "<golden-examples>" not in last_user_msg
    assert "自备车不用押金哈" not in last_user_msg
    assert "<sep>" not in last_user_msg
    assert not (ws / "agents" / "xiaoqi" / "versions" / "v1" / "examples_vectors.json").is_file()
    bubbles = [m["text"] for m in client.get(f"/api/contacts/{cid}/messages").json() if m["role"] == "agent"]
    assert bubbles == ["自备车免押金哈", "站点租车清单：\n车架押金可退\n头盔免费发"]

    # 5) Linger Dreaming 式 playbook 晋升：同类 ≥2 次直接进 playbook.md，仅 1 次留 clues.json 并在下一版累加满 2 次后晋升
    from data.persona import build as build_persona

    batch1 = [
        {"id": "1", "conversation_id": "a", "time": "2026-11-10 10:00:00",
         "messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "有宿舍吗"}, {"role": "assistant", "content": "有四人间宿舍"}],
         "quality": 5, "style": 4, "situation": "询问住宿", "action": "说明提供四人间空调宿舍"},
        {"id": "2", "conversation_id": "b", "time": "2026-11-10 11:00:00",
         "messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "包住吗"}, {"role": "assistant", "content": "站点有四人间"}],
         "quality": 4, "style": 4, "situation": "询问住宿", "action": "说明提供四人间空调宿舍"},
        {"id": "3", "conversation_id": "c", "time": "2026-11-10 12:00:00",
         "messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "没健康证咋办"}, {"role": "assistant", "content": "先面试后补办就行"}],
         "quality": 5, "style": 5, "situation": "无健康证处理", "action": "告知可先面试入职再协助补办"},
    ]
    r1 = build_persona(batch1, llm=None)
    assert "场景：询问住宿\n怎么做：说明提供四人间空调宿舍" in r1["playbook_md"]
    assert "无健康证处理" not in r1["playbook_md"]
    assert [c["situation"] for c in r1["clues"]] == ["无健康证处理"]

    batch2 = [
        {"id": "4", "conversation_id": "d", "time": "2026-11-15 09:00:00",
         "messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "健康证还没办下来"}, {"role": "assistant", "content": "没事可以边跑边办"}],
         "quality": 5, "style": 4, "situation": "无健康证处理", "action": "告知可先面试入职再协助补办"},
    ]
    r2 = build_persona(batch2, llm=None, prev_clues=r1["clues"], prev_rules=r1["playbook_rules"])
    assert "场景：无健康证处理\n怎么做：告知可先面试入职再协助补办" in r2["playbook_md"]
    assert "场景：询问住宿\n怎么做：说明提供四人间空调宿舍" in r2["playbook_md"]
    assert r2["clues"] == []


def test_empty_reply_guard_retries_once_and_never_loops(client, monkeypatch):
    monkeypatch.setenv("LLM_BASE_URL", "http://env/v1")
    monkeypatch.setenv("LLM_MODEL", "demo-model")

    # 场景 1：调完 update_rider_profile 后返回空文本 -> 触发一次空回复提醒并保留 send_message 工具，重试后通过 send_message 成功发出
    cid1 = client.post("/api/contacts", json={"name": "空回测试一"}).json()["id"]
    client.state.store.add_message(cid1, "customer", "我在杭州上城区，有电动车")
    calls1: list[dict] = []
    replies1 = iter([
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "cp-1", "function": {"name": "update_rider_profile", "arguments": '{"updates": {"city": "杭州", "has_ebike": true}}'}}
            ],
        },
        {"role": "assistant", "content": "   "},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "sm-1",
                    "function": {
                        "name": "send_message",
                        "arguments": json.dumps(
                            {"messages": [{"text": "好的记下来了，上城这边晚班岗位正好合适", "pause": "none"}]},
                            ensure_ascii=False,
                        ),
                    },
                }
            ],
        },
    ])

    def fake_chat1(messages, tools=None, **kw):
        calls1.append({"messages": [dict(m) for m in messages], "tools": tools})
        return next(replies1)

    monkeypatch.setattr(llm, "chat", fake_chat1)
    res1 = agent_loop.run_turn(ctx_of(client, cid1), cid1, force=True)
    assert res1["ok"] is True and res1["tool_calls"] == 2
    assert [m["text"] for m in res1["messages"]] == ["好的记下来了，上城这边晚班岗位正好合适"]
    assert len(calls1) == 3
    assert calls1[2]["tools"] is not None
    assert calls1[2]["messages"][-1] == {"role": "system", "content": agent_loop.MISSING_SEND_MESSAGE_EMPTY_REMINDER}

    # 场景 2：连续两次空回复 -> 仅提醒一次后正常退出，不死循环也不抛错
    cid2 = client.post("/api/contacts", json={"name": "空回测试二"}).json()["id"]
    client.state.store.add_message(cid2, "customer", "在吗请问晚班几点")
    calls2: list[dict] = []
    replies2 = iter([
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [{"id": "w-1", "function": {"name": "search_wiki", "arguments": '{"query": "晚班"}'}}],
        },
        {"role": "assistant", "content": ""},
        {"role": "assistant", "content": ""},
    ])

    def fake_chat2(messages, tools=None, **kw):
        calls2.append({"messages": [dict(m) for m in messages], "tools": tools})
        return next(replies2)

    monkeypatch.setattr(llm, "chat", fake_chat2)
    res2 = agent_loop.run_turn(ctx_of(client, cid2), cid2, force=True)
    assert res2["ok"] is True and res2["tool_calls"] == 1 and res2["messages"] == []
    assert len(calls2) == 3
    reminder_hits = [
        m for m in calls2[2]["messages"]
        if m.get("role") == "system" and m.get("content") == agent_loop.MISSING_SEND_MESSAGE_EMPTY_REMINDER
    ]
    assert len(reminder_hits) == 1

    # 场景 3：通过 send_message(continuing=false) 发出最终回复后直接结束本轮，零额外 LLM 往返、不触发空回复提醒
    cid3 = client.post("/api/contacts", json={"name": "空回测试三"}).json()["id"]
    client.state.store.add_message(cid3, "customer", "帮我发个消息")
    calls3: list[dict] = []
    replies3 = iter([
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "s-1",
                    "function": {
                        "name": "send_message",
                        "arguments": json.dumps({"messages": [{"text": "已收到", "pause": "none"}]}),
                    },
                }
            ],
        },
    ])

    def fake_chat3(messages, tools=None, **kw):
        calls3.append({"messages": [dict(m) for m in messages], "tools": tools})
        return next(replies3)

    monkeypatch.setattr(llm, "chat", fake_chat3)
    res3 = agent_loop.run_turn(ctx_of(client, cid3), cid3, force=True)
    assert res3["ok"] is True and res3["tool_calls"] == 1
    assert [m["text"] for m in res3["messages"]] == ["已收到"]
    assert len(calls3) == 1
    assert all(m.get("content") != agent_loop.MISSING_SEND_MESSAGE_EMPTY_REMINDER for m in calls3[-1]["messages"])


def test_agent_version_packages_and_legacy_routes(client, monkeypatch):
    staff = client.state.staff
    base = "/api/agents/laozhan"
    old = client.get(base).json()
    original = staff.version_dir("laozhan", "v0")
    assets = {"examples.jsonl": '{"id":"old"}', "clues.json": "[]", "style_stats.json": "{}",
              "removed_rules.json": "[]", "playbook_rules.json": "[]"}
    for name, content in assets.items():
        (original / name).write_text(content)
    (original / "examples_vectors.json").write_text("{}")
    model = dict(provider="vllm-local", model="test-chat", temperature=1.3, embedding="siliconflow-bge-m3")
    for invalid in ({"provider": "missing"}, {"embedding": "missing"}, {"temperature": 3}, "invalid"):
        assert client.post(base + "/versions", json={"model": invalid}).status_code == 422
        assert client.put(base + "/versions/v0", json={"model": invalid}).status_code == 422
    assert client.get(base).json() == old

    events = []
    monkeypatch.setattr(client.state.store, "publish", events.append)
    v1 = client.post(base + "/versions", json={"persona": "新版人设", "playbook": "新版规则",
                                                "model": model}).json()
    assert v1["version"] == "v1" and v1["active_version"] == "v0"
    assert v1["active_model"] == old["model"] and v1["model"] == {**model, "lora": None}
    assert events[-2:] == [{"type": "agent", "agent_id": "laozhan"}, {"type": "persona", "persona_id": "laozhan"}]
    new = staff.version_dir("laozhan", "v1")
    assert {name: (new / name).read_text() for name in assets} == assets
    assert not (new / "examples_vectors.json").exists()
    assert yaml.safe_load((new / "model.yaml").read_text()) == v1["model"]
    staff.write_examples("laozhan", "v1", [{"id": "new"}])
    for url in ("/api/models/vllm-local", "/api/embeddings/siliconflow-bge-m3"):
        response = client.delete(url)
        assert response.status_code == 409 and f"{old['name']} (v1)" in response.json()["detail"]

    for ver, expected, example in (("v1", v1, "new"), ("v0", old, "old")):
        result = client.patch(base, json={"active_version": ver}).json()
        assert result["persona"] == expected["persona"] and result["playbook"] == expected["playbook"]
        assert result["model"] == expected["model"] == result["active_model"]
        selected = agent_loop.staff_of(ctx_of(client, "demo-r003"), "demo-r003")
        assert selected["model"] == expected["model"]
        assert agent_loop.target_of(ctx_of(client, "demo-r003"), selected).provider == expected["model"]["provider"]
        retrieval = []
        monkeypatch.setattr(agent_loop, "retrieve_golden_examples",
                            lambda path, query, **kw: retrieval.append((path, kw["embedding_id"])) or "")
        agent_loop.turn_context(ctx_of(client, "demo-r003"), "demo-r003", selected, query="晚班")
        assert retrieval == []
        assert json.loads(staff.examples_path("laozhan", ver).read_text())["id"] == example

    copied = client.post("/api/agents", json={"name": "夜班", "copy_from": "laozhan",
                                             "copy_from_version": "v1"}).json()
    assert copied["version"] == "v0" and copied["persona_id"] == copied["id"]
    assert copied["model"] == v1["model"] and copied["persona"] == v1["persona"]
    assert staff.read_examples(copied["id"], "v0") == [{"id": "new"}]
    client.put(f"/api/agents/{copied['id']}/versions/v0", json={"persona": "独立副本"}).raise_for_status()
    assert client.get(base + "?version=v1").json()["persona"] == "新版人设"
    result = client.post(base + "/versions", json={"from_version": "v1", "activate": True}).json()
    assert result["version"] == result["active_version"] == "v2" and result["model"] == v1["model"]
    assert client.get("/api/agents/laozhan?version=v1").json()["persona"] == "新版人设"
    assert client.get("/api/personas").status_code == 404
    assert client.delete(f"/api/personas/{copied['id']}").status_code in (404, 405)
    assert client.get(f"/api/agents/{copied['id']}").status_code == 200
    assert client.delete(f"/api/agents/{copied['id']}").json()["ok"]
    assert not (staff.dir / copied["id"]).exists()
    with pytest.raises(FileExistsError):
        staff.publish_version("laozhan", version="v1", persona_md="overwrite")
    assert client.get(base + "?version=v1").json()["persona"] == "新版人设"


@pytest.mark.parametrize("defer_db", [False, True])
def test_persona_merge_preserves_packages_and_history(tmp_path, defer_db):
    root = tmp_path / "ws"
    for pid in ("same", "old", "shared", "orphan", "collision"):
        d = root / "personas" / pid
        (d / "versions/v1").mkdir(parents=True)
        (d / "versions/v1/persona.md").write_text(pid)
        (d / "persona.yaml").write_text(f"name: Name-{pid}\ndescription: Legacy-{pid}\n")
    for aid, pid in (("same", "same"), ("new", "old"), ("a", "shared"), ("b", "shared"), ("collision", "shared")):
        d = root / "agents" / aid
        d.mkdir(parents=True)
        (d / "agent.yaml").write_text(yaml.safe_dump({"persona_id": pid, "persona_version": "v1",
                                                     "default": aid == "same", "model": {"model": aid}}))
    local = root / "agents/new/versions/v1"
    local.mkdir(parents=True)
    (local / "persona.md").write_text("employee original")
    (root / "personas/keep.txt").write_text("unknown")
    store = Store(tmp_path / "console.db")
    for pid in ("same", "old", "shared", "collision"):
        store.create_import_batch(pid, pid, "", staff_name="", file_names=[])
        run = store.create_proposal_run(pid, "v1")
        store.add_observations([{"contact_id": "c", "persona_id": pid, "kind": "style", "payload": {},
                                 "observed_at": 1, "run_id": run["id"]}])
        store.create_proposal({"persona_id": pid, "persona_version": "v1", "category": "feedback",
                               "target": "playbook_rule", "title": "t", "rationale": "r", "signature": pid,
                               "run_id": run["id"], "source_persona_ids": ["shared", "old", "collision"]})
    for pid, aid in (("same", "same"), ("shared", "b"), ("shared", None), ("shared", "former"), ("old", "new")):
        store.upsert_annotation({"contact_id": pid, "turn_key": str(aid), "message_ids": [], "sample": {},
                                 "sample_sha": "s", "agent_id": aid, "persona_id": pid, "source": "message"})

    if defer_db:
        assert Staff(root).get("collision-2", full=True)["persona"] == "collision"
        assert store.list_import_batches("old")
    migrate_personas_into_agents(root, store)
    staff = Staff(root)
    for aid in ("a", "b", "collision"):
        agent = staff.get(aid, full=True)
        assert agent["persona"] == "shared" and agent["model"]["model"] == aid
    staff.save_version("a", "v1", {"persona": "edited"})
    assert staff.get("b", full=True)["persona"] == "shared"
    assert staff.get("new", version="v1-legacy", full=True)["persona"] == "employee original"
    assert staff.get("new", full=True)["persona"] == "old"
    for aid, pid in (("orphan", "orphan"), ("collision-2", "collision")):
        agent = staff.get(aid, full=True)
        assert agent["enabled"] is agent["default"] is False and agent["active_version"] == "v1"
        assert agent["name"] == "Name-" + pid and agent["description"] == "Legacy-" + pid
        assert all(value is None for value in agent["model"].values())
    assert [f.name for f in (root / "personas").iterdir()] == ["keep.txt"]
    backup = tmp_path / "console.db.pre-persona-merge.bak"
    with sqlite3.connect(backup) as db:
        assert sorted(x[0] for x in db.execute("SELECT persona_id FROM import_batches")) == ["collision", "old", "same", "shared"]
    for table in ("import_batches", "proposal_runs", "proposals", "observations"):
        ids = [r[0] for r in store._db.execute(f"SELECT persona_id FROM {table}")]
        assert sorted(ids) == ["a", "collision-2", "new", "same"]
    assert [r[0] for r in store._db.execute("SELECT persona_id FROM annotations ORDER BY id")] == ["same", "b", "a", "a", "new"]
    assert all(json.loads(r[0]) == ["a", "new", "collision-2"] for r in store._db.execute("SELECT source_persona_ids FROM proposals"))
    before = {p: p.stat().st_mtime_ns for p in tmp_path.rglob("*") if p.is_file()}
    migrate_personas_into_agents(root, store)
    assert before == {p: p.stat().st_mtime_ns for p in tmp_path.rglob("*") if p.is_file()}


def test_rows_to_history_merges_adjacent_bubbles_with_sep(client):
    rows = [
        {"role": "customer", "kind": "text", "text": "在吗", "meta": {}},
        {"role": "customer", "kind": "text", "text": "押金怎么算", "meta": {}},
        {"role": "agent", "kind": "text", "text": "a", "meta": {}},
        {"role": "system", "kind": "event", "text": "search_wiki：ok", "meta": {"event": "tool"}},
        {"role": "agent", "kind": "text", "text": "b", "meta": {}},
        {"role": "customer", "kind": "text", "text": "那租车清单发下", "meta": {}},
        {"role": "agent", "kind": "text", "text": "清单：\n1. 身份证\n2. 电动车", "meta": {}},
        {"role": "human", "kind": "text", "text": "今天来免押金", "meta": {}},
        {"role": "system", "kind": "event", "text": "已转人工", "meta": {"event": "handoff"}},
        {"role": "system", "kind": "event", "text": "班长接手", "meta": {"event": "handoff"}},
        {"role": "human", "kind": "text", "text": "我这边继续跟进", "meta": {}},
    ]
    assert agent_loop._rows_to_history(rows) == [
        {"role": "user", "content": "在吗<sep>押金怎么算"},
        {"role": "assistant", "content": "a<sep>b"},
        {"role": "user", "content": "那租车清单发下"},
        {"role": "assistant", "content": "清单：\n1. 身份证\n2. 电动车<sep>【同事已发】今天来免押金"},
        {"role": "system", "content": "（系统记录：已转人工）"},
        {"role": "system", "content": "（系统记录：班长接手）"},
        {"role": "assistant", "content": "【同事已发】我这边继续跟进"},
    ]

    # 端到端验证：reply_delivery 按 <sep> 拆多条入库后，history 还原为 <sep> 分隔并保留气泡内换行
    cid = client.post("/api/contacts", json={"name": "多气泡历史测试"}).json()["id"]
    ctx = ctx_of(client, cid)
    ctx.store.add_message(cid, "customer", "请问带什么材料")
    agent_loop.deliver_text(ctx.channel_for(cid), cid, "带身份证就行<sep>清单：\n1. 身份证\n2. 手机")
    assert agent_loop.history(ctx, cid) == [
        {"role": "user", "content": "请问带什么材料"},
        {"role": "assistant", "content": "带身份证就行<sep>清单：\n1. 身份证\n2. 手机"},
    ]


def test_draft_excludes_internal_bubbles(client):
    cid = "demo-r001"
    args = {"messages": [{"text": "已暂存"}, {"text": "你想去哪个站点？", "pause": "brief"}]}
    call = {"id": "draft", "function": {"name": "send_message", "arguments": json.dumps(args)}}
    staged = []
    agent_loop._exec_tool_calls(ctx_of(client, cid), cid, [call], {"send_message"}, False, set(),
                                stage_writes=True, staged_messages=staged)
    assert staged == ["你想去哪个站点？"]


def test_blank_create_delete_no_revive_and_active_version_proposing(client, monkeypatch):
    from core import proposing
    from core.agent_registry import migrate_personas_into_agents

    # 1.8：显式传空字符串 persona="" 必须保持空白，不能回退默认人设
    blank = client.post("/api/agents", json={"name": "空白员工", "persona": "", "playbook": ""}).json()
    assert blank["persona"] == "" and blank["playbook"] == ""
    aid = blank["id"]

    # B1：新建未上线草稿版 v1 后，自动/默认提议与历史导入仍以线上 active_version (v0) 为底稿
    draft = client.post(f"/api/agents/{aid}/versions", json={"from_version": "v0", "persona": "草稿版", "activate": False}).json()
    assert draft["version"] == "v1" and draft["active_version"] == "v0"

    run, _ = proposing.start_proposal_run(
        client.state.store, client.state.ws, aid, trigger="auto", llm_fn=lambda msgs: "{}",
    )
    assert run["base_version"] == "v0"
    proposing.execute_proposal_run(client.state.store, client.state.ws, run["id"], llm_fn=lambda msgs: "{}")

    csv_body = "role,text,time\ncustomer,请问怎么入职,2026-11-29 10:00:00\nstaff,带身份证来站点就行,2026-11-29 10:01:00\n"
    imp = client.post(
        f"/api/agents/{aid}/imports",
        files={"files": ("demo.csv", csv_body.encode("utf-8"), "text/csv")},
    )
    assert imp.status_code == 201
    rows = client.state.store._db.execute(
        "SELECT persona_version FROM annotations WHERE persona_id=?", (aid,),
    ).fetchall()
    assert rows and all(r["persona_version"] == "v0" for r in rows)

    # B4：接受与撤回员工提议同时广播 agent 与 persona SSE 事件
    prop = client.state.store.create_proposal({
        "run_id": run["id"],
        "persona_id": aid,
        "persona_version": "v0",
        "category": "feedback",
        "target": "persona_style",
        "title": "说话简短直接",
        "rationale": "测试事件",
        "signature": f"style-test-{aid}",
        "after_text": "说话简短直接",
        "payload": {"habit": "说话简短直接"},
    })
    events: list[dict] = []
    orig_publish = client.state.store.publish
    monkeypatch.setattr(client.state.store, "publish", lambda ev: (events.append(ev), orig_publish(ev))[1])

    proposing.accept_proposal(client.state.store, client.state.ws, prop["id"])
    assert any(e.get("type") == "agent" and e.get("agent_id") == aid for e in events)
    assert any(e.get("type") == "persona" and e.get("persona_id") == aid for e in events)

    events.clear()
    proposing.revert_proposal(client.state.store, client.state.ws, prop["id"])
    assert any(e.get("type") == "agent" and e.get("agent_id") == aid for e in events)
    assert any(e.get("type") == "persona" and e.get("persona_id") == aid for e in events)

    # B3：删除员工后再次迁移不会复活
    assert client.delete(f"/api/agents/{aid}").status_code == 200
    migrate_personas_into_agents(client.state.ws.root, client.state.store)
    assert client.get(f"/api/agents/{aid}").status_code == 404


def test_orphans_keep_root_defaults_and_existing_models(tmp_path):
    orphan = tmp_path / "personas/orphan/versions/v0"
    orphan.mkdir(parents=True)
    (orphan / "model.yaml").write_text("model: custom\n")
    (tmp_path / "persona.md").write_text("root persona")
    (tmp_path / "playbook.md").write_text("root rules")
    staff = Staff(tmp_path)
    default = staff.default(full=True)
    assert (default["persona"], default["playbook"]) == ("root persona", "root rules")
    assert staff.version_model("orphan", "v0")["model"] == "custom"
    snap = tmp_path / ".migrations/pre-persona-merge"
    assert (snap / "personas/orphan/versions/v0/model.yaml").read_text() == "model: custom\n"
    assert not (snap / "agents").exists()
    # Resume a journal after its version was copied and customized.
    from core.agent_registry import _merge_employee
    shutil.copytree(snap / "personas", tmp_path / "personas")
    staff.save_version("orphan", "v0", {"model": {"model": "customized"}})
    _merge_employee(tmp_path, dict(aid="orphan", pid="orphan", raw={}, incoming=["v0"], renames={}, flat=[]))
    assert staff.version_model("orphan", "v0")["model"] == "customized"


def test_persona_history_migrates_each_database(tmp_path):
    root = tmp_path / "workspace"
    d = root / "agents/employee"
    d.mkdir(parents=True)
    (d / "agent.yaml").write_text("persona_id: old\n")
    workspace = Workspace(root)
    for name in ("test.db", "console.db"):
        store = Store(tmp_path / name)
        store.create_import_batch("history", "old", "", staff_name="", file_names=[])
        workspace.staff_registry(store)
        assert store.list_import_batches("employee")
        assert store._db.execute("SELECT name FROM schema_migrations").fetchone()[0] == "persona_merge_v1"
        with sqlite3.connect(tmp_path / (name + ".pre-persona-merge.bak")) as backup:
            assert backup.execute("SELECT persona_id FROM import_batches").fetchone()[0] == "old"


def test_legacy_persona_routes_removed_and_annotation_and_proposal_guards(tmp_path, monkeypatch):
    from core import annotations, proposing

    for aid, pid in (("alpha", "collision"), ("collision", "shared"), ("beta", "shared")):
        d = tmp_path / "workspace/agents" / aid
        d.mkdir(parents=True)
        (d / "agent.yaml").write_text(f"persona_id: {pid}\nname: Name-{aid}\n")
    c = make_client(tmp_path, monkeypatch, workspace=False)
    try:
        assert c.get("/api/personas").status_code == 404
        assert c.get("/api/personas/collision").status_code == 404
        assert c.put("/api/personas/collision/versions/v0", json={"playbook": "rule"}).status_code in (404, 405)
        assert "legacy_persona_ids" not in c.get("/api/agents/alpha").json()

        # Re-editing a migrated historical annotation keeps its migrated persona_id instead of reverting to departed agent C.
        store = c.state.store
        store.ensure_conversation("c-hist", "web")
        msg = store.add_message("c-hist", "agent", "原回复", "text", {
            "turn_id": "t-hist", "agent_id": "departed", "persona_id": "shared", "persona_version": "v0",
        })
        store.upsert_annotation({
            "contact_id": "c-hist", "turn_key": "t-hist", "message_ids": [msg["id"]],
            "source": "comment", "edits": [], "comment": "初版批注", "tool_feedback": [],
            "has_rewrite": False, "dpo_eligible": False, "ineligible_reason": "comment_only",
            "sample": {"messages": [], "chosen": "", "rejected": "原回复"}, "sample_sha": "sha-1",
            "agent_id": "departed", "persona_id": "beta", "persona_version": "v0",
        })
        updated = annotations.save_annotation(
            store, c.state.ws, "c-hist", msg["id"], edits=[], comment="补充批注",
        )
        assert updated["persona_id"] == "beta"

        # Proposal accept / revert passes expected_revision so concurrent manual save is never overwritten.
        run = store.create_proposal_run("alpha", "v0")
        prop = store.create_proposal({
            "run_id": run["id"], "persona_id": "alpha", "persona_version": "v0",
            "category": "feedback", "target": "persona_style", "title": "精简语气",
            "rationale": "多次标注建议精简",
            "signature": "sig-style-rev", "payload": {"habit": "回复简洁直接"},
            "source_annotation_ids": [], "source_contact_ids": [], "evidence": [],
        })
        real_save = Staff.save_version
        injected = {"done": False}

        def save_with_concurrent_edit(self, aid, ver, fields):
            if not injected["done"] and fields.get("expected_revision"):
                injected["done"] = True
                real_save(self, aid, ver, {"persona": "并发人工保存内容"})
            return real_save(self, aid, ver, fields)

        monkeypatch.setattr(Staff, "save_version", save_with_concurrent_edit)
        with pytest.raises(proposing.ProposalConflictError):
            proposing.accept_proposal(store, c.state.ws, prop["id"])
        assert c.get("/api/agents/alpha").json()["persona"] == "并发人工保存内容"
    finally:
        c.__exit__(None, None, None)


def test_agent_revision_compare_and_swap(client):
    base = "/api/agents/laozhan"
    before = client.get(base).json()
    for method, path, field, token, expected in (
        ("put", base + "/versions/v0", "persona", "version_revision", "expected_revision"),
        ("patch", base, "name", "settings_revision", "expected_settings_revision"),
    ):
        winner = client.request(method, path, json={field: "first", expected: before[token]}).json()
        assert len(winner[token]) == 16 and winner[token] != before[token]
        loser = client.request(method, path, json={field: "second", expected: before[token]})
        assert loser.status_code == 409
        detail = loser.json()["detail"]
        assert (detail["code"], detail["revision"]) == ("REVISION_CONFLICT", winner[token])
        assert client.get(base).json()[field] == "first"


def test_create_replay_preserves_rollback(client):
    body = {"name": "one", "client_request_id": "request"}
    first = client.post("/api/agents", json=body).json()
    assert client.post("/api/agents", json=body).json()["id"] == first["id"]
    base = "/api/agents/" + first["id"]
    version = {"client_request_id": "request", "activate": True}
    assert client.post(base + "/versions", json=version).json()["active_version"] == "v1"
    client.patch(base, json={"active_version": "v0"}).raise_for_status()
    replay = client.post(base + "/versions", json=version).json()
    assert (replay["version"], replay["active_version"], replay["versions"]) == ("v1", "v0", ["v0", "v1"])


def test_agent_examples_crud(client):
    base = "/api/agents/laozhan/examples"
    initial = client.get(base).json()
    assert initial["version"] == "v0"
    before_total = initial["total"]
    assert before_total == len(initial["items"])

    created = client.post(base, json={
        "situation": "询问薪资",
        "customer": "一个月大概多少钱？",
        "comparison": "你好，我们的薪资非常有竞争力。",
        "staff": "看你每天跑多少单\n一般熟手六七千很稳",
    })
    assert created.status_code == 201
    item = created.json()["item"]
    assert item["situation"] == "询问薪资"
    assert item["is_contrastive"] is True
    assert item["comparison"] == ["你好，我们的薪资非常有竞争力。"]
    assert item["staff"] == ["看你每天跑多少单", "一般熟手六七千很稳"]

    listed = client.get(base).json()
    assert listed["total"] == before_total + 1
    assert listed["items"][0]["id"] == item["id"]

    deleted = client.delete(f"{base}/{item['id']}")
    assert deleted.status_code == 200
    assert deleted.json()["total"] == before_total
    assert client.get(base).json()["total"] == before_total
def test_playbook_rule_identity_survives_edits_and_copy(tmp_path):
    from core.agent_registry import Staff

    staff = Staff(tmp_path)
    staff.create({"id": "demo", "name": "demo", "playbook": "场景：已到站\n怎么做：进来"})
    original = staff.get("demo", full=True)["playbook"]
    marker = original.splitlines()[0]
    assert marker.startswith("[rule-")
    edited = original.replace("进来", "直接进来就行")
    duplicate = original.replace("已到站", "在路上")
    staff.save_version("demo", "v0", {"playbook": edited + "\n\n" + duplicate})
    saved = staff.get("demo", full=True)["playbook"]
    assert saved.startswith(edited) and saved.count(marker) == 1
    assert saved.count("[rule-") == 2
    assert staff.new_version("demo", from_version="v0")["playbook"] == saved
