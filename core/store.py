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
  contact_id   TEXT PRIMARY KEY,           -- = workspace/clients/<id>.md 的 id
  channel      TEXT NOT NULL DEFAULT 'web',-- web / feishu / qq / wechat …
  status       TEXT NOT NULL DEFAULT 'bot',-- bot（AI 接待）/ human（已转人工）/ resolved
  unread       INTEGER NOT NULL DEFAULT 0,
  updated_at   REAL NOT NULL,
  agent_id     TEXT                        -- 负责的 AI 员工（workspace/agents/<id>）；NULL = default 员工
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


class Store:
    def __init__(self, path: str | Path | None = None):
        self.path = str(path or os.environ.get("PCA_DB", "data/console.db"))
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(self.path, check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._lock = threading.Lock()
        self._subscribers: list[Callable[[dict], None]] = []
        # 新会话按渠道分配 AI 员工：channel -> agent_id（由服务器注入；不注入时 agent_id 为 NULL）
        self.assigner: Callable[[str], str | None] | None = None
        with self._lock:
            self._db.executescript(SCHEMA)
            self._migrate()

    def _migrate(self) -> None:
        """旧库补列：CREATE TABLE IF NOT EXISTS 不会给已有表加列。"""
        cols = {r["name"] for r in self._db.execute("PRAGMA table_info(conversations)")}
        if "agent_id" not in cols:
            self._db.execute("ALTER TABLE conversations ADD COLUMN agent_id TEXT")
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
        row = self._db.execute("SELECT * FROM conversations WHERE contact_id=?", (contact_id,)).fetchone()
        return dict(row) if row else None

    def conversations(self, status: str | None = None) -> list[dict]:
        """会话列表，附最后一条消息，按更新时间倒序。"""
        sql = ("SELECT c.*, m.text AS last_text, m.role AS last_role, m.kind AS last_kind FROM conversations c "
               "LEFT JOIN messages m ON m.id = (SELECT MAX(id) FROM messages WHERE contact_id=c.contact_id)")
        args: tuple = ()
        if status:
            sql += " WHERE c.status=?"
            args = (status,)
        return [dict(r) for r in self._db.execute(sql + " ORDER BY c.updated_at DESC", args)]

    def set_status(self, contact_id: str, status: str) -> None:
        self.ensure_conversation(contact_id)
        with self._lock:
            self._db.execute("UPDATE conversations SET status=?, updated_at=? WHERE contact_id=?",
                             (status, time.time(), contact_id))
            self._db.commit()
        self.publish({"type": "conversation", "contact_id": contact_id, "status": status})

    def assign(self, contact_id: str, agent_id: str) -> None:
        """把会话改派给某个 AI 员工。"""
        self.ensure_conversation(contact_id)
        with self._lock:
            self._db.execute("UPDATE conversations SET agent_id=? WHERE contact_id=?", (agent_id, contact_id))
            self._db.commit()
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
            self.publish({"type": "conversation", "contact_id": cid, "agent_id": new_agent_id})
        return len(ids)

    def agent_load(self) -> dict[str | None, int]:
        """各员工负责的会话数。"""
        return {r[0]: r[1] for r in self._db.execute(
            "SELECT agent_id, COUNT(*) FROM conversations GROUP BY agent_id")}

    def mark_read(self, contact_id: str) -> None:
        with self._lock:
            self._db.execute("UPDATE conversations SET unread=0 WHERE contact_id=?", (contact_id,))
            self._db.commit()

    # ---- 消息 ----
    def add_message(self, contact_id: str, role: str, text: str = "", kind: str = "text",
                    meta: dict[str, Any] | None = None) -> dict:
        self.ensure_conversation(contact_id)
        now = time.time()
        with self._lock:
            cur = self._db.execute(
                "INSERT INTO messages(contact_id, role, kind, text, meta, created_at) VALUES (?,?,?,?,?,?)",
                (contact_id, role, kind, text, json.dumps(meta or {}, ensure_ascii=False), now))
            self._db.execute(
                "UPDATE conversations SET updated_at=?, unread=unread+? WHERE contact_id=?",
                (now, 1 if role == "customer" else 0, contact_id))
            self._db.commit()
            msg = self._row(self._db.execute("SELECT * FROM messages WHERE id=?", (cur.lastrowid,)).fetchone())
        self.publish({"type": "message", "message": msg})
        return msg

    def messages(self, contact_id: str, limit: int = 200, before_id: int | None = None) -> list[dict]:
        sql, args = "SELECT * FROM messages WHERE contact_id=?", [contact_id]
        if before_id:
            sql += " AND id<?"
            args.append(before_id)
        rows = self._db.execute(sql + " ORDER BY id DESC LIMIT ?", (*args, limit)).fetchall()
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
        rows = self._db.execute(sql + " ORDER BY id DESC LIMIT ?", (*args, limit)).fetchall()
        return [self._row(r) for r in rows]

    # ---- 转人工 ----
    def create_handoff(self, contact_id: str, reason: str, urgency: str = "normal") -> dict:
        with self._lock:
            cur = self._db.execute(
                "INSERT INTO handoffs(contact_id, reason, urgency, created_at) VALUES (?,?,?,?)",
                (contact_id, reason, urgency, time.time()))
            self._db.commit()
            row = dict(self._db.execute("SELECT * FROM handoffs WHERE id=?", (cur.lastrowid,)).fetchone())
        self.set_status(contact_id, "human")
        self.publish({"type": "handoff", "contact_id": contact_id, "handoff": row})
        return row

    def handoffs(self, status: str = "open") -> list[dict]:
        return [dict(r) for r in self._db.execute(
            "SELECT * FROM handoffs WHERE status=? ORDER BY id DESC", (status,))]

    def resolve_handoffs(self, contact_id: str) -> None:
        with self._lock:
            n = self._db.execute("UPDATE handoffs SET status='done', resolved_at=? WHERE contact_id=? AND status='open'",
                                 (time.time(), contact_id)).rowcount
            self._db.commit()
        if n:
            self.publish({"type": "handoff", "contact_id": contact_id, "resolved": True})

    @staticmethod
    def _row(row: sqlite3.Row) -> dict:
        d = dict(row)
        d["meta"] = json.loads(d.get("meta") or "{}")
        return d
