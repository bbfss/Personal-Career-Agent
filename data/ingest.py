"""读取聊天导出，切分成「客户上下文 → 员工回复」样本。

支持两种输入：
- 微信导出 CSV（MemoTrace/留痕 等工具，WeClone 通用 CSV 同款列）：
  id,MsgSvrID,type_name,is_sender,talker,room_name,msg,src,CreateTime
  is_sender=1 为导出者本人（即要模仿的员工）。可传单个文件或「每个客户一个文件夹」的目录。
- 通用 CSV / JSONL：conversation_id,time,role,text[,sender]
  role 取 staff/customer（也接受 assistant/user、员工/客户、1/0）。

切分规则（思路参考 WeClone 的时间窗策略，并升级为「双符号分离」独立实现）：
1. 单条气泡内部的排版换行保留为普通 `\\n`（如报价明细、地址、分步说明）；
2. 同一人连续发送、间隔不超过 merge_minutes 的多条气泡合并成一个回合，气泡之间用显式分隔符 `<sep>` 连接；
3. 同一会话内间隔超过 session_minutes 视为新会话；
4. 每个前面有客户发言的员工回合生成一个样本，上下文取同会话内最近 max_context_turns 个回合。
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

BUBBLE_SEP = "<sep>"
STAFF, CUSTOMER = "staff", "customer"
_ROLE_ALIASES = {
    "staff": STAFF, "assistant": STAFF, "员工": STAFF, "客服": STAFF, "me": STAFF, "1": STAFF,
    "customer": CUSTOMER, "user": CUSTOMER, "客户": CUSTOMER, "0": CUSTOMER,
}
# 非文本消息在上下文里保留占位，便于理解；员工回复如果只有占位则丢弃
_MEDIA_TYPES = {"图片": "[图片]", "语音": "[语音]", "视频": "[视频]", "文件": "[文件]",
                "动画表情": "[表情]", "表情": "[表情]", "位置": "[位置]", "分享链接": "[链接]", "链接": "[链接]"}
_SKIP_TYPES = {"系统消息", "撤回消息", "拍一拍", "通话", "音视频通话"}
_TIME_FORMATS = ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y/%m/%d %H:%M:%S", "%Y/%m/%d %H:%M")


@dataclass
class Message:
    conversation_id: str
    time: datetime
    role: str
    text: str
    media_only: bool = False


@dataclass
class Turn:
    role: str
    bubbles: list[str] = field(default_factory=list)
    start: datetime | None = None
    end: datetime | None = None
    media_only: bool = True

    @property
    def text(self) -> str:
        return join_bubbles(self.bubbles)


def clean_bubble_text(raw: str, *, strip_literal_sep: bool = False) -> str:
    """清理单条气泡文本：保留气泡内部的排版换行 \\n，规整回车与多余空行。"""
    text = str(raw or "").replace("\r\n", "\n").replace("\r", "\n")
    if strip_literal_sep and BUBBLE_SEP in text:
        text = text.replace(BUBBLE_SEP, " ")
    text = "\n".join(line.rstrip() for line in text.split("\n")).strip()
    return re.sub(r"\n{3,}", "\n\n", text)


def split_bubbles(text: str, sep: str = BUBBLE_SEP) -> list[str]:
    """按显式气泡分隔符拆回多条气泡，保留每条气泡内部的普通 \\n。"""
    out: list[str] = []
    for part in str(text or "").split(sep):
        cleaned = clean_bubble_text(part)
        if cleaned:
            out.append(cleaned)
    return out


def join_bubbles(bubbles: Iterable[str], sep: str = BUBBLE_SEP) -> str:
    """把同一回合的多条气泡用显式分隔符连接。"""
    return sep.join(cleaned for b in bubbles if (cleaned := clean_bubble_text(b)))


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
            kind = (row.get("type_name") or "文本").strip()
            if kind in _SKIP_TYPES:
                continue
            role = STAFF if str(row.get("is_sender", "")).strip() == "1" else CUSTOMER
            if kind in _MEDIA_TYPES:
                text, media = _MEDIA_TYPES[kind], True
            else:
                text, media = clean_bubble_text(row.get("msg") or "", strip_literal_sep=True), False
            if not text:
                continue
            yield Message(conversation_id, parse_time(row["CreateTime"]), role, text, media)


def _generic_rows(records: Iterable[dict]) -> Iterator[Message]:
    for row in records:
        role = _ROLE_ALIASES.get(str(row.get("role", "")).strip().lower())
        raw = str(row.get("text") or "")
        text = join_bubbles(split_bubbles(raw)) if BUBBLE_SEP in raw else clean_bubble_text(raw)
        if role is None or not text:
            continue
        yield Message(str(row["conversation_id"]), parse_time(row["time"]), role, text)


def load_messages(path: str | Path) -> list[Message]:
    """读取文件或目录，返回按会话、时间排序的消息。"""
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
    messages.sort(key=lambda m: (m.conversation_id, m.time))
    return messages


def build_turns(messages: list[Message], merge_minutes: float) -> dict[str, list[Turn]]:
    """会话 ID → 回合列表：同一人间隔不超过 merge_minutes 的连发合并为一个回合。"""
    by_conv: dict[str, list[Turn]] = {}
    for m in messages:
        turns = by_conv.setdefault(m.conversation_id, [])
        last = turns[-1] if turns else None
        msg_bubbles = split_bubbles(m.text)
        if not msg_bubbles:
            continue
        if last and last.role == m.role and (m.time - last.end).total_seconds() <= merge_minutes * 60:
            last.bubbles.extend(msg_bubbles)
            last.end = m.time
            last.media_only = last.media_only and m.media_only
        else:
            turns.append(Turn(m.role, msg_bubbles, m.time, m.time, m.media_only))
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
            if turn.role == STAFF and not turn.media_only and any(t.role == CUSTOMER for t in session):
                context = session[-max_context_turns:]
                while len(context) > 1 and sum(len(t.text) for t in context) > max_context_chars:
                    context = context[1:]
                if context[0].role == STAFF:  # 上下文以客户开头更自然
                    context = context[1:] or context
                ctx = [{"role": t.role, "text": t.text} for t in context]
                reply_bubbles = [b for b in turn.bubbles if b not in _MEDIA_TYPES.values()]
                reply = join_bubbles(reply_bubbles)
                key = hashlib.sha256(json.dumps([ctx[-1]["text"], reply], ensure_ascii=False).encode()).hexdigest()[:16]
                if reply and key not in seen:
                    seen.add(key)
                    samples.append({
                        "id": key,
                        "conversation_id": conv,
                        "time": turn.start.isoformat(timespec="minutes"),
                        "context": ctx,
                        "reply": reply,
                        "bubbles": len(reply_bubbles),
                    })
            session.append(turn)
    return samples
