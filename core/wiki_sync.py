"""多设备去中心化 Wiki 共享同步（本地优先 + 不可变操作账本 + 冲突副本 + 软删除墓碑）。

设计原则：
- 仅同步 workspace/wiki/ 下的 Markdown 文档；SOP、员工配置、渠道、密钥、会话与客户档案按设备独立。
- 本地优先：本机增删改立即落盘并记入本地 wiki_ops 账本，绝不等待离线设备，单机故障不影响全网。
- 幂等防环：每条变更拥有唯一 op_id，重复到达自动跳过；离线并发修改同一文档时保留冲突副本不静默覆盖。
- 软删除：远端删除将本机文件移入 .trash/ 可恢复，并推送右上角通知。
"""

from __future__ import annotations

import hashlib
import logging
import re
from pathlib import Path
from typing import Any
from uuid import uuid4

from .workspace import dump_wiki, parse_doc, parse_wiki
from .workspace_files import commit, local_path

log = logging.getLogger(__name__)

MAX_SYNC_BYTES = 220 * 1024
_SAFE_STEM_RE = re.compile(r"[^\w\u4e00-\u9fff-]+")


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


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


def bootstrap_local_wiki_ops(state: Any) -> int:
    """将工作区中尚未入账的存量 Wiki 文档补记为初始 create 操作，便于老节点直接参与多设备追平。"""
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


def _conflict_rel_path(rel_path: str, origin_name: str, op_id: str) -> str:
    p = Path(rel_path)
    safe_origin = _SAFE_STEM_RE.sub("", origin_name)[:12] or "peer"
    new_name = f"{p.stem}.conflict-{safe_origin}-{op_id[:6]}.md"
    return str(p.with_name(new_name).as_posix())


def _safe_wiki_dest(ws: Any, rel_path: str) -> Path | None:
    rel = str(rel_path or "").strip().lstrip("/")
    if not rel or not rel.endswith(".md") or rel.startswith(".") or ".." in Path(rel).parts:
        return None
    try:
        return ws.wiki_path(rel, write=True)
    except ValueError:
        return None


def apply_remote_ops(state: Any, ops: list[dict[str, Any]]) -> dict[str, Any]:
    """幂等应用远端同步过来的 Wiki 操作列表，支持冲突副本保护与软删除墓碑。"""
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

            content = raw_op.get("content")
            if action in ("create", "update"):
                if not isinstance(content, str) or len(content.encode("utf-8")) > MAX_SYNC_BYTES:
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

            if action in ("create", "update"):
                assert content is not None
                # 两端本就内容完全一致（如初始存量 bootstrap）：只补记账本，不产生多余提示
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
                ev: dict[str, Any] = {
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
                # 软删除墓碑：如果本地在该 op 之后已有新修改（分叉），保留本地版本避免误删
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
