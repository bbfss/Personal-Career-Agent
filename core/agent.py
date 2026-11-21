"""AI 接待：按会话所属 AI 员工拼系统提示 + 最近消息 → 该员工的模型/LoRA（可多轮调工具）→ 通过渠道发出回复。"""

from __future__ import annotations

import copy
import json
import threading
import traceback
from dataclasses import replace
from typing import Any

from . import llm
from .agents import DEFAULT_PERSONA, Staff
from .tools import ToolContext, call_tool, load_tools

HISTORY_LIMIT = 30
MAX_TOOL_ROUNDS = 6


# ---- AI 员工与模型 ----
def models(ctx: ToolContext) -> llm.Models:
    return llm.Models(ctx.workspace.root, ctx.config.get("secrets_path"))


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


def tools_for(ctx: ToolContext, staff: dict[str, Any], read_only: bool = False) -> list[dict[str, Any]]:
    allow = set(staff.get("tools") or [])
    tools = ctx.plugins.available() if ctx.plugins is not None else load_tools()
    return [t.schema() for t in tools.values()
            if (not allow or t.name in allow) and not (read_only and t.writes)]


def _with_meta(ctx: ToolContext, meta: dict[str, Any]) -> ToolContext:
    """渠道副本：本轮 AI 发出的消息（含 send_message / send_file）都带上员工与模型信息。"""
    channels = {}
    for name, ch in ctx.channels.items():
        ch = copy.copy(ch)
        if isinstance(getattr(ch, "meta", None), dict):
            ch.meta = {**ch.meta, **meta}
        channels[name] = ch
    return replace(ctx, channels=channels)


# ---- 提示词与历史 ----

def profile_summary(ctx: ToolContext, contact_id: str) -> str:
    doc = ctx.workspace.client(contact_id)
    if doc is None:
        return f"当前骑手：{contact_id}（还没有档案）"
    lines = []
    for f in ctx.workspace.client_schema():
        v = doc.meta.get(f["name"])
        if v not in (None, "", []):
            lines.append(f"- {f.get('label', f['name'])}（{f['name']}）：{', '.join(map(str, v)) if isinstance(v, list) else v}")
    empty = [f["name"] for f in ctx.workspace.client_schema()
             if f.get("editable") and doc.meta.get(f["name"]) in (None, "", [])]
    text = f"当前骑手档案（编号 {doc.id}）：\n" + ("\n".join(lines) or "- 暂无信息")
    if empty:
        text += f"\n尚未了解的字段：{', '.join(empty)}"
    return text


def system_prompt(ctx: ToolContext, contact_id: str, staff: dict[str, Any] | None = None) -> str:
    staff = staff or staff_of(ctx, contact_id)
    parts = [staff.get("persona") or DEFAULT_PERSONA, staff.get("playbook") or "", profile_summary(ctx, contact_id)]
    return "\n\n".join(p for p in parts if p)


def _render(m: dict) -> str:
    if m["kind"] == "file":
        return f"[文件] {m['meta'].get('name') or m['text']}"
    return m["text"]


def history(ctx: ToolContext, contact_id: str, limit: int = HISTORY_LIMIT) -> list[dict[str, Any]]:
    """customer → user；agent/human → assistant；system 事件 → 系统补充说明。相邻同角色合并。"""
    out: list[dict[str, Any]] = []
    for m in ctx.store.messages(contact_id, limit=limit):
        if m["role"] == "system":
            meta = m["meta"]
            if meta.get("event") == "tool":
                note = f"（系统记录：调用了工具 {meta.get('name')}，{'成功' if meta.get('ok') else '失败'}）"
            else:
                note = f"（系统记录：{m['text']}）"
            role, content = "system", note
        else:
            role = "user" if m["role"] == "customer" else "assistant"
            content = _render(m)  # 人工客服的话也算我方（assistant），模型据此保持口径一致
        if out and out[-1]["role"] == role:
            out[-1]["content"] += "\n" + content
        else:
            out.append({"role": role, "content": content})
    return out


# ---- 事件 ----
def _event(ctx: ToolContext, contact_id: str, text: str, meta: dict[str, Any]) -> dict:
    return ctx.store.add_message(contact_id, "system", text, kind="event", meta=meta)


def _preview(result: dict) -> str:
    s = json.dumps(result.get("result") if result.get("ok") else result.get("error"), ensure_ascii=False, default=str)
    return s if len(s) <= 300 else s[:300] + "…"


_SENDERS = {"send_message", "send_file", "send_map_location"}


def _sent_keys(log: list | None) -> set:
    return {x for x in (log or []) if isinstance(x, tuple)}


def _exec_tool_calls(ctx: ToolContext, contact_id: str, calls: list[dict], allowed: set[str],
                     log: bool, sent_to_current: list[bool] | None = None) -> list[dict]:
    msgs = []
    for c in calls:
        fn = c.get("function") or {}
        name = fn.get("name", "")
        raw = fn.get("arguments") or "{}"
        args: dict[str, Any] = {}
        try:
            args = json.loads(raw) if isinstance(raw, str) else dict(raw)
            if not isinstance(args, dict):
                raise ValueError("参数必须是 JSON 对象")
            key = (name, json.dumps(args, ensure_ascii=False, sort_keys=True)) if name in _SENDERS else None
            if key and key in _sent_keys(sent_to_current):
                result = {"ok": False, "error": "本轮已经发过相同内容，不要重复发送"}
            else:
                result = (call_tool(ctx, name, args) if name in allowed
                          else {"ok": False, "error": f"当前不能使用工具：{name}"})
                if key and result.get("ok") and sent_to_current is not None:
                    sent_to_current.append(key)
        except ValueError as e:  # 含 JSONDecodeError
            args, result = {"_raw": raw}, {"ok": False, "error": f"参数不合法：{e}"}
        except Exception as e:  # 工具内部的意外错误也不让循环崩
            result = {"ok": False, "error": f"{type(e).__name__}: {e}"}
        if (sent_to_current is not None and name == "send_message" and result.get("ok")
                and args.get("contact_id", contact_id) == contact_id):
            sent_to_current.append(True)
        if log:
            _event(ctx, contact_id, f"{name}：{_preview(result)}",
                   {"event": "tool", "name": name, "arguments": args, "ok": bool(result.get("ok")),
                    "result": _preview(result)})
        content = json.dumps(result, ensure_ascii=False, default=str)
        msgs.append({"role": "tool", "tool_call_id": c.get("id", name),
                     "content": content if len(content) <= 6000 else content[:6000] + "…（已截断）"})
    return msgs


def _loop(ctx: ToolContext, contact_id: str, messages: list[dict], tools: list[dict],
          log: bool, sent_to_current: list[bool] | None = None, target: llm.Target | None = None) -> tuple[str, int]:
    """返回 (最终文本, 工具调用次数)。超过 MAX_TOOL_ROUNDS 后不再给工具，逼模型直接作答。"""
    n_calls = 0
    allowed = {t["function"]["name"] for t in tools}
    for rnd in range(MAX_TOOL_ROUNDS + 1):
        msg = llm.chat(messages, tools=tools if (tools and rnd < MAX_TOOL_ROUNDS) else None, target=target)
        calls = msg.get("tool_calls") or []
        if not calls:
            return (msg.get("content") or "").strip(), n_calls
        n_calls += len(calls)
        messages.append({"role": "assistant", "content": msg.get("content") or "", "tool_calls": calls})
        messages.extend(_exec_tool_calls(ctx, contact_id, calls, allowed, log, sent_to_current))
    return "", n_calls


# ---- 对外入口 ----
_locks: dict[str, threading.Lock] = {}
_pending: set[str] = set()
_guard = threading.Lock()


def run_turn(ctx: ToolContext, contact_id: str, force: bool = False) -> dict:
    """让 AI 回复一轮。同一骑手正在回复时，新请求排队合并为再跑一轮。force=True 时忽略会话状态。"""
    with _guard:
        lock = _locks.setdefault(contact_id, threading.Lock())
    if not lock.acquire(blocking=False):
        with _guard:
            _pending.add(contact_id)
        return {"ok": True, "skipped": "busy"}
    try:
        while True:
            res = _run_once(ctx, contact_id, force)
            with _guard:
                if contact_id not in _pending:
                    return res
                _pending.discard(contact_id)
            force = False
    finally:
        lock.release()


def _run_once(ctx: ToolContext, contact_id: str, force: bool) -> dict:
    ctx = replace(ctx, contact_id=contact_id, actor="agent")
    conv = ctx.store.ensure_conversation(contact_id)
    if not force and conv["status"] in ("human", "resolved"):
        return {"ok": True, "skipped": conv["status"]}
    try:
        staff = staff_of(ctx, contact_id)
        if not force and not staff["enabled"]:
            return {"ok": True, "skipped": "agent_disabled", "agent_id": staff["id"]}
        target = target_of(ctx, staff)
        ctx = _with_meta(ctx, {"agent_id": staff["id"], **target.meta()})
        messages = [{"role": "system", "content": system_prompt(ctx, contact_id, staff)}, *history(ctx, contact_id)]
        already: list[bool] = []
        text, n_calls = _loop(ctx, contact_id, messages, tools_for(ctx, staff), log=True, sent_to_current=already,
                              target=target)
        if text and already:
            # 本轮已用 send_message 发给对方，最后的文字多半是自述（“已经发过去了”），只留作内部备注
            _event(ctx, contact_id, f"AI 备注：{text}", {"event": "note", "agent_id": staff["id"]})
            text = ""
        sent = ctx.channel_for(contact_id).send_text(contact_id, text) if text else []
        return {"ok": True, "tool_calls": n_calls, "messages": sent or [], "agent_id": staff["id"]}
    except Exception as e:
        traceback.print_exc()
        _event(ctx, contact_id, f"AI 回复出错：{e}", {"event": "error", "error": f"{type(e).__name__}: {e}"})
        return {"ok": False, "error": str(e)}


def draft_reply(ctx: ToolContext, contact_id: str) -> str:
    """给人工“AI 帮写”：只用只读工具，不写事件、不发送。"""
    ctx = replace(ctx, contact_id=contact_id, actor="agent")
    staff = staff_of(ctx, contact_id)
    sys = (system_prompt(ctx, contact_id, staff)
           + "\n\n现在由人工客服接待，你只负责为人工客服起草下一条回复，直接给出要发的内容，不要解释。")
    messages = [{"role": "system", "content": sys}, *history(ctx, contact_id)]
    text, _ = _loop(ctx, contact_id, messages, tools_for(ctx, staff, read_only=True), log=False,
                    target=target_of(ctx, staff))
    return text
