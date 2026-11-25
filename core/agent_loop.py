"""AI 接待循环：静态会话系统头 + 最近消息 + 单轮动态尾 → 员工模型/LoRA（可多轮调工具）→ 统一投递层发出回复。"""

from __future__ import annotations

import copy
import hashlib
import json
import logging
import os
import re
import threading
import time
import uuid
import weakref
from dataclasses import replace
from typing import Any

from plugins.messaging.send_message import markdown_issue

from . import llm
from .embeddings import Embeddings
from .prompt import (
    attach_turn_context,
    build_profile_snapshot,
    build_reply_rhythm,
    diff_profile_snapshot,
    is_dialog_message,
    maybe_compact_conversation,
    render_agent_instruction,
    render_compacted_history_message,
    render_profile_snapshot,
    render_turn_context,
    retrieve_golden_examples,
)
from .reply_delivery import BUBBLE_SEP, deliver_text, split_bubbles
from .agent_registry import DEFAULT_PERSONA, Staff
from .tools import READ_SKILL_TOOL, ToolContext, call_tool, load_tools

HISTORY_LIMIT = 30
MAX_TOOL_ROUNDS = 6
DEFAULT_MAX_BUBBLES = 4
log = logging.getLogger(__name__)
INTERNAL_REPLY = re.compile(
    r"<\s*/?\s*think\b|[｜|]DSML[｜|]|^\s*#{1,6}\s|"
    r"\b(?:let me|i should|i'll|tool_calls?|schedule_interview|handoff_human|get_rider_profile|update_rider_profile|contact_profile|search_wiki|"
    r"send_message|send_map_location|check_job_available|read_skill)\b", re.I | re.M)
DRAFT_TURN_INSTRUCTION = (
    "现在由人工客服接待，你只负责为人工客服起草下一条回复，直接给出要发的内容，不要解释。"
)
EMPTY_REPLY_REMINDER = "你还没有输出给骑手的回复文字。请直接给出简短口语的回复内容，不要只调用工具不说话。"


# ---- AI 员工与模型 ----
def models(ctx: ToolContext) -> llm.Models:
    return llm.Models(ctx.workspace.root, ctx.config.get("secrets_path"))


def embeddings_of(ctx: ToolContext) -> Embeddings:
    return Embeddings(ctx.workspace.root, ctx.config.get("secrets_path"))


def staff_of(ctx: ToolContext, contact_id: str) -> dict[str, Any]:
    """会话所属 AI 员工（含 persona/playbook）；未分配或已删除时用 default 员工。"""
    conv = ctx.store.ensure_conversation(contact_id)
    return Staff(ctx.workspace.root).resolve(conv.get("agent_id"))


def target_of(ctx: ToolContext, staff: dict[str, Any]) -> llm.Target:
    m = staff["model"]
    return models(ctx).target(m.get("provider"), m.get("model"), m.get("lora"), m.get("temperature"))


def can_auto_reply(ctx: ToolContext, contact_id: str) -> bool:
    staff = staff_of(ctx, contact_id)
    return staff["enabled"] and target_of(ctx, staff).usable


def skills_for(ctx: ToolContext, staff: dict[str, Any]) -> list[dict[str, Any]]:
    enabled = ctx.workspace.skills(enabled_only=True, full=False)
    allow = staff.get("skills")
    if allow is None:
        return enabled
    allow_set = set(allow)
    return [s for s in enabled if s["id"] in allow_set]


def tools_for(ctx: ToolContext, staff: dict[str, Any], read_only: bool = False) -> list[dict[str, Any]]:
    allow = set(staff.get("tools") or [])
    tools = (ctx.plugins.available() if ctx.plugins is not None
             else {k: v for k, v in load_tools().items() if k != READ_SKILL_TOOL.name})
    out = [t.schema() for t in tools.values()
           if (not allow or t.name in allow) and not (read_only and t.writes)]
    if skills_for(ctx, staff):
        out.append(READ_SKILL_TOOL.schema())
    return out


def _with_meta(ctx: ToolContext, meta: dict[str, Any]) -> ToolContext:
    """渠道副本：本轮 AI 发出的消息（含 send_message / send_file）都带上员工与模型信息。"""
    channels = {}
    for name, ch in ctx.channels.items():
        ch = copy.copy(ch)
        if isinstance(getattr(ch, "meta", None), dict):
            ch.meta = {**ch.meta, **meta}
            ch.turn_version = ctx.turn_version
        channels[name] = ch
    return replace(ctx, channels=channels)


# ---- 提示词与历史 ----

def profile_snapshot(ctx: ToolContext, contact_id: str) -> dict[str, Any]:
    return build_profile_snapshot(contact_id, ctx.workspace.client(contact_id), ctx.workspace.client_schema())


def profile_summary(ctx: ToolContext, contact_id: str) -> str:
    return render_profile_snapshot(profile_snapshot(ctx, contact_id))


def _resolve_profile_prompt_parts(ctx: ToolContext, contact_id: str) -> tuple[str, str]:
    """冻结会话首次骑手档案作静态基线，仅把相对基线的新增/变更字段送入单轮动态尾。"""
    live = profile_snapshot(ctx, contact_id)
    baseline = ctx.store.ensure_prompt_baseline(contact_id, "contact_profile", live)
    return render_profile_snapshot(baseline), diff_profile_snapshot(baseline, live)


def _last_customer_message_id(ctx: ToolContext, contact_id: str) -> int | None:
    for m in reversed(ctx.store.messages(contact_id, limit=HISTORY_LIMIT)):
        if m["role"] == "customer":
            return m["id"]
    return None


def skills_prompt(ctx: ToolContext, staff: dict[str, Any]) -> str:
    items = skills_for(ctx, staff)
    if not items:
        return ""
    lines = [f"- {s['id']}（{s['name']}）：{s['description'] or '按需调用 read_skill 查看详细步骤'}" for s in items]
    return ("可用业务技能目录（遇到匹配场景时，先调用 read_skill(skill_id) 加载完整 SOP 步骤，再调用底座工具或回复）：\n"
            + "\n".join(lines))


def system_prompt(
    ctx: ToolContext,
    contact_id: str,
    staff: dict[str, Any] | None = None,
    *,
    tools: list[dict[str, Any]] | None = None,
    read_only: bool = False,
    contact_profile: str | None = None,
) -> str:
    """只拼会话级静态 System Prompt（messages[0]），含冻结骑手基线，不含任何单轮动态字段。"""
    staff = staff or staff_of(ctx, contact_id)
    tool_list = tools if tools is not None else tools_for(ctx, staff, read_only=read_only)
    tool_names = {t["function"]["name"] for t in tool_list}
    if contact_profile is None:
        contact_profile, _ = _resolve_profile_prompt_parts(ctx, contact_id)
    return render_agent_instruction(
        "external",
        staff.get("name") or staff["id"],
        contact_profile=contact_profile,
        has_wiki_search_tool="search_wiki" in tool_names,
        configured_instructions=staff.get("persona") or DEFAULT_PERSONA,
        playbook=staff.get("playbook") or "",
        skills_catalog=skills_prompt(ctx, staff),
    )


def turn_context(
    ctx: ToolContext,
    contact_id: str,
    staff: dict[str, Any],
    *,
    query: str = "",
    current_time: str = "",
    contact_profile_update: str | None = None,
    reply_rhythm: str = "",
    turn_instruction: str = "",
) -> str:
    """拼装贴在最后一条 user 尾部的单轮临时动态上下文，绝不入库。"""
    if contact_profile_update is None:
        _, contact_profile_update = _resolve_profile_prompt_parts(ctx, contact_id)
    examples_file = Staff(ctx.workspace.root).personas.examples_path(staff.get("persona_id"), staff.get("persona_version"))
    examples = (
        retrieve_golden_examples(examples_file, query, embeddings=embeddings_of(ctx),
                                 embedding_id=(staff.get("model") or {}).get("embedding"))
        if (examples_file and query.strip())
        else ""
    )
    return render_turn_context(
        "external",
        current_time=current_time or time.strftime("%Y-%m-%d %H:%M"),
        contact_profile_update=contact_profile_update,
        golden_examples=examples,
        reply_rhythm=reply_rhythm,
        turn_instruction=turn_instruction,
    )


def _render(m: dict) -> str:
    if m["kind"] == "file":
        return f"[文件] {m['meta'].get('name') or m['text']}"
    return m["text"]


def _rows_to_history(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """customer → user；agent/human → assistant；system 事件 → 系统补充说明。相邻同角色用 <sep> 合并。"""
    out: list[dict[str, Any]] = []
    for m in rows:
        if m["role"] == "system":
            meta = m["meta"]
            if meta.get("event") != "handoff":
                continue
            role, content = "system", f"（系统记录：{m['text']}）"
        else:
            role = "user" if m["role"] == "customer" else "assistant"
            content = _render(m)  # 人工客服的话也算我方（assistant），模型据此保持口径一致
        if out and out[-1]["role"] == role and role != "system":
            out[-1]["content"] += BUBBLE_SEP + content
        else:
            out.append({"role": role, "content": content})
    return out


def history(
    ctx: ToolContext,
    contact_id: str,
    limit: int = HISTORY_LIMIT,
    *,
    after_id: int | None = None,
) -> list[dict[str, Any]]:
    """customer → user；agent/human → assistant；system 事件 → 系统补充说明。相邻同角色用 <sep> 合并。"""
    if after_id is not None and after_id > 0:
        dialog_rows = [m for m in ctx.store.messages_after(contact_id, after_id=after_id) if is_dialog_message(m)]
        rows = dialog_rows[-limit:] if limit > 0 else []
    else:
        rows = ctx.store.messages(contact_id, limit=limit)
    return _rows_to_history(rows)


def _build_history_context(
    ctx: ToolContext,
    contact_id: str,
    *,
    summary: str = "",
    until_id: int = 0,
    limit: int = HISTORY_LIMIT,
) -> tuple[dict[str, str] | None, list[dict[str, Any]]]:
    """返回 (独立压缩摘要消息或 None, 未压缩的真实历史消息列表)。"""
    cleaned = (summary or "").strip()
    if cleaned and until_id > 0:
        return (
            render_compacted_history_message(cleaned),
            history(ctx, contact_id, limit=limit, after_id=until_id),
        )
    return None, history(ctx, contact_id, limit=limit)


def _assemble_messages(
    prompt: str,
    hist: list[dict[str, Any]],
    dynamic_ctx: str,
    compacted_msg: dict[str, str] | None = None,
) -> list[dict[str, Any]]:
    """组装最终发给模型的 messages，保证动态尾只贴在真实 user 尾，绝不污染 messages[0] 与 messages[1]。"""
    hist_with_ctx = attach_turn_context(hist, dynamic_ctx)
    if compacted_msg is not None:
        return [{"role": "system", "content": prompt}, compacted_msg, *hist_with_ctx]
    return [{"role": "system", "content": prompt}, *hist_with_ctx]


def _maybe_compact_for_turn(
    ctx: ToolContext,
    contact_id: str,
    target: llm.Target,
) -> tuple[str, int, bool]:
    """主对话前检查并执行长会话滚动压缩；模型不可用或异常时静默降级返回旧压缩状态。"""
    if not target.usable:
        summary, until_id = ctx.store.get_compaction(contact_id)
        return summary, until_id, False
    compact_target = replace(target, temperature=0.1)

    def _summarize(msgs: list[dict[str, str]]) -> str:
        resp = llm.chat(msgs, tools=None, target=compact_target)
        return (resp.get("content") or "") if isinstance(resp, dict) else ""

    return maybe_compact_conversation(ctx.store, contact_id, summarize_fn=_summarize)


# ---- 事件 ----
def _event(ctx: ToolContext, contact_id: str, text: str, meta: dict[str, Any]) -> dict:
    return ctx.store.add_message(contact_id, "system", text, kind="event", meta=meta)


def _preview(result: dict) -> str:
    s = json.dumps(result.get("result") if result.get("ok") else result.get("error"), ensure_ascii=False, default=str)
    return s if len(s) <= 300 else s[:300] + "…"


_SENDERS = {"send_message", "send_file", "send_map_location"}


def _exec_tool_calls(
    ctx: ToolContext,
    contact_id: str,
    calls: list[dict],
    allowed: set[str],
    log: bool,
    sent: set[tuple[str, str]],
    *,
    max_bubbles: int | None = None,
) -> list[dict]:
    msgs = []
    for c in calls:
        if not ctx.turn_current():
            break
        fn = c.get("function") or {}
        name = fn.get("name", "")
        private = log and ctx.plugins is not None and ctx.plugins.external_tool(name)
        raw = fn.get("arguments") or "{}"
        args: dict[str, Any] = {}
        try:
            args = json.loads(raw) if isinstance(raw, str) else dict(raw)
            if not isinstance(args, dict):
                raise ValueError("参数必须是 JSON 对象")
            key = None
            if name in _SENDERS and (name != "send_file" or args.get("path")):
                key = (name, json.dumps(args, ensure_ascii=False, sort_keys=True))
            if name == "send_message" and (
                err := _reject_reason(str(args.get("text") or ""), max_bubbles=max_bubbles)
            ):
                result = {"ok": False, "error": f"消息未发送：{err}。请修改后重新发送"}
            elif key and key in sent:
                result = {"ok": False, "error": "本轮已经发过相同内容，不要重复发送"}
            else:
                result = (call_tool(ctx, name, args) if name in allowed
                          else {"ok": False, "error": f"当前不能使用工具：{name}"})
                if key and result.get("ok"):
                    sent.add(key)
        except ValueError as e:  # 含 JSONDecodeError
            args, result = {"_raw": raw}, {"ok": False, "error": f"参数不合法：{e}"}
        except Exception:  # 工具内部的意外错误也不让循环崩
            result = {"ok": False, "error": "工具执行失败，请重试或联系人工"}
        if log:
            preview = ("执行成功" if result.get("ok") else "执行失败") if private else _preview(result)
            tool_meta: dict[str, Any] = {
                "event": "tool",
                "name": name,
                "arguments": {} if private else args,
                "ok": bool(result.get("ok")),
                "result": preview,
            }
            if ctx.config.get("turn_id"):
                tool_meta["turn_id"] = ctx.config["turn_id"]
            _event(ctx, contact_id, f"{name}：{preview}", tool_meta)
        content = json.dumps(result, ensure_ascii=False, default=str)
        msgs.append({"role": "tool", "tool_call_id": c.get("id", name),
                     "content": content if len(content) <= 6000 else content[:6000] + "…（已截断）"})
    return msgs


def _max_bubbles_of(ctx: ToolContext) -> int | None:
    """解析单轮最大气泡数上限；默认 4，设为 <= 0 时关闭气泡条数限制。"""
    raw = ctx.config.get("max_bubbles")
    if raw is None:
        raw = os.environ.get("PCA_MAX_BUBBLES")
    if raw in (None, "") or isinstance(raw, bool):
        return DEFAULT_MAX_BUBBLES
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return DEFAULT_MAX_BUBBLES
    return val if val > 0 else None


def _reject_reason(text: str, *, max_bubbles: int | None = None) -> str | None:
    """校验待发送回复；无问题返回 None，否则返回可直接作为纠偏补充提示的具体错误说明。"""
    reasons: list[str] = []
    if INTERNAL_REPLY.search(text):
        reasons.append("包含内部思考、工具名或内部指令（不要描述内部过程，需要工具时请直接调用）")
    if md := markdown_issue(text):
        reasons.append(f"包含微信不渲染的 Markdown（{md}），请改成纯文本")
    line_cap = 16 if BUBBLE_SEP in text else 8
    line_count = len(text.splitlines())
    if line_count > line_cap:
        reasons.append(f"回复行数过多（共 {line_count} 行，超过 {line_cap} 行上限），请精简成简短口语")
    if max_bubbles is not None and max_bubbles > 0:
        bubbles = split_bubbles(text)
        if len(bubbles) > max_bubbles:
            reasons.append(f"单轮拆出了 {len(bubbles)} 条气泡，超过最多 {max_bubbles} 条上限，请合并意思相近的内容")
    return "；".join(reasons) if reasons else None


def _unsafe_text(text: str) -> bool:
    return _reject_reason(text) is not None


def _loop(
    ctx: ToolContext,
    contact_id: str,
    messages: list[dict],
    tools: list[dict],
    log: bool,
    target: llm.Target | None = None,
    *,
    max_bubbles: int | None = None,
) -> tuple[str, int]:
    """返回 (最终文本, 工具调用次数)。超过 MAX_TOOL_ROUNDS 后不再给工具，逼模型直接作答。"""
    n_calls = 0
    tool_rounds = 0
    allowed = {t["function"]["name"] for t in tools}
    sent: set[tuple[str, str]] = set()
    retried_empty = False
    retried_text = False
    msgs = list(messages)
    for _ in range(MAX_TOOL_ROUNDS + 3):
        if not ctx.turn_current():
            return "", n_calls
        offer_tools = tools if (tools and tool_rounds < MAX_TOOL_ROUNDS and not retried_empty) else None
        msg = llm.chat(msgs, tools=offer_tools, target=target)
        if not ctx.turn_current():
            return "", n_calls
        calls = msg.get("tool_calls") or []
        text = (msg.get("content") or "").strip()
        if not calls:
            if sent:
                return "", n_calls
            if not text:
                if retried_empty:
                    return "", n_calls
                retried_empty = True
                msgs = [*msgs, {"role": "system", "content": EMPTY_REPLY_REMINDER}]
                continue
            err = _reject_reason(text, max_bubbles=max_bubbles)
            if not err:
                return text, n_calls
            if retried_text:
                raise llm.LLMError(f"模型未返回可发送的客服回复：{err}")
            retried_text = True
            msgs = [
                *msgs,
                {"role": "assistant", "content": text},
                {
                    "role": "system",
                    "content": (
                        f"上一条回复未发送，触发校验错误：{err}。"
                        "请结合上一条内容直接修正上述问题后重新回复（不要解释或道歉）。"
                    ),
                },
            ]
            continue
        if tool_rounds >= MAX_TOOL_ROUNDS:
            return "", n_calls
        tool_rounds += 1
        n_calls += len(calls)
        msgs.append({"role": "assistant", "content": text, "tool_calls": calls})
        msgs.extend(
            _exec_tool_calls(
                ctx,
                contact_id,
                calls,
                allowed,
                log,
                sent,
                max_bubbles=max_bubbles,
            )
        )
    return "", n_calls


# ---- 对外入口 ----
_active: set[tuple] = set()
_active_turns: dict[tuple, str] = {}
_started_versions: weakref.WeakKeyDictionary[Any, dict[str, int]] = weakref.WeakKeyDictionary()
_pending: dict[tuple, bool] = {}
_guard = threading.Lock()


def turn_active(store, contact_id: str) -> bool:
    with _guard:
        return (store, contact_id) in _active


def active_turn_id(store, contact_id: str) -> str | None:
    with _guard:
        return _active_turns.get((store, contact_id))


def last_started_version(store, contact_id: str) -> int | None:
    with _guard:
        versions = _started_versions.get(store)
        return versions.get(contact_id) if versions else None


def is_turn_active(store, contact_id: str, turn_key: str, message_ids: list[int] | None = None) -> bool:
    """判断指定轮次是否仍在生成或逐条投递气泡中。"""
    tid = active_turn_id(store, contact_id)
    if tid is not None:
        return tid == turn_key
    if not turn_active(store, contact_id):
        return False
    latest = store.latest_agent_text_message(contact_id) if hasattr(store, "latest_agent_text_message") else None
    if latest is None:
        return True
    if message_ids:
        return latest["id"] in message_ids
    return latest.get("meta", {}).get("turn_id") == turn_key


def _prompt_sha(messages: list[dict[str, Any]]) -> str:
    content = str(messages[0].get("content") or "") if messages else ""
    return hashlib.sha256(content.encode("utf-8")).hexdigest()[:12]


def run_turn(ctx: ToolContext, contact_id: str, force: bool = False) -> dict:
    """让 AI 回复一轮。同一骑手正在回复时，新请求排队合并为再跑一轮。force=True 时忽略会话状态。"""
    key = (ctx.store, contact_id)
    def publish(active: bool):
        ctx.store.publish({"type": "agent_turn", "contact_id": contact_id, "active": active})

    with _guard:
        if key in _active:
            _pending[key] = _pending.get(key, False) or force
            return {"ok": True, "skipped": "busy"}
        _active.add(key)
        publish(True)
    try:
        while True:
            res = _run_once(ctx, contact_id, force)
            with _guard:
                if key not in _pending:
                    _active.remove(key)
                    publish(False)
                    return res
                force = _pending.pop(key)
    except BaseException:
        with _guard:
            _active.discard(key)
            _pending.pop(key, None)
            publish(False)
        raise


def _run_once(ctx: ToolContext, contact_id: str, force: bool) -> dict:
    ctx = replace(ctx, contact_id=contact_id, actor="agent", turn_version=ctx.store.turn_version(contact_id))
    conv = ctx.store.ensure_conversation(contact_id)
    if not force and conv["status"] in ("human", "resolved"):
        return {"ok": True, "skipped": conv["status"]}
    turn_id = uuid.uuid4().hex[:12]
    key = (ctx.store, contact_id)
    with _guard:
        _active_turns[key] = turn_id
    try:
        staff = staff_of(ctx, contact_id)
        if not force and not staff["enabled"]:
            return {"ok": True, "skipped": "agent_disabled", "agent_id": staff["id"]}
        with _guard:
            if ctx.turn_version is not None:
                versions = _started_versions.setdefault(ctx.store, {})
                versions[contact_id] = max(versions.get(contact_id, -1), ctx.turn_version)
        target = target_of(ctx, staff)
        allowed_skills = {s["id"] for s in skills_for(ctx, staff)}
        tools = tools_for(ctx, staff)
        compacted_summary, compacted_until_id, compacted = _maybe_compact_for_turn(ctx, contact_id, target)
        live_snapshot = profile_snapshot(ctx, contact_id)
        if compacted:
            baseline_snapshot = ctx.store.set_prompt_baseline(contact_id, "contact_profile", live_snapshot)
        else:
            baseline_snapshot = ctx.store.ensure_prompt_baseline(contact_id, "contact_profile", live_snapshot)
        baseline_profile = render_profile_snapshot(baseline_snapshot)
        profile_update = diff_profile_snapshot(baseline_snapshot, live_snapshot)
        compacted_msg, hist = _build_history_context(
            ctx,
            contact_id,
            summary=compacted_summary,
            until_id=compacted_until_id,
        )
        last_user = next((m["content"] for m in reversed(hist) if m["role"] == "user"), "")
        last_msg_id = _last_customer_message_id(ctx, contact_id)
        turn_key = str(last_msg_id) if last_msg_id is not None else ""
        rhythm = build_reply_rhythm(
            agent_id=staff["id"],
            contact_id=contact_id,
            turn_key=turn_key,
            query=last_user,
        )
        prompt = system_prompt(ctx, contact_id, staff, tools=tools, contact_profile=baseline_profile)
        dynamic_ctx = turn_context(
            ctx,
            contact_id,
            staff,
            query=last_user,
            contact_profile_update=profile_update,
            reply_rhythm=rhythm,
        )
        messages = _assemble_messages(prompt, hist, dynamic_ctx, compacted_msg)
        prompt_sha = _prompt_sha(messages)
        turn_meta = {
            "turn_id": turn_id,
            "agent_id": staff["id"],
            "persona_id": staff.get("persona_id"),
            "persona_version": staff.get("persona_version"),
            "prompt_sha": prompt_sha,
            **target.meta(),
        }
        ctx = replace(ctx, config={**ctx.config, "allowed_skills": allowed_skills, "turn_id": turn_id})
        ctx = _with_meta(ctx, turn_meta)
        text, n_calls = _loop(
            ctx,
            contact_id,
            messages,
            tools,
            log=True,
            target=target,
            max_bubbles=_max_bubbles_of(ctx),
        )
        sent = deliver_text(ctx.channel_for(contact_id), contact_id, text) if text and ctx.turn_current() else []
        return {"ok": True, "tool_calls": n_calls, "messages": sent or [], "agent_id": staff["id"], "turn_id": turn_id}
    except Exception as e:
        error = str(e) if isinstance(e, llm.LLMError) else "AI 回复失败，请重试"
        log.warning("AI 回复失败：%s", type(e).__name__)
        if ctx.turn_current():
            _event(ctx, contact_id, f"AI 回复出错：{error}", {"event": "error", "error": error})
        return {"ok": False, "error": error}
    finally:
        with _guard:
            if _active_turns.get(key) == turn_id:
                _active_turns.pop(key, None)


def draft_reply_with_meta(ctx: ToolContext, contact_id: str) -> dict[str, Any]:
    """给人工“AI 帮写”：只用只读工具，不写事件、不发送、不触发压缩写库；附带模型与人格元数据。"""
    staff = staff_of(ctx, contact_id)
    target = target_of(ctx, staff)
    allowed_skills = {s["id"] for s in skills_for(ctx, staff)}
    ctx = replace(ctx, contact_id=contact_id, actor="agent", config={**ctx.config, "allowed_skills": allowed_skills})
    tools = tools_for(ctx, staff, read_only=True)
    compacted_summary, compacted_until_id = ctx.store.get_compaction(contact_id)
    compacted_msg, hist = _build_history_context(
        ctx,
        contact_id,
        summary=compacted_summary,
        until_id=compacted_until_id,
    )
    last_user = next((m["content"] for m in reversed(hist) if m["role"] == "user"), "")
    baseline_profile, profile_update = _resolve_profile_prompt_parts(ctx, contact_id)
    prompt = system_prompt(ctx, contact_id, staff, tools=tools, contact_profile=baseline_profile)
    dynamic_ctx = turn_context(
        ctx,
        contact_id,
        staff,
        query=last_user,
        contact_profile_update=profile_update,
        turn_instruction=DRAFT_TURN_INSTRUCTION,
    )
    messages = _assemble_messages(prompt, hist, dynamic_ctx, compacted_msg)
    text, _ = _loop(
        ctx,
        contact_id,
        messages,
        tools,
        log=False,
        target=target,
        max_bubbles=_max_bubbles_of(ctx),
    )
    return {
        "text": text,
        "meta": {
            "agent_id": staff["id"],
            "persona_id": staff.get("persona_id"),
            "persona_version": staff.get("persona_version"),
            "prompt_sha": _prompt_sha(messages),
            **target.meta(),
        },
    }


def draft_reply(ctx: ToolContext, contact_id: str) -> str:
    """给人工“AI 帮写”：只用只读工具，不写事件、不发送、不触发压缩写库。"""
    return str(draft_reply_with_meta(ctx, contact_id)["text"])
