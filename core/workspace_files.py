"""Atomic workspace file writes and roll-forward recovery."""

import hashlib
import json
import shutil
from pathlib import Path
from tempfile import NamedTemporaryFile
from uuid import uuid4


class Problem(ValueError):
    def __init__(self, detail, code="VALIDATION_ERROR", status=422, **data):
        super().__init__(detail)
        self.status = status
        self.payload = dict(detail=detail, code=code, data=data)


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def atomic(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as f:
        temp = Path(f.name)
        try:
            f.write(text)
            f.close()
            temp.replace(path)
        finally:
            temp.unlink(missing_ok=True)


def revision(path):
    return sha(path.read_text(encoding="utf-8") if path.exists() else "")


def local_path(root, relative):
    rel = Path(relative)
    if rel.is_absolute() or ".." in rel.parts or not rel.parts:
        raise Problem("非法工作区路径", "FORBIDDEN_PATH", 403)
    path = root
    for component in rel.parts:
        path = path / component
        if path.is_symlink():
            raise Problem("非法工作区链接", "FORBIDDEN_PATH", 403)
    return path


def recover(root):
    journal = local_path(root, ".migrations/pending.json")
    if journal.exists():
        for rel, text in json.loads(journal.read_text()):
            parts = Path(rel).parts
            book = (len(parts) == 5 and parts[0] == "agents" and parts[2] == "versions"
                    and parts[4] in {"playbook.md", "playbook_rules.json"})
            if not book and parts[:1] not in (("wiki",), ("clients",), (".requests",)):
                raise Problem("无效的迁移目标", "FORBIDDEN_PATH", 403)
            atomic(local_path(root, rel), text)
        journal.unlink()


def commit(root, writes):
    backup = local_path(root, Path(".backups") / uuid4().hex)
    entries = []
    for path, text in writes:
        rel = path.relative_to(root)
        if path.exists() and not (backup / rel).exists():
            (backup / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, backup / rel)
        entries.append((str(rel), text))
    atomic(local_path(root, ".migrations/pending.json"), json.dumps(entries, ensure_ascii=False))
    recover(root)
