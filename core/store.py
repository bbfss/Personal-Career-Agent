"""会话与消息存储（SQLite，标准库）+ 进程内事件广播（供控制台 SSE 实时刷新）。

客户档案（字段、状态）以 workspace/clients/*.md 为准；这里只存会话层状态和消息。
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import sqlite3
import tempfile
import threading
import time
import uuid
from collections import deque
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterable

log = logging.getLogger(__name__)


class RevisionConflictError(RuntimeError):
    """乐观锁版本号冲突。"""


_NEEDS_FOLLOWUP = """(c.status='human'
    OR EXISTS (SELECT 1 FROM handoffs h WHERE h.contact_id=c.contact_id AND h.status='open')
    OR EXISTS (SELECT 1 FROM ai_drafts d WHERE d.contact_id=c.contact_id
               AND d.status='open' AND d.consumed_at IS NULL))"""

# Only knowledge and SOP changes still wait for a human; Playbook learning applies itself.
REVIEW_TARGETS = ("wiki_fact", "skill_sop")
REVIEW_TARGETS_SQL = "('wiki_fact','skill_sop')"

_FEED_GROUP = """CASE target WHEN 'wiki_fact' THEN 'knowledge' WHEN 'skill_sop' THEN 'skill'
                 END AS kind, NULL AS group_pid"""

SCHEMA = """
CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope TEXT NOT NULL, request_id TEXT NOT NULL, resource_id TEXT NOT NULL,
  version TEXT, created_at REAL NOT NULL, PRIMARY KEY(scope, request_id)
);
CREATE TABLE IF NOT EXISTS conversations (
  contact_id       TEXT PRIMARY KEY,           -- = workspace/clients/<id>.md 的 id
  channel          TEXT NOT NULL DEFAULT 'web',-- web / feishu / dingtalk / qq / wechat …
  channel_account_id TEXT NOT NULL DEFAULT '', -- 绑定的具体外部渠道账号 ID（空/web 表示本地网页会话）
  status           TEXT NOT NULL DEFAULT 'bot',-- bot（AI 自动）/ draft（实时草稿）/ human（人工）/ resolved
  unread           INTEGER NOT NULL DEFAULT 0,
  updated_at       REAL NOT NULL,
  agent_id           TEXT,                       -- 负责的 AI 员工（workspace/agents/<id>）；NULL = default 员工
  prompt_baselines   TEXT,                       -- JSON：{key: frozen_snapshot}，供静态头基线与增量更新复用
  compacted_summary  TEXT,                       -- 长会话锚定式滚动压缩摘要（供 messages[1] 注入）
  compacted_until_id INTEGER NOT NULL DEFAULT 0, -- 已纳入压缩摘要的最后一条消息 id
  source             TEXT NOT NULL DEFAULT 'live',
  import_batch_id    TEXT,
  display_name       TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS import_batches (
  id                 TEXT PRIMARY KEY,
  persona_id         TEXT NOT NULL,
  label              TEXT NOT NULL,
  staff_name         TEXT NOT NULL DEFAULT '',
  file_names         TEXT NOT NULL DEFAULT '[]',
  conversation_count INTEGER NOT NULL DEFAULT 0,
  message_count      INTEGER NOT NULL DEFAULT 0,
  reply_count        INTEGER NOT NULL DEFAULT 0,
  created_at         REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_import_batches_persona ON import_batches(persona_id, created_at DESC);
CREATE TABLE IF NOT EXISTS assistant_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT NOT NULL CHECK(role IN ('user','assistant')),
  text TEXT NOT NULL,
  refs TEXT NOT NULL,
  steps TEXT NOT NULL,
  created_at REAL NOT NULL,
  basis TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS system_alerts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id    TEXT NOT NULL,
  category    TEXT NOT NULL CHECK(category IN ('usage_gap','service_issue','tech_bug')),
  source      TEXT NOT NULL,
  summary     TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '',
  contact_id  TEXT,
  created_at  REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_system_alerts_created ON system_alerts(created_at DESC);
CREATE TABLE IF NOT EXISTS wiki_changes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  action      TEXT NOT NULL CHECK(action IN ('create','update','delete')),
  path        TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  actor       TEXT NOT NULL DEFAULT '本机',
  is_private  INTEGER NOT NULL DEFAULT 0,
  created_at  REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wiki_changes_created ON wiki_changes(created_at DESC);
CREATE TABLE IF NOT EXISTS wiki_ops (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id         TEXT NOT NULL UNIQUE,
  origin_device TEXT NOT NULL,
  origin_name   TEXT NOT NULL DEFAULT '',
  origin_seq    INTEGER NOT NULL,
  action        TEXT NOT NULL CHECK(action IN ('create','update','delete')),
  path          TEXT NOT NULL,
  title         TEXT NOT NULL DEFAULT '',
  content       TEXT,
  content_sha   TEXT NOT NULL DEFAULT '',
  parent_op_id  TEXT NOT NULL DEFAULT '',
  created_at    REAL NOT NULL,
  UNIQUE(origin_device, origin_seq)
);
CREATE INDEX IF NOT EXISTS idx_wiki_ops_path ON wiki_ops(path, id DESC);
CREATE INDEX IF NOT EXISTS idx_wiki_ops_created ON wiki_ops(created_at ASC, id ASC);
CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id  TEXT NOT NULL,
  role        TEXT NOT NULL,               -- customer / agent（AI）/ human（人工客服）/ system
  kind        TEXT NOT NULL DEFAULT 'text',-- text / file / location / event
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
CREATE INDEX IF NOT EXISTS idx_handoffs_open_contact ON handoffs(contact_id) WHERE status='open';
CREATE TABLE IF NOT EXISTS boss_customer_outcomes (
  contact_id TEXT PRIMARY KEY, outcome TEXT NOT NULL, handled_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_customer_outcomes_handled ON boss_customer_outcomes(handled_at DESC);
CREATE TABLE IF NOT EXISTS annotations (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id      TEXT NOT NULL,
  turn_key        TEXT NOT NULL,             -- meta.turn_id | legacy:<首条id> | draft:<draft_id>
  message_ids     TEXT NOT NULL,             -- JSON [int]：本轮气泡（draft_edit 时为人工发出的消息）
  source          TEXT NOT NULL,             -- selection | message | draft_edit
  edits           TEXT NOT NULL DEFAULT '[]',-- JSON：人工原始输入（可编辑，未脱敏）
  comment         TEXT NOT NULL DEFAULT '',  -- 整轮批注
  tool_feedback   TEXT NOT NULL DEFAULT '[]',-- JSON：对本轮工具调用的拒绝/标错反馈
  has_rewrite     INTEGER NOT NULL DEFAULT 0,
  dpo_eligible    INTEGER NOT NULL DEFAULT 0,
  ineligible_reason TEXT,                    -- no_rewrite | same_as_rejected | context_not_user_last | unsafe_text | turn_incomplete
  sample          TEXT NOT NULL,             -- JSON：脱敏冻结快照，每次编辑时重新生成
  sample_sha      TEXT NOT NULL,             -- sha(context+chosen)，导出去重用
  agent_id TEXT, persona_id TEXT, persona_version TEXT,
  provider TEXT, model TEXT, base_model TEXT, lora TEXT, prompt_sha TEXT,
  proposal_status    TEXT NOT NULL DEFAULT 'pending',
  proposal_run_id    INTEGER,
  attribution     TEXT,
  revision        INTEGER NOT NULL DEFAULT 1,
  created_at REAL NOT NULL, updated_at REAL NOT NULL, deleted_at REAL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_annotation_turn
  ON annotations(contact_id, turn_key) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_annotation_proposal ON annotations(persona_id, proposal_status);
CREATE TABLE IF NOT EXISTS ai_drafts (
  id TEXT PRIMARY KEY, contact_id TEXT NOT NULL, text TEXT NOT NULL,
  sample TEXT NOT NULL, last_customer_id INTEGER, meta TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'open',
  tool_trace TEXT NOT NULL DEFAULT '[]',
  pending_actions TEXT NOT NULL DEFAULT '[]',
  turn_id TEXT,
  parent_draft_id TEXT,
  root_draft_id TEXT,
  reject_reason TEXT NOT NULL DEFAULT '',
  rejected_action_ids TEXT NOT NULL DEFAULT '[]',
  attempt INTEGER NOT NULL DEFAULT 1,
  trajectory TEXT NOT NULL DEFAULT '[]',
  created_at REAL NOT NULL, updated_at REAL, consumed_at REAL
);
CREATE TABLE IF NOT EXISTS proposal_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  persona_id TEXT NOT NULL,
  base_version TEXT NOT NULL,
  status TEXT NOT NULL,      -- queued|attributing|merging|done|no_change|failed
  trigger TEXT NOT NULL,     -- manual | auto | nightly
  annotation_ids TEXT NOT NULL DEFAULT '[]',
  counts TEXT NOT NULL DEFAULT '{}',
  provider TEXT,
  model TEXT,
  error TEXT,
  items_snapshot TEXT,
  started_at REAL NOT NULL,
  finished_at REAL
);
CREATE INDEX IF NOT EXISTS idx_proposal_runs_persona ON proposal_runs(persona_id, id DESC);
CREATE TABLE IF NOT EXISTS observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    annotation_id INTEGER,
    contact_id TEXT NOT NULL,
    source_conv_key TEXT NOT NULL DEFAULT '',
    persona_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    quotes TEXT NOT NULL DEFAULT '[]',
    observed_at REAL NOT NULL,
    cluster_id TEXT,
    run_id INTEGER,
    created_at REAL NOT NULL,
    deleted_at REAL
);
CREATE INDEX IF NOT EXISTS idx_obs_persona_kind ON observations(persona_id, kind, cluster_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_obs_kind_cluster ON observations(kind, cluster_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_obs_contact ON observations(contact_id, kind) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS proposal_evidence (
    proposal_id INTEGER NOT NULL,
    observation_id INTEGER NOT NULL,
    PRIMARY KEY (proposal_id, observation_id)
);
CREATE INDEX IF NOT EXISTS idx_prop_evidence_obs ON proposal_evidence(observation_id);
CREATE TABLE IF NOT EXISTS proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL,
  persona_id TEXT NOT NULL,
  persona_version TEXT NOT NULL,
  category TEXT NOT NULL,    -- feedback | example
  target TEXT NOT NULL,      -- persona_style | playbook_rule | skill_sop | wiki_fact | example
  target_ref TEXT,
  title TEXT NOT NULL,
  rationale TEXT NOT NULL,
  base_sha TEXT,
  before_text TEXT,
  after_text TEXT,
  payload TEXT NOT NULL DEFAULT '{}',
  applied_patch TEXT,
  signature TEXT NOT NULL,
  sensitive INTEGER NOT NULL DEFAULT 0,
  source_annotation_ids TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open', -- open|accepted|reverted|rejected|stale
  decided_at REAL,
  decision_note TEXT,
  applied_ref TEXT,
  reverted_at REAL,
  revert_note TEXT,
  boss_notified INTEGER NOT NULL DEFAULT 0,
  boss_ack_at REAL,
  created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_proposals_persona ON proposals(persona_id, category, status, id DESC);
CREATE INDEX IF NOT EXISTS idx_proposals_run ON proposals(run_id, id ASC);
CREATE INDEX IF NOT EXISTS idx_proposals_sig ON proposals(persona_id, signature);
CREATE INDEX IF NOT EXISTS idx_proposals_feed_open ON proposals(status, boss_notified, target, persona_id);
CREATE INDEX IF NOT EXISTS idx_proposals_feed_decision
  ON proposals(boss_notified, COALESCE(reverted_at, decided_at)) WHERE status!='open';
CREATE INDEX IF NOT EXISTS idx_proposals_boss ON proposals(boss_notified, boss_ack_at, status);
CREATE TABLE IF NOT EXISTS channel_identities (
  account_id       TEXT NOT NULL,
  external_user_id TEXT NOT NULL,
  driver           TEXT NOT NULL,
  channel_type     TEXT NOT NULL,
  contact_id       TEXT NOT NULL,
  external_chat_id TEXT NOT NULL DEFAULT '',
  union_id         TEXT NOT NULL DEFAULT '',
  phone            TEXT NOT NULL DEFAULT '',
  sender_name      TEXT NOT NULL DEFAULT '',
  meta             TEXT NOT NULL DEFAULT '{}',
  created_at       REAL NOT NULL,
  updated_at       REAL NOT NULL,
  PRIMARY KEY (account_id, external_user_id)
);
CREATE INDEX IF NOT EXISTS idx_channel_identities_contact ON channel_identities(contact_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_channel_identities_union ON channel_identities(channel_type, union_id) WHERE union_id != '';
CREATE INDEX IF NOT EXISTS idx_channel_identities_phone ON channel_identities(phone) WHERE phone != '';
CREATE TABLE IF NOT EXISTS channel_inbound_events (
  account_id        TEXT NOT NULL,
  external_event_id TEXT NOT NULL,
  contact_id        TEXT NOT NULL,
  message_id        INTEGER,
  created_at        REAL NOT NULL,
  PRIMARY KEY (account_id, external_event_id)
);
"""


class Store:
    def __init__(self, path: str | Path | None = None, *, persona_merge_started_at=None):
        self.path = str(path or os.environ.get("PCA_DB", "data/console.db"))
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(self.path, check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._lock = threading.RLock()
        self.assistant_lock = threading.Lock()
        self._importing = False
        self.epoch = str(uuid.uuid4())
        self._seq = 0
        size = int(os.environ.get("PCA_EVENT_BUFFER_SIZE", "1000"))
        if size < 1:
            raise ValueError("PCA_EVENT_BUFFER_SIZE 必须大于 0")
        self._history = deque(maxlen=size)
        self._events_lock = threading.RLock()
        self._subscribers: list[Callable[[dict], None]] = []
        self._control_versions: dict[str, int] = {}
        self._state_versions: dict[str, int] = {}
        # 新会话按渠道分配 AI 员工：channel -> agent_id（由服务器注入；不注入时 agent_id 为 NULL）
        self.assigner: Callable[[str], str | None] | None = None
        with self._lock:
            self._persona_backup_ready = False
            if persona_merge_started_at is not None:
                self.backup_persona_history(persona_merge_started_at)
            self._rename_legacy_proposal_schema()
            self._db.executescript(SCHEMA)
            self._migrate()
            self._archive_legacy_learning()

    def _archive_legacy_learning(self):
        # One startup migration, never a recurring sweep of in-flight auto-applies.
        with self._db:
            self._db.execute("BEGIN IMMEDIATE")
            now = time.time()
            if self._db.execute(
                "INSERT OR IGNORE INTO schema_migrations(name, applied_at) VALUES (?, ?)",
                ("retire_legacy_learning_v1", now),
            ).rowcount:
                self._db.execute("""
                    UPDATE proposals SET status='stale', decided_at=?, decision_note='旧学习待审已归档'
                    WHERE status='open' AND target IN ('example','persona_style','playbook_rule')
                """, (now,))
                self._db.execute("""
                    UPDATE annotations SET proposal_status='expired'
                    WHERE proposal_status IN ('pending','leased') AND source IN ('message','selection')
                """)

    def backup_persona_history(self, update_started_at=None):
        if self.path == ":memory:" or self._persona_backup_ready:
            return
        path = Path(self.path)
        backup = path.with_name(path.name + ".pre-persona-merge.bak")
        if update_started_at is None or not backup.exists() or backup.stat().st_mtime < update_started_at:
            with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
                snapshot = Path(tmp) / "snapshot.db"
                dest = sqlite3.connect(snapshot)
                try:
                    self._db.backup(dest)
                finally:
                    dest.close()
                snapshot.chmod(path.stat().st_mode & 0o777)
                snapshot.replace(backup)
        self._persona_backup_ready = True

    def created_resource(self, scope, request_id):
        with self._lock:
            return self._db.execute("SELECT resource_id, version FROM idempotency_keys WHERE scope=? AND request_id=?",
                                    (scope, request_id)).fetchone()

    def record_created_resource(self, scope, request_id, resource_id, version=None):
        with self._lock, self._db:
            self._db.execute("INSERT OR REPLACE INTO idempotency_keys VALUES (?, ?, ?, ?, ?)",
                             (scope, request_id, resource_id, version, time.time()))

    def _rename_legacy_proposal_schema(self) -> None:
        """旧库里「Dreaming」时期的表名 / 列名改成「提议」命名（数据原样保留）；须在建表脚本之前执行。"""
        tables = {r[0] for r in self._db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        renames = [("dream_runs", "proposal_runs"), ("dream_proposals", "proposals")]
        for old_name, new_name in renames:
            if old_name in tables and new_name not in tables:
                self._db.execute(f"ALTER TABLE {old_name} RENAME TO {new_name}")
        if "annotations" in tables:
            cols = {r[1] for r in self._db.execute("PRAGMA table_info(annotations)")}
            for old_col, new_col in (("dream_status", "proposal_status"), ("dream_run_id", "proposal_run_id")):
                if old_col in cols and new_col not in cols:
                    self._db.execute(f"ALTER TABLE annotations RENAME COLUMN {old_col} TO {new_col}")
        for (idx,) in self._db.execute(
            "SELECT name FROM sqlite_master WHERE type='index' AND (name LIKE 'idx_dream%' OR name='idx_annotation_dream')"
        ).fetchall():
            self._db.execute(f"DROP INDEX IF EXISTS {idx}")
        self._db.commit()

    def _migrate(self) -> None:
        """旧库补列、事务化版本迁移（保持 PRAGMA user_version = 4）与启动自愈。"""
        self._db.execute("BEGIN IMMEDIATE")
        try:
            if "basis" not in {r["name"] for r in self._db.execute("PRAGMA table_info(assistant_messages)")}:
                self._db.execute("ALTER TABLE assistant_messages ADD COLUMN basis TEXT NOT NULL DEFAULT ''")
            cols = {r["name"] for r in self._db.execute("PRAGMA table_info(conversations)")}
            if "channel_account_id" not in cols:
                self._db.execute("ALTER TABLE conversations ADD COLUMN channel_account_id TEXT NOT NULL DEFAULT ''")
            if "agent_id" not in cols:
                self._db.execute("ALTER TABLE conversations ADD COLUMN agent_id TEXT")
            if "prompt_baselines" not in cols:
                self._db.execute("ALTER TABLE conversations ADD COLUMN prompt_baselines TEXT")
            if "compacted_summary" not in cols:
                self._db.execute("ALTER TABLE conversations ADD COLUMN compacted_summary TEXT")
            if "compacted_until_id" not in cols:
                self._db.execute("ALTER TABLE conversations ADD COLUMN compacted_until_id INTEGER NOT NULL DEFAULT 0")
            if "source" not in cols:
                self._db.execute("ALTER TABLE conversations ADD COLUMN source TEXT NOT NULL DEFAULT 'live'")
            if "import_batch_id" not in cols:
                self._db.execute("ALTER TABLE conversations ADD COLUMN import_batch_id TEXT")
            if "display_name" not in cols:
                self._db.execute("ALTER TABLE conversations ADD COLUMN display_name TEXT NOT NULL DEFAULT ''")
            self._db.execute(
                "CREATE INDEX IF NOT EXISTS idx_conversations_import_batch "
                "ON conversations(import_batch_id) WHERE import_batch_id IS NOT NULL"
            )

            ann_cols = {r["name"] for r in self._db.execute("PRAGMA table_info(annotations)")}
            if "tool_feedback" not in ann_cols:
                self._db.execute("ALTER TABLE annotations ADD COLUMN tool_feedback TEXT NOT NULL DEFAULT '[]'")

            proposal_run_cols = {r["name"] for r in self._db.execute("PRAGMA table_info(proposal_runs)")}
            if "items_snapshot" not in proposal_run_cols:
                self._db.execute("ALTER TABLE proposal_runs ADD COLUMN items_snapshot TEXT")

            if "kind" not in proposal_run_cols:
                self._db.execute("ALTER TABLE proposal_runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'correct'")
            for name, definition in (
                ("source_conv_key", "TEXT NOT NULL DEFAULT ''"),
                ("distilled_until_id", "INTEGER NOT NULL DEFAULT 0"),
            ):
                if name not in cols:
                    self._db.execute(f"ALTER TABLE conversations ADD COLUMN {name} {definition}")
            proposal_cols = {r["name"] for r in self._db.execute("PRAGMA table_info(proposals)")}
            for name, definition in (
                ("scope", "TEXT NOT NULL DEFAULT 'persona'"),
                ("source_persona_ids", "TEXT NOT NULL DEFAULT '[]'"),
                ("evidence", "TEXT NOT NULL DEFAULT '[]'"),
                ("flags", "TEXT NOT NULL DEFAULT '[]'"),
            ):
                if name not in proposal_cols:
                    self._db.execute(f"ALTER TABLE proposals ADD COLUMN {name} {definition}")
            self._db.execute(
                """UPDATE proposals SET scope='company',
                   source_persona_ids=CASE WHEN source_persona_ids='[]' THEN json_array(persona_id)
                                           ELSE source_persona_ids END
                   WHERE target IN ('wiki_fact', 'skill_sop')
                     AND (scope!='company' OR source_persona_ids='[]')"""
            )
            self._db.execute("CREATE INDEX IF NOT EXISTS idx_proposals_scope ON proposals(scope, status, id DESC)")

            draft_cols = {r["name"] for r in self._db.execute("PRAGMA table_info(ai_drafts)")}
            legacy_draft_status_added = "status" not in draft_cols
            if "status" not in draft_cols:
                self._db.execute("ALTER TABLE ai_drafts ADD COLUMN status TEXT NOT NULL DEFAULT 'open'")
            if "tool_trace" not in draft_cols:
                self._db.execute("ALTER TABLE ai_drafts ADD COLUMN tool_trace TEXT NOT NULL DEFAULT '[]'")
            if "pending_actions" not in draft_cols:
                self._db.execute("ALTER TABLE ai_drafts ADD COLUMN pending_actions TEXT NOT NULL DEFAULT '[]'")
            if "turn_id" not in draft_cols:
                self._db.execute("ALTER TABLE ai_drafts ADD COLUMN turn_id TEXT")
            if "updated_at" not in draft_cols:
                self._db.execute("ALTER TABLE ai_drafts ADD COLUMN updated_at REAL")
            if "parent_draft_id" not in draft_cols:
                self._db.execute("ALTER TABLE ai_drafts ADD COLUMN parent_draft_id TEXT")
            if "root_draft_id" not in draft_cols:
                self._db.execute("ALTER TABLE ai_drafts ADD COLUMN root_draft_id TEXT")
            if "reject_reason" not in draft_cols:
                self._db.execute("ALTER TABLE ai_drafts ADD COLUMN reject_reason TEXT NOT NULL DEFAULT ''")
            if "rejected_action_ids" not in draft_cols:
                self._db.execute("ALTER TABLE ai_drafts ADD COLUMN rejected_action_ids TEXT NOT NULL DEFAULT '[]'")
            if "attempt" not in draft_cols:
                self._db.execute("ALTER TABLE ai_drafts ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1")
            if "trajectory" not in draft_cols:
                self._db.execute("ALTER TABLE ai_drafts ADD COLUMN trajectory TEXT NOT NULL DEFAULT '[]'")
            if legacy_draft_status_added:
                self._db.execute(
                    "UPDATE ai_drafts SET status=CASE WHEN consumed_at IS NOT NULL THEN 'sent' ELSE 'open' END, "
                    "updated_at=COALESCE(updated_at, consumed_at, created_at)"
                )
            self._db.execute(
                "CREATE INDEX IF NOT EXISTS idx_ai_drafts_contact_status ON ai_drafts(contact_id, status, created_at DESC)"
            )

            ver = int(self._db.execute("PRAGMA user_version").fetchone()[0] or 0)
            if ver < 1:
                cur = self._db.execute(
                    "DELETE FROM messages WHERE kind='note' OR (kind='event' AND json_extract(meta, '$.event')='note')"
                )
                if cur.rowcount:
                    log.info("迁移清理旧内部备注消息 %d 条", cur.rowcount)
                self._db.execute("PRAGMA user_version = 1")
                ver = 1
            if ver < 2:
                self._db.execute("PRAGMA user_version = 2")
                ver = 2
            if ver < 3:
                self._db.execute("PRAGMA user_version = 3")
                ver = 3
            if ver < 4:
                self._db.execute(
                    "UPDATE ai_drafts SET status=CASE WHEN consumed_at IS NOT NULL THEN 'sent' ELSE 'open' END, "
                    "updated_at=COALESCE(updated_at, consumed_at, created_at) WHERE updated_at IS NULL"
                )
                self._db.execute("PRAGMA user_version = 4")
                ver = 4
            if ver < 5:
                self._db.execute("PRAGMA user_version = 5")

            # 启动自愈：修复已消费仍标 open 或进程崩溃遗留 sending 的草稿
            self._db.execute(
                "UPDATE ai_drafts SET status='sent', updated_at=COALESCE(updated_at, consumed_at, created_at) "
                "WHERE consumed_at IS NOT NULL AND status='open'"
            )
            self._db.execute(
                "UPDATE ai_drafts SET status='open' WHERE consumed_at IS NULL AND status='sending'"
            )
            self._db.commit()
        except BaseException:
            self._db.rollback()
            raise

    # ---- 事件 ----
    def subscribe(self, fn: Callable[[dict], None]) -> Callable[[], None]:
        with self._events_lock:
            self._subscribers.append(fn)

        def unsubscribe():
            with self._events_lock:
                self._subscribers.remove(fn)
        return unsubscribe

    def event_cursor(self) -> str:
        with self._events_lock:
            return f"{self.epoch}:{self._seq}"

    def events_since(self, cursor: str) -> list[dict]:
        epoch, _, raw_seq = cursor.partition(":")
        try:
            seq = int(raw_seq)
        except ValueError:
            seq = -1
        with self._events_lock:
            if epoch != self.epoch or not self._seq - len(self._history) <= seq <= self._seq:
                return [{"type": "resync", "epoch": self.epoch, "seq": self._seq}]
            if seq == self._seq:
                return []
            return [e for e in self._history if e["seq"] > seq]

    def publish(self, event: dict) -> None:
        with self._events_lock:
            self._seq += 1
            event = {**event, "seq": self._seq, "epoch": self.epoch}
            self._history.append(event)
            for fn in list(self._subscribers):
                try:
                    fn(event)
                except Exception:
                    log.exception("事件订阅者回调失败")

    # ---- 会话 ----
    def _assign_for(self, channel: str, channel_account_id: str = "") -> str | None:
        if not self.assigner:
            return None
        try:
            return self.assigner(channel, channel_account_id)  # type: ignore[misc]
        except TypeError:
            return self.assigner(channel)

    def ensure_conversation(
        self,
        contact_id: str,
        channel: str = "web",
        *,
        channel_account_id: str = "",
        status: str | None = None,
    ) -> dict:
        conv = self.conversation(contact_id)
        if conv:
            return conv
        with self._lock:
            agent_id = self._assign_for(channel, channel_account_id)
            init_status = status if status in ("bot", "draft", "human", "resolved") else "bot"
            self._db.execute(
                "INSERT OR IGNORE INTO conversations(contact_id, channel, channel_account_id, status, updated_at, agent_id) "
                "VALUES (?,?,?,?,?,?)",
                (contact_id, channel, channel_account_id or "", init_status, time.time(), agent_id),
            )
            self._db.commit()
        return self.conversation(contact_id)

    def update_conversation_route(self, contact_id: str, *, channel: str, account_id: str) -> dict | None:
        """跨渠道共享会话收到新渠道/账号消息时，切换当前活跃回复路由并广播更新。"""
        with self._lock:
            conv = self.conversation(contact_id)
            if conv is None:
                return self.ensure_conversation(contact_id, channel=channel, channel_account_id=account_id)
            if conv["channel"] == channel and (conv.get("channel_account_id") or "") == (account_id or ""):
                return conv
            self._db.execute(
                "UPDATE conversations SET channel=?, channel_account_id=? WHERE contact_id=?",
                (channel, account_id or "", contact_id),
            )
            self._db.commit()
            self.publish({
                "type": "conversation",
                "contact_id": contact_id,
                "channel": channel,
                "channel_account_id": account_id or "",
            })
            return self.conversation(contact_id)

    def conversation(self, contact_id: str) -> dict | None:
        with self._lock:
            row = self._db.execute("SELECT * FROM conversations WHERE contact_id=?", (contact_id,)).fetchone()
        return dict(row) if row else None

    def conversations(self, status: str | None = None, *, source: str | None = "live") -> list[dict]:
        """会话列表，附最后一条消息，按更新时间倒序。"""
        sql = ("SELECT c.contact_id, c.channel, c.channel_account_id, c.status, c.unread, c.agent_id, "
               "c.source, c.import_batch_id, c.display_name, "
               "COALESCE(m.created_at, c.updated_at) AS updated_at, "
               "m.text AS last_text, m.role AS last_role, m.kind AS last_kind FROM conversations c "
               "LEFT JOIN messages m ON m.id = (SELECT MAX(id) FROM messages "
               "WHERE contact_id=c.contact_id AND kind != 'event')")
        filters, args = [], []
        if status:
            filters.append("c.status=?")
            args.append(status)
        if source is not None:
            filters.append("c.source=?")
            args.append(source)
        if filters:
            sql += " WHERE " + " AND ".join(filters)
        with self._lock:
            return [dict(r) for r in self._db.execute(sql + " ORDER BY updated_at DESC", args)]

    # ---- 历史导入 ----
    @contextmanager
    def import_transaction(self):
        """整批提交，避免提议任务读取尚未导完的标注。"""
        with self._lock, self._db:
            self._db.execute("BEGIN IMMEDIATE")
            self._importing = True
            try:
                yield
            finally:
                self._importing = False

    def _commit_unless_importing(self) -> None:
        if not self._importing:
            self._db.commit()

    def create_import_batch(self, batch_id: str, persona_id: str, label: str, *,
                            staff_name: str, file_names: list[str]) -> None:
        with self._lock:
            self._db.execute(
                """INSERT INTO import_batches(id, persona_id, label, staff_name, file_names, created_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (batch_id, persona_id, label, staff_name, json.dumps(file_names, ensure_ascii=False), time.time()),
            )
            self._commit_unless_importing()

    def update_import_batch_counts(self, batch_id: str, conversation_count: int,
                                   message_count: int, reply_count: int) -> None:
        with self._lock:
            self._db.execute(
                "UPDATE import_batches SET conversation_count=?, message_count=?, reply_count=? WHERE id=?",
                (conversation_count, message_count, reply_count, batch_id),
            )
            self._commit_unless_importing()

    def create_imported_conversation(self, contact_id: str, *, batch_id: str,
                                     display_name: str, created_at: float, source_conv_key: str = '') -> None:
        with self._lock:
            self._db.execute(
                """INSERT INTO conversations(contact_id, channel, status, unread, agent_id,
                                             source, import_batch_id, display_name, updated_at, source_conv_key)
                   VALUES (?, 'import', 'resolved', 0, NULL, 'import', ?, ?, ?, ?)""",
                (contact_id, batch_id, display_name, created_at, source_conv_key),
            )
            self._commit_unless_importing()

    def _import_batches(self, *, persona_id: str | None, batch_id: str | None = None) -> list[dict]:
        filters, args = [], []
        for field, value in (("persona_id", persona_id), ("id", batch_id)):
            if value is not None:
                filters.append(f"b.{field}=?")
                args.append(value)
        where = "WHERE " + " AND ".join(filters) if filters else ""
        with self._lock:
            rows = self._db.execute(
                f"""SELECT b.*, COUNT(a.id) AS live_reply_count,
                          COUNT(CASE WHEN a.proposal_status='pending' THEN 1 END) AS pending_count,
                          COUNT(CASE WHEN a.proposal_status='proposed' THEN 1 END) AS proposed_count,
                          COUNT(CASE WHEN a.proposal_status NOT IN ('pending','leased','proposed')
                                     THEN 1 END) AS processed_count
                   FROM import_batches b
                   LEFT JOIN conversations c ON c.import_batch_id=b.id AND c.source='import'
                   LEFT JOIN annotations a ON a.contact_id=c.contact_id AND a.source='human_reply'
                                          AND a.deleted_at IS NULL
                   {where}
                   GROUP BY b.id ORDER BY b.created_at DESC, b.id DESC""",
                args,
            ).fetchall()
            running = bool(rows) and self.has_active_proposal_run(rows[0]["persona_id"])
            batches = []
            for row in rows:
                batch = dict(row)
                batch["file_names"] = json.loads(batch["file_names"])
                batch["reply_count"] = batch.pop("live_reply_count")
                batch["running"] = running
                batches.append(batch)
            return batches

    def get_import_batch(self, batch_id: str, persona_id: str | None = None) -> dict | None:
        batches = self._import_batches(persona_id=persona_id, batch_id=batch_id)
        return batches[0] if batches else None

    def list_import_batches(self, persona_id: str) -> list[dict]:
        return self._import_batches(persona_id=persona_id)

    def import_batch_conversations(self, batch_id: str) -> list[dict]:
        with self._lock:
            return [dict(row) for row in self._db.execute(
                "SELECT * FROM conversations WHERE import_batch_id=? AND source='import' ORDER BY rowid",
                (batch_id,),
            )]

    def delete_import_batch(self, batch_id: str, *, persona_id: str | None = None) -> dict | None:
        with self._lock, self._db:
            self._db.execute("BEGIN IMMEDIATE")
            if self.get_import_batch(batch_id, persona_id) is None:
                return None
            contacts = "SELECT contact_id FROM conversations WHERE import_batch_id=? AND source='import'"
            deleted = self._db.execute(
                f"""DELETE FROM annotations WHERE contact_id IN ({contacts})
                    AND proposal_status='pending' AND proposal_run_id IS NULL""",
                (batch_id,),
            ).rowcount
            kept = self._db.execute(
                f"SELECT COUNT(*) FROM annotations WHERE contact_id IN ({contacts})", (batch_id,)
            ).fetchone()[0]
            self._db.execute(
                f"""DELETE FROM observations WHERE contact_id IN ({contacts})
                    AND NOT EXISTS (SELECT 1 FROM proposal_evidence WHERE observation_id=observations.id)""",
                (batch_id,),
            )
            self._db.execute(f"DELETE FROM messages WHERE contact_id IN ({contacts})", (batch_id,))
            conversations = self._db.execute(
                "DELETE FROM conversations WHERE import_batch_id=? AND source='import'", (batch_id,)
            ).rowcount
            self._db.execute("DELETE FROM import_batches WHERE id=?", (batch_id,))
            return {"id": batch_id, "deleted_conversations": conversations,
                    "deleted_pending_annotations": deleted, "kept_annotations": kept}

    def turn_version(self, contact_id: str) -> int:
        with self._lock:
            return self._control_versions.get(contact_id, 0)

    def control_version(self, contact_id: str) -> int:
        """会话控制态版本号（仅随状态切换、改派、转人工、删除变化；不随骑手新消息变化）。"""
        with self._lock:
            return self._state_versions.get(contact_id, 0)

    def _invalidate_turn(self, contact_id: str, *, control: bool = True) -> None:
        self._control_versions[contact_id] = self.turn_version(contact_id) + 1
        if control:
            self._state_versions[contact_id] = self.control_version(contact_id) + 1

    def delete_contact(self, contact_id: str) -> None:
        # 保留已脱敏冻结的 annotations 样本供 DPO 与 提议溯源，仅清理未使用的临时 ai_drafts
        with self._lock, self._db:
            self._invalidate_turn(contact_id)
            self._db.execute("DELETE FROM channel_identities WHERE contact_id=?", (contact_id,))
            self._db.execute("DELETE FROM channel_inbound_events WHERE contact_id=?", (contact_id,))
            self._db.execute("DELETE FROM handoffs WHERE contact_id=?", (contact_id,))
            self._db.execute("DELETE FROM messages WHERE contact_id=?", (contact_id,))
            self._db.execute("DELETE FROM ai_drafts WHERE contact_id=? AND consumed_at IS NULL", (contact_id,))
            self._db.execute("DELETE FROM boss_customer_outcomes WHERE contact_id=?", (contact_id,))
            self._db.execute("DELETE FROM conversations WHERE contact_id=?", (contact_id,))

    # ---- 多渠道身份映射（同一骑手跨渠道/多账号共享会话）与入站幂等去重 ----

    @staticmethod
    def normalize_phone(phone: str | None) -> str:
        """标准化手机号供跨渠道强匹配；含掩码星号或位数不足的号返回空串，绝不做模糊误合并。"""
        raw = str(phone or "").strip()
        if not raw or "*" in raw:
            return ""
        digits = "".join(ch for ch in raw if ch.isdigit())
        if len(digits) == 13 and digits.startswith("861"):
            digits = digits[2:]
        return digits if len(digits) >= 7 else ""

    @staticmethod
    def _identity_row(row: sqlite3.Row | None) -> dict[str, Any] | None:
        if row is None:
            return None
        d = dict(row)
        try:
            d["meta"] = json.loads(d.get("meta") or "{}")
        except ValueError:
            d["meta"] = {}
        return d

    def resolve_identity(
        self,
        account_id: str,
        external_user_id: str,
        *,
        channel_type: str = "",
        union_id: str = "",
        phone: str = "",
    ) -> str | None:
        """按 (account_id, external_user_id) → 手机号 → 同平台 union_id 解析共享骑手 contact_id。"""
        with self._lock:
            row = self._db.execute(
                "SELECT contact_id FROM channel_identities WHERE account_id=? AND external_user_id=?",
                (account_id, external_user_id),
            ).fetchone()
            if row:
                return str(row["contact_id"])
            norm_phone = self.normalize_phone(phone)
            if norm_phone:
                row = self._db.execute(
                    "SELECT contact_id FROM channel_identities WHERE phone=? ORDER BY updated_at DESC LIMIT 1",
                    (norm_phone,),
                ).fetchone()
                if row:
                    return str(row["contact_id"])
            clean_union = str(union_id or "").strip()
            clean_type = str(channel_type or "").strip()
            if clean_union and clean_type:
                row = self._db.execute(
                    "SELECT contact_id FROM channel_identities WHERE channel_type=? AND union_id=? "
                    "ORDER BY updated_at DESC LIMIT 1",
                    (clean_type, clean_union),
                ).fetchone()
                if row:
                    return str(row["contact_id"])
        return None

    def upsert_channel_identity(
        self,
        account_id: str,
        external_user_id: str,
        *,
        driver: str,
        channel_type: str,
        contact_id: str,
        external_chat_id: str = "",
        union_id: str = "",
        phone: str = "",
        sender_name: str = "",
        meta: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        now = time.time()
        norm_phone = self.normalize_phone(phone)
        clean_union = str(union_id or "").strip()
        chat_id = str(external_chat_id or external_user_id).strip()
        with self._lock:
            existing = self._db.execute(
                "SELECT * FROM channel_identities WHERE account_id=? AND external_user_id=?",
                (account_id, external_user_id),
            ).fetchone()
            merged_meta: dict[str, Any] = {}
            if existing is not None:
                try:
                    merged_meta = json.loads(existing["meta"] or "{}")
                except ValueError:
                    merged_meta = {}
                if not norm_phone:
                    norm_phone = str(existing["phone"] or "")
                if not clean_union:
                    clean_union = str(existing["union_id"] or "")
                if not sender_name:
                    sender_name = str(existing["sender_name"] or "")
                created_at = float(existing["created_at"])
            else:
                created_at = now
            if meta:
                merged_meta.update(meta)
            self._db.execute(
                """
                INSERT INTO channel_identities(
                  account_id, external_user_id, driver, channel_type, contact_id,
                  external_chat_id, union_id, phone, sender_name, meta, created_at, updated_at
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(account_id, external_user_id) DO UPDATE SET
                  driver=excluded.driver,
                  channel_type=excluded.channel_type,
                  contact_id=excluded.contact_id,
                  external_chat_id=excluded.external_chat_id,
                  union_id=excluded.union_id,
                  phone=excluded.phone,
                  sender_name=excluded.sender_name,
                  meta=excluded.meta,
                  updated_at=excluded.updated_at
                """,
                (
                    account_id,
                    external_user_id,
                    driver,
                    channel_type,
                    contact_id,
                    chat_id,
                    clean_union,
                    norm_phone,
                    str(sender_name or ""),
                    json.dumps(merged_meta, ensure_ascii=False),
                    created_at,
                    now,
                ),
            )
            self._db.commit()
            row = self._db.execute(
                "SELECT * FROM channel_identities WHERE account_id=? AND external_user_id=?",
                (account_id, external_user_id),
            ).fetchone()
        return self._identity_row(row) or {}

    def identities_for_contact(self, contact_id: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM channel_identities WHERE contact_id=? ORDER BY updated_at DESC",
                (contact_id,),
            ).fetchall()
        return [r for r in (self._identity_row(row) for row in rows) if r is not None]

    def channel_identity_for_contact(self, account_id: str, contact_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM channel_identities WHERE account_id=? AND contact_id=? ORDER BY updated_at DESC LIMIT 1",
                (account_id, contact_id),
            ).fetchone()
        return self._identity_row(row)

    def rebind_identity(self, account_id: str, external_user_id: str, target_contact_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM channel_identities WHERE account_id=? AND external_user_id=?",
                (account_id, external_user_id),
            ).fetchone()
            if row is None:
                return None
            self._db.execute(
                "UPDATE channel_identities SET contact_id=?, updated_at=? WHERE account_id=? AND external_user_id=?",
                (target_contact_id, time.time(), account_id, external_user_id),
            )
            self._db.commit()
            updated = self._db.execute(
                "SELECT * FROM channel_identities WHERE account_id=? AND external_user_id=?",
                (account_id, external_user_id),
            ).fetchone()
        return self._identity_row(updated)

    def merge_contact_into(self, source_contact_id: str, target_contact_id: str) -> dict[str, int]:
        """将 source_contact_id 的消息、渠道身份与转人工合并进 target_contact_id，实现人工合会话。"""
        if source_contact_id == target_contact_id:
            return {"identities": 0, "messages": 0, "handoffs": 0}
        with self._lock, self._db:
            self._invalidate_turn(source_contact_id)
            self._invalidate_turn(target_contact_id)
            src_conv = self.conversation(source_contact_id)
            c_id = self._db.execute(
                "UPDATE channel_identities SET contact_id=?, updated_at=? WHERE contact_id=?",
                (target_contact_id, time.time(), source_contact_id),
            ).rowcount
            self._db.execute(
                "UPDATE channel_inbound_events SET contact_id=? WHERE contact_id=?",
                (target_contact_id, source_contact_id),
            )
            c_msg = self._db.execute(
                "UPDATE messages SET contact_id=? WHERE contact_id=?",
                (target_contact_id, source_contact_id),
            ).rowcount
            c_ho = self._db.execute(
                "UPDATE handoffs SET contact_id=? WHERE contact_id=?",
                (target_contact_id, source_contact_id),
            ).rowcount
            self._db.execute(
                "DELETE FROM ai_drafts WHERE contact_id=? AND consumed_at IS NULL",
                (source_contact_id,),
            )
            self._db.execute("DELETE FROM boss_customer_outcomes WHERE contact_id=?", (source_contact_id,))
            self._db.execute("DELETE FROM conversations WHERE contact_id=?", (source_contact_id,))
            if src_conv:
                self._db.execute(
                    "UPDATE conversations SET unread=unread+?, updated_at=MAX(updated_at, ?) WHERE contact_id=?",
                    (int(src_conv.get("unread") or 0), float(src_conv.get("updated_at") or 0), target_contact_id),
                )
        self.publish({"type": "contact", "contact_id": source_contact_id, "deleted": True})
        self.publish({"type": "contact", "contact_id": target_contact_id})
        return {"identities": c_id, "messages": c_msg, "handoffs": c_ho}

    def claim_inbound_event(self, account_id: str, external_event_id: str, contact_id: str = "") -> bool:
        """按 (account_id, external_event_id) 原子去重；首次返回 True，重复推送返回 False。"""
        eid = str(external_event_id or "").strip()
        if not eid:
            return True
        with self._lock:
            cur = self._db.execute(
                "INSERT OR IGNORE INTO channel_inbound_events(account_id, external_event_id, contact_id, created_at) "
                "VALUES (?,?,?,?)",
                (account_id, eid, contact_id, time.time()),
            )
            self._db.commit()
            return cur.rowcount == 1

    def release_inbound_event(self, account_id: str, external_event_id: str) -> None:
        with self._lock:
            self._db.execute("DELETE FROM channel_inbound_events WHERE account_id=? AND external_event_id=?",
                             (account_id, str(external_event_id or "").strip()))
            self._db.commit()

    def update_inbound_event(self, account_id: str, external_event_id: str, contact_id: str, message_id: int | None) -> None:
        eid = str(external_event_id or "").strip()
        if not eid:
            return
        with self._lock:
            self._db.execute(
                "UPDATE channel_inbound_events SET contact_id=?, message_id=? WHERE account_id=? AND external_event_id=?",
                (contact_id, message_id, account_id, eid),
            )
            self._db.commit()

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
                "SELECT created_at FROM messages WHERE contact_id=? ORDER BY id LIMIT 1",
                (contact_id,)).fetchone()
            last_ai = self._db.execute(
                "SELECT meta FROM messages WHERE contact_id=? AND role='agent' ORDER BY id DESC LIMIT 1",
                (contact_id,)).fetchone()
        meta = json.loads(last_ai[0]) if last_ai else {}
        model = {key: meta[key] for key in ("agent_id", "provider", "model", "lora") if meta.get(key)}
        return first[0] if first else None, model or None

    def _record_customer_outcome(self, contact_id: str, outcome: str, now: float) -> None:
        self._db.execute(
            "INSERT OR REPLACE INTO boss_customer_outcomes(contact_id, outcome, handled_at) VALUES (?,?,?)",
            (contact_id, outcome, now),
        )

    def set_status(self, contact_id: str, status: str, *, close_handoffs: bool = False,
                   clear_drafts: bool = False) -> None:
        self.ensure_conversation(contact_id)
        with self._lock:
            with self._db:
                if status in ("bot", "draft", "resolved"):
                    outcome = "resolved" if status == "resolved" else "ai"
                    self._db.execute(f"""
                        INSERT OR REPLACE INTO boss_customer_outcomes(contact_id, outcome, handled_at)
                        SELECT contact_id, ?, ? FROM conversations c WHERE contact_id=? AND {_NEEDS_FOLLOWUP}
                    """, (outcome, time.time(), contact_id))
                self._db.execute("UPDATE conversations SET status=? WHERE contact_id=?", (status, contact_id))
                closed = self._close_handoffs(contact_id) if close_handoffs else 0
                cleared = self._supersede_open_drafts(contact_id) if clear_drafts else []
            self._invalidate_turn(contact_id)
            self.publish({"type": "conversation", "contact_id": contact_id, "status": status})
            if closed:
                self.publish({"type": "handoff", "contact_id": contact_id, "resolved": True})
            for draft_id in cleared:
                self.publish({"type": "draft", "contact_id": contact_id, "draft": None, "cleared_id": draft_id})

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
        cond = "source='live' AND " + ("agent_id IS NULL" if old_agent_id is None else "agent_id=?")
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
                "SELECT agent_id, COUNT(*) FROM conversations WHERE source='live' GROUP BY agent_id")}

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
                    meta: dict[str, Any] | None = None, *, turn_version: int | None = None,
                    created_at: float | None = None, publish: bool = True) -> dict:
        with self._lock:
            if turn_version is not None and self.turn_version(contact_id) != turn_version:
                return {}
            conv = self.ensure_conversation(contact_id)
            now = time.time() if created_at is None else created_at
            live_customer = role == "customer" and conv["source"] == "live" and kind != "event"
            cur = self._db.execute(
                "INSERT INTO messages(contact_id, role, kind, text, meta, created_at) VALUES (?,?,?,?,?,?)",
                (contact_id, role, kind, text, json.dumps(meta or {}, ensure_ascii=False), now))
            if kind != "event":
                self._db.execute(
                    "UPDATE conversations SET updated_at=?, unread=unread+? WHERE contact_id=?",
                    (now, int(live_customer and publish), contact_id))
            self._commit_unless_importing()
            if live_customer:
                self._invalidate_turn(contact_id, control=False)
            msg = self._row(self._db.execute("SELECT * FROM messages WHERE id=?", (cur.lastrowid,)).fetchone())
            if publish:
                self.publish({"type": "message", "message": msg, "unread": self.conversation(contact_id)["unread"]})
        return msg

    def assistant_messages(self, limit=50, before=None, with_basis=False):
        sql = "SELECT * FROM assistant_messages"
        args = []
        if before is not None:
            sql += " WHERE id < ?"
            args.append(before)
        with self._lock:
            rows = self._db.execute(sql + " ORDER BY id DESC LIMIT ?", (*args, limit)).fetchall()
        return [{**{k: r[k] for k in ("id", "role", "text", "created_at")}, "refs": json.loads(r["refs"]),
                 "steps": json.loads(r["steps"]), **({"basis": r["basis"]} if with_basis else {})} for r in reversed(rows)]

    def add_assistant_message(self, role, text, refs=None, steps=None, basis=""):
        """basis：回答时 AI 不可读的字段和文档，权限收紧后据此不再把这条回答交给模型"""
        now = time.time()
        with self._lock, self._db:
            cur = self._db.execute(
                "INSERT INTO assistant_messages(role,text,refs,steps,created_at,basis) VALUES (?,?,?,?,?,?)",
                (role, text, json.dumps(refs or []), json.dumps(steps or []), now, basis))
        return dict(id=cur.lastrowid, role=role, text=text, refs=refs or [], steps=steps or [], created_at=now)

    def delete_assistant_message(self, mid):
        with self._lock, self._db:
            self._db.execute("DELETE FROM assistant_messages WHERE id=?", (mid,))

    def clear_assistant_messages(self):
        """正在回答时不清空，返回 False；回答完再清"""
        if not self.assistant_lock.acquire(blocking=False):
            return False
        try:
            with self._lock, self._db:
                self._db.execute("DELETE FROM assistant_messages")
            return True
        finally:
            self.assistant_lock.release()

    def add_system_alert(
        self,
        category: str,
        source: str,
        summary: str,
        *,
        detail: str = "",
        contact_id: str | None = None,
        publish: bool = True,
    ) -> dict[str, Any]:
        """记录一条供老板助理消化翻译的系统诊断或知识缺口事件（保留最近 500 条）。"""
        if category not in ("usage_gap", "service_issue", "tech_bug"):
            raise ValueError(f"非法告警分类：{category}")
        prefix = {"usage_gap": "gap", "service_issue": "svc", "tech_bug": "err"}[category]
        event_id = f"{prefix}-{uuid.uuid4().hex[:6]}"
        now = time.time()
        clean_source = str(source or "system").strip()[:64] or "system"
        clean_summary = str(summary or "").strip()[:300]
        clean_detail = str(detail or "").strip()[:600]
        cid = str(contact_id).strip() if contact_id else None
        with self._lock, self._db:
            cur = self._db.execute(
                "INSERT INTO system_alerts(event_id,category,source,summary,detail,contact_id,created_at) "
                "VALUES (?,?,?,?,?,?,?)",
                (event_id, category, clean_source, clean_summary, clean_detail, cid, now),
            )
            self._db.execute(
                "DELETE FROM system_alerts WHERE id NOT IN "
                "(SELECT id FROM system_alerts ORDER BY id DESC LIMIT 500)"
            )
            aid = cur.lastrowid
        item = {
            "id": aid,
            "event_id": event_id,
            "category": category,
            "source": clean_source,
            "summary": clean_summary,
            "detail": clean_detail,
            "contact_id": cid,
            "created_at": now,
        }
        if publish:
            self.publish({"type": "system_alert", "event_id": event_id, "category": category, "source": clean_source})
        return item

    def list_system_alerts(
        self,
        *,
        limit: int = 50,
        category: str | None = None,
        since_hours: float | None = None,
    ) -> list[dict[str, Any]]:
        """按时间倒序读取系统告警与资料缺口事件。"""
        cap = max(1, min(100, int(limit or 50)))
        clauses: list[str] = []
        args: list[Any] = []
        if category:
            clauses.append("category=?")
            args.append(str(category).strip())
        if since_hours is not None and since_hours > 0:
            clauses.append("created_at>=?")
            args.append(time.time() - float(since_hours) * 3600.0)
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        with self._lock:
            rows = self._db.execute(
                f"SELECT * FROM system_alerts{where} ORDER BY id DESC LIMIT ?",
                (*args, cap),
            ).fetchall()
        return [
            {k: r[k] for k in ("id", "event_id", "category", "source", "summary", "detail", "contact_id", "created_at")}
            for r in rows
        ]

    def add_wiki_change(
        self,
        action: str,
        path: str,
        *,
        title: str = "",
        actor: str = "本机",
        is_private: bool = False,
    ) -> dict[str, Any]:
        """记录知识库文档的新增、修改或删除动态（保留最近 500 条）。"""
        if action not in ("create", "update", "delete"):
            raise ValueError(f"非法知识库变更类型：{action}")
        now = time.time()
        clean_path = str(path or "").strip()[:300]
        clean_title = str(title or "").strip()[:200]
        clean_actor = str(actor or "本机").strip()[:80] or "本机"
        priv = 1 if is_private else 0
        with self._lock, self._db:
            cur = self._db.execute(
                "INSERT INTO wiki_changes(action,path,title,actor,is_private,created_at) VALUES (?,?,?,?,?,?)",
                (action, clean_path, clean_title, clean_actor, priv, now),
            )
            self._db.execute(
                "DELETE FROM wiki_changes WHERE id NOT IN "
                "(SELECT id FROM wiki_changes ORDER BY id DESC LIMIT 500)"
            )
            cid = cur.lastrowid
        return {
            "id": cid,
            "action": action,
            "path": clean_path,
            "title": clean_title,
            "actor": clean_actor,
            "is_private": bool(priv),
            "created_at": now,
        }

    def list_wiki_changes(
        self,
        *,
        limit: int = 30,
        include_private: bool = False,
    ) -> list[dict[str, Any]]:
        """按时间倒序读取知识库变更动态；默认隐藏仅内部文档记录。"""
        cap = max(1, min(100, int(limit or 30)))
        where = "" if include_private else " WHERE is_private=0"
        with self._lock:
            rows = self._db.execute(
                f"SELECT * FROM wiki_changes{where} ORDER BY id DESC LIMIT ?",
                (cap,),
            ).fetchall()
        return [
            {
                "id": r["id"],
                "action": r["action"],
                "path": r["path"],
                "title": r["title"],
                "actor": r["actor"],
                "is_private": bool(r["is_private"]),
                "created_at": r["created_at"],
            }
            for r in rows
        ]

    @staticmethod
    def _row_wiki_op(r: sqlite3.Row) -> dict[str, Any]:
        return {
            "op_id": r["op_id"],
            "origin_device": r["origin_device"],
            "origin_name": r["origin_name"],
            "origin_seq": r["origin_seq"],
            "action": r["action"],
            "path": r["path"],
            "title": r["title"],
            "content": r["content"],
            "content_sha": r["content_sha"],
            "parent_op_id": r["parent_op_id"],
            "created_at": r["created_at"],
        }

    def has_wiki_op(self, op_id: str) -> bool:
        with self._lock:
            row = self._db.execute("SELECT 1 FROM wiki_ops WHERE op_id=?", (str(op_id),)).fetchone()
        return row is not None

    def latest_wiki_op_for_path(self, path: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM wiki_ops WHERE path=? ORDER BY id DESC LIMIT 1",
                (str(path),),
            ).fetchone()
        return self._row_wiki_op(row) if row else None

    def has_unseen_wiki_ops_on_path(self, path: str, parent_op_id: str, exclude_device: str) -> bool:
        """判断本机在 parent_op_id 之后是否还有来自其他设备的新变更（用于共享表删除分叉保护）。"""
        with self._lock:
            parent_row = (
                self._db.execute(
                    "SELECT id FROM wiki_ops WHERE path=? AND op_id=?",
                    (str(path), str(parent_op_id)),
                ).fetchone()
                if parent_op_id else None
            )
            if parent_row is None:
                hit = self._db.execute(
                    "SELECT 1 FROM wiki_ops WHERE path=? AND origin_device<>? LIMIT 1",
                    (str(path), str(exclude_device)),
                ).fetchone()
                return hit is not None
            hit = self._db.execute(
                "SELECT 1 FROM wiki_ops WHERE path=? AND id>? AND origin_device<>? LIMIT 1",
                (str(path), int(parent_row[0]), str(exclude_device)),
            ).fetchone()
            return hit is not None

    def record_wiki_op(
        self,
        *,
        origin_device: str,
        origin_name: str,
        action: str,
        path: str,
        title: str = "",
        content: str | None = None,
        content_sha: str = "",
        parent_op_id: str = "",
        op_id: str | None = None,
        origin_seq: int | None = None,
        created_at: float | None = None,
    ) -> dict[str, Any] | None:
        """幂等写入去中心化 Wiki 操作账本；若 op_id 已存在返回 None。"""
        if action not in ("create", "update", "delete"):
            raise ValueError(f"非法 Wiki 操作类型：{action}")
        dev = str(origin_device or "local").strip() or "local"
        name = str(origin_name or "本机").strip()[:80] or "本机"
        rel = str(path or "").strip()
        ts = float(created_at) if created_at is not None else time.time()
        csha = str(content_sha or "")
        if not csha and content is not None:
            csha = hashlib.sha256(content.encode("utf-8")).hexdigest()[:16]
        parent = str(parent_op_id or "")
        with self._lock, self._db:
            if op_id and self._db.execute("SELECT 1 FROM wiki_ops WHERE op_id=?", (op_id,)).fetchone():
                return None
            if origin_seq is None:
                row = self._db.execute(
                    "SELECT COALESCE(MAX(origin_seq), 0) FROM wiki_ops WHERE origin_device=?",
                    (dev,),
                ).fetchone()
                seq = int(row[0]) + 1
            else:
                seq = int(origin_seq)
                if self._db.execute(
                    "SELECT 1 FROM wiki_ops WHERE origin_device=? AND origin_seq=?",
                    (dev, seq),
                ).fetchone():
                    return None
            oid = str(op_id or "").strip()
            if not oid:
                raw_key = f"{dev}|{seq}|{action}|{rel}|{csha}|{parent}".encode("utf-8")
                oid = hashlib.sha256(raw_key).hexdigest()[:24]
            self._db.execute(
                "INSERT INTO wiki_ops("
                "op_id,origin_device,origin_name,origin_seq,action,path,title,content,content_sha,parent_op_id,created_at"
                ") VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                (oid, dev, name, seq, action, rel, str(title or "")[:200], content, csha, parent, ts),
            )
        return {
            "op_id": oid,
            "origin_device": dev,
            "origin_name": name,
            "origin_seq": seq,
            "action": action,
            "path": rel,
            "title": str(title or "")[:200],
            "content": content,
            "content_sha": csha,
            "parent_op_id": parent,
            "created_at": ts,
        }

    def list_wiki_ops(self, *, since: float = 0.0, limit: int = 500) -> list[dict[str, Any]]:
        cap = max(1, min(1000, int(limit or 500)))
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM wiki_ops WHERE created_at>=? ORDER BY created_at ASC, id ASC LIMIT ?",
                (float(since or 0.0), cap),
            ).fetchall()
        return [self._row_wiki_op(r) for r in rows]

    def list_wiki_op_ids(self) -> set[str]:
        with self._lock:
            rows = self._db.execute("SELECT op_id FROM wiki_ops").fetchall()
        return {str(r[0]) for r in rows}

    def conversation_starts(self):
        with self._lock:
            return dict(self._db.execute(
                "SELECT contact_id, MIN(created_at) FROM messages GROUP BY contact_id"))

    def messages(self, contact_id: str, limit: int = 200, before_id: int | None = None,
                 after_id: int | None = None) -> list[dict]:
        sql, args = "SELECT * FROM messages WHERE contact_id=?", [contact_id]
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
        """按 id ASC 返回 id > after_id 的消息；若传入 limit 则取最新 limit 条并保持升序。"""
        sql = "SELECT * FROM messages WHERE contact_id=? AND id>?"
        args: tuple[Any, ...] = (contact_id, int(after_id or 0))
        with self._lock:
            if limit is None:
                rows = self._db.execute(sql + " ORDER BY id ASC", args).fetchall()
                return [self._row(r) for r in rows]
            if limit <= 0:
                return []
            rows = self._db.execute(sql + " ORDER BY id DESC LIMIT ?", (*args, int(limit))).fetchall()
            return [self._row(r) for r in reversed(rows)]

    def message(self, message_id: int) -> dict | None:
        with self._lock:
            row = self._db.execute("SELECT * FROM messages WHERE id=?", (int(message_id),)).fetchone()
        return self._row(row) if row else None

    def all_messages(self, contact_id: str, *, before_id: int | None = None) -> list[dict]:
        sql = "SELECT * FROM messages WHERE contact_id=?"
        args: list[Any] = [contact_id]
        if before_id is not None:
            sql += " AND id<?"
            args.append(int(before_id))
        with self._lock:
            rows = self._db.execute(sql + " ORDER BY id ASC", args).fetchall()
        return [self._row(r) for r in rows]

    def messages_by_turn(self, contact_id: str, turn_id: str) -> list[dict]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM messages WHERE contact_id=? AND json_extract(meta, '$.turn_id')=? ORDER BY id ASC",
                (contact_id, turn_id),
            ).fetchall()
        return [self._row(r) for r in rows]

    def latest_customer_message_id(self, contact_id: str) -> int | None:
        with self._lock:
            row = self._db.execute(
                "SELECT MAX(id) FROM messages WHERE contact_id=? AND role='customer'",
                (contact_id,),
            ).fetchone()
        return int(row[0]) if row and row[0] is not None else None

    def latest_agent_text_message(self, contact_id: str) -> dict | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM messages WHERE contact_id=? AND role='agent' AND kind='text' ORDER BY id DESC LIMIT 1",
                (contact_id,),
            ).fetchone()
        return self._row(row) if row else None

    def search_messages(self, query: str, contact_id: str | None = None, limit: int = 20) -> list[dict]:
        """按关键词（空格分隔，全部命中）搜索文字消息，新到旧。"""
        terms = [t for t in query.split() if t]
        if not terms:
            return []
        sql = "SELECT m.* FROM messages m"
        if contact_id is None:
            sql += " JOIN conversations c ON c.contact_id=m.contact_id AND c.source='live'"
        sql += " WHERE m.kind='text'" + "".join(" AND m.text LIKE ?" for _ in terms)
        args: list[Any] = [f"%{t}%" for t in terms]
        if contact_id is not None:
            sql += " AND m.contact_id=?"
            args.append(contact_id)
        with self._lock:
            rows = self._db.execute(sql + " ORDER BY m.id DESC LIMIT ?", (*args, limit)).fetchall()
        return [self._row(r) for r in rows]

    # ---- 转人工 ----
    def create_handoff(self, contact_id: str, reason: str, urgency: str = "normal", *,
                       turn_version: int | None = None,
                       control_version: int | None = None,
                       event_actor: str | None = None) -> dict:
        with self._lock:
            if turn_version is not None and self.turn_version(contact_id) != turn_version:
                return {}
            if control_version is not None and self.control_version(contact_id) != control_version:
                return {}
            self.ensure_conversation(contact_id)
            now = time.time()
            cur = self._db.execute(
                "INSERT INTO handoffs(contact_id, reason, urgency, created_at) VALUES (?,?,?,?)",
                (contact_id, reason, urgency, now))
            self._db.execute("UPDATE conversations SET status='human' WHERE contact_id=?", (contact_id,))
            event_msg = None
            if event_actor is not None:
                meta = {"event": "handoff", "reason": reason, "urgency": urgency, "actor": event_actor}
                ecur = self._db.execute(
                    "INSERT INTO messages(contact_id, role, kind, text, meta, created_at) VALUES (?,?,?,?,?,?)",
                    (contact_id, "system", "event", f"已转人工：{reason}", json.dumps(meta, ensure_ascii=False), now),
                )
                event_msg = self._row(self._db.execute("SELECT * FROM messages WHERE id=?", (ecur.lastrowid,)).fetchone())
            self._db.commit()
            self._invalidate_turn(contact_id)
            row = dict(self._db.execute("SELECT * FROM handoffs WHERE id=?", (cur.lastrowid,)).fetchone())
            self.publish({"type": "handoff", "contact_id": contact_id, "handoff": row})
            if event_msg is not None:
                self.publish({"type": "message", "message": event_msg, "unread": self.conversation(contact_id)["unread"]})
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

    # ---- 标注与 AI 草稿 ----
    @staticmethod
    def _annotation_row(row: sqlite3.Row) -> dict:
        d = dict(row)
        d["message_ids"] = json.loads(d.get("message_ids") or "[]")
        d["edits"] = json.loads(d.get("edits") or "[]")
        d["tool_feedback"] = json.loads(d.get("tool_feedback") or "[]")
        d["sample"] = json.loads(d.get("sample") or "{}")
        d["attribution"] = json.loads(d["attribution"]) if d.get("attribution") else None
        d["has_rewrite"] = bool(d.get("has_rewrite"))
        d["dpo_eligible"] = bool(d.get("dpo_eligible"))
        return d

    def annotations(self, contact_id: str, *, include_deleted: bool = False) -> list[dict]:
        sql = "SELECT * FROM annotations WHERE contact_id=?"
        if not include_deleted:
            sql += " AND deleted_at IS NULL"
        with self._lock:
            rows = self._db.execute(sql + " ORDER BY id ASC", (contact_id,)).fetchall()
        return [self._annotation_row(r) for r in rows]

    def annotation(self, annotation_id: int, *, include_deleted: bool = False) -> dict | None:
        sql = "SELECT * FROM annotations WHERE id=?"
        if not include_deleted:
            sql += " AND deleted_at IS NULL"
        with self._lock:
            row = self._db.execute(sql, (int(annotation_id),)).fetchone()
        return self._annotation_row(row) if row else None

    def annotation_by_turn(self, contact_id: str, turn_key: str) -> dict | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM annotations WHERE contact_id=? AND turn_key=? AND deleted_at IS NULL",
                (contact_id, turn_key),
            ).fetchone()
        return self._annotation_row(row) if row else None

    def upsert_annotation(self, data: dict[str, Any], *, expected_revision: int | None = None) -> dict:
        now = time.time()
        message_ids_json = json.dumps(data["message_ids"], ensure_ascii=False)
        edits_json = json.dumps(data.get("edits") or [], ensure_ascii=False)
        tool_feedback_list = data.get("tool_feedback") or []
        tool_feedback_json = json.dumps(tool_feedback_list, ensure_ascii=False)
        sample_json = json.dumps(data["sample"], ensure_ascii=False)
        comment = str(data.get("comment") or "")
        has_rewrite = 1 if data.get("has_rewrite") else 0
        dpo_eligible = 1 if data.get("dpo_eligible") else 0
        ineligible_reason = data.get("ineligible_reason")
        with self._lock:
            existing_row = self._db.execute(
                "SELECT * FROM annotations WHERE contact_id=? AND turn_key=? AND deleted_at IS NULL",
                (data["contact_id"], data["turn_key"]),
            ).fetchone()
            if existing_row is not None:
                existing = self._annotation_row(existing_row)
                if expected_revision is not None and existing["revision"] != expected_revision:
                    raise RevisionConflictError("标注已被更新，请刷新后重试")
                content_changed = (
                    existing["edits"] != (data.get("edits") or [])
                    or existing["comment"] != comment
                    or existing["tool_feedback"] != tool_feedback_list
                    or existing["sample_sha"] != data["sample_sha"]
                    or existing["has_rewrite"] != bool(has_rewrite)
                    or existing["dpo_eligible"] != bool(dpo_eligible)
                )
                proposal_status = "pending" if content_changed else existing["proposal_status"]
                proposal_run_id = None if content_changed else existing["proposal_run_id"]
                attribution = None if content_changed else existing_row["attribution"]
                new_rev = existing["revision"] + 1
                self._db.execute(
                    """UPDATE annotations SET
                        message_ids=?, source=?, edits=?, comment=?, tool_feedback=?, has_rewrite=?,
                        dpo_eligible=?, ineligible_reason=?, sample=?, sample_sha=?,
                        agent_id=?, persona_id=?, persona_version=?, provider=?,
                        model=?, base_model=?, lora=?, prompt_sha=?,
                        proposal_status=?, proposal_run_id=?, attribution=?,
                        revision=?, updated_at=?
                       WHERE id=?""",
                    (
                        message_ids_json, data["source"], edits_json, comment, tool_feedback_json, has_rewrite,
                        dpo_eligible, ineligible_reason, sample_json, data["sample_sha"],
                        data.get("agent_id"), existing["persona_id"] or data.get("persona_id"), data.get("persona_version"),
                        data.get("provider"), data.get("model"), data.get("base_model"),
                        data.get("lora"), data.get("prompt_sha"),
                        proposal_status, proposal_run_id, attribution,
                        new_rev, now, existing["id"],
                    ),
                )
                self._commit_unless_importing()
                row = self._db.execute("SELECT * FROM annotations WHERE id=?", (existing["id"],)).fetchone()
                return self._annotation_row(row)

            if expected_revision is not None and expected_revision != 0:
                raise RevisionConflictError("标注已被更新或删除，请刷新后重试")
            cur = self._db.execute(
                """INSERT INTO annotations(
                    contact_id, turn_key, message_ids, source, edits, comment, tool_feedback,
                    has_rewrite, dpo_eligible, ineligible_reason, sample, sample_sha,
                    agent_id, persona_id, persona_version, provider, model, base_model, lora, prompt_sha,
                    proposal_status, revision, created_at, updated_at
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',1,?,?)""",
                (
                    data["contact_id"], data["turn_key"], message_ids_json, data["source"],
                    edits_json, comment, tool_feedback_json, has_rewrite, dpo_eligible, ineligible_reason,
                    sample_json, data["sample_sha"],
                    data.get("agent_id"), data.get("persona_id"), data.get("persona_version"),
                    data.get("provider"), data.get("model"), data.get("base_model"),
                    data.get("lora"), data.get("prompt_sha"), now, now,
                ),
            )
            self._commit_unless_importing()
            row = self._db.execute("SELECT * FROM annotations WHERE id=?", (cur.lastrowid,)).fetchone()
            return self._annotation_row(row)

    def query_dpo_annotations(
        self,
        *,
        agent_id: str | None = None,
        persona_id: str | None = None,
        persona_version: str | None = None,
        model: str | None = None,
        lora: str | None = None,
        source: str | None = None,
        since: float | None = None,
        until: float | None = None,
        include_tools: bool = False,
    ) -> list[dict]:
        if include_tools:
            sql = (
                "SELECT * FROM annotations "
                "WHERE (dpo_eligible=1 OR json_extract(sample, '$.tool_dpo_eligible')=1) "
                "AND deleted_at IS NULL"
            )
        else:
            sql = "SELECT * FROM annotations WHERE dpo_eligible=1 AND deleted_at IS NULL"
        args: list[Any] = []
        for col, val in (
            ("agent_id", agent_id),
            ("persona_id", persona_id),
            ("persona_version", persona_version),
            ("model", model),
            ("lora", lora),
        ):
            if val:
                sql += f" AND {col}=?"
                args.append(val)
        if source == "review":
            sql += " AND source IN ('selection', 'message')"
        elif source:
            sql += " AND source=?"
            args.append(source)
        if since is not None:
            sql += " AND updated_at>=?"
            args.append(float(since))
        if until is not None:
            sql += " AND updated_at<=?"
            args.append(float(until))
        with self._lock:
            rows = self._db.execute(sql + " ORDER BY id ASC", args).fetchall()
        return [self._annotation_row(r) for r in rows]

    def update_annotation_by_id(
        self,
        annotation_id: int,
        data: dict[str, Any],
        *,
        expected_revision: int | None = None,
    ) -> dict | None:
        now = time.time()
        edits_json = json.dumps(data.get("edits") or [], ensure_ascii=False)
        tool_feedback_list = data.get("tool_feedback") or []
        tool_feedback_json = json.dumps(tool_feedback_list, ensure_ascii=False)
        sample_json = json.dumps(data["sample"], ensure_ascii=False)
        comment = str(data.get("comment") or "")
        has_rewrite = 1 if data.get("has_rewrite") else 0
        dpo_eligible = 1 if data.get("dpo_eligible") else 0
        ineligible_reason = data.get("ineligible_reason")
        with self._lock:
            existing_row = self._db.execute(
                "SELECT * FROM annotations WHERE id=? AND deleted_at IS NULL",
                (int(annotation_id),),
            ).fetchone()
            if existing_row is None:
                return None
            existing = self._annotation_row(existing_row)
            if expected_revision is not None and existing["revision"] != expected_revision:
                raise RevisionConflictError("标注已被更新，请刷新后重试")
            content_changed = (
                existing["edits"] != (data.get("edits") or [])
                or existing["comment"] != comment
                or existing["tool_feedback"] != tool_feedback_list
                or existing["sample_sha"] != data["sample_sha"]
                or existing["has_rewrite"] != bool(has_rewrite)
                or existing["dpo_eligible"] != bool(dpo_eligible)
            )
            proposal_status = "pending" if content_changed else existing["proposal_status"]
            proposal_run_id = None if content_changed else existing["proposal_run_id"]
            attribution = None if content_changed else existing_row["attribution"]
            new_rev = existing["revision"] + 1
            self._db.execute(
                """UPDATE annotations SET
                    edits=?, comment=?, tool_feedback=?, has_rewrite=?, dpo_eligible=?, ineligible_reason=?,
                    sample=?, sample_sha=?, proposal_status=?, proposal_run_id=?, attribution=?,
                    revision=?, updated_at=?
                   WHERE id=?""",
                (
                    edits_json, comment, tool_feedback_json, has_rewrite, dpo_eligible, ineligible_reason,
                    sample_json, data["sample_sha"], proposal_status, proposal_run_id, attribution,
                    new_rev, now, existing["id"],
                ),
            )
            self._db.commit()
            row = self._db.execute("SELECT * FROM annotations WHERE id=?", (existing["id"],)).fetchone()
        return self._annotation_row(row) if row else None

    def save_draft(
        self,
        draft_id: str,
        contact_id: str,
        text: str,
        sample: dict[str, Any],
        last_customer_id: int | None,
        meta: dict[str, Any] | None = None,
        *,
        tool_trace: list[dict[str, Any]] | None = None,
        pending_actions: list[dict[str, Any]] | None = None,
        turn_id: str | None = None,
        parent_draft_id: str | None = None,
        root_draft_id: str | None = None,
        attempt: int = 1,
        trajectory: list[dict[str, Any]] | None = None,
        supersede_open: bool = True,
    ) -> dict:
        now = time.time()
        expire_before = now - 7 * 86400
        effective_root = root_draft_id or draft_id
        with self._lock:
            self._db.execute("DELETE FROM ai_drafts WHERE consumed_at IS NULL AND created_at<?", (expire_before,))
            if supersede_open:
                self._db.execute(
                    "UPDATE ai_drafts SET status='superseded', consumed_at=?, updated_at=? "
                    "WHERE contact_id=? AND consumed_at IS NULL AND status='open'",
                    (now, now, contact_id),
                )
            self._db.execute(
                """INSERT INTO ai_drafts(
                    id, contact_id, text, sample, last_customer_id, meta,
                    status, tool_trace, pending_actions, turn_id,
                    parent_draft_id, root_draft_id, reject_reason, rejected_action_ids, attempt, trajectory,
                    created_at, updated_at
                ) VALUES (?,?,?,?,?,?,'open',?,?,?,?,?,'','[]',?,?,?,?)""",
                (
                    draft_id, contact_id, text,
                    json.dumps(sample, ensure_ascii=False),
                    last_customer_id,
                    json.dumps(meta or {}, ensure_ascii=False),
                    json.dumps(tool_trace or [], ensure_ascii=False),
                    json.dumps(pending_actions or [], ensure_ascii=False),
                    turn_id,
                    parent_draft_id,
                    effective_root,
                    max(1, int(attempt or 1)),
                    json.dumps(trajectory or [], ensure_ascii=False),
                    now,
                    now,
                ),
            )
            self._db.commit()
            row = self._db.execute("SELECT * FROM ai_drafts WHERE id=?", (draft_id,)).fetchone()
        return self._draft_row(row)

    def get_draft(self, draft_id: str) -> dict | None:
        with self._lock:
            row = self._db.execute("SELECT * FROM ai_drafts WHERE id=?", (draft_id,)).fetchone()
        return self._draft_row(row) if row else None

    def active_draft(self, contact_id: str) -> dict | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM ai_drafts WHERE contact_id=? AND consumed_at IS NULL AND status='open' "
                "ORDER BY created_at DESC LIMIT 1",
                (contact_id,),
            ).fetchone()
        return self._draft_row(row) if row else None

    def active_draft_contact_ids(self) -> set[str]:
        with self._lock:
            rows = self._db.execute(
                "SELECT DISTINCT contact_id FROM ai_drafts WHERE consumed_at IS NULL AND status='open'"
            ).fetchall()
        return {str(r[0]) for r in rows}

    def sending_draft_count(self) -> int:
        with self._lock:
            return self._db.execute("SELECT COUNT(*) FROM ai_drafts WHERE status='sending'").fetchone()[0]

    def customer_contacts_since(self, since: float) -> list[str]:
        with self._lock:
            return [row[0] for row in self._db.execute(
                "SELECT DISTINCT m.contact_id FROM messages m JOIN conversations c USING(contact_id) "
                "WHERE m.role='customer' AND m.created_at>=? AND c.status IN ('bot','draft')", (since,)
            )]

    def latest_customer_message_id(self, contact_id: str) -> int:
        with self._lock:
            row = self._db.execute(
                "SELECT COALESCE(MAX(id), 0) FROM messages WHERE contact_id=? AND role='customer'",
                (contact_id,),
            ).fetchone()
            return int(row[0]) if row else 0

    def claim_draft_for_send(self, draft_id: str, contact_id: str) -> dict | None:
        now = time.time()
        with self._lock:
            cur = self._db.execute(
                "UPDATE ai_drafts SET status='sending', updated_at=? "
                "WHERE id=? AND contact_id=? AND consumed_at IS NULL AND status='open'",
                (now, draft_id, contact_id),
            )
            if cur.rowcount != 1:
                self._db.commit()
                return None
            self._db.commit()
            row = self._db.execute("SELECT * FROM ai_drafts WHERE id=?", (draft_id,)).fetchone()
        return self._draft_row(row) if row else None

    def finalize_draft_sent(self, draft_id: str, contact_id: str) -> dict | None:
        now = time.time()
        with self._lock, self._db:
            cur = self._db.execute(
                "UPDATE ai_drafts SET status='sent', consumed_at=?, updated_at=? "
                "WHERE id=? AND contact_id=? AND status='sending'",
                (now, now, draft_id, contact_id),
            )
            if cur.rowcount != 1:
                return None
            self._record_customer_outcome(contact_id, "approved", now)
            row = self._db.execute("SELECT * FROM ai_drafts WHERE id=?", (draft_id,)).fetchone()
        return self._draft_row(row) if row else None

    def reopen_draft(
        self,
        draft_id: str,
        contact_id: str,
        *,
        completed_action_ids: Iterable[str] = (),
    ) -> dict | None:
        now = time.time()
        done_ids = {str(x) for x in (completed_action_ids or ()) if str(x)}
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM ai_drafts WHERE id=? AND contact_id=? AND status='sending'",
                (draft_id, contact_id),
            ).fetchone()
            if row is None:
                return None
            draft = self._draft_row(row)
            remaining_actions = [
                a for a in (draft.get("pending_actions") or [])
                if not (isinstance(a, dict) and str(a.get("id") or "") in done_ids)
            ]
            self._db.execute(
                "UPDATE ai_drafts SET status='open', consumed_at=NULL, pending_actions=?, updated_at=? "
                "WHERE id=? AND contact_id=? AND status='sending'",
                (json.dumps(remaining_actions, ensure_ascii=False), now, draft_id, contact_id),
            )
            self._db.commit()
            updated = self._db.execute("SELECT * FROM ai_drafts WHERE id=?", (draft_id,)).fetchone()
        return self._draft_row(updated) if updated else None

    def _supersede_open_drafts(self, contact_id: str) -> list[str]:
        now = time.time()
        rows = self._db.execute(
            "UPDATE ai_drafts SET status='superseded', consumed_at=?, updated_at=? "
            "WHERE contact_id=? AND consumed_at IS NULL AND status='open' RETURNING id",
            (now, now, contact_id),
        )
        return [r["id"] for r in rows]

    def supersede_open_drafts(self, contact_id: str, *, returned_to_ai: bool = False) -> list[str]:
        with self._lock, self._db:
            ids = self._supersede_open_drafts(contact_id)
            if ids and returned_to_ai:
                self._record_customer_outcome(contact_id, "ai", time.time())
            return ids

    def consume_draft(self, draft_id: str, contact_id: str, *, status: str = "sent") -> dict | None:
        now = time.time()
        with self._lock:
            cur = self._db.execute(
                "UPDATE ai_drafts SET consumed_at=?, status=?, updated_at=? "
                "WHERE id=? AND contact_id=? AND consumed_at IS NULL AND status='open'",
                (now, status, now, draft_id, contact_id),
            )
            if cur.rowcount != 1:
                self._db.commit()
                return None
            self._db.commit()
            row = self._db.execute("SELECT * FROM ai_drafts WHERE id=?", (draft_id,)).fetchone()
        return self._draft_row(row) if row else None

    def transition_draft_retry(
        self,
        parent_draft_id: str,
        contact_id: str,
        *,
        reason: str,
        rejected_action_ids: list[str] | None,
        new_draft_id: str,
        text: str,
        sample: dict[str, Any],
        last_customer_id: int | None,
        meta: dict[str, Any] | None,
        tool_trace: list[dict[str, Any]] | None,
        pending_actions: list[dict[str, Any]] | None,
        turn_id: str | None,
        trajectory: list[dict[str, Any]] | None,
        expected_turn_version: int | None = None,
        expected_control_version: int | None = None,
    ) -> tuple[dict, dict] | None:
        """原子完成拒稿重试迁移：校验版本与父稿 open 状态 -> 父稿标 rejected -> 插入子稿，任一步失败整体回滚。"""
        now = time.time()
        rej_ids = [str(x) for x in (rejected_action_ids or []) if str(x)]
        with self._lock:
            if expected_turn_version is not None and self.turn_version(contact_id) != expected_turn_version:
                return None
            if expected_control_version is not None and self.control_version(contact_id) != expected_control_version:
                return None
            self._db.execute("BEGIN IMMEDIATE")
            try:
                if expected_turn_version is not None and self.turn_version(contact_id) != expected_turn_version:
                    self._db.rollback()
                    return None
                if expected_control_version is not None and self.control_version(contact_id) != expected_control_version:
                    self._db.rollback()
                    return None
                parent_row = self._db.execute(
                    "SELECT * FROM ai_drafts WHERE id=? AND contact_id=? AND consumed_at IS NULL AND status='open'",
                    (parent_draft_id, contact_id),
                ).fetchone()
                if parent_row is None:
                    self._db.rollback()
                    return None
                parent = self._draft_row(parent_row)
                cur = self._db.execute(
                    "UPDATE ai_drafts SET consumed_at=?, status='rejected', reject_reason=?, rejected_action_ids=?, updated_at=? "
                    "WHERE id=? AND contact_id=? AND consumed_at IS NULL AND status='open'",
                    (now, str(reason or "").strip(), json.dumps(rej_ids, ensure_ascii=False), now, parent_draft_id, contact_id),
                )
                if cur.rowcount != 1:
                    self._db.rollback()
                    return None
                root_draft_id = parent.get("root_draft_id") or parent_draft_id
                attempt = int(parent.get("attempt") or 1) + 1
                self._db.execute(
                    """INSERT INTO ai_drafts(
                        id, contact_id, text, sample, last_customer_id, meta,
                        status, tool_trace, pending_actions, turn_id,
                        parent_draft_id, root_draft_id, reject_reason, rejected_action_ids, attempt, trajectory,
                        created_at, updated_at
                    ) VALUES (?,?,?,?,?,?,'open',?,?,?,?,?,'','[]',?,?,?,?)""",
                    (
                        new_draft_id, contact_id, text,
                        json.dumps(sample, ensure_ascii=False),
                        last_customer_id,
                        json.dumps(meta or {}, ensure_ascii=False),
                        json.dumps(tool_trace or [], ensure_ascii=False),
                        json.dumps(pending_actions or [], ensure_ascii=False),
                        turn_id,
                        parent_draft_id,
                        root_draft_id,
                        attempt,
                        json.dumps(trajectory or [], ensure_ascii=False),
                        now,
                        now,
                    ),
                )
                self._db.commit()
                rejected_row = self._db.execute("SELECT * FROM ai_drafts WHERE id=?", (parent_draft_id,)).fetchone()
                child_row = self._db.execute("SELECT * FROM ai_drafts WHERE id=?", (new_draft_id,)).fetchone()
            except BaseException:
                self._db.rollback()
                raise
        return self._draft_row(rejected_row), self._draft_row(child_row)

    def mark_draft_rejected(
        self,
        draft_id: str,
        contact_id: str,
        *,
        reason: str,
        rejected_action_ids: list[str] | None = None,
    ) -> dict | None:
        now = time.time()
        rej_ids = [str(x) for x in (rejected_action_ids or []) if str(x)]
        with self._lock:
            cur = self._db.execute(
                "UPDATE ai_drafts SET consumed_at=?, status='rejected', reject_reason=?, rejected_action_ids=?, updated_at=? "
                "WHERE id=? AND contact_id=? AND consumed_at IS NULL AND status='open'",
                (now, str(reason or "").strip(), json.dumps(rej_ids, ensure_ascii=False), now, draft_id, contact_id),
            )
            if cur.rowcount != 1:
                self._db.commit()
                return None
            self._db.commit()
            row = self._db.execute("SELECT * FROM ai_drafts WHERE id=?", (draft_id,)).fetchone()
        return self._draft_row(row) if row else None

    def draft_lineage(self, draft_id: str) -> list[dict]:
        """按时间先后返回从根草稿 d1 到当前草稿 dN 的完整重试谱系。"""
        chain: list[dict] = []
        seen: set[str] = set()
        cur_id: str | None = draft_id
        with self._lock:
            while cur_id and cur_id not in seen:
                seen.add(cur_id)
                row = self._db.execute("SELECT * FROM ai_drafts WHERE id=?", (cur_id,)).fetchone()
                if row is None:
                    break
                d = self._draft_row(row)
                chain.append(d)
                cur_id = d.get("parent_draft_id")
        chain.reverse()
        return chain

    def discard_draft(self, draft_id: str, contact_id: str) -> dict | None:
        return self.consume_draft(draft_id, contact_id, status="discarded")

    @staticmethod
    def _draft_row(row: sqlite3.Row) -> dict:
        d = dict(row)
        d["sample"] = json.loads(d.get("sample") or "{}")
        d["meta"] = json.loads(d.get("meta") or "{}")
        d["tool_trace"] = json.loads(d.get("tool_trace") or "[]")
        d["pending_actions"] = json.loads(d.get("pending_actions") or "[]")
        d["rejected_action_ids"] = json.loads(d.get("rejected_action_ids") or "[]")
        d["trajectory"] = json.loads(d.get("trajectory") or "[]")
        d["reject_reason"] = str(d.get("reject_reason") or "")
        d["attempt"] = int(d.get("attempt") or 1)
        d["status"] = d.get("status") or ("sent" if d.get("consumed_at") else "open")
        d["updated_at"] = d.get("updated_at") or d.get("created_at")
        return d

    # ---- 提议运行与提议 ----
    @staticmethod
    def _proposal_run_row(row: sqlite3.Row) -> dict:
        d = dict(row)
        d["annotation_ids"] = json.loads(d.get("annotation_ids") or "[]")
        d["counts"] = json.loads(d.get("counts") or "{}")
        raw_snap = d.get("items_snapshot")
        d["items_snapshot"] = json.loads(raw_snap) if raw_snap else None
        return d

    @staticmethod
    def _proposal_row(row: sqlite3.Row) -> dict:
        d = dict(row)
        d["payload"] = json.loads(d.get("payload") or "{}")
        d["applied_patch"] = json.loads(d["applied_patch"]) if d.get("applied_patch") else None
        d["source_annotation_ids"] = json.loads(d.get("source_annotation_ids") or "[]")
        for field in ("source_persona_ids", "evidence", "flags"):
            d[field] = json.loads(d[field])
        d["sensitive"] = bool(d.get("sensitive"))
        d["boss_notified"] = bool(d.get("boss_notified"))
        return d

    def create_proposal_run(
        self,
        persona_id: str,
        base_version: str,
        *,
        trigger: str = "manual",
        status: str = "queued",
        kind: str = "correct",
        provider: str | None = None,
        model: str | None = None,
    ) -> dict:
        now = time.time()
        with self._lock:
            cur = self._db.execute(
                """INSERT INTO proposal_runs(
                    persona_id, base_version, status, trigger, annotation_ids, counts,
                    provider, model, error, started_at, finished_at, kind
                ) VALUES (?,?,?,?,'[]','{}',?,?,NULL,?,NULL,?)""",
                (persona_id, base_version, status, trigger, provider, model, now, kind),
            )
            self._db.commit()
            row = self._db.execute("SELECT * FROM proposal_runs WHERE id=?", (cur.lastrowid,)).fetchone()
        return self._proposal_run_row(row)

    def update_proposal_run(self, run_id: int, **fields: Any) -> dict | None:
        allowed = {"kind", "status", "annotation_ids", "counts", "provider", "model", "error", "items_snapshot", "finished_at"}
        updates: list[str] = []
        args: list[Any] = []
        for key, val in fields.items():
            if key not in allowed:
                raise ValueError(f"不支持更新 proposal_runs 字段：{key}")
            if key in ("annotation_ids", "counts", "items_snapshot") and val is not None and not isinstance(val, str):
                val = json.dumps(val, ensure_ascii=False)
            updates.append(f"{key}=?")
            args.append(val)
        if not updates:
            return self.get_proposal_run(run_id)
        args.append(int(run_id))
        with self._lock:
            self._db.execute(f"UPDATE proposal_runs SET {', '.join(updates)} WHERE id=?", args)
            self._db.commit()
            row = self._db.execute("SELECT * FROM proposal_runs WHERE id=?", (int(run_id),)).fetchone()
        return self._proposal_run_row(row) if row else None

    def get_proposal_run(self, run_id: int) -> dict | None:
        with self._lock:
            row = self._db.execute("SELECT * FROM proposal_runs WHERE id=?", (int(run_id),)).fetchone()
        return self._proposal_run_row(row) if row else None

    def list_proposal_runs(self, persona_id: str | None = None, limit: int = 50) -> list[dict]:
        sql = "SELECT * FROM proposal_runs"
        args: list[Any] = []
        if persona_id:
            sql += " WHERE persona_id=?"
            args.append(persona_id)
        args.append(max(1, int(limit)))
        with self._lock:
            rows = self._db.execute(sql + " ORDER BY id DESC LIMIT ?", args).fetchall()
        return [self._proposal_run_row(r) for r in rows]

    def has_active_proposal_run(self, persona_id: str) -> bool:
        with self._lock:
            row = self._db.execute(
                "SELECT 1 FROM proposal_runs WHERE persona_id=? AND status IN ('queued','attributing','merging') LIMIT 1",
                (persona_id,),
            ).fetchone()
        return row is not None

    def has_pending_annotations(self, persona_id: str) -> bool:
        with self._lock:
            return self._db.execute(
                "SELECT 1 FROM annotations WHERE persona_id=? AND proposal_status='pending' "
                "AND deleted_at IS NULL LIMIT 1",
                (persona_id,),
            ).fetchone() is not None

    def lease_pending_annotations(self, persona_id: str, run_id: int) -> list[dict]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM annotations WHERE persona_id=? AND proposal_status='pending' AND deleted_at IS NULL ORDER BY id ASC",
                (persona_id,),
            ).fetchall()
            if not rows:
                return []
            ids = [int(r["id"]) for r in rows]
            placeholders = ",".join("?" for _ in ids)
            self._db.execute(
                f"UPDATE annotations SET proposal_status='leased', proposal_run_id=? WHERE id IN ({placeholders})",
                (int(run_id), *ids),
            )
            self._db.commit()
            leased = self._db.execute(
                f"SELECT * FROM annotations WHERE id IN ({placeholders}) ORDER BY id ASC",
                ids,
            ).fetchall()
        return [self._annotation_row(r) for r in leased]

    def release_leased_annotations(self, run_id: int) -> int:
        with self._lock:
            cur = self._db.execute(
                "UPDATE annotations SET proposal_status='pending', proposal_run_id=NULL WHERE proposal_run_id=? AND proposal_status='leased'",
                (int(run_id),),
            )
            self._db.commit()
            return cur.rowcount

    def set_annotation_proposal(
        self,
        annotation_id: int,
        status: str,
        attribution: dict[str, Any] | None,
        run_id: int,
        *,
        expected_revision: int | None = None,
    ) -> dict | None:
        attr_json = json.dumps(attribution, ensure_ascii=False) if attribution is not None else None
        sql = (
            "UPDATE annotations SET proposal_status=?, attribution=?, proposal_run_id=? "
            "WHERE id=? AND proposal_status='leased' AND proposal_run_id=?"
        )
        args: list[Any] = [status, attr_json, int(run_id), int(annotation_id), int(run_id)]
        if expected_revision is not None:
            sql += " AND revision=?"
            args.append(int(expected_revision))
        with self._lock:
            cur = self._db.execute(sql, args)
            self._db.commit()
            if cur.rowcount != 1:
                return None
            row = self._db.execute("SELECT * FROM annotations WHERE id=?", (int(annotation_id),)).fetchone()
        return self._annotation_row(row) if row else None

    def annotations_by_ids(self, ids: list[int], *, include_deleted: bool = True) -> list[dict]:
        clean_ids = [int(i) for i in ids]
        if not clean_ids:
            return []
        placeholders = ",".join("?" for _ in clean_ids)
        sql = f"SELECT * FROM annotations WHERE id IN ({placeholders})"
        if not include_deleted:
            sql += " AND deleted_at IS NULL"
        with self._lock:
            rows = self._db.execute(sql, clean_ids).fetchall()
        by_id = {int(r["id"]): self._annotation_row(r) for r in rows}
        return [by_id[i] for i in clean_ids if i in by_id]

    @staticmethod
    def _observation_row(row) -> dict:
        result = dict(row)
        result["payload"] = json.loads(result["payload"])
        result["quotes"] = json.loads(result["quotes"])
        return result

    def add_observations(self, observations: list[dict]) -> list[dict]:
        result = []
        with self._lock, self._db:
            for obs in observations:
                cursor = self._db.execute(
                    """INSERT INTO observations(
                        annotation_id, contact_id, source_conv_key, persona_id, kind,
                        payload, quotes, observed_at, run_id, created_at
                    ) VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING *""",
                    (
                        obs.get("annotation_id"), obs["contact_id"], obs.get("source_conv_key", ""),
                        obs["persona_id"], obs["kind"], json.dumps(obs["payload"], ensure_ascii=False),
                        json.dumps(obs.get("quotes", []), ensure_ascii=False), obs["observed_at"],
                        obs.get("run_id"), time.time(),
                    ),
                )
                result.append(self._observation_row(cursor.fetchone()))
        return result

    def list_human_replies(self, persona_id: str) -> list[dict]:
        with self._lock:
            rows = self._db.execute(
                """SELECT a.*, COALESCE(c.source_conv_key, '') AS source_conv_key,
                          COALESCE((SELECT max(m.created_at) FROM messages m
                                    WHERE m.id IN (SELECT value FROM json_each(a.message_ids))),
                                   a.created_at) AS observed_at
                   FROM annotations a LEFT JOIN conversations c USING (contact_id)
                   WHERE a.persona_id=? AND a.deleted_at IS NULL AND a.source='human_reply'
                   ORDER BY a.id""",
                (persona_id,),
            ).fetchall()
        return [self._annotation_row(row) for row in rows]

    def list_observations(self, *, persona_id: str | None = None, kind: str | None = None,
                          contact_id: str | None = None) -> list[dict]:
        sql = "SELECT * FROM observations WHERE deleted_at IS NULL"
        args = []
        for field, value in (("persona_id", persona_id), ("kind", kind), ("contact_id", contact_id)):
            if value is not None:
                sql += f" AND {field}=?"
                args.append(value)
        with self._lock:
            return [self._observation_row(row) for row in self._db.execute(sql + " ORDER BY id", args)]

    def assign_observation_cluster(self, observation_id: int, cluster_id: str, relation: str) -> None:
        with self._lock, self._db:
            self._db.execute(
                "UPDATE observations SET cluster_id=?, payload=json_set(payload, '$.relation', ?) WHERE id=?",
                (cluster_id, relation, observation_id),
            )

    def link_proposal_evidence(self, proposal_id: int, observation_ids: list[int]) -> None:
        with self._lock, self._db:
            self._db.executemany(
                "INSERT OR IGNORE INTO proposal_evidence VALUES (?,?)",
                ((proposal_id, observation_id) for observation_id in observation_ids),
            )

    def get_proposal_evidence(self, proposal_id: int) -> list[dict]:
        with self._lock:
            rows = self._db.execute(
                """SELECT o.id AS observation_id, o.contact_id, o.persona_id, o.kind,
                          o.quotes, o.observed_at, o.payload
                   FROM observations o JOIN proposal_evidence pe ON pe.observation_id=o.id
                   WHERE pe.proposal_id=? ORDER BY o.id""",
                (proposal_id,),
            )
            return [self._observation_row(row) for row in rows]

    def update_distilled_until(self, contact_id: str, message_id: int) -> None:
        with self._lock, self._db:
            self._db.execute(
                "UPDATE conversations SET distilled_until_id=max(distilled_until_id, ?) WHERE contact_id=?",
                (message_id, contact_id),
            )

    def delete_unlinked_observations_for_contacts(self, contact_ids: list[str]) -> None:
        with self._lock, self._db:
            self._db.executemany(
                """DELETE FROM observations WHERE contact_id=?
                   AND NOT EXISTS (SELECT 1 FROM proposal_evidence WHERE observation_id=observations.id)""",
                ((cid,) for cid in contact_ids),
            )

    def delete_observations_by_ids(self, observation_ids: list[int]) -> None:
        ids = [int(i) for i in observation_ids if i is not None]
        if not ids:
            return
        placeholders = ",".join("?" for _ in ids)
        with self._lock, self._db:
            self._db.execute(
                f"""DELETE FROM observations WHERE id IN ({placeholders})
                    AND NOT EXISTS (SELECT 1 FROM proposal_evidence WHERE observation_id=observations.id)""",
                ids,
            )

    def create_proposal(self, data: dict[str, Any]) -> dict:
        now = float(data.get("created_at") or time.time())
        payload_json = (
            data["payload"] if isinstance(data.get("payload"), str)
            else json.dumps(data.get("payload") or {}, ensure_ascii=False)
        )
        source_ids_json = (
            data["source_annotation_ids"] if isinstance(data.get("source_annotation_ids"), str)
            else json.dumps([int(i) for i in (data.get("source_annotation_ids") or [])], ensure_ascii=False)
        )
        applied_patch = data.get("applied_patch")
        patch_json = (
            applied_patch if isinstance(applied_patch, (str, type(None)))
            else json.dumps(applied_patch, ensure_ascii=False)
        )
        scope = "company" if data["target"] in ("wiki_fact", "skill_sop") else "persona"
        sources = data.get("source_persona_ids") or [data["persona_id"]]
        with self._lock:
            cur = self._db.execute(
                """INSERT INTO proposals(
                    run_id, persona_id, persona_version, category, target, target_ref,
                    title, rationale, base_sha, before_text, after_text, payload, applied_patch,
                    signature, sensitive, source_annotation_ids, status,
                    decided_at, decision_note, applied_ref, reverted_at, revert_note,
                    boss_notified, boss_ack_at, created_at, scope, source_persona_ids, evidence, flags
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    int(data["run_id"]),
                    str(data["persona_id"]),
                    str(data["persona_version"]),
                    str(data["category"]),
                    str(data["target"]),
                    data.get("target_ref"),
                    str(data["title"]),
                    str(data["rationale"]),
                    data.get("base_sha"),
                    data.get("before_text"),
                    data.get("after_text"),
                    payload_json,
                    patch_json,
                    str(data["signature"]),
                    1 if data.get("sensitive") else 0,
                    source_ids_json,
                    str(data.get("status") or "open"),
                    data.get("decided_at"),
                    data.get("decision_note"),
                    data.get("applied_ref"),
                    data.get("reverted_at"),
                    data.get("revert_note"),
                    1 if data.get("boss_notified") else 0,
                    data.get("boss_ack_at"),
                    now,
                    scope,
                    json.dumps(sources, ensure_ascii=False),
                    json.dumps(data.get("evidence") or [], ensure_ascii=False),
                    json.dumps(data.get("flags") or [], ensure_ascii=False),
                ),
            )
            self._db.commit()
            row = self._db.execute("SELECT * FROM proposals WHERE id=?", (cur.lastrowid,)).fetchone()
        return self._proposal_row(row)

    def get_proposal(self, proposal_id: int) -> dict | None:
        with self._lock:
            row = self._db.execute("SELECT * FROM proposals WHERE id=?", (int(proposal_id),)).fetchone()
        return self._proposal_row(row) if row else None

    @staticmethod
    def _filter_proposal_scope(sql, args, persona_id, scope):
        if scope is not None:
            sql += " AND scope=?"
            args.append(scope)
        if persona_id and scope == "persona":
            sql += " AND persona_id=?"
            args.append(persona_id)
        elif persona_id and scope is None:
            sql += " AND (persona_id=? OR EXISTS (SELECT 1 FROM json_each(source_persona_ids) WHERE value=?))"
            args.extend((persona_id, persona_id))
        return sql, args

    def open_proposal_titles(self, kind=None):
        sql = f"SELECT id, title, kind FROM (SELECT id, title, {_FEED_GROUP} FROM proposals WHERE target IN {REVIEW_TARGETS_SQL} AND status='open')"
        with self._lock:
            rows = self._db.execute(sql + " WHERE (? IS NULL OR kind=?) ORDER BY id DESC", (kind, kind))
            return [dict(r) for r in rows]

    def list_proposals(
        self,
        *,
        persona_id: str | None = None,
        category: str | None = None,
        status: str | None = None,
        run_id: int | None = None,
        limit: int = 200,
        order: str = "desc",
        scope: str | None = None,
        target: str | None = None,
        reviewable: bool = False,
    ) -> list[dict]:
        # reviewable: the human review queue only ever shows open Wiki/SOP items; internal
        # dedupe/auto-apply callers must still see in-flight open playbook_rule rows.
        sql = "SELECT * FROM proposals WHERE 1=1"
        args: list[Any] = []
        if reviewable:
            sql += f" AND (status!='open' OR target IN {REVIEW_TARGETS_SQL})"
        sql, args = self._filter_proposal_scope(sql, args, persona_id, scope)
        if target:
            sql += " AND target=?"
            args.append(target)
        if category:
            sql += " AND category=?"
            args.append(category)
        if status:
            sql += " AND status=?"
            args.append(status)
        if run_id is not None:
            sql += " AND run_id=?"
            args.append(int(run_id))
        direction = "ASC" if str(order).lower() == "asc" else "DESC"
        args.append(max(1, int(limit)))
        with self._lock:
            rows = self._db.execute(f"{sql} ORDER BY id {direction} LIMIT ?", args).fetchall()
        return [self._proposal_row(r) for r in rows]

    def update_proposal(self, proposal_id: int, **fields: Any) -> dict | None:
        allowed = {
            "status", "decided_at", "decision_note", "applied_ref", "applied_patch",
            "reverted_at", "revert_note", "boss_notified", "boss_ack_at",
            "base_sha", "before_text", "after_text", "payload", "title", "rationale", "sensitive",
            "scope", "source_persona_ids", "source_annotation_ids", "evidence", "flags",
        }
        updates: list[str] = []
        args: list[Any] = []
        for key, val in fields.items():
            if key not in allowed:
                raise ValueError(f"不支持更新 proposals 字段：{key}")
            if key in ("payload", "applied_patch", "source_persona_ids", "source_annotation_ids", "evidence", "flags") and val is not None and not isinstance(val, str):
                val = json.dumps(val, ensure_ascii=False)
            elif key in ("sensitive", "boss_notified"):
                val = 1 if val else 0
            updates.append(f"{key}=?")
            args.append(val)
        if not updates:
            return self.get_proposal(proposal_id)
        args.append(int(proposal_id))
        with self._lock:
            self._db.execute(f"UPDATE proposals SET {', '.join(updates)} WHERE id=?", args)
            self._db.commit()
            row = self._db.execute("SELECT * FROM proposals WHERE id=?", (int(proposal_id),)).fetchone()
        return self._proposal_row(row) if row else None

    def find_proposal_by_signature(
        self,
        persona_id: str,
        signature: str,
        *,
        statuses: tuple[str, ...] | list[str] | None = None,
        scope: str | None = None,
    ) -> dict | None:
        sql, args = self._filter_proposal_scope(
            "SELECT * FROM proposals WHERE signature=?", [signature], persona_id, scope,
        )
        if statuses:
            placeholders = ",".join("?" for _ in statuses)
            sql += f" AND status IN ({placeholders})"
            args.extend(statuses)
        with self._lock:
            row = self._db.execute(sql + " ORDER BY id DESC LIMIT 1", args).fetchone()
        return self._proposal_row(row) if row else None

    def boss_feed(self, hours: int) -> dict:
        with self._lock, self._db:
            self._db.execute("BEGIN")
            now = time.time()
            since = now - hours * 3600
            counts = self._db.execute(f"""
                WITH pending AS (
                    SELECT {_FEED_GROUP}, boss_ack_at, sensitive, payload, flags
                    FROM proposals WHERE target IN {REVIEW_TARGETS_SQL} AND status='open'
                )
                SELECT kind, group_pid AS persona_id, COUNT(*) AS open, SUM(boss_ack_at IS NULL) AS unacked,
                       SUM(CASE WHEN sensitive=1 OR json_extract(payload,'$.data_source_issue')=1
                           OR json_extract(payload,'$.action') IN ('conflict','commitment')
                           OR EXISTS (SELECT 1 FROM json_each(flags)
                                      WHERE value IN ('conflict','commitment','data_source_issue'))
                           THEN 1 ELSE 0 END) AS urgent
                FROM pending GROUP BY kind, group_pid
            """).fetchall()

            alerts = self._db.execute(f"""
                SELECT id, run_id, persona_id, persona_version, scope, target, target_ref, title,
                       rationale, sensitive, flags, payload, before_text, after_text, status,
                       boss_ack_at, source_annotation_ids, created_at,
                       CASE WHEN status='open' THEN boss_ack_at
                            ELSE COALESCE(reverted_at, decided_at) END AS handled_at
                FROM proposals WHERE id IN (
                    SELECT id FROM proposals WHERE target IN {REVIEW_TARGETS_SQL} AND boss_notified=1 AND status='open' AND boss_ack_at IS NULL
                    UNION ALL
                    SELECT id FROM proposals WHERE target IN {REVIEW_TARGETS_SQL} AND boss_notified=1 AND status='open' AND boss_ack_at>=?
                    UNION ALL
                    SELECT id FROM proposals WHERE target IN {REVIEW_TARGETS_SQL} AND boss_notified=1 AND status!='open'
                        AND COALESCE(reverted_at, decided_at)>=?
                )
                ORDER BY created_at DESC, id DESC
            """, (since, since)).fetchall()

            digests = self._db.execute(f"""
                WITH candidates AS (
                    SELECT {_FEED_GROUP}, id, title, status, created_at,
                           CASE WHEN status='open' THEN boss_ack_at
                                ELSE COALESCE(reverted_at, decided_at) END AS handled
                    FROM proposals WHERE id IN (
                        SELECT id FROM proposals WHERE target IN {REVIEW_TARGETS_SQL} AND boss_notified=0 AND status='open'
                        UNION ALL
                        SELECT id FROM proposals WHERE target IN {REVIEW_TARGETS_SQL} AND boss_notified=0 AND status!='open'
                            AND COALESCE(reverted_at, decided_at)>=?
                    )
                ), ranked AS (
                    SELECT *, ROW_NUMBER() OVER (
                        PARTITION BY kind, group_pid, status ORDER BY created_at DESC, id DESC
                    ) AS position FROM candidates
                    ORDER BY kind, group_pid, status, created_at DESC, id DESC
                )
                SELECT kind, group_pid AS persona_id, SUM(status='open') AS open,
                       SUM(status='open' AND handled IS NULL) AS unacked,
                       SUM(status='accepted') AS accepted, SUM(status='rejected') AS rejected,
                       SUM(status IN ('reverted','stale')) AS other,
                       json_group_array(title) FILTER (WHERE status='open' AND position<=3) AS titles,
                       json_group_array(id) FILTER (WHERE status='open') AS open_ids,
                       MAX(created_at) AS latest_at,
                       CASE WHEN SUM(status='open' AND handled IS NULL)=0 THEN MAX(handled) END AS handled_at
                FROM ranked GROUP BY kind, group_pid HAVING unacked>0 OR MAX(handled)>=?
            """, (since, since)).fetchall()
            customers = self._db.execute(f"""
                SELECT o.contact_id, o.outcome, o.handled_at FROM boss_customer_outcomes o
                JOIN conversations c ON c.contact_id=o.contact_id
                WHERE o.handled_at>=? AND c.source='live' AND NOT {_NEEDS_FOLLOWUP}
                ORDER BY o.handled_at DESC LIMIT 100
            """, (since,)).fetchall()

        alert_rows = [dict(row) for row in alerts]
        for row in alert_rows:
            for field in ("payload", "flags", "source_annotation_ids"):
                row[field] = json.loads(row[field])
        return {
            "generated_at": now, "window_start": since,
            "counts": [dict(row) for row in counts],
            "alerts": alert_rows,
            "digests": [{**row, "titles": json.loads(row["titles"]), "open_ids": json.loads(row["open_ids"])}
                        for row in digests],
            "customers": [dict(row) for row in customers],
        }

    def set_boss_acks(self, proposal_ids: list[int], acked: bool) -> dict:
        ids = list(dict.fromkeys(proposal_ids))
        with self._lock, self._db:
            self._db.execute("BEGIN IMMEDIATE")
            rows = {r["id"]: r for r in self._db.execute(f"""
                SELECT id, persona_id, status, boss_ack_at FROM proposals
                WHERE target IN {REVIEW_TARGETS_SQL} AND id IN (SELECT value FROM json_each(?))
            """, (json.dumps(ids),))}
            updated = []
            skipped = []
            for proposal_id in ids:
                row = rows.get(proposal_id)
                if row is None or row["status"] != "open":
                    skipped.append({"id": proposal_id, "reason": "not_found" if row is None else "not_open"})
                elif (row["boss_ack_at"] is not None) != acked:
                    updated.append(proposal_id)
            if updated:
                self._db.execute("""
                    UPDATE proposals SET boss_ack_at=CASE WHEN ? THEN COALESCE(boss_ack_at, ?) END
                    WHERE status='open' AND id IN (SELECT value FROM json_each(?))
                """, (acked, time.time(), json.dumps(updated)))
        if updated:
            first = updated[0]
            self.publish({"type": "boss_alert", "proposal_id": first, "persona_id": rows[first]["persona_id"],
                          "proposal_ids": updated, "acked": acked})
        return {"updated_ids": updated, "skipped": skipped}

    def list_boss_alerts(
        self,
        *,
        include_acked: bool = False,
        status: str | None = None,
        limit: int = 100,
    ) -> list[dict]:
        sql = f"SELECT * FROM proposals WHERE target IN {REVIEW_TARGETS_SQL} AND boss_notified=1"
        if status == "all":
            pass
        elif status == "open":
            sql += " AND status='open'"
            if not include_acked:
                sql += " AND boss_ack_at IS NULL"
        else:
            if not include_acked:
                sql += " AND boss_ack_at IS NULL AND status='open'"
        with self._lock:
            rows = self._db.execute(sql + " ORDER BY id DESC LIMIT ?", (max(1, int(limit)),)).fetchall()
        return [self._proposal_row(r) for r in rows]

    def ack_boss_alert(self, proposal_id: int) -> dict | None:
        now = time.time()
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM proposals WHERE id=? AND boss_notified=1",
                (int(proposal_id),),
            ).fetchone()
            if row is None:
                return None
            self._db.execute(
                "UPDATE proposals SET boss_ack_at=COALESCE(boss_ack_at, ?) WHERE id=?",
                (now, int(proposal_id)),
            )
            self._db.commit()
            updated = self._db.execute("SELECT * FROM proposals WHERE id=?", (int(proposal_id),)).fetchone()
        return self._proposal_row(updated) if updated else None

    @staticmethod
    def _row(row: sqlite3.Row) -> dict:
        d = dict(row)
        d["meta"] = json.loads(d.get("meta") or "{}")
        return d
