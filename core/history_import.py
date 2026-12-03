"""导入人格历史对话，从人工回复提取脱敏学习样本。"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import re
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from data.ingest import (
    CUSTOMER, STAFF, Message, _NON_TEXT, _ROLE_ALIASES, _TEXT_TYPES, _placeholder,
    build_turns, clean_bubble_text, parse_time, split_bubbles,
)
from data.redact import Redactor

from . import agent_loop, annotations
from .store import Store
from .workspace import Workspace


class HistoryImportValidationError(ValueError):
    pass


def _parse_file(filename: str, content: bytes) -> dict[str, list[Message]]:
    path = Path(filename)
    try:
        raw = content.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise HistoryImportValidationError(f"{filename}：请使用 UTF-8 编码") from None

    wechat = False
    line = 1
    groups: dict[str, list[Message]] = {}
    try:
        if path.suffix.lower() == ".csv":
            reader = csv.DictReader(io.StringIO(raw, newline=""), strict=True)
            fields = set(reader.fieldnames or ())
            wechat = {"is_sender", "CreateTime"} <= fields
            if not wechat and not {"role", "text", "time"} <= fields:
                raise HistoryImportValidationError(f"{filename}：CSV 需要微信导出表头或 role、text、time 列")
            rows = enumerate(reader, start=2)
        elif path.suffix.lower() in (".jsonl", ".ndjson"):
            rows = ((n, s) for n, s in enumerate(raw.splitlines(), start=1) if s.strip())
        else:
            raise HistoryImportValidationError(f"{filename}：仅支持 CSV、JSONL 和 NDJSON 文件")

        for line, row in rows:
            if isinstance(row, str):
                row = json.loads(row)
            if not isinstance(row, dict) or None in row:
                raise ValueError("invalid row")
            if wechat:
                label = path.stem
                role = STAFF if (row.get("is_sender") or "").strip() == "1" else CUSTOMER
                kind = clean_bubble_text(row.get("type_name") or "", strip_literal_sep=True)
                media = kind not in _TEXT_TYPES
                bubble = _placeholder(kind) if media else clean_bubble_text(row.get("msg") or "", strip_literal_sep=True)
                bubbles = [(bubble, media)] if bubble else []
                stamp = row["CreateTime"]
            else:
                label = str(row.get("conversation_id") or "").strip() or path.stem
                role = _ROLE_ALIASES.get(str(row.get("role", "")).strip().lower())
                if role is None or not isinstance(row.get("text"), str):
                    raise ValueError("invalid role or text")
                stamp = row.get("time", row.get("created_at", row.get("timestamp")))
                bubbles = []
                for bubble in split_bubbles(row["text"]):
                    match = _NON_TEXT.match(bubble)
                    text = _placeholder(match[1]) if match else bubble
                    if text:
                        bubbles.append((text, match is not None))

            if bubbles:
                # 把带时区与无时区的输入统一为同一时间轴，保留 parse_time 的本地时间语义。
                when = datetime.fromtimestamp(parse_time(stamp).timestamp(), timezone.utc)
                groups.setdefault(label, []).extend(Message(label, when, role, text, media) for text, media in bubbles)
    except HistoryImportValidationError:
        raise
    except (ValueError, KeyError, OverflowError, OSError, csv.Error):
        raise HistoryImportValidationError(f"{filename}：第 {line} 条记录的格式、角色或时间无效") from None

    if not groups:
        raise HistoryImportValidationError(f"{filename}：没有可导入的消息")
    for messages in groups.values():
        messages.sort(key=lambda message: message.time)
    return groups


def import_history(
    store: Store,
    ws: Workspace,
    persona_id: str,
    persona_version: str,
    files: list[tuple[str, bytes]],
    *,
    staff_name: str = "",
    label: str = "",
    merge_minutes: float = 5.0,
    config: dict[str, Any] | None = None,
) -> dict:
    if not files:
        raise HistoryImportValidationError("请上传至少一个历史对话文件")
    files = [(Path(filename.replace("\\", "/")).name, content) for filename, content in files]
    groups = [
        (name, messages)
        for filename, content in files
        for name, messages in _parse_file(filename, content).items()
    ]
    file_names = [filename for filename, _ in files]
    first_stem = Path(file_names[0]).stem
    label = label.strip() or (first_stem if len(files) == 1 else f"{first_stem} 等 {len(files)} 个对话")
    staff_name = staff_name.strip()
    batch_id = f"imp-{secrets.token_hex(6)}"
    used_names: set[str] = set()
    allow = annotations._collect_redact_allow(ws, config)
    message_count = reply_count = 0

    with store.import_transaction():
        store.create_import_batch(batch_id, persona_id, label, staff_name=staff_name, file_names=file_names)
        for idx, (name, messages) in enumerate(groups, start=1):
            cid = f"{batch_id}-{idx:03d}"
            display_name = name
            suffix = 2
            while display_name in used_names:
                display_name = f"{name} ({suffix})"
                suffix += 1
            used_names.add(display_name)
            sequence = [(message.role, " ".join(message.text.split())) for message in messages]
            source_conv_key = hashlib.sha256(
                json.dumps(sequence, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            ).hexdigest()[:16]
            store.create_imported_conversation(
                cid, batch_id=batch_id, display_name=display_name, created_at=messages[0].time.timestamp(),
                source_conv_key=source_conv_key,
            )
            ids = [
                store.add_message(
                    cid, "human" if message.role == STAFF else "customer", message.text,
                    meta={"imported": True, "import_batch_id": batch_id, "media": message.media},
                    created_at=message.time.timestamp(), publish=False,
                )["id"]
                for message in messages
            ]
            message_count += len(ids)
            names = [staff_name]
            if re.fullmatch(r"[\u4e00-\u9fff]{2,4}|[A-Z][a-z]+(?: [A-Z][a-z]+){1,2}", name):
                names.append(name)

            turns = build_turns(messages, merge_minutes)[messages[0].conversation_id]
            offset = 0
            for i, turn in enumerate(turns):
                end = offset + len(turn.bubbles)
                turn_ids = ids[offset:end]
                offset = end
                if turn.role != STAFF or not i or turns[i - 1].role != CUSTOMER or all(turn.media):
                    continue
                raw_reply = turn.text
                if agent_loop._unsafe_text(raw_reply):
                    continue
                prior = turns[max(0, i - 6):i]
                while prior[0].role == STAFF:
                    prior.pop(0)
                redactor = Redactor(names=names, allow=allow)
                context = [
                    {"role": "user" if prev.role == CUSTOMER else "assistant", "content": redactor(prev.text)}
                    for prev in prior
                ]
                reply = redactor(raw_reply)
                store.upsert_annotation({
                    "contact_id": cid,
                    "turn_key": f"human:{turn_ids[0]}",
                    "message_ids": turn_ids,
                    "source": "human_reply",
                    "edits": [],
                    "comment": "",
                    "tool_feedback": [],
                    "has_rewrite": False,
                    "dpo_eligible": False,
                    "ineligible_reason": "human_reply",
                    "agent_id": persona_id,
                    "persona_id": persona_id,
                    "persona_version": persona_version,
                    "sample": {
                        "v": 1, "context": context, "rejected": "", "chosen": reply, "comment": "",
                        "edit_ratio": 0.0, "tool_trace": [], "tool_feedback": [], "human_written": True,
                        "entry_mode": "human_reply", "chosen_human_written": True,
                        "import_batch_id": batch_id, "staff_name": staff_name, "redaction": dict(redactor.counts),
                    },
                    "sample_sha": annotations._sample_sha(context, reply, "", ""),
                })
                reply_count += 1
        store.update_import_batch_counts(batch_id, len(groups), message_count, reply_count)
        batch = store.get_import_batch(batch_id, persona_id)
    store.publish({"type": "import_batch", "persona_id": persona_id, "batch_id": batch_id})
    return batch


def batch_conversation_detail(store: Store, contact: dict) -> dict:
    cid = contact["contact_id"]
    turns = [ann for ann in store.annotations(cid) if ann["source"] == "human_reply" and ann["message_ids"]]
    learned = {mid: (ann["id"], mid == ann["message_ids"][-1]) for ann in turns for mid in ann["message_ids"]}
    messages = store.all_messages(cid)
    for message in messages:
        aid, last = learned.get(message["id"], (None, False))
        message.update(learned=aid is not None, annotation_id=aid, turn_last=last)
    return {
        "contact_id": cid, "display_name": contact["display_name"], "message_count": len(messages),
        "reply_count": len(turns), "messages": messages,
    }
