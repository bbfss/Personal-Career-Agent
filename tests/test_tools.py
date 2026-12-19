import io
import json
import shutil
import sys
import urllib.parse
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from core.store import Store  # noqa: E402
from core.tools import ToolContext, call_tool, load_tools  # noqa: E402
from core.workspace import parse_doc  # noqa: E402
from plugins.amap import amap_query  # noqa: E402

TOOLS = load_tools()


class FakeChannel:
    name = "web"

    def __init__(self):
        self.calls = []

    def send_text(self, contact_id, text):
        self.calls.append(("text", contact_id, text))

    def send_file(self, contact_id, path, caption=""):
        self.calls.append(("file", contact_id, path, caption))


@pytest.fixture
def ctx(tmp_path, monkeypatch):
    monkeypatch.delenv("AMAP_KEY", raising=False)
    amap_query._GEO_CACHE.clear()
    ws_root = tmp_path / "workspace"
    shutil.copytree(ROOT / "examples" / "workspace", ws_root)
    from core.workspace import Workspace
    return ToolContext(workspace=Workspace(ws_root), store=Store(":memory:"),
                       channels={"web": FakeChannel()}, contact_id="demo-r001")


def ok(res):
    assert res["ok"], res
    return res["result"]


def err(res):
    assert not res["ok"], res
    return res["error"]


def test_all_tools_registered():
    expected = {"search_wiki", "search_chat_history", "check_job_available", "handoff_human",
                "send_message", "send_file", "amap_query", "get_rider_profile", "update_rider_profile"}
    assert expected <= set(TOOLS)
    for name in expected:
        s = TOOLS[name].schema()["function"]
        assert s["parameters"]["type"] == "object" and s["description"]
    assert {n for n in expected if TOOLS[n].writes} == {"handoff_human", "send_message", "send_file", "update_rider_profile"}


# ---- search_wiki ----
def test_search_wiki_hits_job(ctx):
    res = ok(call_tool(ctx, "search_wiki", {"query": "杭州东站 晚班 兼职"}))
    assert res[0]["path"] == "jobs/hz-sc-002.md"
    assert res[0]["meta"]["id"] == "hz-sc-002" and res[0]["snippet"]


def test_search_wiki_category_general(ctx):
    res = ok(call_tool(ctx, "search_wiki", {"query": "健康证 怎么办理", "category": "general"}))
    assert res and all(not r["path"].startswith("jobs/") for r in res)
    assert res[0]["title"] == "骑手招聘常见问题 FAQ" and "meta" not in res[0]
    assert "健康证" in res[0]["snippet"]


def test_search_wiki_empty_query(ctx):
    assert "为空" in err(call_tool(ctx, "search_wiki", {"query": "  "}))
    assert "为空" in err(call_tool(ctx, "search_wiki", {"queries": ["  ", ""]}))


def test_search_wiki_batch_queries_dedup_and_general_sections(ctx):
    res = ok(call_tool(ctx, "search_wiki", {
        "queries": ["健康证 办理", "杭州东站 晚班", "文三路 全职"],
    }))
    paths = [r["path"] for r in res]
    assert len(paths) == len(set(paths))
    assert "jobs/hz-sc-002.md" in paths
    assert "jobs/hz-xh-001.md" in paths
    assert any(not p.startswith("jobs/") for p in paths)
    assert all(r.get("matched_queries") for r in res)

    # 通用预设下同一文档命中多组子查询时合并不同小节
    (ctx.workspace.root / "workspace.yaml").write_text("preset: general\n", encoding="utf-8")
    res_gen = ok(call_tool(ctx, "search_wiki", {
        "queries": ["押金 费用", "健康证 办理"],
    }))
    assert res_gen and all(r["snippet"] for r in res_gen)
    faq = next((r for r in res_gen if "faq" in r["path"].lower()), None)
    assert faq is not None and "押金" in faq["snippet"] and "健康证" in faq["snippet"]


# ---- search_chat_history ----
def test_search_chat_history(ctx):
    ctx.store.add_message("demo-r001", "customer", "我想晚上跑兼职")
    ctx.store.add_message("demo-r002", "customer", "兼职有底薪吗")
    ctx.store.add_message("demo-r001", "agent", "好的，东站有晚班")
    cur = ok(call_tool(ctx, "search_chat_history", {"query": "兼职"}))
    assert [r["contact_id"] for r in cur] == ["demo-r001"]
    assert cur[0]["role"] == "customer" and "T" in cur[0]["time"]
    assert "只能查当前" in err(call_tool(ctx, "search_chat_history", {"query": "兼职", "scope": "all"}))
    ctx.actor = "human"
    allr = ok(call_tool(ctx, "search_chat_history", {"query": "兼职", "scope": "all"}))
    assert {r["contact_id"] for r in allr} == {"demo-r001", "demo-r002"}
    assert "scope" in err(call_tool(ctx, "search_chat_history", {"query": "兼职", "scope": "x"}))


# ---- check_job_available ----
def test_check_job_filters_full_and_paused(ctx):
    res = ok(call_tool(ctx, "check_job_available", {"limit": 50}))
    ids = {j["id"] for j in res["jobs"]}
    assert ids == {"hz-xh-001", "hz-sc-002", "sh-hp-004", "sh-xh-005"}
    assert {j["id"]: j["remaining"] for j in res["jobs"]}["sh-xh-005"] == 1
    assert "招满" in ok(call_tool(ctx, "check_job_available", {"job_id": "hz-bj-003"}))["note"]
    assert "paused" in ok(call_tool(ctx, "check_job_available", {"job_id": "sh-pd-006"}))["note"]
    shift = ok(call_tool(ctx, "check_job_available", {"city": "上海", "shift": "兼职"}))
    assert [j["id"] for j in shift["jobs"]] == ["sh-xh-005"]
    full_kw = ok(call_tool(ctx, "check_job_available", {"city": "杭州", "keyword": "星光大道"}))
    assert full_kw["total"] == 0 and full_kw["unavailable"][0]["id"] == "hz-bj-003"
    assert "招满" in full_kw["note"]
    assert "底薪" in full_kw["unavailable"][0]["details"]
    xh = next(j for j in res["jobs"] if j["id"] == "hz-xh-001")
    assert xh["requirements"] and "300" in xh["details"]
    full_by_id = ok(call_tool(ctx, "check_job_available", {"job_id": "hz-bj-003"}))
    assert full_by_id["unavailable"][0]["id"] == "hz-bj-003" and "details" in full_by_id["unavailable"][0]


def test_check_job_empty_catalog_signal(ctx):
    for f in ctx.workspace.jobs_dir.glob("*.md"):
        f.unlink()
    res = ok(call_tool(ctx, "check_job_available", {"limit": 20}))
    assert res["total"] == 0 and res["catalog_empty"] is True
    assert "可放宽" not in res["note"]


def test_check_job_sorted_by_near(ctx, monkeypatch):
    ctx.config["amap_key"] = "test"
    calls = []

    def fake_geocode(_ctx, address, city=None):
        calls.append(address)
        return (120.2130, 30.2900) if "东站" in address else None

    monkeypatch.setattr(amap_query, "geocode", fake_geocode)
    res = ok(call_tool(ctx, "check_job_available", {"city": "杭州", "near": "杭州东站附近"}))
    assert [j["id"] for j in res["jobs"]] == ["hz-sc-002", "hz-xh-001"]
    assert res["jobs"][0]["distance_km"] < 1 < res["jobs"][1]["distance_km"]
    near = ok(call_tool(ctx, "check_job_available", {"city": "杭州", "near": "杭州东站附近", "max_km": 3}))
    assert [j["id"] for j in near["jobs"]] == ["hz-sc-002"]


def test_check_job_near_without_key(ctx):
    res = ok(call_tool(ctx, "check_job_available", {"city": "杭州", "near": "杭州东站"}))
    assert len(res["jobs"]) == 2 and "高德 key" in res["note"]
    assert "distance_km" not in res["jobs"][0]


# ---- handoff_human ----
def test_handoff_sets_human(ctx):
    res = ok(call_tool(ctx, "handoff_human", {"reason": "骑手要求约面试", "urgency": "high"}))
    assert res["status"] == "human"
    assert ctx.store.conversation("demo-r001")["status"] == "human"
    assert ctx.store.handoffs()[0]["urgency"] == "high"
    ev = ctx.store.messages("demo-r001")[-1]
    assert ev["role"] == "system" and ev["kind"] == "event"
    assert ev["meta"]["event"] == "handoff" and ev["meta"]["reason"] == "骑手要求约面试"
    assert "urgency" in err(call_tool(ctx, "handoff_human", {"reason": "x", "urgency": "asap"}))


# ---- send_message ----
def test_send_message(ctx):
    ch = ctx.channels["web"]
    # 1) 新版结构化 messages 数组：单气泡保留内部换行，多气泡按 pause 档位顺序发送
    r_struct = ok(call_tool(ctx, "send_message", {
        "messages": [
            {"text": "好嘞", "pause": "none"},
            {"text": "地址如下：\n杭州东站西广场", "pause": "brief"},
        ],
        "continuing": False,
    }))
    assert r_struct["bubbles"] == 2 and r_struct["continuing"] is False
    assert ch.calls[-1] == ("text", "demo-r001", "好嘞<sep>地址如下：\n杭州东站西广场")

    # 2) 兼容旧版纯文本入参（不含 <sep> 时普通换行保留在单条气泡内，不拆成多条气泡）
    res = ok(call_tool(ctx, "send_message", {"text": "您好\n东站晚班还有名额"}))
    assert res["bubbles"] == 1
    assert ch.calls[-1] == ("text", "demo-r001", "您好\n东站晚班还有名额")

    res_sep = ok(call_tool(ctx, "send_message", {"text": "好嘞<sep>地址如下：\n杭州东站西广场"}))
    assert res_sep["bubbles"] == 2
    assert ch.calls[-1] == ("text", "demo-r001", "好嘞<sep>地址如下：\n杭州东站西广场")
    # Tool Schema 暴露结构化 messages 数组与 continuing，不再教模型手写 <sep>
    assert "<sep>" not in TOOLS["send_message"].description
    assert "messages" in TOOLS["send_message"].parameters["properties"]
    assert "continuing" in TOOLS["send_message"].parameters["properties"]
    assert "兼容按换行" not in TOOLS["send_message"].description

    # 3) 校验结构化 messages 非法入参：空气泡 / 缺 text 被拒绝，历史遗留 pause 字段兼容忽略
    assert "不能为空" in err(call_tool(ctx, "send_message", {
        "messages": [{"text": "   "}],
    }))
    assert "text" in err(call_tool(ctx, "send_message", {
        "messages": [{"pause": "brief"}],
    }))
    legacy_pause = ok(call_tool(ctx, "send_message", {
        "messages": [{"text": "首条", "pause": "brief"}, {"text": "二条", "pause": "forever"}],
    }))
    assert legacy_pause["bubbles"] == 2

    # 4) 真实 WebChannel（send_one_text 路径）：验证逐条入库、保留气泡内换行与 delivered 回执
    from core.channels_adapter import WebChannel

    web_ch = WebChannel(ctx.store, ctx.workspace, config={"bubble_delay": 0})
    web_ctx = ToolContext(workspace=ctx.workspace, store=ctx.store, channels={"web": web_ch}, contact_id="demo-r002")
    r1 = ok(call_tool(web_ctx, "send_message", {"messages": [{"text": "您好\n东站晚班还有名额", "pause": "none"}]}))
    assert (r1["bubbles"], r1["delivered"], r1["interrupted"]) == (1, 1, False)
    r2 = ok(call_tool(web_ctx, "send_message", {
        "messages": [
            {"text": "好嘞", "pause": "none"},
            {"text": "地址如下：\n杭州东站西广场", "pause": "natural"},
        ],
    }))
    assert (r2["bubbles"], r2["delivered"], r2["interrupted"]) == (2, 2, False)
    saved = [m["text"] for m in ctx.store.messages("demo-r002") if m["role"] == "agent"]
    assert saved == ["您好\n东站晚班还有名额", "好嘞", "地址如下：\n杭州东站西广场"]


def test_send_message_drops_internal_bubbles_and_preserves_business_approval(ctx):
    result = ok(call_tool(ctx, "send_message", {"messages": [
        {"text": "回复还在等人工确认发送。", "pause": "none"},
        {"text": "预支需要站长审批。", "pause": "natural"},
        {"text": "消息正在审批。", "pause": "brief"},
    ]}))
    assert result["bubbles"] == 1
    assert ctx.channels["web"].calls == [("text", "demo-r001", "预支需要站长审批。")]


def test_send_message_legacy_all_internal_has_one_fallback(ctx):
    result = ok(call_tool(ctx, "send_message", {
        "text": "更正回复和转人工请求都在等人工确认。<sep>已暂存。<sep>审批中。"
    }))
    assert result["sent"] and result["bubbles"] == 1
    assert ctx.channels["web"].calls == [("text", "demo-r001", "我帮你看下。")]


@pytest.mark.parametrize(
    "text",
    [
        "**底薪** 2000",
        "# 岗位",
        "收到<sep># 站点地址",
        "```\nx\n```",
        "| 岗位 | 名额 |\n|---|---|",
        "收到<sep>| 岗位 | 名额 |\n|---|---|",
        "  ",
        "<sep>",
        "<sep> \n <sep>",
    ],
)
def test_send_message_rejects(ctx, text):
    err(call_tool(ctx, "send_message", {"text": text}))
    assert ctx.channels["web"].calls == []


# ---- send_file ----
def test_send_file(ctx):
    listing = ok(call_tool(ctx, "send_file", {}))
    names = {f["name"] for f in listing["files"]}
    assert {"入职须知.md", "岗位一览.txt"} <= names
    res = ok(call_tool(ctx, "send_file", {"path": "入职须知.md", "caption": "请查收"}))
    kind, cid, path, caption = ctx.channels["web"].calls[0]
    assert (kind, cid, caption) == ("file", "demo-r001", "请查收") and Path(path).name == "入职须知.md"
    assert res["file"] == "入职须知.md"


@pytest.mark.parametrize("path", ["../clients/demo-r002.md", "/etc/passwd", "不存在.pdf"])
def test_send_file_rejects_outside(ctx, path):
    assert "不能发送" in err(call_tool(ctx, "send_file", {"path": path}))
    assert ctx.channels["web"].calls == []


# ---- amap_query ----
def test_amap_without_key(ctx):
    assert err(call_tool(ctx, "amap_query", {"action": "geocode", "address": "杭州东站"})) == "未配置高德 key"
    assert amap_query.geocode(ctx, "杭州东站") is None


def test_amap_geocode_and_distance(ctx, monkeypatch):
    ctx.config["amap_key"] = "k"
    seen = []

    def fake_urlopen(url, timeout=None):
        seen.append((url, timeout))
        parsed = urllib.parse.urlparse(url)
        q = urllib.parse.parse_qs(parsed.query)
        assert q["key"] == ["k"]
        if parsed.path == "/v3/geocode/geo":
            body = {"status": "1", "geocodes": [{"formatted_address": "浙江省杭州市上城区杭州东站", "province": "浙江省",
                                                  "city": "杭州市", "district": "上城区", "location": "120.2128,30.2906",
                                                  "level": "兴趣点", "adcode": "330102"}]}
        elif parsed.path == "/v3/distance":
            body = {"status": "1", "results": [{"origin_id": "1", "dest_id": "1", "distance": "7300", "duration": "1260"}]}
        else:
            body = {"status": "0", "info": "INVALID_PARAMS"}
        return io.BytesIO(json.dumps(body).encode())

    monkeypatch.setattr(amap_query.urllib.request, "urlopen", fake_urlopen)
    geo = ok(call_tool(ctx, "amap_query", {"action": "geocode", "address": "杭州东站", "city": "杭州"}))
    assert geo == {"results": [{"formatted_address": "浙江省杭州市上城区杭州东站", "province": "浙江省", "city": "杭州市",
                                "district": "上城区", "location": "120.2128,30.2906", "level": "兴趣点"}]}
    assert seen[0][1] == 8
    assert amap_query.geocode(ctx, "杭州东站", "杭州") == (120.2128, 30.2906)
    dist = ok(call_tool(ctx, "amap_query", {"action": "distance", "origins": "120.14,30.27",
                                            "destination": "120.21,30.29", "type": 1}))
    assert dist["results"][0] == {"origin_index": 1, "distance_m": 7300, "distance_km": 7.3, "duration_min": 21}
    assert "INVALID_PARAMS" in err(call_tool(ctx, "amap_query", {"action": "reverse_geocode", "location": "1,2"}))
    assert "缺少参数" in err(call_tool(ctx, "amap_query", {"action": "search_poi"}))
    assert "action" in err(call_tool(ctx, "amap_query", {"action": "teleport"}))


# ---- get_rider_profile / update_rider_profile ----
def test_rider_profile_read(ctx):
    res = ok(call_tool(ctx, "get_rider_profile", {}))
    fields = {f["name"]: f for f in res["fields"]}
    assert res["id"] == "demo-r001" and "沟通摘要" in res["body"]
    assert fields["id"]["editable"] is False and fields["stage"]["value"] == "新线索"
    assert "待面试" in fields["stage"]["options"]
    assert fields["next_followup"]["value"] == "2026-11-22"
    json.dumps(res, ensure_ascii=False)
    assert "只能操作当前" in err(call_tool(ctx, "get_rider_profile", {"contact_id": "demo-r002"}))
    ctx.actor = "human"
    assert "不存在" in err(call_tool(ctx, "get_rider_profile", {"contact_id": "demo-x999"}))


def test_rider_profile_rejects(ctx):
    ctx.actor = "human"
    path = ctx.workspace.client_path("demo-r002")
    before = path.read_text(encoding="utf-8")
    args = {"contact_id": "demo-r002"}
    assert "非空" in err(call_tool(ctx, "update_rider_profile", args))
    assert "非空" in err(call_tool(ctx, "update_rider_profile", {**args, "updates": {}}))
    assert "不可修改" in err(call_tool(ctx, "update_rider_profile", {**args, "updates": {"channel": "qq"}}))
    assert "只能取" in err(call_tool(ctx, "update_rider_profile", {**args, "updates": {"stage": "已录用"}}))
    assert "未知字段" in err(call_tool(ctx, "update_rider_profile", {**args, "updates": {"salary": 1}}))
    assert "日期" in err(call_tool(ctx, "update_rider_profile", {**args, "updates": {"next_followup": "下周"}}))
    assert path.read_text(encoding="utf-8") == before


def test_rider_profile_update(ctx):
    events = []
    ctx.store.subscribe(events.append)
    res = ok(call_tool(ctx, "update_rider_profile", {"updates": {
        "stage": "已推荐岗位", "intended_job": "hz-sc-002", "next_followup": "2026-11-25", "health_cert": "是"}}))
    assert res["updated"] == {"stage": "已推荐岗位", "intended_job": "hz-sc-002",
                              "next_followup": "2026-11-25", "health_cert": True}
    doc = parse_doc(ctx.workspace.client_path("demo-r001"))
    assert doc.meta["stage"] == "已推荐岗位" and doc.meta["health_cert"] is True
    assert "## 变更记录" in doc.body and "招聘阶段：新线索 → 已推荐岗位" in doc.body
    assert any({"type": "contact", "contact_id": "demo-r001"}.items() <= ev.items() for ev in events)


def test_unknown_headcount_is_available(ctx):
    """名额为空（待确认）的在招岗位照常返回，并提示需核实。"""
    from core.workspace import dump_doc, parse_doc
    p = next(ctx.workspace.jobs_dir.glob("*.md"))
    doc = parse_doc(p)
    doc.meta.update(status="open", headcount=None, filled=None)
    p.write_text(dump_doc(doc), encoding="utf-8")
    r = call_tool(ctx, "check_job_available", {"job_id": doc.id})
    assert r["ok"], r
    jobs = r["result"]["jobs"] if isinstance(r["result"], dict) else r["result"]
    assert jobs and jobs[0]["remaining"] is None and jobs[0]["quota"]


def test_rider_bubbles_strip_copied_colleague_marker():
    from plugins.messaging.send_message import rider_message_bubbles

    items = rider_message_bubbles([{"text": "【同事已发】不需要交钱的"}, {"text": "回复还在等人工确认发送"},
                                   {"text": "给骑手的回复和人工核实请求均待确认。"}])
    assert items == [{"text": "不需要交钱的"}]
