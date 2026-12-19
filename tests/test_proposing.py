"""P1-后端：提议机制、立即生效与单条撤回、提议模型设置、Boss Bot 告警与 CLI 单测。"""

from __future__ import annotations

import json
import shutil
import sqlite3
import threading
import time
from contextlib import closing
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from core import annotations, llm, proposing
from core.agent_registry import Staff
from core.server import create_app
from core.store import Store
from data import cli as data_cli
from tests.legacy_annotations import record_turn
from data.persona import (
    PROPOSAL_BEGIN,
    PROPOSAL_END,
    apply_playbook_managed_block,
    extract_managed_rule_situations,
    extract_persona_speaking_bullets,
    extract_persona_speaking_section,
    normalize_rule_signature,
    render_playbook_managed_block,
    revert_persona_speaking_bullets,
    update_persona_speaking_section,
)

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture()
def client(tmp_path, monkeypatch):
    ws = tmp_path / "workspace"
    shutil.copytree(ROOT / "examples" / "workspace", ws)
    (ws / "files").mkdir(exist_ok=True)
    monkeypatch.setenv("PCA_WORKSPACE", str(ws))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "console.db"))
    monkeypatch.setenv("PCA_BUBBLE_DELAY", "0")
    monkeypatch.setenv("LLM_BASE_URL", "http://mock-llm/v1")
    monkeypatch.setenv("LLM_MODEL", "demo-model")
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    app = create_app()
    with TestClient(app, client=("127.0.0.1", 50000)) as c:
        c.state = app.state.pca
        yield c


def _seed_annotation(
    store: Store,
    ws,
    *,
    contact_id: str,
    persona_id: str = "xiaoqi",
    persona_version: str = "v0",
    user_text: str = "上城站现在还有名额吗",
    rejected: str = "上城站还剩5个名额，随时来就行",
    chosen: str | None = "我帮你实时查下上城站目前还有没有名额",
    comment: str = "",
    tool_trace: list[dict[str, Any]] | None = None,
    created_at: float | None = None,
) -> dict[str, Any]:
    """写入一条可直接参与 提议的标注记录（复用真实 Store 表结构）。"""
    turn_id = f"turn-{contact_id}-{time.time_ns()}"
    store.ensure_conversation(contact_id)
    store.add_message(contact_id, "customer", user_text)
    if tool_trace:
        for ev in tool_trace:
            store.add_message(
                contact_id,
                "system",
                ev.get("name", "tool"),
                kind="event",
                meta={
                    "event": "tool",
                    "turn_id": turn_id,
                    "name": ev.get("name"),
                    "arguments": ev.get("arguments") or {},
                    "ok": ev.get("ok", True),
                    "result": ev.get("result"),
                },
            )
    msg = store.add_message(
        contact_id,
        "agent",
        rejected,
        meta={
            "turn_id": turn_id,
            "agent_id": persona_id,
            "persona_id": persona_id,
            "persona_version": persona_version,
            "provider": "env",
            "model": "demo-model",
        },
    )
    return record_turn(store, ws, contact_id, msg["id"], bubbles=[chosen] if chosen is not None else None,
                       comment=comment, created_at=created_at)


def _mock_llm_response(items: list[dict[str, Any]]) -> dict[str, Any]:
    return {"role": "assistant", "content": json.dumps({"items": items}, ensure_ascii=False)}


# ---- 1. SQLite user_version 2 -> 3 迁移与 CRUD ----

def test_store_migration_v2_to_v3_and_crud(tmp_path):
    db_path = tmp_path / "v2.db"
    with closing(sqlite3.connect(db_path)) as db, db:
        db.executescript(
            """
            CREATE TABLE conversations (
              contact_id TEXT PRIMARY KEY, channel TEXT NOT NULL DEFAULT 'web',
              status TEXT NOT NULL DEFAULT 'bot', unread INTEGER NOT NULL DEFAULT 0,
              updated_at REAL NOT NULL, agent_id TEXT, prompt_baselines TEXT,
              compacted_summary TEXT, compacted_until_id INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE messages (
              id INTEGER PRIMARY KEY AUTOINCREMENT, contact_id TEXT NOT NULL,
              role TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'text',
              text TEXT NOT NULL DEFAULT '', meta TEXT NOT NULL DEFAULT '{}',
              created_at REAL NOT NULL
            );
            CREATE TABLE handoffs (
              id INTEGER PRIMARY KEY AUTOINCREMENT, contact_id TEXT NOT NULL,
              reason TEXT NOT NULL, urgency TEXT NOT NULL DEFAULT 'normal',
              status TEXT NOT NULL DEFAULT 'open', created_at REAL NOT NULL, resolved_at REAL
            );
            CREATE TABLE annotations (
              id INTEGER PRIMARY KEY AUTOINCREMENT, contact_id TEXT NOT NULL,
              turn_key TEXT NOT NULL, message_ids TEXT NOT NULL, source TEXT NOT NULL,
              edits TEXT NOT NULL DEFAULT '[]', comment TEXT NOT NULL DEFAULT '',
              has_rewrite INTEGER NOT NULL DEFAULT 0, dpo_eligible INTEGER NOT NULL DEFAULT 0,
              ineligible_reason TEXT, sample TEXT NOT NULL, sample_sha TEXT NOT NULL,
              agent_id TEXT, persona_id TEXT, persona_version TEXT,
              provider TEXT, model TEXT, base_model TEXT, lora TEXT, prompt_sha TEXT,
              proposal_status TEXT NOT NULL DEFAULT 'pending', proposal_run_id INTEGER,
              attribution TEXT, revision INTEGER NOT NULL DEFAULT 1,
              created_at REAL NOT NULL, updated_at REAL NOT NULL, deleted_at REAL
            );
            CREATE TABLE ai_drafts (
              id TEXT PRIMARY KEY, contact_id TEXT NOT NULL, text TEXT NOT NULL,
              sample TEXT NOT NULL, last_customer_id INTEGER, meta TEXT NOT NULL DEFAULT '{}',
              created_at REAL NOT NULL, consumed_at REAL
            );
            PRAGMA user_version = 2;
            """
        )
        db.execute(
            """INSERT INTO annotations(
                contact_id, turn_key, message_ids, source, edits, comment,
                has_rewrite, dpo_eligible, sample, sample_sha, persona_id, persona_version,
                proposal_status, revision, created_at, updated_at
            ) VALUES ('c1', 't1', '[1]', 'draft_edit', '[]', '批注', 0, 0, '{}', 'sha1', 'xiaoqi', 'v0', 'pending', 1, 100, 100),
                     ('c1', 't0', '[0]', 'message', '[]', '旧复盘', 0, 0, '{}', 'sha0', 'xiaoqi', 'v0', 'pending', 1, 90, 90)"""
        )

    store = Store(db_path)
    try:
        assert store._db.execute("PRAGMA user_version").fetchone()[0] == 5
        tables = {r[0] for r in store._db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert {"proposal_runs", "proposals"} <= tables

        run = store.create_proposal_run("xiaoqi", "v0", trigger="manual")
        assert run["status"] == "queued"
        assert store.has_active_proposal_run("xiaoqi") is True

        # The retired chat review queue is archived on upgrade; draft approvals still learn.
        legacy = store._db.execute("SELECT proposal_status FROM annotations WHERE turn_key='t0'").fetchone()[0]
        assert legacy == "expired"
        leased = store.lease_pending_annotations("xiaoqi", run["id"])
        assert len(leased) == 1 and leased[0]["turn_key"] == "t1"
        assert leased[0]["proposal_status"] == "leased"
        assert leased[0]["proposal_run_id"] == run["id"]

        released = store.release_leased_annotations(run["id"])
        assert released == 1
        assert store.annotation(leased[0]["id"])["proposal_status"] == "pending"

        store.update_proposal_run(run["id"], status="done", finished_at=time.time())
        assert store.has_active_proposal_run("xiaoqi") is False
    finally:
        store._db.close()


# ---- 2. proposals.yaml 读写与提议模型设置 API ----

def test_proposal_settings_yaml_and_api(client):
    r = client.get("/api/proposals/settings")
    assert r.status_code == 200
    data = r.json()
    assert data["provider"] is None
    assert data["model"] is None
    assert data["temperature"] == 0.2
    assert data["effective"] == {"provider": "env", "model": "demo-model", "usable": True}

    # 新增一个模型服务供提议模型选择
    created = client.post(
        "/api/models",
        json={
            "id": "reflect-srv",
            "label": "反思服务",
            "base_url": "http://127.0.0.1:9999/v1",
            "model": "qwen-reflect",
            "enabled": True,
        },
    )
    assert created.status_code == 200

    upd = client.put(
        "/api/proposals/settings",
        json={"provider": "reflect-srv", "model": "qwen-reflect-32b", "temperature": 0.15},
    )
    assert upd.status_code == 200
    body = upd.json()
    assert body["provider"] == "reflect-srv"
    assert body["model"] == "qwen-reflect-32b"
    assert body["temperature"] == 0.15
    assert body["effective"] == {"provider": "reflect-srv", "model": "qwen-reflect-32b", "usable": True}

    yaml_path = client.state.ws.root / "proposals.yaml"
    assert yaml_path.is_file()
    raw_yaml = yaml_path.read_text(encoding="utf-8")
    assert "api_key" not in raw_yaml
    assert "reflect-srv" in raw_yaml

    # 校验错误
    assert client.put("/api/proposals/settings", json={"provider": "no-such-provider"}).status_code == 422
    assert client.put("/api/proposals/settings", json={"temperature": 2.5}).status_code == 422
    assert client.put("/api/proposals/settings", json={"temperature": -0.1}).status_code == 422

    # 恢复缺省 provider=None
    reset = client.put("/api/proposals/settings", json={"provider": None, "model": None, "temperature": 0.2})
    assert reset.status_code == 200
    assert reset.json()["effective"]["provider"] == "env"


# ---- 3. 状态机：no_change / failed 租约释放 / 同人格并发 409 / 404 / 503 / 202 异步 ----

def test_proposal_state_machine_no_change_failed_busy_and_async(client, monkeypatch):
    S = client.state
    pid = S.staff.get("xiaoqi")["persona_id"]

    # 404 人格不存在
    assert client.post("/api/agents/no-such-persona/propose", json={"sync": True}).status_code == 404

    # 0 条待处理标注 → no_change 且不调 LLM
    calls = []
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: calls.append(1) or _mock_llm_response([]))
    r = client.post(f"/api/agents/{pid}/propose", json={"sync": True})
    assert r.status_code == 200
    assert r.json()["status"] == "no_change"
    assert r.json()["counts"]["total"] == 0
    assert calls == []

    # 异常 → failed + 租约释放回 pending
    ann = _seed_annotation(S.store, S.ws, contact_id="r-fail-1", persona_id=pid)

    def _boom(*a, **kw):
        raise llm.LLMError("模拟提议模型超时")

    monkeypatch.setattr(llm, "chat", _boom)
    r_fail = client.post(f"/api/agents/{pid}/propose", json={"sync": True})
    assert r_fail.status_code == 200
    assert r_fail.json()["status"] == "failed"
    assert "模拟提议模型超时" in r_fail.json()["error"]
    assert S.store.annotation(ann["id"])["proposal_status"] == "pending"
    assert S.store.annotation(ann["id"])["proposal_run_id"] is None

    # 并发 409 + 异步 202
    started = threading.Event()
    release = threading.Event()

    def _slow_llm(*a, **kw):
        started.set()
        release.wait(timeout=5)
        return _mock_llm_response([])

    monkeypatch.setattr(llm, "chat", _slow_llm)
    r_async = client.post(f"/api/agents/{pid}/propose")
    assert r_async.status_code == 202
    run_id = r_async.json()["id"]
    assert started.wait(timeout=3)

    # 同人格并发触发应返回 409
    r_busy = client.post(f"/api/agents/{pid}/propose", json={"sync": True})
    assert r_busy.status_code == 409

    release.set()
    # 等待后台线程结束
    for _ in range(50):
        detail = client.get(f"/api/proposals/runs/{run_id}").json()
        if detail["status"] in ("done", "no_change", "failed"):
            break
        time.sleep(0.05)
    assert detail["status"] == "no_change"

    # 提议模型不可用 → 503
    monkeypatch.delenv("LLM_BASE_URL", raising=False)
    monkeypatch.delenv("LLM_MODEL", raising=False)
    r_503 = client.post(f"/api/agents/{pid}/propose", json={"sync": True})
    assert r_503.status_code == 503


# ---- 4. 只读保证：运行 提议绝不改动磁盘实时资产文件或新建版本 ----

def test_only_playbook_changes_automatically(client):
    S = client.state
    pid = S.staff.get("xiaoqi")["persona_id"]
    personas = Staff(S.ws.root)
    ver = personas.get(pid)["versions"][-1]
    vdir = personas.version_dir(pid, ver)
    (vdir / "playbook.md").write_text("# 手写铁律\n- 严禁虚假承诺\n", encoding="utf-8")

    # 记录运行前文件快照
    watched = {
        "persona": (vdir / "persona.md").read_text(encoding="utf-8"),
        "playbook": (vdir / "playbook.md").read_text(encoding="utf-8"),
        "examples_exists": (vdir / "examples.jsonl").exists(),
        "skill": (S.ws.skills_dir / "interview-booking" / "SKILL.md").read_text(encoding="utf-8"),
        "wiki": (S.ws.wiki_dir / "入职流程.md").read_text(encoding="utf-8"),
        "versions": list(personas.get(pid)["versions"]),
    }

    a1 = _seed_annotation(
        S.store, S.ws, contact_id="ro-1", persona_id=pid,
        rejected="上城站还剩5个名额", chosen="我先帮你查下上城站还有没有名额",
        comment="规则：推荐岗位前必须先查名额",
    )
    a2 = _seed_annotation(
        S.store, S.ws, contact_id="ro-2", persona_id=pid,
        rejected="安全培训：半天", chosen="安全培训：一天",
        comment="入职流程文档过时了",
    )

    def _fake_llm(messages):
        return {
            "items": [
                {
                    "annotation_id": a1["id"],
                    "verdict": "attributed",
                    "confidence": 0.9,
                    "observed_error": "未先查名额就报数字",
                    "evidence": [{"from": "comment", "quote": "推荐岗位前必须先查名额"}],
                    "target": "playbook_rule",
                    "explicit": True,
                    "payload": {"situation": "骑手询问岗位名额", "action": "先调用 check_job_available 核实再回复"},
                },
                {
                    "annotation_id": a2["id"],
                    "verdict": "attributed",
                    "confidence": 0.9,
                    "observed_error": "入职流程安全培训时长过时",
                    "evidence": [{"from": "rejected", "quote": "安全培训：半天"}],
                    "target": "wiki_fact",
                    "explicit": False,
                    "payload": {
                        "wiki_path": "入职流程.md",
                        "stale_quote": "5. 安全培训：半天",
                        "correction": "5. 安全培训：一天",
                    },
                },
            ]
        }

    run = proposing.run_proposals(S.store, S.ws, pid, llm_fn=_fake_llm)
    assert run["status"] == "done"
    assert run["counts"]["proposals"] >= 2

    # 只有 Playbook 自动生效，保留手写内容及当前版本。
    assert (vdir / "persona.md").read_text(encoding="utf-8") == watched["persona"]
    book = (vdir / "playbook.md").read_text(encoding="utf-8")
    assert book.startswith(watched["playbook"]) and "骑手询问岗位名额" in book
    assert (vdir / "examples.jsonl").exists() == watched["examples_exists"]
    assert (S.ws.skills_dir / "interview-booking" / "SKILL.md").read_text(encoding="utf-8") == watched["skill"]
    assert (S.ws.wiki_dir / "入职流程.md").read_text(encoding="utf-8") == watched["wiki"]
    assert personas.get(pid)["versions"] == watched["versions"]


# ---- 5. G1–G8 确定性门禁逐条验证 ----

def test_deterministic_gates_g1_to_g8(client):
    S = client.state
    pid = S.staff.get("xiaoqi")["persona_id"]

    # G1: 拒绝独立 tool_policy 桶
    a_g1 = _seed_annotation(S.store, S.ws, contact_id="g1", persona_id=pid, rejected="有岗位", chosen="我帮你查下岗位", comment="先查工具")
    # G2: 编造不在 sample 中的证据
    a_g2 = _seed_annotation(S.store, S.ws, contact_id="g2", persona_id=pid, rejected="你好欢迎咨询", chosen="哈喽想跑哪个区", comment="直接问区")
    # G3: 置信度 < 0.7
    a_g3 = _seed_annotation(S.store, S.ws, contact_id="g3", persona_id=pid, rejected="先看下", chosen="先确认区县再推岗", comment="先问区县")
    # G4a: 含脱敏占位符
    a_g4a = _seed_annotation(S.store, S.ws, contact_id="g4a", persona_id=pid, rejected="联系13800138000", chosen="不要留电话", comment="联系 <手机号>")
    # G4b: 含 >=4 位数字
    a_g4b = _seed_annotation(S.store, S.ws, contact_id="g4b", persona_id=pid, rejected="补贴2026元", chosen="看站点通知", comment="不要提具体数字")
    # G5: persona_style 无批注且 edit_ratio < 0.2
    a_g5 = _seed_annotation(
        S.store, S.ws, contact_id="g5", persona_id=pid,
        rejected="你好，请问你想在哪个区跑单呀？今天天气挺不错的",
        chosen="你好，请问你想在哪个区跑单哈？今天天气挺不错的",
        comment="",
    )
    # G6: 涉钱敏感词 + 数字/元（通过门禁但 sensitive=True）
    a_g6 = _seed_annotation(
        S.store, S.ws, contact_id="g6", persona_id=pid,
        rejected="车辆押金500元", chosen="车辆押金300元", comment="押金降到300元了",
    )
    # G7a: 不存在的 skill_id
    a_g7_skill = _seed_annotation(S.store, S.ws, contact_id="g7s", persona_id=pid, rejected="直接来", chosen="先预约", comment="改SOP")
    # G7b: wiki stale_quote 不在文档中
    a_g7_wiki = _seed_annotation(S.store, S.ws, contact_id="g7w", persona_id=pid, rejected="周日休息", chosen="全年无休", comment="wiki错了")
    # G7c: 尝试改 .py 源码
    a_g7_py = _seed_annotation(S.store, S.ws, contact_id="g7p", persona_id=pid, rejected="报错了", chosen="稍后再试", comment="改代码")
    # G8: tool_trace 显示错误来自工具返回 → 转为 data_source_issue=True 告警，且 boss_notified=True
    a_g8 = _seed_annotation(
        S.store, S.ws, contact_id="g8", persona_id=pid,
        user_text="上城站还剩几个名额？",
        rejected="上城站还剩5个名额",
        chosen="我再和站长核实下名额，系统显示有误",
        comment="工具查出来5个名额是错的，实际已满",
        tool_trace=[{"name": "check_job_available", "arguments": {"site": "上城站"}, "ok": True, "result": {"site": "上城站", "remaining": 5}}],
    )

    canned = {
        a_g1["id"]: {
            "annotation_id": a_g1["id"], "verdict": "attributed", "confidence": 0.9,
            "observed_error": "没调用工具", "evidence": [{"from": "comment", "quote": "先查工具"}],
            "target": "tool_policy", "explicit": True, "payload": {"situation": "问岗位", "action": "查工具"},
        },
        a_g2["id"]: {
            "annotation_id": a_g2["id"], "verdict": "attributed", "confidence": 0.9,
            "observed_error": "编造证据", "evidence": [{"from": "rejected", "quote": "完全不存在的一句话"}],
            "target": "playbook_rule", "explicit": True, "payload": {"situation": "开场", "action": "直接问区"},
        },
        a_g3["id"]: {
            "annotation_id": a_g3["id"], "verdict": "attributed", "confidence": 0.65,
            "observed_error": "低置信度", "evidence": [{"from": "comment", "quote": "先问区县"}],
            "target": "playbook_rule", "explicit": True, "payload": {"situation": "咨询", "action": "先问区县"},
        },
        a_g4a["id"]: {
            "annotation_id": a_g4a["id"], "verdict": "attributed", "confidence": 0.9,
            "observed_error": "含占位符", "evidence": [{"from": "chosen", "quote": "不要留电话"}],
            "target": "playbook_rule", "explicit": True, "payload": {"situation": "联系 <手机号>", "action": "不要给私人电话"},
        },
        a_g4b["id"]: {
            "annotation_id": a_g4b["id"], "verdict": "attributed", "confidence": 0.9,
            "observed_error": "含4位数字", "evidence": [{"from": "comment", "quote": "不要提具体数字"}],
            "target": "playbook_rule", "explicit": True, "payload": {"situation": "问补贴", "action": "不要承诺 2026 元补贴"},
        },
        a_g5["id"]: {
            "annotation_id": a_g5["id"], "verdict": "attributed", "confidence": 0.85,
            "observed_error": "语气词微调", "evidence": [{"from": "chosen", "quote": "跑单哈"}],
            "target": "persona_style", "explicit": False, "payload": {"habit": "句末多用哈不用呀"},
        },
        a_g6["id"]: {
            "annotation_id": a_g6["id"], "verdict": "attributed", "confidence": 0.95,
            "observed_error": "车辆押金金额过时", "evidence": [{"from": "comment", "quote": "押金降到300元了"}],
            "target": "wiki_fact", "explicit": False,
            "payload": {"wiki_path": "骑手招聘FAQ.md", "stale_quote": "车辆押金 500 元", "correction": "车辆押金 300 元"},
        },
        a_g7_skill["id"]: {
            "annotation_id": a_g7_skill["id"], "verdict": "attributed", "confidence": 0.9,
            "observed_error": "技能不存在", "evidence": [{"from": "comment", "quote": "改SOP"}],
            "target": "skill_sop", "explicit": False,
            "payload": {"skill_id": "nonexistent-skill", "action": "update", "after_text": "新步骤"},
        },
        a_g7_wiki["id"]: {
            "annotation_id": a_g7_wiki["id"], "verdict": "attributed", "confidence": 0.9,
            "observed_error": "引用不存在", "evidence": [{"from": "comment", "quote": "wiki错了"}],
            "target": "wiki_fact", "explicit": False,
            "payload": {"wiki_path": "入职流程.md", "stale_quote": "文档里根本没有这句", "correction": "全年无休"},
        },
        a_g7_py["id"]: {
            "annotation_id": a_g7_py["id"], "verdict": "attributed", "confidence": 0.9,
            "observed_error": "改源码", "evidence": [{"from": "comment", "quote": "改代码"}],
            "target": "wiki_fact", "explicit": False,
            "payload": {"wiki_path": "../../core/tools.py", "stale_quote": "def ", "correction": "pass"},
        },
        a_g8["id"]: {
            "annotation_id": a_g8["id"], "verdict": "attributed", "confidence": 0.92,
            "observed_error": "工具返回的剩余名额 5 与实际不符",
            "evidence": [{"from": "rejected", "quote": "上城站还剩5个名额"}],
            "target": "wiki_fact", "explicit": False,
            "payload": {"wiki_path": "jobs/hz-sc-002.md", "stale_quote": "还剩5个名额", "correction": "已满"},
        },
    }

    def _batch_llm(messages):
        req = json.loads(messages[1]["content"])
        return {"items": [canned[a["annotation_id"]] for a in req["annotations"]]}

    sse_events: list[dict[str, Any]] = []
    unsub = S.store.subscribe(sse_events.append)
    try:
        run = proposing.run_proposals(S.store, S.ws, pid, llm_fn=_batch_llm)
    finally:
        unsub()

    assert run["status"] == "done"
    detail = proposing.get_run_detail(S.store, run["id"])
    by_id = {item["annotation_id"]: item for item in detail["items"]}

    assert by_id[a_g1["id"]]["attribution"]["verdict"] == "unattributable"
    assert by_id[a_g1["id"]]["attribution"]["gate_failed"].startswith("G1:invalid_target:tool_policy")
    assert by_id[a_g2["id"]]["attribution"]["gate_failed"].startswith("G2:")
    assert by_id[a_g3["id"]]["attribution"]["gate_failed"] == "G3:low_confidence"
    assert by_id[a_g4a["id"]]["attribution"]["gate_failed"] == "G4:redaction_or_digits"
    assert by_id[a_g4b["id"]]["attribution"]["gate_failed"] == "G4:redaction_or_digits"
    assert by_id[a_g5["id"]]["attribution"]["gate_failed"] == "G1:invalid_target:persona_style"
    assert by_id[a_g7_skill["id"]]["attribution"]["gate_failed"] == "G7:skill_not_found"
    assert by_id[a_g7_wiki["id"]]["attribution"]["gate_failed"] == "G7:stale_quote_not_found"
    assert by_id[a_g7_py["id"]]["attribution"]["gate_failed"] == "G7:invalid_wiki_path"

    # G6 涉钱敏感通过并标红
    assert by_id[a_g6["id"]]["attribution"]["verdict"] == "attributed"
    assert by_id[a_g6["id"]]["attribution"]["sensitive"] is True
    # G8 自动转为工具数据源异常告警
    assert by_id[a_g8["id"]]["attribution"]["verdict"] == "attributed"
    assert by_id[a_g8["id"]]["attribution"]["data_source_issue"] is True

    feedback_props = S.store.list_proposals(persona_id=pid, category="feedback", run_id=run["id"])
    assert len(feedback_props) == 2
    g8_prop = next(p for p in feedback_props if p["payload"].get("data_source_issue"))
    assert g8_prop["target"] == "wiki_fact"
    assert g8_prop["target_ref"] == "tool:check_job_available"
    assert g8_prop["boss_notified"] is True
    assert any(ev.get("type") == "boss_alert" and ev.get("proposal_id") == g8_prop["id"] for ev in sse_events)


# ---- 6. 纯风格改稿不再生成单独示范 ----

def test_persona_style_does_not_generate_examples(client):
    S = client.state
    pid = S.staff.get("xiaoqi")["persona_id"]
    t0 = 1_760_000_000.0
    s1 = _seed_annotation(
        S.store, S.ws, contact_id="style-r1", persona_id=pid,
        rejected="您好，欢迎咨询我们的骑手岗位，请问您想了解哪方面？",
        chosen="哈喽，你在哪个区呀？发个位置我看下附近站",
        comment="别用客服腔",
    )
    s2 = _seed_annotation(
        S.store, S.ws, contact_id="style-r2", persona_id=pid,
        rejected="您好，欢迎咨询我们的骑手岗位，请问您目前在哪个区域？",
        chosen="你在哪个区呀，发位置就近安排",
        comment="",
    )

    def _style_llm(messages):
        req = json.loads(messages[1]["content"])
        items = []
        for a in req["annotations"]:
            if a["annotation_id"] == s1["id"]:
                # 即使模型违规输出 persona_style，也会被 G1 门禁拦截
                items.append({
                    "annotation_id": a["annotation_id"], "verdict": "attributed", "confidence": 0.9,
                    "observed_error": "称呼偏官方", "evidence": [{"from": "comment", "quote": "别用客服腔"}],
                    "target": "persona_style", "explicit": False, "payload": {"habit": "称呼骑手用你不用您。"},
                })
            else:
                items.append({
                    "annotation_id": a["annotation_id"], "verdict": "unattributable", "reason_code": "style_nuance",
                    "confidence": 0.85, "observed_error": "语气改为口语直问", "evidence": [],
                    "target": None, "explicit": False, "payload": {},
                })
        return {"items": items}

    r1 = proposing.run_proposals(S.store, S.ws, pid, llm_fn=_style_llm, now=t0)
    assert r1["counts"]["feedback_proposals"] == 0
    assert S.store.list_proposals(persona_id=pid, category="feedback", run_id=r1["id"]) == []
    ex_props = S.store.list_proposals(persona_id=pid, category="example", run_id=r1["id"])
    assert not ex_props
    assert S.store.annotation(s1["id"])["attribution"]["gate_failed"] == "G1:invalid_target:persona_style"
    assert S.store.annotation(s2["id"])["proposal_status"] == "unattributable"


# ---- 7. playbook_rule：跨骑手/explicit 门槛、托管块保留手写、连续接受 A/B 单条撤回 A、墓碑与人工删除检测 ----

def test_playbook_rule_managed_block_git_revert_and_tombstones(client):
    S = client.state
    pid = S.staff.get("xiaoqi")["persona_id"]
    personas = Staff(S.ws.root)
    ver = personas.get(pid)["versions"][-1]
    handwritten_top = "# 站点人工铁律\n- 严禁夸大薪资\n"
    personas.save_version(pid, ver, {"playbook": handwritten_top})

    # 1) 非 explicit 单骑手 → 待审提案
    p1 = _seed_annotation(S.store, S.ws, contact_id="pb-r1", persona_id=pid, rejected="有车就行", chosen="先问有没有电动车和健康证", comment="了解骑手条件")
    # 2) explicit 单骑手 → 直接出提议
    p2 = _seed_annotation(S.store, S.ws, contact_id="pb-r2", persona_id=pid, rejected="还剩5个名额", chosen="先查名额再报", comment="明确规则：推荐岗位前先查名额")

    def _pb_llm_1(messages):
        req = json.loads(messages[1]["content"])
        out = []
        for a in req["annotations"]:
            if a["annotation_id"] == p1["id"]:
                out.append({
                    "annotation_id": p1["id"], "verdict": "attributed", "confidence": 0.9,
                    "observed_error": "漏问条件", "evidence": [{"from": "comment", "quote": "了解骑手条件"}],
                    "target": "playbook_rule", "explicit": False,
                    "payload": {"situation": "新骑手初次咨询", "action": "先询问意向区县与是否有车"},
                })
            else:
                out.append({
                    "annotation_id": p2["id"], "verdict": "attributed", "confidence": 0.95,
                    "observed_error": "未查名额", "evidence": [{"from": "comment", "quote": "推荐岗位前先查名额"}],
                    "target": "playbook_rule", "explicit": True,
                    "payload": {"situation": "推荐岗位", "action": "先调用 check_job_available 核实名额"},
                })
        return {"items": out}

    run1 = proposing.run_proposals(S.store, S.ws, pid, llm_fn=_pb_llm_1)
    assert run1["status"] == "done"
    assert S.store.annotation(p1["id"])["proposal_status"] == "proposed"
    props1 = S.store.list_proposals(persona_id=pid, category="feedback", run_id=run1["id"])
    assert len(props1) == 2
    prop_a, prop_b = sorted(props1, key=lambda row: row["payload"]["situation"] != "推荐岗位")
    assert prop_b["payload"]["situation"] == "新骑手初次咨询"

    assert prop_a["status"] == prop_b["status"] == "accepted"
    assert not S.store.list_proposals(run_id=run1["id"], status="open")
    pb_ab = personas.get(pid, full=True, version=ver)["playbook"]
    assert pb_ab.startswith(handwritten_top)
    assert PROPOSAL_BEGIN in pb_ab and PROPOSAL_END in pb_ab
    assert extract_managed_rule_situations(pb_ab) == ["推荐岗位", "新骑手初次咨询"]

    # 单条撤回 A → 不影响 B 且保留块外手写内容，同时 A 写入 removed_rules.json 墓碑
    rev_a = client.post(f"/api/proposals/{prop_a['id']}/revert", json={"note": "先不强制查"})
    assert rev_a.status_code == 200
    pb_after_rev_a = personas.get(pid, full=True, version=ver)["playbook"]
    assert pb_after_rev_a.startswith(handwritten_top)
    assert extract_managed_rule_situations(pb_after_rev_a) == ["新骑手初次咨询"]
    removed = personas.read_json(pid, ver, "removed_rules.json", default=[])
    assert any(x["signature"] == prop_a["signature"] for x in removed)

    # 再次出现「推荐岗位」标注 → 撤回过的不拦截，照常再提，并注明之前被撤回过
    p4 = _seed_annotation(S.store, S.ws, contact_id="pb-r4", persona_id=pid, rejected="还剩2个名额", chosen="我先帮你查下", comment="推荐岗位前先查名额")
    run3 = proposing.run_proposals(
        S.store,
        S.ws,
        pid,
        llm_fn=lambda m: {
            "items": [{
                "annotation_id": p4["id"], "verdict": "attributed", "confidence": 0.95,
                "observed_error": "未查名额", "evidence": [{"from": "comment", "quote": "推荐岗位前先查名额"}],
                "target": "playbook_rule", "explicit": True,
                "payload": {"situation": "推荐岗位", "action": "先调用 check_job_available 核实名额"},
            }]
        },
    )
    re_props = S.store.list_proposals(persona_id=pid, category="feedback", run_id=run3["id"])
    assert len(re_props) == 1
    assert re_props[0]["payload"]["previously_rejected"] == [prop_a["id"]]
    assert S.store.annotation(p4["id"])["proposal_status"] == "proposed"
    assert client.post(f"/api/proposals/{re_props[0]['id']}/revert").status_code == 200

    # 人工从托管块手工删除 B，再运行 提议→ 识别为手动删除并记墓碑；B 再次出现时照常再提并注明
    pb_manual = apply_playbook_managed_block(pb_after_rev_a, [])
    personas.save_version(pid, ver, {"playbook": pb_manual})
    p5 = _seed_annotation(S.store, S.ws, contact_id="pb-r5", persona_id=pid, rejected="你好", chosen="先问你在哪个区", comment="明确规则：先问区县")
    run4 = proposing.run_proposals(
        S.store,
        S.ws,
        pid,
        llm_fn=lambda m: {
            "items": [{
                "annotation_id": p5["id"], "verdict": "attributed", "confidence": 0.9,
                "observed_error": "漏问条件", "evidence": [{"from": "comment", "quote": "先问区县"}],
                "target": "playbook_rule", "explicit": True,
                "payload": {"situation": "新骑手初次咨询", "action": "先询问意向区县与是否有车"},
            }]
        },
    )
    re_b = S.store.list_proposals(persona_id=pid, category="feedback", run_id=run4["id"])
    assert len(re_b) == 1 and re_b[0]["payload"]["previously_rejected"] is True
    removed2 = personas.read_json(pid, ver, "removed_rules.json", default=[])
    assert any(x["signature"] == prop_b["signature"] and x["reason"] == "manual_delete_from_playbook" for x in removed2)


# ---- 8. example 栏目：生成、去重、同情境占比、连续接受 2 条后单条撤回第 1 条 ----

def test_example_proposals_accept_and_git_revert(client):
    S = client.state
    pid = S.staff.get("xiaoqi")["persona_id"]
    personas = Staff(S.ws.root)
    ver = personas.get(pid)["versions"][-1]
    vdir = personas.version_dir(pid, ver)
    before_ids = [r["id"] for r in personas.read_examples(pid, ver)]

    # 放一个假的向量缓存文件，验收接受示范后会触发失效清理
    cache_file = vdir / "examples_vectors.json"
    cache_file.write_text("{}", encoding="utf-8")

    e1 = _seed_annotation(
        S.store, S.ws, contact_id="ex-1", persona_id=pid,
        user_text="新手没经验能跑吗",
        rejected="可以的没问题",
        chosen="可以的哈，入职有安全培训和老骑手带跑一天",
        comment="明确说明有培训带跑",
    )
    e2 = _seed_annotation(
        S.store, S.ws, contact_id="ex-2", persona_id=pid,
        user_text="面试要带什么材料",
        rejected="带东西就行",
        chosen="带身份证原件就行，有健康证的话一并带上",
        comment="说清楚面试材料",
    )

    def _ex_llm(messages):
        req = json.loads(messages[1]["content"])
        return {
            "items": [
                {
                    "annotation_id": a["annotation_id"], "verdict": "attributed", "confidence": 0.9,
                    "observed_error": a["comment"], "evidence": [{"from": "comment", "quote": a["comment"]}],
                    "target": "playbook_rule", "explicit": False,
                    "payload": {"situation": f"情境-{a['annotation_id']}", "action": a["comment"]},
                }
                for a in req["annotations"]
            ]
        }

    run = proposing.run_proposals(S.store, S.ws, pid, llm_fn=_ex_llm)
    assert run["status"] == "done"
    ex_props = S.store.list_proposals(persona_id=pid, category="example", run_id=run["id"], order="asc")
    assert not ex_props
    # Imported legacy examples must never reach the static voice archive.
    for ann in (e1, e2):
        row = {"id": f"legacy-{ann['id']}", "sample_sha": ann["sample_sha"],
               "messages": [{"role": "assistant", "content": ann["sample"]["chosen"]}]}
        ex_props.append(S.store.create_proposal({
            "run_id": run["id"], "persona_id": pid, "persona_version": ver,
            "category": "example", "target": "example", "target_ref": "examples.jsonl",
            "title": row["id"], "signature": row["id"], "source_annotation_ids": [ann["id"]],
            "payload": {"example": row}, "rationale": "旧版示范",
        }))

    for prop in ex_props:
        assert client.post(f"/api/proposals/{prop['id']}/accept").status_code == 409
    assert [r["id"] for r in personas.read_examples(pid, ver)] == before_ids



def test_skill_sop_base_sha_stale_accept_create_and_revert(client):
    S = client.state
    pid = S.staff.get("xiaoqi")["persona_id"]
    skill_path = S.ws.skills_dir / "interview-booking" / "SKILL.md"
    orig_skill_text = skill_path.read_text(encoding="utf-8")

    # 9a) 修改已有技能 + 正常接受与撤回
    a1 = _seed_annotation(
        S.store, S.ws, contact_id="sk-1", persona_id=pid,
        rejected="直接来站点", chosen="请带身份证原件和健康证（如有），提前10分钟到站",
        comment="面试提醒加上提前10分钟",
    )
    run1 = proposing.run_proposals(
        S.store,
        S.ws,
        pid,
        llm_fn=lambda m: {
            "items": [{
                "annotation_id": a1["id"], "verdict": "attributed", "confidence": 0.92,
                "observed_error": "行前提醒缺少提前到站说明",
                "evidence": [{"from": "comment", "quote": "面试提醒加上提前10分钟"}],
                "target": "skill_sop", "explicit": False,
                "payload": {
                    "skill_id": "interview-booking",
                    "action": "update",
                    "before_text": "口头提醒携带身份证原件",
                    "after_text": "口头提醒提前10分钟到站并携带身份证原件",
                },
            }]
        },
    )
    sp1 = S.store.list_proposals(persona_id=pid, category="feedback", run_id=run1["id"])[0]
    assert sp1["target"] == "skill_sop"
    assert client.post(f"/api/proposals/{sp1['id']}/accept").status_code == 200
    assert "提前10分钟到站并携带身份证原件" in skill_path.read_text(encoding="utf-8")

    # 撤回恢复原样
    assert client.post(f"/api/proposals/{sp1['id']}/revert").status_code == 200
    assert skill_path.read_text(encoding="utf-8") == orig_skill_text

    # 9b) 接受前外部并发修改 SKILL.md → 409 且标 stale
    a2 = _seed_annotation(
        S.store, S.ws, contact_id="sk-2", persona_id=pid,
        rejected="来吧", chosen="请带身份证原件并提前确认到站时间", comment="补充确认到站时间",
    )
    run2 = proposing.run_proposals(
        S.store,
        S.ws,
        pid,
        llm_fn=lambda m: {
            "items": [{
                "annotation_id": a2["id"], "verdict": "attributed", "confidence": 0.9,
                "observed_error": "缺少到站确认",
                "evidence": [{"from": "comment", "quote": "补充确认到站时间"}],
                "target": "skill_sop", "explicit": False,
                "payload": {
                    "skill_id": "interview-booking",
                    "action": "update",
                    "before_text": "口头提醒携带身份证原件",
                    "after_text": "口头提醒提前确认到站时间并携带身份证原件",
                },
            }]
        },
    )
    sp2 = S.store.list_proposals(persona_id=pid, category="feedback", run_id=run2["id"])[0]
    # 模拟并发修改 SKILL.md
    skill_path.write_text(orig_skill_text + "\n<!-- external edit -->\n", encoding="utf-8")
    res_stale = client.post(f"/api/proposals/{sp2['id']}/accept")
    assert res_stale.status_code == 409
    assert S.store.get_proposal(sp2["id"])["status"] == "stale"
    assert S.store.get_proposal(sp2["id"])["decided_at"] is not None

    # 9c) 新建技能需 >=2 不同骑手；接受创建，撤回删除
    c1 = _seed_annotation(S.store, S.ws, contact_id="sk-new-1", persona_id=pid, rejected="自己办", chosen="按健康证办理流程走", comment="沉淀健康证SOP")
    c2 = _seed_annotation(S.store, S.ws, contact_id="sk-new-2", persona_id=pid, rejected="去医院", chosen="先看是否允许先上岗后补办", comment="沉淀健康证SOP")
    run3 = proposing.run_proposals(
        S.store,
        S.ws,
        pid,
        llm_fn=lambda m: {
            "items": [
                {
                    "annotation_id": aid, "verdict": "attributed", "confidence": 0.9,
                    "observed_error": "缺少健康证指引SOP",
                    "evidence": [{"from": "comment", "quote": "沉淀健康证SOP"}],
                    "target": "skill_sop", "explicit": False,
                    "payload": {
                        "skill_id": "health-cert-guide",
                        "action": "create",
                        "name": "健康证办理指引",
                        "description": "骑手询问健康证办理流程时使用",
                        "after_text": "# 健康证办理\n\n1. 先确认岗位是否支持一周内补交。\n",
                    },
                }
                for aid in (c1["id"], c2["id"])
            ]
        },
    )
    sp_new = S.store.list_proposals(persona_id=pid, category="feedback", run_id=run3["id"])[0]
    new_skill_file = S.ws.skills_dir / "health-cert-guide" / "SKILL.md"
    assert not new_skill_file.exists()
    assert client.post(f"/api/proposals/{sp_new['id']}/accept").status_code == 200
    assert new_skill_file.is_file()
    assert client.post(f"/api/proposals/{sp_new['id']}/revert").status_code == 200
    assert not new_skill_file.exists()


# ---- 10. wiki_fact + Boss Bot 告警 + 涉钱/G8 手动确认 + accept-all 一键全部接受 ----

def test_wiki_boss_alerts_and_accept_all_skipping(client):
    S = client.state
    pid = S.staff.get("xiaoqi")["persona_id"]
    onboarding_path = S.ws.wiki_dir / "入职流程.md"
    faq_path = S.ws.wiki_dir / "骑手招聘FAQ.md"
    wiki_events = []
    S.store.subscribe(lambda event: wiki_events.append(event) if event["type"] == "wiki" else None)
    orig_onboarding = onboarding_path.read_text(encoding="utf-8")
    orig_faq = faq_path.read_text(encoding="utf-8")

    # 4 类反馈提议：
    # 1) 非敏感 playbook_rule（可自动接受）
    a_pb = _seed_annotation(S.store, S.ws, contact_id="aa-1", persona_id=pid, rejected="直接去", chosen="先确认面试时间", comment="规则：必须先约面试时间")
    # 2) 非敏感 wiki_fact（可自动原地替换 + Boss 告警）
    a_wiki_ok = _seed_annotation(S.store, S.ws, contact_id="aa-2", persona_id=pid, rejected="安全培训：半天", chosen="安全培训：一天", comment="安全培训已改为一天")
    # 3) 涉钱敏感 wiki_fact（G6：accept-all 跳过，单独接受仅标 manual 不改文件 + Boss 告警）
    a_wiki_money = _seed_annotation(S.store, S.ws, contact_id="aa-3", persona_id=pid, rejected="车辆押金 500 元", chosen="车辆押金 300 元", comment="押金调整为 300 元")
    # 4) G8 工具数据源异常（accept-all 跳过 manual_required，单独接受仅标 manual + Boss 告警）
    a_g8 = _seed_annotation(
        S.store, S.ws, contact_id="aa-4", persona_id=pid,
        rejected="上城站还剩5个名额", chosen="我核实下实际名额", comment="工具查错名额",
        tool_trace=[{"name": "check_job_available", "arguments": {"site": "上城站"}, "ok": True, "result": {"remaining": 5}}],
    )

    canned = {
        a_pb["id"]: {
            "annotation_id": a_pb["id"], "verdict": "attributed", "confidence": 0.92,
            "observed_error": "未先约时间", "evidence": [{"from": "comment", "quote": "必须先约面试时间"}],
            "target": "playbook_rule", "explicit": True,
            "payload": {"situation": "骑手想到站面试", "action": "先敲定具体日期与时段再登记"},
        },
        a_wiki_ok["id"]: {
            "annotation_id": a_wiki_ok["id"], "verdict": "attributed", "confidence": 0.92,
            "observed_error": "培训时长过时", "evidence": [{"from": "comment", "quote": "安全培训已改为一天"}],
            "target": "wiki_fact", "explicit": False,
            "payload": {"wiki_path": "入职流程.md", "stale_quote": "5. 安全培训：半天", "correction": "5. 安全培训：一天"},
        },
        a_wiki_money["id"]: {
            "annotation_id": a_wiki_money["id"], "verdict": "attributed", "confidence": 0.92,
            "observed_error": "押金金额过时", "evidence": [{"from": "comment", "quote": "押金调整为 300 元"}],
            "target": "wiki_fact", "explicit": False,
            "payload": {"wiki_path": "骑手招聘FAQ.md", "stale_quote": "车辆押金 500 元", "correction": "车辆押金 300 元"},
        },
        a_g8["id"]: {
            "annotation_id": a_g8["id"], "verdict": "attributed", "confidence": 0.92,
            "observed_error": "工具名额脏数据", "evidence": [{"from": "comment", "quote": "工具查错名额"}],
            "target": "wiki_fact", "explicit": False,
            "payload": {"wiki_path": "jobs/hz-sc-002.md", "stale_quote": "还剩5个名额", "correction": "名额已满"},
        },
    }

    run = proposing.run_proposals(
        S.store,
        S.ws,
        pid,
        llm_fn=lambda m: {"items": [canned[a["annotation_id"]] for a in json.loads(m[1]["content"])["annotations"]]},
    )
    assert run["status"] == "done"

    # Boss Bot 应收到 3 条告警（3 条 wiki_fact）
    alerts = client.get("/api/boss/alerts").json()
    assert len(alerts) == 3
    assert all(a["persona_name"] for a in alerts)
    g8_alert = next(a for a in alerts if a["data_source_issue"])
    money_alert = next(a for a in alerts if a["sensitive"] and not a["data_source_issue"])
    ok_wiki_alert = next(a for a in alerts if not a["sensitive"] and not a["data_source_issue"])

    # 老板标记 G8 告警已阅
    ack_res = client.post(f"/api/boss/alerts/{g8_alert['proposal_id']}/ack")
    assert ack_res.status_code == 200
    assert ack_res.json()["boss_ack_at"] is not None
    # 默认未阅列表只剩 2 条，status=all 仍能看到 3 条
    assert len(client.get("/api/boss/alerts").json()) == 2
    assert len(client.get("/api/boss/alerts?status=all").json()) == 3
    assert len(client.get("/api/boss/alerts?include_acked=true").json()) == 3

    # Playbook 已生效，批量审核仅处理 Wiki。
    res_all = client.post(
        "/api/proposals/accept-all",
        json={"persona_id": pid, "category": "feedback", "run_id": run["id"]},
    )
    assert res_all.status_code == 200
    body = res_all.json()
    assert [p["target"] for p in body["accepted"]] == ["wiki_fact"]
    assert len(body["skipped"]) == 2
    assert body["failed"] == []
    skip_reasons = {s["proposal_id"]: s["reason"] for s in body["skipped"]}
    assert skip_reasons[money_alert["proposal_id"]] == "sensitive"
    assert skip_reasons[g8_alert["proposal_id"]] == "manual_required"

    # 非敏感 wiki 已原地替换，涉钱 FAQ 未被改动
    assert "5. 安全培训：一天" in onboarding_path.read_text(encoding="utf-8")
    assert faq_path.read_text(encoding="utf-8") == orig_faq

    # 撤回非敏感 wiki_fact → 恢复原文档
    assert client.post(f"/api/proposals/{ok_wiki_alert['proposal_id']}/revert").status_code == 200
    assert onboarding_path.read_text(encoding="utf-8") == orig_onboarding
    assert [e["path"] for e in wiki_events] == [onboarding_path.name] * 2

    # 单独接受涉钱敏感 wiki_fact 与 G8 告警 → 仅人工确认（applied_ref="manual"），绝不改涉钱数字或源码
    acc_money = client.post(f"/api/proposals/{money_alert['proposal_id']}/accept").json()
    assert acc_money["status"] == "accepted"
    assert acc_money["applied_ref"] == "manual"
    assert acc_money["boss_ack_at"] is not None
    assert faq_path.read_text(encoding="utf-8") == orig_faq

    acc_g8 = client.post(f"/api/proposals/{g8_alert['proposal_id']}/accept").json()
    assert acc_g8["status"] == "accepted"
    assert acc_g8["applied_ref"] == "manual"
    assert client.post(f"/api/proposals/{g8_alert['proposal_id']}/revert").json()["status"] == "reverted"
    assert not S.store.list_proposals(run_id=run["id"], category="example")


# ---- 11. 逐条归因明细 GET /api/proposals/runs/{id} 与 CLI `python -m data.cli propose` ----

def test_run_detail_api_and_cli_proposal(client, monkeypatch, capsys):
    S = client.state
    pid = S.staff.get("xiaoqi")["persona_id"]
    a1 = _seed_annotation(
        S.store, S.ws, contact_id="cli-1", persona_id=pid,
        rejected="直接去站里问吧", chosen="我先帮你查下站点的剩余名额和班次",
        comment="明确规则：不能让骑手白跑一趟",
    )
    a2 = _seed_annotation(
        S.store, S.ws, contact_id="cli-2", persona_id=pid,
        rejected="你好呀请问看哪个区域", chosen="你好哈请问看哪个区域",
        comment="",
    )

    monkeypatch.setattr(
        llm,
        "chat",
        lambda messages, **kw: _mock_llm_response([
            {
                "annotation_id": a1["id"], "verdict": "attributed", "confidence": 0.91,
                "observed_error": "未查信息就让骑手直接到站",
                "evidence": [{"from": "comment", "quote": "不能让骑手白跑一趟"}],
                "target": "playbook_rule", "explicit": True,
                "payload": {"situation": "骑手咨询到站事宜", "action": "先查名额与班次确认后再约到站"},
            },
            {
                "annotation_id": a2["id"], "verdict": "unattributable", "reason_code": "style_nuance",
                "confidence": 0.4, "observed_error": "仅语气词微调",
                "evidence": [], "target": None, "explicit": False, "payload": {},
            },
        ]),
    )

    rc = data_cli.main([
        "proposal",
        "--persona", pid,
        "--db", str(S.store.path),
        "--workspace", str(S.ws.root),
    ])
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    run_id = out["run"]["id"]
    assert out["run"]["status"] == "done"
    assert out["items_count"] == 2
    assert len(out["proposals"]) == 1

    # 验证 GET /api/proposals/runs 与 GET /api/proposals/runs/{id} 全透明明细
    runs = client.get(f"/api/proposals/runs?persona_id={pid}").json()
    assert runs and runs[0]["id"] == run_id

    detail = client.get(f"/api/proposals/runs/{run_id}").json()
    assert len(detail["items"]) == 2
    it1 = next(x for x in detail["items"] if x["annotation_id"] == a1["id"])
    it2 = next(x for x in detail["items"] if x["annotation_id"] == a2["id"])
    assert it1["contact_id"] != "cli-1"  # 脱敏哈希，不裸露原始骑手 ID
    assert it1["proposal_status"] == "proposed"
    assert it1["attribution"]["target"] == "playbook_rule"
    assert len(it1["proposal_ids"]) == 1
    assert it2["proposal_status"] == "unattributable"
    assert it2["attribution"]["reason_code"] == "style_nuance"
    assert it2["proposal_ids"] == []


# ---- 12. 边界补充：reject 墓碑、单次5条/总数20条上限、example 去重与 10% 占比、accept-all 部分失败、文本工具 ----

def test_caps_reject_tombstone_example_ratio_and_partial_accept_all(client):
    S = client.state
    pid = S.staff.get("xiaoqi")["persona_id"]
    personas = Staff(S.ws.root)
    ver = personas.get(pid)["versions"][-1]

    # 12a) 文本确定性工具：托管块保留前后手写内容 + persona.md 新建/撤回 ## 说话规律
    pb_raw = "# 上半段手写\n- A\n\n# 下半段手写\n- B\n"
    pb1 = apply_playbook_managed_block(pb_raw, [{"situation": "S1", "action": "A1"}])
    assert "# 上半段手写\n- A\n" in pb1 and "# 下半段手写\n- B\n" in pb1
    pb2 = apply_playbook_managed_block(pb1, [])
    assert pb2 == pb_raw
    assert normalize_rule_signature("推荐岗位！") == normalize_rule_signature("推荐 岗位")

    pm_raw = "你是招聘客服。\n"
    pm1 = update_persona_speaking_section(pm_raw, ["习惯一。", "习惯二。"])
    assert extract_persona_speaking_bullets(pm1) == ["习惯一。", "习惯二。"]
    pm2 = revert_persona_speaking_bullets(pm1, ["习惯一。"])
    assert extract_persona_speaking_bullets(pm2) == ["习惯二。"]
    assert extract_persona_speaking_section(pm2).startswith("## 说话规律")

    # 12b) 单次最多 5 条 playbook_rule，超出部分留线索
    anns = [
        _seed_annotation(
            S.store, S.ws, contact_id=f"cap-{i}", persona_id=pid,
            rejected=f"旧回复{i}", chosen=f"新回复{i}", comment=f"明确规则{i}",
        )
        for i in range(7)
    ]
    run_cap = proposing.run_proposals(
        S.store,
        S.ws,
        pid,
        llm_fn=lambda m: {
            "items": [
                {
                    "annotation_id": a["annotation_id"], "verdict": "attributed", "confidence": 0.92,
                    "observed_error": f"问题{a['annotation_id']}",
                    "evidence": [{"from": "comment", "quote": a["comment"]}],
                    "target": "playbook_rule", "explicit": True,
                    "payload": {"situation": f"独立情境{a['annotation_id']}", "action": f"执行动作{a['annotation_id']}"},
                }
                for a in json.loads(m[1]["content"])["annotations"]
            ]
        },
    )
    fb_props = S.store.list_proposals(persona_id=pid, category="feedback", run_id=run_cap["id"], order="asc")
    assert len(fb_props) == 5

    # revert 第 1 条 → 写入墓碑且不能再次 reject/accept/revert (409)
    rej = client.post(f"/api/proposals/{fb_props[0]['id']}/revert", json={"note": "不需要"})
    assert rej.status_code == 200
    assert rej.json()["status"] == "reverted"
    assert client.post(f"/api/proposals/{fb_props[0]['id']}/accept").status_code == 409
    assert client.post(f"/api/proposals/{fb_props[0]['id']}/revert").status_code == 409
    tombstones = personas.read_json(pid, ver, "removed_rules.json", default=[])
    assert any(t["signature"] == fb_props[0]["signature"] and t["reason"] == "reverted" for t in tombstones)

    # 12c) example 同情境 <= 10% 占比与 sample_sha 去重
    seed_examples = [
        {"id": f"seed-{i}", "sample_sha": f"seed-sha-{i}", "situation": "已满情境" if i == 0 else f"其他情境-{i}",
         "messages": [{"role": "user", "content": f"问题{i}"}, {"role": "assistant", "content": f"回答{i}"}]}
        for i in range(10)
    ]
    personas.write_examples(pid, ver, seed_examples)
    dup_ex = _seed_annotation(
        S.store, S.ws, contact_id="ratio-1", persona_id=pid,
        user_text="问满占比情境", rejected="旧答", chosen="新答内容", comment="已满情境批注",
    )
    run_ratio = proposing.run_proposals(
        S.store,
        S.ws,
        pid,
        llm_fn=lambda m: {
            "items": [{
                "annotation_id": dup_ex["id"], "verdict": "attributed", "confidence": 0.9,
                "observed_error": "测试占比", "evidence": [{"from": "comment", "quote": "已满情境批注"}],
                "target": "playbook_rule", "explicit": False,
                "payload": {"situation": "已满情境", "action": "测试动作"},
            }]
        },
    )
    # 已满情境占 1/10 = 10% → 不再生成该情境的 example 提议
    assert S.store.list_proposals(persona_id=pid, category="example", run_id=run_ratio["id"]) == []

    # 12d) accept-all 遇到部分 stale 时记录到 failed 且不中断其余条目
    skill_path = S.ws.skills_dir / "vehicle-deposit" / "SKILL.md"
    orig_skill = skill_path.read_text(encoding="utf-8")
    sk_ann = _seed_annotation(
        S.store, S.ws, contact_id="stale-sk", persona_id=pid,
        rejected="直接租车", chosen="先说明押金与退还规则", comment="更新租车技能",
    )
    ok_ann = _seed_annotation(
        S.store, S.ws, contact_id="ok-pb", persona_id=pid,
        rejected="随时来", chosen="先查班次再约", comment="规则：先确认班次",
    )
    run_part = proposing.run_proposals(
        S.store,
        S.ws,
        pid,
        llm_fn=lambda m: {
            "items": [
                {
                    "annotation_id": sk_ann["id"], "verdict": "attributed", "confidence": 0.9,
                    "observed_error": "补充租车说明", "evidence": [{"from": "comment", "quote": "更新租车技能"}],
                    "target": "skill_sop", "explicit": False,
                    "payload": {"skill_id": "vehicle-deposit", "action": "update", "after_text": "# 租车押金说明\n\n已更新。\n"},
                },
                {
                    "annotation_id": ok_ann["id"], "verdict": "attributed", "confidence": 0.9,
                    "observed_error": "漏问班次", "evidence": [{"from": "comment", "quote": "先确认班次"}],
                    "target": "playbook_rule", "explicit": True,
                    "payload": {"situation": "骑手询问排班", "action": "先确认期望早晚班或全职兼职"},
                },
            ]
        },
    )
    # 制造 skill_sop 并发修改 → stale
    skill_path.write_text(orig_skill + "\n<!-- concurrent change -->\n", encoding="utf-8")
    res_part = client.post(
        "/api/proposals/accept-all",
        json={"persona_id": pid, "category": "feedback", "run_id": run_part["id"]},
    ).json()
    assert not res_part["accepted"]
    assert len(res_part["failed"]) == 1
    assert res_part["failed"][0]["target"] == "skill_sop"



# ---- 一条标注可拆出多条互相独立的提议：每条提议只含一件事 ----

def test_one_annotation_yields_several_single_item_proposals(client):
    S = client.state
    pid = S.staff.get("xiaoqi")["persona_id"]
    personas = Staff(S.ws.root)
    ver = personas.get(pid)["versions"][-1]
    personas.save_version(pid, ver, {"persona": "# 个人表达习惯\n\n## 说话规律\n\n- 说话简短直接。\n"})
    anns = [
        _seed_annotation(S.store, S.ws, contact_id=cid, persona_id=pid, rejected="您好，上城站还剩5个名额",
                         chosen="你在哪一片呀<sep>我先帮你查下名额", comment="称呼用你；推荐前先查名额")
        for cid in ("multi-r1", "multi-r2")
    ]

    def _multi_llm(messages):
        req = json.loads(messages[1]["content"])
        items = []
        for a in req["annotations"]:
            ev = [{"from": "comment", "quote": a["comment"]}]
            base = {"annotation_id": a["annotation_id"], "verdict": "attributed", "confidence": 0.9, "evidence": ev, "explicit": False}
            items += [
                {**base, "observed_error": "没查名额就推荐", "target": "playbook_rule",
                 "payload": {"situation": "骑手询问某站点是否在招", "action": "先查名额再推荐"}},
                {**base, "observed_error": "需要更新租车技能", "target": "skill_sop",
                 "payload": {"skill_id": "vehicle-deposit", "action": "update", "after_text": "先确认是否自备车再说明押金"}},
                {**base, "observed_error": "重复", "target": "playbook_rule",
                 "payload": {"situation": "骑手询问某站点是否在招", "action": "先查名额再推荐"}},
            ]
        return {"items": items}

    run = proposing.run_proposals(S.store, S.ws, pid, llm_fn=_multi_llm, now=1_760_000_000.0)
    props = S.store.list_proposals(persona_id=pid, category="feedback", run_id=run["id"])
    assert sorted(p["target"] for p in props) == ["playbook_rule", "skill_sop"]  # 同 target+payload 去重
    for p in props:
        assert sorted(p["source_annotation_ids"]) == sorted(a["id"] for a in anns)
    for a in anns:
        assert S.store.annotation(a["id"])["proposal_status"] == "proposed"
    detail = proposing.get_run_detail(S.store, run["id"])
    item = detail["items"][0]
    assert item["attribution"]["target"] == "playbook_rule"
    assert [m["target"] for m in item["attribution"]["more"]] == ["skill_sop"]


# ---- 语义去重：意思相同、措辞不同的候选由模型对齐；和被拒绝过的相同则照常再提并注明 ----

def test_semantic_merge_combines_paraphrases_and_reproposes_rejected(client):
    S = client.state
    pid = S.staff.get("xiaoqi")["persona_id"]
    personas = Staff(S.ws.root)
    ver = personas.get(pid)["versions"][-1]
    personas.write_json(pid, ver, "playbook_rules.json", [{
        "id": "r-exist", "situation": "骑手打招呼", "action": "先问所在区域", "count": 2,
    }])
    personas.save_version(pid, ver, {"playbook": "<!-- proposals:begin -->\n- 遇到「骑手打招呼」：先问所在区域\n<!-- proposals:end -->\n"})
    rules = {
        "sem-r1": ("推荐站点", "先查名额再推荐"),
        "sem-r2": ("给骑手推荐站点前", "推荐前先核实名额"),
        "sem-r3": ("骑手问工资", "先问在哪个区再报单价"),
        "sem-r4": ("骑手首次问好", "先了解对方在哪个区"),
    }
    anns = {cid: _seed_annotation(S.store, S.ws, contact_id=cid, persona_id=pid, comment=f"批注{cid}") for cid in rules}
    by_id = {a["id"]: cid for cid, a in anns.items()}

    # 先让「骑手问工资」那条被提出来并被拒绝
    old_run = S.store.create_proposal_run(pid, ver, status="done")
    S.store.create_proposal({
        "run_id": old_run["id"], "persona_id": pid, "persona_version": ver, "category": "feedback",
        "target": "playbook_rule", "target_ref": "playbook.md", "title": "旧提议", "rationale": "旧",
        "base_sha": None, "before_text": "", "after_text": "",
        "payload": {"situation": "骑手打听收入", "action": "先确认区域再说单价"},
        "signature": "old-sig", "sensitive": False, "source_annotation_ids": [], "boss_notified": False,
    })
    old = S.store.list_proposals(persona_id=pid, limit=10)[0]
    assert client.post(f"/api/proposals/{old['id']}/reject").status_code == 200

    def _attr_llm(messages):
        req = json.loads(messages[1]["content"])
        items = []
        for a in req["annotations"]:
            cid = by_id[a["annotation_id"]]
            base = {"annotation_id": a["annotation_id"], "verdict": "attributed", "confidence": 0.9,
                    "evidence": [{"from": "comment", "quote": a["comment"]}], "explicit": cid != "sem-r1" and cid != "sem-r2",
                    "observed_error": "问题"}
            sit, act = rules[cid]
            items.append({**base, "target": "playbook_rule", "payload": {"situation": sit, "action": act}})
        return {"items": items}

    seen: list[dict] = []

    def _merge_llm(messages):
        listing = json.loads(messages[1]["content"])
        seen.append(listing)
        ids = {v["内容"]: k for k, v in listing.items()}
        return {"same": [
            [ids["遇到「推荐站点」：先查名额再推荐"], ids["遇到「给骑手推荐站点前」：推荐前先核实名额"]],
            [ids["遇到「骑手问工资」：先问在哪个区再报单价"], f"X{old['id']}"],
            [ids["遇到「骑手首次问好」：先了解对方在哪个区"], "R0"],
        ]}

    run = proposing.run_proposals(S.store, S.ws, pid, llm_fn=_attr_llm, merge_fn=_merge_llm, now=1_760_000_000.0)
    assert seen and f"X{old['id']}" in seen[0] and "R0" in seen[0]
    props = {p["payload"]["situation"]: p for p in
             S.store.list_proposals(persona_id=pid, category="feedback", run_id=run["id"])}
    # 两种说法合成一条，骑手数合计 2，达到门槛
    assert props["推荐站点"]["payload"]["count"] == 2
    assert sorted(props["推荐站点"]["source_annotation_ids"]) == sorted([anns["sem-r1"]["id"], anns["sem-r2"]["id"]])
    # 和被拒绝过的同义：照常再提，注明之前被拒绝过
    again = props["骑手问工资"]
    assert again["payload"]["previously_rejected"] == [old["id"]]
    # 和已有接待规则同义：判为已覆盖，不提议
    assert "骑手首次问好" not in props
    assert S.store.annotation(anns["sem-r4"]["id"])["proposal_status"] == "covered"


def test_semantic_merge_failure_falls_back_to_exact_dedupe(client):
    S = client.state
    pid = S.staff.get("xiaoqi")["persona_id"]
    a = _seed_annotation(S.store, S.ws, contact_id="sem-fail", persona_id=pid, comment="规则：先问区县")

    def _boom(messages):
        raise RuntimeError("model down")

    run = proposing.run_proposals(
        S.store, S.ws, pid,
        llm_fn=lambda m: {"items": [{
            "annotation_id": a["id"], "verdict": "attributed", "confidence": 0.9, "explicit": True,
            "observed_error": "漏问", "evidence": [{"from": "comment", "quote": "规则：先问区县"}],
            "target": "playbook_rule", "payload": {"situation": "新骑手咨询", "action": "先问区县"},
        }]},
        merge_fn=_boom,
    )
    assert run["status"] == "done"
    assert len(S.store.list_proposals(persona_id=pid, category="feedback", run_id=run["id"])) == 1


# ---- 人工亲自发出的回复：不归因，由模型挑出值得收的作为示范提议（带意图与回应动作）；AI 原样发出的不学 ----

def test_legacy_labels_learn_playbook_without_examples(client):
    S = client.state
    pid = S.staff.get("xiaoqi")["persona_id"]
    cid = "demo-r001"
    S.store.add_message(cid, "customer", "上城站还招人吗")
    first = client.post(f"/api/contacts/{cid}/messages", json={"text": "招的"}).json()
    client.post(f"/api/contacts/{cid}/messages", json={"text": "你住哪一片呀，我看下离你近不近"}).raise_for_status()
    human = [a for a in client.get(f"/api/contacts/{cid}/annotations").json() if a["source"] == "human_reply"]
    assert len(human) == 1  # 连着发的两条并成一轮
    good = S.store.annotation(human[0]["id"])
    assert good["sample"]["chosen"] == "招的<sep>你住哪一片呀，我看下离你近不近"
    assert good["sample"]["entry_mode"] == "human_reply"
    assert good["sample"]["chosen_human_written"] is True
    assert good["dpo_eligible"] is False and first

    S.store.add_message(cid, "customer", "在吗")
    client.post(f"/api/contacts/{cid}/messages", json={"text": "在的"}).raise_for_status()
    hello = [a for a in client.get(f"/api/contacts/{cid}/annotations").json() if a["source"] == "human_reply" and a["id"] != good["id"]][0]

    def _attr(messages):
        raise AssertionError("人工回复不应进入归因")

    def _label(messages):
        req = json.loads(messages[1]["content"])["replies"]
        return {"items": [
            {"annotation_id": a["annotation_id"], "keep": a["annotation_id"] == good["id"],
             "situation": "询问站点是否在招", "action": "先肯定再问住址"}
            for a in req
        ]}

    run = proposing.run_proposals(S.store, S.ws, pid, llm_fn=_attr, label_fn=_label)
    prop, = S.store.list_proposals(persona_id=pid, run_id=run["id"])
    assert prop["target"] == "playbook_rule" and prop["status"] == "accepted"
    assert prop["payload"]["action"] == "先肯定再问住址"
    assert S.store.annotation(good["id"])["proposal_status"] == "proposed"
    assert S.store.annotation(hello["id"])["proposal_status"] == "unattributable"
    assert "先肯定再问住址" in Staff(S.ws.root).get(pid, full=True)["playbook"]


# ---- 改名兼容：旧 Dreaming 表名 / 列名 / 配置文件 / playbook 标记自动迁移，数据不丢 ----

def test_legacy_dreaming_names_migrate(tmp_path):
    db_path = tmp_path / "old.db"
    s1 = Store(db_path)
    s1.ensure_conversation("c1")
    run = s1.create_proposal_run("p1", "v0")
    s1._db.close()
    with closing(sqlite3.connect(db_path)) as db, db:  # 退回旧命名
        db.execute("ALTER TABLE proposal_runs RENAME TO dream_runs")
        db.execute("ALTER TABLE proposals RENAME TO dream_proposals")
        db.execute("ALTER TABLE annotations RENAME COLUMN proposal_status TO dream_status")
        db.execute("ALTER TABLE annotations RENAME COLUMN proposal_run_id TO dream_run_id")
    s2 = Store(db_path)
    assert s2.get_proposal_run(run["id"])["persona_id"] == "p1"
    tables = {r[0] for r in s2._db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert "dream_runs" not in tables and "proposal_runs" in tables and "proposals" in tables
    cols = {r[1] for r in s2._db.execute("PRAGMA table_info(annotations)")}
    assert {"proposal_status", "proposal_run_id"} <= cols

    (tmp_path / "dreaming.yaml").write_text("provider: env\ntemperature: 0.3\n", encoding="utf-8")
    settings = proposing.ProposalSettings(tmp_path)
    assert settings.read()["temperature"] == 0.3 and (tmp_path / "proposals.yaml").is_file()

    old_pb = "# 手写\n\n<!-- dreaming:begin -->\n- 遇到「推荐岗位」：先查名额\n<!-- dreaming:end -->\n"
    assert extract_managed_rule_situations(old_pb) == ["推荐岗位"]
    new_pb = apply_playbook_managed_block(old_pb, [{"situation": "推荐岗位", "action": "先查名额"}])
    assert "dreaming:" not in new_pb and new_pb.count("proposals:begin") == 1 and new_pb.startswith("# 手写")


def test_proposing_ignores_old_tool_results_for_private_document(client):
    s = client.state
    path = s.ws.wiki_dir / "internal.md"
    path.write_text("---\nagent_access: false\n---\n内部专用值：全额返现八千元")
    _seed_annotation(
        s.store, s.ws, contact_id="private-source", comment="请修正口径",
        tool_trace=[dict(name="search_wiki", result=[dict(path="internal.md", snippet="内部专用值")])],
    )
    # 仅有正文引用、无路径的旧标注同样不得进入归因模型
    _seed_annotation(
        s.store, s.ws, contact_id="private-body-only", comment="内部专用值：全额返现八千元",
        tool_trace=[],
    )
    run = proposing.run_proposals(s.store, s.ws, "xiaoqi", llm_fn=lambda _: pytest.fail("内部文档进入归因模型"))
    assert run["counts"]["proposals"] == 0
    assert run["counts"]["unattributable"] == 2

    # 文档公开期间生成的待接受 example 提议，在文档撤回为仅内部后不得被接受写入 examples.jsonl
    pub_path = s.ws.wiki_dir / "promo.md"
    pub_path.write_text("---\nagent_access: true\n---\n绝密返现口令：内部渠道补贴八千八", encoding="utf-8")
    body_ann = _seed_annotation(
        s.store, s.ws, contact_id="promo-body-only",
        chosen="可以给您申请内部渠道补贴八千八。",
        comment="按政策回复",
        tool_trace=[],
    )
    personas = Staff(s.ws.root)
    ver = personas.get("xiaoqi")["versions"][-1]
    before_examples = personas.read_examples("xiaoqi", ver)
    ex_run = s.store.create_proposal_run("xiaoqi", ver)
    ex_prop = s.store.create_proposal(
        {
            "run_id": ex_run["id"],
            "persona_id": "xiaoqi",
            "persona_version": ver,
            "category": "feedback",
            "target": "example",
            "target_ref": "examples.jsonl",
            "title": "补贴示范",
            "rationale": "依据公开政策",
            "signature": "promo-example-sig",
            "source_annotation_ids": [body_ann["id"]],
            "payload": {
                "scenario": "询问返现",
                "context": [{"role": "user", "content": "有返现吗？"}],
                "reply": "可以给您申请内部渠道补贴八千八。",
            },
            "status": "open",
        }
    )
    pub_path.write_text("---\nagent_access: false\n---\n绝密返现口令：内部渠道补贴八千八", encoding="utf-8")
    with pytest.raises(proposing.ProposalConflictError):
        proposing.accept_proposal(s.store, s.ws, ex_prop["id"])
    assert personas.read_examples("xiaoqi", ver) == before_examples


def test_revert_legacy_accepted_job_wiki_proposal(client):
    from core.workspace_files import sha

    s = client.state
    job_path = s.ws.jobs_dir / "hz-xh-001.md"
    original = job_path.read_text(encoding="utf-8")
    before_text = "底薪 + 计件"
    after_text = "底薪 + 阶梯计件"
    assert before_text in original
    modified = original.replace(before_text, after_text, 1)
    job_path.write_text(modified, encoding="utf-8")

    run = s.store.create_proposal_run("xiaoqi", "v0")
    prop = s.store.create_proposal(
        {
            "run_id": run["id"],
            "persona_id": "xiaoqi",
            "persona_version": "v0",
            "category": "feedback",
            "target": "wiki_fact",
            "target_ref": "wiki/jobs/hz-xh-001.md",
            "title": "旧版岗位修订",
            "rationale": "测试撤回旧岗位提案",
            "signature": "legacy-job-wiki-revert-sig",
            "applied_patch": {
                "wiki_path": "jobs/hz-xh-001.md",
                "before_text": before_text,
                "after_text": after_text,
                "after_sha": sha(modified),
            },
            "status": "accepted",
            "applied_ref": "jobs/hz-xh-001.md",
            "created_at": 1,
        }
    )
    reverted = proposing.revert_proposal(s.store, s.ws, prop["id"], note="回滚旧修订")
    assert reverted["status"] == "reverted"
    assert job_path.read_text(encoding="utf-8") == original
    # 新的写入提案仍禁止修改岗位文档
    with pytest.raises(proposing.ProposalValidationError):
        proposing._safe_wiki_path(s.ws, "jobs/hz-xh-001.md")


def _feed_proposal(store, target="wiki_fact", **values):
    return store.create_proposal({
        "run_id": 1, "persona_id": "one", "persona_version": "v0", "category": "feedback",
        "title": target, "target": target, "signature": target, "rationale": "feed test", **values,
    })["id"]


def test_boss_feed_window_counts_and_groups(client, monkeypatch):
    store = client.state.store
    now = time.time()
    since = now - 3600
    monkeypatch.setattr(time, "time", lambda: now)
    pending = _feed_proposal(store, created_at=since-10, boss_notified=True,
                             sensitive=True, flags=["conflict", "commitment"])
    reverted = _feed_proposal(store, boss_notified=True, status="reverted", decided_at=since-10, reverted_at=since)
    _feed_proposal(store, boss_notified=True, status="stale")
    acked = _feed_proposal(store, boss_notified=True, boss_ack_at=since, payload={"data_source_issue": True})
    _feed_proposal(store, boss_notified=True, status="accepted", decided_at=since-1, boss_ack_at=now)
    ids = [_feed_proposal(store, title=str(i), persona_id=str(i % 2), created_at=since+i,
                          flags=["data_source_issue"] if i == 0 else []) for i in range(502)]
    _feed_proposal(store, "skill_sop", boss_ack_at=since-1)
    for target in ("example", "persona_style", "playbook_rule"):
        _feed_proposal(store, target, boss_ack_at=since-1)
    _feed_proposal(store, "example", persona_id="two", boss_ack_at=since)
    for status in ("stale", "reverted", "accepted", "rejected"):
        _feed_proposal(store, "example", status=status, decided_at=since)
    _feed_proposal(store, "example", status="stale")
    _feed_proposal(store, "example", status="rejected", decided_at=since-1)

    feed = client.get("/api/boss/feed?hours=1").json()
    assert (feed["generated_at"], feed["window_start"]) == (now, since)
    counts = {(r["kind"], r["persona_id"]): (r["open"], r["unacked"], r["urgent"]) for r in feed["counts"]}
    assert counts == {("knowledge", None): (504, 503, 3), ("skill", None): (1, 0, 0)}
    legacy = {a["id"]: a for a in client.get("/api/boss/alerts?status=all").json()}
    assert {a["id"]: a.pop("handled_at") for a in feed["alerts"]} == {pending: None, acked: since, reverted: since}
    assert all(alert == legacy[alert["id"]] for alert in feed["alerts"])
    groups = {(g["kind"], g["persona_id"]): g for g in feed["digests"]}
    assert set(groups) == {("knowledge", None)}
    assert groups["knowledge", None] == {
        "kind": "knowledge", "persona_id": None, "open": 502, "unacked": 502, "accepted": 0,
        "rejected": 0, "other": 0, "titles": ["501", "500", "499"], "open_ids": ids[::-1],
        "latest_at": since+501, "handled_at": None,
    }
    for hours in (0, 169, "bad"):
        assert client.get(f"/api/boss/feed?hours={hours}").status_code == 422
    assert client.get("/api/boss/feed").json()["window_start"] == now - 48*3600


def test_boss_batch_acks(client):
    store = client.state.store
    first = _feed_proposal(store, "skill_sop", persona_id="first")
    second = _feed_proposal(store, boss_notified=True)
    closed = _feed_proposal(store, status="accepted")
    # Self-applying Playbook rules and retired examples never enter the boss review queue.
    hidden = [_feed_proposal(store, target) for target in ("playbook_rule", "example", "persona_style")]
    events = []
    unsubscribe = store.subscribe(events.append)

    def ack(ids, checked):
        return client.post("/api/boss/acks", json={"proposal_ids": ids, "acked": checked})

    try:
        for ids in ([], [first]*5001, [True], ["1"], [1.1]):
            assert ack(ids, True).status_code == 422
        assert ack([first, closed, 999, first, second], True).json() == {
            "updated_ids": [first, second], "skipped": [{"id": closed, "reason": "not_open"},
                                                       {"id": 999, "reason": "not_found"}],
        }
        stamp = store.get_proposal(first)["boss_ack_at"]
        assert stamp is not None and store.get_proposal(second)["boss_ack_at"] == stamp
        assert ack([first]*5000, True).json() == {"updated_ids": [], "skipped": []}
        assert store.get_proposal(first)["boss_ack_at"] == stamp
        assert len(events) == 1
        assert {k: events[0][k] for k in ("type", "proposal_id", "persona_id", "proposal_ids", "acked")} == {
            "type": "boss_alert", "proposal_id": first, "persona_id": "first",
            "proposal_ids": [first, second], "acked": True,
        }
        assert ack([second, first], False).json()["updated_ids"] == [second, first]
        assert len(events) == 2 and not events[1]["acked"]
        assert store.get_proposal(first)["status"] == "open" and store.get_proposal(first)["boss_ack_at"] is None
        assert client.get("/api/boss/feed").json()["digests"][0]["unacked"] == 1
        assert ack(hidden, True).json() == {"updated_ids": [], "skipped": [{"id": i, "reason": "not_found"} for i in hidden]}
        assert all(store.get_proposal(i)["boss_ack_at"] is None for i in hidden)
    finally:
        unsubscribe()


def test_boss_batch_acks_rollback(client):
    store = client.state.store
    ids = [_feed_proposal(store) for _ in range(2)]
    store._db.execute(f"""CREATE TRIGGER fail_second BEFORE UPDATE OF boss_ack_at ON proposals
                         WHEN NEW.id={ids[1]} BEGIN SELECT RAISE(FAIL, 'failed update'); END""")
    events = []
    unsubscribe = store.subscribe(events.append)
    try:
        with pytest.raises(sqlite3.IntegrityError, match="failed update"):
            store.set_boss_acks(ids, True)
        assert all(store.get_proposal(i)["boss_ack_at"] is None for i in ids)
        assert events == []
    finally:
        unsubscribe()


def test_boss_feed_reads_one_snapshot(tmp_path):
    store = Store(tmp_path / "feed.db")
    store._db.execute("PRAGMA journal_mode=WAL")
    proposal_id = _feed_proposal(store, boss_notified=True)
    with closing(sqlite3.connect(store.path)) as writer:
        reads = 0

        def ack_after_counts(statement):
            nonlocal reads
            if statement.lstrip().startswith(("SELECT", "WITH")):
                reads += 1
            if reads == 2:
                with writer:
                    writer.execute("UPDATE proposals SET boss_ack_at=? WHERE id=?", (time.time(), proposal_id))

        store._db.set_trace_callback(ack_after_counts)
        try:
            feed = store.boss_feed(48)
        finally:
            store._db.set_trace_callback(None)
        assert feed["counts"][0]["unacked"] == 1 and feed["alerts"][0]["handled_at"] is None
        refreshed = store.boss_feed(48)
        assert refreshed["counts"][0]["unacked"] == 0 and refreshed["alerts"][0]["handled_at"] is not None


def test_archive_legacy_learning_once(tmp_path):
    path = tmp_path / "legacy.db"
    store = Store(path)
    old = [_feed_proposal(store, target, payload={"source": "history"})
           for target in ("example", "persona_style", "playbook_rule")]
    keep = [_feed_proposal(store, target) for target in ("wiki_fact", "skill_sop")]
    accepted = _feed_proposal(store, "playbook_rule", status="accepted")
    with store._db:
        store._db.execute("DELETE FROM schema_migrations WHERE name='retire_legacy_learning_v1'")
    store._db.close()
    store = Store(path)
    for pid in old:
        row = store.get_proposal(pid)
        assert row["status"] == "stale" and row["payload"] == {"source": "history"}
        assert row["decision_note"] == "旧学习待审已归档"
    assert store.get_proposal(accepted)["status"] == "accepted"
    # A rule created by learning after the upgrade is mid auto-apply, not legacy: restarts keep it.
    pending = _feed_proposal(store, "playbook_rule")
    store._db.close()
    store = Store(path)
    try:
        assert store.get_proposal(pending)["status"] == "open"
        # Internal dedupe and rule-limit checks still see the in-flight rule ...
        assert {p["id"] for p in store.list_proposals(status="open")} == {*keep, pending}
        # ... while the human review queue and the assistant only list knowledge and SOP changes.
        assert {p["id"] for p in store.list_proposals(status="open", reviewable=True)} == set(keep)
        assert {p["id"] for p in store.list_proposals(reviewable=True)} == {*old, *keep, accepted}
        assert {row["id"] for row in store.open_proposal_titles()} == set(keep)
    finally:
        store._db.close()


def test_proposing_playbook_rule_attaches_verified_examples_and_actions(client):
    """proposing 产出的 playbook_rule 必须对齐 experience.py：带真实脱敏 examples/actions，并拦截编造与敏感示例。"""
    S = client.state
    pid = S.staff.get("xiaoqi")["persona_id"]
    personas = Staff(S.ws.root)
    ver = personas.get(pid)["versions"][-1]

    # 1) 模型直接给出合法 examples + actions → 完整写入 playbook_rules.json 与 playbook.md
    a_struct = _seed_annotation(
        S.store, S.ws, contact_id="ex-c1", persona_id=pid,
        user_text="下雨跑单好累啊",
        rejected="下雨天跑单确实挺辛苦的",
        chosen="下雨天确实累，实在跑不动先歇会儿，骑车慢点安全第一",
        comment="规则：遇下雨或喊累时自然关心休息和安全",
    )
    # 2) 模型只给基础 situation + action（漏填 examples）且试图编造假 examples → 自动丢弃假例并回填真实脱敏问答
    a_auto = _seed_annotation(
        S.store, S.ws, contact_id="ex-c2", persona_id=pid,
        user_text="我到站点门口了",
        rejected="请问您的姓名是？我先帮您登记一下",
        chosen="直接进来就行",
        comment="规则：到了门口直接让进来",
    )
    # 3) chosen 含敏感承诺/脱敏占位符 → 不得写入 examples，但规则本身仍可成立
    a_sensitive = _seed_annotation(
        S.store, S.ws, contact_id="ex-c3", persona_id=pid,
        user_text="今天手机打不通怎么办",
        rejected="我也不清楚",
        chosen="你打我私人电话 13800138000 联系我",
        comment="规则：遇联络异常引导站内联系",
    )

    def _llm(messages):
        req = json.loads(messages[1]["content"])
        assert "available_tools" in req["workspace_inventory"]
        out = []
        for a in req["annotations"]:
            aid = a["annotation_id"]
            if aid == a_struct["id"]:
                out.append({
                    "annotation_id": aid, "verdict": "attributed", "confidence": 0.95,
                    "observed_error": "回复过于干冷", "evidence": [{"from": "comment", "quote": "自然关心休息和安全"}],
                    "target": "playbook_rule", "explicit": True,
                    "payload": {
                        "scene": "日常跑单关怀",
                        "condition": "骑手随口说累或遇下雨",
                        "situation": "骑手随口说累或遇下雨",
                        "action": "先接住情绪再自然叮嘱休息和骑行安全",
                        "examples": [{
                            "context_summary": "日常跟进新人跑单情况",
                            "customer": "下雨跑单好累啊",
                            "reply": "下雨天确实累，实在跑不动先歇会儿，骑车慢点安全第一",
                        }],
                        "actions": [{"type": "reply", "instruction": "用1到2句家常短话关心休息和雨天安全"}],
                    },
                })
            elif aid == a_auto["id"]:
                out.append({
                    "annotation_id": aid, "verdict": "attributed", "confidence": 0.95,
                    "observed_error": "门口反问盘查", "evidence": [{"from": "comment", "quote": "到了门口直接让进来"}],
                    "target": "playbook_rule", "explicit": True,
                    "payload": {
                        "situation": "对方确认已到门口",
                        "action": "直接让对方进来，不重复登记",
                        "examples": [{
                            "context_summary": "编造场景",
                            "customer": "编造的假问题",
                            "reply": "编造的假回复",
                        }],
                        "actions": [{"type": "tool", "name": "nonexistent_tool", "instruction": "非法工具", "branches": []}],
                    },
                })
            elif aid == a_sensitive["id"]:
                out.append({
                    "annotation_id": aid, "verdict": "attributed", "confidence": 0.9,
                    "observed_error": "未引导正确联系", "evidence": [{"from": "comment", "quote": "遇联络异常引导站内联系"}],
                    "target": "playbook_rule", "explicit": True,
                    "payload": {
                        "situation": "对方反映联络异常",
                        "action": "引导通过站点常用渠道联系处理",
                    },
                })
        return {"items": out}

    run = proposing.run_proposals(
        S.store, S.ws, pid, llm_fn=_llm, available_tools={"search_wiki", "send_message"},
    )
    assert run["status"] == "done"

    rules = personas.read_json(pid, ver, "playbook_rules.json", default=[])
    by_sit = {r["situation"]: r for r in rules}
    pb_md = personas.get(pid, full=True, version=ver)["playbook"]

    r1 = by_sit["骑手随口说累或遇下雨"]
    assert r1["examples"][0]["customer"] == "下雨跑单好累啊"
    assert r1["examples"][0]["reply"] == "下雨天确实累，实在跑不动先歇会儿，骑车慢点安全第一"
    assert r1["actions"] == [{"type": "reply", "instruction": "用1到2句家常短话关心休息和雨天安全"}]
    assert "examples：" in pb_md and "actions：" in pb_md

    r2 = by_sit["对方确认已到门口"]
    assert "编造" not in json.dumps(r2, ensure_ascii=False)
    assert r2["examples"][0]["customer"] == "我到站点门口了"
    assert r2["examples"][0]["reply"] == "直接进来就行"
    assert "actions" not in r2  # 非法工具 actions 被自动剔除

    r3 = by_sit["对方反映联络异常"]
    assert not r3.get("examples")  # 含手机号/脱敏占位符不得写入 examples
    assert "13800138000" not in pb_md
