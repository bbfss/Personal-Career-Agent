"""AI 员工：一个底座模型 + 引用人格库中的某个人格版本 + 工具白名单，在控制台里选。

目录 workspace/agents/<id>/agent.yaml：
  id / name / avatar / enabled / description / default
  persona_id / persona_version   引用 workspace/personas/<persona_id>/versions/<persona_version>/（见 persona_registry）
  model: {provider: models.yaml 的 id, model?: 覆盖默认模型名, lora?: LoRA 名, temperature?,
          embedding?: embeddings.yaml 的 id，留空用默认向量模型}
  tools: [允许的工具名]（空 = 全部）；channels: [web, wechat, …]（新会话按渠道自动分给它）
旧结构 agents/<id>/versions/ 与外层 persona.md / playbook.md 读取时自动迁移进同名人格。
"""

from __future__ import annotations

import re
import secrets
import shutil
import threading
from pathlib import Path
from typing import Any

import yaml

from .workspace_config import config
from .persona_registry import Personas, next_version, valid_version

__all__ = ["DEFAULT_PERSONA", "Staff", "next_version", "valid_agent_id", "valid_version"]

DEFAULT_PERSONA = """你是骑手招聘站点的招聘客服，正在微信上和来咨询跑单的骑手聊天。我们是招聘方，对方是求职的骑手。
说话要求：
- 口语、简短、像真人微信聊天，别打官腔，不用 Markdown（不要标题、列表符号、加粗）。
- 一条气泡只说一件事；需要连发多条气泡时用 <sep> 分隔，同一条气泡内的排版换行直接用普通换行符。
- 薪资、补贴、押金、保险等政策绝不编造；不确定先用工具查 wiki 或岗位，查不到就如实说，必要时转人工。
- 骑手在本轮明确提供或更正城市、区县、住址、电动车、健康证、班次时，回复前先用 update_rider_profile 的 updates 一次写齐。未知字段留空。
- 对方情绪激动、投诉、要谈特殊待遇，或问题超出你能回答的范围时，转人工。
- 你最后输出的文字会自动发给当前骑手，一般不需要再调 send_message；不要在回复里描述自己做了什么（如“已经发过去了”“已记录”）。"""

GENERAL_PERSONA = "你是企业客服。用简短自然的语言提供帮助，依据公司知识库与客户档案答复。"

FIELDS = ("id", "name", "avatar", "enabled", "description", "default", "persona_id", "persona_version",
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
    pid = str(raw.get("persona_id") or "").strip() or None
    ver = str(raw.get("persona_version") or raw.get("active_version") or "").strip() or None
    return {"id": aid, "name": str(raw.get("name") or aid), "avatar": str(raw.get("avatar") or "🤖"),
            "enabled": raw.get("enabled", True) is not False, "description": str(raw.get("description") or ""),
            "default": bool(raw.get("default", False)), "persona_id": pid,
            "persona_version": valid_version(ver) if ver else None,
            "model": _model(raw.get("model")), "tools": _str_list(raw.get("tools"), "tools"),
            "skills": _skills(raw.get("skills")), "channels": _str_list(raw.get("channels"), "channels")}


class Staff:
    """AI 员工注册表（文件即数据，每次读盘）；人设与接待规则只存在人格库里。"""

    def __init__(self, root: str | Path):
        self.root = Path(root)
        self.dir = self.root / "agents"
        self.personas = Personas(self.root)

    def _path(self, aid: str) -> Path:
        return self.dir / valid_agent_id(aid)

    # ---- 迁移 ----
    def _migrate(self, d: Path, raw: dict[str, Any]) -> dict[str, Any]:
        """旧结构：外层 persona.md / playbook.md → versions/v0/；agents/<id>/versions/ → 同名人格。"""
        legacy = [n for n in ("persona.md", "playbook.md") if (d / n).is_file()]
        if raw.get("persona_id") and not legacy and not (d / "versions").exists():
            return raw
        for name in legacy:
            v0 = d / "versions" / "v0" / name
            v0.parent.mkdir(parents=True, exist_ok=True)
            if not v0.exists():
                (d / name).replace(v0)
            else:
                (d / name).unlink()
        if raw.get("persona_id"):
            # 已迁移但又出现旧版本目录（例如旧版数据管线写入）：并入引用的人格
            if (d / "versions").is_dir() and self.personas.get(raw["persona_id"]):
                for v in (d / "versions").iterdir():
                    dst = self.personas.version_dir(raw["persona_id"], v.name)
                    if v.is_dir() and not dst.exists():
                        dst.parent.mkdir(parents=True, exist_ok=True)
                        v.replace(dst)
                shutil.rmtree(d / "versions", ignore_errors=True)
            return raw
        if not (d / "versions").is_dir():
            v0 = d / "versions" / "v0" / "persona.md"
            v0.parent.mkdir(parents=True, exist_ok=True)
            v0.write_text(DEFAULT_PERSONA, encoding="utf-8")
        old_ver = str(raw.get("active_version") or "").strip()
        pid = self.personas.migrate_agent(d, str(raw.get("name") or d.name))
        vers = self.personas.get(pid)["versions"]
        raw = {k: v for k, v in raw.items() if k != "active_version"}
        raw.update(persona_id=pid, persona_version=old_ver if old_ver in vers else vers[0])
        (d / "agent.yaml").write_text(yaml.safe_dump(raw, allow_unicode=True, sort_keys=False), encoding="utf-8")
        return raw

    def _read(self, d: Path) -> dict[str, Any] | None:
        p = d / "agent.yaml"
        if not p.is_file():
            return None
        raw = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
        raw = self._migrate(d, raw if isinstance(raw, dict) else {})
        a = _normalize(d.name, raw)
        persona = self.personas.get(a["persona_id"])
        if persona and a["persona_version"] not in persona["versions"]:
            a["persona_version"] = persona["versions"][-1]
        a["persona_name"] = persona["name"] if persona else None
        return a

    def _write(self, a: dict[str, Any]) -> None:
        d = self._path(a["id"])
        d.mkdir(parents=True, exist_ok=True)
        meta = {k: a[k] for k in FIELDS if k != "skills" or a.get("skills") is not None}
        (d / "agent.yaml").write_text(yaml.safe_dump(meta, allow_unicode=True, sort_keys=False), encoding="utf-8")

    def _check_persona(self, pid: str | None, ver: str | None) -> tuple[str, str]:
        persona = self.personas.get(pid)
        if persona is None:
            raise KeyError(f"人格不存在：{pid}")
        ver = valid_version(ver) if ver else persona["versions"][-1]
        if ver not in persona["versions"]:
            raise ValueError(f"人格版本不存在：{persona['name']} {ver}")
        return persona["id"], ver

    # ---- 读 ----
    def ensure_default(self) -> None:
        """一个员工都没有时，用旧的 persona.md / playbook.md（或内置人设）生成 default 员工与同名人格。"""
        with _lock:
            if self.dir.exists() and any((d / "agent.yaml").is_file() for d in self.dir.iterdir() if d.is_dir()):
                return
            legacy = {n: (self.root / n).read_text(encoding="utf-8") if (self.root / n).exists() else ""
                      for n in ("persona.md", "playbook.md")}
            general = config(self.root)["preset"] == "general"
            name = "AI 客服" if general else "AI 招聘客服"
            default_persona = GENERAL_PERSONA if general else DEFAULT_PERSONA
            persona = self.personas.get("default") or self.personas.create(
                {"id": "default", "name": name, "persona": legacy["persona.md"] or default_persona,
                 "playbook": legacy["playbook.md"]})
            self._write(_normalize("default", {"name": name, "avatar": "🤖", "default": True,
                                               "persona_id": persona["id"], "persona_version": persona["versions"][-1],
                                               "description": "默认接待所有渠道的新会话"}))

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
        """full=True 时附带所引用人格版本（或 version 指定的同一人格其他版本）的人设与接待规则。"""
        if not aid:
            return None
        with _lock:
            a = next((x for x in self.list() if x["id"] == aid), None)
            if a and full:
                persona = self.personas.get(a["persona_id"], version or a["persona_version"], full=True) if a["persona_id"] else None
                a = {**a, "persona": persona["persona"] if persona else "", "playbook": persona["playbook"] if persona else ""}
            return a

    def default(self, full: bool = False) -> dict[str, Any]:
        with _lock:
            a = next(x for x in self.list() if x["default"])
            return self.get(a["id"], full) if full else a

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

    def examples_path(self, aid: str, version: str | None = None) -> Path | None:
        """返回员工所引用人格版本（或同一人格的 version）下的 examples.jsonl；不存在时返回 None。"""
        cur = self.get(aid)
        if not cur:
            return None
        return self.personas.examples_path(cur["persona_id"], version or cur["persona_version"])

    def users_of(self, pid: str) -> list[dict[str, Any]]:
        return [a for a in self.list() if a["persona_id"] == pid]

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
            elif k in ("name", "avatar", "description"):
                a[k] = str(v or "").strip()
        if not a["name"]:
            raise ValueError("员工名称不能为空")
        a["avatar"] = a["avatar"] or "🤖"
        return a

    def _persona_fields(self, fields: dict[str, Any]) -> tuple[str | None, str | None]:
        """兼容旧接口：active_version 视为 persona_version。"""
        pid = fields.get("persona_id") or None
        ver = fields.get("persona_version") or fields.get("active_version") or None
        return (str(pid) if pid else None), (str(ver).strip() if ver else None)

    def _make_default(self, aid: str) -> None:
        for d in self.dir.iterdir():
            if d.is_dir() and d.name != aid and (other := self._read(d)) and other["default"]:
                self._write({**other, "default": False})

    def create(self, fields: dict[str, Any]) -> dict[str, Any]:
        """新建员工。指定 persona_id 时引用该人格；copy_from 时沿用被复制员工的人格引用；
        都没有时新建一个同名人格（v0 = persona / playbook 文本或内置人设）。"""
        src = self.get(fields.get("copy_from")) if fields.get("copy_from") else None
        if fields.get("copy_from") and src is None:
            raise KeyError(f"要复制的员工不存在：{fields['copy_from']}")
        aid = valid_agent_id(str(fields.get("id") or f"agent-{secrets.token_hex(3)}"))
        pid, ver = self._persona_fields(fields)
        with _lock:
            if self._path(aid).exists():
                raise FileExistsError(f"员工已存在：{aid}")
            base = {k: v for k, v in (src or {}).items() if k in FIELDS}
            a = self._apply(_normalize(aid, {**base, "default": False}),
                            {k: v for k, v in fields.items() if k in FIELDS and k != "id"})
            if pid:
                a["persona_id"], a["persona_version"] = self._check_persona(pid, ver)
            elif not src:
                persona = self.personas.create({"id": self.personas._unique_id(aid), "name": a["name"],
                                                "persona": fields.get("persona") or (GENERAL_PERSONA if config(self.root)["preset"] == "general" else DEFAULT_PERSONA),
                                                "playbook": fields.get("playbook") or ""})
                a["persona_id"], a["persona_version"] = persona["id"], persona["version"]
            if src and (fields.get("persona") is not None or fields.get("playbook") is not None):
                raise ValueError("复制员工时请到人格页修改人设，或先新建人格再引用")
            self._write(a)
            if a["default"]:
                self._make_default(aid)
        return self.get(aid, full=True)

    def update(self, aid: str, fields: dict[str, Any]) -> dict[str, Any]:
        """更新员工；persona / playbook 文本会写入所引用的人格版本（共用该版本的员工一起生效）。"""
        with _lock:
            cur = self.get(aid)
            if cur is None:
                raise KeyError(f"员工不存在：{aid}")
            if "default" in fields and not fields["default"] and cur["default"]:
                raise ValueError("必须有一个默认员工：请把另一个员工设为默认")
            a = self._apply(dict(cur), {k: v for k, v in fields.items() if k in FIELDS and k != "id"})
            pid, ver = self._persona_fields(fields)
            if pid or ver:
                try:
                    a["persona_id"], a["persona_version"] = self._check_persona(pid or cur["persona_id"], ver)
                except KeyError as e:
                    raise ValueError(str(e).strip("'\"")) from None
            self._write(a)
            if a["persona_id"]:
                self.personas.write_texts(a["persona_id"], a["persona_version"], fields)
            if a["default"]:
                self._make_default(aid)
        return self.get(aid, full=True)

    def latest_dream_state(self, aid: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """员工所引用人格的最新版本线索与规则（数据管线按员工 id 调用，人格 id 与员工 id 同名时直接命中）。"""
        cur = self.get(aid)
        return self.personas.latest_dream_state(cur["persona_id"] if cur and cur["persona_id"] else aid)

    def publish_version(self, aid: str, *, version: str, persona_md: str, playbook_md: str = "",
                        playbook_rules: list[dict[str, Any]] = (), clues: list[dict[str, Any]] = (),
                        examples: list[dict[str, Any]] = (), stats: dict[str, Any] | None = None,
                        name: str | None = None, description: str = "") -> dict[str, Any]:
        """发布数据管线生成的人格版本包到人格库：
        - 已有员工：写入它所引用的人格，新增 <version>，不改员工当前引用的版本与启用状态；
        - 全新员工：新建同名人格与员工（enabled=False，引用这个新版本），需在控制台手动开启。"""
        aid = valid_agent_id(aid)
        ver = valid_version(version)
        with _lock:
            self.ensure_default()
            existing = self.get(aid)
            pid = existing["persona_id"] if existing and existing["persona_id"] else aid
            self.personas.publish_version(pid, version=ver, name=(name or aid).strip() or aid, persona_md=persona_md,
                                          playbook_md=playbook_md, playbook_rules=playbook_rules, clues=clues,
                                          examples=examples, stats=stats, description=description)
            if existing is None:
                self._write(_normalize(aid, {
                    "name": (name or aid).strip() or aid, "enabled": False, "default": False,
                    "persona_id": pid, "persona_version": ver,
                    "description": description or f"从聊天记录提炼生成（{ver}）",
                }))
        return self.get(aid, full=True)

    def delete(self, aid: str) -> str:
        """删除员工，返回接手其会话的 default 员工 id。人格保留在人格库。"""
        with _lock:
            cur = self.get(aid)
            if cur is None:
                raise KeyError(f"员工不存在：{aid}")
            if cur["default"]:
                raise PermissionError("不能删除默认员工：先把另一个员工设为默认")
            shutil.rmtree(self._path(aid))
            return self.default()["id"]
