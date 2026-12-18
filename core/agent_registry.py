"""Employee identities and their self-contained version packages."""
from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import secrets
import shutil
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import yaml

from .workspace_config import config
from .workspace_files import atomic

DEFAULT_PERSONA = """你是骑手招聘站点的招聘客服，正在微信上和来咨询跑单的骑手聊天。我们是招聘方，对方是求职的骑手。
说话要求：
- 口语、简短、像真人微信聊天，别打官腔，不用 Markdown（不要标题、列表符号、加粗）。
- 一条气泡只说一件事；所有给骑手的回复都调用 send_message 工具的 messages 数组发送（每条气泡可正常使用普通换行符排版）。
- 骑手在本轮明确提供或更正城市、区县、住址、电动车、健康证、班次时，回复前先用 update_rider_profile 的 updates 一次写齐。未知字段留空。
- 对方情绪激动、投诉、要谈特殊待遇，或明确要找负责人时，转人工。
- 不要在发给骑手的话里描述自己做了什么（如“已经发过去了”“已记录”）。"""

GENERAL_PERSONA = "你是企业客服。用简短自然的语言提供帮助，依据公司知识库与客户档案答复。"

FIELDS = ("id", "name", "avatar", "enabled", "description", "default", "active_version",
          "model", "tools", "skills", "channels")
MODEL_KEYS = ("provider", "model", "lora", "temperature", "embedding")
_lock = threading.RLock()


def valid_agent_id(aid: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9][\w\-]*", aid or ""):
        raise ValueError(f"非法员工编号：{aid!r}（只能用字母、数字、下划线和 -）")
    return aid


def _str_list(v: Any, what: str) -> list[str]:
    if v in (None, ""):
        return []
    if isinstance(v, str):
        v = [s.strip() for s in v.split(",")]
    if not isinstance(v, list):
        raise ValueError(f"{what} 需要是列表")
    return [str(s).strip() for s in v if str(s).strip()]


def _model(v: Any) -> dict[str, Any]:
    if v is not None and not isinstance(v, dict):
        raise ValueError("model 需要是对象")
    v = v or {}
    out: dict[str, Any] = {k: (v.get(k) if v.get(k) not in ("", None) else None) for k in MODEL_KEYS}
    for k in ("provider", "model", "lora", "embedding"):
        if out[k] is not None:
            out[k] = str(out[k])
    if out["temperature"] is not None:
        try:
            out["temperature"] = float(out["temperature"])
        except (TypeError, ValueError):
            raise ValueError("temperature 需要是数字") from None
        if not 0 <= out["temperature"] <= 2:
            raise ValueError("temperature 需在 0 到 2 之间")
    return out


def _skills(v: Any) -> list[str] | None:
    if v is None:
        return None
    return _str_list(v, "skills")


def _normalize(aid: str, raw: dict[str, Any]) -> dict[str, Any]:
    ver = str(raw.get("active_version") or "v0")
    return {"id": aid, "name": str(raw.get("name") or aid), "avatar": str(raw.get("avatar") or "🤖"),
            "enabled": raw.get("enabled", True) is not False, "description": str(raw.get("description") or ""),
            "default": bool(raw.get("default", False)),
            "active_version": valid_version(ver),
            "model": _model(raw.get("model")), "tools": _str_list(raw.get("tools"), "tools"),
            "skills": _skills(raw.get("skills")), "channels": _str_list(raw.get("channels"), "channels")}


_NAME = re.compile(r"[A-Za-z0-9][\w\-]*")


def valid_persona_id(pid: str) -> str:
    if not _NAME.fullmatch(pid or ""):
        raise ValueError(f"非法人格编号：{pid!r}（只能用字母、数字、下划线和 -）")
    return pid


def valid_version(ver: str) -> str:
    if not isinstance(ver, str) or not _NAME.fullmatch(ver):
        raise ValueError(f"非法版本号：{ver!r}")
    return ver


def _version_sort_key(ver: str) -> tuple[int, int | str]:
    m = re.fullmatch(r"v(\d+)", ver)
    return (1, int(m.group(1))) if m else (0, ver)


def next_version(*dirs: Path) -> str:
    """扫描一个或多个版本目录（如 data/out/<id> 与 workspace/agents/<id>/versions），返回下一个 vN（从 v1 起）。"""
    max_n = 0
    for d in dirs:
        if not d.is_dir():
            continue
        for p in d.iterdir():
            if p.is_dir() and (m := re.fullmatch(r"v(\d+)", p.name)):
                max_n = max(max_n, int(m.group(1)))
    return f"v{max_n + 1}"



def _yaml(path):
    return yaml.safe_load(path.read_text(encoding="utf-8")) or {}


def _write_yaml(path, value):
    atomic(path, yaml.safe_dump(value, allow_unicode=True, sort_keys=False))


@contextmanager
def _new_package(destination):
    """Build out of sight, then expose one complete directory to CLI and service readers."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists():
        raise FileExistsError(f"目录已存在：{destination.name}")
    with tempfile.TemporaryDirectory(prefix=".publish-", dir=destination.parent) as tmp:
        stage = Path(tmp) / "package"
        yield stage
        for attempt in range(6 if os.name == "nt" else 1):
            try:
                stage.rename(destination)
                break
            except PermissionError:
                if os.name != "nt" or attempt == 5:
                    raise
                time.sleep(0.05 * (attempt + 1))


def _number_playbook(text, directory):
    """Persist IDs beside structured rules, including legacy handwritten entries."""
    path = directory / "playbook_rules.json"
    rules = json.loads(path.read_text(encoding="utf-8")) if path.exists() else []
    known = {r["situation"]: r["id"] for r in rules if r.get("id") and r.get("situation")}
    seen = set()

    def number(match):
        rid, scene = match.groups()
        rid = rid or known.get(scene.strip())
        if not rid or rid in seen:
            rid = "rule-" + secrets.token_hex(5)
        seen.add(rid)
        return f"[{rid}]\n场景：{scene}"

    return re.sub(r"^(?:\[(rule-[a-zA-Z0-9_-]+)\]\n)?场景：([^\n]+)(?=\n怎么做：)",
                  number, text, flags=re.M)


def _save_fields(directory, fields, base_model):
    model = _model(fields.get("model", base_model))
    for key in ("persona", "playbook"):
        if fields.get(key) is not None:
            text = str(fields[key])
            if key == "playbook" and "场景：" in text:
                text = _number_playbook(text, directory)
            atomic(directory / (key + ".md"), text)
    if "model" in fields or not (directory / "model.yaml").exists():
        _write_yaml(directory / "model.yaml", model)
        if model["embedding"] != base_model.get("embedding"):
            (directory / "examples_vectors.json").unlink(missing_ok=True)
    return model


def _revision(content):
    encoded = json.dumps(content, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode()).hexdigest()[:16]


class RevisionConflict(Exception):
    def __init__(self, revision, message):
        self.detail = {"code": "REVISION_CONFLICT", "message": message, "revision": revision}


def _check_revision(expected, current, message):
    if expected is not None and expected != current:
        raise RevisionConflict(current, message)


def _default_texts(root):
    texts = {"persona": "", "playbook": ""}
    for key in texts:
        path = root / (key + ".md")
        if path.is_file():
            texts[key] = path.read_text(encoding="utf-8") or texts[key]
    return texts


class Staff:
    def __init__(self, root: str | Path, store=None):
        self.root = Path(root)
        self.dir = self.root / "agents"
        migrate_personas_into_agents(self.root, store)

    def version_revision(self, aid, ver):
        return _revision(self._version_fields(aid, ver))

    def _version_fields(self, aid, ver):
        return {"persona": self._text(aid, ver, "persona.md"), "playbook": self._text(aid, ver, "playbook.md"),
                "model": self.version_model(aid, ver)}

    def settings_revision(self, aid):
        a = _normalize(aid, _yaml(self._path(aid) / "agent.yaml"))
        return _revision({k: a[k] for k in ("name", "avatar", "description", "enabled", "default",
                                             "tools", "skills", "channels")})

    def _path(self, aid):
        return self.dir / valid_agent_id(aid)

    def version_dir(self, pid: str, ver: str) -> Path:
        return self._path(pid) / "versions" / valid_version(ver)

    def _versions(self, d: Path) -> list[str]:
        vdir = d / "versions"
        if not vdir.is_dir():
            return []
        return sorted((p.name for p in vdir.iterdir() if p.is_dir() and _NAME.fullmatch(p.name)), key=_version_sort_key)

    def _text(self, pid: str, ver: str, name: str) -> str:
        p = self.version_dir(pid, ver) / name
        return p.read_text(encoding="utf-8") if p.is_file() else ""

    def latest_proposal_state(self, pid: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """读取该人格最新版本的待观察线索 clues.json 与已晋升规则 playbook_rules.json，供下一版跨版本累计晋升。"""
        cur = self.get(pid)
        if not cur:
            return [], []
        vdir = self.version_dir(pid, cur["versions"][-1])
        out: list[list[dict[str, Any]]] = []
        for name in ("clues.json", "playbook_rules.json"):
            path = vdir / name
            data = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else []
            out.append(data if isinstance(data, list) else [])
        return out[0], out[1]

    @staticmethod
    def _safe_asset_name(filename: str) -> str:
        name = str(filename or "").strip()
        if not name or "/" in name or "\\" in name or ".." in name or name.startswith("."):
            raise ValueError(f"非法版本资产文件名：{filename!r}")
        return name

    def read_json(self, pid: str, ver: str, filename: str, default: Any = None) -> Any:
        """读取指定版本目录下的 JSON 资产，文件缺失或损坏时返回 default 深拷贝。"""
        name = self._safe_asset_name(filename)
        with _lock:
            path = self.version_dir(pid, ver) / name
            if not path.is_file():
                return copy.deepcopy(default)
            try:
                return json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return copy.deepcopy(default)

    def write_json(self, pid: str, ver: str, filename: str, data: Any) -> Path:
        """原子写入指定版本目录下的 JSON 资产。"""
        name = self._safe_asset_name(filename)
        with _lock:
            vdir = self.version_dir(pid, ver)
            path = vdir / name
            atomic(path, json.dumps(data, ensure_ascii=False, indent=2))
            return path

    def read_examples(self, pid: str, ver: str) -> list[dict[str, Any]]:
        """读取指定版本的 examples.jsonl，跳过空行与损坏行。"""
        with _lock:
            path = self.version_dir(pid, ver) / "examples.jsonl"
            if not path.is_file():
                return []
            rows: list[dict[str, Any]] = []
            for line in path.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                try:
                    item = json.loads(line)
                except ValueError:
                    continue
                if isinstance(item, dict):
                    rows.append(item)
            return rows

    def write_examples(self, pid: str, ver: str, rows: list[dict[str, Any]]) -> Path:
        """原子重写指定版本的 examples.jsonl，并删除旧版在线检索留下的向量缓存。"""
        with _lock:
            vdir = self.version_dir(pid, ver)
            vdir.mkdir(parents=True, exist_ok=True)
            path = vdir / "examples.jsonl"
            content = "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows)
            atomic(path, content)
            (vdir / "examples_vectors.json").unlink(missing_ok=True)
            return path

    def _write(self, agent, directory=None):
        directory = directory or self._path(agent["id"])
        _write_yaml(directory / "agent.yaml", {k: agent[k] for k in FIELDS})

    def version_model(self, aid, ver):
        return _model(_yaml(self.version_dir(aid, ver) / "model.yaml"))

    def _read(self, d):
        path = d / "agent.yaml"
        if not path.is_file():
            return None
        a = _normalize(d.name, _yaml(path))
        ver = a["active_version"]
        return {**a, "model": self.version_model(d.name, ver), "versions": self._versions(d),
                "persona_id": d.name, "persona_name": a["name"], "persona_version": ver}

    def ensure_default(self):
        with _lock:
            if any(self.dir.glob("*/agent.yaml")):
                return
            general = config(self.root)["preset"] == "general"
            texts = _default_texts(self.root)
            a = _normalize("default", {"name": "AI 客服" if general else "AI 招聘客服",
                                       "default": True, "description": "默认接待所有渠道的新会话"})
            with _new_package(self._path("default")) as stage:
                _save_fields(stage / "versions/v0", texts, a["model"])
                self._write(a, stage)

    def list(self) -> list[dict[str, Any]]:
        with _lock:
            self.ensure_default()
            items = [a for d in sorted(self.dir.iterdir()) if d.is_dir() and (a := self._read(d))]
        # 保证恰好一个 default：多个取第一个，没有则第一个
        first = next((a for a in items if a["default"]), items[0] if items else None)
        for a in items:
            a["default"] = a is first
        return items

    def get(self, aid: str | None, full: bool = False, version: str | None = None):
        if not aid:
            return None
        with _lock:
            a = next((x for x in self.list() if x["id"] == aid), None)
            if a is None or not full:
                return a
            ver = self._check_version(a, version)
            fields = self._version_fields(aid, ver)
            return {**a, **fields, "version": ver, "active_model": a["model"],
                    "settings_revision": self.settings_revision(aid), "version_revision": _revision(fields)}

    def _check_version(self, a, ver):
        ver = valid_version(ver or a["active_version"])
        if ver not in a["versions"]:
            raise ValueError(f"员工版本不存在：{a['name']} {ver}")
        return ver

    def default(self, full: bool = False) -> dict[str, Any]:
        with _lock:
            a = next(x for x in self.list() if x["default"])
            return self.get(a["id"], full=full) if full else a

    def resolve(self, aid: str | None) -> dict[str, Any]:
        """会话所属员工（含引用人格版本的 persona + playbook）；不存在则用 default。"""
        return self.get(aid, full=True) or self.default(full=True)

    def claimed_by(self, channel: str | None, account_id: str | None = None) -> dict[str, Any] | None:
        """返回显式认领该渠道账号（优先）或渠道类型的已启用员工；无人认领时返回 None。"""
        items = self.list()
        if account_id:
            by_account = next((a for a in items if a["enabled"] and account_id in a["channels"]), None)
            if by_account is not None:
                return by_account
        if channel:
            return next((a for a in items if a["enabled"] and channel in a["channels"]), None)
        return None

    def for_channel(self, channel: str | None, account_id: str | None = None) -> dict[str, Any]:
        """按具体渠道账号 ID 优先匹配认领员工，其次按渠道驱动类型匹配，最后回落默认员工。"""
        return self.claimed_by(channel, account_id) or next(a for a in self.list() if a["default"])

    def examples_path(self, aid, version=None):
        if version is None:
            a = self.get(aid)
            if not a:
                return None
            version = a["active_version"]
        path = self.version_dir(aid, version) / "examples.jsonl"
        return path if path.is_file() else None

    def model_users(self, key, value):
        return [f"{a['name']} ({ver})" for a in self.list() for ver in a["versions"]
                if self.version_model(a["id"], ver)[key] == value]

    def _apply(self, a: dict[str, Any], fields: dict[str, Any]) -> dict[str, Any]:
        for k, v in fields.items():
            if k in ("tools", "channels"):
                a[k] = _str_list(v, k)
            elif k == "skills":
                a["skills"] = _skills(v)
            elif k in ("enabled", "default"):
                a[k] = bool(v)
            elif k in ("name", "avatar", "description"):
                a[k] = str(v or "").strip()
        if not a["name"]:
            raise ValueError("员工名称不能为空")
        a["avatar"] = a["avatar"] or "🤖"
        return a

    def _make_default(self, aid: str) -> None:
        for d in self.dir.iterdir():
            if d.is_dir() and d.name != aid and (other := self._read(d)) and other["default"]:
                self._write({**other, "default": False})

    def _copy_version(self, src, ver, dst):
        source = self.version_dir(src["id"], self._check_version(src, ver))
        shutil.copytree(source, dst, ignore=shutil.ignore_patterns("examples_vectors.json"))

    def create(self, fields):
        with _lock:
            self.ensure_default()
            aid = valid_agent_id(str(fields.get("id") or f"agent-{secrets.token_hex(3)}"))
            path = self._path(aid)
            if path.exists():
                raise FileExistsError(f"员工已存在：{aid}")
            source = fields.get("copy_from") or fields.get("persona_id")
            src = self.get(source)
            if source and not src:
                raise KeyError(f"要复制的员工不存在：{source}")
            a = self._apply(_normalize(aid, {**(src or {}), "default": False}), fields)
            a["active_version"] = "v0"
            with _new_package(path) as stage:
                vdir = stage / "versions/v0"
                if src:
                    ver = self._check_version(src, fields.get("copy_from_version") or fields.get("persona_version"))
                    self._copy_version(src, ver, vdir)
                    base = self.version_model(src["id"], ver)
                else:
                    fields = {"persona": "", "playbook": "", **fields}
                    base = _model(None)
                a["model"] = _save_fields(vdir, fields, base)
                self._write(a, stage)
            if a["default"]:
                self._make_default(aid)
            return self.get(aid, full=True)

    def update(self, aid, fields):
        with _lock:
            cur = self.get(aid)
            if not cur:
                raise KeyError(aid)
            if "expected_settings_revision" in fields:
                _check_revision(fields["expected_settings_revision"], self.settings_revision(aid), "员工设置已有新内容，请核对后再保存")
            if fields.get("persona_id") not in (None, "", aid):
                raise ValueError("员工只能切换自己的版本")
            if "default" in fields and not fields["default"] and cur["default"]:
                raise ValueError("必须有一个默认员工：请把另一个员工设为默认")
            a = self._apply(dict(cur), fields)
            ver = self._check_version(a, fields.get("active_version") or fields.get("persona_version"))
            a["active_version"] = ver
            base = self.version_model(aid, ver)
            if isinstance(fields.get("model"), dict):
                fields = {**fields, "model": {**base, **fields["model"]}}
            a["model"] = _save_fields(self.version_dir(aid, ver), fields, base)
            self._write(a)
            if a["default"]:
                self._make_default(aid)
            return self.get(aid, full=True)

    def save_version(self, aid, ver, fields):
        with _lock:
            a = self.get(aid)
            if not a:
                raise KeyError(aid)
            self._check_version(a, ver)
            if "expected_revision" in fields:
                _check_revision(fields["expected_revision"], self.version_revision(aid, ver), "该版本已有新内容，请核对后再保存")
            model = _save_fields(self.version_dir(aid, ver), fields, self.version_model(aid, ver))
            if ver == a["active_version"] and "model" in fields:
                self._write({**a, "model": model})
            return self.get(aid, full=True, version=ver)

    def new_version(self, aid, from_version=None, fields=None):
        with _lock:
            a = self.get(aid)
            if not a:
                raise KeyError(aid)
            src = self._check_version(a, from_version)
            ver = next_version(self._path(aid) / "versions")
            fields = fields or {}
            dst = self.version_dir(aid, ver)
            with _new_package(dst) as stage:
                self._copy_version(a, src, stage)
                model = _save_fields(stage, fields, self.version_model(aid, src))
            if fields.get("activate"):
                self._write({**a, "active_version": ver, "model": model})
            return self.get(aid, full=True, version=ver)

    def publish_version(self, aid, *, version, persona_md, playbook_md="", playbook_rules=(),
                        clues=(), examples=(), stats=None, name=None, description=""):
        with _lock:
            cur = self.get(aid)
            vdir = self.version_dir(aid, version)
            with _new_package(vdir if cur else self._path(aid)) as stage:
                package = stage if cur else stage / "versions" / version
                _save_fields(package, {"persona": persona_md, "playbook": playbook_md},
                             cur["model"] if cur else _model(None))
                for filename, data in (("style_stats.json", stats or {}), ("clues.json", list(clues)),
                                       ("playbook_rules.json", list(playbook_rules))):
                    atomic(package / filename, json.dumps(data, ensure_ascii=False, indent=2))
                atomic(package / "examples.jsonl", "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in examples))
                if cur is None:
                    self._write(_normalize(aid, {"name": name or aid, "enabled": False,
                                                 "description": description, "active_version": version}), stage)
            return self.get(aid, full=True, version=version)

    def delete(self, aid: str) -> str:
        """删除员工，返回接手其会话的 default 员工 id。"""
        with _lock:
            cur = self.get(aid)
            if cur is None:
                raise KeyError(f"员工不存在：{aid}")
            if cur["default"]:
                raise PermissionError("不能删除默认员工：先把另一个员工设为默认")
            shutil.rmtree(self._path(aid))
            return self.default()["id"]


def _legacy_plan(root):
    """Inventory stable destinations before changing either side of the merge."""
    agents = root / "agents"
    personas = root / "personas"
    sources = {}
    for d in sorted(personas.glob("*")):
        if (d / "persona.yaml").is_file() or any(
            v.is_dir() and _NAME.fullmatch(v.name) for v in (d / "versions").glob("*")
        ):
            sources[valid_persona_id(d.name)] = d
    owners = {}
    jobs = {}
    occupied = {p.name for p in agents.iterdir()} if agents.exists() else set()
    originals = {}
    for path in sorted(agents.glob("*/agent.yaml")):
        aid = valid_agent_id(path.parent.name)
        raw = _yaml(path)
        originals[aid] = raw
        pid = raw.get("persona_id")
        if pid:
            owners.setdefault(valid_persona_id(pid), []).append(aid)
        versions = path.parent / "versions"
        if (pid or "persona_version" in raw or not raw.get("active_version")
                or not (versions / valid_version(raw["active_version"]) / "model.yaml").is_file()
                or any(not (v / "model.yaml").exists() for v in versions.iterdir() if v.is_dir() and _NAME.fullmatch(v.name))
                or any((path.parent / f).exists() for f in ("persona.md", "playbook.md"))):
            jobs[aid] = (raw, pid)
    for pid, d in sources.items():
        if pid in owners:
            continue
        aid = pid
        i = 2
        while aid in occupied or (aid != pid and aid in sources):
            aid = f"{pid}-{i}"
            i += 1
        occupied.add(aid)
        owners[pid] = [aid]
        raw = _yaml(d / "persona.yaml") if (d / "persona.yaml").is_file() else {}
        jobs[aid] = ({"name": raw.get("name"), "description": raw.get("description"),
                      "enabled": False, "default": False}, pid)

    if sources and not originals:
        # An orphan must remain disabled even if this workspace never had employees.
        aid = "default"
        while aid in occupied:
            aid += "-default"
        general = config(root)["preset"] == "general"
        jobs[aid] = ({"name": "AI 客服" if general else "AI 招聘客服", "default": True}, None)
    elif sources and not any(meta.get("default") for meta in originals.values()):
        # Preserve the default that the previous registry inferred from directory order.
        first = min(originals)
        raw, pid = jobs.get(first, (originals[first], None))
        jobs[first] = ({**raw, "default": True}, pid)

    entries = []
    for aid, (raw, pid) in jobs.items():
        local = agents / aid / "versions"
        src = sources.get(pid)
        incoming = sorted(v.name for v in (src / "versions").glob("*") if v.is_dir() and _NAME.fullmatch(v.name)) if src else []
        names = set(incoming) | {v.name for v in local.glob("*")}
        renames = {}
        for ver in incoming:
            if (local / ver).exists():
                dst = ver + "-legacy"
                while dst in names:
                    dst += "-legacy"
                names.add(dst)
                renames[ver] = dst
        flat = [f for f in ("persona.md", "playbook.md") if (agents / aid / f).is_file()]
        flat_ver = "v0"
        if flat and (flat_ver in incoming or any((local / flat_ver / f).exists() for f in flat)):
            while flat_ver in names:
                flat_ver += "-legacy"
        entries.append(dict(aid=aid, raw=raw, pid=pid, incoming=incoming, renames=renames,
                            root_defaults=not originals and pid is None, flat=flat, flat_ver=flat_ver))
    return {"jobs": entries, "owners": owners, "sources": list(sources)}


def _merge_employee(root, job):
    aid, raw = job["aid"], job["raw"]
    directory = root / "agents" / aid
    versions = directory / "versions"
    versions.mkdir(parents=True, exist_ok=True)
    for ver, renamed in job["renames"].items():
        if not (versions / renamed).exists():
            (versions / ver).rename(versions / renamed)
    for ver in job["incoming"]:
        src = root / "personas" / job["pid"] / "versions" / ver
        dst = versions / ver
        preserve_model = shutil.ignore_patterns("model.yaml") if (dst / "model.yaml").exists() else None
        shutil.copytree(src, dst, dirs_exist_ok=True, ignore=preserve_model)
    for f in job["flat"]:
        target = versions / job["flat_ver"] / f
        target.parent.mkdir(exist_ok=True)
        if (directory / f).is_file():
            (directory / f).replace(target)
    names = sorted((v.name for v in versions.iterdir() if v.is_dir() and _NAME.fullmatch(v.name)), key=_version_sort_key)
    if not names:
        names = ["v0"]
        if not job.get("root_defaults"):
            atomic(versions / "v0/persona.md", "")
    if job.get("root_defaults"):
        for key, value in _default_texts(root).items():
            path = versions / "v0" / (key + ".md")
            if not path.exists():
                atomic(path, value)
    latest = max(job["incoming"] or names, key=_version_sort_key)
    active = raw.get("persona_version") or raw.get("active_version")
    active = active if active in names else latest
    model = _model(raw.get("model"))
    for ver in names:
        path = versions / ver / "model.yaml"
        if not path.exists():
            _write_yaml(path, model)
        for f in ("persona.md", "playbook.md"):
            if not (path.parent / f).exists():
                atomic(path.parent / f, "")
    meta = _normalize(aid, {**raw, "persona_version": None, "active_version": active,
                            "model": _yaml(versions / active / "model.yaml")})
    _write_yaml(directory / "agent.yaml", meta)


def _history_edits(db, owners):
    primary = {pid: pid if pid in aids else aids[0] for pid, aids in owners.items()}
    edits = []
    for table in ("annotations", "proposal_runs", "observations", "proposals", "import_batches"):
        other = ",agent_id" if table == "annotations" else ""
        for row in db.execute(f"SELECT id,persona_id{other} FROM {table}"):
            pid = row["persona_id"]
            if pid not in primary:
                continue
            aid = primary[pid]
            if table == "annotations" and len(owners[pid]) > 1 and row["agent_id"] in owners[pid]:
                aid = row["agent_id"]
            if aid != pid:
                edits.append((table, "persona_id", row["id"], pid, aid))
    for key, raw in db.execute("SELECT id,source_persona_ids FROM proposals"):
        values = json.loads(raw or "[]")
        mapped = [primary.get(pid, pid) for pid in values]
        if mapped != values:
            edits.append(("proposals", "source_persona_ids", key, raw,
                          json.dumps(list(dict.fromkeys(mapped)), ensure_ascii=False)))
    return edits


def _merge_history(store, owners):
    with store._lock:
        db = store._db
        if db.execute("SELECT 1 FROM schema_migrations WHERE name='persona_merge_v1'").fetchone():
            return
        store.backup_persona_history()
        with db:
            db.execute("BEGIN IMMEDIATE")
            for table, column, key, old, new in _history_edits(db, owners):
                db.execute(f"UPDATE {table} SET {column}=? WHERE id=? AND {column}=?", (new, key, old))
            db.execute("INSERT INTO schema_migrations VALUES ('persona_merge_v1', ?)", (time.time(),))


def migrate_personas_into_agents(root, store=None):
    root = Path(root)
    journal = root / ".migrations/persona-merge.json"
    aliases = journal.with_name("persona-aliases.json")
    with _lock:
        if not journal.exists() and not _legacy_plan(root)["jobs"]:
            if store is None or not aliases.exists():
                return
            with store._lock:
                if store._db.execute("SELECT 1 FROM schema_migrations WHERE name='persona_merge_v1'").fetchone():
                    return
        from .host import ProcessLock
        with ProcessLock(journal.with_suffix(".lock")):
            _finish_merge(root, store, journal)


def prepare_release_persona_merge(root, device):
    """Recognize the runner that actually owns this release, before opening the live DB."""
    from .update_runner import read

    updates = device / "update"
    job = read(updates / "job.json", {})
    if job.get("phase") != "switching":
        return None
    recovery = read(updates / ("recovery-" + job["id"] + ".json"), {})
    if not recovery.get("mutating"):
        return None
    started = recovery.get("update_started_at")
    migrations = root / ".migrations"
    if (migrations / "persona-merge.json").exists() or _legacy_plan(root)["jobs"]:
        migrate_personas_into_agents(root)
    snapshot = read(migrations / "pre-persona-merge/meta.json")
    if snapshot and started is not None and snapshot["created_at"] >= started:
        return started
    return None


def _finish_merge(root, store, journal):
    aliases = journal.with_name("persona-aliases.json")
    if journal.exists():
        plan = json.loads(journal.read_text(encoding="utf-8"))
    else:
        plan = _legacy_plan(root)
        if not plan["jobs"]:
            if store is not None and aliases.exists():
                _merge_history(store, json.loads(aliases.read_text())["owners"])
            return
        atomic(journal, json.dumps(plan))
    snapshot = journal.with_name("pre-persona-merge")
    if "jobs" in plan and not snapshot.exists():
        with _new_package(snapshot) as stage:
            stage.mkdir()
            for name in ("agents", "personas"):
                if (root / name).is_dir():
                    shutil.copytree(root / name, stage / name, symlinks=True)
            atomic(stage / "meta.json", json.dumps({"created_at": time.time()}))
    if "jobs" in plan:
        for job in plan["jobs"]:
            _merge_employee(root, job)
        # Persist completion before removing sources. Unknown files stay in place.
        plan["cleanup"] = {pid: sorted({ver for j in plan["jobs"] if j["pid"] == pid for ver in j["incoming"]})
                           for pid in plan.pop("sources")}
        del plan["jobs"]
        atomic(journal, json.dumps(plan))
    if "cleanup" in plan:
        legacy = root / "personas"
        for pid, versions in plan.pop("cleanup").items():
            src = legacy / pid
            for ver in versions:
                if (src / "versions" / ver).is_dir():
                    shutil.rmtree(src / "versions" / ver)
            (src / "persona.yaml").unlink(missing_ok=True)
            for d in (src / "versions", src):
                if d.is_dir() and not any(d.iterdir()):
                    d.rmdir()
        if legacy.is_dir() and not any(legacy.iterdir()):
            legacy.rmdir()
        atomic(journal, json.dumps(plan))
    owners = json.loads(aliases.read_text())["owners"] if aliases.exists() else {}
    owners.update(plan["owners"])
    atomic(aliases, json.dumps({"owners": owners}))
    if store is not None:
        _merge_history(store, owners)
    journal.unlink()
