"""工作区：wiki 与客户档案都是带 YAML 头部的 Markdown，人能直接读改，程序按字段读写。

目录约定（真实数据放 workspace/，不入库；演示数据见 examples/workspace/）：
  wiki/*.md                通用知识（招聘政策、FAQ、话术…）
  wiki/jobs/<id>.md        岗位：头部字段见 JOB_FIELDS，正文为岗位详情
  clients/<id>.md          客户（骑手候选人）档案：头部字段由 clients/_schema.yaml 定义
  clients/_schema.yaml     客户字段定义：name/label/type/options/editable
  files/                   可以发给客户的文件（send_file 只允许发这里面的）
"""

from __future__ import annotations

import os
import re
import threading
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from typing import Any

import yaml

_FRONT = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?(.*)\Z", re.S)

# 岗位头部字段（check_job_available 依赖这些名字）
JOB_FIELDS = {
    "id": "岗位编号", "title": "岗位名称", "company": "合作方/站点", "city": "城市", "district": "区县",
    "address": "工作地点", "location": "经纬度 'lng,lat'（可空，空时按 address 地理编码）",
    "salary": "薪资描述", "shift": "班次列表", "headcount": "招聘人数（空=名额待确认）", "filled": "已招人数", "status": "open / paused / closed",
    "requirements": "要求列表", "tags": "标签列表", "updated": "更新日期",
}


@dataclass
class Doc:
    path: Path
    meta: dict[str, Any] = field(default_factory=dict)
    body: str = ""

    @property
    def id(self) -> str:
        return str(self.meta.get("id") or self.path.stem)


def parse_doc(path: Path) -> Doc:
    text = path.read_text(encoding="utf-8")
    m = _FRONT.match(text)
    if not m:
        return Doc(path, {}, text)
    meta = yaml.safe_load(m.group(1)) or {}
    return Doc(path, meta if isinstance(meta, dict) else {}, m.group(2))


def dump_doc(doc: Doc) -> str:
    head = yaml.safe_dump(doc.meta, allow_unicode=True, sort_keys=False).strip()
    return f"---\n{head}\n---\n{doc.body.lstrip()}"


def write_doc(doc: Doc) -> None:
    with NamedTemporaryFile(dir=doc.path.parent, mode="w", encoding="utf-8", delete=False) as tmp:
        temporary = Path(tmp.name)
        try:
            tmp.write(dump_doc(doc))
            tmp.close()
            temporary.replace(doc.path)
        finally:
            temporary.unlink(missing_ok=True)


class Workspace:
    def __init__(self, root: str | Path | None = None):
        self.root = Path(root or os.environ.get("PCA_WORKSPACE", "workspace")).resolve()
        self._lock = threading.Lock()

    # ---- 路径 ----
    @property
    def wiki_dir(self) -> Path:
        return self.root / "wiki"

    @property
    def jobs_dir(self) -> Path:
        return self.root / "wiki" / "jobs"

    @property
    def clients_dir(self) -> Path:
        return self.root / "clients"

    @property
    def files_dir(self) -> Path:
        return self.root / "files"

    # ---- wiki ----
    def wiki_docs(self) -> list[Doc]:
        return [parse_doc(p) for p in sorted(self.wiki_dir.rglob("*.md"))
                if self.wiki_dir.resolve() in p.resolve().parents]

    def jobs(self) -> list[Doc]:
        return [parse_doc(p) for p in sorted(self.jobs_dir.glob("*.md"))
                if self.jobs_dir.resolve() in p.resolve().parents]

    # ---- 客户 ----
    def client_schema(self) -> list[dict[str, Any]]:
        p = self.clients_dir / "_schema.yaml"
        data = yaml.safe_load(p.read_text(encoding="utf-8")) if p.exists() else {}
        return list((data or {}).get("fields", []))

    def client_path(self, client_id: str) -> Path:
        if not re.fullmatch(r"[\w\-.]+", client_id) or client_id.startswith("."):
            raise ValueError(f"非法客户编号：{client_id!r}")
        path = self.clients_dir / f"{client_id}.md"
        if path.is_symlink():
            raise ValueError(f"非法客户档案路径：{client_id!r}")
        return path

    def clients(self) -> list[Doc]:
        return [parse_doc(p) for p in sorted(self.clients_dir.glob("*.md")) if not p.is_symlink()]

    def create_client(self, client_id: str, meta: dict, body: str) -> bool:
        path = self.client_path(client_id)
        with self._lock:
            if path.exists():
                return False
            path.parent.mkdir(parents=True, exist_ok=True)
            write_doc(Doc(path, meta, body))
            return True

    def delete_client(self, client_id: str, delete_conversation) -> bool:
        path = self.client_path(client_id)
        with self._lock:
            if not path.is_file():
                return False
            with TemporaryDirectory(dir=path.parent) as trash:
                backup = path.replace(Path(trash) / path.name)
                try:
                    delete_conversation(client_id)
                except BaseException:
                    backup.replace(path)
                    raise
            return True

    def client(self, client_id: str) -> Doc | None:
        p = self.client_path(client_id)
        return parse_doc(p) if p.exists() else None

    def update_client(self, client_id: str, updates: dict[str, Any], actor: str = "agent") -> Doc:
        """按 schema 校验后写回头部字段，并在正文末尾追加变更记录。只能改 editable 字段。"""
        schema = {f["name"]: f for f in self.client_schema()}
        with self._lock:
            doc = self.client(client_id)
            if doc is None:
                raise KeyError(f"客户不存在：{client_id}")
            changes = []
            for key, value in updates.items():
                spec = schema.get(key)
                if spec is None:
                    raise ValueError(f"未知字段：{key}；可用字段：{', '.join(schema)}")
                if not spec.get("editable", False):
                    raise ValueError(f"字段不可修改：{key}")
                value = coerce(spec, value)
                old = doc.meta.get(key)
                if isinstance(old, (date, datetime)):
                    old = old.isoformat()
                if old != value:
                    doc.meta[key] = value
                    changes.append(f"{spec.get('label', key)}：{old} → {value}")
            if changes:
                stamp = datetime.now().strftime("%Y-%m-%d %H:%M")
                log = "\n".join(f"- {stamp} {actor}：{c}" for c in changes)
                body = doc.body.rstrip()
                doc.body = (body + ("\n\n## 变更记录\n" if "## 变更记录" not in body else "\n") + log + "\n")
                write_doc(doc)
            return doc

    def safe_file(self, rel: str) -> Path:
        """send_file 只能发送 files/ 目录内的文件。"""
        p = (self.files_dir / rel).resolve()
        if self.files_dir.resolve() not in p.parents or not p.is_file():
            raise ValueError(f"文件不在可发送目录内或不存在：{rel}")
        return p


def coerce(spec: dict[str, Any], value: Any) -> Any:
    kind = spec.get("type", "string")
    if value is None:
        return None
    if kind == "enum":
        options = spec.get("options", [])
        if value not in options:
            raise ValueError(f"{spec['name']} 只能取：{' / '.join(map(str, options))}")
        return value
    if kind == "int":
        try:
            return int(value)
        except (TypeError, ValueError):
            raise ValueError(f"{spec.get('label', spec['name'])}需要填整数") from None
    if kind == "bool":
        return value if isinstance(value, bool) else str(value).lower() in {"1", "true", "yes", "是"}
    if kind == "date":
        text = value.isoformat() if isinstance(value, (date, datetime)) else str(value).strip()
        if text and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
            raise ValueError(f"{spec['name']} 日期格式应为 YYYY-MM-DD")
        return text or None
    if kind == "list":
        return value if isinstance(value, list) else [s.strip() for s in str(value).split(",") if s.strip()]
    return str(value)
