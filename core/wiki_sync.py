"""多设备去中心化 Wiki 共享同步（本地优先 + 不可变操作账本 + 文档冲突副本 / 数据表逐行合并 + 软删除墓碑）。

设计原则：
- 同步 workspace/wiki/ 下的 Markdown 文档与 _tables/<id>.json 共享数据表；
  SOP、员工配置、渠道、密钥、会话与客户档案按设备独立。
- 本地优先：本机增删改立即落盘并记入本地 wiki_ops 账本，绝不等待离线设备，单机故障不影响全网。
- 幂等防环：每条变更拥有唯一 op_id，重复到达自动跳过；
  - Markdown 文档并发修改时保留冲突副本不静默覆盖；
  - 共享数据表采用确定性逐行逐字段合并（merge_table_data）与软删除墓碑，多设备并发增改删不丢行。
- 软删除：远端删除将本机文件移入 .trash/ 可恢复，并推送右上角通知。
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
from pathlib import Path
from typing import Any
from uuid import uuid4

from . import wiki_tables
from .workspace import dump_wiki, parse_doc, parse_wiki
from .workspace_files import Problem, commit, local_path

log = logging.getLogger(__name__)

MAX_SYNC_BYTES = 220 * 1024
MAX_TABLE_SYNC_BYTES = 4 * 1024 * 1024
_SAFE_STEM_RE = re.compile(r"[^\w\u4e00-\u9fff-]+")
_TABLE_REL_RE = re.compile(r"^_tables/([a-z0-9][a-z0-9_-]{0,47})\.json$")


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def is_table_rel_path(rel_path: str) -> str | None:
    rel = str(rel_path or "").strip().lstrip("/")
    m = _TABLE_REL_RE.fullmatch(rel)
    return m.group(1) if m else None


def device_identity(state: Any) -> tuple[str, str]:
    """返回本机 (device_id, device_name)。"""
    access = getattr(state, "access", None)
    did = str(getattr(access, "device_id", "") or "").strip() or "local"
    name = str(getattr(access, "name", "") or getattr(access, "device_name", "") or "").strip()
    if not name:
        device = getattr(state, "device", None)
        name = str(getattr(device, "name", "") or "").strip()
    return did, (name or "本机")


def _doc_title_and_private(path: Path, raw_text: str | None) -> tuple[str, bool]:
    if raw_text is None:
        return path.stem, False
    try:
        doc = parse_doc(path) if path.is_file() else None
    except OSError:
        doc = None
    if doc is not None:
        title = str(doc.meta.get("title") or "").strip() or path.stem
        return title, (doc.meta.get("agent_access") is False)
    m_title = re.search(r"^title:\s*(.+)$", raw_text, re.M)
    title = m_title.group(1).strip().strip("'\"") if m_title else path.stem
    is_private = bool(re.search(r"^agent_access:\s*false\s*$", raw_text, re.M | re.I))
    return title or path.stem, is_private


def _table_title_and_private(raw_text: str | None, fallback: str) -> tuple[str, bool]:
    if not raw_text:
        return fallback, False
    try:
        parsed = json.loads(raw_text)
        if isinstance(parsed, dict):
            title = str(parsed.get("title") or "").strip() or fallback
            return title, (parsed.get("agent_access") is False)
    except ValueError:
        pass
    return fallback, False


def bootstrap_local_wiki_ops(state: Any) -> int:
    """将工作区中尚未入账的存量 Wiki 文档与数据表补记为初始 create 操作，便于老节点直接参与多设备追平。"""
    ws = state.ws
    store = state.store
    did, dname = device_identity(state)
    added = 0
    for doc in ws.wiki_docs():
        rel = doc.path.relative_to(ws.wiki_dir).as_posix()
        if store.latest_wiki_op_for_path(rel) is not None:
            continue
        try:
            raw = doc.path.read_text(encoding="utf-8")
            mtime = doc.path.stat().st_mtime
        except OSError:
            continue
        if len(raw.encode("utf-8")) > MAX_SYNC_BYTES:
            continue
        title = str(doc.meta.get("title") or doc.path.stem)
        op = store.record_wiki_op(
            origin_device=did,
            origin_name=dname,
            action="create",
            path=rel,
            title=title,
            content=raw,
            content_sha=_sha(raw),
            parent_op_id="",
            created_at=mtime,
        )
        if op is not None:
            added += 1

    for path in wiki_tables.iter_table_paths(ws):
        rel = f"{wiki_tables.TABLES_DIR_NAME}/{path.name}"
        if store.latest_wiki_op_for_path(rel) is not None:
            continue
        try:
            raw = path.read_text(encoding="utf-8")
            mtime = path.stat().st_mtime
        except OSError:
            continue
        if len(raw.encode("utf-8")) > MAX_TABLE_SYNC_BYTES:
            continue
        title, _ = _table_title_and_private(raw, path.stem)
        op = store.record_wiki_op(
            origin_device=did,
            origin_name=dname,
            action="create",
            path=rel,
            title=title,
            content=raw,
            content_sha=_sha(raw),
            parent_op_id="",
            created_at=mtime,
        )
        if op is not None:
            added += 1
    return added


def record_local_op(
    state: Any,
    action: str,
    rel_path: str,
    *,
    title: str = "",
    content: str | None = None,
    actor: str = "",
) -> dict[str, Any]:
    """本机完成一次 Wiki 写/删后写入本地不可变操作账本。"""
    did, dname = device_identity(state)
    origin_name = (actor or "").strip() or dname
    prev = state.store.latest_wiki_op_for_path(rel_path)
    parent_op_id = prev["op_id"] if prev else ""
    csha = _sha(content) if content is not None else ""
    op = state.store.record_wiki_op(
        origin_device=did,
        origin_name=origin_name,
        action=action,
        path=rel_path,
        title=title,
        content=content,
        content_sha=csha,
        parent_op_id=parent_op_id,
    )
    assert op is not None
    return op


def publish_table_mutation(
    ws: Any,
    store: Any,
    table_id: str,
    *,
    action: str,
    title: str = "",
    is_private: bool = False,
    actor: str = "",
    table_row: bool = False,
    state: Any = None,
) -> dict[str, Any] | None:
    """统一记录数据表本地变更账本、推送在线对端并广播 SSE（供 REST / 助理 / AI 工具共用）。"""
    st = state if state is not None else getattr(store, "_pca_state", None)
    did, dname = device_identity(st) if st is not None else ("local", "本机")
    origin_name = (actor or "").strip() or dname
    rel = f"{wiki_tables.TABLES_DIR_NAME}/{table_id}.json"

    content: str | None = None
    final_title = (title or "").strip() or table_id
    private = bool(is_private)
    if action in ("create", "update"):
        try:
            path = wiki_tables.table_path(ws, table_id)
            raw = path.read_text(encoding="utf-8")
            if len(raw.encode("utf-8")) <= MAX_TABLE_SYNC_BYTES:
                content = raw
            parsed_title, parsed_priv = _table_title_and_private(raw, final_title)
            final_title = parsed_title
            private = parsed_priv
        except (OSError, Problem):
            content = None

    op = None
    if store is not None and hasattr(store, "record_wiki_op") and (action == "delete" or content is not None):
        prev = store.latest_wiki_op_for_path(rel)
        parent_op_id = prev["op_id"] if prev else ""
        op = store.record_wiki_op(
            origin_device=did,
            origin_name=origin_name,
            action=action,
            path=rel,
            title=final_title,
            content=content,
            content_sha=_sha(content) if content is not None else "",
            parent_op_id=parent_op_id,
        )

    if not table_row and store is not None and hasattr(store, "add_wiki_change"):
        store.add_wiki_change(action, rel, title=final_title, actor=origin_name, is_private=private)

    if store is not None and hasattr(store, "publish"):
        ev: dict[str, Any] = {
            "type": "wiki",
            "path": rel,
            "table_id": table_id,
            "action": action,
            "actor": origin_name,
            "origin_device": op["origin_device"] if op else did,
            "origin_name": op["origin_name"] if op else origin_name,
        }
        if table_row:
            ev["table_row"] = True
        if action == "delete":
            ev["deleted"] = True
        if op:
            ev["op_id"] = op["op_id"]
        if not private:
            ev["title"] = final_title
        store.publish(ev)

    if op and st is not None:
        conn = getattr(st, "connector", None)
        fn = getattr(conn, "schedule_wiki_push", None)
        if callable(fn):
            fn(op)
    return op


def _conflict_rel_path(rel_path: str, origin_name: str, op_id: str) -> str:
    p = Path(rel_path)
    safe_origin = _SAFE_STEM_RE.sub("", origin_name)[:12] or "peer"
    new_name = f"{p.stem}.conflict-{safe_origin}-{op_id[:6]}.md"
    return str(p.with_name(new_name).as_posix())


def _safe_wiki_dest(ws: Any, rel_path: str) -> Path | None:
    rel = str(rel_path or "").strip().lstrip("/")
    if not rel or rel.startswith(".") or ".." in Path(rel).parts:
        return None
    tid = is_table_rel_path(rel)
    if tid is not None:
        try:
            return wiki_tables.table_path(ws, tid)
        except Problem:
            return None
    if not rel.endswith(".md"):
        return None
    try:
        return ws.wiki_path(rel, write=True)
    except ValueError:
        return None


def _table_schema_or_meta_changed(before: dict[str, Any] | None, after: dict[str, Any]) -> bool:
    if before is None:
        return True
    for k in ("title", "description", "category", "agent_access"):
        if before.get(k) != after.get(k):
            return True
    before_fields = [{k: v for k, v in f.items() if k != "updated_at"} for f in (before.get("fields") or [])]
    after_fields = [{k: v for k, v in f.items() if k != "updated_at"} for f in (after.get("fields") or [])]
    return before_fields != after_fields


def apply_remote_ops(state: Any, ops: list[dict[str, Any]]) -> dict[str, Any]:
    """幂等应用远端同步过来的 Wiki 操作列表，支持文档冲突副本、数据表逐行合并与软删除墓碑。"""
    ws = state.ws
    store = state.store
    local_did, _ = device_identity(state)
    applied: list[dict[str, Any]] = []
    skipped = 0
    conflicts = 0
    rejected = 0

    with ws.transaction():
        for raw_op in ops or []:
            if not isinstance(raw_op, dict):
                rejected += 1
                continue
            op_id = str(raw_op.get("op_id") or "").strip()
            action = str(raw_op.get("action") or "").strip()
            rel = str(raw_op.get("path") or "").strip()
            origin_device = str(raw_op.get("origin_device") or "").strip()
            origin_name = str(raw_op.get("origin_name") or "").strip() or "其他设备"
            try:
                origin_seq = int(raw_op.get("origin_seq") or 0)
            except (TypeError, ValueError):
                rejected += 1
                continue
            if not op_id or action not in ("create", "update", "delete") or not origin_device or origin_seq <= 0:
                rejected += 1
                continue
            if origin_device == local_did or store.has_wiki_op(op_id):
                skipped += 1
                continue
            dest = _safe_wiki_dest(ws, rel)
            if dest is None:
                rejected += 1
                continue

            table_id = is_table_rel_path(rel)
            size_cap = MAX_TABLE_SYNC_BYTES if table_id is not None else MAX_SYNC_BYTES

            content = raw_op.get("content")
            if action in ("create", "update"):
                if not isinstance(content, str) or len(content.encode("utf-8")) > size_cap:
                    rejected += 1
                    continue
                csha = str(raw_op.get("content_sha") or "") or _sha(content)
            else:
                content = None
                csha = ""

            parent_op_id = str(raw_op.get("parent_op_id") or "")
            title = str(raw_op.get("title") or "").strip() or dest.stem
            created_at = raw_op.get("created_at")
            try:
                ts = float(created_at) if created_at is not None else None
            except (TypeError, ValueError):
                ts = None

            latest = store.latest_wiki_op_for_path(rel)
            existing_text = None
            if dest.is_file():
                try:
                    existing_text = dest.read_text(encoding="utf-8")
                except OSError:
                    existing_text = None
            existing_sha = _sha(existing_text) if existing_text is not None else ""

            # ---- 分支 A：共享数据表（_tables/<id>.json）逐行逐字段合并 ----
            if table_id is not None:
                if action in ("create", "update"):
                    assert content is not None
                    try:
                        remote_data = wiki_tables.parse_sync_table(content, expected_id=table_id)
                    except (ValueError, Problem):
                        rejected += 1
                        continue
                    if existing_text is not None and existing_sha == csha:
                        store.record_wiki_op(
                            origin_device=origin_device,
                            origin_name=origin_name,
                            action=action,
                            path=rel,
                            title=remote_data["title"],
                            content=content,
                            content_sha=csha,
                            parent_op_id=parent_op_id,
                            op_id=op_id,
                            origin_seq=origin_seq,
                            created_at=ts,
                        )
                        skipped += 1
                        continue

                    local_data: dict[str, Any] | None = None
                    if existing_text is not None:
                        try:
                            local_data = wiki_tables._read_raw(dest)
                        except (OSError, ValueError, Problem):
                            local_data = None

                    if local_data is not None:
                        local_ts = float((latest or {}).get("created_at") or 0.0)
                        final_data = wiki_tables.merge_table_data(
                            local_data,
                            remote_data,
                            local_ts=local_ts,
                            remote_ts=ts or 0.0,
                        )
                    else:
                        final_data = remote_data

                    serialized = json.dumps(final_data, ensure_ascii=False, indent=2) + "\n"
                    commit(ws.root, [(dest, serialized)])
                    wiki_tables.invalidate_cache(dest)
                    final_title = str(final_data.get("title") or title)
                    is_private = final_data.get("agent_access") is False
                    meta_changed = _table_schema_or_meta_changed(local_data, final_data)
                    is_row_only = (action == "update" and not meta_changed)

                    saved = store.record_wiki_op(
                        origin_device=origin_device,
                        origin_name=origin_name,
                        action=action,
                        path=rel,
                        title=final_title,
                        content=content,
                        content_sha=csha,
                        parent_op_id=parent_op_id,
                        op_id=op_id,
                        origin_seq=origin_seq,
                        created_at=ts,
                    )
                    if saved is None:
                        skipped += 1
                        continue
                    if not is_row_only and hasattr(store, "add_wiki_change"):
                        store.add_wiki_change(
                            action,
                            rel,
                            title=final_title,
                            actor=origin_name,
                            is_private=is_private,
                        )
                    ev: dict[str, Any] = {
                        "type": "wiki",
                        "path": rel,
                        "table_id": table_id,
                        "action": action,
                        "actor": origin_name,
                        "origin_device": origin_device,
                        "origin_name": origin_name,
                        "op_id": op_id,
                        "remote": True,
                    }
                    if is_row_only:
                        ev["table_row"] = True
                    if not is_private:
                        ev["title"] = final_title
                    store.publish(ev)
                    applied.append({"op_id": op_id, "path": rel, "action": action, "conflict": False})
                else:
                    diverged = (
                        existing_text is not None
                        and latest is not None
                        and latest["op_id"] != parent_op_id
                        and (
                            store.has_unseen_wiki_ops_on_path(rel, parent_op_id, origin_device)
                            if hasattr(store, "has_unseen_wiki_ops_on_path")
                            else True
                        )
                    )
                    if diverged:
                        store.record_wiki_op(
                            origin_device=origin_device,
                            origin_name=origin_name,
                            action="delete",
                            path=rel,
                            title=title,
                            content=None,
                            content_sha="",
                            parent_op_id=parent_op_id,
                            op_id=op_id,
                            origin_seq=origin_seq,
                            created_at=ts,
                        )
                        conflicts += 1
                        skipped += 1
                        continue

                    final_title, is_private = _table_title_and_private(existing_text, title)
                    if dest.is_file():
                        trash = local_path(ws.root, Path(".trash") / uuid4().hex / rel)
                        trash.parent.mkdir(parents=True, exist_ok=True)
                        dest.replace(trash)
                        wiki_tables.invalidate_cache(dest)

                    saved = store.record_wiki_op(
                        origin_device=origin_device,
                        origin_name=origin_name,
                        action="delete",
                        path=rel,
                        title=final_title,
                        content=None,
                        content_sha="",
                        parent_op_id=parent_op_id,
                        op_id=op_id,
                        origin_seq=origin_seq,
                        created_at=ts,
                    )
                    if saved is None:
                        skipped += 1
                        continue
                    if hasattr(store, "add_wiki_change"):
                        store.add_wiki_change("delete", rel, title=final_title, actor=origin_name, is_private=is_private)
                    ev = {
                        "type": "wiki",
                        "path": rel,
                        "table_id": table_id,
                        "action": "delete",
                        "deleted": True,
                        "actor": origin_name,
                        "origin_device": origin_device,
                        "origin_name": origin_name,
                        "op_id": op_id,
                        "remote": True,
                    }
                    if not is_private:
                        ev["title"] = final_title
                    store.publish(ev)
                    applied.append({"op_id": op_id, "path": rel, "action": "delete", "conflict": False})
                continue

            # ---- 分支 B：Markdown 知识库文档（冲突副本保护） ----
            if action in ("create", "update"):
                assert content is not None
                if existing_text is not None and existing_sha == csha:
                    store.record_wiki_op(
                        origin_device=origin_device,
                        origin_name=origin_name,
                        action=action,
                        path=rel,
                        title=title,
                        content=content,
                        content_sha=csha,
                        parent_op_id=parent_op_id,
                        op_id=op_id,
                        origin_seq=origin_seq,
                        created_at=ts,
                    )
                    skipped += 1
                    continue

                is_conflict = (
                    existing_text is not None
                    and latest is not None
                    and latest["op_id"] != parent_op_id
                    and existing_sha != csha
                )
                target_rel = _conflict_rel_path(rel, origin_name, op_id) if is_conflict else rel
                target_dest = _safe_wiki_dest(ws, target_rel)
                if target_dest is None:
                    rejected += 1
                    continue

                commit(ws.root, [(target_dest, content)])
                doc = parse_wiki(target_dest, actor="human")
                final_title = str(doc.meta.get("title") or title) if doc else title
                is_private = bool(doc and doc.meta.get("agent_access") is False)
                if is_conflict and doc is not None:
                    doc.meta["title"] = f"{final_title}（冲突副本 · {origin_name}）"
                    final_title = doc.meta["title"]
                    commit(ws.root, [(target_dest, dump_wiki(doc))])
                    conflicts += 1

                saved = store.record_wiki_op(
                    origin_device=origin_device,
                    origin_name=origin_name,
                    action=action,
                    path=rel,
                    title=final_title,
                    content=content,
                    content_sha=csha,
                    parent_op_id=parent_op_id,
                    op_id=op_id,
                    origin_seq=origin_seq,
                    created_at=ts,
                )
                if saved is None:
                    skipped += 1
                    continue
                if hasattr(store, "add_wiki_change"):
                    store.add_wiki_change(
                        "create" if is_conflict else action,
                        target_rel,
                        title=final_title,
                        actor=origin_name,
                        is_private=is_private,
                    )
                ev = {
                    "type": "wiki",
                    "path": target_rel,
                    "action": action,
                    "actor": origin_name,
                    "origin_device": origin_device,
                    "origin_name": origin_name,
                    "op_id": op_id,
                    "remote": True,
                }
                if not is_private:
                    ev["title"] = final_title
                if is_conflict:
                    ev["conflict"] = True
                store.publish(ev)
                applied.append({"op_id": op_id, "path": target_rel, "action": action, "conflict": is_conflict})
            else:
                if existing_text is not None and latest is not None and latest["op_id"] != parent_op_id:
                    store.record_wiki_op(
                        origin_device=origin_device,
                        origin_name=origin_name,
                        action="delete",
                        path=rel,
                        title=title,
                        content=None,
                        content_sha="",
                        parent_op_id=parent_op_id,
                        op_id=op_id,
                        origin_seq=origin_seq,
                        created_at=ts,
                    )
                    conflicts += 1
                    skipped += 1
                    continue

                is_private = False
                final_title = title
                if dest.is_file():
                    final_title, is_private = _doc_title_and_private(dest, existing_text)
                    trash = local_path(ws.root, Path(".trash") / uuid4().hex / rel)
                    trash.parent.mkdir(parents=True, exist_ok=True)
                    dest.replace(trash)

                saved = store.record_wiki_op(
                    origin_device=origin_device,
                    origin_name=origin_name,
                    action="delete",
                    path=rel,
                    title=final_title,
                    content=None,
                    content_sha="",
                    parent_op_id=parent_op_id,
                    op_id=op_id,
                    origin_seq=origin_seq,
                    created_at=ts,
                )
                if saved is None:
                    skipped += 1
                    continue
                if hasattr(store, "add_wiki_change"):
                    store.add_wiki_change("delete", rel, title=final_title, actor=origin_name, is_private=is_private)
                ev = {
                    "type": "wiki",
                    "path": rel,
                    "action": "delete",
                    "deleted": True,
                    "actor": origin_name,
                    "origin_device": origin_device,
                    "origin_name": origin_name,
                    "op_id": op_id,
                    "remote": True,
                }
                if not is_private:
                    ev["title"] = final_title
                store.publish(ev)
                applied.append({"op_id": op_id, "path": rel, "action": "delete", "conflict": False})

    return {
        "applied": len(applied),
        "skipped": skipped,
        "conflicts": conflicts,
        "rejected": rejected,
        "items": applied,
    }
