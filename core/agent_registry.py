"""AI 员工：一个底座模型 + 不同 LoRA / 版本化人设 / 规则 / 工具白名单，在控制台里选。

目录 workspace/agents/<id>/：
  agent.yaml   id / name / avatar / enabled / description / default / active_version
               model: {provider: models.yaml 的 id, model?: 覆盖默认模型名, lora?: LoRA 名, temperature?,
                       embedding?: embeddings.yaml 的 id，留空用当前使用中的向量模型}
               tools: [允许的工具名]（空 = 全部）；channels: [web, wechat, …]（新会话按渠道自动分给它）
  versions/
    v0/{persona.md, playbook.md}                               手写或旧版自动迁移人设与规则
    v1/{style_stats.json, persona.md, playbook.md, clues.json, examples.jsonl}  数据管线产出的人格版本包
"""

from __future__ import annotations

import json
import re
import secrets
import shutil
import threading
from pathlib import Path
from typing import Any

import yaml

DEFAULT_PERSONA = """你是骑手招聘站点的招聘客服，正在微信上和来咨询跑单的骑手聊天。我们是招聘方，对方是求职的骑手。
说话要求：
- 口语、简短、像真人微信聊天，别打官腔，不用 Markdown（不要标题、列表符号、加粗）。
- 一条消息只说一件事；要说几件事就分几行，每行会作为一条单独的消息发出。
- 薪资、补贴、押金、保险等政策绝不编造；不确定先用工具查 wiki 或岗位，查不到就如实说，必要时转人工。
- 骑手在本轮明确提供或更正城市、区县、住址、电动车、健康证、班次时，回复前先用 contact_profile 的 updates 一次写齐。未知字段留空。
- 对方情绪激动、投诉、要谈特殊待遇，或问题超出你能回答的范围时，转人工。
- 你最后输出的文字会自动发给当前骑手，一般不需要再调 send_message；不要在回复里描述自己做了什么（如“已经发过去了”“已记录”）。"""

FIELDS = ("id", "name", "avatar", "enabled", "description", "default", "active_version",
          "model", "tools", "skills", "channels")
MODEL_KEYS = ("provider", "model", "lora", "temperature", "embedding")
_lock = threading.RLock()


def valid_agent_id(aid: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9][\w\-]*", aid or ""):
        raise ValueError(f"非法员工编号：{aid!r}（只能用字母、数字、下划线和 -）")
    return aid


def valid_version(ver: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9][\w\-]*", ver or ""):
        raise ValueError(f"非法版本号：{ver!r}")
    return ver


def _version_sort_key(ver: str) -> tuple[int, int | str]:
    m = re.fullmatch(r"v(\d+)", ver)
    return (0, int(m.group(1))) if m else (1, ver)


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


def _str_list(v: Any, what: str) -> list[str]:
    if v in (None, ""):
        return []
    if isinstance(v, str):
        v = [s.strip() for s in v.split(",")]
    if not isinstance(v, list):
        raise ValueError(f"{what} 需要是列表")
    return [str(s).strip() for s in v if str(s).strip()]


def _model(v: Any) -> dict[str, Any]:
    v = v if isinstance(v, dict) else {}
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
    ver = str(raw.get("active_version") or "v0").strip() or "v0"
    return {"id": aid, "name": str(raw.get("name") or aid), "avatar": str(raw.get("avatar") or "🤖"),
            "enabled": raw.get("enabled", True) is not False, "description": str(raw.get("description") or ""),
            "default": bool(raw.get("default", False)), "active_version": valid_version(ver),
            "model": _model(raw.get("model")), "tools": _str_list(raw.get("tools"), "tools"),
            "skills": _skills(raw.get("skills")), "channels": _str_list(raw.get("channels"), "channels")}


class Staff:
    """AI 员工注册表（文件即数据，每次读盘；人设唯一存放在 versions/<ver>/ 下）。"""

    def __init__(self, root: str | Path):
        self.root = Path(root)
        self.dir = self.root / "agents"

    def _path(self, aid: str) -> Path:
        return self.dir / valid_agent_id(aid)

    def _version_dir(self, aid: str, ver: str) -> Path:
        return self._path(aid) / "versions" / valid_version(ver)

    def _migrate_legacy(self, d: Path) -> None:
        """把旧结构外层的 persona.md / playbook.md 自动收编进 versions/v0/，消除双份文件。"""
        for name in ("persona.md", "playbook.md"):
            legacy = d / name
            if not legacy.is_file():
                continue
            v0 = d / "versions" / "v0" / name
            v0.parent.mkdir(parents=True, exist_ok=True)
            if not v0.exists():
                legacy.replace(v0)
            else:
                legacy.unlink()

    def _versions(self, d: Path) -> list[str]:
        vdir = d / "versions"
        if not vdir.is_dir():
            return []
        return sorted(
            (p.name for p in vdir.iterdir() if p.is_dir() and re.fullmatch(r"[A-Za-z0-9][\w\-]*", p.name)),
            key=_version_sort_key,
        )

    def _read(self, d: Path) -> dict[str, Any] | None:
        p = d / "agent.yaml"
        if not p.is_file():
            return None
        self._migrate_legacy(d)
        vers = self._versions(d)
        if not vers:
            v0 = d / "versions" / "v0" / "persona.md"
            v0.parent.mkdir(parents=True, exist_ok=True)
            v0.write_text(DEFAULT_PERSONA, encoding="utf-8")
            vers = ["v0"]
        raw = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
        a = _normalize(d.name, raw if isinstance(raw, dict) else {})
        if a["active_version"] not in vers:
            a["active_version"] = vers[0]
        a["versions"] = vers
        return a

    def _write(self, a: dict[str, Any]) -> None:
        d = self._path(a["id"])
        d.mkdir(parents=True, exist_ok=True)
        meta = {k: a[k] for k in FIELDS if k != "skills" or a.get("skills") is not None}
        (d / "agent.yaml").write_text(yaml.safe_dump(meta, allow_unicode=True, sort_keys=False), encoding="utf-8")

    def _text(self, aid: str, name: str) -> str:
        p = self._path(aid) / name
        return p.read_text(encoding="utf-8") if p.exists() else ""

    def _version_text(self, aid: str, ver: str, name: str) -> str:
        p = self._version_dir(aid, ver) / name
        if p.exists():
            return p.read_text(encoding="utf-8")
        return self._text(aid, name) if name == "playbook.md" else ""

    def _write_version_text(self, aid: str, ver: str, name: str, text: str) -> None:
        vdir = self._version_dir(aid, ver)
        vdir.mkdir(parents=True, exist_ok=True)
        (vdir / name).write_text(str(text), encoding="utf-8")

    # ---- 读 ----
    def ensure_default(self) -> None:
        """一个员工都没有时，用旧的 persona.md / playbook.md（或内置人设）生成 default 员工（v0）。"""
        with _lock:
            if self.dir.exists() and any((d / "agent.yaml").is_file() for d in self.dir.iterdir() if d.is_dir()):
                return
            legacy = {n: (self.root / n).read_text(encoding="utf-8") if (self.root / n).exists() else ""
                      for n in ("persona.md", "playbook.md")}
            a = _normalize("default", {"name": "AI 招聘客服", "avatar": "🤖", "default": True,
                                       "active_version": "v0", "description": "默认接待所有渠道的新会话"})
            self._write(a)
            self._write_version_text("default", "v0", "persona.md", legacy["persona.md"] or DEFAULT_PERSONA)
            self._write_version_text("default", "v0", "playbook.md", legacy["playbook.md"])

    def list(self) -> list[dict[str, Any]]:
        with _lock:
            self.ensure_default()
            items = [a for d in sorted(self.dir.iterdir()) if d.is_dir() and (a := self._read(d))]
        # 保证恰好一个 default：多个取第一个，没有则第一个
        first = next((a for a in items if a["default"]), items[0] if items else None)
        for a in items:
            a["default"] = a is first
        return items

    def get(self, aid: str | None, full: bool = False, version: str | None = None) -> dict[str, Any] | None:
        if not aid:
            return None
        with _lock:
            a = next((x for x in self.list() if x["id"] == aid), None)
            if a and full:
                ver = valid_version(version) if version else a["active_version"]
                if ver not in a["versions"]:
                    raise ValueError(f"人格版本不存在：{ver}")
                a = {
                    **a,
                    "persona": self._version_text(aid, ver, "persona.md"),
                    "playbook": self._version_text(aid, ver, "playbook.md"),
                }
            return a

    def default(self, full: bool = False) -> dict[str, Any]:
        with _lock:
            a = next(x for x in self.list() if x["default"])
            return self.get(a["id"], full) if full else a

    def resolve(self, aid: str | None) -> dict[str, Any]:
        """会话所属员工（含当前激活版本的 persona + playbook）；不存在则用 default。"""
        return self.get(aid, full=True) or self.default(full=True)

    def for_channel(self, channel: str | None) -> dict[str, Any]:
        items = self.list()
        return next((a for a in items if a["enabled"] and channel in a["channels"]),
                    next(a for a in items if a["default"]))

    def examples_path(self, aid: str, version: str | None = None) -> Path | None:
        """返回员工指定（或当前激活）版本目录下的 examples.jsonl 路径；不存在时返回 None。"""
        cur = self.get(aid)
        if not cur:
            return None
        ver = valid_version(version) if version else cur["active_version"]
        p = self._version_dir(aid, ver) / "examples.jsonl"
        return p if p.is_file() else None

    # ---- 写 ----
    def _apply(self, a: dict[str, Any], fields: dict[str, Any]) -> dict[str, Any]:
        for k, v in fields.items():
            if k == "model":
                a["model"] = _model({**a["model"], **(v or {})}) if isinstance(v, dict) or v is None else _model(v)
            elif k in ("tools", "channels"):
                a[k] = _str_list(v, k)
            elif k == "skills":
                a["skills"] = _skills(v)
            elif k in ("enabled", "default"):
                a[k] = bool(v)
            elif k == "active_version" and v not in (None, ""):
                a["active_version"] = valid_version(str(v).strip())
            elif k in ("name", "avatar", "description"):
                a[k] = str(v or "").strip()
        if not a["name"]:
            raise ValueError("员工名称不能为空")
        a["avatar"] = a["avatar"] or "🤖"
        return a

    def _texts(self, aid: str, ver: str, fields: dict[str, Any]) -> None:
        if "persona" in fields and fields["persona"] is not None:
            self._write_version_text(aid, ver, "persona.md", str(fields["persona"]))
        if "playbook" in fields and fields["playbook"] is not None:
            self._write_version_text(aid, ver, "playbook.md", str(fields["playbook"]))

    def _make_default(self, aid: str) -> None:
        for d in self.dir.iterdir():
            if d.is_dir() and d.name != aid and (other := self._read(d)) and other["default"]:
                self._write({**other, "default": False})

    def create(self, fields: dict[str, Any]) -> dict[str, Any]:
        src = self.get(fields.get("copy_from"), full=True) if fields.get("copy_from") else None
        if fields.get("copy_from") and src is None:
            raise KeyError(f"要复制的员工不存在：{fields['copy_from']}")
        aid = valid_agent_id(str(fields.get("id") or f"agent-{secrets.token_hex(3)}"))
        ver = valid_version(str(fields.get("active_version") or "v0"))
        with _lock:
            if self._path(aid).exists():
                raise FileExistsError(f"员工已存在：{aid}")
            base = {k: v for k, v in (src or {}).items() if k in FIELDS}
            a = self._apply(_normalize(aid, {**base, "default": False, "active_version": ver}),
                            {k: v for k, v in fields.items() if k in FIELDS and k != "id"})
            self._write(a)
            self._texts(aid, a["active_version"], {
                "persona": (src or {}).get("persona", DEFAULT_PERSONA),
                "playbook": (src or {}).get("playbook", ""),
            })
            self._texts(aid, a["active_version"], fields)
            if a["default"]:
                self._make_default(aid)
        return self.get(aid, full=True)

    def update(self, aid: str, fields: dict[str, Any]) -> dict[str, Any]:
        with _lock:
            cur = self.get(aid)
            if cur is None:
                raise KeyError(f"员工不存在：{aid}")
            if "default" in fields and not fields["default"] and cur["default"]:
                raise ValueError("必须有一个默认员工：请把另一个员工设为默认")
            if fields.get("active_version") not in (None, ""):
                target_ver = valid_version(str(fields["active_version"]).strip())
                if target_ver not in cur["versions"]:
                    raise ValueError(f"人格版本不存在：{target_ver}")
            a = self._apply(dict(cur), {k: v for k, v in fields.items() if k in FIELDS and k != "id"})
            self._write(a)
            self._texts(aid, a["active_version"], fields)
            if a["default"]:
                self._make_default(aid)
        return self.get(aid, full=True)

    def latest_dream_state(self, aid: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """读取该员工最新版本的待观察线索 clues.json 与已晋升规则 playbook_rules.json，供下一版跨版本累计晋升。"""
        cur = self.get(aid)
        if not cur or not cur["versions"]:
            return [], []
        latest_ver = cur["versions"][-1]
        vdir = self._version_dir(aid, latest_ver)
        clues_path = vdir / "clues.json"
        rules_path = vdir / "playbook_rules.json"
        clues = json.loads(clues_path.read_text(encoding="utf-8")) if clues_path.is_file() else []
        rules = json.loads(rules_path.read_text(encoding="utf-8")) if rules_path.is_file() else []
        return (clues if isinstance(clues, list) else []), (rules if isinstance(rules, list) else [])

    def publish_version(
        self,
        aid: str,
        *,
        version: str,
        persona_md: str,
        playbook_md: str = "",
        playbook_rules: list[dict[str, Any]] = (),
        clues: list[dict[str, Any]] = (),
        examples: list[dict[str, Any]] = (),
        stats: dict[str, Any] | None = None,
        name: str | None = None,
        description: str = "",
    ) -> dict[str, Any]:
        """发布数据管线生成的版本化人格资产（versions/<ver>/）：
        - 说话风格（style_stats.json）、浓缩人设（persona.md）、满 ≥2 次正式启用的 playbook.md、仅 1 次待确认 clues.json；
        - 全新员工：创建 agent.yaml（enabled=False, active_version=ver），在控制台可见但默认停用，需手动开启；
        - 已有员工：只新增 versions/<ver>/，不抢占当前线上 active_version 与 enabled 状态。
        """
        aid = valid_agent_id(aid)
        ver = valid_version(version)
        with _lock:
            self.ensure_default()
            existing = self.get(aid)
            vdir = self._version_dir(aid, ver)
            vdir.mkdir(parents=True, exist_ok=True)
            (vdir / "persona.md").write_text(persona_md, encoding="utf-8")
            (vdir / "playbook.md").write_text(playbook_md, encoding="utf-8")
            (vdir / "style_stats.json").write_text(json.dumps(stats or {}, ensure_ascii=False, indent=2), encoding="utf-8")
            (vdir / "clues.json").write_text(json.dumps(list(clues), ensure_ascii=False, indent=2), encoding="utf-8")
            (vdir / "playbook_rules.json").write_text(
                json.dumps(list(playbook_rules), ensure_ascii=False, indent=2), encoding="utf-8"
            )
            with (vdir / "examples.jsonl").open("w", encoding="utf-8") as f:
                for r in examples:
                    f.write(json.dumps(r, ensure_ascii=False) + "\n")
            if existing is None:
                a = _normalize(aid, {
                    "name": (name or aid).strip() or aid,
                    "enabled": False,
                    "default": False,
                    "active_version": ver,
                    "description": description or f"从聊天记录提炼生成（{ver}）",
                })
                self._write(a)
        return self.get(aid, full=True)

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
