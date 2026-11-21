"""AI 员工：一个底座模型 + 不同 LoRA / 人设 / 规则 / 工具白名单，在控制台里选。

目录 workspace/agents/<id>/：
  agent.yaml   id / name / avatar / enabled / description / default
               model: {provider: models.yaml 的 id, model?: 覆盖默认模型名, lora?: LoRA 名, temperature?}
               tools: [允许的工具名]（空 = 全部）；channels: [web, wechat, …]（新会话按渠道自动分给它）
  persona.md   人设        playbook.md   规则
没有任何员工时自动生成 default 员工（人设取旧的 workspace/persona.md 或内置 DEFAULT_PERSONA，规则取 workspace/playbook.md）。
"""

from __future__ import annotations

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

FIELDS = ("id", "name", "avatar", "enabled", "description", "default", "model", "tools", "skills", "channels")
MODEL_KEYS = ("provider", "model", "lora", "temperature")
_lock = threading.RLock()


def _valid_id(aid: str) -> str:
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
    for k in ("provider", "model", "lora"):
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
    return {"id": aid, "name": str(raw.get("name") or aid), "avatar": str(raw.get("avatar") or "🤖"),
            "enabled": raw.get("enabled", True) is not False, "description": str(raw.get("description") or ""),
            "default": bool(raw.get("default", False)), "model": _model(raw.get("model")),
            "tools": _str_list(raw.get("tools"), "tools"), "skills": _skills(raw.get("skills")),
            "channels": _str_list(raw.get("channels"), "channels")}


class Staff:
    """AI 员工注册表（文件即数据，每次读盘）。"""

    def __init__(self, root: str | Path):
        self.root = Path(root)
        self.dir = self.root / "agents"

    def _path(self, aid: str) -> Path:
        return self.dir / _valid_id(aid)

    def _read(self, d: Path) -> dict[str, Any] | None:
        p = d / "agent.yaml"
        if not p.is_file():
            return None
        raw = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
        return _normalize(d.name, raw if isinstance(raw, dict) else {})

    def _write(self, a: dict[str, Any]) -> None:
        d = self._path(a["id"])
        d.mkdir(parents=True, exist_ok=True)
        meta = {k: a[k] for k in FIELDS if k != "skills" or a.get("skills") is not None}
        (d / "agent.yaml").write_text(yaml.safe_dump(meta, allow_unicode=True, sort_keys=False), encoding="utf-8")

    def _text(self, aid: str, name: str) -> str:
        p = self._path(aid) / name
        return p.read_text(encoding="utf-8") if p.exists() else ""

    # ---- 读 ----
    def ensure_default(self) -> None:
        """一个员工都没有时，用旧的 persona.md / playbook.md（或内置人设）生成 default 员工。"""
        with _lock:
            if self.dir.exists() and any((d / "agent.yaml").is_file() for d in self.dir.iterdir() if d.is_dir()):
                return
            legacy = {n: (self.root / n).read_text(encoding="utf-8") if (self.root / n).exists() else ""
                      for n in ("persona.md", "playbook.md")}
            a = _normalize("default", {"name": "AI 招聘客服", "avatar": "🤖", "default": True,
                                       "description": "默认接待所有渠道的新会话"})
            self._write(a)
            d = self._path("default")
            (d / "persona.md").write_text(legacy["persona.md"] or DEFAULT_PERSONA, encoding="utf-8")
            (d / "playbook.md").write_text(legacy["playbook.md"], encoding="utf-8")

    def list(self) -> list[dict[str, Any]]:
        with _lock:
            self.ensure_default()
            items = [a for d in sorted(self.dir.iterdir()) if d.is_dir() and (a := self._read(d))]
        # 保证恰好一个 default：多个取第一个，没有则第一个
        first = next((a for a in items if a["default"]), items[0] if items else None)
        for a in items:
            a["default"] = a is first
        return items

    def get(self, aid: str | None, full: bool = False) -> dict[str, Any] | None:
        if not aid:
            return None
        with _lock:
            a = next((x for x in self.list() if x["id"] == aid), None)
            if a and full:
                a = {**a, "persona": self._text(aid, "persona.md"), "playbook": self._text(aid, "playbook.md")}
            return a

    def default(self, full: bool = False) -> dict[str, Any]:
        with _lock:
            a = next(x for x in self.list() if x["default"])
            return self.get(a["id"], full) if full else a

    def resolve(self, aid: str | None) -> dict[str, Any]:
        """会话所属员工（含 persona/playbook）；不存在则用 default。"""
        return self.get(aid, full=True) or self.default(full=True)

    def for_channel(self, channel: str | None) -> dict[str, Any]:
        items = self.list()
        return next((a for a in items if a["enabled"] and channel in a["channels"]),
                    next(a for a in items if a["default"]))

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

    def _texts(self, aid: str, fields: dict[str, Any]) -> None:
        for key in ("persona", "playbook"):
            if key in fields and fields[key] is not None:
                (self._path(aid) / f"{key}.md").write_text(str(fields[key]), encoding="utf-8")

    def _make_default(self, aid: str) -> None:
        for d in self.dir.iterdir():
            if d.is_dir() and d.name != aid and (other := self._read(d)) and other["default"]:
                self._write({**other, "default": False})

    def create(self, fields: dict[str, Any]) -> dict[str, Any]:
        src = self.get(fields.get("copy_from"), full=True) if fields.get("copy_from") else None
        if fields.get("copy_from") and src is None:
            raise KeyError(f"要复制的员工不存在：{fields['copy_from']}")
        aid = _valid_id(str(fields.get("id") or f"agent-{secrets.token_hex(3)}"))
        with _lock:
            if self._path(aid).exists():
                raise FileExistsError(f"员工已存在：{aid}")
            base = {k: v for k, v in (src or {}).items() if k in FIELDS}
            a = self._apply(_normalize(aid, {**base, "default": False}), {k: v for k, v in fields.items()
                                                                         if k in FIELDS and k != "id"})
            self._write(a)
            self._texts(aid, {"persona": (src or {}).get("persona", DEFAULT_PERSONA),
                              "playbook": (src or {}).get("playbook", "")})
            self._texts(aid, fields)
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
            a = self._apply(dict(cur), {k: v for k, v in fields.items() if k in FIELDS and k != "id"})
            self._write(a)
            self._texts(aid, fields)
            if a["default"]:
                self._make_default(aid)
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
