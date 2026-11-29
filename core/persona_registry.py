"""人格库：人格独立于员工，可被多个员工按「人格 + 固定版本」引用。

目录 workspace/personas/<id>/：
  persona.yaml   name / description
  versions/
    v0/{persona.md, playbook.md}                                   手写人设与接待规则
    v1/{style_stats.json, persona.md, playbook.md, clues.json,
        playbook_rules.json, examples.jsonl}                       数据管线产出的人格版本包

员工只在 agent.yaml 里记 persona_id / persona_version，改人格内容会影响所有引用它的员工。
旧结构（workspace/agents/<id>/versions/）由 migrate_agent() 自动搬进同名人格。
"""

from __future__ import annotations

import copy
import json
import re
import secrets
import shutil
import threading
from pathlib import Path
from typing import Any

import yaml

_lock = threading.RLock()
_NAME = re.compile(r"[A-Za-z0-9][\w\-]*")


def valid_persona_id(pid: str) -> str:
    if not _NAME.fullmatch(pid or ""):
        raise ValueError(f"非法人格编号：{pid!r}（只能用字母、数字、下划线和 -）")
    return pid


def valid_version(ver: str) -> str:
    if not _NAME.fullmatch(ver or ""):
        raise ValueError(f"非法版本号：{ver!r}")
    return ver


def _version_sort_key(ver: str) -> tuple[int, int | str]:
    m = re.fullmatch(r"v(\d+)", ver)
    return (0, int(m.group(1))) if m else (1, ver)


def next_version(*dirs: Path) -> str:
    """扫描一个或多个版本目录（如 data/out/<id> 与 workspace/personas/<id>/versions），返回下一个 vN（从 v1 起）。"""
    max_n = 0
    for d in dirs:
        if not d.is_dir():
            continue
        for p in d.iterdir():
            if p.is_dir() and (m := re.fullmatch(r"v(\d+)", p.name)):
                max_n = max(max_n, int(m.group(1)))
    return f"v{max_n + 1}"


class Personas:
    """人格注册表（文件即数据，每次读盘）。"""

    def __init__(self, root: str | Path):
        self.root = Path(root)
        self.dir = self.root / "personas"

    # ---- 路径 ----
    def _path(self, pid: str) -> Path:
        return self.dir / valid_persona_id(pid)

    def version_dir(self, pid: str, ver: str) -> Path:
        return self._path(pid) / "versions" / valid_version(ver)

    def _versions(self, d: Path) -> list[str]:
        vdir = d / "versions"
        if not vdir.is_dir():
            return []
        return sorted((p.name for p in vdir.iterdir() if p.is_dir() and _NAME.fullmatch(p.name)), key=_version_sort_key)

    def _read(self, d: Path) -> dict[str, Any] | None:
        meta_path = d / "persona.yaml"
        if not meta_path.is_file():
            return None
        raw = yaml.safe_load(meta_path.read_text(encoding="utf-8")) or {}
        raw = raw if isinstance(raw, dict) else {}
        vers = self._versions(d)
        if not vers:
            (d / "versions" / "v0").mkdir(parents=True, exist_ok=True)
            vers = ["v0"]
        return {"id": d.name, "name": str(raw.get("name") or d.name), "description": str(raw.get("description") or ""),
                "versions": vers}

    def _write_meta(self, pid: str, name: str, description: str) -> None:
        d = self._path(pid)
        d.mkdir(parents=True, exist_ok=True)
        body = yaml.safe_dump({"name": name, "description": description}, allow_unicode=True, sort_keys=False)
        (d / "persona.yaml").write_text(body, encoding="utf-8")

    def _text(self, pid: str, ver: str, name: str) -> str:
        p = self.version_dir(pid, ver) / name
        return p.read_text(encoding="utf-8") if p.is_file() else ""

    # ---- 读 ----
    def list(self) -> list[dict[str, Any]]:
        with _lock:
            if not self.dir.is_dir():
                return []
            return [p for d in sorted(self.dir.iterdir()) if d.is_dir() and (p := self._read(d))]

    def get(self, pid: str | None, version: str | None = None, *, full: bool = False) -> dict[str, Any] | None:
        """full=True 时附带指定版本（默认最新版本）的人设与接待规则。"""
        if not pid or not _NAME.fullmatch(pid):
            return None
        with _lock:
            p = self._read(self._path(pid))
            if p and full:
                ver = valid_version(version) if version else p["versions"][-1]
                if ver not in p["versions"]:
                    raise ValueError(f"人格版本不存在：{p['name']} {ver}")
                p = {**p, "version": ver, "persona": self._text(pid, ver, "persona.md"),
                     "playbook": self._text(pid, ver, "playbook.md")}
            return p

    def examples_path(self, pid: str | None, ver: str | None) -> Path | None:
        if not pid or not ver or not _NAME.fullmatch(pid) or not _NAME.fullmatch(ver):
            return None
        p = self.version_dir(pid, ver) / "examples.jsonl"
        return p if p.is_file() else None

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
            vdir.mkdir(parents=True, exist_ok=True)
            path = vdir / name
            tmp = path.with_name(f".{name}.tmp")
            tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(path)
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
        """原子重写指定版本的 examples.jsonl，并清理旧向量缓存以便下次检索重建。"""
        with _lock:
            vdir = self.version_dir(pid, ver)
            vdir.mkdir(parents=True, exist_ok=True)
            path = vdir / "examples.jsonl"
            tmp = path.with_name(".examples.jsonl.tmp")
            content = "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows)
            tmp.write_text(content, encoding="utf-8")
            tmp.replace(path)
            (vdir / "examples_vectors.json").unlink(missing_ok=True)
            return path

    # ---- 写 ----
    def write_texts(self, pid: str, ver: str, fields: dict[str, Any]) -> None:
        vdir = self.version_dir(pid, ver)
        for key, name in (("persona", "persona.md"), ("playbook", "playbook.md")):
            if fields.get(key) is not None:
                vdir.mkdir(parents=True, exist_ok=True)
                (vdir / name).write_text(str(fields[key]), encoding="utf-8")

    def _unique_id(self, base: str) -> str:
        base = base if _NAME.fullmatch(base or "") else f"p-{secrets.token_hex(3)}"
        pid, n = base, 2
        while self._path(pid).exists():
            pid, n = f"{base}-{n}", n + 1
        return pid

    def create(self, fields: dict[str, Any]) -> dict[str, Any]:
        """新建人格（v0）。from={id, version} 时复制该版本的全部文件，否则用 persona / playbook 文本。"""
        name = str(fields.get("name") or "").strip()
        if not name:
            raise ValueError("人格名称不能为空")
        src = fields.get("from") or None
        with _lock:
            pid = valid_persona_id(str(fields["id"])) if fields.get("id") else self._unique_id(f"p-{secrets.token_hex(3)}")
            if self._path(pid).exists():
                raise FileExistsError(f"人格已存在：{pid}")
            if src:
                sp = self.get(str(src.get("id") or ""))
                if sp is None:
                    raise KeyError(f"要复制的人格不存在：{src.get('id')}")
                sver = valid_version(str(src.get("version") or sp["versions"][-1]))
                if sver not in sp["versions"]:
                    raise ValueError(f"人格版本不存在：{sp['name']} {sver}")
                shutil.copytree(self.version_dir(sp["id"], sver), self.version_dir(pid, "v0"))
            self._write_meta(pid, name, str(fields.get("description") or "").strip())
            if not src:
                self.write_texts(pid, "v0", {"persona": fields.get("persona") or "", "playbook": fields.get("playbook") or ""})
            return self.get(pid, full=True)

    def update(self, pid: str, fields: dict[str, Any]) -> dict[str, Any]:
        with _lock:
            cur = self.get(pid)
            if cur is None:
                raise KeyError(f"人格不存在：{pid}")
            name = str(fields.get("name", cur["name"]) or "").strip()
            if not name:
                raise ValueError("人格名称不能为空")
            self._write_meta(pid, name, str(fields.get("description", cur["description"]) or "").strip())
            return self.get(pid, full=True)

    def save_version(self, pid: str, ver: str, fields: dict[str, Any]) -> dict[str, Any]:
        """改某个版本的人设 / 接待规则（所有引用此版本的员工即时生效）。"""
        with _lock:
            cur = self.get(pid)
            if cur is None:
                raise KeyError(f"人格不存在：{pid}")
            if valid_version(ver) not in cur["versions"]:
                raise ValueError(f"人格版本不存在：{cur['name']} {ver}")
            self.write_texts(pid, ver, fields)
            return self.get(pid, ver, full=True)

    def new_version(self, pid: str, from_version: str | None = None) -> dict[str, Any]:
        """以某个版本（默认最新）为底稿复制出下一个 vN。"""
        with _lock:
            cur = self.get(pid)
            if cur is None:
                raise KeyError(f"人格不存在：{pid}")
            src = valid_version(from_version) if from_version else cur["versions"][-1]
            if src not in cur["versions"]:
                raise ValueError(f"人格版本不存在：{cur['name']} {src}")
            ver = next_version(self._path(pid) / "versions")
            src_dir, dst = self.version_dir(pid, src), self.version_dir(pid, ver)
            dst.mkdir(parents=True)
            for name in (
                "persona.md", "playbook.md", "examples.jsonl", "style_stats.json",
                "clues.json", "playbook_rules.json", "removed_rules.json",
            ):
                if (src_dir / name).is_file():
                    shutil.copy2(src_dir / name, dst / name)
            return self.get(pid, ver, full=True)

    def delete(self, pid: str) -> None:
        with _lock:
            if self.get(pid) is None:
                raise KeyError(f"人格不存在：{pid}")
            shutil.rmtree(self._path(pid))

    def publish_version(self, pid: str, *, version: str, name: str, persona_md: str, playbook_md: str = "",
                        playbook_rules: list[dict[str, Any]] = (), clues: list[dict[str, Any]] = (),
                        examples: list[dict[str, Any]] = (), stats: dict[str, Any] | None = None,
                        description: str = "") -> dict[str, Any]:
        """发布数据管线生成的人格版本包；人格不存在时新建。"""
        with _lock:
            if self.get(pid) is None:
                self._write_meta(valid_persona_id(pid), name or pid, description)
            vdir = self.version_dir(pid, version)
            vdir.mkdir(parents=True, exist_ok=True)
            (vdir / "persona.md").write_text(persona_md, encoding="utf-8")
            (vdir / "playbook.md").write_text(playbook_md, encoding="utf-8")
            for fname, data in (("style_stats.json", stats or {}), ("clues.json", list(clues)),
                                ("playbook_rules.json", list(playbook_rules))):
                (vdir / fname).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            with (vdir / "examples.jsonl").open("w", encoding="utf-8") as f:
                for r in examples:
                    f.write(json.dumps(r, ensure_ascii=False) + "\n")
            return self.get(pid, version, full=True)

    # ---- 迁移 ----
    def migrate_agent(self, agent_dir: Path, agent_name: str) -> str:
        """把旧结构 agents/<id>/versions/ 整体搬到同名人格 personas/<id>/，返回人格 id。"""
        with _lock:
            pid = self._unique_id(agent_dir.name)
            dst = self._path(pid)
            dst.mkdir(parents=True)
            src = agent_dir / "versions"
            if src.is_dir():
                src.replace(dst / "versions")
            self._write_meta(pid, agent_name, "")
            return pid
