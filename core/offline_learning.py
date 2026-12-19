"""离线学习（offline_learning）：从已核实的历史真人对话中批量归纳 Playbook 规则、Wiki 事实与 SOP。"""

from __future__ import annotations

import json
import re
import threading
import uuid
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

from data.persona import MAX_PLAYBOOK_RULES, normalize_rule_signature
from data.redact import Redactor

from . import agent_loop, annotations, proposing as p
from .experience import Decision, FORMAT
from .tools import load_tools

DISTILL_MAP_SYSTEM_PROMPT = """从对话提取{staff_label}明确说过或做过的事。customer 是{customer_label}，staff 是{staff_label}。
只引用真实轮次和逐字原文，禁止猜测或添加数字。overlap 轮次仅作为上下文，输出必须由新轮次支持。
- facts：仅提取可复用的公司/业务事实、政策、价格、条件、流程或例外承诺；用简洁客观的业务陈述句写 claim（如「办理无需缴费」），完整保留原话中的所有关键数字、金额上限与前提条件，严禁写「{staff_label}表示…」「依据：…」「沟通记录中…」「{staff_label}原话：…」等自指或转述套话。跳过单次寒暄、发定位/发图/发资料、临时约时间、「离你很近」等一次性沟通细节。仅对超出常规政策、涉及费用/优惠/特殊照顾的个人承诺（如「满10天我给你报销」「免费送你…」）标为 commitment；答应发位置或发资料不算 commitment。
- flow：仅当本段体现清晰可复用的多步业务阶段（3–6 个高层阶段，如「了解需求→介绍方案→确认安排→后续跟进」）时输出，不要逐条复述每句聊天。
- examples：只收有明确问题、回应有代表性的对话，跳过寒暄和确认。
输出 JSON 对象：
- facts: [{"claim","topic","scope_hint","kind":"policy|price|requirement|process|logistics|commitment","quotes":[{"turn":"T12","text":"逐字原文"}]}]
- flow: [{"stage":"高层阶段名","turn":"T1"}]
- examples: [{"turn":"T4","keep":true,"situation":"上条{customer_label}发言的意图","action":"回应动作，省略数字"}]
"""

DISTILL_CLUSTER_SYSTEM_PROMPT = """将 observations 分配到已有 clusters 或本批新簇。只合并同一事实、流程或做法。
same 是同义，supplements 是可共同成立的补充，conflicts 是同一主题和适用范围内互斥，distinct 是独立条目。
输出 {"items":[{"obs_id":1,"relation":"same|supplements|conflicts|distinct","cluster_id":"已有 ID 或本批新簇标签","reason":"..."}]}。
同批条目可复用之前 distinct 条目的新簇标签。"""

PLAYBOOK_CLUSTER_SYSTEM_PROMPT = """为审阅人按大场景整理线索，每个场景下再分条件。第一层 scene 取共同的业务环节或外部处境，第二层 condition 区分对方的进度、具体问题和前文。先寻找本批线索之间可以共享的大场景，再分配已有或新 cluster_id。
同一处境下，{customer_label}意图、所处步骤、所缺物品、是否求助、{staff_label}回答方式不同都只影响条件。不要把具体步骤或{staff_label}动作写进大场景名称。比如问报销多久到账和报销被退回不知道缺什么，都属于费用报销。不同业务没有共同处境则分开。
每条 condition 只依据该条的 context 和 dialogue。独立新场景首条用 distinct，同场景的不同条件用 supplements 且复用同一 cluster_id 和 scene，相同条件用 same。
输出 {"items":[{"obs_id":1,"scene":"大场景","condition":"具体前提","relation":"same|supplements|distinct","cluster_id":"已有 ID 或本批新簇标签"}]}。"""

PLAYBOOK_SYNTHESIS_SYSTEM_PROMPT = """只根据本条脱敏线索归纳一条直接生效的 Playbook 分支。单条证据即可学习。禁止覆盖 source=human_correction 的人工纠正。
moves 中只有一条目标回复。context 是此前的对话，dialogue 是当时的{customer_label}消息和{staff_label}回复。只有目标回复可作为做法的证据。
scene 和 condition 是分组提示，需根据原话核对。situation 为可复用的大场景。condition 写明选择此回答的具体前提，包括{customer_label}意图、已知状态、前一句问的是什么。区分主动告知、求助、否定短答和主动回访。相同场景下条件不同应单独提案。不得从{staff_label}的提问反推{customer_label}状态。
strategy 只写本条件下如何接话和何时停，不写死“句中不用逗号”“只发一句”等机械标点或字数硬限制，真实语气和节奏通过 examples 示范体现。不要拼接其他分支。业务事实归 Wiki，不固化政策、库存或已完成动作。仅在有依据时引用可用工具或通过 {"type":"sop","sop_id":"已有编号"} 加载可用经验包。
若前提不明、只有寒暄或无可复用做法，返回 {"skip":true}。同条件同做法已有规则则跳过。条件不同用 add。仅同一条件下明确修正旧规则时用 update 并提供 rule_id。
输出下述规则对象，顶层另加 operation、scene（大场景）、rule_id（新增为 null）。\n""" + FORMAT

SOP_SYNTHESIS_SYSTEM_PROMPT = """归纳专项场景经验包或长任务流程。没有可复用经验返回 {"action":"skip"}。
如有 deep_rules，将五层及以上工具路径的共同策略归纳为一个 SOP，保留不同条件、完整案例及工具分支，不合并不同业务目的。
仅使用 available_tools。包内任何层级都禁止 sop 或 read_skill。更新时保留未涉及的规则。
输出 {"action":"create|update","skill_id":"...","name":"...","description":"...","strategy":"整体思路","rules":[规则对象]}。\n""" + FORMAT

WIKI_SYNTHESIS_SYSTEM_PROMPT = """比较{staff_label}明确说出的事实和 Wiki 片段。若不属于可复用公司业务事实（如一次性沟通约定）选 skip；已准确覆盖时选 confirm。
需要另建文档时选 create_doc，给出 wiki/learned/ 下的路径；同一文档可以 append 或 replace。
replace 必须给出目标文档中逐字存在的 stale_quote。存在矛盾时选 conflict，并给出 Wiki 原话或聊天中的另一方原话。
after_text 用简洁平实的无序列表或短句写业务事实，完整保留原话中的所有关键数字、金额上限与前提条件，不增加原话未出现的数字；严禁写「依据：「…」」「沟通记录中」「{staff_label}原话：」「由对接{staff_label}」等自指或转述套话，不要用数字编号，适用条件放在 scope_note。输出 JSON 对象，字段为
action (confirm|skip|create_doc|append|replace|conflict)、wiki_path、title、claim、stale_quote、after_text、scope_note、needs_confirm。"""

CLUSTER_BATCH_SIZE = 20
CLUSTER_SUMMARY_LIMIT = 2
_FACT_KINDS = {"policy", "price", "requirement", "process", "logistics", "commitment"}
_RELATIONS = {"same", "supplements", "conflicts", "distinct"}
_LOCK = threading.RLock()


def _items(value, key):
    rows = value.get(key)
    return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []


def _string(row, key):
    value = row.get(key)
    return value.strip() if isinstance(value, str) else ""


def _text(value):
    return " ".join(value.split())


def _safe(*values):
    return not p._has_redaction_placeholder(*values)


def _numbers(value):
    return set(p._NUM_TOKEN_RE.findall(value))


def _supported_numbers(text, quotes):
    return _numbers(text) <= set().union(*(_numbers(quote["quote"]) for quote in quotes))


def _customer(row):
    return row.get("source_conv_key") or row["contact_id"]


def _request(invoke, prompt, payload, domain):
    return p._parse_llm_json(invoke([
        {"role": "system", "content": p._domain_prompt(prompt, domain)},
        {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
    ]))


def _dialog(store, contact_id, anns, redact):
    """Keep each staff reply as an independent clue."""
    turns = []
    previous_role = None
    messages = store.all_messages(contact_id)
    if any(msg["role"] == "human" and msg.get("text") for msg in messages):
        for msg in messages:
            role = {"human": "staff", "customer": "customer"}.get(msg["role"])
            content = redact(str(msg.get("text") or "")).strip()
            if not role or not content:
                previous_role = None
                continue
            if role == "staff" or role != previous_role:
                turns.append({"role": role, "text": "", "message_ids": [], "created_at": msg["created_at"]})
            turn = turns[-1]
            turn["text"] += ("\n" if turn["text"] else "") + content
            turn["message_ids"].append(msg["id"])
            turn["created_at"] = msg["created_at"]
            previous_role = role
    else:
        for ann in anns:
            sample = ann.get("sample") or {}
            at = ann["created_at"]
            for msg in sample.get("context") or []:
                if msg["role"] == "user" and msg.get("content"):
                    turns.append({"role": "customer", "text": redact(msg["content"]),
                                  "message_ids": [], "created_at": at})
            if sample.get("chosen"):
                turns.append({"role": "staff", "text": redact(sample["chosen"]),
                              "message_ids": ann.get("message_ids") or [], "created_at": at,
                              "annotation_id": ann["id"]})
    return [{**turn, "turn": f"T{i}"} for i, turn in enumerate(turns, 1)]


def _extract(parsed, turns, fresh, annotations_by_message):
    by_turn = {turn["turn"]: turn for turn in turns}
    by_id = {turn["turn"]: i for i, turn in enumerate(turns)}

    def refs(ids):
        if not isinstance(ids, list) or not ids or any(not isinstance(t, str) or t not in by_turn for t in ids):
            return []
        return [by_turn[t] for t in sorted(set(ids), key=by_id.get)]

    def annotation(turn):
        return next((annotations_by_message[mid] for mid in reversed(turn["message_ids"])
                     if mid in annotations_by_message), turn.get("annotation_id"))

    def quote(turn, value=None):
        return {"turn": turn["turn"], "message_id": turn["message_ids"][-1] if turn["message_ids"] else None,
                "quote": value or turn["text"], "observed_at": turn["created_at"]}

    def record(kind, payload, cited, quotes):
        anchor = cited[-1]
        if anchor["turn"] not in fresh or not _safe(json.dumps(payload, ensure_ascii=False), *(q["quote"] for q in quotes)):
            return
        aid = next((annotation(turn) for turn in reversed(cited) if annotation(turn)), None)
        if aid is None and annotations_by_message and anchor["message_ids"]:
            # A proactive statement can precede the annotation that brought this conversation into the run.
            mid = anchor["message_ids"][-1]
            aid = annotations_by_message[min(annotations_by_message, key=lambda candidate: abs(candidate - mid))]
        observations.append({"kind": kind, "payload": payload, "quotes": quotes,
                             "observed_at": anchor["created_at"], "annotation_id": aid})

    observations, examples = [], {}
    for fact in _items(parsed, "facts"):
        claim, topic, kind = (_string(fact, key) for key in ("claim", "topic", "kind"))
        supplied = fact.get("quotes")
        if not claim or not topic or kind not in _FACT_KINDS or not isinstance(supplied, list) or not supplied:
            continue
        cited, quotes = [], []
        if "scope_hint" in fact and not isinstance(fact["scope_hint"], str):
            continue
        for row in supplied:
            resolved = refs([row.get("turn")]) if isinstance(row, dict) else []
            value = _string(row, "text") if resolved else ""
            if not resolved or resolved[0]["role"] != "staff" or not value or p._compact_ws(value) not in p._compact_ws(resolved[0]["text"]):
                break
            cited.extend(resolved)
            quotes.append(quote(resolved[0], value))
        else:
            if _supported_numbers(claim, quotes):
                record("fact", {"claim": claim, "topic": topic, "scope_hint": _string(fact, "scope_hint"), "kind": kind},
                       sorted(cited, key=lambda t: by_id[t["turn"]]), quotes)

    for index, turn in enumerate(turns):
        if turn["role"] != "staff" or turn["turn"] not in fresh:
            continue
        prior = turns[max(0, index - 3):index]
        customer = prior.pop()["text"] if prior and prior[-1]["role"] == "customer" else ""
        context = [{"role": msg["role"], "text": msg["text"]} for msg in prior]
        pair = {"customer": customer, "staff": turn["text"]}
        payload = {"context": context, "dialogue": [pair]}
        if turn.get("tool_trace"):
            payload["tool_trace"] = turn["tool_trace"]
        record("move", payload, [turn], [quote(turn)])

    flow = parsed.get("flow")
    if isinstance(flow, list) and flow and all(isinstance(row, dict) for row in flow):
        stages = [{"stage": _string(row, "stage"), "turn": _string(row, "turn")} for row in flow]
        ids = [stage["turn"] for stage in stages]
        cited = refs(ids)
        staff = [turn for turn in cited if turn["role"] == "staff"]
        if all(stage["stage"] for stage in stages) and [turn["turn"] for turn in cited] == ids and staff:
            record("flow", {"stages": stages}, cited, [quote(turn) for turn in staff])

    for row in _items(parsed, "examples"):
        turn_id = _string(row, "turn")
        turn = by_turn.get(turn_id)
        situation, action = _string(row, "situation"), _string(row, "action")
        if (row.get("keep") is not True or turn_id not in fresh or not turn or turn["role"] != "staff"
                or not by_id[turn_id] or turns[by_id[turn_id] - 1]["role"] != "customer"
                or not situation or not action or not _safe(situation, action)
                or p._has_long_digits(situation, action) or agent_loop._unsafe_text(turn["text"])):
            continue
        aid = annotation(turn)
        if aid is not None:
            examples[aid] = {"keep": True, "situation": situation, "action": action,
                             "message_ids": turn["message_ids"]}
    return observations, examples


def _inventory(ws):
    wiki = []
    for doc in ws.wiki_docs(actor="agent"):
        wiki.append({"path": doc.path.relative_to(ws.wiki_dir).as_posix(),
                     "title": str(doc.meta.get("title") or doc.path.stem),
                     "headings": re.findall(r"^#{1,6}\s+(.+)$", doc.body, re.M)[:10]})
    return {"wiki": wiki[:60], "skills": ws.skills()[:60]}


def _run_parallel(fn, items, max_workers):
    if max_workers > 1 and len(items) > 1:
        with ThreadPoolExecutor(max_workers=min(max_workers, len(items))) as pool:
            return list(pool.map(fn, items))
    return [fn(item) for item in items]


def _map(store, ws, run, anns, invoke, domain, *, max_workers=1):
    groups = defaultdict(list)
    for ann in anns:
        groups[ann["contact_id"]].append(ann)
    inventory = _inventory(ws)
    allow = annotations._collect_redact_allow(ws)
    observations, examples, checkpoints, jobs = [], {}, {}, []
    for cid, group in groups.items():
        conversation = store.conversation(cid) or {}
        names = annotations._collect_redact_names(ws, cid)
        display = str(conversation.get("display_name") or "").strip()
        if display and display != cid and re.fullmatch(r"[\u4e00-\u9fff]{2,4}|[A-Z][a-z]+(?: [A-Z][a-z]+){1,2}", display):
            names.append(display)
        names.extend(str((ann.get("sample") or {}).get("staff_name") or "") for ann in group)
        redact = Redactor(names=names, allow=allow)
        turns = _dialog(store, cid, group, redact)
        traces = {mid: ann["sample"]["tool_trace"] for ann in group
                  if (ann.get("sample") or {}).get("tool_trace") for mid in ann.get("message_ids", [])}
        for turn in turns:
            if turn["role"] == "staff" and turn["message_ids"] and turn["message_ids"][-1] in traces:
                turn["tool_trace"] = annotations._redact_value(redact, traces[turn["message_ids"][-1]])
        source_key = conversation.get("source_conv_key") or ""
        since = conversation.get("distilled_until_id") or 0
        by_message = {mid: ann["id"] for ann in group for mid in ann.get("message_ids") or []}
        first = next((i for i, t in enumerate(turns) if not t["message_ids"] or max(t["message_ids"]) > since
                      or any(mid in by_message for mid in t["message_ids"])), len(turns))
        for start in range(first, len(turns), 22):
            end = start + 22
            chunk = turns[max(0, start - 3):end]
            fresh = {t["turn"] for t in turns[start:end]
                     if not t["message_ids"] or max(t["message_ids"]) > since
                     or any(mid in by_message for mid in t["message_ids"])}
            if not fresh:
                continue
            payload = {
                "contact_id": cid, "turns": [{**t, "overlap": t["turn"] not in fresh} for t in chunk],
                "workspace_inventory": inventory, "industry": domain["industry"],
            }
            jobs.append((cid, source_key, chunk, fresh, by_message, payload))
        checkpoints[cid] = max((mid for t in turns for mid in t["message_ids"]), default=0)
    parsed_list = _run_parallel(
        lambda job: _request(invoke, DISTILL_MAP_SYSTEM_PROMPT, job[5], domain),
        jobs, max_workers,
    )
    for (cid, source_key, chunk, fresh, by_message, _), parsed in zip(jobs, parsed_list):
        extracted, labels = _extract(parsed, chunk, fresh, by_message)
        examples.update(labels)
        observations.extend({**obs, "contact_id": cid, "source_conv_key": source_key,
                             "persona_id": run["persona_id"], "run_id": run["id"]} for obs in extracted)
    return observations, examples, checkpoints


def _cluster_summary(observations):
    return [{k: v for k, v in r["payload"].items() if k != "relation"}
            for r in observations[:CLUSTER_SUMMARY_LIMIT]]


def _cluster(store, persona_id, invoke, domain, *, batch_size=CLUSTER_BATCH_SIZE, max_workers=1):
    specs = []
    for kind in ("fact", "flow", "move"):
        scope = "company" if kind in ("fact", "flow") else "persona"
        rows = store.list_observations(kind=kind, persona_id=None if scope == "company" else persona_id)
        groups = defaultdict(list)
        pending = [row for row in rows if not row["cluster_id"]]
        for row in rows:
            if row["cluster_id"]:
                groups[row["cluster_id"]].append(row)
        specs.append((kind, scope, groups, pending))

    def _run_kind(spec):
        kind, scope, groups, pending = spec
        updates = []
        for start in range(0, len(pending), batch_size):
            batch = pending[start : start + batch_size]
            prompt = PLAYBOOK_CLUSTER_SYSTEM_PROMPT if kind == "move" else DISTILL_CLUSTER_SYSTEM_PROMPT
            output = _request(invoke, prompt, {
                "scope": scope, "kind": kind,
                "clusters": {cid: _cluster_summary(observations) for cid, observations in groups.items()},
                "observations": [{"obs_id": r["id"], "payload": r["payload"]} for r in batch],
            }, domain)
            answers = {str(row.get("obs_id")): row for row in _items(output, "items")}
            aliases = {}
            for row in batch:
                answer = answers.get(str(row["id"]), {})
                relation = _string(answer, "relation")
                requested = _string(answer, "cluster_id")
                cid = aliases.get(requested, requested)
                if relation == "distinct" or relation not in _RELATIONS or cid not in groups:
                    relation, cid = "distinct", f"c-{kind}-{uuid.uuid4().hex[:8]}"
                    if requested and requested not in groups:
                        aliases[requested] = cid
                if kind == "move":
                    row["scene"] = _string(answer, "scene")
                    row["condition"] = _string(answer, "condition")
                row["cluster_id"] = cid
                row["payload"]["relation"] = relation
                updates.append((row["id"], cid, relation))
                groups[cid].append(row)
        return kind, groups, updates

    results = _run_parallel(_run_kind, specs, max_workers)
    clusters = {}
    for kind, groups, updates in results:
        for obs_id, cid, relation in updates:
            store.assign_observation_cluster(obs_id, cid, relation)
        clusters[kind] = groups
    return clusters


def _wiki_snippets(ws, topic, claim):
    query = topic + " " + claim
    tokens = set(re.findall(r"[a-zA-Z]{2,}", query.lower()))
    for seg in re.findall(r"[\u4e00-\u9fff]{2,}", query):
        tokens.update(seg[i : i + 2] for i in range(len(seg) - 1))
    matches = []
    for doc in ws.wiki_docs(actor="agent"):
        path = doc.path.relative_to(ws.wiki_dir).as_posix()
        heading = str(doc.meta.get("title") or doc.path.stem)
        lines = doc.body.splitlines()
        scored = [(sum(token in line.lower() for token in tokens), i) for i, line in enumerate(lines)]
        best_score, line_number = max(scored, default=(0, 0))
        score = best_score + 2 * sum(token in (heading + path).lower() for token in tokens)
        if score:
            matches.append((score, {"path": path, "title": heading,
                                    "snippet": "\n".join(lines[max(0, line_number - 4):line_number + 5])[:2000]}))
    return [data for _, data in sorted(matches, key=lambda item: -item[0])[:5]]


def _conflicting_facts(rows):
    ordered = sorted(rows, key=lambda row: (row["observed_at"], row["id"]))
    for index in range(len(ordered) - 1, 0, -1):
        newer = ordered[index]["payload"]
        for row in reversed(ordered[:index]):
            older = row["payload"]
            if older["claim"] == newer["claim"]:
                continue
            same_scope = (older["topic"], older["scope_hint"]) == (newer["topic"], newer["scope_hint"])
            earlier_numbers, later_numbers = _numbers(older["claim"]), _numbers(newer["claim"])
            if ("conflicts" in (older["relation"], newer["relation"])
                    or same_scope and earlier_numbers and later_numbers and earlier_numbers != later_numbers):
                return older["claim"], newer["claim"]
    return "", ""


def _wiki_candidate(ws, rows, invoke, domain, conflict):
    latest = max(rows, key=lambda row: (row["observed_at"], row["id"]))
    fact = latest["payload"]
    claim, topic = fact["claim"], fact["topic"]
    if fact["kind"] == "commitment":
        return {"title": topic, "after_text": claim, "sensitive": True, "boss_notified": True,
                "flags": ["commitment"], "payload": {"action": "commitment", "claim": claim}}

    result = _request(invoke, WIKI_SYNTHESIS_SYSTEM_PROMPT, {
        "target": "wiki_fact", "facts": [r["payload"] for r in rows],
        "wiki": _wiki_snippets(ws, topic, claim),
    }, domain)
    action = _string(result, "action")
    if not conflict[0] and action not in ("confirm", "skip", "create_doc", "append", "replace", "conflict"):
        return None
    old = _string(result, "stale_quote") or _string(result, "before_text")
    after = _string(result, "after_text") or claim
    claim = _string(result, "claim") or claim
    scope_note = _string(result, "scope_note")
    title = _string(result, "title") or topic
    if conflict[0]:
        if action != "conflict":
            claim = after = conflict[1]
            old = ""
        action = "conflict"
        old = old or conflict[0]
    if action in ("confirm", "skip"):
        return None
    quotes = [q for row in rows for q in row["quotes"]]
    if not _safe(claim, after, old, scope_note, title) or not _supported_numbers(f"{claim}\n{after}\n{scope_note}", quotes):
        return None

    wiki_path = _string(result, "wiki_path")
    if action == "create_doc" and not wiki_path:
        slug = re.sub(r"[^\w-]+", "-", topic.lower()).strip("-_")[:60] or latest["cluster_id"]
        wiki_path = f"learned/{slug}.md"
    if wiki_path:
        try:
            wiki_path, path = p._safe_wiki_path(ws, wiki_path)
        except p.ProposalValidationError:
            return None
        if action in ("append", "replace") and not path.is_file():
            return None
        if action == "replace" and (not old or path.read_text(encoding="utf-8").count(old) != 1):
            return None
        if action == "conflict":
            # A chat-only conflict has two sides but no Wiki excerpt to replace.
            stale_quote = old if path.is_file() and old and old in path.read_text(encoding="utf-8") else ""
        else:
            stale_quote = old
    elif action != "conflict":
        return None
    else:
        stale_quote = ""
    if action == "conflict" and not old:
        return None
    return {
        "title": title, "before_text": old, "after_text": after, "target_ref": wiki_path,
        "flags": ["conflict"] if action == "conflict" else [],
        "sensitive": p._check_sensitive(claim, after, scope_note, domain=domain, general=ws.preset == "general"),
        "boss_notified": action == "conflict" or p._check_sensitive(claim, after, scope_note, domain=domain, general=ws.preset == "general"),
        "payload": {"action": action, "claim": claim, "scope_note": scope_note, "wiki_path": wiki_path,
                    "stale_quote": stale_quote, "needs_confirm": result.get("needs_confirm") is True},
    }


def _decision(raw, moves, tools, sops, domain, general):
    evidence = {(pair.get("customer", ""), pair["staff"])
                for move in moves for pair in move.get("dialogue", []) if pair.get("staff")}
    decision = Decision.model_validate(raw)
    depth = decision.check(tools, sops, evidence)
    text = decision.model_dump_json()
    if not _safe(text) or p._check_sensitive(text, domain=domain, general=general):
        raise ValueError("不允许将敏感信息写入经验")
    return decision, depth


def _sop_candidate(ws, rows, related_moves, invoke, domain, tools, *, deep_rules=None):
    result = _request(invoke, SOP_SYNTHESIS_SYSTEM_PROMPT, {
        "target": "skill_sop", "flows": [r["payload"] for r in rows],
        "moves": [r["payload"] for r in related_moves], "skills": ws.skills(full=True),
        **({"deep_rules": deep_rules} if deep_rules else {}),
        "available_tools": sorted(tools),
    }, domain)
    action, sid = _string(result, "action"), _string(result, "skill_id")
    body = _string(result, "body") or _string(result, "after_text")
    name, description = _string(result, "name"), _string(result, "description")
    tool_names = result.get("tools", [])
    if deep_rules and "rules" not in result:
        return None
    if "rules" in result:
        rules = result["rules"]
        strategy = _string(result, "strategy")
        if not strategy or not isinstance(rules, list) or not rules:
            return None
        moves = [r["payload"] for r in related_moves]
        try:
            decisions = [_decision(r, moves, tools, set(), domain, ws.preset == "general")[0] for r in rules]
        except ValueError:
            return None
        package = {"strategy": strategy}
        if deep_rules:
            # The model names and summarizes the package. Only the original, validated
            # trees may replace a live rule; never rely on a lossy LLM transcription.
            decisions = [_live_decision(rule) for rule in deep_rules]
            package["origins"] = [{key: rule[key] for key in ("id", "source", "proposal_id") if key in rule}
                                  for rule in deep_rules]
        tool_names = sorted({name for decision in decisions for name in decision.tool_names()})
        package["rules"] = [d.model_dump() for d in decisions]
        body = json.dumps(package, ensure_ascii=False, indent=2)
        result.pop("before_text", None)
    if (action not in ("create", "update") or not body or not _safe(body, name, description)
            or not isinstance(tool_names, list)
            or any(not isinstance(tool, str) or tool not in tools for tool in tool_names)):
        return None
    try:
        path = ws.skill_path(sid)
    except ValueError:
        return None
    before, base_sha, mode = "", None, "full"
    if action == "update":
        if not path.is_file():
            return None
        raw = path.read_text(encoding="utf-8")
        before = _string(result, "before_text")
        if before and raw.count(before) != 1:
            return None
        base_sha = p._text_sha(raw)
        mode = "snippet" if before else "full"
        before = before or p.parse_doc(path).body
        if deep_rules:
            # Append only to a compatible structured package. Never overwrite its
            # earlier branches, examples or attribution with generated content.
            skill = ws.skill(sid)
            if not skill or not skill["enabled"] or not set(tool_names) <= set(skill["tools"]):
                return None
            try:
                old = json.loads(before)
                previous = [Decision.model_validate(r) for r in old["rules"]]
                p._reject_nested_sop(before)
            except (ValueError, KeyError, TypeError):
                return None
            if not previous or not any(_structure(r) == _structure(decisions[0]) for r in previous):
                return None
            if {r.condition for r in previous} & {r.condition for r in decisions}:
                return None
            old["rules"].extend(package["rules"])
            origins = old.setdefault("origins", [{} for _ in previous])
            if not isinstance(origins, list) or len(origins) != len(previous):
                return None
            origins.extend(package["origins"])
            body = json.dumps(old, ensure_ascii=False, indent=2)
            tool_names = skill["tools"]
        if before == body:
            return None
    elif path.exists() or not name:
        return None
    signature_text = f"create:{sid}" if action == "create" else f"update:{sid}:{body[:120]}"
    return {"title": name or sid, "after_text": body, "before_text": before,
            "base_sha": base_sha, "target_ref": sid,
            "signature": normalize_rule_signature(signature_text, target="skill_sop"),
            "sensitive": p._check_sensitive(body, domain=domain, general=ws.preset == "general"),
            "payload": {"action": action, "skill_id": sid, "body": body, "name": name,
                        "description": description, "tools": tool_names, "mode": mode}}


def _live_decision(rule):
    return Decision.model_validate({
        "condition": rule.get("condition") or rule.get("situation"),
        "strategy": rule.get("strategy") or rule.get("action"),
        "examples": rule.get("examples", []), "actions": rule.get("actions"),
    })


def _dialogue(decision):
    for example in decision.examples:
        yield {"customer": example.customer, "staff": example.reply}
    for action in decision.actions:
        for branch in getattr(action, "branches", ()):
            yield from _dialogue(branch)


def _structure(decision):
    # Conditions and examples differ by case. Repeated sibling shapes are shared.
    return decision.strategy, tuple(
        (action.type, getattr(action, "name", ""), frozenset(_structure(b) for b in getattr(action, "branches", ())))
        for action in decision.actions
    )


def propose_deep_sops(store, ws, run, synth, domain, available_tools, now):
    pid, ver = run["persona_id"], run["base_version"]
    personas = ws.staff_registry(store)
    with p._apply_lock:
        persona = personas.get(pid, version=ver, full=True)
        rules, _ = p._sync_manual_playbook_deletions(
            personas, pid, ver, persona["playbook"], personas.read_json(pid, ver, "playbook_rules.json", default=[]) or [], now,
        )
    groups = defaultdict(list)
    tools = available_tools
    for rule in rules:
        if not rule.get("id") or not rule.get("actions"):
            continue
        if tools is None:
            tools = load_tools()
        try:
            decision = _live_decision(rule)
            evidence = {(pair["customer"], pair["staff"]) for pair in _dialogue(decision)}
            depth = decision.check(tools, set(), evidence)
        except ValueError:
            continue  # Includes any SOP call, even in a sibling branch.
        if depth >= 5:
            key = (rule.get("scene") or rule["situation"], _structure(decision))
            groups[key].append({**rule, "tool_depth": depth})
    for group in groups.values():
        digest = p._text_sha(json.dumps([pid, ver, group], sort_keys=True))
        signature = normalize_rule_signature("deep:" + digest, target="skill_sop")
        if store.find_proposal_by_signature(pid, signature, scope="company",
                                            statuses=["open", "accepted", "rejected", "reverted"]):
            continue
        moves = [{"payload": {"dialogue": list(_dialogue(_live_decision(rule)))}} for rule in group]
        package = _sop_candidate(ws, [], moves, synth, domain, tools, deep_rules=group)
        if not package:
            continue
        ids = {r["id"] for r in group}
        originals = [rule for rule in rules if rule.get("id") in ids]
        sources = [store.get_proposal(rule["proposal_id"]) for rule in originals if rule.get("proposal_id")]
        sources = [source for source in sources if source and source["persona_id"] == pid]
        package["payload"].update(cluster_id="deep:" + digest, playbook_rules=originals)
        package.update(target="skill_sop", signature=signature,
                       customer_keys={key for source in sources for key in _customer_history(store, source)},
                       evidence=[e for source in sources for e in source["evidence"]],
                       source_annotation_ids=[aid for source in sources for aid in source["source_annotation_ids"]])
        prop, created = _persist_candidate(store, run, package, [], now, domain, set())
        if created:
            store.link_proposal_evidence(prop["id"], [e["observation_id"] for source in sources
                                                     for e in store.get_proposal_evidence(source["id"])])
            # A later batch can expand the same group before anyone reviews it.
            with p._apply_lock:
                for old in store.list_proposals(scope="company", target="skill_sop", status="open", limit=1000):
                    if old["id"] == prop["id"] or old["persona_id"] != pid or old["persona_version"] != ver:
                        continue
                    if ids.intersection(r["id"] for r in old["payload"].get("playbook_rules", [])):
                        store.update_proposal(old["id"], status="stale", decided_at=now)
            yield prop


def _obs_identity(row):
    payload = {key: value for key, value in row["payload"].items() if key != "relation"}
    quotes = [(quote["message_id"], quote["quote"]) for quote in row["quotes"]]
    return row["contact_id"], row["kind"], json.dumps([payload, quotes], sort_keys=True)


def _candidates(store, ws, run, clusters, open_props, past, touched, synth, merge, bullets, rules, domain, tools,
                *, max_workers=1):
    company_history = {
        (prop["target"], prop["payload"]["cluster_id"]): prop
        for prop in store.list_proposals(scope="company", limit=2000, order="asc")
        if prop["status"] in ("open", "accepted", "rejected", "reverted") and prop["payload"].get("cluster_id")
    }
    scene_names = {prop["payload"]["cluster_id"]: prop["payload"]["scene"]
                   for prop in [*open_props, *past] if prop["target"] == "playbook_rule"
                   and prop["payload"].get("scene") and prop["payload"].get("cluster_id")}
    all_moves = store.list_observations(kind="move") if clusters["flow"] else []

    tasks = []

    for kind, target in (("fact", "wiki_fact"), ("flow", "skill_sop"), ("move", "playbook_rule")):
        for cid, group in clusters[kind].items():
            if not any(row["contact_id"] in touched for row in group):
                continue
            # A cluster groups reviews, never the evidence for an individual reply.
            groups = ([[r] for r in group if r["run_id"] == run["id"]] if kind == "move" else [group])
            if kind == "fact":
                groups = [[row for row in group if (row["payload"]["kind"] == "commitment") == is_commitment]
                          for is_commitment in (False, True)]
            for rows in filter(None, groups):
                keys = {_customer(row) for row in rows}
                if kind == "fact":
                    cluster_key = cid + (":commitment" if rows[0]["payload"]["kind"] == "commitment" else "")
                    latest = company_history.get((target, cluster_key))
                    if latest:
                        linked = {obs["observation_id"] for obs in store.get_proposal_evidence(latest["id"])}
                        if all(row["id"] in linked for row in rows):
                            continue
                    existing = latest if latest and latest["status"] == "open" else None
                    conflict = _conflicting_facts(rows)
                    if existing and (not conflict[0] or existing["payload"].get("action") == "conflict"):
                        candidate = {"title": existing["title"], "payload": existing["payload"],
                                     "signature": existing["signature"], "flags": existing["flags"]}
                        tasks.append(("ready", target, cluster_key, rows, (candidate, existing)))
                    else:
                        tasks.append(("wiki", target, cluster_key, rows, (conflict, existing)))
                elif kind == "flow":
                    cluster_key = cid
                    if len({_customer(row) for row in rows if len(row["payload"]["stages"]) >= 3}) < 2:
                        continue
                    existing = next((prop for prop in open_props if prop["target"] == target
                                     and prop["payload"].get("cluster_id") == cid), None)
                    if existing:
                        candidate = {"title": existing["title"], "payload": existing["payload"],
                                     "signature": existing["signature"]}
                        tasks.append(("ready", target, cluster_key, rows, (candidate, None)))
                    else:
                        contacts = {row["contact_id"] for row in rows}
                        moves = [r for r in all_moves if r["contact_id"] in contacts]
                        tasks.append(("sop", target, cluster_key, rows, moves))
                else:
                    cluster_key = cid
                    if rows[0].get("scene"):
                        scene_names.setdefault(cid, rows[0]["scene"])
                    tasks.append(("playbook", target, cluster_key, rows, len(keys)))

    def _exec_task(task):
        mode, target, cluster_key, rows, extra = task
        if mode == "ready":
            candidate, _ = extra
        elif mode == "wiki":
            conflict, existing = extra
            candidate = _wiki_candidate(ws, rows, synth, domain, conflict)
            if candidate:
                payload = candidate["payload"]
                signature_text = (
                    f"wiki:{payload['wiki_path']}:{payload['stale_quote']}"
                    if payload.get("action") == "replace"
                    else f"{payload.get('action')}:{payload.get('wiki_path', '')}:{payload.get('claim', '')}"
                )
                candidate["signature"] = (existing["signature"] if existing else
                                          normalize_rule_signature(signature_text, target=target))
        elif mode == "sop":
            candidate = _sop_candidate(ws, rows, extra, synth, domain, tools)
        else:
            clue = rows[0]["payload"]
            response = _request(synth, PLAYBOOK_SYNTHESIS_SYSTEM_PROMPT, {
                "target": target, "moves": [clue], "existing_rules": rules,
                "scene": scene_names.get(cluster_key, ""), "condition": rows[0].get("condition", ""),
                "available_tools": sorted(tools), "available_sops": ws.skills(enabled_only=True),
            }, domain)
            if response.get("skip") is True:
                return []
            operation = _string(response, "operation") or "add"
            scene = _string(response, "scene") or _string(response, "situation")
            condition = _string(response, "condition") or rows[0].get("condition", "")
            if condition:
                scene = scene_names.get(cluster_key) or scene
            action = _string(response, "strategy") or _string(response, "action")
            structured = "actions" in response or "strategy" in response
            if structured:
                try:
                    decision, depth = _decision(
                        {k: response[k] for k in Decision.model_fields if k in response},
                        [clue], tools, {s["id"] for s in ws.skills(enabled_only=True)}, domain,
                        ws.preset == "general",
                    )
                except ValueError:
                    return []
            situation = f"{scene}（{condition}）" if condition else scene
            if operation != "add":
                rid = _string(response, "rule_id")
                previous = next((r for r in rules if rid and r.get("id") == rid), None)
                if not previous or operation != "update" or previous.get("source") == "human_correction":
                    return []
                situation = previous["situation"]
                scene = previous.get("scene") or situation
                condition = previous.get("condition", "")
                if not structured and action == previous["action"]:
                    return []
            if re.search(r"[\r\n<>]", situation + action):
                return []
            if p._check_sensitive(situation, action, domain=domain, general=ws.preset == "general"):
                return []
            if not scene or not action or not _safe(situation, action) or re.search(r"\d", action):
                return []
            if operation == "add" and re.search(r"\d", situation):
                return []
            payload = {"scene": scene, "condition": condition, "situation": situation,
                       "action": action, "operation": operation, "count": extra}
            summary, reply = _string(response, "context_summary"), _string(response, "reply")
            if (not structured and summary and reply and reply == clue["dialogue"][0]["staff"]
                    and _safe(summary, reply) and not re.search(r"\d|https?://|[<>]", summary + reply)
                    and not p._check_sensitive(reply, domain=domain, general=ws.preset == "general")):
                payload.update(context_summary=summary, reply=reply)
            if structured:
                if re.search(r"[<>]|https?://|\d{7}", decision.model_dump_json().replace("<sep>", "")):
                    return []
                payload.update(actions=decision.model_dump()["actions"], examples=decision.model_dump()["examples"],
                               tool_depth=depth)
            candidate = {"title": situation, "target_ref": "playbook.md", "after_text": action, "payload": payload}
        if not candidate:
            return []
        candidate["target"] = target
        candidate["payload"] = {**candidate["payload"], "cluster_id": cluster_key}
        return [(candidate, rows)]

    candidates = [item for batch in _run_parallel(_exec_task, tasks, max_workers) for item in batch]


    p._semantic_merge(
        [({}, data) for data, _ in candidates if data["target"] != "playbook_rule"], speaking_bullets=[], rules=rules,
        open_proposals=open_props, rejected_proposals=past, clues=[], invoke=merge,
    )
    for data, rows in candidates:
        target, payload = data["target"], data["payload"]
        if target == "playbook_rule":
            if str(data.get("merged_with", "")).startswith("R") or any(
                rule.get("situation") == payload["situation"] and _same_decision(rule, payload) for rule in rules
            ):
                continue
            data["title"], data["after_text"] = payload["situation"], payload["action"]
            data["signature"] = normalize_rule_signature(payload["situation"], target=target)
            previous = next((r for r in rules if r.get("situation") == payload["situation"]
                             or r.get("signature") == data["signature"]), None)
            if any(r.get("source") == "human_correction" and r.get("scene") == payload["scene"]
                   and r.get("condition") == payload["condition"] for r in rules):
                continue
            if previous and (previous.get("source") == "human_correction" or previous.get("sop_proposal_id")):
                continue
            if previous:
                payload["prev_rule"] = previous
                data["before_text"] = previous.get("action", "")
        yield data, rows


def _customer_history(store, prop):
    keys = prop["payload"].get("customer_keys")
    if keys is not None:
        return set(keys)
    return {(store.conversation(ann["contact_id"]) or {}).get("source_conv_key") or ann["contact_id"]
            for ann in store.annotations_by_ids(prop["source_annotation_ids"])}


def _unique_evidence(rows):
    return list({(r["contact_id"], r.get("message_id"), r["quote"], r["persona_id"]): r for r in rows}.values())


def _same_decision(left, right):
    return all(left.get(k) == right.get(k) for k in ("action", "actions", "examples"))


def _persist_candidate(store, run, data, rows, now, domain, tombstones, *, ws=None):
    pid = run["persona_id"]
    target = data.pop("target")
    signature = data["signature"]
    scope = "company" if target in ("wiki_fact", "skill_sop") else "persona"
    payload = data["payload"]
    keys = data.pop("customer_keys", {_customer(row) for row in rows})
    evidence = data.pop("evidence", [
        {**{k: q[k] for k in ("message_id", "quote", "observed_at")},
         "contact_id": r["contact_id"], "persona_id": r["persona_id"]}
        for r in rows for q in r["quotes"]
    ])
    source_ids = set(data.pop("source_annotation_ids", [])) | {r["annotation_id"] for r in rows if r["annotation_id"]}
    sources = {r["persona_id"] for r in rows} or {pid}
    flags = set(data.get("flags", []))
    if target == "playbook_rule" and len(keys) == 1:
        flags.add("single_source")
    if target == "wiki_fact":
        if len(keys) == 1:
            flags.add("single_source")
        if now - max(r["observed_at"] for r in rows) > 60 * 86400:
            flags.add("historical")
    payload.update(engine="induction", customer_keys=sorted(keys), distinct_customers=len(keys))

    with p._apply_lock:
        existing = store.find_proposal_by_signature(pid, signature, scope=scope, statuses=["open"])
        if existing and target == "playbook_rule":
            return None, False  # Legacy reviews remain explicit.
        if existing:
            current = existing["payload"]
            merged_keys = _customer_history(store, existing) | keys
            merged_flags = flags | set(existing["flags"])
            if len(merged_keys) > 1:
                merged_flags.discard("single_source")
            if any(now - row["observed_at"] <= 60 * 86400 for row in [*existing["evidence"], *evidence]):
                merged_flags.discard("historical")
            updates = {
                "source_persona_ids": sorted(set(existing["source_persona_ids"]) | sources),
                "source_annotation_ids": sorted(set(existing["source_annotation_ids"]) | source_ids),
                "evidence": _unique_evidence([*existing["evidence"], *evidence]),
                "flags": sorted(merged_flags),
                "payload": {**current, "customer_keys": sorted(merged_keys), "distinct_customers": len(merged_keys),
                            **({"count": len(merged_keys)} if target == "playbook_rule" else {})},
            }
            if "conflict" in flags and payload.get("action") == "conflict":
                updates.update({key: data[key] for key in ("title", "before_text", "after_text", "sensitive", "boss_notified")
                                if key in data})
                updates["payload"].update(payload)
                updates["boss_ack_at"] = None
            result = store.update_proposal(existing["id"], **updates)
        else:
            rejected = [store.get_proposal(proposal_id) for proposal_id in data.pop("previously_rejected", [])]
            same = store.find_proposal_by_signature(pid, signature, scope=scope, statuses=["accepted", "rejected", "reverted"])
            # A flow cluster keeps its identity even when a synopsis is worded differently.
            if target != "playbook_rule" and not same and payload.get("cluster_id"):
                same = next((prop for prop in store.list_proposals(persona_id=pid, scope=scope, target=target, limit=1000)
                             if prop["payload"].get("cluster_id") == payload["cluster_id"]
                             and prop["status"] in ("accepted", "rejected", "reverted")), None)
            if same:
                if same["status"] == "accepted" and target != "playbook_rule" and "conflict" not in flags:
                    return None, False
                if same["status"] in ("rejected", "reverted"):
                    rejected.append(same)
            rejected = [prop for prop in rejected if prop]
            if rejected:
                previous_keys = set().union(*(_customer_history(store, prop) for prop in rejected))
                if not keys - previous_keys:
                    return None, False
                payload["previously_rejected"] = sorted({prop["id"] for prop in rejected})
            elif signature in tombstones:
                payload["previously_rejected"] = True
            result = store.create_proposal({
                **data, "run_id": run["id"], "persona_id": pid, "persona_version": run["base_version"],
                "category": "feedback", "target": target, "flags": sorted(flags),
                "rationale": f"{len(keys)} 位不同{domain['customer_label']}的对话证据",
                "source_persona_ids": sorted(sources), "source_annotation_ids": sorted(source_ids),
                "evidence": _unique_evidence(evidence),
            })
        store.link_proposal_evidence(result["id"], [row["id"] for row in rows])
        if target == "playbook_rule":
            result = p._auto_apply(store, ws, result)
            if not result:
                return None, False
    if result["boss_notified"] and (not existing or result.get("boss_ack_at") is None):
        store.publish({"type": "boss_alert", "proposal_id": result["id"], "persona_id": result["persona_id"]})
    return result, existing is None


def distill(store, ws, run, anns, *, map_invoke, cluster_invoke, synth_invoke, merge_invoke,
            bullets, rules, tombstones, now, domain, available_tools=None,
            map_workers=1, cluster_workers=1, synth_workers=1):
    with _LOCK:
        mapped, labels, checkpoints = _map(store, ws, run, anns, map_invoke, domain, max_workers=map_workers)
        pid = run["persona_id"]
        contacts = set(checkpoints)
        seen = {_obs_identity(row) for cid in contacts for row in store.list_observations(contact_id=cid)
                if row["persona_id"] == pid}
        new = []
        for row in mapped:
            identity = _obs_identity(row)
            if identity not in seen:
                seen.add(identity)
                new.append(row)
        inserted = store.add_observations(new)
        try:
            clusters = _cluster(store, pid, cluster_invoke, domain, max_workers=cluster_workers)
            open_props = [*store.list_proposals(persona_id=pid, scope="persona", status="open", limit=1000),
                          *store.list_proposals(scope="company", status="open", limit=1000)]
            past = [prop for prop in store.list_proposals(persona_id=pid, scope="persona", limit=1000)
                    if prop["status"] in ("rejected", "reverted")]
            candidates = list(_candidates(store, ws, run, clusters, open_props, past, contacts,
                                          synth_invoke, merge_invoke, bullets, rules, domain,
                                          available_tools if available_tools is not None else load_tools(),
                                          max_workers=synth_workers))
            # One write per condition, with all corroborating observations linked.
            by_signature = {}
            unique = []
            for data, rows in candidates:
                if data["target"] == "playbook_rule":
                    if data["signature"] in by_signature:
                        first, linked = by_signature[data["signature"]]
                        if _same_decision(first["payload"], data["payload"]):
                            linked.extend(rows)
                            first["payload"]["count"] = len({_customer(row) for row in linked})
                        continue
                    by_signature[data["signature"]] = data, rows
                unique.append((data, rows))
            candidates = unique
            # Prefer the most independently corroborated rule when approaching the limits.
            candidates.sort(key=lambda item: -len({_customer(row) for row in item[1]}))
            props = {}
            total_rules = len(rules) + sum(prop["target"] == "playbook_rule" and not prop["payload"].get("prev_rule")
                                           for prop in open_props)
            for data, rows in candidates:
                target = data["target"]
                new_rule = not data["payload"].get("prev_rule")
                if target == "playbook_rule" and new_rule and total_rules >= MAX_PLAYBOOK_RULES:
                    continue
                prop, created = _persist_candidate(store, run, data, rows, now, domain, tombstones, ws=ws)
                if prop:
                    props[prop["id"]] = prop
                    if created and target == "playbook_rule":
                        total_rules += int(new_rule)
            staff_moves = defaultdict(list)
            for rows in clusters["move"].values():
                for row in rows:
                    for quote in row["quotes"]:
                        staff_moves[(row["contact_id"], quote["message_id"])].append(row)
            for ann in anns:
                if ann["id"] in labels:
                    label = labels[ann["id"]]
                    moves = [row for mid in label.pop("message_ids") for row in staff_moves[(ann["contact_id"], mid)]]
                    label["cluster_id"] = moves[0]["cluster_id"] if moves else None
                    label["observation_ids"] = [row["id"] for row in moves]
            for cid, message_id in checkpoints.items():
                if message_id:
                    store.update_distilled_until(cid, message_id)
            observed_ids = {row["annotation_id"] for row in mapped if row["annotation_id"]}
            return list(props.values()), labels, observed_ids
        except Exception:
            store.delete_observations_by_ids([row["id"] for row in inserted])
            raise
