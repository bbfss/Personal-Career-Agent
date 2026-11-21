"""读取聊天导出，切分成「客户上下文 → 员工回复」样本。

支持两种输入：
- 微信导出 CSV（MemoTrace/留痕 等工具，WeClone 通用 CSV 同款列）：
  id,MsgSvrID,type_name,is_sender,talker,room_name,msg,src,CreateTime
  is_sender=1 为导出者本人（即要模仿的员工）。可传单个文件或「每个客户一个文件夹」的目录。
- 通用 CSV / JSONL：conversation_id,time,role,text[,sender]
  role 取 staff/customer（也接受 assistant/user、员工/客户、1/0）。

切分规则（思路参考 WeClone 的时间窗策略，独立实现）：
1. 同一人连续发送、间隔不超过 merge_minutes 的消息合并成一个回合，用换行分隔（每行≈一个气泡）；
2. 同一会话内间隔超过 session_minutes 视为新会话；
3. 每个前面有客户发言的员工回合生成一个样本，上下文取同会话内最近 max_context_turns 个回合。

非文字消息（图片、语音、表情包、文件、链接、转账等）默认保留为占位符，如 "[图片]"，
路径和标题去掉；只有占位符的员工回合不生成样本。text_only=True 时整条丢弃。
系统消息、撤回、拍一拍始终丢弃；微信自带小表情（如 [微笑]）本身是文字。
"""

from __future__ import annotations

import csv
import hashlib
import json
import re
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Iterable, Iterator

STAFF, CUSTOMER = "staff", "customer"
_ROLE_ALIASES = {
    "staff": STAFF, "assistant": STAFF, "员工": STAFF, "客服": STAFF, "me": STAFF, "1": STAFF,
    "customer": CUSTOMER, "user": CUSTOMER, "客户": CUSTOMER, "0": CUSTOMER,
}
_TEXT_TYPES = {"文本", "text", ""}  # 微信 CSV 的 type_name
_SKIP = {"系统消息", "撤回消息", "拍一拍"}
# 导出工具写的非文字占位（可带路径或标题，如 "[图片] C:\\...\\x.dat"），只保留方括号部分
_NON_TEXT = re.compile(r"^\[(图片|语音|视频|文件|表情|动画表情|位置|链接|分享链接|链接/文件|名片|通话|音视频通话|"
                       r"视频号|小程序|转账|红包|音乐|聊天记录|系统消息|撤回消息|拍一拍|type=\d+)\]")


def _placeholder(tag: str) -> str | None:
    """非文字类型 → 占位符；需丢弃的系统类返回 None。"""
    return None if tag in _SKIP else f"[{tag}]"
_TIME_FORMATS = ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y/%m/%d %H:%M:%S", "%Y/%m/%d %H:%M")


@dataclass
class Message:
    conversation_id: str
    time: datetime
    role: str
    text: str
    media: bool = False


@dataclass
class Turn:
    role: str
    lines: list[str] = field(default_factory=list)
    start: datetime | None = None
    end: datetime | None = None
    media: list[bool] = field(default_factory=list)

    @property
    def text(self) -> str:
        return "\n".join(self.lines)


def parse_time(value: str) -> datetime:
    value = str(value).strip()
    if value.replace(".", "", 1).isdigit():  # Unix 时间戳（秒或毫秒）
        ts = float(value)
        return datetime.fromtimestamp(ts / 1000 if ts > 1e11 else ts)
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        pass
    for fmt in _TIME_FORMATS:
        try:
            return datetime.strptime(value, fmt)
        except ValueError:
            continue
    raise ValueError(f"无法解析时间：{value!r}")


def _wechat_rows(path: Path, conversation_id: str) -> Iterator[Message]:
    with path.open(encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
            kind = (row.get("type_name") or "").strip()
            media = kind not in _TEXT_TYPES
            text = _placeholder(kind) if media else (row.get("msg") or "").strip()
            if not text:
                continue
            role = STAFF if str(row.get("is_sender", "")).strip() == "1" else CUSTOMER
            yield Message(conversation_id, parse_time(row["CreateTime"]), role, text, media)


def _generic_rows(records: Iterable[dict]) -> Iterator[Message]:
    for row in records:
        role = _ROLE_ALIASES.get(str(row.get("role", "")).strip().lower())
        text = str(row.get("text") or "").strip()
        if role is None or not text:
            continue
        m = _NON_TEXT.match(text)
        if m:
            text = _placeholder(m.group(1))
            if not text:
                continue
        yield Message(str(row["conversation_id"]), parse_time(row["time"]), role, text, bool(m))


def load_messages(path: str | Path, text_only: bool = False) -> list[Message]:
    """读取文件或目录，返回按会话、时间排序的消息；text_only 丢弃所有非文字消息。"""
    path = Path(path)
    files = sorted(p for p in path.rglob("*") if p.suffix in {".csv", ".jsonl"}) if path.is_dir() else [path]
    messages: list[Message] = []
    for file in files:
        if file.suffix == ".jsonl":
            with file.open(encoding="utf-8") as f:
                messages.extend(_generic_rows(json.loads(line) for line in f if line.strip()))
            continue
        with file.open(encoding="utf-8-sig", newline="") as f:
            header = next(csv.reader(f), [])
        if "is_sender" in header:
            # 目录结构下以文件夹名（客户）作会话 ID，单文件以文件名作会话 ID
            conv = file.parent.name if path.is_dir() and file.parent != path else file.stem
            messages.extend(_wechat_rows(file, conv))
        else:
            with file.open(encoding="utf-8-sig", newline="") as f:
                messages.extend(_generic_rows(csv.DictReader(f)))
    if text_only:
        messages = [m for m in messages if not m.media]
    messages.sort(key=lambda m: (m.conversation_id, m.time))
    return messages


def build_turns(messages: list[Message], merge_minutes: float) -> dict[str, list[Turn]]:
    """会话 ID → 回合列表：同一人间隔不超过 merge_minutes 的连发合并为一个回合。"""
    by_conv: dict[str, list[Turn]] = {}
    for m in messages:
        turns = by_conv.setdefault(m.conversation_id, [])
        last = turns[-1] if turns else None
        if last and last.role == m.role and (m.time - last.end).total_seconds() <= merge_minutes * 60:
            last.lines.append(m.text)
            last.media.append(m.media)
            last.end = m.time
        else:
            turns.append(Turn(m.role, [m.text], m.time, m.time, [m.media]))
    return by_conv


def segment(
    messages: list[Message],
    merge_minutes: float = 2,
    session_minutes: float = 30,
    max_context_turns: int = 6,
    max_context_chars: int = 1500,
) -> list[dict]:
    """生成训练/示范样本：{id, conversation_id, time, context:[{role,text}], reply, bubbles}。"""
    samples: list[dict] = []
    seen: set[str] = set()
    for conv, turns in build_turns(messages, merge_minutes).items():
        session: list[Turn] = []
        for turn in turns:
            if session and (turn.start - session[-1].end).total_seconds() > session_minutes * 60:
                session = []
            if turn.role == STAFF and not all(turn.media) and any(t.role == CUSTOMER for t in session):
                context = session[-max_context_turns:]
                while len(context) > 1 and sum(len(t.text) for t in context) > max_context_chars:
                    context = context[1:]
                if context[0].role == STAFF:  # 上下文以客户开头更自然
                    context = context[1:] or context
                ctx = [{"role": t.role, "text": t.text} for t in context]
                reply = turn.text
                key = hashlib.sha256(json.dumps([ctx[-1]["text"], reply], ensure_ascii=False).encode()).hexdigest()[:16]
                if reply and key not in seen:
                    seen.add(key)
                    samples.append({
                        "id": key,
                        "conversation_id": conv,
                        "time": turn.start.isoformat(timespec="minutes"),
                        "context": ctx,
                        "reply": reply,
                        "bubbles": len(turn.lines),
                    })
            session.append(turn)
    return samples
