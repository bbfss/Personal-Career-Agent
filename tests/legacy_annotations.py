"""Seed annotation rows the retired chat review queue used to write.

The queue's HTTP entry points are gone, but databases upgraded from older versions
still hold these rows as history and offline DPO data. Tests build them from the
retained freeze primitives instead of a production writer.
"""
from core import annotations
from data.ingest import clean_bubble_text, join_bubbles


def record_turn(store, ws, contact_id, message_id, *, bubbles=None, comment="", source="message",
                created_at=None, config=None):
    turn = annotations.resolve_turn(store, contact_id, message_id)
    cleaned = [clean_bubble_text(b) for b in bubbles or [] if clean_bubble_text(b)]
    chosen = join_bubbles(cleaned) if cleaned else None
    sample, sha, has_rewrite, eligible, reason = annotations.freeze(
        store, contact_id, turn, ws=ws, raw_chosen=chosen, has_rewrite_input=chosen is not None,
        comment=comment.strip(), config=config,
    )
    ann = store.upsert_annotation({
        "contact_id": contact_id,
        "turn_key": turn.turn_key,
        "message_ids": turn.message_ids,
        "source": source,
        "edits": [{"message_id": None, "bubbles": cleaned, "comment": None}] if cleaned else [],
        "comment": comment.strip(),
        "tool_feedback": [],
        "has_rewrite": has_rewrite,
        "dpo_eligible": eligible,
        "ineligible_reason": reason,
        "sample": sample,
        "sample_sha": sha,
        **annotations._annotation_meta(turn.meta),
    })
    if created_at is not None:
        with store._lock:
            store._db.execute("UPDATE annotations SET created_at=?, updated_at=? WHERE id=?",
                              (created_at, created_at, ann["id"]))
            store._db.commit()
        ann = store.annotation(ann["id"])
    return ann


def export(store, **params):
    """Offline DPO export, the same records `python -m data.cli export-dpo` writes."""
    return list(annotations.iter_dpo_records(store, **params))
