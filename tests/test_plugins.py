import base64
import hashlib
import io
import json
import os
import stat
import sys
from email import policy
from email.parser import BytesParser
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest
import yaml
from fastapi.testclient import TestClient

from core import oauth
from core.agent_loop import tools_for
from core.server import create_app
from core.tools import ToolContext

ECHO_SERVER = Path(__file__).resolve().parent / "fixtures" / "echo_mcp.py"
START = "2026-12-03T09:00:00+08:00"
END = "2026-12-03T12:00:00+08:00"


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    monkeypatch.setenv("PCA_DEMO_PRESET", "rider")
    monkeypatch.setenv("PCA_WORKSPACE", str(tmp_path / "workspace"))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "data" / "console.db"))
    for name in ("PCA_SECRETS", "PCA_OAUTH_REDIRECT_URI", "AMAP_KEY"):
        monkeypatch.delenv(name, raising=False)
    return tmp_path


@pytest.fixture
def client(workspace):
    app = create_app()
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        client.state = app.state.pca
        yield client


def plugins(client):
    response = client.get("/api/plugins")
    assert response.status_code == 200
    return {item["id"]: item for item in response.json()}


def tool_names(client):
    return {tool["function"]["name"] for tool in client.get("/api/tools").json()}


def run_tool(client, name, **arguments):
    response = client.post(f"/api/tools/{name}", json={"arguments": arguments})
    assert response.status_code == 200
    return response.json()


def test_example_plugins_and_visibility(client, workspace):
    catalog = plugins(client)
    assert set(catalog) == {
        "knowledge", "tables", "riders", "customers", "messaging", "handoff", "amap", "google-calendar", "gmail", "outlook",
        "feishu", "dingtalk", "wecom", "web-channel", "qq-channel", "wechat-channel",
    }
    assert catalog["tables"]["name"] == "多维表格"
    assert catalog["tables"]["category"] == "knowledge"
    assert {t["name"] for t in catalog["tables"]["tools"]} == {"query_wiki_table", "upsert_wiki_table_row"}
    assert {p: catalog[p]["status"] for p in ("google-calendar", "gmail", "outlook", "feishu", "dingtalk", "wechat-channel", "wecom")} == {
        p: "needs_auth" for p in ("google-calendar", "gmail", "outlook", "feishu", "dingtalk", "wechat-channel", "wecom")
    }
    assert len(tool_names(client)) == 12
    assert catalog["knowledge"]["tools"][0].keys() == {"name", "description", "writes", "parameters", "available"}
    for pid, count in (("google-calendar", 3), ("outlook", 4), ("gmail", 2)):
        declared = catalog[pid]["tools"]
        assert len(declared) == count and all(not tool["available"] for tool in declared)
        assert {tool["name"] for tool in declared}.isdisjoint(tool_names(client))
    assert {t["name"] for t in catalog["riders"]["tools"]} == {
        "get_rider_profile", "update_rider_profile", "schedule_interview",
    }
    assert {t["name"] for t in catalog["messaging"]["tools"]} == {
        "send_message", "send_file", "send_map_location", "search_chat_history",
    }
    assert catalog["web-channel"]["status"] == "enabled"
    assert catalog["qq-channel"]["status"] == "disabled"
    assert all("开发中" in catalog[p]["description"] for p in ("qq-channel", "wecom"))
    assert "开发中" not in catalog["feishu"]["description"]
    assert "开发中" not in catalog["dingtalk"]["description"]
    assert "开发中" not in catalog["wechat-channel"]["description"]
    assert set(f["name"] for f in catalog["feishu"]["config_schema"]) == {
        "app_id", "app_secret", "connection_mode", "cli_profile", "cli_bin", "domain", "encrypt_key", "verification_token",
    }
    assert set(f["name"] for f in catalog["dingtalk"]["config_schema"]) == {
        "client_id", "client_secret", "robot_code", "connection_mode",
    }
    assert {
        "base_url", "api_token", "novnc_url", "allow_groups", "history_overlap_sec", "poll_interval_sec",
    } <= set(f["name"] for f in catalog["wechat-channel"]["config_schema"])
    assert set(f["name"] for f in catalog["wecom"]["config_schema"]) == {"corp_id", "secret", "agent_id"}
    web = client.post("/api/plugins/web-channel/disable")
    assert web.status_code == 409 and "不能停用" in web.json()["detail"]
    assert client.delete("/api/plugins/riders").status_code == 409
    assert client.post("/api/plugins/missing/enable").status_code == 404

    before = {"tools": ["search_wiki", "search_chat_history"]}
    ctx = ToolContext(client.state.ws, client.state.store, plugins=client.state.plugins)
    assert {t["function"]["name"] for t in tools_for(ctx, before)} == set(before["tools"]) | {"read_skill"}
    events = []
    client.state.store.subscribe(events.append)
    assert client.post("/api/plugins/knowledge/disable").json() == {"ok": True}
    assert plugins(client)["knowledge"]["tools"] == []
    assert "search_wiki" not in tool_names(client)
    assert not run_tool(client, "search_wiki", query="骑手")["ok"]
    assert {t["function"]["name"] for t in tools_for(ctx, before)} == {"search_chat_history", "read_skill"}
    assert {t["function"]["name"] for t in tools_for(ctx, {})} == tool_names(client) | {"read_skill"}

    with TestClient(create_app(), client=("127.0.0.1", 50000)) as restarted:
        assert "search_wiki" not in tool_names(restarted)
    assert yaml.safe_load((workspace / "workspace" / "plugins.yaml").read_text())["plugins"]["knowledge"] == {
        "enabled": False,
    }
    assert client.post("/api/plugins/knowledge/enable").json() == {"ok": True}
    assert run_tool(client, "search_wiki", query="骑手")["ok"]
    assert [(e["type"], e["id"]) for e in events] == [("plugin", "knowledge")] * 2

    # 多维表格作为独立插件，停用/启用与知识库解耦
    assert client.post("/api/plugins/tables/disable").json() == {"ok": True}
    assert plugins(client)["tables"]["status"] == "disabled"
    assert {"query_wiki_table", "upsert_wiki_table_row"}.isdisjoint(tool_names(client))
    assert "search_wiki" in tool_names(client)
    assert not run_tool(client, "query_wiki_table")["ok"]
    assert client.post("/api/plugins/tables/enable").json() == {"ok": True}
    assert {"query_wiki_table", "upsert_wiki_table_row"} <= tool_names(client)
    assert run_tool(client, "query_wiki_table")["ok"]


def test_shared_secrets_and_amap_config(client, workspace, monkeypatch):
    path = workspace / "data" / "secrets.json"
    client.state.models.set_key("example", "model-key")
    url = "/api/plugins/amap/config"
    assert client.patch(url, json={"config": {"api_key": "first"}}).status_code == 200
    client.state.models.set_key("example", "other-model-key")
    assert client.patch(url, json={"config": {"api_key": "***"}}).status_code == 200
    assert plugins(client)["amap"]["config"] == {"api_key": "***"}
    assert plugins(client)["amap"]["status"] == "enabled"
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert json.loads(path.read_text()) == {
        "models": {"example": "other-model-key"},
        "plugins": {"amap": {"config": {"api_key": "first"}}},
    }
    assert "first" not in (workspace / "workspace" / "plugins.yaml").read_text()

    from plugins.amap import amap_query

    seen = []

    def high_de(url, **kwargs):
        seen.append(parse_qs(urlsplit(url).query)["key"][0])
        return io.BytesIO(b'{"status":"1","geocodes":[]}')

    with monkeypatch.context() as m:
        m.setattr(amap_query.urllib.request, "urlopen", high_de)
        m.setenv("AMAP_KEY", "fallback")
        assert run_tool(client, "amap_query", action="geocode", address="杭州")["ok"]
        assert client.patch(url, json={"config": {"api_key": ""}}).status_code == 200
        assert run_tool(client, "amap_query", action="geocode", address="杭州")["ok"]
    assert seen == ["first", "fallback"]
    assert plugins(client)["amap"]["config"]["api_key"] is None

    for pid, config, secret_field in (
        ("feishu", {"app_id": "test-app", "app_secret": "sample-feishu-secret"}, "app_secret"),
        ("wecom", {"corp_id": "test-corp", "secret": "sample-wecom-secret", "agent_id": "123"}, "secret"),
    ):
        assert client.patch(f"/api/plugins/{pid}/config", json={"config": config}).status_code == 200
        saved_cfg = plugins(client)[pid]["config"]
        for k, v in config.items():
            assert saved_cfg[k] == ("***" if k == secret_field else v)
        assert plugins(client)[pid]["status"] == "disabled"
        assert config[secret_field] not in (workspace / "workspace" / "plugins.yaml").read_text()


class FakeProvider:
    def __init__(self):
        self.calls = []
        self.expire_grant = False

    def __call__(self, request, *, timeout):
        assert timeout > 0
        url = urlsplit(request.full_url)
        content_type = request.get_header("Content-type")
        data = None
        if request.data:
            data = json.loads(request.data) if content_type == "application/json" else parse_qs(request.data.decode())
        self.calls.append((request.get_method(), url, request.get_header("Authorization"), data))
        if url.path.endswith("/token"):
            if data["grant_type"] == ["refresh_token"]:
                result = {"access_token": "refreshed-access"}
            else:
                result = {"access_token": "original-access", "refresh_token": "original-refresh",
                          "expires_in": 0 if self.expire_grant else 3600}
        elif url.path.endswith("/userinfo"):
            result = {"email": "google@example.test"}
        elif url.path == "/v1.0/me":
            result = {"userPrincipalName": "outlook@example.test"}
        elif url.path.endswith("/freeBusy"):
            result = {"calendars": {"primary": {"busy": [
                {"start": "2026-12-03T02:00:00Z", "end": "2026-12-03T03:00:00Z"},
                {"start": "2026-12-03T02:30:00Z", "end": "2026-12-03T03:30:00Z"},
            ]}}}
        elif url.path == "/gmail/v1/users/me/messages":
            result = {"messages": [{"id": "message-id"}]}
        elif url.path.endswith("/message-id"):
            result = {"id": "message-id", "payload": {"headers": [{"name": "Subject", "value": "面试"}]}}
        elif url.path.endswith("/sendMail"):
            return io.BytesIO(b"")
        else:
            result = {"id": "provider-result"}
        return io.BytesIO(json.dumps(result).encode())


@pytest.fixture
def provider(monkeypatch):
    fake = FakeProvider()
    monkeypatch.setattr(oauth, "urlopen", fake)
    return fake


def authorize(client, pid):
    assert client.patch(f"/api/plugins/{pid}/config", json={"config": {
        "client_id": f"{pid}-id", "client_secret": f"{pid}-secret",
    }}).status_code == 200
    auth = client.post(f"/api/plugins/{pid}/connect")
    assert auth.status_code == 200
    url = urlsplit(auth.json()["auth_url"])
    query = parse_qs(url.query)
    response = client.get("/api/plugins/oauth/callback", params={"state": query["state"][0], "code": "code"})
    assert response.status_code == 200 and "已连接，可以关闭此页" in response.text
    return url, query


@pytest.mark.parametrize(("pid", "host", "scope", "account"), [
    ("google-calendar", "accounts.google.com", "https://www.googleapis.com/auth/calendar.events", "google@example.test"),
    ("gmail", "accounts.google.com", "https://www.googleapis.com/auth/gmail.send", "google@example.test"),
    ("outlook", "login.microsoftonline.com", "Calendars.ReadWrite", "outlook@example.test"),
])
def test_oauth_pkce_callback_and_disconnect(client, workspace, provider, pid, host, scope, account):
    response = client.post(f"/api/plugins/{pid}/connect")
    assert response.status_code == 400 and "填写 Client ID 和 Client Secret" in response.json()["detail"]
    events = []
    client.state.store.subscribe(events.append)
    url, query = authorize(client, pid)
    assert url.hostname == host
    assert query["response_type"] == ["code"] and query["code_challenge_method"] == ["S256"]
    assert query["client_id"] == [f"{pid}-id"] and "client_secret" not in query
    assert query["redirect_uri"] == ["http://testserver/api/plugins/oauth/callback"]
    assert scope in query["scope"][0].split()
    if host == "accounts.google.com":
        assert query["access_type"] == ["offline"] and query["prompt"] == ["consent"]
    else:
        assert "offline_access" in query["scope"][0].split()

    method, url, auth, data = provider.calls[0]
    assert method == "POST" and url.path.endswith("/token")
    assert data["grant_type"] == ["authorization_code"] and data["code"] == ["code"]
    assert data["redirect_uri"] == query["redirect_uri"]
    assert data["client_id"] == query["client_id"]
    assert data["client_secret"] == [f"{pid}-secret"]
    digest = hashlib.sha256(data["code_verifier"][0].encode()).digest()
    assert query["code_challenge"] == [base64.urlsafe_b64encode(digest).decode().rstrip("=")]
    assert provider.calls[1][2] == "Bearer original-access"

    plugin = plugins(client)[pid]
    assert plugin["status"] == "enabled" and plugin["account"] == account
    assert plugin["config"] == {"client_id": "***", "client_secret": "***"}
    assert {t["name"] for t in plugin["tools"]} <= tool_names(client)
    assert {"type": "plugin", "id": pid}.items() <= events[-1].items()
    stored = json.loads((workspace / "data" / "secrets.json").read_text())
    assert stored["plugins"][pid]["token"]["refresh_token"] == "original-refresh"
    state = (workspace / "workspace" / "plugins.yaml").read_text()
    assert account in state and "original-access" not in state and f"{pid}-secret" not in state

    assert client.get("/api/plugins/oauth/callback", params={"state": query["state"][0], "code": "code"}).status_code == 400
    assert len(provider.calls) == 2
    assert client.post(f"/api/plugins/{pid}/disable").status_code == 200
    assert plugins(client)[pid]["status"] == "disabled"
    assert client.post(f"/api/plugins/{pid}/enable").status_code == 200
    assert plugins(client)[pid]["status"] == "enabled"
    assert client.post(f"/api/plugins/{pid}/disconnect").status_code == 200
    assert plugins(client)[pid]["status"] == "needs_auth" and "account" not in plugins(client)[pid]
    assert not ({t["name"] for t in plugin["tools"]} & tool_names(client))


def test_google_calendar_requests_refresh_and_free_slots(client, workspace, provider):
    provider.expire_grant = True
    authorize(client, "google-calendar")
    assert run_tool(client, "google_calendar_list_events", start=START, end=END)["ok"]
    refresh, listing = provider.calls[-2:]
    assert refresh[3]["grant_type"] == ["refresh_token"]
    assert refresh[3]["refresh_token"] == ["original-refresh"]
    method, url, auth, data = listing
    assert (method, url.path, auth) == ("GET", "/calendar/v3/calendars/primary/events", "Bearer refreshed-access")
    assert parse_qs(url.query)["timeMin"] == ["2026-12-03T01:00:00+00:00"]
    assert run_tool(client, "google_calendar_create_event", start=START, end=END, title="面试")["ok"]
    assert provider.calls[-1][0] == "POST" and provider.calls[-1][3]["summary"] == "面试"

    result = run_tool(client, "google_calendar_find_free_slots", start=START, end=END)
    assert result == {"ok": True, "result": {"slots": [
        {"start": "2026-12-03T01:00:00+00:00", "end": "2026-12-03T02:00:00+00:00"},
        {"start": "2026-12-03T03:30:00+00:00", "end": "2026-12-03T04:00:00+00:00"},
    ]}}
    assert provider.calls[-1][1].path == "/calendar/v3/freeBusy"
    assert provider.calls[-1][3]["items"] == [{"id": "primary"}]
    assert len([c for c in provider.calls if c[1].path.endswith("/token")]) == 2
    token = json.loads((workspace / "data" / "secrets.json").read_text())["plugins"]["google-calendar"]["token"]
    assert token["access_token"] == "refreshed-access" and token["refresh_token"] == "original-refresh"


def test_gmail_and_outlook_requests(client, provider):
    authorize(client, "gmail")
    authorize(client, "outlook")
    assert run_tool(client, "gmail_list_messages", query="is:unread", limit=5)["result"]["messages"][0]["subject"] == "面试"
    assert parse_qs(provider.calls[-2][1].query) == {"maxResults": ["5"], "q": ["is:unread"]}
    assert parse_qs(provider.calls[-1][1].query)["format"] == ["metadata"]
    assert run_tool(client, "gmail_send_mail", to="rider@example.test", subject="面试安排", body="你好")["ok"]
    method, url, auth, payload = provider.calls[-1]
    assert (method, url.path, auth) == ("POST", "/gmail/v1/users/me/messages/send", "Bearer original-access")
    mime = BytesParser(policy=policy.default).parsebytes(base64.urlsafe_b64decode(payload["raw"]))
    assert str(mime["From"]) == "google@example.test" and str(mime["To"]) == "rider@example.test"
    assert str(mime["Subject"]) == "面试安排" and mime.get_content().strip() == "你好"

    assert run_tool(client, "outlook_list_messages", query="安排")["ok"]
    assert provider.calls[-1][1].path == "/v1.0/me/messages"
    assert parse_qs(provider.calls[-1][1].query)["$search"] == ['"安排"']
    assert run_tool(client, "outlook_send_mail", to="rider@example.test", subject="面试", body="您好") == {
        "ok": True, "result": {"accepted": True},
    }
    method, url, auth, payload = provider.calls[-1]
    assert (method, url.path, auth) == ("POST", "/v1.0/me/sendMail", "Bearer original-access")
    assert payload["message"]["toRecipients"] == [{"emailAddress": {"address": "rider@example.test"}}]

    assert run_tool(client, "outlook_list_events", start=START, end=END)["ok"]
    assert provider.calls[-1][1].path == "/v1.0/me/calendarView"
    assert parse_qs(provider.calls[-1][1].query)["endDateTime"] == ["2026-12-03T04:00:00+00:00"]
    assert run_tool(client, "outlook_create_event", start=START, end=END, title="面试")["ok"]
    method, url, _, payload = provider.calls[-1]
    assert (method, url.path) == ("POST", "/v1.0/me/events")
    assert payload["start"] == {"dateTime": "2026-12-03T01:00:00", "timeZone": "UTC"}


def test_mcp_stdio_lifecycle_and_persistence(client, workspace):
    response = client.post("/api/plugins/mcp", json={
        "name": "Echo", "transport": "stdio", "command": sys.executable, "args": [str(ECHO_SERVER)],
        "env": {"ECHO_PREFIX": "private-prefix:"},
    })
    assert response.status_code == 200
    plugin = response.json()
    pid = plugin["id"]
    name = f"mcp_{pid}__echo"
    assert plugin["status"] == "enabled" and plugin["config"]["env"] == "***"
    assert [(tool["name"], tool["writes"]) for tool in plugin["tools"]] == [(name, False)]
    assert name in tool_names(client)
    first = run_tool(client, name, message="你好")["result"]["structuredContent"]
    assert first["echo"] == "private-prefix:你好" and first["calls"] == 1
    assert run_tool(client, name, message="再见")["result"]["structuredContent"]["calls"] == 2

    state = (workspace / "workspace" / "plugins.yaml").read_text()
    assert str(ECHO_SERVER) in state and "private-prefix:" not in state
    assert client.post(f"/api/plugins/{pid}/disable").status_code == 200
    with pytest.raises(ProcessLookupError):
        os.kill(first["pid"], 0)
    assert name not in tool_names(client) and not run_tool(client, name, message="无会话")["ok"]
    with TestClient(create_app(), client=("127.0.0.1", 50000)) as restarted:
        assert plugins(restarted)[pid]["status"] == "disabled"
        assert restarted.post(f"/api/plugins/{pid}/enable").status_code == 200
        second = run_tool(restarted, name, message="重连")["result"]["structuredContent"]
        assert second["calls"] == 1
        assert restarted.patch(f"/api/plugins/{pid}/config", json={
            "config": {"name": "Echo Renamed", "env": {"ECHO_PREFIX": "updated:"}},
        }).status_code == 200
        assert plugins(restarted)[pid]["name"] == "Echo Renamed"
        third = run_tool(restarted, name, message="测试")["result"]["structuredContent"]
        assert third["echo"] == "updated:测试" and third["calls"] == 1
        assert restarted.delete(f"/api/plugins/{pid}").status_code == 200
        with pytest.raises(ProcessLookupError):
            os.kill(third["pid"], 0)
        assert pid not in plugins(restarted) and name not in tool_names(restarted)
    assert pid not in json.loads((workspace / "data" / "secrets.json").read_text())["plugins"]


def test_mcp_connection_failure_does_not_break_console(client):
    assert client.post("/api/plugins/mcp", json={"name": "Broken", "transport": "http", "url": "invalid"}).status_code == 400
    response = client.post("/api/plugins/mcp", json={
        "name": "Broken", "transport": "stdio", "command": "/no-mcp-python-or-binary",
    })
    assert response.status_code == 200
    plugin = response.json()
    assert plugin["status"] == "error" and plugin["error"] and plugin["tools"] == []
    assert plugins(client)[plugin["id"]]["status"] == "error"
    assert client.get("/api/health").status_code == 200
    assert run_tool(client, "search_wiki", query="骑手")["ok"]
    with TestClient(create_app(), client=("127.0.0.1", 50000)) as restarted:
        assert plugins(restarted)[plugin["id"]]["status"] == "error"
