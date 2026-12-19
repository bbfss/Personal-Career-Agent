"""知识库多维数据表（Wiki Tables / Bases）端到端测试：
覆盖 REST CRUD、手工增删改字段、共享表 AI 权限隔离、动态 <wiki-catalog> 注入与老板助理建表。
"""

from __future__ import annotations

import json
import re

import pytest
from fastapi.testclient import TestClient

from core import agent_loop, llm
from core.channels_adapter import build_channels
from core.server import create_app
from core.tools import ToolContext


INDUSTRY_RE = re.compile("骑手|招聘|客服|站长|站点|车辆|电动车|岗位|面试|入职|求职|押金|健康证|跑单|美团|饿了么")


@pytest.fixture()
def general_client(tmp_path, monkeypatch):
    ws = tmp_path / "workspace"
    monkeypatch.setenv("PCA_WORKSPACE", str(ws))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "console.db"))
    monkeypatch.setenv("PCA_SECRETS", str(tmp_path / "secrets.json"))
    for key in ("PCA_WORKSPACE_NAME", "PCA_DEMO_PRESET", "LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY"):
        monkeypatch.delenv(key, raising=False)
    with TestClient(create_app(), client=("127.0.0.1", 50000)) as c:
        yield c


def test_wiki_table_rest_schema_and_row_crud(general_client):
    c = general_client
    assert "wiki_tables_v1" in c.get("/api/env/info").json()["capabilities"]
    assert c.get("/api/wiki/tables").json() == []

    # 1) 创建数据表（统一为共享表，无 scope 字段）
    created = c.post("/api/wiki/tables", json={
        "title": "到访登记表",
        "description": "登记预约来访信息",
        "agent_access": True,
        "fields": [
            {"name": "visitor", "label": "姓名", "type": "string", "required": True, "ai_access": "write"},
            {"name": "status", "label": "状态", "type": "enum", "options": ["待到访", "已到访"], "default": "待到访", "ai_access": "write"},
            {"name": "internal_cost", "label": "内部备注", "type": "string", "ai_access": "none"},
            {"name": "owner_note", "label": "批注", "type": "string", "ai_access": "read"},
        ],
    })
    assert created.status_code == 200, created.text
    table = created.json()
    tid = table["id"]
    rev = table["revision"]
    assert table["title"] == "到访登记表"
    assert "scope" not in table
    assert len(table["fields"]) == 4

    # 2) 手动新增字段（中文名自动生成 ASCII 编号）
    added = c.post(f"/api/wiki/tables/{tid}/fields", json={
        "revision": rev,
        "field": {"label": "来访人数", "type": "int", "ai_access": "write"},
    })
    assert added.status_code == 200, added.text
    added_data = added.json()
    count_field = added_data["created"]["name"]
    assert count_field.startswith("f_")
    rev = added_data["revision"]

    # 乐观锁冲突检查
    stale = c.post(f"/api/wiki/tables/{tid}/fields", json={
        "revision": "stale-rev",
        "field": {"label": "渠道来源", "type": "string"},
    })
    assert stale.status_code == 409

    # 3) 行记录增删改（默认值自动填充、支持字段名或中文名）
    r_bad = c.post(f"/api/wiki/tables/{tid}/rows", json={"values": {count_field: 2}})
    assert r_bad.status_code == 422  # 缺必填项 visitor

    r1 = c.post(f"/api/wiki/tables/{tid}/rows", json={"values": {"visitor": "王小明", count_field: 2, "internal_cost": "VIP"}})
    assert r1.status_code == 200, r1.text
    row = r1.json()["row"]
    assert row["values"]["status"] == "待到访"  # 自动带入默认值
    assert row["values"][count_field] == 2

    # 已有数据的字段禁止改类型（除 int -> number 外）
    rev = c.get(f"/api/wiki/tables/{tid}").json()["revision"]
    lock_res = c.patch(f"/api/wiki/tables/{tid}/fields/{count_field}", json={
        "revision": rev,
        "changes": {"type": "date"},
    })
    assert lock_res.status_code == 409

    # 单选选项删除且仍在行数据中使用但未给替换值 → 409 OPTIONS_IN_USE
    in_use_res = c.patch(f"/api/wiki/tables/{tid}/fields/status", json={
        "revision": rev,
        "changes": {"options": ["预约中", "已到访"]},
    })
    assert in_use_res.status_code == 409
    assert in_use_res.json()["code"] == "OPTIONS_IN_USE"

    # 单选选项改名替换同步更新行记录与默认值
    opt_res = c.patch(f"/api/wiki/tables/{tid}/fields/status", json={
        "revision": rev,
        "changes": {"options": ["预约中", "已到访"]},
        "replacements": {"待到访": "预约中"},
    })
    assert opt_res.status_code == 200, opt_res.text
    assert opt_res.json()["rows"][0]["values"]["status"] == "预约中"
    rev = opt_res.json()["revision"]

    # 行内更新带 expected 冲突校验（不匹配时 409 ROW_CONFLICT）
    conflict_row = c.patch(f"/api/wiki/tables/{tid}/rows/{row['id']}", json={
        "values": {"状态": "已到访"},
        "expected": {"status": "过期旧值"},
    })
    assert conflict_row.status_code == 409
    assert conflict_row.json()["code"] == "ROW_CONFLICT"

    # 重名建表拒绝（409 CONFLICT）
    dup = c.post("/api/wiki/tables", json={"title": "到访登记表"})
    assert dup.status_code == 409

    # 行内更新 + 删除字段 + 删除行 + 删除表（软删除进 .trash）
    up_row = c.patch(f"/api/wiki/tables/{tid}/rows/{row['id']}", json={"values": {"状态": "已到访"}})
    assert up_row.status_code == 200
    assert up_row.json()["row"]["values"]["status"] == "已到访"

    rev = c.get(f"/api/wiki/tables/{tid}").json()["revision"]
    del_field = c.delete(f"/api/wiki/tables/{tid}/fields/{count_field}", params={"rev": rev})
    assert del_field.status_code == 200
    assert count_field not in del_field.json()["rows"][0]["values"]
    rev = del_field.json()["revision"]

    assert c.delete(f"/api/wiki/tables/{tid}/rows/{row['id']}").status_code == 200
    assert c.get(f"/api/wiki/tables/{tid}").json()["rows"] == []

    rev = c.get(f"/api/wiki/tables/{tid}").json()["revision"]
    assert c.delete(f"/api/wiki/tables/{tid}", params={"rev": rev}).status_code == 200
    assert c.get(f"/api/wiki/tables/{tid}").status_code == 404
    assert list((c.app.state.pca.ws.root / ".trash").rglob(f"{tid}.json"))


def test_wiki_table_ai_tools_permissions_and_dynamic_catalog(general_client):
    c = general_client
    S = c.app.state.pca
    cid = c.post("/api/contacts", json={"name": "林女士"}).json()["id"]
    other_cid = c.post("/api/contacts", json={"name": "陈先生"}).json()["id"]
    S.store.add_message(cid, "customer", "帮我登记下明天到访")

    # 公开共享表（含 write / read / none 三种权限字段）+ 仅内部表
    pub = c.post("/api/wiki/tables", json={
        "id": "visit_log",
        "title": "到访登记表",
        "agent_access": True,
        "fields": [
            {"name": "name", "label": "姓名", "type": "string", "required": True, "ai_access": "write"},
            {"name": "visit_at", "label": "到访时间", "type": "string", "ai_access": "write"},
            {"name": "vip_level", "label": "等级", "type": "string", "ai_access": "read"},
            {"name": "secret_memo", "label": "底价备注", "type": "string", "ai_access": "none"},
        ],
    }).json()
    c.post("/api/wiki/tables", json={
        "id": "finance_private",
        "title": "内部财务账本",
        "agent_access": False,
        "fields": [{"name": "item", "label": "科目", "type": "string", "ai_access": "write"}],
    })
    c.post(f"/api/wiki/tables/{pub['id']}/rows", json={
        "contact_id": cid,
        "values": {"name": "林女士", "visit_at": "周三", "vip_level": "金卡", "secret_memo": "绝密底价888"},
    })
    c.post(f"/api/wiki/tables/{pub['id']}/rows", json={
        "contact_id": other_cid,
        "values": {"name": "陈先生", "visit_at": "周四", "vip_level": "银卡", "secret_memo": "绝密999"},
    })

    agent_ctx = ToolContext(S.ws, S.store, build_channels(S.store, S.ws, S.config), cid, "agent", S.config, S.plugins)

    # 1) 动态 <wiki-catalog> 只在 turn_context 暴露公开表，不进静态 System Prompt，不漏内部表，且 100% 行业中性
    staff = agent_loop.staff_of(agent_ctx, cid)
    sys_prompt = agent_loop.system_prompt(agent_ctx, cid, staff)
    turn_ctx = agent_loop.turn_context(agent_ctx, cid, staff, query="帮我登记下明天到访")
    assert "到访登记表" not in sys_prompt and "<wiki-catalog>" not in sys_prompt
    assert "<wiki-catalog>" in turn_ctx and "到访登记表" in turn_ctx and "visit_log" in turn_ctx
    assert "内部财务账本" not in turn_ctx and "finance_private" not in turn_ctx
    assert not INDUSTRY_RE.findall(turn_ctx)

    # 2) 共享表查询：返回全部可读行并严格剥离 ai_access=none 字段；仅内部表不可见
    queried_all = S.plugins.call(agent_ctx, "query_wiki_table", {"table_id": "到访登记表"})
    assert queried_all["ok"] is True
    assert queried_all["result"]["total"] == 2
    assert "绝密" not in json.dumps(queried_all, ensure_ascii=False)
    for row in queried_all["result"]["rows"]:
        assert "secret_memo" not in row["values"]

    # 支持按 contact_id="current" 筛选当前联系人记录
    queried_cur = S.plugins.call(agent_ctx, "query_wiki_table", {"table_id": "visit_log", "contact_id": "current"})
    assert queried_cur["ok"] is True and queried_cur["result"]["total"] == 1
    assert queried_cur["result"]["rows"][0]["values"]["name"] == "林女士"

    # 仅内部表查询被拒绝
    priv_query = S.plugins.call(agent_ctx, "query_wiki_table", {"table_id": "finance_private"})
    assert priv_query["ok"] is False

    # 3) 只读参考表默认字段 ai_access=read，对外 AI 可查全部行但不能篡改
    shared_tbl = c.post("/api/wiki/tables", json={
        "id": "price_list",
        "title": "价目表",
        "agent_access": True,
        "fields": [
            {"name": "item", "label": "项目", "type": "string"},
            {"name": "price", "label": "价格", "type": "number"},
        ],
    }).json()
    assert all(f["ai_access"] == "read" for f in shared_tbl["fields"])
    c.post("/api/wiki/tables/price_list/rows", json={"values": {"item": "年卡", "price": 1999}})
    q_shared = S.plugins.call(agent_ctx, "query_wiki_table", {"table_id": "price_list"})
    assert q_shared["ok"] is True and q_shared["result"]["total"] == 1
    tamper_shared = S.plugins.call(agent_ctx, "upsert_wiki_table_row", {
        "table_id": "price_list",
        "match": {"item": "年卡"},
        "values": {"price": 0},
    })
    assert tamper_shared["ok"] is False

    # 4) 学习数据脱敏守卫：引用已设为私密的表/字段轨迹会被 text_references_private_wiki 捕获
    from core.workspace import text_references_private_wiki
    tainted_trace = [{
        "name": "query_wiki_table",
        "arguments": {"table_id": "visit_log"},
        "ok": True,
        "result": {"table_id": "visit_log", "rows": [{"id": "r1", "values": {"secret_memo": "绝密底价888"}}]},
    }]
    assert text_references_private_wiki(S.ws, "普通回复", tool_trace=tainted_trace) is True

    # 5) 分类删除联动检查与迁移
    cat_rev = c.get("/api/wiki/categories").json()["revision"]
    cats = c.put("/api/wiki/categories", json={"revision": cat_rev, "items": [{"id": "ops", "name": "运营"}]}).json()
    t_rev = c.get("/api/wiki/tables/price_list").json()["revision"]
    assert c.patch("/api/wiki/tables/price_list", json={"revision": t_rev, "category": "ops"}).status_code == 200
    assert c.put("/api/wiki/categories", json={"revision": cats["revision"], "items": []}).status_code == 409
    moved = c.put("/api/wiki/categories", json={"revision": cats["revision"], "items": [], "moves": {"ops": ""}})
    assert moved.status_code == 200
    assert c.get("/api/wiki/tables/price_list").json()["category"] == ""

    # 6) 保留目录 _tables 禁止作为普通文档路径写入
    with pytest.raises(ValueError):
        S.ws.wiki_path("_tables/evil.md", write=True)

    # 7) upsert_wiki_table_row：按 match 更新可写字段，不传 match 时新增记录；只读/隐藏字段严格拒绝
    up = S.plugins.call(agent_ctx, "upsert_wiki_table_row", {
        "table_id": "visit_log",
        "match": {"姓名": "林女士"},
        "values": {"到访时间": "明天下午3点"},
    })
    assert up["ok"] is True and up["result"]["action"] == "updated"
    assert up["result"]["row"]["values"]["visit_at"] == "明天下午3点"

    added_by_ai = S.plugins.call(agent_ctx, "upsert_wiki_table_row", {
        "table_id": "visit_log",
        "values": {"姓名": "赵先生", "到访时间": "周五上午"},
    })
    assert added_by_ai["ok"] is True and added_by_ai["result"]["action"] == "created"
    assert added_by_ai["result"]["row"]["values"]["name"] == "赵先生"

    bad_read = S.plugins.call(agent_ctx, "upsert_wiki_table_row", {
        "table_id": "visit_log",
        "match": {"姓名": "林女士"},
        "values": {"vip_level": "钻石"},
    })
    assert bad_read["ok"] is False

    bad_none = S.plugins.call(agent_ctx, "upsert_wiki_table_row", {
        "table_id": "visit_log",
        "match": {"姓名": "林女士"},
        "values": {"secret_memo": "篡改"},
    })
    assert bad_none["ok"] is False


def test_boss_assistant_creates_and_maintains_wiki_table(general_client, monkeypatch):
    c = general_client
    monkeypatch.setenv("LLM_BASE_URL", "https://example.invalid")
    monkeypatch.setenv("LLM_MODEL", "fake")
    script = [
        {"role": "assistant", "tool_calls": [{
            "id": "t1",
            "function": {
                "name": "create_wiki_table",
                "arguments": json.dumps({
                    "title": "会员约课表",
                    "description": "登记会员约课记录",
                    "fields_json": json.dumps([
                        {"label": "会员姓名", "type": "string", "required": True},
                        {"label": "课程", "type": "enum", "options": ["瑜伽", "普拉提"]},
                    ], ensure_ascii=False),
                }, ensure_ascii=False),
            },
        }]},
        {"role": "assistant", "tool_calls": [{
            "id": "t2",
            "function": {
                "name": "add_wiki_table_field",
                "arguments": json.dumps({
                    "table_id": "会员约课表",
                    "label": "约课日期",
                    "field_type": "date",
                }, ensure_ascii=False),
            },
        }]},
        {"role": "assistant", "content": "已按你的要求在知识库创建「会员约课表」并补充了约课日期字段。"},
    ]

    def fake_chat(messages, **kwargs):
        return script.pop(0)

    monkeypatch.setattr(llm, "chat", fake_chat)
    res = c.post("/api/assistant/messages", json={"text": "帮我在知识库建一张会员约课表，记姓名、课程和约课日期"})
    assert res.status_code == 200, res.text
    assistant_msg = res.json()["assistant"]
    assert any(r["kind"] == "wiki" and r["id"].startswith("table:") and r["title"] == "会员约课表" for r in assistant_msg["refs"])

    tables = c.get("/api/wiki/tables").json()
    assert len(tables) == 1 and tables[0]["title"] == "会员约课表"
    full = c.get(f"/api/wiki/tables/{tables[0]['id']}").json()
    assert [f["label"] for f in full["fields"]] == ["会员姓名", "课程", "约课日期"]


def test_wiki_table_plugins_views_formats_body_and_assistant_embed(general_client, monkeypatch):
    c = general_client
    manifest = c.get("/api/wiki/table-plugins").json()
    assert set(["table", "board", "gallery", "calendar"]).issubset(set(manifest["layouts"]))
    assert "currency" in manifest["field_formats"] and "progress" in manifest["field_formats"]

    # 1) 建表时自带富格式字段 + 多视图插件（表格/看板/日历）
    created = c.post("/api/wiki/tables", json={
        "id": "projects",
        "title": "项目台账",
        "fields": [
            {"name": "name", "label": "项目", "type": "string", "required": True},
            {"name": "stage", "label": "阶段", "type": "enum", "options": ["待启动", "进行中", "已完成"], "default": "待启动"},
            {"name": "budget", "label": "预算", "type": "number", "format": "currency", "unit": "¥"},
            {"name": "progress", "label": "进度", "type": "int", "format": "progress"},
            {"name": "due", "label": "截止日", "type": "date"},
            {"name": "site", "label": "链接", "type": "string", "format": "url"},
        ],
        "views": [
            {"id": "default", "name": "总表", "layout": "table", "aggregations": {"budget": "sum"}},
            {"id": "kanban", "name": "阶段看板", "layout": "board", "group_by": "stage", "card_fields": ["budget", "progress"]},
            {"id": "cal", "name": "排期日历", "layout": "calendar", "date_field": "due"},
        ],
    })
    assert created.status_code == 200, created.text
    tbl = created.json()
    assert [v["layout"] for v in tbl["views"]] == ["table", "board", "calendar"]
    assert tbl["fields"][2]["format"] == "currency" and tbl["fields"][2]["unit"] == "¥"

    # 错误格式类型匹配拒绝
    bad_fmt = c.post("/api/wiki/tables/projects/fields", json={
        "revision": tbl["revision"],
        "field": {"label": "错误格式", "type": "string", "format": "currency"},
    })
    assert bad_fmt.status_code == 422

    # 2) 新增/更新/删除视图 + 带正文备注 body 的记录
    added_v = c.post("/api/wiki/tables/projects/views", json={
        "view": {"id": "cards", "name": "项目画廊", "layout": "gallery", "card_fields": ["stage", "budget"]},
    })
    assert added_v.status_code == 200, added_v.text
    assert len(added_v.json()["views"]) == 4

    patched_v = c.patch("/api/wiki/tables/projects/views/cards", json={
        "view": {"name": "精选画廊", "density": "tall"},
    })
    assert patched_v.status_code == 200
    assert patched_v.json()["view"]["name"] == "精选画廊"

    del_v = c.delete("/api/wiki/tables/projects/views/cards")
    assert del_v.status_code == 200
    assert len(del_v.json()["views"]) == 3

    row_res = c.post("/api/wiki/tables/projects/rows", json={
        "values": {"name": "官网改版", "budget": 12000, "progress": 60, "due": "2026-12-25"},
        "body": "## 方案要点\n- 极简 Notion 风格\n",
    })
    assert row_res.status_code == 200, row_res.text
    row = row_res.json()["row"]
    assert "极简 Notion 风格" in row["body"]

    up_body = c.patch(f"/api/wiki/tables/projects/rows/{row['id']}", json={"values": {}, "body": "已验收上线"})
    assert up_body.status_code == 200
    assert up_body.json()["row"]["body"] == "已验收上线"

    # 3) 老板助理组合视图并嵌入到 Wiki 文档（含自定义表与联系人数据源）
    monkeypatch.setenv("LLM_BASE_URL", "https://example.invalid")
    monkeypatch.setenv("LLM_MODEL", "fake")
    script = [
        {"role": "assistant", "tool_calls": [{
            "id": "a1",
            "function": {
                "name": "upsert_table_view",
                "arguments": json.dumps({
                    "table_id": "projects",
                    "view_json": json.dumps({"id": "gal", "name": "卡片墙", "layout": "gallery"}, ensure_ascii=False),
                }, ensure_ascii=False),
            },
        }]},
        {"role": "assistant", "tool_calls": [{
            "id": "a2",
            "function": {
                "name": "embed_table_in_wiki",
                "arguments": json.dumps({
                    "source": "projects",
                    "doc_title": "Q4 项目总览",
                    "view_id": "kanban",
                    "intro_markdown": "以下是实时同步的项目进度看板：",
                }, ensure_ascii=False),
            },
        }]},
        {"role": "assistant", "content": "已配置卡片墙视图，并在知识库新建《Q4 项目总览》嵌入实时看板。"},
    ]
    monkeypatch.setattr(llm, "chat", lambda messages, **kwargs: script.pop(0))
    res = c.post("/api/assistant/messages", json={"text": "给项目台账加一个卡片墙视图，再建一篇Q4项目总览文档把阶段看板嵌进去"})
    assert res.status_code == 200, res.text
    docs = c.get("/api/wiki").json()
    overview = next(d for d in docs if d["title"] == "Q4 项目总览")
    doc_body = c.get("/api/wiki/doc", params={"path": overview["path"]}).json()["body"]
    assert "```table-view" in doc_body and "wiki_table:projects" in doc_body and '"kanban"' in doc_body


def test_tables_plugin_gating_catalog_and_assistant(general_client, monkeypatch):
    c = general_client
    S = c.app.state.pca
    cid = c.post("/api/contacts", json={"name": "赵女士"}).json()["id"]
    c.post("/api/wiki/doc", json={"title": "公司介绍", "body": "# 公司介绍\n\n通用服务说明。"})
    c.post("/api/wiki/tables", json={
        "id": "orders",
        "title": "订单台账",
        "fields": [
            {"name": "item", "label": "商品", "type": "string", "ai_access": "read"},
            {"name": "status", "label": "状态", "type": "enum", "options": ["待处理", "已完成"], "ai_access": "write"},
        ],
    })

    # 默认启用多维表格插件：动态目录同时包含文档与数据表
    ctx = ToolContext(S.ws, S.store, plugins=S.plugins, contact_id=cid, actor="agent")
    staff = agent_loop.staff_of(ctx, cid)
    tc_on = agent_loop.turn_context(ctx, cid, staff, contact_profile_update="称呼：赵女士")
    assert "公司介绍" in tc_on and "订单台账" in tc_on

    # 停用多维表格插件后：目录不再暴露数据表，但保留文档；老板助理无法操作数据表
    assert c.post("/api/plugins/tables/disable").status_code == 200
    tc_off = agent_loop.turn_context(ctx, cid, staff, contact_profile_update="称呼：赵女士")
    assert "公司介绍" in tc_off and "订单台账" not in tc_off

    monkeypatch.setenv("LLM_BASE_URL", "https://example.invalid")
    monkeypatch.setenv("LLM_MODEL", "fake")
    seen_tool_results = []

    def fake_chat(messages, **kwargs):
        for m in messages:
            if m.get("role") == "tool":
                seen_tool_results.append(m.get("content", ""))
        if not seen_tool_results:
            return {"role": "assistant", "tool_calls": [{
                "id": "c1",
                "function": {
                    "name": "create_wiki_table",
                    "arguments": json.dumps({"title": "停用测试表"}, ensure_ascii=False),
                },
            }]}
        return {"role": "assistant", "content": "多维表格插件当前已停用。"}

    monkeypatch.setattr(llm, "chat", fake_chat)
    res = c.post("/api/assistant/messages", json={"text": "帮我建一张停用测试表"})
    assert res.status_code == 200
    assert any("多维表格插件已停用" in r for r in seen_tool_results)
    assert all(t["title"] != "停用测试表" for t in c.get("/api/wiki/tables").json())

    # 重新启用后恢复
    assert c.post("/api/plugins/tables/enable").status_code == 200
    tc_restored = agent_loop.turn_context(ctx, cid, staff, contact_profile_update="称呼：赵女士")
    assert "公司介绍" in tc_restored and "订单台账" in tc_restored


