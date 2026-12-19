from __future__ import annotations

import json

import pytest

from core import history_import, offline_learning, proposing as p
from core.agent_registry import Staff
from core.store import Store
from core.workspace import Workspace

NOW = 1_800_000_000


@pytest.fixture
def backend(tmp_path):
    ws = Workspace(tmp_path / "workspace")
    ws.wiki_dir.mkdir(parents=True)
    personas = Staff(ws.root)
    for pid in ("one", "two"):
        personas.create({"id": pid, "name": pid, "persona": "## 说话规律\n- 主动询问\n"})
    return Store(tmp_path / "test.db"), ws


def _request(messages):
    return json.loads(messages[-1]["content"])


def _human(store, cid, pid, replies, *, start=NOW, proactive=None, staff_name=""):
    if proactive:
        store.add_message(cid, "human", proactive, created_at=start - 1)
    for i, reply in enumerate(replies):
        question = f"{cid} 可以怎么处理需求{i + 1}？"
        store.add_message(cid, "customer", question, created_at=start + i * 2)
        msg = store.add_message(cid, "human", reply, created_at=start + i * 2 + 1)
        store.upsert_annotation({
            "contact_id": cid, "turn_key": f"human:{msg['id']}", "message_ids": [msg["id"]],
            "source": "human_reply", "persona_id": pid, "persona_version": "v0",
            "sample": {"context": [{"role": "user", "content": question}], "chosen": reply,
                       "human_written": True, "staff_name": staff_name},
            "sample_sha": f"{question}:{reply}",
        })


def _cluster(messages):
    req = _request(messages)
    current = next(iter(req["clusters"]), None)
    return {"items": [
        {"obs_id": row["obs_id"], "cluster_id": current or "new",
         "relation": "same" if current or index else "distinct"}
        for index, row in enumerate(req["observations"])
    ]}


def _fact_map(messages):
    req = _request(messages)
    return {"facts": [
        {"claim": turn["text"], "topic": "配送", "kind": "logistics", "scope_hint": "",
         "quotes": [{"turn": turn["turn"], "text": turn["text"]}]}
        for turn in req["turns"] if turn["role"] == "staff" and not turn["overlap"]
    ]}


def _run(store, ws, pid, map_fn=_fact_map, cluster_fn=_cluster, synth_fn=None, **kwargs):
    def synth(messages):
        req = _request(messages)
        if req["target"] == "wiki_fact":
            return {"action": "create_doc", "after_text": req["facts"][-1]["claim"]}
        return {}
    return p.run_proposals(store, ws, pid, llm_fn=lambda _: {}, merge_fn=lambda _: {"same": []},
                           map_fn=map_fn, cluster_fn=cluster_fn, synth_fn=synth_fn or synth, now=NOW, **kwargs)


def _proposal(store, *, action, after="新事实", before="", wiki_path="rules.md", flags=(), sensitive=False):
    run = store.create_proposal_run("one", "v0")
    return store.create_proposal({
        "run_id": run["id"], "persona_id": "one", "persona_version": "v0", "category": "feedback",
        "target": "wiki_fact", "signature": f"wiki:{run['id']}", "title": "服务规定",
        "rationale": "员工明确表示", "before_text": before, "after_text": after,
        "payload": {"action": action, "wiki_path": wiki_path, "stale_quote": before},
        "flags": list(flags), "sensitive": sensitive, "base_sha": "stale file hash",
    })


def test_deep_actions_generate_package_and_reach_playbook(backend):
    store, ws = backend
    _human(store, "rain", "one", ["路上慢点哦"])

    def synth(messages):
        req = _request(messages)
        if req["target"] == "skill_sop":
            rule, = req["deep_rules"]
            assert rule["tool_depth"] == 5
            return {"action": "create", "skill_id": "rain", "name": "雨天配送",
                    "strategy": "按情况提醒", "rules": [
                        {"condition": rule["condition"], "strategy": rule["action"], "actions": rule["actions"]}
                    ]}
        pair = req["moves"][0]["dialogue"][0]
        node = {"condition": "已确认下雨", "strategy": "提醒慢行",
                "examples": [{"context_summary": "准备出发", "customer": pair["customer"], "reply": pair["staff"]}],
                "actions": [{"type": "reply", "instruction": "提醒慢行"}]}
        for _ in range(5):
            node = {"condition": "需查资料", "strategy": "查询后判断", "actions": [
                {"type": "tool", "name": "search_wiki", "instruction": "查站点资料", "branches": [node]}]}
        return {"operation": "add", "scene": "雨天配送", **node}

    run = _run(store, ws, "one", map_fn=lambda _: {}, synth_fn=synth, available_tools=["search_wiki"])
    props = {item["target"]: item for item in store.list_proposals(run_id=run["id"])}
    assert props["skill_sop"]["payload"]["tools"] == ["search_wiki"]
    assert props["playbook_rule"]["status"] == "accepted"
    sop = props["skill_sop"]
    assert sop["status"] == "open"
    staff = Staff(ws.root)
    book = staff.get("one", full=True)["playbook"]
    assert book.count("search_wiki") == 5 and "路上慢点哦" in book
    p.accept_proposal(store, ws, sop["id"])
    entry, = staff.read_json("one", "v0", "playbook_rules.json")
    assert entry["actions"] == [{"type": "sop", "sop_id": "rain"}]
    assert entry["id"] == props["playbook_rule"]["applied_patch"]["rule_id"]
    assert "search_wiki" not in staff.get("one", full=True)["playbook"]
    assert "路上慢点哦" in ws.skill_path("rain").read_text()
    # Later maintenance can append a compatible rule without replacing the first.
    second = {**sop["payload"]["playbook_rules"][0], "id": "rule-new-condition",
              "signature": p.normalize_rule_signature("雨天配送（尚未出发）"),
              "condition": "尚未出发", "situation": "雨天配送（尚未出发）"}
    staff.write_json("one", "v0", "playbook_rules.json", [entry, second])
    staff.save_version("one", "v0", {"playbook": p.apply_playbook_managed_block("", [entry, second])})
    run = _run(store, ws, "one", available_tools=["search_wiki"],
               synth_fn=lambda m: {**synth(m), "action": "update"})
    update, = store.list_proposals(run_id=run["id"])
    assert update["payload"]["playbook_rules"] == [second]
    current_book = staff.get("one", full=True)["playbook"]
    assert p.apply_playbook_managed_block(current_book, staff.read_json("one", "v0", "playbook_rules.json")) == current_book
    p.accept_proposal(store, ws, update["id"])
    assert len(json.loads(ws.skill("rain")["body"])["rules"]) == 2
    p.revert_proposal(store, ws, update["id"])
    assert staff.read_json("one", "v0", "playbook_rules.json") == [entry, second]
    p.revert_proposal(store, ws, sop["id"])
    assert staff.read_json("one", "v0", "playbook_rules.json") == [sop["payload"]["playbook_rules"][0], second]
    assert not ws.skill_path("rain").exists()


def test_existing_rules_group_across_batches_and_guard_stale_sop(backend):
    store, ws = backend
    staff = Staff(ws.root)

    def chain(depth):
        actions = [{"type": "reply", "instruction": "提醒"}]
        for _ in range(depth):
            actions = [{"type": "tool", "name": "search_wiki", "instruction": "确认",
                        "branches": [{"condition": "已确认", "strategy": "提醒", "actions": actions}]}]
        return actions

    def rule(rid):
        return {"id": "rule-" + p.normalize_rule_signature(rid), "scene": "出行",
                "condition": rid, "situation": f"出行（{rid}）",
                "action": "提醒", "actions": chain(5), "source": "human_correction"}

    def save(rules):
        staff.write_json("one", "v0", "playbook_rules.json", rules)
        staff.save_version("one", "v0", {"playbook": p.apply_playbook_managed_block("", rules)})

    rules = [rule("雨天"), rule("雪天"), rule("晴天"), rule("已有入口")]
    rules[2]["actions"] = chain(1)
    rules[2]["actions"][0]["branches"] *= 5
    rules[2]["tool_depth"] = 5  # Do not trust a cached counter.
    rules[3]["actions"][0]["branches"].append({
        "condition": "其他", "strategy": "咨询", "actions": [{"type": "sop", "sop_id": "other"}],
    })
    save(rules)

    def synth(messages):
        group = _request(messages)["deep_rules"]
        assert [r["condition"] for r in group] == ["雨天", "雪天"]
        return {"action": "create", "skill_id": "travel", "name": "出行", "strategy": "提醒",
                "rules": [{"condition": "出行", "strategy": "提醒", "actions": chain(5)}]}

    run = _run(store, ws, "one", synth_fn=synth, available_tools=["search_wiki"])
    sop, = store.list_proposals(run_id=run["id"])
    assert sop["status"] == "open"
    assert [r["condition"] for r in json.loads(sop["after_text"])["rules"]] == ["雨天", "雪天"]
    assert _run(store, ws, "one", synth_fn=pytest.fail, available_tools=["search_wiki"])["status"] == "no_change"
    rules[0]["actions"][0]["instruction"] = "人工修改"
    save(rules)
    with pytest.raises(p.ProposalConflictError):
        p.accept_proposal(store, ws, sop["id"])
    assert not ws.skill_path("travel").exists()
    assert store.get_proposal(sop["id"])["status"] == "stale"
    assert staff.read_json("one", "v0", "playbook_rules.json") == rules


@pytest.mark.parametrize("action", [{"type": "sop", "sop_id": "rain"}, {"type": "tool", "name": "read_skill"}])
def test_reject_nested_calls_in_legacy_structured_skill_body(backend, action):
    store, ws = backend
    run = store.create_proposal_run("one", "v0")
    body = json.dumps({"rules": [{"actions": [{"type": "tool", "branches": [{"actions": [action]}]}]}]})
    prop = store.create_proposal({
        "run_id": run["id"], "persona_id": "one", "persona_version": "v0",
        "category": "feedback", "target": "skill_sop", "title": "rain", "rationale": "test",
        "signature": "rain", "payload": {"action": "create", "skill_id": "rain", "body": body},
    })
    with pytest.raises(p.ProposalValidationError):
        p.accept_proposal(store, ws, prop["id"])
    assert not ws.skill_path("rain").exists()


def test_history_update_preserves_id_and_respects_human_correction(backend):
    store, ws = backend
    staff = Staff(ws.root)

    def learn(cid, action):
        _human(store, cid, "one", [action])
        return _run(store, ws, "one", map_fn=lambda _: {}, synth_fn=lambda _: {
            "situation": "问路", "action": action,
        })

    learn("first", "先问目的地")
    original, = staff.read_json("one", "v0", "playbook_rules.json")
    learn("second", "先确认出发地")
    updated, = staff.read_json("one", "v0", "playbook_rules.json")
    assert updated["id"] == original["id"] and updated["action"] == "先确认出发地"
    updated["source"] = "human_correction"
    staff.write_json("one", "v0", "playbook_rules.json", [updated])
    assert learn("third", "改问交通方式")["status"] == "no_change"
    assert staff.read_json("one", "v0", "playbook_rules.json") == [updated]
    with pytest.raises(p.ProposalConflictError):
        p.revert_proposal(store, ws, updated["proposal_id"])


def test_domain_defaults_custom_and_explicit_commitments(backend):
    _, ws = backend
    assert ws.domain()["industry"] == ""
    assert ws.domain()["customer_label"] == "客户"
    assert "佣金" in ws.domain()["sensitive_keywords"]
    (ws.root / "domain.yaml").write_text("industry: 诊所\ncustomer_label: 患者\nsensitive_keywords: [诊金]\n")
    domain = ws.domain()
    assert domain["staff_label"] == "员工"
    assert p._check_sensitive("诊金为￥20", domain=domain)
    assert p._check_sensitive("免费提供服务")
    assert p._check_sensitive("可以报销")
    assert not p._check_sensitive("诊金待确认", domain=domain)
    assert not p._check_sensitive("提供2次服务", domain=domain)


def test_map_gates_redaction_proactive_and_chunk_overlap(backend):
    store, ws = backend
    (ws.root / "domain.yaml").write_text("customer_label: 访客\nstaff_label: 顾问\n")
    _human(store, "a", "one", ["可以在周五领取，标准是 12 件"] * 14,
           start=NOW - 70 * 86400, proactive="配送需等 3 天")
    chunks = []

    def map_fn(messages):
        assert "访客" in messages[0]["content"] and "顾问" in messages[0]["content"]
        assert not any(term in messages[0]["content"] for term in ("骑手", "招聘", "站点"))
        turns = _request(messages)["turns"]
        chunks.append(turns)
        if len(chunks) == 2:
            assert sum(turn["overlap"] for turn in turns) == 3
            return {"facts": [{"claim": "不应重复", "topic": "重复", "kind": "policy",
                              "quotes": [{"turn": t["turn"], "text": t["text"]}]} for t in turns[:1]
                             if t["role"] == "staff"]}
        staff, customer, reply = turns[:3]
        def fact(claim, turn, quote=None, kind="policy"):
            return {"claim": claim, "topic": "配送", "kind": kind,
                    "quotes": [{"turn": turn["turn"], "text": quote or turn["text"]}]}
        return {
            "facts": [
                fact("配送需等 3 天", staff, "配送需等   3 天"),
                fact("标准是 2 件", reply),
                fact("不存在的句子", reply, "标准是 12 瓶"),
                fact("客户推测", customer),
                fact("送货到<地址>", staff),
                fact("格式错误", staff, kind="invalid"),
            ],
            "moves": [{"situation": "询问", "action": "回复 1234", "turns": [reply["turn"]]}],
            "style": [{"habit": "先确认", "turns": [customer["turn"]]}],
            "examples": [
                {"turn": staff["turn"], "keep": True, "situation": "问配送", "action": "答配送"},
                {"turn": reply["turn"], "keep": "yes", "situation": "问配送", "action": "答配送"},
            ],
        }

    run = _run(store, ws, "one", map_fn=map_fn)
    assert run["status"] == "done", run
    obs, = store.list_observations(kind="fact")
    assert len(store.list_observations(kind="move")) == 15
    assert obs["payload"]["claim"] == "配送需等 3 天"
    prop, = store.list_proposals(run_id=run["id"])
    assert set(prop["flags"]) == {"historical", "single_source"}
    assert prop["evidence"][0]["observed_at"] == NOW - 70 * 86400 - 1
    assert store.conversation("a")["distilled_until_id"] == chunks[-1][-1]["message_ids"][-1]


def test_redacts_raw_conversation_and_when_messages_are_missing(backend):
    store, ws = backend
    _human(store, "a", "one", ["陈小明，请联系 13812345678", "用网页查询"], staff_name="陈小明")

    def map_fn(messages):
        assert "陈小明" not in messages[-1]["content"]
        assert "13812345678" not in messages[-1]["content"]
        assert "<姓名>" in messages[-1]["content"] and "<手机号>" in messages[-1]["content"]
        return {}

    assert _run(store, ws, "one", map_fn=map_fn)["status"] == "no_change"

    store.upsert_annotation({
        "contact_id": "missing", "turn_key": "human:deleted", "message_ids": [1000], "source": "human_reply",
        "persona_id": "one", "sample_sha": "missing", "sample": {
            "context": [{"role": "user", "content": "怎么查询？"}], "chosen": "用网页查询",
        },
    })
    run = _run(store, ws, "one")
    assert run["status"] == "done", run
    assert store.list_observations(contact_id="missing")[0]["quotes"][0]["message_id"] == 1000


def test_company_scope_duplicate_import_evidence_and_reproposal(backend):
    store, ws = backend
    content = b"conversation_id,role,text,time\nchat,customer,How long,2026-11-10 09:00:00\nchat,staff,Ships in 3 days,2026-11-10 09:01:00\n"

    def import_copy(pid):
        out = history_import.import_history(store, ws, pid, "v0", [("chat.csv", content)])
        return out["id"]

    first = import_copy("one")
    assert _run(store, ws, "one")["status"] == "done"
    original, = store.list_proposals(scope="company")
    second = import_copy("two")
    _run(store, ws, "two")
    merged, = store.list_proposals(scope="company", persona_id="not-the-origin")
    assert merged["id"] == original["id"]
    assert merged["source_persona_ids"] == ["one", "two"]
    assert merged["payload"]["distinct_customers"] == 1
    assert "single_source" in merged["flags"]
    assert store.list_proposals(persona_id="two") == [merged]
    assert store.list_proposals(scope="persona", persona_id="two") == []
    assert len(store.get_proposal_evidence(merged["id"])) == 2
    assert store.delete_import_batch(second, persona_id="two")
    assert len(store.get_proposal_evidence(merged["id"])) == 2
    assert store.get_import_batch(first, "one")

    p.reject_proposal(store, ws, merged["id"])
    import_copy("two")
    _run(store, ws, "two")
    assert store.list_proposals(scope="company", status="open") == []

    _human(store, "fresh", "two", ["Ships in 3 days"])
    run = _run(store, ws, "two")
    assert run["status"] == "done", run
    revived, = store.list_proposals(scope="company", status="open")
    assert revived["payload"]["previously_rejected"] == [merged["id"]]
    assert revived["payload"]["distinct_customers"] == 2
    assert "single_source" not in revived["flags"]


def test_four_way_clustering_is_stable_and_conflicts_override_confirm(backend):
    store, ws = backend
    _human(store, "a", "one", ["配送当日完成", "配送可查询", "配送隔日完成", "申请方式不同"])

    def cluster(messages):
        req = _request(messages)
        if req["kind"] == "move":
            return _cluster(messages)
        assert req["scope"] == "company" and req["kind"] == "fact"
        return {"items": [
            {"obs_id": row["obs_id"], "cluster_id": group, "relation": relation}
            for row, (group, relation) in zip(req["observations"], [
                ("delivery", "distinct"), ("delivery", "supplements"),
                ("delivery", "conflicts"), ("application", "distinct"),
            ])
        ]}

    run = _run(store, ws, "one", cluster_fn=cluster, synth_fn=lambda _: {"action": "confirm"})
    assert run["status"] == "done", run
    rows = store.list_observations(kind="fact")
    assert [row["payload"]["relation"] for row in rows] == ["distinct", "supplements", "conflicts", "distinct"]
    assert rows[0]["cluster_id"] == rows[1]["cluster_id"] == rows[2]["cluster_id"] != rows[3]["cluster_id"]
    prop, = store.list_proposals()
    assert prop["payload"]["action"] == "conflict" and prop["boss_notified"]
    assert prop["before_text"] and prop["after_text"] and prop["before_text"] != prop["after_text"]
    assert {row["observation_id"] for row in store.get_proposal_evidence(prop["id"])} == {r["id"] for r in rows[:3]}

    store.set_boss_acks([prop["id"]], True)
    assert store.boss_feed(48)["alerts"][0]["handled_at"] is not None
    new_data = {**prop, "after_text": "交付需要预约", "payload": {**prop["payload"], "action": "conflict"}}
    updated, created = offline_learning._persist_candidate(
        store, store.get_proposal_run(run["id"]), new_data, rows[:3], NOW, ws.domain(), set(),
    )
    assert not created and updated["id"] == prop["id"]
    alert, = store.boss_feed(48)["alerts"]
    assert alert["handled_at"] is None and alert["after_text"] == "交付需要预约"


def test_wiki_stale_decision_time(backend):
    store, ws = backend
    (ws.wiki_dir / "rules.md").write_text("已有文档")
    prop = _proposal(store, action="create_doc")
    with pytest.raises(p.ProposalConflictError):
        p.accept_proposal(store, ws, prop["id"])
    saved = store.get_proposal(prop["id"])
    assert saved["status"] == "stale"
    digest, = store.boss_feed(48)["digests"]
    assert digest["other"] == 1 and digest["handled_at"] == saved["decided_at"]


def test_induction_reviews_only_wiki_and_sop(backend):
    store, ws = backend
    replies = ["可以呀，先确认需求", "可以呀，再登记", "可以呀，接着预约", "可以呀，完成后会通知"]
    for cid in ("a", "b", "c"):
        _human(store, cid, "one", replies)

    def map_fn(messages):
        turns = _request(messages)["turns"]
        ids = [r["turn"] for r in turns if r["role"] == "staff"]
        return {
            "facts": [{"claim": "完成后会通知", "topic": "通知", "kind": "process",
                       "quotes": [{"turn": ids[-1], "text": "完成后会通知"}]}],
            "moves": [{"situation": "希望办理", "action": "先确认需求", "turns": [tid]} for tid in ids],
            "flow": [{"stage": stage, "turn": tid} for stage, tid in zip(("确认", "登记", "预约", "通知"), ids)],
            "style": [{"habit": "用可以呀开头", "turns": ids}],
            "examples": [{"turn": ids[0], "keep": True, "situation": "希望办理", "action": "先确认需求"}],
        }

    def synth_fn(messages):
        req = _request(messages)
        assert req["target"] != "persona_style"
        if req["target"] == "playbook_rule":
            return {"situation": "客户希望办理", "action": "先确认需求"}
        if req["target"] == "skill_sop":
            assert req["moves"]
            return {"action": "create", "skill_id": "service", "name": "办理流程", "tools": [],
                    "body": "确认需求\n登记\n预约\n通知"}
        return {"action": "create_doc", "claim": "完成后会通知", "after_text": "- 完成后会通知"}

    run = _run(store, ws, "one", map_fn=map_fn, synth_fn=synth_fn)
    assert run["status"] == "done", run
    props = store.list_proposals(run_id=run["id"])
    assert {prop["target"] for prop in props} == {"wiki_fact", "skill_sop", "playbook_rule"}
    assert {prop["target"] for prop in props if prop["status"] == "open"} == {"wiki_fact", "skill_sop"}
    assert sum(prop["target"] == "persona_style" for prop in props) == 0
    assert {prop["target"] for prop in store.list_proposals(scope="company")} == {"wiki_fact", "skill_sop"}


def test_failure_releases_annotations_and_legacy_label_drops_greetings(backend):
    store, ws = backend
    _human(store, "a", "one", ["好的"])
    aid = store.list_human_replies("one")[0]["id"]

    def fail(_):
        raise RuntimeError("provider unavailable")

    run = _run(store, ws, "one", map_fn=fail)
    assert run["status"] == "failed" and "provider unavailable" in run["error"]
    assert store.annotation(aid)["proposal_status"] == "pending"
    assert not store.list_observations()
    assert not store.list_proposals()
    run = p.run_proposals(store, ws, "one", llm_fn=lambda _: {}, label_fn=fail)
    assert run["status"] == "no_change"
    assert not store.list_proposals()


def test_commitment_and_unsupported_wiki_numbers(backend):
    store, ws = backend
    _human(store, "a", "one", ["我给你报销", "配送 12 天"])

    def map_fn(messages):
        data = _fact_map(messages)
        data["facts"][0]["kind"] = "commitment"
        return data

    run = _run(store, ws, "one", map_fn=map_fn,
               synth_fn=lambda _: {"action": "create_doc", "after_text": "配送 2 天"})
    prop, = store.list_proposals(run_id=run["id"])
    assert prop["payload"]["action"] == "commitment"
    assert {"single_source", "commitment"} <= set(prop["flags"])
    assert prop["sensitive"] and prop["boss_notified"]
    assert p.accept_proposal(store, ws, prop["id"], edits={"scope_note": "所有客户"})["applied_ref"] == "manual"
    assert not ws.wiki_docs()


def test_anchored_create_append_replace_and_independent_reverts(backend):
    store, ws = backend
    created = _proposal(store, action="create_doc", after="- A", wiki_path="wiki/learned/rules.md")
    p.accept_proposal(store, ws, created["id"], edits={"title": "修改后标题"})
    path = ws.wiki_dir / "learned/rules.md"
    assert ws.wiki_docs()[0].meta["title"] == "修改后标题"
    second = _proposal(store, action="append", after="- B", wiki_path="learned/rules.md")
    third = _proposal(store, action="append", after="- C", wiki_path="learned/rules.md")
    p.accept_proposal(store, ws, second["id"])
    p.accept_proposal(store, ws, third["id"])
    p.revert_proposal(store, ws, created["id"])
    assert "- A" not in path.read_text() and "- B" in path.read_text() and "- C" in path.read_text()
    p.revert_proposal(store, ws, second["id"])
    assert "- B" not in path.read_text() and "- C" in path.read_text()
    change = _proposal(store, action="replace", before="- C", after="- D", wiki_path="learned/rules.md")
    p.accept_proposal(store, ws, change["id"])
    assert "- D" in path.read_text()
    with pytest.raises(p.ProposalConflictError):
        p.revert_proposal(store, ws, third["id"])
    p.revert_proposal(store, ws, change["id"])
    p.revert_proposal(store, ws, third["id"])
    lone = _proposal(store, action="create_doc", wiki_path="wiki/learned/lone.md")
    p.accept_proposal(store, ws, lone["id"])
    p.revert_proposal(store, ws, lone["id"])
    assert not (ws.wiki_dir / "learned/lone.md").exists()


@pytest.mark.parametrize("choice", ("wiki", "chat", "scoped"))
def test_conflict_resolutions(backend, choice):
    store, ws = backend
    path = ws.wiki_dir / "rules.md"
    path.write_text("交付 3 天\n")
    prop = _proposal(store, action="conflict", before="交付 3 天", after="交付 5 天", flags=["conflict"])
    result = p.resolve_conflict_proposal(store, ws, prop["id"], choice=choice, note="Reviewed",
                                         edits={"scope_note": "远程地区"} if choice == "scoped" else None)
    assert result["decision_note"] == "Reviewed"
    if choice == "wiki":
        assert result["status"] == "rejected"
    else:
        assert result["status"] == "accepted"
        assert result["applied_patch"]["mode"] == ("append" if choice == "scoped" else "replace")
        assert "交付 5 天" in path.read_text()
        p.revert_proposal(store, ws, prop["id"])
    assert path.read_text() == "交付 3 天\n"


def test_sensitive_explicit_edits_and_company_bulk_skip(backend):
    store, ws = backend
    path = ws.wiki_dir / "rules.md"
    path.write_text("已有事实\n")
    money = _proposal(store, action="append", after="免费", sensitive=True)
    single = _proposal(store, action="append", after="单一来源", flags=["single_source"])
    safe = _proposal(store, action="append", after="业务流程")
    result = p.accept_all_proposals(store, ws, scope="company", category="feedback")
    assert [row["id"] for row in result["accepted"]] == [safe["id"]]
    assert {row["proposal_id"] for row in result["skipped"]} == {single["id"], money["id"]}
    edited = p.accept_proposal(store, ws, money["id"], edits={"after_text": "免费体验", "scope_note": "试用期"})
    assert edited["applied_patch"]["edits"]["scope_note"] == "试用期"
    assert "免费体验\n适用范围：试用期" in path.read_text()


def test_wiki_synthesis_requires_unique_stale_quote_and_sop_requires_tools(backend):
    store, ws = backend
    path = ws.wiki_dir / "delivery.md"
    path.write_text("# 配送\n旧规则：安排配送\n")
    for cid in ("a", "b"):
        _human(store, cid, "one", ["配送会通知", "登记客户需求", "确认交接时间"])

    def map_fn(messages):
        response = _fact_map(messages)
        turns = [t for t in _request(messages)["turns"] if t["role"] == "staff"]
        response["flow"] = [{"stage": t["text"], "turn": t["turn"]} for t in turns]
        return response

    def synth_fn(messages):
        req = _request(messages)
        if req["target"] == "wiki_fact":
            assert req["wiki"][0]["path"] == "delivery.md"
            return {"action": "replace", "wiki_path": "delivery.md", "stale_quote": "不存在的原文",
                    "after_text": "配送会通知"}
        if req["target"] == "skill_sop":
            assert req["available_tools"] == ["lookup"]
            return {"action": "create", "skill_id": "delivery", "name": "配送", "body": "分步处理",
                    "tools": ["missing_tool"]}
        return {}

    run = _run(store, ws, "one", map_fn=map_fn, synth_fn=synth_fn, available_tools=["lookup"])
    assert run["status"] == "no_change", run
    assert not store.list_proposals()
    assert {row["kind"] for row in store.list_observations()} == {"fact", "flow", "move"}


def test_proposal_review_endpoints(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from core.server import create_app

    monkeypatch.setenv("PCA_WORKSPACE", str(tmp_path / "workspace"))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "server.db"))
    monkeypatch.setenv("PCA_AUTO_PROPOSE", "false")
    app = create_app()
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        store, ws = app.state.pca.store, app.state.pca.ws
        ws.wiki_dir.mkdir(exist_ok=True)
        path = ws.wiki_dir / "rules.md"
        path.write_text("交付 3 天")
        proposal = _proposal(store, action="conflict", before="交付 3 天", after="交付 5 天",
                             flags=["conflict"])
        pid = proposal["id"]
        obs, = store.add_observations([{"contact_id": "a", "persona_id": "one", "kind": "fact",
                                        "payload": {"claim": "交付 5 天"}, "observed_at": NOW}])
        store.link_proposal_evidence(pid, [obs["id"]])
        assert client.get("/api/proposals?scope=persona&persona_id=one").json() == []
        assert client.get("/api/proposals?scope=company&target=wiki_fact").json()[0]["id"] == pid
        assert client.get(f"/api/proposals/{pid}/evidence").json()[0]["observation_id"] == obs["id"]
        result = client.post("/api/proposals/accept-all", json={"scope": "company", "category": "feedback"})
        assert result.json()["skipped"][0]["proposal_id"] == pid
        assert client.post("/api/proposals/accept-all", json={"category": "feedback"}).status_code == 422
        result = client.post(f"/api/proposals/{pid}/resolve-conflict",
                             json={"choice": "chat", "note": "核实", "edits": {"after_text": "交付 4 天"}})
        assert result.status_code == 200, result.text
        assert path.read_text() == "交付 4 天"
        editable = _proposal(store, action="append", after="可以查询")
        result = client.post(f"/api/proposals/{editable['id']}/accept",
                             json={"edits": {"after_text": "网页查询"}})
        assert result.status_code == 200, result.text
        assert "网页查询" in path.read_text()


def test_cluster_batches_large_pending_sets_and_bounds_summaries(backend):
    store, ws = backend
    from core import offline_learning as d

    store.add_observations([
        {"contact_id": "a", "persona_id": "one", "kind": "fact",
         "payload": {"claim": f"规则{i}", "topic": "规则", "kind": "policy", "scope_hint": ""},
         "quotes": [{"turn": "T1", "message_id": i, "quote": f"规则{i}", "observed_at": NOW}],
         "observed_at": NOW + i}
        for i in range(45)
    ])
    calls = []

    def cluster_fn(messages):
        req = _request(messages)
        calls.append(req)
        assert len(req["observations"]) <= d.CLUSTER_BATCH_SIZE
        for summary in req["clusters"].values():
            assert len(summary) <= d.CLUSTER_SUMMARY_LIMIT
            assert all("relation" not in item for item in summary)
        existing_cid = next(iter(req["clusters"]), None)
        return {"items": [
            {"obs_id": row["obs_id"], "cluster_id": existing_cid or "g1",
             "relation": "same" if (existing_cid or idx) else "distinct"}
            for idx, row in enumerate(req["observations"])
        ]}

    clusters = d._cluster(store, "one", cluster_fn, ws.domain(), max_workers=2)
    assert len(calls) == 3
    assert [len(c["observations"]) for c in calls] == [20, 20, 5]
    assert len(clusters["fact"]) == 1
    assert len(next(iter(clusters["fact"].values()))) == 45
    assert all(row["cluster_id"] for row in store.list_observations(kind="fact"))


def test_one_clue_per_condition_with_verbatim_example(backend):
    store, ws = backend
    cid = "rain"
    def add(question, answer):
        store.add_message(cid, "customer", question)
        msg = store.add_message(cid, "human", answer)
        store.upsert_annotation({
            "contact_id": cid, "turn_key": f"human:{msg['id']}", "message_ids": [msg["id"]],
            "source": "human_reply", "persona_id": "one", "persona_version": "v0",
            "sample": {"context": [{"role": "user", "content": question}], "chosen": answer,
                       "human_written": True}, "sample_sha": question + answer,
        })

    def synth(messages):
        body = _request(messages)
        assert len(body["moves"]) == 1
        clue, = body["moves"]
        pair, = clue["dialogue"]
        if pair["customer"] == "站长叫我上线了":
            condition, action = "准备上线", "简短提醒慢行"
        elif pair["customer"] == "没有":
            assert clue["context"][-1]["text"] == "你有雨衣吗"
            condition, action = "明确缺少雨衣", "说明雨具获取方式"
        else:
            return {"skip": True}
        return {"situation": "雨天配送", "condition": condition, "action": action,
                "context_summary": condition, "reply": pair["staff"]}

    def learn():
        run = _run(store, ws, "one", map_fn=lambda _: {}, synth_fn=synth)
        assert run["status"] == "done", run
        prop, = store.list_proposals(run_id=run["id"])
        assert prop["status"] == "accepted" and len(store.get_proposal_evidence(prop["id"])) == 1
        return prop["payload"]

    add("站长叫我上线了", "雨天路滑记得开车要慢点哦")
    first = learn()
    add("嗯", "你有雨衣吗")
    add("没有", "可以去站点问问")
    second = learn()
    assert first["cluster_id"] == second["cluster_id"]
    book = Staff(ws.root).get("one", full=True)["playbook"]
    assert "场景：雨天配送（准备上线）\n怎么做：简短提醒慢行\n前文摘要：准备上线\n真人回复：雨天路滑记得开车要慢点哦" in book
    assert "场景：雨天配送（明确缺少雨衣）\n怎么做：说明雨具获取方式\n前文摘要：明确缺少雨衣\n真人回复：可以去站点问问" in book
