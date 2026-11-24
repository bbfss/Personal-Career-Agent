"""会话与消息存储（SQLite，标准库）+ 进程内事件广播（供控制台 SSE 实时刷新）。

客户档案（字段、状态）以 workspace/clients/*.md 为准；这里只存会话层状态和消息。
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Callable

SCHEMA = """
CREATE TABLE IF NOT EXISTS conversations (
  contact_id       TEXT PRIMARY KEY,           -- = workspace/clients/<id>.md 的 id
  channel          TEXT NOT NULL DEFAULT 'web',-- web / feishu / qq / wechat …
  status           TEXT NOT NULL DEFAULT 'bot',-- bot（AI 接待）/ human（已转人工）/ resolved
  unread           INTEGER NOT NULL DEFAULT 0,
  updated_at       REAL NOT NULL,
  agent_id           TEXT,                       -- 负责的 AI 员工（workspace/agents/<id>）；NULL = default 员工
  prompt_baselines   TEXT,                       -- JSON：{key: frozen_snapshot}，供静态头基线与增量更新复用
  compacted_summary  TEXT,                       -- 长会话锚定式滚动压缩摘要（供 messages[1] 注入）
  compacted_until_id INTEGER NOT NULL DEFAULT 0  -- 已纳入压缩摘要的最后一条消息 id
);
CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id  TEXT NOT NULL,
  role        TEXT NOT NULL,               -- customer / agent（AI）/ human（人工客服）/ system
  kind        TEXT NOT NULL DEFAULT 'text',-- text / file / event
  text        TEXT NOT NULL DEFAULT '',
  meta        TEXT NOT NULL DEFAULT '{}',  -- JSON：file 路径、工具调用、handoff 原因等
  created_at  REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_contact ON messages(contact_id, id);
CREATE TABLE IF NOT EXISTS handoffs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id  TEXT NOT NULL,
  reason      TEXT NOT NULL,
  urgency     TEXT NOT NULL DEFAULT 'normal', -- low / normal / high
  status      TEXT NOT NULL DEFAULT 'open',   -- open / done
  created_at  REAL NOT NULL,
  resolved_at REAL
);
"""

VISIBLE_MESSAGES = "kind != 'note' AND (kind != 'event' OR json_extract(meta, '$.event') IS NOT 'note')"


class Store:
    def __init__(self, path: str | Path | None = None):
        self.path = str(path or os.environ.get("PCA_DB", "data/console.db"))
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(self.path, check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._lock = threading.RLock()
        self._subscribers: list[Callable[[dict], None]] = []
        self._control_versions: dict[str, int] = {}
        # 新会话按渠道分配 AI 员工：channel -> agent_id（由服务器注入；不注入时 agent_id 为 NULL）
        self.assigner: Callable[[str], str | None] | None = None
        with self._lock:
            self._db.executescript(SCHEMA)
            self._migrate()

    def _migrate(self) -> None:
        """旧库补列：CREATE TABLE IF NOT EXISTS 不会给已有表加列。"""
        cols = {r["name"] for r in self._db.execute("PRAGMA table_info(conversations)")}
        changed = False
        if "agent_id" not in cols:
            self._db.execute("ALTER TABLE conversations ADD COLUMN agent_id TEXT")
            changed = True
        if "prompt_baselines" not in cols:
            self._db.execute("ALTER TABLE conversations ADD COLUMN prompt_baselines TEXT")
            changed = True
        if "compacted_summary" not in cols:
            self._db.execute("ALTER TABLE conversations ADD COLUMN compacted_summary TEXT")
            changed = True
        if "compacted_until_id" not in cols:
            self._db.execute("ALTER TABLE conversations ADD COLUMN compacted_until_id INTEGER NOT NULL DEFAULT 0")
            changed = True
        if changed:
            self._db.commit()

    # ---- 事件 ----
    def subscribe(self, fn: Callable[[dict], None]) -> Callable[[], None]:
        self._subscribers.append(fn)
        return lambda: self._subscribers.remove(fn)

    def publish(self, event: dict) -> None:
        for fn in list(self._subscribers):
            try:
                fn(event)
            except Exception:
                pass

    # ---- 会话 ----
    def ensure_conversation(self, contact_id: str, channel: str = "web") -> dict:
        conv = self.conversation(contact_id)
        if conv:
            return conv
        with self._lock:
            agent_id = self.assigner(channel) if self.assigner else None
            self._db.execute(
                "INSERT OR IGNORE INTO conversations(contact_id, channel, updated_at, agent_id) VALUES (?,?,?,?)",
                (contact_id, channel, time.time(), agent_id))
            self._db.commit()
        return self.conversation(contact_id)

    def conversation(self, contact_id: str) -> dict | None:
        with self._lock:
            row = self._db.execute("SELECT * FROM conversations WHERE contact_id=?", (contact_id,)).fetchone()
        return dict(row) if row else None

    def conversations(self, status: str | None = None) -> list[dict]:
        """会话列表，附最后一条消息，按更新时间倒序。"""
        sql = ("SELECT c.contact_id, c.channel, c.status, c.unread, c.agent_id, "
               "COALESCE(m.created_at, c.updated_at) AS updated_at, "
               "m.text AS last_text, m.role AS last_role, m.kind AS last_kind FROM conversations c "
               "LEFT JOIN messages m ON m.id = (SELECT MAX(id) FROM messages "
               "WHERE contact_id=c.contact_id AND kind NOT IN ('event', 'note'))")
        args: tuple = ()
        if status:
            sql += " WHERE c.status=?"
            args = (status,)
        with self._lock:
            return [dict(r) for r in self._db.execute(sql + " ORDER BY updated_at DESC", args)]

    def turn_version(self, contact_id: str) -> int:
        with self._lock:
            return self._control_versions.get(contact_id, 0)

    def _invalidate_turn(self, contact_id: str) -> None:
        self._control_versions[contact_id] = self.turn_version(contact_id) + 1

    def delete_contact(self, contact_id: str) -> None:
        with self._lock, self._db:
            self._invalidate_turn(contact_id)
            self._db.execute("DELETE FROM handoffs WHERE contact_id=?", (contact_id,))
            self._db.execute("DELETE FROM messages WHERE contact_id=?", (contact_id,))
            self._db.execute("DELETE FROM conversations WHERE contact_id=?", (contact_id,))

    # ---- Prompt 静态基线（会话级冻结快照，绝不覆写） ----
    def _read_baselines_unlocked(self, contact_id: str) -> dict[str, Any]:
        row = self._db.execute(
            "SELECT prompt_baselines FROM conversations WHERE contact_id=?",
            (contact_id,),
        ).fetchone()
        if not row or not row["prompt_baselines"]:
            return {}
        try:
            data = json.loads(row["prompt_baselines"])
        except ValueError:
            return {}
        return data if isinstance(data, dict) else {}

    def get_prompt_baseline(self, contact_id: str, key: str) -> Any:
        with self._lock:
            return self._read_baselines_unlocked(contact_id).get(key)

    def ensure_prompt_baseline(self, contact_id: str, key: str, snapshot: Any) -> Any:
        """原子冻结会话首个 baseline 快照；若该 key 已有基线则直接返回旧基线，绝不覆盖。"""
        with self._lock:
            self.ensure_conversation(contact_id)
            data = self._read_baselines_unlocked(contact_id)
            if key in data:
                return data[key]
            frozen = json.loads(json.dumps(snapshot, ensure_ascii=False, default=str))
            data[key] = frozen
            self._db.execute(
                "UPDATE conversations SET prompt_baselines=? WHERE contact_id=?",
                (json.dumps(data, ensure_ascii=False), contact_id),
            )
            self._db.commit()
            return frozen

    def set_prompt_baseline(self, contact_id: str, key: str, snapshot: Any) -> Any:
        """显式覆盖刷新会话 baseline 快照（如长会话压缩成功后将累积增量吸收进新基线）。"""
        with self._lock:
            self.ensure_conversation(contact_id)
            data = self._read_baselines_unlocked(contact_id)
            frozen = json.loads(json.dumps(snapshot, ensure_ascii=False, default=str))
            data[key] = frozen
            self._db.execute(
                "UPDATE conversations SET prompt_baselines=? WHERE contact_id=?",
                (json.dumps(data, ensure_ascii=False), contact_id),
            )
            self._db.commit()
            return frozen

    # ---- 长会话压缩摘要持久化 ----
    def get_compaction(self, contact_id: str) -> tuple[str, int]:
        with self._lock:
            row = self._db.execute(
                "SELECT compacted_summary, compacted_until_id FROM conversations WHERE contact_id=?",
                (contact_id,),
            ).fetchone()
        if not row:
            return "", 0
        return (row["compacted_summary"] or ""), int(row["compacted_until_id"] or 0)

    def save_compaction(self, contact_id: str, summary: str, until_id: int) -> None:
        with self._lock:
            self.ensure_conversation(contact_id)
            self._db.execute(
                "UPDATE conversations SET compacted_summary=?, compacted_until_id=? WHERE contact_id=?",
                (str(summary), int(until_id), contact_id),
            )
            self._db.commit()

    def thread_info(self, contact_id: str) -> tuple[float | None, dict | None]:
        with self._lock:
            first = self._db.execute(
                f"SELECT created_at FROM messages WHERE contact_id=? AND {VISIBLE_MESSAGES} ORDER BY id LIMIT 1",
                (contact_id,)).fetchone()
            last_ai = self._db.execute(
                f"SELECT meta FROM messages WHERE contact_id=? AND role='agent' AND {VISIBLE_MESSAGES} ORDER BY id DESC LIMIT 1",
                (contact_id,)).fetchone()
        meta = json.loads(last_ai[0]) if last_ai else {}
        model = {key: meta[key] for key in ("agent_id", "provider", "model", "lora") if meta.get(key)}
        return first[0] if first else None, model or None

    def set_status(self, contact_id: str, status: str, *, close_handoffs: bool = False) -> None:
        self.ensure_conversation(contact_id)
        with self._lock:
            self._db.execute("UPDATE conversations SET status=? WHERE contact_id=?", (status, contact_id))
            closed = self._close_handoffs(contact_id) if close_handoffs else 0
            self._db.commit()
            self._invalidate_turn(contact_id)
            self.publish({"type": "conversation", "contact_id": contact_id, "status": status})
            if closed:
                self.publish({"type": "handoff", "contact_id": contact_id, "resolved": True})

    def assign(self, contact_id: str, agent_id: str) -> None:
        """把会话改派给某个 AI 员工。"""
        self.ensure_conversation(contact_id)
        with self._lock:
            self._db.execute("UPDATE conversations SET agent_id=? WHERE contact_id=?", (agent_id, contact_id))
            self._db.commit()
            self._invalidate_turn(contact_id)
            self.publish({"type": "conversation", "contact_id": contact_id, "agent_id": agent_id})

    def reassign(self, old_agent_id: str | None, new_agent_id: str) -> int:
        """old_agent_id 名下全部会话改派给 new_agent_id；old 为 None 时处理未分配的会话。"""
        cond = "agent_id IS NULL" if old_agent_id is None else "agent_id=?"
        args = () if old_agent_id is None else (old_agent_id,)
        with self._lock:
            ids = [r[0] for r in self._db.execute(f"SELECT contact_id FROM conversations WHERE {cond}", args)]
            self._db.execute(f"UPDATE conversations SET agent_id=? WHERE {cond}", (new_agent_id, *args))
            self._db.commit()
            for cid in ids:
                self._invalidate_turn(cid)
                self.publish({"type": "conversation", "contact_id": cid, "agent_id": new_agent_id})
        return len(ids)

    def agent_load(self) -> dict[str | None, int]:
        """各员工负责的会话数。"""
        with self._lock:
            return {r[0]: r[1] for r in self._db.execute(
                "SELECT agent_id, COUNT(*) FROM conversations GROUP BY agent_id")}

    def mark_read(self, contact_id: str, through_id: int) -> None:
        with self._lock:
            row = self.conversation(contact_id)
            if not row or not row["unread"]:
                return
            remaining = self._db.execute(
                "SELECT COUNT(*) FROM messages WHERE contact_id=? AND id>? AND role='customer'",
                (contact_id, through_id)).fetchone()[0]
            if remaining >= row["unread"]:
                return
            self._db.execute("UPDATE conversations SET unread=? WHERE contact_id=?", (remaining, contact_id))
            self._db.commit()
            self.publish({"type": "conversation", "contact_id": contact_id, "unread": remaining})

    # ---- 消息 ----
    def add_message(self, contact_id: str, role: str, text: str = "", kind: str = "text",
                    meta: dict[str, Any] | None = None, *, turn_version: int | None = None) -> dict:
        with self._lock:
            if turn_version is not None and self.turn_version(contact_id) != turn_version:
                return {}
            self.ensure_conversation(contact_id)
            now = time.time()
            cur = self._db.execute(
                "INSERT INTO messages(contact_id, role, kind, text, meta, created_at) VALUES (?,?,?,?,?,?)",
                (contact_id, role, kind, text, json.dumps(meta or {}, ensure_ascii=False), now))
            if kind != "event":
                self._db.execute(
                    "UPDATE conversations SET updated_at=?, unread=unread+? WHERE contact_id=?",
                    (now, 1 if role == "customer" else 0, contact_id))
            self._db.commit()
            msg = self._row(self._db.execute("SELECT * FROM messages WHERE id=?", (cur.lastrowid,)).fetchone())
            self.publish({"type": "message", "message": msg, "unread": self.conversation(contact_id)["unread"]})
        return msg

    def messages(self, contact_id: str, limit: int = 200, before_id: int | None = None,
                 after_id: int | None = None) -> list[dict]:
        sql, args = f"SELECT * FROM messages WHERE contact_id=? AND {VISIBLE_MESSAGES}", [contact_id]
        if after_id is not None:
            with self._lock:
                rows = self._db.execute(sql + " AND id>? ORDER BY id LIMIT ?", (*args, after_id, limit)).fetchall()
            return [self._row(r) for r in rows]
        if before_id is not None:
            sql += " AND id<?"
            args.append(before_id)
        with self._lock:
            rows = self._db.execute(sql + " ORDER BY id DESC LIMIT ?", (*args, limit)).fetchall()
        return [self._row(r) for r in reversed(rows)]

    def messages_after(self, contact_id: str, after_id: int = 0, limit: int | None = None) -> list[dict]:
        """按 id ASC 返回 id > after_id 的可见消息；若传入 limit 则取最新 limit 条并保持升序。"""
        sql = f"SELECT * FROM messages WHERE contact_id=? AND {VISIBLE_MESSAGES} AND id>?"
        args: tuple[Any, ...] = (contact_id, int(after_id or 0))
        with self._lock:
            if limit is None:
                rows = self._db.execute(sql + " ORDER BY id ASC", args).fetchall()
                return [self._row(r) for r in rows]
            if limit <= 0:
                return []
            rows = self._db.execute(sql + " ORDER BY id DESC LIMIT ?", (*args, int(limit))).fetchall()
            return [self._row(r) for r in reversed(rows)]

    def search_messages(self, query: str, contact_id: str | None = None, limit: int = 20) -> list[dict]:
        """按关键词（空格分隔，全部命中）搜索文字消息，新到旧。"""
        terms = [t for t in query.split() if t]
        if not terms:
            return []
        sql = "SELECT * FROM messages WHERE kind='text'" + "".join(" AND text LIKE ?" for _ in terms)
        args: list[Any] = [f"%{t}%" for t in terms]
        if contact_id:
            sql += " AND contact_id=?"
            args.append(contact_id)
        with self._lock:
            rows = self._db.execute(sql + " ORDER BY id DESC LIMIT ?", (*args, limit)).fetchall()
        return [self._row(r) for r in rows]

    # ---- 转人工 ----
    def create_handoff(self, contact_id: str, reason: str, urgency: str = "normal", *,
                       turn_version: int | None = None) -> dict:
        with self._lock:
            if turn_version is not None and self.turn_version(contact_id) != turn_version:
                return {}
            self.ensure_conversation(contact_id)
            cur = self._db.execute(
                "INSERT INTO handoffs(contact_id, reason, urgency, created_at) VALUES (?,?,?,?)",
                (contact_id, reason, urgency, time.time()))
            self._db.execute("UPDATE conversations SET status='human' WHERE contact_id=?", (contact_id,))
            self._db.commit()
            self._invalidate_turn(contact_id)
            row = dict(self._db.execute("SELECT * FROM handoffs WHERE id=?", (cur.lastrowid,)).fetchone())
            self.publish({"type": "handoff", "contact_id": contact_id, "handoff": row})
        return row

    def handoffs(self, status: str = "open", contact_id: str | None = None) -> list[dict]:
        sql = "SELECT * FROM handoffs WHERE status=?"
        params = (status,)
        if contact_id is not None:
            sql += " AND contact_id=?"
            params += (contact_id,)
        with self._lock:
            return [dict(r) for r in self._db.execute(sql + " ORDER BY id DESC", params)]

    def _close_handoffs(self, contact_id: str) -> int:
        return self._db.execute(
            "UPDATE handoffs SET status='done', resolved_at=? WHERE contact_id=? AND status='open'",
            (time.time(), contact_id)).rowcount

    def resolve_handoffs(self, contact_id: str) -> None:
        with self._lock:
            n = self._close_handoffs(contact_id)
            self._db.commit()
            if n:
                self.publish({"type": "handoff", "contact_id": contact_id, "resolved": True})

    @staticmethod
    def _row(row: sqlite3.Row) -> dict:
        d = dict(row)
        d["meta"] = json.loads(d.get("meta") or "{}")
        return d
