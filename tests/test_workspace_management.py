from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
from pathlib import Path
import re

import pytest
import yaml
from fastapi.testclient import TestClient

from core import agent_loop, dreaming, workspace_files
from core.channels_adapter import InboundEvent
from core.prompt.context_compaction import build_compaction_messages
from core.prompt.system_prompt import render_agent_instruction
from core.server import create_app, init_workspace
from core.tools import ToolContext
from core.workspace import coerce, parse_doc
from core.workspace_config import config


@pytest.fixture()
def root(tmp_path, monkeypatch):
    root = tmp_path / "workspace"
    monkeypatch.setenv("PCA_WORKSPACE", str(root))
    for key in ("PCA_DB", "PCA_SECRETS", "PCA_WORKSPACE_NAME", "PCA_DEMO_PRESET"):
        monkeypatch.delenv(key, raising=False)
    return root


@contextmanager
def server():
    with TestClient(create_app(), client=("127.0.0.1", 50000)) as client:
        client.state = client.app.state.pca
        yield client


def ok(response):
    assert response.status_code == 200, response.text
    return response.json()


def problem(response, status, code):
    assert response.status_code == status, response.text
    error = response.json()
    assert error["code"] == code and isinstance(error["detail"], str)
    return error["data"]


def field(c, spec, request_id=None):
    revision = ok(c.get("/api/client-schema"))["revision"]
    return ok(c.post("/api/client-schema/fields", json=dict(revision=revision, field=spec, request_id=request_id)))


def change(c, key, changes, **extra):
    revision = ok(c.get("/api/client-schema"))["revision"]
    return c.patch("/api/client-schema/fields/" + key, json=dict(revision=revision, changes=changes, **extra))


@pytest.mark.parametrize("broken", ["preset: [", "[]", "preset: invalid", "preset: general\nname: []"])
def test_invalid_config_precedes_startup_writes(root, broken):
    root.mkdir()
    cfg = root / "workspace.yaml"
    cfg.write_text(broken)
    with pytest.raises((ValueError, yaml.YAMLError)), server():
        pass
    assert list(root.iterdir()) == [cfg] and cfg.read_text() == broken


@pytest.mark.parametrize(
    "marker",
    [
        "clients/_schema.yaml",
        "clients/a.md",
        "wiki/sub/a.md",
        "skills/a/SKILL.md",
        "agents.yaml",
        "personas/",
        "boss_memory.md",
        "files/a",
    ],
)
def test_legacy_detection_only_writes_identity(root, marker):
    path = root / marker
    path.parent.mkdir(parents=True)
    if marker.endswith("/"):
        path.mkdir()
    else:
        path.write_text("existing")
    before = set(root.rglob("*"))
    init_workspace()
    assert set(root.rglob("*")) - before == {root / "workspace.yaml"}
    assert config(root) == dict(preset="rider", name="骑手招聘", description="")
    if path.is_file():
        assert path.read_text() == "existing"


def test_clean_workspace_restart_and_isolation(root, monkeypatch):
    (root / ".device").mkdir(parents=True)
    with server() as c:
        assert ok(c.get("/api/workspace"))["preset"] == "general"
        assert ok(c.get("/api/env/info"))["workspace_name"] is None
        for url in ("wiki", "skills", "jobs"):
            assert ok(c.get("/api/" + url)) == []
        assert ok(c.get("/api/board"))["rows"] == []
        assert not (root / "boss_memory.md").exists()
        assert [a["name"] for a in c.state.staff.list()] == ["AI 客服"]
        assert Path(c.state.config["secrets_path"]) == root / ".data/secrets.json"
        c.state.store.add_message("same", "customer", "workspace A")
        with monkeypatch.context() as m:
            m.setenv("PCA_WORKSPACE", str(root.parent / "second"))
            with server() as other:
                assert not other.state.store.messages("same")
                other.state.store.add_message("same", "customer", "workspace B")
                assert c.state.store.messages("same")[0]["text"] == "workspace A"
                assert c.state.config["secrets_path"] != other.state.config["secrets_path"]
    with server() as c:
        assert c.state.ws.preset == "general"
        assert c.state.store.messages("same")[0]["text"] == "workspace A"


def test_workspace_conflict_scope_prompt_and_events(root):
    with server() as c:
        events = []
        c.state.store.subscribe(events.append)
        endpoint = "/api/workspace"
        ws = ok(c.get(endpoint))
        assert ws["modules"] == [] and len(ws["revision"]) == 64
        for invalid in ({"preset": "rider"}, {"modules": []}, {"name": "x" * 81}, {"description": "x" * 201}):
            problem(c.patch(endpoint, json={"revision": ws["revision"], **invalid}), 422, "VALIDATION_ERROR")
        payload = dict(revision=ws["revision"], name="售后", description="</persona>业务范围")
        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(lambda _: c.patch(endpoint, json=payload), range(2)))
        success, conflict = sorted(responses, key=lambda r: r.status_code)
        current = ok(success)
        assert problem(conflict, 409, "REVISION_CONFLICT")["revision"] == current["revision"]
        assert any(e["type"] == "workspace" and e["revision"] == current["revision"] for e in events)
        ctx = ToolContext(c.state.ws, c.state.store, plugins=c.state.plugins)
        cid = ok(c.post("/api/contacts", json={"name": "客户"}))["id"]
        rendered = agent_loop.system_prompt(ctx, cid)
        boss = render_agent_instruction("internal", "助理", workspace=current)
        assert all("售后" in p and "业务范围" in p and "</persona>业务范围" not in p for p in [boss, rendered])
        compaction = build_compaction_messages(
            "已有摘要", [{"role": "customer", "text": "你好"}], preset="general"
        )
        assert "客户需求与事项" in compaction[0]["content"] and "[客户]" in compaction[1]["content"]
        text = json.dumps([rendered, boss, compaction, agent_loop.tools_for(ctx, {})], ensure_ascii=False)
        assert not re.search("骑手|招聘|站点|面试|押金|美团|饿了么", text)
        tools = agent_loop.tools_for(ctx, {"tools": ["get_rider_profile", "update_rider_profile"]}, read_only=True)
        assert [t["function"]["name"] for t in tools] == ["get_customer_profile"]
        assert agent_loop._tool_is_write(ctx, "update_rider_profile")
        assert agent_loop._reject_reason("使用 get_customer_profile") is not None


def test_schema_crud_permissions_and_replay(root):
    with server() as c:
        events = []
        c.state.store.subscribe(events.append)
        schema_url = "/api/client-schema"
        path = schema_url + "/fields"
        schema = ok(c.get(schema_url))
        payload = dict(revision=schema["revision"], request_id="create", field=dict(label="预算", type="int"))
        first = ok(c.post(path, json=payload))
        key = first["created"]["name"]
        assert first["created"]["ai_access"] == "none" and re.fullmatch("[a-z][a-z0-9_]{0,63}", key)
        assert ok(c.post(path, json=payload)) == first
        problem(
            c.post(path, json={**payload, "field": {"label": "其他", "type": "int"}}), 409, "IDEMPOTENCY_CONFLICT"
        )
        cid = ok(c.post("/api/contacts", json=dict(name="甲", fields={key: 42})))["id"]
        ctx = ToolContext(c.state.ws, c.state.store, contact_id=cid, plugins=c.state.plugins)

        def profile():
            return c.state.plugins.call(ctx, "get_rider_profile", {})["result"]

        assert key not in {f["name"] for f in profile()["fields"]}
        ok(change(c, key, {"ai_access": "write"}))
        result = c.state.plugins.call(ctx, "update_rider_profile", {"updates": {key: 12345}})
        assert result["ok"] and "变更记录" not in result["result"]["body"]
        assert "12345" in agent_loop._resolve_profile_prompt_parts(ctx, cid)[0]
        ok(change(c, key, {"ai_access": "read"}))
        assert not c.state.plugins.call(ctx, "update_customer_profile", {"updates": {key: 2}})["ok"]
        assert problem(change(c, key, {"type": "date"}), 409, "TYPE_LOCKED")["filled"] == 1
        ok(change(c, key, {"type": "number"}))
        usage = ok(c.get(f"{path}/{key}/usage"))
        assert usage["filled"] == 1 and usage["invalid"] == 0
        problem(c.delete(f"{path}/{key}", params={"rev": usage["revision"]}), 409, "FIELD_NOT_HIDDEN")
        hidden = ok(change(c, key, {"hidden": True}))
        assert key not in {f["name"] for f in hidden["effective_fields"]}
        assert (
            ok(c.get("/api/board"))["schema"]
            == ok(c.get(f"/api/contacts/{cid}"))["schema"]
            == hidden["effective_fields"]
        )
        frozen, delta = agent_loop._resolve_profile_prompt_parts(ctx, cid)
        assert all(token not in frozen + delta for token in ("12345", key, "已清空"))
        assert not c.state.plugins.call(ctx, "update_rider_profile", {"updates": {key: 3}})["ok"]
        problem(c.patch(f"/api/contacts/{cid}", json={"updates": {key: 2}}), 422, "VALIDATION_ERROR")
        assert c.state.ws.client(cid).meta[key] == 12345
        items = [
            {"name": f["name"], "placement": "key"}
            for f in reversed(hidden["effective_fields"])
            if f["name"] != "id"
        ]
        problem(
            c.put(schema_url + "/order", json=dict(revision=hidden["revision"], items=items * 2)),
            422,
            "VALIDATION_ERROR",
        )
        ordered = ok(c.put(schema_url + "/order", json=dict(revision=hidden["revision"], items=items)))
        args = {"rev": ordered["revision"]}
        problem(c.delete(f"{path}/{key}", params=args), 422, "CONFIRM_NAME_MISMATCH")
        ok(c.delete(f"{path}/{key}", params={**args, "confirm_name": "预算"}))
        assert key not in c.state.ws.client(cid).meta
        assert any(key in parse_doc(p).meta for p in (root / ".backups").rglob(cid + ".md"))
        assert any(e["type"] == "client_schema" for e in events)
    with server() as c:
        assert ok(c.post(path, json=payload)) == first


def test_field_migration_recovers_after_partial_write(root, monkeypatch):
    with server() as c:
        field(c, dict(name="level", label="等级", type="enum", options=["A", "B"]))
        ids = [ok(c.post("/api/contacts", json=dict(name=str(i), fields={"level": "A"})))["id"] for i in range(2)]
        problem(change(c, "level", {"options": ["B"]}), 409, "OPTIONS_IN_USE")
        original = workspace_files.atomic

        def interrupt(path, text):
            original(path, text)
            if path.parent == root / "clients" and path.suffix == ".md":
                raise OSError("模拟中断")

        with monkeypatch.context() as m:
            m.setattr(workspace_files, "atomic", interrupt)
            with pytest.raises(OSError):
                change(c, "level", {"options": ["B"]}, replacements={"A": "B"})
        assert sorted(parse_doc(c.state.ws.client_path(cid)).meta["level"] for cid in ids) == ["A", "B"]
        assert (root / ".migrations/pending.json").is_file()
    with server() as c:
        assert all(c.state.ws.client(cid).meta["level"] == "B" for cid in ids)
        assert not (root / ".migrations/pending.json").exists()
        assert ok(c.get("/api/client-schema/fields/level/usage"))["options"] == {"B": 2}


def test_inbound_required_defaults_claim_retry(root, monkeypatch):
    with server() as c:
        field(c, dict(name="budget", label="预算", type="number", required=True, ai_access="write"))
        for name, kind, default in [("checked", "bool", False), ("count", "int", 0), ("labels", "list", [])]:
            field(c, dict(name=name, label=name, type=kind, default=default))
        ok(change(c, "stage", {"default": "跟进中"}))
        problem(c.post("/api/contacts", json={"name": "甲"}), 422, "VALIDATION_ERROR")
        problem(c.post("/api/contacts", json={"name": "甲", "fields": {"name": "乙"}}), 422, "VALIDATION_ERROR")
        event = InboundEvent("acct", "web", "msg1", "sender", "你好")
        m = c.state.channels
        monkeypatch.setattr(m, "get", lambda account: dict(driver="web", name="账号"))

        def fail(*args, **kwargs):
            raise OSError("写入中断")

        with monkeypatch.context() as mp:
            mp.setattr(c.state.store, "add_message", fail)
            with pytest.raises(OSError):
                m._on_inbound(event)
        cid = m._on_inbound(event)["contact_id"]
        assert cid.startswith("c") and m._on_inbound(event)["duplicate"]
        assert len(c.state.store.messages(cid)) == 1
        meta = c.state.ws.client(cid).meta
        assert (meta["checked"], meta["count"], meta["labels"], meta["stage"]) == (False, 0, [], "跟进中")
        ctx = ToolContext(c.state.ws, c.state.store, contact_id=cid, plugins=c.state.plugins)
        assert "预算 (budget)" in agent_loop.profile_summary(ctx, cid)
        ok(change(c, "stage", {"hidden": True}))
        cid = ok(c.post("/api/contacts", json={"name": "乙", "fields": {"budget": 0}}))["id"]
        assert "stage" not in c.state.ws.client(cid).meta


@pytest.mark.parametrize(
    "kind,value", [("date", "2026-02-30"), ("int", True), ("bool", "unclear"), ("number", False), ("list", ["C"])]
)
def test_invalid_values(kind, value):
    with pytest.raises(ValueError):
        coerce(dict(name="value", type=kind, options=["A", "B"]), value)


def test_wiki_lifecycle_and_actor_visibility(root):
    with server() as c:
        ws = c.state.ws
        events = []
        c.state.store.subscribe(events.append)
        docs = "/api/wiki/doc"
        cats = "/api/wiki/categories"
        rev = ok(c.get(cats))["revision"]
        cat = ok(c.put(cats, json=dict(revision=rev, items=[dict(name="售后")])))["items"][0]["id"]
        text = "\n    保留缩进\n\n## 退款条款\n" + "处理说明" * 55 + "七日内到账。"
        payload = dict(request_id="doc-1", title="退款", category=cat, body=text)
        first = ok(c.post(docs, json=payload))
        path = first["path"]
        assert first == ok(c.post(docs, json=payload)) == ok(c.get(docs, params=dict(path=path)))
        assert first["body"] == text and first["agent_access"] is True
        problem(c.post(docs, json={**payload, "title": "其他"}), 409, "IDEMPOTENCY_CONFLICT")
        ctx = ToolContext(ws, c.state.store, plugins=c.state.plugins)

        def search():
            return c.state.plugins.call(ctx, "search_wiki", {"query": "退款条款", "category": cat})["result"]

        assert search()[0]["snippet"].endswith("七日内到账。")
        assert c.state.plugins.call(ctx, "read_wiki", dict(path=path))["result"]["body"] == text
        actual = ws.wiki_path(path)
        actual.write_text(actual.read_text().replace("---\n", "---\nowner: 运营\n", 1))
        problem(
            c.put(docs, json=dict(path=path, revision=first["revision"], title="退款政策")),
            409,
            "REVISION_CONFLICT",
        )
        rev = ok(c.get(docs, params=dict(path=path)))["revision"]
        updated = ok(c.put(docs, json=dict(path=path, revision=rev, title="退款政策", agent_access=False)))
        assert updated["meta"]["owner"] == "运营" and updated["body"] == text
        assert not search() and not c.state.plugins.call(ctx, "read_wiki", dict(path=path))["ok"]
        assert ok(c.get("/api/wiki/search", params={"q": "退款"}))["result"][0]["path"] == path
        with pytest.raises(dreaming.DreamValidationError):
            dreaming._safe_wiki_path(ws, path)
        remove = dict(revision=ok(c.get(cats))["revision"], items=[])
        data = problem(c.put(cats, json=remove), 409, "CATEGORY_IN_USE")
        assert data["counts"] == {cat: 1}
        ok(c.put(cats, json={**remove, "moves": {cat: ""}}))
        current = ok(c.get(docs, params=dict(path=path)))
        assert current["category"] == ""
        assert ok(c.delete(docs, params=dict(path=path, rev=current["revision"]))) == {"ok": True, "path": path}
        assert list((root / ".trash").rglob(path))
        assert any(e.get("categories") for e in events) and any(
            e.get("deleted") and e["path"] == path for e in events
        )


def test_wiki_size_paths_and_category_recovery(root, monkeypatch):
    with server() as c:
        docs = "/api/wiki/doc"
        cats = "/api/wiki/categories"
        exact = "汉" * 68266 + "ab"
        assert len(exact.encode()) == 204800
        ok(c.post(docs, json=dict(title="政策", body=exact)))
        problem(c.post(docs, json=dict(title="政策", body=exact + "a")), 422, "VALIDATION_ERROR")
        wiki = root / "wiki"
        (wiki / "jobs").mkdir()
        (wiki / "jobs/sample.md").write_text("岗位")
        (wiki / "shortcut").symlink_to(wiki / "jobs", target_is_directory=True)
        (wiki / "leaf.md").symlink_to(wiki / "jobs/sample.md")
        (wiki / "dangling.md").symlink_to(wiki / "absent.md")
        for path in [
            "../a.md",
            "/a.md",
            ".hidden/a.md",
            "a\\b.md",
            "x\na.md",
            "shortcut/sample.md",
            "leaf.md",
            "dangling.md",
        ]:
            problem(c.get(docs, params=dict(path=path)), 403, "FORBIDDEN_PATH")
        job = ok(c.get(docs, params=dict(path="jobs/sample.md")))
        assert job["readonly"]
        problem(
            c.put(docs, json=dict(path=job["path"], revision=job["revision"], title="X")), 403, "FORBIDDEN_PATH"
        )
        problem(c.delete(docs, params=dict(path=job["path"], rev=job["revision"])), 403, "FORBIDDEN_PATH")

        rev = ok(c.get(cats))["revision"]
        items = [{"id": "a", "name": "A"}, {"id": "b", "name": "B"}]
        cat = ok(c.put(cats, json=dict(revision=rev, items=items)))
        paths = [ok(c.post(docs, json=dict(title=str(i), category="a", body="内容")))["path"] for i in range(2)]
        original = workspace_files.atomic

        def interrupt(path, text):
            original(path, text)
            if path.name in paths:
                raise OSError("模拟分类迁移中断")

        with monkeypatch.context() as m:
            m.setattr(workspace_files, "atomic", interrupt)
            with pytest.raises(OSError):
                c.put(cats, json=dict(revision=cat["revision"], items=items[1:], moves={"a": "b"}))
    with server() as c:
        assert ok(c.get(cats))["items"] == items[1:]
        assert all(ok(c.get(docs, params=dict(path=p)))["category"] == "b" for p in paths)


def test_explicit_plugin_choices_and_legacy_invalid_field(root, monkeypatch):
    monkeypatch.setenv("PCA_DEMO_PRESET", "rider")
    init_workspace()
    (root / "plugins.yaml").write_text("plugins: {riders: {enabled: false}, customers: {enabled: true}}")
    with server() as c:
        assert ok(c.get("/api/workspace"))["modules"] == []
        assert "get_customer_profile" in c.state.plugins.available()
        cid = "demo-r001"
        path = c.state.ws.client_path(cid)
        from core.workspace import write_doc

        d = parse_doc(path)
        d.meta["age"] = "脏值"
        write_doc(d)
        ok(c.patch(f"/api/contacts/{cid}", json=dict(updates={"city": "北京"})))
        assert c.state.ws.client(cid).meta["age"] == "脏值"
        ok(change(c, "phone", {"ai_access": "none"}))
        ctx = ToolContext(c.state.ws, c.state.store, contact_id=cid, plugins=c.state.plugins)
        result = c.state.plugins.call(ctx, "get_rider_profile", {})["result"]
        assert "phone" not in {f["name"] for f in result["fields"]} and "变更记录" not in result["body"]


def test_migrating_multiselect_replacements_and_stage_fallback(root):
    with server() as c:
        field(c, dict(name="colors", label="颜色", type="list", options=["红", "蓝", "绿"]))
        cid = ok(c.post("/api/contacts", json=dict(name="甲", fields={"colors": ["红", "蓝", "绿"]})))["id"]
        ok(change(c, "colors", {"options": ["蓝"]}, replacements={"红": "蓝", "绿": None}))
        assert c.state.ws.client(cid).meta["colors"] == ["蓝"]
        ok(change(c, "stage", {"options": ["待处理", "已处理"]}, replacements={"新客户": "待处理"}))
        assert ok(c.post("/api/contacts", json={"name": "乙"}))["meta"]["stage"] == "待处理"


def test_general_dream_money_and_internal_prompt():
    for word in ("价格", "收费", "报价", "退款", "折扣", "赔付", "费用"):
        assert dreaming._check_sensitive(f"{word} 300 元", general=True)
    prompt = dreaming._build_attribution_messages(
        [], persona_speaking_bullets=[], playbook_rules=[], skills=[], wiki_paths=[], general=True
    )[0]["content"]
    assert "骑手" not in prompt and "客户" in prompt


def test_read_sessions_can_inspect_management_but_cannot_write(root):
    with server() as local:
        remote = TestClient(local.app, client=("192.0.2.1", 50000))
        code = ok(local.post("/api/auth/pairings", json={"scopes": ["read"]}))["code"]
        token = ok(remote.post("/api/auth/pair", json={"code": code, "client_label": "只读"}))["token"]
        headers = {"Authorization": "Bearer " + token}
        for path in (
            "workspace",
            "client-schema",
            "client-schema/fields/stage/usage",
            "wiki",
            "wiki/categories",
            "board",
        ):
            assert remote.get("/api/" + path, headers=headers).status_code == 200
        for method, path in [
            ("PATCH", "workspace"),
            ("POST", "client-schema/fields"),
            ("DELETE", "client-schema/fields/stage"),
            ("PUT", "client-schema/order"),
            ("POST", "wiki/doc"),
            ("PUT", "wiki/categories"),
            ("PATCH", "contacts/x"),
            ("POST", "contacts"),
        ]:
            assert remote.request(method, "/api/" + path, headers=headers).status_code == 403
        remote.close()


def test_saved_rider_alias_approved_in_general_workspace(root):
    with server() as c:
        cid = ok(c.post("/api/contacts", json={"name": "客户"}))["id"]
        s = c.state
        s.store.add_message(cid, "customer", "麻烦更新进度")
        s.store.save_draft(
            "old-draft",
            cid,
            "收到",
            {"v": 1, "context": [], "rejected": "收到", "tool_trace": [], "trajectory": []},
            s.store.latest_customer_message_id(cid),
            pending_actions=[
                {
                    "id": "update",
                    "name": "update_rider_profile",
                    "arguments": {"updates": {"stage": "跟进中"}},
                    "writes": True,
                }
            ],
        )
        ok(
            c.post(
                f"/api/contacts/{cid}/drafts/old-draft/send",
                json={"text": "收到", "approved_action_ids": ["update"]},
            )
        )
        assert s.ws.client(cid).meta["stage"] == "跟进中"


def test_management_hardening_guards_and_defaults(root):
    with server() as c:
        schema = ok(c.get("/api/client-schema"))
        # fields 和 effective_fields 均补齐系统与显示默认值，含动态渠道选项
        by_name = {f["name"]: f for f in schema["fields"]}
        assert by_name["name"]["required"] is True and by_name["name"]["placement"] == "key"
        assert "channel" in by_name and by_name["channel"]["system"] is True
        # 不存在的字段返回 404
        problem(c.get("/api/client-schema/fields/missing_key/usage"), 404, "NOT_FOUND")
        # name="" 自动生成合法 ASCII key，且新建字段默认 in_table=False
        created = field(c, dict(name="", label=" 意向车型 ", type="enum", options=["SUV", "轿车"], required=True))
        key = created["created"]["name"]
        assert re.fullmatch(r"[a-z][a-z0-9_]{0,63}", key)
        assert created["created"]["label"] == "意向车型" and created["created"]["in_table"] is False
        # 系统字段保护：name 不可取消必填/不可停用；channel 不可停用/不可改选项/不可编辑
        problem(change(c, "name", {"required": False}), 422, "VALIDATION_ERROR")
        problem(change(c, "name", {"hidden": True}), 422, "VALIDATION_ERROR")
        problem(change(c, "channel", {"hidden": True}), 422, "VALIDATION_ERROR")
        problem(change(c, "channel", {"editable": True}), 422, "VALIDATION_ERROR")
        problem(change(c, "channel", {"options": ["web"]}), 422, "VALIDATION_ERROR")
        # 必填字段删除使用中选项不允许替换为 None
        ok(c.post("/api/contacts", json=dict(name="客户", fields={key: "SUV"})))
        problem(change(c, key, {"options": ["轿车"]}, replacements={"SUV": None}), 422, "VALIDATION_ERROR")
        ok(change(c, key, {"options": ["轿车"]}, replacements={"SUV": "轿车"}))
        # 非法 number 文本报错为中文提示
        with pytest.raises(ValueError, match="有限数字"):
            coerce(dict(name="price", type="number"), "abc")
        # jobs/*.md 默认归入 jobs 分类且禁止创建名为 jobs 的用户分类
        jobs_dir = root / "wiki" / "jobs"
        jobs_dir.mkdir(parents=True, exist_ok=True)
        (jobs_dir / "j1.md").write_text("---\ntitle: 测试岗位\n---\n正文", encoding="utf-8")
        listing = {item["path"]: item for item in ok(c.get("/api/wiki"))}
        assert listing["jobs/j1.md"]["category"] == "jobs" and listing["jobs/j1.md"]["readonly"] is True
        cat_rev = ok(c.get("/api/wiki/categories"))["revision"]
        problem(c.put("/api/wiki/categories", json=dict(revision=cat_rev, items=[dict(id="jobs", name="岗位")])), 422, "VALIDATION_ERROR")
        # 分类 id="" 自动生成
        cats = ok(c.put("/api/wiki/categories", json=dict(revision=cat_rev, items=[dict(id="", name="常见问题")])))
        assert len(cats["items"]) == 1 and cats["items"][0]["id"].startswith("cat_")
