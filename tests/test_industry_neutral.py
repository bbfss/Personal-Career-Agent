"""通用预设面向任意行业：实际组装的 prompt 只来自员工职责、Playbook、知识库、SOP 与启用的插件，
不默认带入客服、招聘或骑手背景；显式的骑手预设保留原有业务能力。"""

import json
import re
from contextlib import contextmanager

import pytest
from fastapi.testclient import TestClient

from core import agent_loop
from core.prompt import counterpart, post_tool_voice_reminder
from core.prompt.context_compaction import build_compaction_messages
from core.prompt.system_prompt import render_agent_instruction
from core.server import create_app
from core.tools import ToolContext

# 通用预设里不应出现的行业或岗位假设
INDUSTRY = re.compile("骑手|招聘|客服|站长|站点|车辆|电动车|岗位|面试|入职|求职|押金|健康证|跑单|美团|饿了么")

EXAMPLES = [
    dict(
        workspace=dict(name="悦动健身", description="连锁健身房，销售会员卡和私教课"),
        agent=dict(id="sales", name="小悦", description="负责会员卡和私教课的咨询、报价和续费跟进",
                   playbook="场景：问年卡价格\n怎么做：先问是否学生，再按知识库报价"),
        skill=("renewal", dict(name="会员续费", description="会员到期前的续费流程", body="1. 查到期日\n2. 发续费方案")),
        marker="私教课",
    ),
    dict(
        workspace=dict(name="星河科技行政部", description="公司内部行政服务"),
        agent=dict(id="admin", name="行政小李", description="负责同事的报销、会议室预订和办公用品申领",
                   playbook="场景：问报销多久到账\n怎么做：按知识库说明到账周期，超期转人工"),
        skill=("reimburse", dict(name="费用报销", description="差旅和日常报销", body="1. 核对发票\n2. 提交审批")),
        marker="会议室预订",
    ),
]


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
        yield client, client.app.state.pca


def ok(response):
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.parametrize("example", EXAMPLES, ids=["sales", "admin"])
def test_general_prompt_follows_employee_config_only(root, example):
    with server() as (c, s):
        assert s.ws.preset == "general"
        ws = ok(c.get("/api/workspace"))
        ok(c.patch("/api/workspace", json={"revision": ws["revision"], **example["workspace"]}))
        skill_id, skill = example["skill"]
        s.ws.create_skill(skill_id, skill)
        registry = s.ws.staff_registry(s.store)
        registry.create({**example["agent"], "skills": [skill_id]})
        staff = registry.resolve(example["agent"]["id"])
        cid = ok(c.post("/api/contacts", json={"name": "王先生"}))["id"]
        ctx = ToolContext(s.ws, s.store, plugins=s.plugins, contact_id=cid)

        prompt = agent_loop.system_prompt(ctx, cid, staff)
        tools = agent_loop.tools_for(ctx, staff)
        turn = agent_loop.turn_context(ctx, cid, staff, contact_profile_update="当前联系人：x\n- 称呼：王先生")
        compaction = build_compaction_messages("", [{"role": "customer", "text": "你好"}], preset="general")
        internal = render_agent_instruction("internal", "助理", workspace=ok(c.get("/api/workspace")))

        # 身份职责、业务背景、Playbook 与技能目录都来自配置
        for text in (example["agent"]["name"], example["marker"], example["workspace"]["name"],
                     example["agent"]["playbook"].splitlines()[0], skill["name"]):
            assert text in prompt
        assert "AI 员工" in prompt and "这些资料没写到的行业、身份或流程不要自行假设" in prompt
        assert {t["function"]["name"] for t in tools} >= {
            "send_message", "search_wiki", "handoff_human", "read_skill", "send_map_location",
        }
        assert not {"check_job_available", "schedule_interview"} & {t["function"]["name"] for t in tools}

        send_msg_tool = next(t for t in tools if t["function"]["name"] == "send_message")
        assert "pause" not in json.dumps(send_msg_tool, ensure_ascii=False)
        profile_tools = [t for t in tools if t["function"]["name"] in {"get_customer_profile", "update_customer_profile"}]
        assert len(profile_tools) == 2
        assert "客户" not in json.dumps(profile_tools, ensure_ascii=False)

        everything = json.dumps(
            [prompt, tools, turn, compaction, internal, post_tool_voice_reminder("general")], ensure_ascii=False
        )
        assert not INDUSTRY.findall(everything)


def test_general_runtime_reminders_have_no_industry(root):
    with server() as (_, s):
        preset = s.ws.preset
        assert counterpart(preset) == "对方"
        for text in (agent_loop.EMPTY_REPLY_REMINDER, agent_loop.MISSING_SEND_MESSAGE_EMPTY_REMINDER):
            assert not INDUSTRY.findall(text.replace("骑手", counterpart(preset)))
        default = s.ws.staff_registry(s.store).list()
        assert [a["name"] for a in default] == ["AI 助理"]


def test_general_send_map_location_and_neutral_runtime_wording(root, monkeypatch):
    from plugins.amap import amap_query

    with server() as (c, s):
        assert s.ws.preset == "general"
        cid = ok(c.post("/api/contacts", json={"name": "李女士"}))["id"]
        s.store.add_message(cid, "customer", "你们门店在哪里")

        # 1) 直接传经纬度发通用定位卡片（不依赖岗位）
        res_coords = ok(c.post("/api/tools/send_map_location", json={
            "contact_id": cid,
            "arguments": {
                "title": "悦动健身西湖旗舰店",
                "address": "杭州市西湖区教工路 18 号",
                "longitude": 120.135,
                "latitude": 30.274,
            },
        }))
        assert res_coords["ok"] is True, res_coords
        r = res_coords["result"]
        assert r["delivery"] == "local" and r["title"] == "悦动健身西湖旗舰店" and "job_id" not in r
        assert "position=120.135%2C30.274" in r["map_url"]

        # 2) 只传 title + address 时走高德地理编码
        monkeypatch.setattr(amap_query, "geocode", lambda ctx, addr, city=None: (120.16, 30.25))
        res_addr = ok(c.post("/api/tools/send_map_location", json={
            "contact_id": cid,
            "arguments": {
                "title": "星河科技总部",
                "address": "杭州市滨江区网商路 699 号",
                "city": "杭州",
            },
        }))
        assert res_addr["ok"] is True and res_addr["result"]["title"] == "星河科技总部"

        # 3) 缺少坐标/地址或越权查询时，报错均不泄露“骑手/岗位”等行业词
        bad_loc = ok(c.post("/api/tools/send_map_location", json={
            "contact_id": cid,
            "arguments": {"title": "未知地点"},
        }))
        assert bad_loc["ok"] is False and not INDUSTRY.findall(bad_loc["error"])

        ctx = ToolContext(s.ws, s.store, plugins=s.plugins, contact_id=cid, actor="agent")
        denied = s.plugins.call(ctx, "search_chat_history", {"query": "门店", "scope": "all"})
        assert denied["ok"] is False and "联系人" in denied["error"] and not INDUSTRY.findall(denied["error"])

        # 4) 导出对话使用中性的“联系人”
        exported = c.get(f"/api/contacts/{cid}/export")
        assert exported.status_code == 200
        assert "联系人：你们门店在哪里" in exported.text
        assert "骑手：" not in exported.text and "客户：" not in exported.text


def test_explicit_rider_preset_keeps_rider_business(root, monkeypatch):
    monkeypatch.setenv("PCA_DEMO_PRESET", "rider")
    with server() as (c, s):
        assert s.ws.preset == "rider"
        cid = ok(c.post("/api/contacts", json={"name": "张师傅"}))["id"]
        ctx = ToolContext(s.ws, s.store, plugins=s.plugins, contact_id=cid)
        staff = agent_loop.staff_of(ctx, cid)
        prompt = agent_loop.system_prompt(ctx, cid, staff)
        names = {t["function"]["name"] for t in agent_loop.tools_for(ctx, staff)}
        assert "骑手招聘客服" in prompt and "推荐岗位或解答地点政策前先用 `search_wiki`" in prompt
        assert {"schedule_interview", "send_map_location", "update_rider_profile"} <= names
        assert "check_job_available" not in names
        assert "发定位" in post_tool_voice_reminder("rider") and counterpart("rider") == "骑手"
        assert "[骑手]" in build_compaction_messages("", [{"role": "customer", "text": "在吗"}], preset="rider")[1]["content"]
