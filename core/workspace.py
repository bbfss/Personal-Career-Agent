"""工作区：wiki、技能与客户档案都是带 YAML 头部的 Markdown，人能直接读改，程序按字段读写。

目录约定（真实数据放 workspace/，不入库；演示数据见 examples/workspace/）：
  wiki/*.md                通用知识（招聘政策、FAQ、话术…）
  wiki/jobs/<id>.md        岗位：头部字段见 JOB_FIELDS，正文为岗位详情
  skills/<id>/SKILL.md     业务技能 SOP：头部含 name/description/enabled/tools，正文为分步流程
  clients/<id>.md          客户（骑手候选人）档案：头部字段由 clients/_schema.yaml 定义
  clients/_schema.yaml     客户字段定义：name/label/type/options/editable
  files/                   可以发给客户的文件（send_file 只允许发这里面的）
"""

from __future__ import annotations

import os
import math
import re
import shutil
import threading
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from typing import Any

import yaml

from .workspace_config import NICKNAME_FIELD, config
from .workspace_files import recover

_FRONT = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?(.*)\Z", re.S)
_SKILL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")

DOMAIN_SENSITIVE_KEYWORDS = (
    "价格", "单价", "费用", "报价", "押金", "退款", "赔付", "薪资", "薪酬", "工资", "补贴", "佣金", "报销", "折扣",
    "返现", "违约金", "免费", "免押", "包吃", "包住", "借支", "奖励", "结算", "优惠", "减免",
)

# 岗位头部字段（知识库检索与岗位页使用这些名字）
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


def parse_wiki(path: Path, *, actor="human", metadata_only=False) -> Doc | None:
    """Check visibility in frontmatter before consuming the document body."""
    with path.open(encoding="utf-8") as stream:
        first = stream.readline()
        meta = {}
        if first.rstrip() == "---":
            lines = []
            for line in stream:
                if line.rstrip() == "---":
                    parsed = yaml.safe_load("".join(lines))
                    meta = parsed if isinstance(parsed, dict) else {}
                    break
                lines.append(line)
            else:
                stream.seek(0)
        else:
            stream.seek(0)
        if actor != "human" and meta.get("agent_access") is False:
            return None
        return Doc(path, meta, "" if metadata_only else stream.read())


def dump_wiki(doc: Doc) -> str:
    head = yaml.safe_dump(doc.meta, allow_unicode=True, sort_keys=False).rstrip()
    return f"---\n{head}\n---\n{doc.body}"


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
        self._lock = threading.RLock()
        self._staff = None
        self._staff_store = None

    def staff_registry(self, store):
        from .agent_registry import Staff
        if store is None:
            return Staff(self.root)
        with self._lock:
            if self._staff_store is not store:
                self._staff = Staff(self.root, store)
                self._staff_store = store
            return self._staff

    @contextmanager
    def transaction(self):
        with self._lock:
            recover(self.root)
            yield

    @property
    def preset(self):
        return config(self.root)["preset"]

    def wiki_path(self, rel: str, *, write=False, allow_jobs=False) -> Path:
        parts = rel.split("/")
        if (not rel.endswith(".md") or chr(92) in rel or ":" in rel or any(ord(c) < 32 or ord(c) == 127 for c in rel)
                or any(not p or p.startswith(".") for p in parts) or parts[0] == "_tables"
                or (write and not allow_jobs and parts[0] == "jobs")):
            raise ValueError("非法或只读的知识库路径")
        path = self.wiki_dir
        for part in parts:
            if path.is_symlink():
                raise ValueError("非法的知识库链接")
            path = path / part
        if path.is_symlink():
            raise ValueError("非法的知识库链接")
        return path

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

    @property
    def skills_dir(self) -> Path:
        return self.root / "skills"

    def domain(self) -> dict[str, Any]:
        path = self.root / "domain.yaml"
        raw = yaml.safe_load(path.read_text(encoding="utf-8")) if path.is_file() else {}
        config = raw if isinstance(raw, dict) else {}
        defaults = {"industry": "", "customer_label": "客户", "staff_label": "员工"}
        domain: dict[str, Any] = {
            key: str(config.get(key) or default).strip() or default
            for key, default in defaults.items()
        }
        keywords = config.get("sensitive_keywords")
        domain["sensitive_keywords"] = (
            [word.strip() for word in keywords if isinstance(word, str) and word.strip()]
            if isinstance(keywords, list) else list(DOMAIN_SENSITIVE_KEYWORDS)
        )
        return domain

    # ---- wiki ----
    def wiki_docs(self, *, actor="human", metadata_only=False, jobs_only=False) -> list[Doc]:
        with self.transaction():
            docs = []
            paths = self.jobs_dir.glob("*.md") if jobs_only else self.wiki_dir.rglob("*.md")
            for path in sorted(paths):
                try:
                    self.wiki_path(path.relative_to(self.wiki_dir).as_posix())
                except ValueError:
                    continue
                if path.is_file():
                    doc = parse_wiki(path, actor=actor, metadata_only=metadata_only)
                    if doc is not None:
                        docs.append(doc)
            return docs

    def jobs(self, *, actor="human") -> list[Doc]:
        return self.wiki_docs(actor=actor, jobs_only=True)

    # ---- skills ----
    def skill_path(self, skill_id: str) -> Path:
        if not _SKILL_ID.fullmatch(skill_id or ""):
            raise ValueError(f"非法技能编号：{skill_id!r}")
        if self.skills_dir.is_symlink():
            raise ValueError("非法技能目录")
        root = self.skills_dir.resolve()
        if self.root.resolve() not in root.parents:
            raise ValueError("非法技能目录")
        skill_dir = self.skills_dir / skill_id
        path = skill_dir / "SKILL.md"
        if skill_dir.is_symlink() or path.is_symlink():
            raise ValueError(f"非法技能路径：{skill_id!r}")
        resolved = path.resolve()
        if root not in resolved.parents or resolved.parent.parent != root:
            raise ValueError(f"非法技能路径：{skill_id!r}")
        return path

    @staticmethod
    def _skill_tools(raw: Any) -> list[str]:
        if raw in (None, ""):
            return []
        if isinstance(raw, str):
            raw = [s.strip() for s in raw.split(",")]
        if not isinstance(raw, list) or any(not isinstance(s, str) for s in raw):
            raise ValueError("tools 需要是工具名列表")
        out: list[str] = []
        for item in raw:
            t = item.strip()
            if t and t not in out:
                out.append(t)
        return out

    @classmethod
    def _skill_payload(cls, skill_id: str, doc: Doc, full: bool = True) -> dict[str, Any]:
        meta = doc.meta or {}
        raw_tools = meta.get("tools")
        tools = [str(s).strip() for s in raw_tools if str(s).strip()] if isinstance(raw_tools, list) else []
        data: dict[str, Any] = {
            "id": skill_id,
            "name": str(meta.get("name") or skill_id).strip() or skill_id,
            "description": str(meta.get("description") or "").strip(),
            "enabled": meta.get("enabled", True) is not False,
            "tools": tools,
        }
        if full:
            data["body"] = doc.body
        return data

    def skills(self, enabled_only: bool = False, full: bool = False) -> list[dict[str, Any]]:
        if not self.skills_dir.exists() or self.skills_dir.is_symlink():
            return []
        root = self.skills_dir.resolve()
        if self.root.resolve() not in root.parents:
            return []
        out: list[dict[str, Any]] = []
        for d in sorted(self.skills_dir.iterdir()):
            if not d.is_dir() or d.is_symlink() or not _SKILL_ID.fullmatch(d.name):
                continue
            p = d / "SKILL.md"
            if not p.is_file() or p.is_symlink() or root not in p.resolve().parents:
                continue
            item = self._skill_payload(d.name, parse_doc(p), full=full)
            if not enabled_only or item["enabled"]:
                out.append(item)
        return out

    def skill(self, skill_id: str) -> dict[str, Any] | None:
        p = self.skill_path(skill_id)
        return self._skill_payload(skill_id, parse_doc(p), full=True) if p.is_file() else None

    def create_skill(self, skill_id: str, fields: dict[str, Any]) -> dict[str, Any]:
        path = self.skill_path(skill_id)
        name = str(fields.get("name") or "").strip()
        if not name:
            raise ValueError("技能名称不能为空")
        meta = {
            "name": name,
            "description": str(fields.get("description") or "").strip(),
            "enabled": fields.get("enabled", True) is not False,
            "tools": self._skill_tools(fields.get("tools")),
        }
        body = str(fields.get("body") or "")
        with self._lock:
            if path.exists():
                raise FileExistsError(f"技能已存在：{skill_id}")
            path.parent.mkdir(parents=True, exist_ok=True)
            write_doc(Doc(path, meta, body))
        return self._skill_payload(skill_id, parse_doc(path), full=True)

    def update_skill(self, skill_id: str, fields: dict[str, Any]) -> dict[str, Any]:
        path = self.skill_path(skill_id)
        with self._lock:
            if not path.is_file():
                raise KeyError(f"技能不存在：{skill_id}")
            doc = parse_doc(path)
            cur = self._skill_payload(skill_id, doc, full=True)
            name = str(fields["name"]).strip() if "name" in fields and fields["name"] is not None else cur["name"]
            if not name:
                raise ValueError("技能名称不能为空")
            description = (str(fields["description"] or "").strip()
                           if "description" in fields and fields["description"] is not None else cur["description"])
            enabled = bool(fields["enabled"]) if "enabled" in fields and fields["enabled"] is not None else cur["enabled"]
            tools = self._skill_tools(fields["tools"]) if "tools" in fields and fields["tools"] is not None else cur["tools"]
            body = str(fields["body"]) if "body" in fields and fields["body"] is not None else doc.body
            extra = {k: v for k, v in (doc.meta or {}).items() if k not in {"name", "description", "enabled", "tools"}}
            meta = {"name": name, "description": description, "enabled": enabled, "tools": tools, **extra}
            write_doc(Doc(path, meta, body))
        return self._skill_payload(skill_id, parse_doc(path), full=True)

    def delete_skill(self, skill_id: str) -> None:
        path = self.skill_path(skill_id)
        with self._lock:
            if not path.is_file():
                raise KeyError(f"技能不存在：{skill_id}")
            shutil.rmtree(path.parent)

    # ---- 客户 ----
    def client_schema(self) -> list[dict[str, Any]]:
        with self.transaction():
            p = self.clients_dir / "_schema.yaml"
            data = yaml.safe_load(p.read_text(encoding="utf-8")) if p.exists() else {}
            fields = list((data or {}).get("fields", []))
            if fields and not any(isinstance(f, dict) and f.get("name") == "nickname" for f in fields):
                idx = next((i + 1 for i, f in enumerate(fields) if isinstance(f, dict) and f.get("name") == "name"), 1)
                fields.insert(min(idx, len(fields)), dict(NICKNAME_FIELD))
            return fields

    def client_path(self, client_id: str) -> Path:
        if not re.fullmatch(r"[\w\-.]+", client_id) or client_id.startswith("."):
            raise ValueError(f"非法客户编号：{client_id!r}")
        path = self.clients_dir / f"{client_id}.md"
        if path.is_symlink():
            raise ValueError(f"非法客户档案路径：{client_id!r}")
        return path

    def clients(self) -> list[Doc]:
        with self.transaction():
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
        with self.transaction():
            p = self.client_path(client_id)
            return parse_doc(p) if p.exists() else None

    def update_client(self, client_id: str, updates: dict[str, Any], actor: str = "agent", *, ai_tool=False) -> Doc:
        """按 schema 校验后写回头部字段，并在正文末尾追加变更记录。只能改 editable 字段。"""
        with self.transaction():
            schema = {f["name"]: f for f in self.client_schema()}
            doc = self.client(client_id)
            if doc is None:
                raise KeyError(f"客户不存在：{client_id}")
            changes = []
            for key, value in updates.items():
                spec = schema.get(key)
                if spec is None:
                    raise ValueError(f"未知字段：{key}")
                if spec.get("hidden") or not spec.get("editable", False) or ((ai_tool or actor != "human") and not ai_writable(spec)):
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

    def set_client_system_field(self, client_id: str, key: str, value: Any) -> bool:
        """同步写入受信任的系统只读档案字段（如渠道昵称），值未变时不写盘也不刷变更记录。"""
        with self.transaction():
            doc = self.client(client_id)
            if doc is None:
                return False
            if doc.meta.get(key) == value:
                return False
            doc.meta[key] = value
            write_doc(doc)
            return True

    def safe_file(self, rel: str) -> Path:
        """send_file 只能发送 files/ 目录内的文件。"""
        p = (self.files_dir / rel).resolve()
        if self.files_dir.resolve() not in p.parents or not p.is_file():
            raise ValueError(f"文件不在可发送目录内或不存在：{rel}")
        return p


def coerce(spec: dict[str, Any], value: Any) -> Any:
    kind = spec.get("type", "string")
    if spec.get("required") and value in (None, "", []):
        raise ValueError(f"{spec['name']} 为必填字段")
    if value is None:
        return None
    if kind == "enum":
        options = spec.get("options", [])
        if value not in options:
            raise ValueError(f"{spec['name']} 只能取：{' / '.join(map(str, options))}")
        return value
    if kind == "int":
        try:
            if isinstance(value, bool) or isinstance(value, float) and not value.is_integer():
                raise ValueError
            return int(value)
        except (TypeError, ValueError):
            raise ValueError(f"{spec.get('label', spec['name'])}需要填整数") from None
    if kind == "number":
        if isinstance(value, bool) or not isinstance(value, (int, float, str)):
            raise ValueError("需要填写有限数字")
        try:
            num = float(value)
        except (TypeError, ValueError):
            raise ValueError("需要填写有限数字") from None
        if not math.isfinite(num):
            raise ValueError("需要填写有限数字")
        return num
    if kind == "bool":
        if str(value).lower() not in ("true", "false", "0", "1", "yes", "no", "是", "否"):
            raise ValueError("需要填写布尔值")
        return value if isinstance(value, bool) else str(value).lower() in {"1", "true", "yes", "是"}
    if kind == "date":
        text = value.isoformat() if isinstance(value, (date, datetime)) else str(value).strip()
        if text and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
            raise ValueError(f"{spec['name']} 日期格式应为 YYYY-MM-DD")
        return date.fromisoformat(text).isoformat() if text else None
    if kind == "list":
        if not isinstance(value, (list, str)):
            raise ValueError("需要填写列表")
        items = value if isinstance(value, list) else [s.strip() for s in str(value).split(",") if s.strip()]
        if any(not isinstance(i, str) or spec.get("options") and i not in spec["options"] for i in items):
            raise ValueError("列表选项无效")
        return items
    return str(value)


def ai_readable(field):
    return not field.get("hidden") and field.get("ai_access", "read") in ("read", "write")


def ai_writable(field):
    return ai_readable(field) and field.get("editable", False) and field.get("ai_access", "write") == "write"


def extract_wiki_sources(tool_trace: Any = None, trajectory: Any = None) -> list[str]:
    """从工具轨迹提取曾引用的 wiki 文档相对路径。"""
    import json as _json

    found: list[str] = []

    def _add(raw: Any) -> None:
        if not isinstance(raw, str):
            return
        p = raw.strip().removeprefix("wiki/")
        if p and p not in found:
            found.append(p)

    def _parse_maybe_json(val: Any) -> Any:
        if not isinstance(val, str):
            return val
        s = val.strip()
        if not s:
            return None
        try:
            return _json.loads(s)
        except Exception:
            return val

    def _inspect_result(name: str, args: Any, res: Any) -> None:
        if name not in ("read_wiki", "search_wiki"):
            return
        if name == "read_wiki" and isinstance(args, dict):
            _add(args.get("path"))
        parsed = _parse_maybe_json(res)
        if isinstance(parsed, str):
            for m in re.finditer(r'"path"\s*:\s*"([^"]+)"', parsed):
                _add(m.group(1))
            return
        inner = parsed.get("result") if isinstance(parsed, dict) and "result" in parsed else parsed
        if name == "read_wiki":
            if isinstance(inner, dict):
                _add(inner.get("path"))
            elif isinstance(parsed, dict):
                _add(parsed.get("path"))
        elif name == "search_wiki":
            items = inner if isinstance(inner, list) else None
            if isinstance(items, list):
                for item in items:
                    if isinstance(item, dict):
                        _add(item.get("path"))

    if isinstance(tool_trace, list):
        for ev in tool_trace:
            if isinstance(ev, dict):
                if isinstance(ev.get("wiki_sources"), list):
                    for s in ev["wiki_sources"]:
                        _add(s)
                _inspect_result(str(ev.get("name") or ""), ev.get("arguments"), ev.get("result"))
    if isinstance(trajectory, list):
        for msg in trajectory:
            if not isinstance(msg, dict):
                continue
            if msg.get("role") == "assistant" and isinstance(msg.get("tool_calls"), list):
                for tc in msg["tool_calls"]:
                    fn = (tc or {}).get("function") or {}
                    if fn.get("name") == "read_wiki":
                        try:
                            args = _json.loads(fn.get("arguments") or "{}")
                        except Exception:
                            args = {}
                        _inspect_result("read_wiki", args, None)
            elif msg.get("role") == "tool" and msg.get("name") in ("search_wiki", "read_wiki"):
                _inspect_result(str(msg.get("name")), None, msg.get("content"))
    return found


def private_wiki_docs(ws: Workspace) -> list[Doc]:
    """返回当前工作区所有标记为仅内部（agent_access: false）的文档。"""
    return [d for d in ws.wiki_docs(actor="human") if d.meta.get("agent_access") is False]


def _private_doc_phrases(doc: Doc) -> list[str]:
    phrases: list[str] = []

    def _keep(s: str) -> None:
        text = s.strip()
        if len(text) < 4:
            return
        if text.isdigit() and len(text) < 6:
            return
        if text not in phrases:
            phrases.append(text)

    title = str(doc.meta.get("title") or "").strip()
    if title:
        _keep(title)
    body = (doc.body or "").strip()
    if body:
        if len(body) < 12:
            if body not in phrases:
                phrases.append(body)
        for line in body.splitlines():
            clean = re.sub(r"^(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+)", "", line).strip()
            _keep(clean)
            for seg in re.split(r"[。！？!?；;：:,，、]", clean):
                _keep(seg)
                for tok in re.split(r"[\s（）()【】\[\]\"'“”‘’]+", seg):
                    _keep(tok)
    return phrases


def _has_unverifiable_wiki_trace(tool_trace: Any, trajectory: Any = None) -> bool:
    import json as _json

    if isinstance(tool_trace, list):
        for ev in tool_trace:
            if not isinstance(ev, dict):
                continue
            name = str(ev.get("name") or "")
            if name not in ("search_wiki", "read_wiki"):
                continue
            if ev.get("ok") is False:
                continue
            if isinstance(ev.get("wiki_sources"), list):
                continue
            if name == "read_wiki":
                args = ev.get("arguments")
                res = ev.get("result")
                has_path = (isinstance(args, dict) and bool(args.get("path"))) or (isinstance(res, dict) and bool(res.get("path")))
                if not has_path:
                    return True
            elif name == "search_wiki":
                res = ev.get("result")
                if res is None:
                    return True
                if isinstance(res, str):
                    if res.endswith("…") or "已截断" in res:
                        return True
                    try:
                        parsed = _json.loads(res)
                    except Exception:
                        return True
                    res = parsed.get("result") if isinstance(parsed, dict) and "result" in parsed else parsed
                if isinstance(res, list) and any(not isinstance(item, dict) or not item.get("path") for item in res):
                    return True
                if not isinstance(res, list):
                    return True
    if isinstance(trajectory, list):
        for msg in trajectory:
            if not isinstance(msg, dict):
                continue
            if msg.get("role") == "tool" and msg.get("name") in ("search_wiki", "read_wiki"):
                content = msg.get("content")
                if isinstance(content, str) and (content.endswith("…") or "已截断" in content):
                    return True
    return False


def text_references_private_wiki(
    ws: Workspace,
    payload_text: str,
    private_docs: list[Doc] | None = None,
    *,
    wiki_sources: Any = None,
    tool_trace: Any = None,
    trajectory: Any = None,
) -> bool:
    """判断草稿/标注材料是否引用了已设为仅内部的文档或数据表/隐藏字段。"""
    from . import wiki_tables

    if wiki_tables.trace_references_private_table(ws, tool_trace, trajectory):
        return True
    docs = private_wiki_docs(ws) if private_docs is None else private_docs
    if not docs:
        return False
    wiki_root = ws.wiki_dir.resolve()
    private_paths = {d.path.resolve().relative_to(wiki_root).as_posix() for d in docs}
    sources = {str(s).strip().removeprefix("wiki/") for s in (wiki_sources or ()) if str(s).strip()}
    if sources & private_paths:
        return True
    for src in extract_wiki_sources(tool_trace, trajectory):
        if src in private_paths:
            return True
    if wiki_sources is None and _has_unverifiable_wiki_trace(tool_trace, trajectory):
        return True
    blob = str(payload_text or "")
    if not blob:
        return False
    for p in private_paths:
        if p in blob:
            return True
    for d in docs:
        for phrase in _private_doc_phrases(d):
            if phrase in blob:
                return True
    return False
