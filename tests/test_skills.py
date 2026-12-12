import json
import shutil
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from core import agent_loop, llm
from core.channels_adapter import build_channels
from core.server import create_app
from core.tools import ToolContext, call_tool
from core.workspace import parse_doc

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture()
def client(tmp_path, monkeypatch):
    ws = tmp_path / "workspace"
    shutil.copytree(ROOT / "examples" / "workspace", ws)
    monkeypatch.setenv("PCA_WORKSPACE", str(ws))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "data" / "console.db"))
    monkeypatch.setenv("PCA_BUBBLE_DELAY", "0")
    monkeypatch.setenv("LLM_BASE_URL", "http://mock-llm/v1")
    monkeypatch.setenv("LLM_MODEL", "demo-model")
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    app = create_app()
    with TestClient(app, client=("127.0.0.1", 50000)) as c:
        c.state = app.state.pca
        yield c


def _ctx(client, cid="demo-r001"):
    S = client.state
    return ToolContext(S.ws, S.store, build_channels(S.store, S.ws, S.config), cid, "agent", S.config, S.plugins)


def test_empty_workspace_skills_and_crud(client):
    assert client.get("/api/skills").json() == []
    ctx = _ctx(client)
    for agent_id in ("xiaoqi", "laozhan"):
        staff = client.state.staff.resolve(agent_id)
        assert staff["skills"] == []
        assert "<skills>" not in agent_loop.system_prompt(ctx, ctx.contact_id, staff)
        assert "read_skill" not in {t["function"]["name"] for t in agent_loop.tools_for(ctx, staff)}

    events = []
    unsub = client.state.store.subscribe(events.append)
    created = client.post("/api/skills", json={
        "id": "night-subsidy",
        "name": "夜班补贴说明",
        "description": "骑手咨询夜宵班补贴与排班时间时使用",
        "enabled": True,
        "tools": ["search_wiki", "check_job_available"],
        "body": "# 夜班补贴说明\n\n1. 先查岗位页说明。\n",
    })
    assert created.status_code == 200
    data = created.json()
    assert data["id"] == "night-subsidy" and data["name"] == "夜班补贴说明"
    items = client.get("/api/skills").json()
    assert len(items) == 1 and set(items[0]) == {"id", "name", "description", "enabled", "tools"}
    assert client.get("/api/skills/night-subsidy").json() == data
    skill_md = client.state.ws.skills_dir / "night-subsidy" / "SKILL.md"
    assert skill_md.is_file()
    parsed = parse_doc(skill_md)
    assert parsed.meta["name"] == "夜班补贴说明" and parsed.meta["tools"] == ["search_wiki", "check_job_available"]

    # 重复 ID 与空名称校验
    assert client.post("/api/skills", json={"id": "night-subsidy", "name": "重复"}).status_code == 409
    assert client.post("/api/skills", json={"id": "empty-name", "name": "  "}).status_code == 422

    # 更新字段与启停
    updated = client.put("/api/skills/night-subsidy", json={
        "description": "更新后的触发说明",
        "enabled": False,
        "body": "# 夜班补贴说明\n\n1. 更新后的步骤。\n",
    })
    assert updated.status_code == 200
    u = updated.json()
    assert u["enabled"] is False and u["description"] == "更新后的触发说明" and "更新后的步骤" in u["body"]
    assert u["name"] == "夜班补贴说明"
    assert client.put("/api/skills/night-subsidy", json={"name": " "}).status_code == 422

    # 删除
    assert client.delete("/api/skills/night-subsidy").json() == {"ok": True}
    assert not skill_md.exists()
    assert client.get("/api/skills/night-subsidy").status_code == 404
    assert client.delete("/api/skills/night-subsidy").status_code == 404
    unsub()
    assert any({"type": "skill", "skill_id": "night-subsidy"}.items() <= ev.items() for ev in events)
    assert any({"type": "skill", "skill_id": "night-subsidy", "deleted": True}.items() <= ev.items() for ev in events)


@pytest.mark.parametrize("bad_id", [
    "%2e%2e",
    ".hidden",
    "-dash",
    "_under",
    "a..b$",
    "bad space",
    "nested/skill",
    "..%2Fclients",
    "..%2F..%2Fsecrets.json",
])
def test_skills_reject_invalid_ids_and_path_traversal(client, tmp_path, bad_id):
    with pytest.raises(ValueError):
        client.state.ws.skill_path("..")
    assert client.post("/api/skills", json={"id": "..", "name": "恶意技能"}).status_code == 422
    assert client.get(f"/api/skills/{bad_id}").status_code == 404
    assert client.put(f"/api/skills/{bad_id}", json={"name": "x"}).status_code == 404
    assert client.delete(f"/api/skills/{bad_id}").status_code == 404
    if "%" not in bad_id:
        assert client.post("/api/skills", json={"id": bad_id, "name": "恶意技能"}).status_code == 422

    # 符号链接防穿越：既不列出、也不读改删外部文件
    outside_dir = tmp_path / "outside-skill"
    outside_dir.mkdir(exist_ok=True)
    outside_md = outside_dir / "SKILL.md"
    outside_md.write_text("---\nname: 外部机密\n---\n机密内容", encoding="utf-8")

    client.state.ws.skills_dir.mkdir(exist_ok=True)
    link_dir = client.state.ws.skills_dir / "linked-dir"
    if not link_dir.exists():
        link_dir.symlink_to(outside_dir, target_is_directory=True)

    nested_dir = client.state.ws.skills_dir / "linked-file"
    nested_dir.mkdir(exist_ok=True)
    link_file = nested_dir / "SKILL.md"
    if not link_file.exists():
        link_file.symlink_to(outside_md)

    listed_ids = {s["id"] for s in client.get("/api/skills").json()}
    assert "linked-dir" not in listed_ids and "linked-file" not in listed_ids
    for sid in ("linked-dir", "linked-file"):
        assert client.get(f"/api/skills/{sid}").status_code == 404
        assert client.put(f"/api/skills/{sid}", json={"name": "篡改"}).status_code == 404
        assert client.delete(f"/api/skills/{sid}").status_code == 404
        res = call_tool(_ctx(client), "read_skill", {"skill_id": sid})
        assert res["ok"] is False
    assert "机密内容" in outside_md.read_text(encoding="utf-8")


def test_agent_skills_catalog_injection_and_progressive_read_skill(client, monkeypatch):
    for sid, name in (("test-visit", "到访"), ("test-fee", "费用"), ("test-other", "其他")):
        client.state.ws.create_skill(sid, {
            "name": name, "tools": ["schedule_interview"], "body": "# 测试到访流程",
        })
    assigned = client.patch("/api/agents/xiaoqi", json={"skills": ["test-visit", "test-fee"]})
    assert assigned.status_code == 200
    assert client.patch("/api/agents/xiaoqi", json={"skills": ["no-such-skill"]}).status_code == 422

    seen_turns = []
    replies = iter([
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "call-skill", "function": {"name": "read_skill", "arguments": '{"skill_id": "test-visit"}'}},
            ],
        },
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                # 越权读取未分配给 xiaoqi 的技能应被拦截
                {"id": "call-denied", "function": {"name": "read_skill", "arguments": '{"skill_id": "test-other"}'}},
            ],
        },
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call-send",
                    "function": {
                        "name": "send_message",
                        "arguments": json.dumps(
                            {
                                "messages": [
                                    {
                                        "text": "好的王师傅，明天上午十点在望江站面试\n记得带上身份证原件哈，全程不收押金",
                                        "pause": "none",
                                    }
                                ],
                                "continuing": False,
                            },
                            ensure_ascii=False,
                        ),
                    },
                }
            ],
        },
    ])

    def fake_chat(messages, tools=None, target=None, **kwargs):
        seen_turns.append({"messages": list(messages), "tools": tools})
        return next(replies)

    monkeypatch.setattr(llm, "chat", fake_chat)
    res = agent_loop.run_turn(_ctx(client, "demo-r001"), "demo-r001", force=True)
    assert res["ok"] is True and res["tool_calls"] == 3

    # 1) 系统提示注入可用技能摘要（不含完整 SOP 正文），且不含未分配技能
    sys_prompt = seen_turns[0]["messages"][0]["content"]
    assert "可用业务技能目录" in sys_prompt
    assert "test-visit（到访）" in sys_prompt
    assert "test-fee（费用）" in sys_prompt
    assert "test-other" not in sys_prompt
    assert "# 测试到访流程" not in sys_prompt  # 按需加载：正文不在常驻提示词中
    assert "read_skill" in {t["function"]["name"] for t in seen_turns[0]["tools"]}

    # 2) 第一轮调用 read_skill 后，模型拿到完整 SOP 正文
    tool_msg_ok = json.loads(seen_turns[1]["messages"][-1]["content"])
    assert tool_msg_ok["ok"] is True
    assert "# 测试到访流程" in tool_msg_ok["result"]["body"]
    assert "schedule_interview" in tool_msg_ok["result"]["tools"]

    # 3) 越权读取未授权给该员工的技能被拒绝
    tool_msg_denied = json.loads(seen_turns[2]["messages"][-1]["content"])
    assert tool_msg_denied["ok"] is False and "未启用技能" in tool_msg_denied["error"]

    # 4) 停用技能或将员工 skills 设为空列表后，不再注入目录或暴露 read_skill
    client.put("/api/skills/test-visit", json={"enabled": False})
    prompt_after_disable = agent_loop.system_prompt(_ctx(client, "demo-r001"), "demo-r001")
    assert "test-visit" not in prompt_after_disable
    assert "test-fee" in prompt_after_disable

    client.patch("/api/agents/xiaoqi", json={"skills": []})
    staff_empty = client.state.staff.resolve("xiaoqi")
    assert "可用业务技能目录" not in agent_loop.system_prompt(_ctx(client, "demo-r001"), "demo-r001", staff_empty)
    assert "read_skill" not in {t["function"]["name"] for t in agent_loop.tools_for(_ctx(client, "demo-r001"), staff_empty)}
