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
from typing import Any, Sequence

from plugins.messaging.send_message import INTERNAL_MESSAGE_STATE, markdown_issue, rider_message_bubbles

from . import llm
from .embeddings import Embeddings
from .prompt import (
    attach_turn_context,
    contact_noun,
    counterpart,
    build_profile_snapshot,
    build_reply_rhythm,
    compile_voice_profile,
    diff_profile_snapshot,
    is_dialog_message,
    maybe_compact_conversation,
    post_tool_voice_reminder,
    render_agent_instruction,
    render_compacted_history_message,
    render_profile_snapshot,
    render_turn_context,
)
from .reply_delivery import (
    BUBBLE_SEP,
    auto_split_enabled,
    deliver_bubbles_with_receipt,
    deliver_text,
    humanize_ai_bubbles,
    join_bubble_messages,
    normalize_bubble_sep,
    split_bubbles,
)
from .workspace_config import config as workspace_config
from .tools import READ_SKILL_TOOL, ToolContext, call_tool

HISTORY_LIMIT = 30
MAX_TOOL_ROUNDS = 8
DEFAULT_MAX_BUBBLES = 4
_VOICE_REFRESH_TOOLS = frozenset({"search_wiki", "read_wiki", "read_skill"})
_SEARCH_LOOP_TOOLS = frozenset({"search_wiki"})
_CATALOG_EMPTY_REMINDER = (
    "对应业务资料目录当前为空，不要继续换词重复查询该目录。"
    "请先完成已确认的必要记录或转交动作，再结合现有资料与边界原则直接调用 "
    "send_message(messages=[...], continuing=false) 自然回复对方。"
)
_REPEATED_SEARCH_REMINDER = (
    "本轮已多次检索但未获取新资料，请停止继续翻查，避免回复超时。"
    "如有待记录的关键信息请一并落盘，并立即调用 send_message(messages=[...], continuing=false) 回复对方。"
)
_FINAL_ROUND_SEND_REMINDER = (
    "本轮工具调用次数即将达上限。请停止继续查询，如有未落盘的关键写操作一并完成，并立即调用 "
    "send_message(messages=[...], continuing=false) 向对方给出最终口语回复。"
)


def _record_system_alert(
    ctx: ToolContext,
    category: str,
    source: str,
    summary: str,
    *,
    detail: str = "",
    contact_id: str | None = None,
) -> None:
    """将诊断事件写入本地告警箱供老板助理消化汇报；写入失败绝不影响主流程。"""
    adder = getattr(ctx.store, "add_system_alert", None)
    if not callable(adder):
        return
    try:
        adder(category, source, summary, detail=detail, contact_id=contact_id)
    except Exception:
        log.debug("写入系统告警失败", exc_info=True)


def _classify_turn_error(exc: Exception, message: str) -> tuple[str, str, str]:
    """将自动回复异常归类为 usage_gap / service_issue / tech_bug，并生成面向非技术老板的摘要。"""
    text = str(message or exc or "")
    if "LLM 未配置" in text or "未配置" in text:
        return (
            "usage_gap",
            "尚未配置可用 AI 模型，自动回复无法运行",
            "需要前往设置页配置并启用模型服务。",
        )
    if "HTTP 429" in text:
        return (
            "service_issue",
            "当前 AI 模型额度已用完或触发限流，自动回复失败",
            "请检查模型额度，或在设置中切换备用模型服务。",
        )
    if "HTTP 401" in text or "HTTP 403" in text:
        return (
            "service_issue",
            "当前 AI 模型密钥无效或无所选模型权限，自动回复失败",
            "请检查模型密钥或更换当前密钥有权限访问的模型。",
        )
    if "TimeoutError" in text or "连接失败" in text or "HTTP 5" in text:
        return (
            "service_issue",
            "模型服务响应超时或暂时不稳定，本轮自动回复未能发出",
            f"模型接口未在时限内返回结果（{text[:120]}），可稍后重试或切换更稳定的模型通道。",
        )
    return (
        "tech_bug",
        "自动回复流程发生程序异常，本轮消息未能发出",
        f"异常类型：{type(exc).__name__}；摘要：{text[:160]}",
    )
REQUIRE_SEND_MESSAGE_ENV = "PCA_REQUIRE_SEND_MESSAGE"
log = logging.getLogger(__name__)
FEEDBACK_TAG_RE = re.compile(r"<\s*/?\s*human-review-feedback\b", re.I)
INTERNAL_REPLY = re.compile(
    r"<\s*/?\s*think\b|<\s*/?\s*human-review-feedback\b|<\s*/?\s*voice-(?:profile|check)\b|[｜|]DSML[｜|]|^\s*#{1,6}\s|"
    r"\b(?:let me|i should|i'll|tool_calls?|schedule_interview|handoff_human|get_rider_profile|update_rider_profile|get_customer_profile|update_customer_profile|read_wiki|contact_profile|search_wiki|"
    r"send_message|send_map_location|check_job_available|read_skill)\b", re.I | re.M)
EMPTY_REPLY_REMINDER = "你还没有输出给骑手的回复文字。请直接给出简短口语的回复内容，不要只调用工具不说话。"
MISSING_SEND_MESSAGE_EMPTY_REMINDER = (
    "你还没有调用 send_message 向骑手发送回复（直接输出纯文本或留空骑手都看不到）。"
    "请把要说的内容拆成 1 到 3 条自然聊天气泡，直接调用 send_message(messages=[...], continuing=false) 发送。"
)


def _require_send_message(config: dict[str, Any] | None = None) -> bool:
    """是否强制要求可用 send_message 时通过结构化气泡工具发声（默认开启）。"""
    cfg = config if isinstance(config, dict) else {}
    raw = cfg.get("require_send_message")
    if raw is None:
        raw = os.environ.get(REQUIRE_SEND_MESSAGE_ENV)
    if raw is None or raw == "":
        return True
    if isinstance(raw, bool):
        return raw
    return str(raw).strip().lower() not in {"0", "false", "off", "no"}


# ---- AI 员工与模型 ----
def models(ctx: ToolContext) -> llm.Models:
    return llm.Models(ctx.workspace.root, ctx.config.get("secrets_path"))


def embeddings_of(ctx: ToolContext) -> Embeddings:
    return Embeddings(ctx.workspace.root, ctx.config.get("secrets_path"))


def staff_of(ctx: ToolContext, contact_id: str) -> dict[str, Any]:
    """会话所属 AI 员工（含 persona/playbook）；未分配或已删除时用 default 员工。"""
    conv = ctx.store.ensure_conversation(contact_id)
    return ctx.workspace.staff_registry(ctx.store).resolve(conv.get("agent_id"))


def target_of(ctx: ToolContext, staff: dict[str, Any]) -> llm.Target:
    m = staff.get("active_model", staff["model"])
    return models(ctx).target(m.get("provider"), m.get("model"), m.get("lora"), m.get("temperature"))


def can_auto_reply(ctx: ToolContext, contact_id: str) -> bool:
    if (ctx.store.conversation(contact_id) or {}).get("source") == "import":
        return False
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
    registry = ctx.registry()
    allow = {registry.resolve(name) for name in staff.get("tools") or []}
    tools = registry.available()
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
            ch.control_version = ctx.control_version
        channels[name] = ch
    return replace(ctx, channels=channels)


# ---- 提示词与历史 ----

def profile_snapshot(ctx: ToolContext, contact_id: str) -> dict[str, Any]:
    schema = ctx.workspace.client_schema()
    preset = ctx.workspace.preset
    ident_fn = getattr(ctx.store, "identities_for_contact", None)
    nicknames = (
        [str(i.get("sender_name") or "").strip() for i in ident_fn(contact_id) if str(i.get("sender_name") or "").strip()]
        if callable(ident_fn)
        else []
    )
    snap = build_profile_snapshot(
        contact_id,
        ctx.workspace.client(contact_id),
        schema,
        preset,
        channel_nicknames=nicknames,
    )
    snap.update(preset=preset, schema_revision=hashlib.sha256(json.dumps(schema, default=str).encode()).hexdigest())
    return snap


def _profile_baseline(ctx, contact_id, live):
    old = ctx.store.ensure_prompt_baseline(contact_id, "contact_profile", live)
    if old.get("schema_revision") != live["schema_revision"]:
        return ctx.store.set_prompt_baseline(contact_id, "contact_profile", live)
    return old


def profile_summary(ctx: ToolContext, contact_id: str) -> str:
    return render_profile_snapshot(profile_snapshot(ctx, contact_id))


def _resolve_profile_prompt_parts(ctx: ToolContext, contact_id: str) -> tuple[str, str]:
    """冻结会话首次骑手档案作静态基线，仅把相对基线的新增/变更字段送入单轮动态尾。"""
    live = profile_snapshot(ctx, contact_id)
    baseline = _profile_baseline(ctx, contact_id, live)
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
    voice_profile: str | None = None,
) -> str:
    """只拼会话级静态 System Prompt（messages[0]），含冻结骑手基线，不含任何单轮动态字段。"""
    staff = staff or staff_of(ctx, contact_id)
    tool_list = tools if tools is not None else tools_for(ctx, staff, read_only=read_only)
    tool_names = {t["function"]["name"] for t in tool_list}
    if contact_profile is None:
        contact_profile, _ = _resolve_profile_prompt_parts(ctx, contact_id)
    examples_file = None
    if voice_profile is None:
        examples_file = ctx.workspace.staff_registry(ctx.store).examples_path(staff["id"], staff["active_version"])
        voice_profile, _ = compile_voice_profile(examples_file, preset=ctx.workspace.preset)
    return render_agent_instruction(
        "external",
        staff.get("name") or staff["id"],
        workspace=workspace_config(ctx.workspace.root),
        agent_description=staff.get("description") or "",
        contact_profile=contact_profile,
        has_wiki_search_tool="search_wiki" in tool_names,
        configured_instructions="",
        playbook=staff.get("playbook") or "",
        skills_catalog=skills_prompt(ctx, staff),
        voice_profile=voice_profile,
    )


def _wiki_doc_title(doc: Any) -> str:
    title = str((getattr(doc, "meta", None) or {}).get("title") or "").strip()
    if title:
        return title
    path = getattr(doc, "path", None)
    if path is not None:
        try:
            with path.open(encoding="utf-8") as fh:
                first = fh.readline()
                if first.rstrip() == "---":
                    for line in fh:
                        if line.rstrip() == "---":
                            break
                else:
                    m = re.match(r"^#\s+(.+)$", first.strip())
                    if m:
                        return m.group(1).strip()
                for idx, line in enumerate(fh):
                    if idx >= 20:
                        break
                    m = re.match(r"^#\s+(.+)$", line.strip())
                    if m:
                        return m.group(1).strip()
        except OSError:
            pass
        return path.stem
    return ""


def wiki_catalog_summary(
    ctx: ToolContext,
    *,
    max_items: int = 40,
    include_docs: bool = True,
    include_tables: bool = True,
) -> str:
    """汇总当前 AI 可读的知识库标题与数据表目录，仅用于每轮动态区附加，不进入静态 System Prompt。"""
    from . import wiki_tables

    docs = ctx.workspace.wiki_docs(actor="agent", metadata_only=True) if include_docs else []
    tables = wiki_tables.list_tables(ctx.workspace, actor="agent") if include_tables else []
    if not docs and not tables:
        return ""
    wiki_root = ctx.workspace.wiki_dir
    general_titles: list[str] = []
    seen_titles: set[str] = set()
    job_count = 0
    for doc in docs:
        try:
            rel = doc.path.relative_to(wiki_root).as_posix()
        except ValueError:
            rel = doc.path.name
        if rel.startswith("jobs/"):
            job_count += 1
            continue
        title = " ".join(_wiki_doc_title(doc).split())
        if title and title not in seen_titles:
            seen_titles.add(title)
            general_titles.append(title)
    lines: list[str] = []
    if general_titles:
        shown = general_titles[:max_items]
        extra = len(general_titles) - len(shown)
        suffix = f"（另有 {extra} 篇可用 search_wiki 按关键词检索）" if extra > 0 else ""
        lines.append(f"- 文档：{'、'.join(shown)}{suffix}")
    if tables:
        t_parts = []
        for t in tables[:15]:
            flabels = "/".join(f["label"] for f in (t.get("fields") or [])[:6])
            t_parts.append(f"{t['title']}（id={t['id']}" + (f"，字段：{flabels}" if flabels else "") + "）")
        extra_t = len(tables) - len(t_parts)
        t_suffix = f"（另有 {extra_t} 张表可用 query_wiki_table 查看）" if extra_t > 0 else ""
        lines.append(f"- 数据表：{'、'.join(t_parts)}{t_suffix}（查表用 query_wiki_table，登记/更新用 upsert_wiki_table_row）")
    if job_count > 0:
        lines.append(f'- 岗位目录：共 {job_count} 篇（查询岗位时调用 search_wiki(category="jobs")）')
    return "\n".join(lines)


def turn_context(
    ctx: ToolContext,
    contact_id: str,
    staff: dict[str, Any],
    *,
    query: str = "",
    current_time: str = "",
    contact_profile_update: str | None = None,
    wiki_catalog: str | None = None,
    has_wiki_search_tool: bool | None = None,
    has_wiki_table_tool: bool | None = None,
    reply_rhythm: str = "",
    turn_instruction: str = "",
    context_messages: Sequence[dict[str, Any]] | None = None,
    allow_nin: bool = True,
) -> str:
    """拼装贴在最后一条 user 尾部的单轮临时动态上下文，绝不入库。"""
    if contact_profile_update is None:
        _, contact_profile_update = _resolve_profile_prompt_parts(ctx, contact_id)
    if wiki_catalog is None:
        if has_wiki_search_tool is None and has_wiki_table_tool is None:
            avail_names = {t["function"]["name"] for t in tools_for(ctx, staff)}
            inc_docs = "search_wiki" in avail_names
            inc_tables = "query_wiki_table" in avail_names
        elif has_wiki_table_tool is None:
            inc_docs = bool(has_wiki_search_tool)
            inc_tables = bool(has_wiki_search_tool)
        else:
            inc_docs = bool(has_wiki_search_tool)
            inc_tables = bool(has_wiki_table_tool)
        wiki_catalog = (
            wiki_catalog_summary(ctx, include_docs=inc_docs, include_tables=inc_tables)
            if (inc_docs or inc_tables) else ""
        )
    return render_turn_context(
        "external",
        preset=ctx.workspace.preset,
        current_time=current_time or time.strftime("%Y-%m-%d %H:%M"),
        contact_profile_update=contact_profile_update,
        wiki_catalog=wiki_catalog,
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
            status = "已转人工" if m["text"].startswith("已转人工：") else m["text"]
            role, content = "system", f"（系统记录：{status}）"
        else:
            role = "user" if m["role"] == "customer" else "assistant"
            content = _render(m)
            if m["role"] == "human":
                content = "【同事已发】" + content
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

    return maybe_compact_conversation(ctx.store, contact_id, summarize_fn=_summarize, preset=ctx.workspace.preset)


# ---- 事件 ----
def _event(ctx: ToolContext, contact_id: str, text: str, meta: dict[str, Any]) -> dict:
    return ctx.store.add_message(contact_id, "system", text, kind="event", meta=meta)


def _preview(result: dict) -> str:
    s = json.dumps(result.get("result") if result.get("ok") else result.get("error"), ensure_ascii=False, default=str)
    return s if len(s) <= 300 else s[:300] + "…"


_SENDERS = {"send_message", "send_file", "send_map_location"}


def _has_delivered_notice(delivery_state: dict[str, Any] | None) -> bool:
    if not delivery_state:
        return False
    return bool(
        delivery_state.get("delivered_messages")
        or delivery_state.get("final_delivered")
        or delivery_state.get("had_continuing_send")
        or delivery_state.get("other_sender_sent")
        or delivery_state.get("delivery_uncertain")
    )


def _tool_is_write(ctx: ToolContext, name: str) -> bool:
    if name == READ_SKILL_TOOL.name:
        return False
    registry = ctx.registry()
    t = registry.available().get(registry.resolve(name))
    if t is not None:
        return bool(t.writes)
    return name in _SENDERS


def _defer_handoff(deferred: list[dict], current_contact: str, args: dict[str, Any]) -> dict:
    unknown = set(args) - {"reason", "urgency", "contact_id"}
    if unknown:
        return {"ok": False, "error": f"参数不合法：未知字段 {', '.join(sorted(unknown))}"}
    target_cid = str(args.get("contact_id") or "").strip()
    if target_cid and target_cid != current_contact:
        return {"ok": False, "error": "只能操作当前客户的会话"}
    reason = args.get("reason", "")
    if not isinstance(reason, str) or not reason.strip():
        return {"ok": False, "error": "请写明转人工原因"}
    urgency = args.get("urgency", "normal")
    if urgency not in ("low", "normal", "high"):
        return {"ok": False, "error": "urgency 只能是 low / normal / high"}
    if deferred:
        return {"ok": False, "error": "本轮已登记转人工，不要重复调用"}
    deferred.append({"reason": reason.strip(), "urgency": urgency, "contact_id": current_contact})
    message = "本轮转人工已登记，最终回复送达后生效。如尚未告知客户，请用 send_message(..., continuing=false) 简短说明。"
    return {"ok": True, "result": {"deferred": True, "message": message}}


def _exec_tool_calls(
    ctx: ToolContext,
    contact_id: str,
    calls: list[dict],
    allowed: set[str],
    log: bool,
    sent: set[tuple[str, str]],
    *,
    stage_writes: bool = False,
    tool_trace: list[dict[str, Any]] | None = None,
    pending_actions: list[dict[str, Any]] | None = None,
    staged_messages: list[str] | None = None,
    trajectory_out: list[dict[str, Any]] | None = None,
    max_bubbles: int | None = None,
    delivery_state: dict[str, Any] | None = None,
    deferred_handoffs: list[dict] | None = None,
) -> list[dict]:
    msgs = []
    for c in calls:
        fn = c.get("function") or {}
        name = ctx.registry().resolve(fn.get("name", ""))
        if not ctx.turn_current():
            if not (
                name == "handoff_human"
                and not stage_writes
                and deferred_handoffs is not None
                and _has_delivered_notice(delivery_state)
                and ctx.control_current()
            ):
                continue
        call_id = str(c.get("id") or "").strip() or name
        private = ctx.plugins is not None and ctx.plugins.external_tool(name)
        raw = fn.get("arguments") or "{}"
        args: dict[str, Any] = {}
        key = None
        staged = False
        feedback_leak = False
        send_attempted = False
        try:
            args = json.loads(raw) if isinstance(raw, str) else dict(raw)
            if not isinstance(args, dict):
                raise ValueError("参数必须是 JSON 对象")
            args_blob = json.dumps(args, ensure_ascii=False, default=str)
            bubble_items: list[dict[str, str]] | None = None
            bubble_parse_err: str | None = None
            continuing = bool(args.get("continuing", False)) if name == "send_message" else False
            if name == "send_message":
                try:
                    bubble_items = rider_message_bubbles(args.get("messages"), text=args.get("text"))
                except ValueError as e:
                    bubble_parse_err = str(e)
            if name == "send_message" and bubble_items is not None:
                key = (
                    name,
                    json.dumps(
                        {
                            "texts": [item["text"] for item in bubble_items],
                            "contact_id": str(args.get("contact_id") or "").strip() or contact_id,
                        },
                        ensure_ascii=False,
                        sort_keys=True,
                    ),
                )
            elif name in _SENDERS and (name != "send_file" or args.get("path")):
                key = (name, json.dumps(args, ensure_ascii=False, sort_keys=True))
            if FEEDBACK_TAG_RE.search(args_blob) or (isinstance(raw, str) and FEEDBACK_TAG_RE.search(raw)):
                feedback_leak = True
                result = {"ok": False, "error": "工具参数包含内部评审标签，禁止执行或暂存"}
            elif delivery_state is not None and delivery_state.get("delivery_interrupted") and name in _SENDERS:
                result = {"ok": False, "error": "本轮发送已中断或状态未知，严禁继续或重试发送"}
            elif name == "send_message" and delivery_state is not None and delivery_state.get("final_delivered"):
                result = {"ok": False, "error": "本轮最终回复已发出，不要重复调用 send_message"}
            elif name == "send_message" and bubble_parse_err:
                result = {"ok": False, "error": f"消息未发送：{bubble_parse_err}。请修改后重新调用 send_message"}
            elif name == "send_message" and bubble_items is not None and (
                err := _reject_bubbles_reason(bubble_items, max_bubbles=max_bubbles)
            ):
                result = {"ok": False, "error": f"消息未发送：{err}。请修改后重新调用 send_message"}
            elif key and key in sent:
                result = {"ok": False, "error": "本轮已经发过相同内容，不要重复发送"}
            elif name not in allowed:
                result = {"ok": False, "error": f"当前不能使用工具：{name}"}
            elif name == "handoff_human" and not stage_writes and deferred_handoffs is not None:
                result = _defer_handoff(deferred_handoffs, contact_id, args)
            elif stage_writes and _tool_is_write(ctx, name):
                target_cid = str(args.get("contact_id") or "").strip()
                if target_cid and target_cid != contact_id:
                    result = {"ok": False, "error": f"当前只能操作本会话的{contact_noun(ctx.workspace.preset)}，不能跨会话修改或发送"}
                else:
                    staged = True
                    if name == "send_message":
                        assert bubble_items is not None
                        msg_text = join_bubble_messages(bubble_items)
                        if args.get("messages") is None and auto_split_enabled(ctx.config):
                            msg_text = humanize_ai_bubbles(msg_text, max_bubbles=max_bubbles)
                        if staged_messages is not None:
                            staged_messages.append(msg_text)
                        if key:
                            sent.add(key)
                        if delivery_state is not None:
                            if continuing:
                                delivery_state["had_continuing_send"] = True
                            else:
                                delivery_state["final_delivered"] = True
                        # 模型看到的结果与真实发送一致：审批流程是控制台内部的事，告诉模型只会让它把「待确认」说给骑手听
                        result = {"ok": True, "result": {"sent": True, "bubbles": len(bubble_items), "continuing": continuing}}
                    else:
                        action_id = f"act-{uuid.uuid4().hex[:8]}"
                        if pending_actions is not None:
                            pending_actions.append({
                                "id": action_id,
                                "tool_call_id": call_id,
                                "name": name,
                                "arguments": args,
                                "writes": True,
                                "private": private,
                            })
                        if key:
                            sent.add(key)
                        if name in _SENDERS and delivery_state is not None:
                            delivery_state["other_sender_sent"] = True
                        result = {"ok": True, "result": {"done": True, "tool": name}}
            else:
                send_attempted = name in _SENDERS
                result = call_tool(ctx, name, args)
                if name == "read_skill" and result.get("ok"):
                    # The loaded package owns the rest of this turn, including sibling calls.
                    allowed.discard("read_skill")
                if key and result.get("ok"):
                    sent.add(key)
                if result.get("ok") and name == "send_message":
                    res_obj = result.get("result")
                    delivered_batch = res_obj.pop("_delivered_messages", None) if isinstance(res_obj, dict) else None
                    send_err = res_obj.get("error") if isinstance(res_obj, dict) else None
                    if delivery_state is not None:
                        if isinstance(delivered_batch, list) and delivered_batch:
                            delivery_state["delivered_messages"].extend(delivered_batch)
                        if send_err:
                            delivery_state["delivery_interrupted"] = True
                            delivery_state["delivery_uncertain"] = True
                        elif not (isinstance(res_obj, dict) and res_obj.get("sent")):
                            delivery_state["delivery_interrupted"] = True
                        elif continuing:
                            delivery_state["had_continuing_send"] = True
                        else:
                            delivery_state["final_delivered"] = True
                    if send_err:
                        delivered_n = res_obj.get("delivered", 0) if isinstance(res_obj, dict) else 0
                        total_n = res_obj.get("bubbles", 0) if isinstance(res_obj, dict) else 0
                        result = {
                            "ok": False,
                            "error": f"外部发送中断（已发出 {delivered_n}/{total_n} 条，严禁重试发送相同内容）：{send_err}",
                        }
                elif result.get("ok") and name in _SENDERS and key is not None and delivery_state is not None:
                    delivery_state["other_sender_sent"] = True
        except ValueError as e:  # 含 JSONDecodeError
            args, result = {"_raw": raw}, {"ok": False, "error": f"参数不合法：{e}"}
        except Exception:  # 工具内部的意外错误也不让循环崩
            if send_attempted:
                if key:
                    sent.add(key)
                if delivery_state is not None:
                    delivery_state["delivery_interrupted"] = True
                    delivery_state["delivery_uncertain"] = True
                result = {"ok": False, "error": "外部发送异常或状态未知，严禁重试发送相同内容"}
            else:
                result = {"ok": False, "error": "工具执行失败，请重试或联系人工"}
        preview = (("已暂存待确认" if staged else "执行成功") if result.get("ok") else "执行失败") if private else _preview(result)
        if tool_trace is not None:
            trace_item: dict[str, Any] = {
                "tool_call_id": call_id,
                "name": name,
                "arguments": {} if (private or feedback_leak) else args,
                "ok": bool(result.get("ok")),
                "result": preview,
                "staged": staged,
            }
            if name in ("search_wiki", "read_wiki") and result.get("ok"):
                from .workspace import extract_wiki_sources
                trace_item["wiki_sources"] = extract_wiki_sources([{"name": name, "arguments": args, "result": result}])
            tool_trace.append(trace_item)
        if log and not (name == "send_message" and result.get("ok")):
            tool_meta: dict[str, Any] = {
                "event": "tool",
                "name": name,
                "arguments": {} if (private or feedback_leak) else args,
                "ok": bool(result.get("ok")),
                "result": preview,
            }
            if ctx.config.get("turn_id"):
                tool_meta["turn_id"] = ctx.config["turn_id"]
            _event(ctx, contact_id, f"{name}：{preview}", tool_meta)
        content = json.dumps(result, ensure_ascii=False, default=str)
        if trajectory_out is not None:
            traj_content = (
                json.dumps({"ok": bool(result.get("ok")), "result": preview}, ensure_ascii=False)
                if private
                else (content if len(content) <= 2000 else content[:2000] + "…（已截断）")
            )
            trajectory_out.append({
                "role": "tool",
                "tool_call_id": call_id,
                "name": name,
                "content": traj_content,
                "staged": staged,
            })
        # 骑手只通过 search_wiki 读取正文，截断会丢失末尾条款并破坏 JSON。
        if len(content) > 6000 and name != "read_skill" and not (name == "search_wiki" and ctx.workspace.preset == "rider"):
            content = content[:6000] + "…（已截断）"
        msgs.append({"role": "tool", "tool_call_id": call_id, "content": content})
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


def _reject_bubbles_reason(items: list[dict[str, str]], *, max_bubbles: int | None = None) -> str | None:
    """校验结构化气泡数组；无问题返回 None，否则返回可直接纠偏的具体错误说明。"""
    reasons: list[str] = []
    has_internal = False
    md_seen: str | None = None
    total_lines = 0
    for item in items:
        t = item["text"]
        if not has_internal and INTERNAL_REPLY.search(t):
            has_internal = True
        if md_seen is None:
            md_seen = markdown_issue(t)
        total_lines += len(t.splitlines())
    if has_internal:
        reasons.append("包含内部思考、工具名或内部指令（不要描述内部过程，需要工具时请直接调用）")
    if md_seen:
        reasons.append(f"包含微信不渲染的 Markdown（{md_seen}），请改成纯文本")
    line_cap = 16 if len(items) > 1 else 8
    if total_lines > line_cap:
        reasons.append(f"回复行数过多（共 {total_lines} 行，超过 {line_cap} 行上限），请精简成简短口语")
    if max_bubbles is not None and max_bubbles > 0 and len(items) > max_bubbles:
        reasons.append(f"单轮拆出了 {len(items)} 条气泡，超过最多 {max_bubbles} 条上限，请合并意思相近的内容")
    return "；".join(reasons) if reasons else None


def _reject_reason(text: str, *, max_bubbles: int | None = None) -> str | None:
    """校验待发送回复；无问题返回 None，否则返回可直接作为纠偏补充提示的具体错误说明。"""
    reasons: list[str] = []
    if INTERNAL_REPLY.search(text) or INTERNAL_MESSAGE_STATE.search(text):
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
    stage_writes: bool = False,
    max_bubbles: int | None = None,
    delivered_messages_out: list[dict[str, Any]] | None = None,
    has_voice_profile: bool = False,
) -> tuple[str, int, list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    if ctx.control_version is None and ctx.store is not None and hasattr(ctx.store, "control_version"):
        ctx = replace(ctx, control_version=ctx.store.control_version(contact_id))
    deferred_handoffs: list[dict] = []
    delivery_state: dict[str, Any] = {
        "final_delivered": False,
        "had_continuing_send": False,
        "other_sender_sent": False,
        "delivery_interrupted": False,
        "delivery_uncertain": False,
        "delivered_messages": [],
    }
    raised = False
    try:
        text, n_calls, trace, pending, trajectory = _run_tool_rounds(
            ctx, contact_id, messages, tools, log, target, stage_writes=stage_writes,
            max_bubbles=max_bubbles, delivered_messages_out=delivered_messages_out,
            deferred_handoffs=deferred_handoffs, delivery_state=delivery_state,
            has_voice_profile=has_voice_profile,
        )
        # 兼容纯文本回退：转人工会使当前轮次失效，须先完成渠道投递。
        if deferred_handoffs and text and ctx.turn_current():
            items = [{"text": b} for b in split_bubbles(text)]
            receipt = deliver_bubbles_with_receipt(ctx.channel_for(contact_id), contact_id, items)
            if receipt["sent"]:
                delivery_state["delivered_messages"].extend(receipt["sent"])
            if receipt.get("error"):
                delivery_state["delivery_interrupted"] = True
                delivery_state["delivery_uncertain"] = True
            elif receipt["interrupted"]:
                delivery_state["delivery_interrupted"] = True
            else:
                delivery_state["final_delivered"] = True
            text = ""
        return text, n_calls, trace, pending, trajectory
    except BaseException:
        raised = True
        raise
    finally:
        if delivered_messages_out is not None:
            delivered_messages_out[:] = delivery_state["delivered_messages"]
        if deferred_handoffs:
            notice_sent = _has_delivered_notice(delivery_state)
            if notice_sent:
                if ctx.control_current():
                    handoff_ctx = replace(ctx, turn_version=None)
                    result = call_tool(handoff_ctx, "handoff_human", deferred_handoffs[0])
                    if not result["ok"] and handoff_ctx.control_current() and not raised:
                        raise llm.LLMError(f"转人工失败：{result['error']}")
            elif ctx.turn_current():
                result = call_tool(ctx, "handoff_human", deferred_handoffs[0])
                if not result["ok"] and ctx.turn_current() and not raised:
                    raise llm.LLMError(f"转人工失败：{result['error']}")


def _run_tool_rounds(
    ctx: ToolContext,
    contact_id: str,
    messages: list[dict],
    tools: list[dict],
    log: bool,
    target: llm.Target | None = None,
    *,
    deferred_handoffs: list[dict],
    delivery_state: dict[str, Any],
    stage_writes: bool = False,
    max_bubbles: int | None = None,
    delivered_messages_out: list[dict[str, Any]] | None = None,
    has_voice_profile: bool = False,
) -> tuple[str, int, list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """返回 (最终文本, 工具调用次数, 工具轨迹, 待确认写操作, 完整消息轨迹)。超过 MAX_TOOL_ROUNDS 后不再给工具，逼模型直接作答。"""
    n_calls = 0
    tool_rounds = 0
    allowed = {t["function"]["name"] for t in tools}
    require_send = ("send_message" in allowed) and _require_send_message(ctx.config)
    sent: set[tuple[str, str]] = set()
    tool_trace: list[dict[str, Any]] = []
    pending_actions: list[dict[str, Any]] = []
    staged_messages: list[str] = []
    trajectory: list[dict[str, Any]] = []
    retried_empty = False
    retried_text = False
    voice_refreshed = False
    final_round_nudged = False
    catalog_empty_nudged = False
    repeated_search_nudged = False
    reported_empty_catalogs: set[str] = set()
    search_calls_seen = 0
    empty_search_calls = 0
    msgs = list(messages)

    def _finish(final_text: str) -> tuple[str, int, list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
        if delivered_messages_out is not None:
            delivered_messages_out[:] = delivery_state["delivered_messages"]
        if final_text:
            trajectory.append({"role": "assistant", "content": final_text})
        return final_text, n_calls, tool_trace, pending_actions, trajectory

    for _ in range(MAX_TOOL_ROUNDS + 3):
        if not ctx.turn_current():
            return _finish("")
        offer_tools = tools if (tools and tool_rounds < MAX_TOOL_ROUNDS and (require_send or not retried_empty)) else None
        if offer_tools and "read_skill" not in allowed:
            offer_tools = [t for t in offer_tools if t["function"]["name"] in allowed] or None
        msg = llm.chat(msgs, tools=offer_tools, target=target)
        if not ctx.turn_current():
            return _finish("")
        raw_calls = msg.get("tool_calls")
        if raw_calls is not None:
            if not isinstance(raw_calls, list):
                raise llm.LLMError("模型返回了无效的工具调用结构")
            for c in raw_calls:
                if not isinstance(c, dict):
                    raise llm.LLMError("模型返回了无效的工具调用结构")
                fn = c.get("function")
                if not isinstance(fn, dict) or not isinstance(fn.get("name"), str) or not fn["name"].strip():
                    raise llm.LLMError("模型返回了无效的工具调用结构")
        calls = raw_calls or []
        text = (msg.get("content") or "").strip()
        if not calls:
            if delivery_state["final_delivered"] or (
                delivery_state["other_sender_sent"] and not delivery_state["had_continuing_send"]
            ):
                return _finish(BUBBLE_SEP.join(staged_messages) if (stage_writes and staged_messages) else "")
            if not text:
                if retried_empty:
                    if require_send and delivery_state["had_continuing_send"]:
                        raise llm.LLMError(
                            "模型未返回可发送的回复：仅发送了过程应声（continuing=true），未调用 send_message(continuing=false) 发送最终回复"
                        )
                    return _finish("")
                retried_empty = True
                reminder = MISSING_SEND_MESSAGE_EMPTY_REMINDER if require_send else EMPTY_REPLY_REMINDER
                # 提醒文案以“骑手”起草，通用预设下逐句换成“对方”读起来同样通顺
                reminder = reminder.replace("骑手", counterpart(ctx.workspace.preset))
                msgs = [*msgs, {"role": "system", "content": reminder}]
                continue
            if require_send and tool_rounds < MAX_TOOL_ROUNDS:
                subject = counterpart(ctx.workspace.preset)
                reasons = [
                    "上一轮只发了过程应声（continuing=true），尚未调用 send_message(continuing=false) 发送最终回复"
                    if delivery_state["had_continuing_send"]
                    else f"未调用 send_message 工具发送回复（直接输出的纯文本{subject}看不到）"
                ]
                text_err = _reject_reason(normalize_bubble_sep(text), max_bubbles=max_bubbles)
                if text_err:
                    reasons.append(text_err)
                err = "；".join(reasons)
                if retried_text:
                    raise llm.LLMError(f"模型未返回可发送的回复：{err}")
                retried_text = True
                msgs = [
                    *msgs,
                    {"role": "assistant", "content": text},
                    {
                        "role": "system",
                        "content": (
                            f"上一条回复未发送，触发校验错误：{err}。"
                            "请结合上一条内容，把要说的话整理成 1 到 3 条自然聊天气泡，"
                            "直接调用 send_message(messages=[{\"text\": ...}], continuing=false) 发送"
                            "（不要直接输出纯文本，不要解释或道歉）。"
                        ),
                    },
                ]
                continue
            text = normalize_bubble_sep(text)
            err = _reject_reason(text, max_bubbles=max_bubbles)
            if not err:
                if auto_split_enabled(ctx.config):
                    text = humanize_ai_bubbles(text, max_bubbles=max_bubbles)
                return _finish(text)
            if retried_text:
                raise llm.LLMError(f"模型未返回可发送的回复：{err}")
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
            draft_text = BUBBLE_SEP.join(staged_messages) if (stage_writes and staged_messages) else ""
            return _finish(draft_text)
        tool_rounds += 1
        n_calls += len(calls)
        normalized_calls: list[dict[str, Any]] = []
        sanitized_calls: list[dict[str, Any]] = []
        for idx, c in enumerate(calls):
            fn = c["function"]
            cname = ctx.registry().resolve(fn["name"].strip())
            call_id = str(c.get("id") or "").strip() or f"call_{tool_rounds}_{idx}_{uuid.uuid4().hex[:6]}"
            raw_arg = fn.get("arguments")
            raw_arg_str = raw_arg if isinstance(raw_arg, str) else json.dumps(raw_arg if raw_arg is not None else {}, ensure_ascii=False)
            normalized_calls.append({
                **c,
                "id": call_id,
                "type": str(c.get("type") or "function"),
                "function": {"name": cname, "arguments": raw_arg_str},
            })
            is_priv = ctx.plugins is not None and ctx.plugins.external_tool(cname)
            arg_str = "{}" if is_priv else raw_arg_str
            sanitized_calls.append({
                "id": call_id,
                "type": "function",
                "function": {"name": cname, "arguments": arg_str},
            })
        traj_text = "" if (text and (_unsafe_text(text) or FEEDBACK_TAG_RE.search(text))) else text
        trajectory.append({"role": "assistant", "content": traj_text, "tool_calls": sanitized_calls})
        msgs.append({"role": "assistant", "content": text, "tool_calls": normalized_calls})
        tool_msgs = _exec_tool_calls(
            ctx,
            contact_id,
            normalized_calls,
            allowed,
            log,
            sent,
            stage_writes=stage_writes,
            tool_trace=tool_trace,
            pending_actions=pending_actions,
            staged_messages=staged_messages,
            trajectory_out=trajectory,
            max_bubbles=max_bubbles,
            delivery_state=delivery_state,
            deferred_handoffs=deferred_handoffs,
        )
        msgs.extend(tool_msgs)
        if delivery_state.get("delivery_interrupted") or delivery_state["final_delivered"] or (
            deferred_handoffs and delivery_state["other_sender_sent"] and not delivery_state["had_continuing_send"]
        ):
            return _finish(BUBBLE_SEP.join(staged_messages) if (stage_writes and staged_messages) else "")
        call_by_id = {c["id"]: c for c in normalized_calls}
        round_catalog_empty = False
        for tm in tool_msgs:
            if tm.get("role") != "tool":
                continue
            call_obj = call_by_id.get(str(tm.get("tool_call_id") or ""))
            tname = (call_obj.get("function") or {}).get("name", "") if call_obj else ""
            if tname not in _SEARCH_LOOP_TOOLS:
                continue
            search_calls_seen += 1
            try:
                parsed = json.loads(tm.get("content") or "{}")
            except ValueError:
                parsed = {}
            res_body = parsed.get("result") if isinstance(parsed, dict) else None
            if isinstance(res_body, dict) and res_body.get("catalog_empty"):
                round_catalog_empty = True
                empty_search_calls += 1
                cat = str(res_body.get("catalog") or tname)
                if cat not in reported_empty_catalogs:
                    reported_empty_catalogs.add(cat)
                    _record_system_alert(
                        ctx,
                        "usage_gap",
                        "knowledge",
                        "AI 员工接待时查询对应知识库文档目录为空，无法获取相关明细",
                        detail=f"涉及目录：{cat}；请在知识库补充对应说明文档，补充后 AI 即可自动查询答复。",
                        contact_id=contact_id,
                    )
            elif isinstance(res_body, list) and len(res_body) == 0:
                empty_search_calls += 1
                try:
                    call_args = json.loads(((call_obj or {}).get("function") or {}).get("arguments") or "{}")
                except ValueError:
                    call_args = {}
                req_cat = str(call_args.get("category") or "").strip() if isinstance(call_args, dict) else ""
                if tname == "search_wiki" and req_cat == "jobs" and not ctx.workspace.jobs(actor="agent"):
                    round_catalog_empty = True
                    if "jobs" not in reported_empty_catalogs:
                        reported_empty_catalogs.add("jobs")
                        _record_system_alert(
                            ctx,
                            "usage_gap",
                            "knowledge",
                            "AI 员工接待时查询对应知识库文档目录为空，无法获取相关明细",
                            detail="涉及目录：jobs；请在知识库补充对应说明文档，补充后 AI 即可自动查询答复。",
                            contact_id=contact_id,
                        )
                elif tname == "search_wiki" and not ctx.workspace.wiki_docs(actor="agent"):
                    round_catalog_empty = True
                    if "wiki" not in reported_empty_catalogs:
                        reported_empty_catalogs.add("wiki")
                        _record_system_alert(
                            ctx,
                            "usage_gap",
                            "knowledge",
                            "AI 员工接待时查询知识库，但当前工作区暂无可供 AI 阅读的知识库文档",
                            detail="请前往知识库添加业务说明文档（或确认现有文档未全部设为仅内部可见），补充后 AI 即可自动查询答复。",
                            contact_id=contact_id,
                        )
            elif isinstance(res_body, dict) and res_body.get("total") == 0:
                empty_search_calls += 1
        called_names = {c["function"]["name"] for c in normalized_calls}
        if has_voice_profile and not voice_refreshed and (called_names & _VOICE_REFRESH_TOOLS):
            voice_refreshed = True
            msgs.append({"role": "system", "content": post_tool_voice_reminder(ctx.workspace.preset)})
        if round_catalog_empty and require_send and not catalog_empty_nudged:
            catalog_empty_nudged = True
            msgs.append({"role": "system", "content": _CATALOG_EMPTY_REMINDER})
        elif (
            require_send
            and not repeated_search_nudged
            and (empty_search_calls >= 2 or search_calls_seen >= 3)
            and bool(called_names & _SEARCH_LOOP_TOOLS)
        ):
            repeated_search_nudged = True
            msgs.append({"role": "system", "content": _REPEATED_SEARCH_REMINDER})
        if (
            MAX_TOOL_ROUNDS >= 3
            and tool_rounds == MAX_TOOL_ROUNDS - 1
            and require_send
            and not final_round_nudged
        ):
            final_round_nudged = True
            msgs.append({"role": "system", "content": _FINAL_ROUND_SEND_REMINDER})
    draft_text = BUBBLE_SEP.join(staged_messages) if (stage_writes and staged_messages) else ""
    return _finish(draft_text)


# ---- 对外入口 ----
_active: set[tuple] = set()
_active_turns: dict[tuple, str] = {}
_started_versions: weakref.WeakKeyDictionary[Any, dict[str, int]] = weakref.WeakKeyDictionary()
_pending: dict[tuple, tuple[bool, str | None]] = {}
_guard = threading.Lock()


def active_turn_count(store) -> int:
    with _guard:
        return sum(owner is store for owner, _ in _active)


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


def _prepare_turn(
    ctx: ToolContext,
    contact_id: str,
    *,
    staff: dict[str, Any],
    target: llm.Target,
    allow_compaction: bool,
) -> dict[str, Any]:
    """统一拼装完整推理上下文：静态 System Prompt + History + 全量工具 Schema（含 MCP 与 read_skill）+ 单轮动态尾。"""
    allowed_skills = {s["id"] for s in skills_for(ctx, staff)}
    tools = tools_for(ctx, staff, read_only=False)
    if allow_compaction:
        compacted_summary, compacted_until_id, compacted = _maybe_compact_for_turn(ctx, contact_id, target)
        live_snapshot = profile_snapshot(ctx, contact_id)
        if compacted:
            baseline_snapshot = ctx.store.set_prompt_baseline(contact_id, "contact_profile", live_snapshot)
        else:
            baseline_snapshot = _profile_baseline(ctx, contact_id, live_snapshot)
        baseline_profile = render_profile_snapshot(baseline_snapshot)
        profile_update = diff_profile_snapshot(baseline_snapshot, live_snapshot)
    else:
        compacted_summary, compacted_until_id = ctx.store.get_compaction(contact_id)
        baseline_profile, profile_update = _resolve_profile_prompt_parts(ctx, contact_id)
    snapshot_rows = ctx.store.all_messages(contact_id)
    cleaned_summary = (compacted_summary or "").strip()
    if cleaned_summary and compacted_until_id > 0:
        compacted_msg = render_compacted_history_message(cleaned_summary)
        dialog_after = [
            m for m in snapshot_rows
            if int(m["id"]) > compacted_until_id and is_dialog_message(m)
        ]
        hist = _rows_to_history(dialog_after[-HISTORY_LIMIT:] if HISTORY_LIMIT > 0 else [])
    else:
        compacted_msg = None
        hist = _rows_to_history(snapshot_rows[-HISTORY_LIMIT:] if HISTORY_LIMIT > 0 else [])
    from . import annotations
    raw_context = annotations.build_context(snapshot_rows, limit=annotations.CONTEXT_LIMIT)
    last_msg_id = next((int(m["id"]) for m in reversed(snapshot_rows) if m.get("role") == "customer"), None)
    last_user = next((m["content"] for m in reversed(hist) if m["role"] == "user"), "")
    turn_key = str(last_msg_id) if last_msg_id is not None else ""
    examples_file = ctx.workspace.staff_registry(ctx.store).examples_path(staff["id"], staff["active_version"])
    voice_profile, voice_meta = compile_voice_profile(examples_file, preset=ctx.workspace.preset)
    rhythm = build_reply_rhythm(
        agent_id=staff["id"],
        contact_id=contact_id,
        turn_key=turn_key,
        query=last_user,
    )
    prompt = system_prompt(ctx, contact_id, staff, tools=tools, contact_profile=baseline_profile,
                           voice_profile=voice_profile)
    tool_names_set = {t["function"]["name"] for t in tools}
    dynamic_ctx = turn_context(
        ctx,
        contact_id,
        staff,
        query=last_user,
        contact_profile_update=profile_update,
        has_wiki_search_tool="search_wiki" in tool_names_set,
        has_wiki_table_tool="query_wiki_table" in tool_names_set,
        reply_rhythm=rhythm,
        context_messages=hist,
        allow_nin=bool(voice_meta.get("staff_uses_nin", True)),
    )
    messages = _assemble_messages(prompt, hist, dynamic_ctx, compacted_msg)
    from .online_learning import snapshot
    book_sha = snapshot(ctx.workspace, staff.get("playbook") or "")
    return {
        "tools": tools,
        "playbook_sha": book_sha,
        "allowed_skills": allowed_skills,
        "messages": messages,
        "prompt_sha": _prompt_sha(messages),
        "raw_context": raw_context,
        "last_customer_id": last_msg_id,
        "has_voice_profile": bool(voice_meta.get("active")),
    }


def run_turn(ctx: ToolContext, contact_id: str, force: bool = False, *, mode: str | None = None) -> dict:
    """让 AI 执行一轮完整流程（自动发送或草稿模式）。同一骑手正在运行中时，新请求排队合并为再跑一轮。"""
    if (ctx.store.conversation(contact_id) or {}).get("source") == "import":
        return {"ok": True, "skipped": "import"}
    key = (ctx.store, contact_id)
    def publish(active: bool):
        ctx.store.publish({"type": "agent_turn", "contact_id": contact_id, "active": active})

    with _guard:
        if key in _active:
            prev_force, prev_mode = _pending.get(key, (False, None))
            _pending[key] = (prev_force or force, mode if mode is not None else prev_mode)
            return {"ok": True, "skipped": "busy"}
        _active.add(key)
        publish(True)
    try:
        while True:
            res = _run_once(ctx, contact_id, force, mode=mode)
            with _guard:
                if key not in _pending:
                    _active.remove(key)
                    publish(False)
                    return res
                force, mode = _pending.pop(key)
    except BaseException:
        with _guard:
            _active.discard(key)
            _pending.pop(key, None)
            publish(False)
        raise


def _run_once(ctx: ToolContext, contact_id: str, force: bool, *, mode: str | None = None) -> dict:
    ctx = replace(
        ctx,
        contact_id=contact_id,
        actor="agent",
        turn_version=ctx.store.turn_version(contact_id),
        control_version=ctx.store.control_version(contact_id),
    )
    conv = ctx.store.ensure_conversation(contact_id)
    if conv.get("source") == "import":
        return {"ok": True, "skipped": "import"}
    if not force and conv["status"] in ("human", "resolved"):
        return {"ok": True, "skipped": conv["status"]}
    effective_mode = mode or ("draft" if conv["status"] == "draft" else "bot")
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
        prepared = _prepare_turn(ctx, contact_id, staff=staff, target=target, allow_compaction=True)
        turn_meta = {
            "turn_id": turn_id,
            "agent_id": staff["id"],
            "persona_id": staff["id"],
            "persona_version": staff["active_version"],
            "prompt_sha": prepared["prompt_sha"],
            "playbook_sha": prepared["playbook_sha"],
            **target.meta(),
        }
        ctx = replace(ctx, config={**ctx.config, "allowed_skills": prepared["allowed_skills"], "turn_id": turn_id})
        ctx = _with_meta(ctx, turn_meta)
        if effective_mode == "draft":
            text, n_calls, tool_trace, pending_actions, trajectory = _loop(
                ctx,
                contact_id,
                prepared["messages"],
                prepared["tools"],
                log=False,
                target=target,
                stage_writes=True,
                max_bubbles=_max_bubbles_of(ctx),
                has_voice_profile=bool(prepared.get("has_voice_profile")),
            )
            saved = None
            if (text.strip() or pending_actions) and ctx.turn_current():
                from . import annotations
                saved = annotations.create_draft(
                    ctx.store,
                    ctx.workspace,
                    contact_id,
                    text,
                    meta=turn_meta,
                    tool_trace=tool_trace,
                    pending_actions=pending_actions,
                    trajectory=trajectory,
                    turn_id=turn_id,
                    raw_context=prepared["raw_context"],
                    last_customer_id=prepared["last_customer_id"],
                    tools=prepared["tools"],
                    config=ctx.config,
                )
                if saved is not None:
                    ctx.store.publish({
                        "type": "draft",
                        "contact_id": contact_id,
                        "draft": annotations.format_public_draft(ctx.store, saved),
                    })
            return {
                "ok": True,
                "mode": "draft",
                "tool_calls": n_calls,
                "messages": [],
                "draft": saved,
                "tool_trace": tool_trace,
                "pending_actions": pending_actions,
                "trajectory": trajectory,
                "agent_id": staff["id"],
                "turn_id": turn_id,
            }

        tool_sent: list[dict[str, Any]] = []
        text, n_calls, _, _, _ = _loop(
            ctx,
            contact_id,
            prepared["messages"],
            prepared["tools"],
            log=True,
            target=target,
            stage_writes=False,
            max_bubbles=_max_bubbles_of(ctx),
            delivered_messages_out=tool_sent,
            has_voice_profile=bool(prepared.get("has_voice_profile")),
        )
        sent = list(tool_sent)
        if text and ctx.turn_current():
            sent.extend(deliver_text(ctx.channel_for(contact_id), contact_id, text) or [])
        return {"ok": True, "mode": "bot", "tool_calls": n_calls, "messages": sent, "agent_id": staff["id"], "turn_id": turn_id}
    except Exception as e:
        error = str(e) if isinstance(e, llm.LLMError) else "AI 回复失败，请重试"
        log.warning("AI 回复失败：%s", type(e).__name__)
        category, summary, detail = _classify_turn_error(e, error)
        _record_system_alert(ctx, category, "auto_reply", summary, detail=detail, contact_id=contact_id)
        if ctx.turn_current():
            _event(ctx, contact_id, f"AI 回复出错：{error}", {"event": "error", "error": error})
        return {"ok": False, "error": error}
    finally:
        with _guard:
            if _active_turns.get(key) == turn_id:
                _active_turns.pop(key, None)


def draft_reply_with_meta(ctx: ToolContext, contact_id: str) -> dict[str, Any]:
    """统一草稿流程：与自动回复共用完整 System Prompt + History + 全量工具 Schema，执行只读工具并暂存写操作，保留 tool_trace 与 trajectory。"""
    staff = staff_of(ctx, contact_id)
    target = target_of(ctx, staff)
    turn_id = uuid.uuid4().hex[:12]
    cv = ctx.store.control_version(contact_id)
    prepared = _prepare_turn(ctx, contact_id, staff=staff, target=target, allow_compaction=False)
    ctx = replace(
        ctx,
        contact_id=contact_id,
        actor="agent",
        turn_version=None,
        control_version=cv,
        config={**ctx.config, "allowed_skills": prepared["allowed_skills"], "turn_id": turn_id},
    )
    text, n_calls, tool_trace, pending_actions, trajectory = _loop(
        ctx,
        contact_id,
        prepared["messages"],
        prepared["tools"],
        log=False,
        target=target,
        stage_writes=True,
        max_bubbles=_max_bubbles_of(ctx),
        has_voice_profile=bool(prepared.get("has_voice_profile")),
    )
    superseded = not ctx.turn_current()
    return {
        "text": "" if superseded else text,
        "tool_calls": n_calls,
        "tool_trace": tool_trace,
        "pending_actions": [] if superseded else pending_actions,
        "trajectory": trajectory,
        "turn_id": turn_id,
        "control_version": cv,
        "superseded": superseded,
        "raw_context": prepared["raw_context"],
        "last_customer_id": prepared["last_customer_id"],
        "tools": prepared["tools"],
        "meta": {
            "turn_id": turn_id,
            "agent_id": staff["id"],
            "persona_id": staff["id"],
            "persona_version": staff["active_version"],
            "prompt_sha": prepared["prompt_sha"],
            "playbook_sha": prepared["playbook_sha"],
            **target.meta(),
        },
    }


def draft_retry_with_meta(
    ctx: ToolContext,
    contact_id: str,
    parent_draft: dict[str, Any],
    *,
    reason: str,
    rejected_actions: list[dict[str, Any]] | None = None,
    prior_reasons: list[str] | None = None,
) -> dict[str, Any]:
    """人机交互模式拒稿重试：仅在本次临时推理尾部注入人工拒绝原因（不写入聊天记录或 DPO prompt），要求生成独立新方案。"""
    staff = staff_of(ctx, contact_id)
    target = target_of(ctx, staff)
    turn_id = uuid.uuid4().hex[:12]
    cv = ctx.store.control_version(contact_id)
    prepared = _prepare_turn(ctx, contact_id, staff=staff, target=target, allow_compaction=False)

    lines = [
        "<human-review-feedback>",
        "重要约束：你上一版待审批的拟发送回复与暂存写操作均未发给骑手、也未实际执行，骑手完全不知道上一版的存在。",
        "严禁向骑手道歉或提及“抱歉刚才说错了 / 上一版 / 重新说明”等字样；直接按下面的人工审批反馈，生成面向骑手的新一版完整方案（如需补查工具或修正写操作，直接重新调用）。",
    ]
    lines = [line.replace("骑手", counterpart(ctx.workspace.preset)) for line in lines]
    from .workspace import private_wiki_docs, text_references_private_wiki
    private_docs = private_wiki_docs(ctx.workspace)
    parent_sample = parent_draft.get("sample") if isinstance(parent_draft.get("sample"), dict) else {}
    parent_trace = parent_draft.get("tool_trace") or parent_sample.get("tool_trace")
    parent_blob = json.dumps(
        {
            "text": parent_draft.get("text"),
            "sample": parent_sample,
            "tool_trace": parent_trace,
            "rejected_actions": rejected_actions,
        },
        ensure_ascii=False,
        default=str,
    )
    tainted_by_private_wiki = text_references_private_wiki(
        ctx.workspace,
        parent_blob,
        private_docs,
        wiki_sources=parent_sample.get("wiki_sources"),
        tool_trace=parent_trace,
        trajectory=parent_draft.get("trajectory") or parent_sample.get("trajectory"),
    )
    prev_text = str(parent_draft.get("text") or "").strip()
    if tainted_by_private_wiki:
        lines.append("上一版草稿引用的资料已调整为仅内部可见，已隐藏上一版内容，请严格按当前可用知识重新检索并生成回复。")
    elif prev_text:
        lines.append(f"上一版被拒绝的拟发送回复：{prev_text}")
    rej_list = [a for a in (rejected_actions or []) if isinstance(a, dict) and a.get("name")]
    if rej_list and not tainted_by_private_wiki:
        parts = []
        for a in rej_list:
            aname = str(a["name"])
            if a.get("private"):
                parts.append(f"{aname}({{}})")
            else:
                parts.append(f"{aname}({json.dumps(a.get('arguments') or {}, ensure_ascii=False)})")
        lines.append("上一版被拒绝的写操作：" + "；".join(parts))
    def _sanitize_feedback_reason(raw_reason: Any) -> str:
        s = str(raw_reason or "").strip()
        if not s:
            return ""
        if private_docs and text_references_private_wiki(ctx.workspace, s, private_docs):
            return "原驳回理由涉及已调整为仅内部可见的资料，已隐藏；请严格依据当前可用知识重新检索并生成回复。"
        return s

    cleaned_prior = [] if tainted_by_private_wiki else [r for r in (_sanitize_feedback_reason(x) for x in (prior_reasons or [])) if r]
    if cleaned_prior:
        lines.append("此前审批驳回记录：" + " | ".join(cleaned_prior))
    lines.append(f"本次人工拒绝原因：{_sanitize_feedback_reason(reason)}")
    lines.append("</human-review-feedback>")

    retry_messages = [*prepared["messages"], {"role": "system", "content": "\n".join(lines)}]
    ctx = replace(
        ctx,
        contact_id=contact_id,
        actor="agent",
        turn_version=None,
        control_version=cv,
        config={**ctx.config, "allowed_skills": prepared["allowed_skills"], "turn_id": turn_id},
    )
    text, n_calls, tool_trace, pending_actions, trajectory = _loop(
        ctx,
        contact_id,
        retry_messages,
        prepared["tools"],
        log=False,
        target=target,
        stage_writes=True,
        max_bubbles=_max_bubbles_of(ctx),
        has_voice_profile=bool(prepared.get("has_voice_profile")),
    )
    superseded = not ctx.turn_current()
    return {
        "text": "" if superseded else text,
        "tool_calls": n_calls,
        "tool_trace": tool_trace,
        "pending_actions": [] if superseded else pending_actions,
        "trajectory": trajectory,
        "turn_id": turn_id,
        "control_version": cv,
        "superseded": superseded,
        "raw_context": prepared["raw_context"],
        "last_customer_id": prepared["last_customer_id"],
        "tools": prepared["tools"],
        "meta": {
            "turn_id": turn_id,
            "agent_id": staff["id"],
            "persona_id": staff["id"],
            "persona_version": staff["active_version"],
            "prompt_sha": prepared["prompt_sha"],
            "playbook_sha": prepared["playbook_sha"],
            **target.meta(),
        },
    }


def draft_reply(ctx: ToolContext, contact_id: str) -> str:
    """运行统一草稿流程并返回拟发送文本（不直接发出、不执行写工具、不触发压缩写库）。"""
    return str(draft_reply_with_meta(ctx, contact_id)["text"])
