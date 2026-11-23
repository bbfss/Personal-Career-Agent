"""Embedding 服务注册表（workspace/embeddings.yaml + data/secrets.json）。

参照 core/llm.py::Models 设计，每次读盘、进程内无配置缓存：
- embeddings.yaml 顶层包含 `active`（默认选中的 Embedding 服务 ID）与 `embeddings` 列表；
- 每项字段：id / label / kind ("local" | "remote") / backend / base_url / model / api_key_env / dimensions / enabled；
- API key 严禁写入 embeddings.yaml，界面或接口写入的保存在 data/secrets.json（0600 权限）的 `secrets["embeddings"][eid]`；
  优先级：secrets.json → api_key_env 指定的环境变量 → 全局 EMBEDDING_API_KEY（remote 服务兜底）；
- 兼容环境变量兜底：设置了 EMBEDDING_BASE_URL + EMBEDDING_MODEL 时自动提供 id="env" 的虚拟配置；
  若 embeddings.yaml 中 id="env" 的 base_url / model 留空，也自动回落到这两个环境变量。
"""

from __future__ import annotations

import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Sequence

import yaml

from ..secrets import read_secrets, secrets_path, set_secret
from .embedding_adapter import (
    DEFAULT_FASTEMBED_MODEL,
    EmbeddingError,
    EmbeddingTarget,
    available_backends,
    backend_available,
    embed_texts,
    get_backend,
    redact_secret,
)

ENV_ID = "env"
KINDS = ("local", "remote")
FIELDS = ("id", "label", "kind", "backend", "base_url", "model", "api_key_env", "dimensions", "enabled")
_HEADER = (
    "# Embedding 向量服务（支持本地与在线模型自由切换）。"
    "API key 不写在这里：界面填写的存 data/secrets.json，或用 api_key_env 指定环境变量。\n"
)
_lock = threading.RLock()
_UNSET = object()


def _valid_id(eid: str) -> str:
    if not re.fullmatch(r"[\w][\w\-.]*", eid or ""):
        raise ValueError(f"非法 Embedding 服务编号：{eid!r}（只能用字母、数字、下划线、- 和 .）")
    return eid


def _parse_dimensions(raw: Any) -> int | None:
    if raw in (None, ""):
        return None
    if isinstance(raw, bool):
        raise ValueError("dimensions 必须是正整数")
    try:
        value = int(raw)
    except (TypeError, ValueError):
        raise ValueError("dimensions 必须是正整数") from None
    if value <= 0:
        raise ValueError("dimensions 必须是正整数")
    return value


def _normalize(raw: dict[str, Any], *, require_registered_backend: bool = False) -> dict[str, Any]:
    eid = str(raw.get("id") or "")
    raw_kind = str(raw.get("kind") or "").strip().lower()
    raw_backend = str(raw.get("backend") or "").strip().lower()

    if not raw_kind:
        kind = "local" if raw_backend == "fastembed" else "remote"
    else:
        kind = raw_kind
    if kind not in KINDS:
        raise ValueError(f"kind 只能取：{' / '.join(KINDS)}")

    backend = raw_backend or ("fastembed" if kind == "local" else "openai")
    if require_registered_backend and get_backend(backend) is None:
        raise ValueError(f"不支持的 Embedding 后端：{backend}；可用：{', '.join(available_backends())}")

    model = str(raw.get("model") or "").strip()
    if backend == "fastembed" and not model and "model" not in raw:
        model = DEFAULT_FASTEMBED_MODEL

    return {
        "id": eid,
        "label": str(raw.get("label") or eid),
        "kind": kind,
        "backend": backend,
        "base_url": str(raw.get("base_url") or "").strip(),
        "model": model,
        "api_key_env": str(raw.get("api_key_env") or "").strip() or None,
        "dimensions": _parse_dimensions(raw.get("dimensions")),
        "enabled": raw.get("enabled", True) is not False,
    }


def _resolve_item(raw: dict[str, Any]) -> dict[str, Any]:
    item = _normalize(raw)
    if item["id"] == ENV_ID:
        item["base_url"] = item["base_url"] or os.environ.get("EMBEDDING_BASE_URL", "").strip()
        item["model"] = item["model"] or os.environ.get("EMBEDDING_MODEL", "").strip()
        item["api_key_env"] = item["api_key_env"] or "EMBEDDING_API_KEY"
        if item["dimensions"] is None and os.environ.get("EMBEDDING_DIMENSIONS"):
            try:
                item["dimensions"] = _parse_dimensions(os.environ.get("EMBEDDING_DIMENSIONS"))
            except ValueError:
                pass
    return item


class Embeddings:
    """Embedding 服务注册表：embeddings.yaml + secrets.json，每次读盘，进程内无配置缓存。"""

    def __init__(self, root: str | Path, secrets: str | Path | None = None):
        self.path = Path(root) / "embeddings.yaml"
        self.secrets_file = Path(secrets) if secrets else secrets_path()

    # ---- 读 ----
    def _load_raw(self) -> tuple[str | None, list[dict[str, Any]]]:
        with _lock:
            if not self.path.exists():
                return None, []
            data = yaml.safe_load(self.path.read_text(encoding="utf-8")) or {}
        if isinstance(data, dict):
            active = str(data.get("active") or "").strip() or None
            items = data.get("embeddings") or []
        elif isinstance(data, list):
            active = None
            items = data
        else:
            active = None
            items = []
        return active, [dict(x) for x in items if isinstance(x, dict) and x.get("id")]

    def _list_with_active(self) -> tuple[str | None, list[dict[str, Any]]]:
        configured_active, raw_items = self._load_raw()
        out = [_resolve_item(raw) for raw in raw_items]
        if (
            all(item["id"] != ENV_ID for item in out)
            and os.environ.get("EMBEDDING_BASE_URL", "").strip()
            and os.environ.get("EMBEDDING_MODEL", "").strip()
        ):
            env_item = _resolve_item({
                "id": ENV_ID,
                "label": "环境变量 EMBEDDING_*",
                "kind": "remote",
                "backend": "openai",
                "base_url": os.environ["EMBEDDING_BASE_URL"],
                "model": os.environ["EMBEDDING_MODEL"],
                "api_key_env": "EMBEDDING_API_KEY",
                "enabled": True,
            })
            out.insert(0, {**env_item, "virtual": True})

        ids = {item["id"] for item in out}
        if configured_active and configured_active in ids:
            active = configured_active
        else:
            active = (
                next((x["id"] for x in out if self.usable(x)), None)
                or next((x["id"] for x in out if x["enabled"]), None)
                or (out[0]["id"] if out else None)
            )
        return active, out

    def list(self) -> list[dict[str, Any]]:
        return self._list_with_active()[1]

    def get(self, eid: str | None) -> dict[str, Any] | None:
        if not eid:
            return None
        return next((item for item in self.list() if item["id"] == eid), None)

    def active_id(self) -> str | None:
        return self._list_with_active()[0]

    @staticmethod
    def usable(item: dict[str, Any] | None) -> bool:
        if not item or not item.get("enabled"):
            return False
        spec = get_backend(str(item.get("backend") or ""))
        if spec is None or not item.get("model"):
            return False
        if item.get("kind") == "remote" or spec.requires_base_url:
            return bool(item.get("base_url"))
        return True

    @classmethod
    def available(cls, item: dict[str, Any] | None) -> bool:
        """配置可用且当前运行环境的后端依赖已就绪。"""
        return cls.usable(item) and backend_available(str((item or {}).get("backend") or ""))

    def any_usable(self) -> bool:
        return any(self.usable(item) for item in self.list())

    def any_available(self) -> bool:
        return any(self.available(item) for item in self.list())

    # ---- key ----
    def set_key(self, eid: str, key: str | None) -> None:
        set_secret(self.secrets_file, "embeddings", eid, key)

    def key_for(self, item: dict[str, Any]) -> tuple[str, str]:
        """返回 (key, 来源 secrets/env/none)。优先级：secrets.json → api_key_env → EMBEDDING_API_KEY。"""
        try:
            key = (read_secrets(self.secrets_file).get("embeddings") or {}).get(item["id"])
        except OSError:
            key = None
        if key:
            return str(key), "secrets"
        envs: list[str | None] = [item.get("api_key_env")]
        spec = get_backend(str(item.get("backend") or ""))
        if item.get("kind") == "remote" or item.get("id") == ENV_ID or (spec and spec.requires_base_url):
            envs.append("EMBEDDING_API_KEY")
        for env in envs:
            if env and os.environ.get(env):
                return os.environ[env], "env"
        return "", "none"

    def public(self, item: dict[str, Any], *, active_id: Any = _UNSET) -> dict[str, Any]:
        """接口返回用：脱敏展示，绝不含 key 本身。"""
        source = self.key_for(item)[1]
        cur_active = self.active_id() if active_id is _UNSET else active_id
        return {
            **{k: item[k] for k in FIELDS},
            "key_configured": source != "none",
            "key_source": source,
            "active": item["id"] == cur_active,
            "usable": self.usable(item),
            "available": self.available(item),
            "virtual": bool(item.get("virtual")),
        }

    # ---- 写 ----
    def _save(self, active: str | None, items: list[dict[str, Any]]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload: dict[str, Any] = {}
        if active:
            payload["active"] = active
        payload["embeddings"] = [_normalize(item) for item in items]
        body = yaml.safe_dump(payload, allow_unicode=True, sort_keys=False)
        tmp = self.path.with_suffix(".yaml.tmp")
        tmp.write_text(_HEADER + body, encoding="utf-8")
        tmp.replace(self.path)

    @staticmethod
    def _clean(fields: dict[str, Any]) -> dict[str, Any]:
        out = {k: v for k, v in fields.items() if k in FIELDS and k != "id"}
        if "enabled" in out:
            out["enabled"] = bool(out["enabled"])
        return out

    def _pick_fallback_active(self, items: list[dict[str, Any]]) -> str | None:
        resolved = [_resolve_item(x) for x in items]
        return (
            next((x["id"] for x in resolved if self.usable(x)), None)
            or next((x["id"] for x in resolved if x["enabled"]), None)
            or (resolved[0]["id"] if resolved else None)
        )

    def create(self, fields: dict[str, Any]) -> dict[str, Any]:
        eid = _valid_id(str(fields.get("id") or ""))
        with _lock:
            active, items = self._load_raw()
            if any(x["id"] == eid for x in items):
                raise FileExistsError(f"Embedding 服务已存在：{eid}")
            candidate = _normalize({"id": eid, **self._clean(fields)}, require_registered_backend=True)
            items.append(candidate)
            if fields.get("active") is True or not active:
                active = eid
            self._save(active, items)
            if fields.get("api_key"):
                self.set_key(eid, str(fields["api_key"]))
            return self.get(eid)  # type: ignore[return-value]

    def update(self, eid: str, fields: dict[str, Any]) -> dict[str, Any]:
        with _lock:
            active, items = self._load_raw()
            idx = next((i for i, x in enumerate(items) if x["id"] == eid), None)
            if idx is None:
                virtual = self.get(eid)
                if not virtual:
                    raise KeyError(f"Embedding 服务不存在：{eid}")
                base = {
                    "id": eid,
                    "label": virtual["label"],
                    "kind": virtual["kind"],
                    "backend": virtual["backend"],
                    "base_url": "",
                    "model": "",
                    "api_key_env": virtual["api_key_env"],
                    "dimensions": virtual["dimensions"],
                    "enabled": virtual["enabled"],
                }
                merged = {**base, **self._clean(fields)}
                normalized = _normalize(merged, require_registered_backend=True)
                items.append(normalized)
            else:
                merged = {**items[idx], **self._clean(fields)}
                normalized = _normalize(merged, require_registered_backend=True)
                items[idx] = normalized
            if fields.get("active") is True:
                active = eid
            elif not active:
                active = self._pick_fallback_active(items)
            self._save(active, items)
            if "api_key" in fields and fields["api_key"] is not None:
                self.set_key(eid, str(fields["api_key"]))
            return self.get(eid)  # type: ignore[return-value]

    def set_active(self, eid: str) -> dict[str, Any]:
        """将指定服务设为当前默认启用 Embedding（一键切换）。"""
        with _lock:
            _, items = self._load_raw()
            idx = next((i for i, x in enumerate(items) if x["id"] == eid), None)
            if idx is None:
                virtual = self.get(eid)
                if not virtual:
                    raise KeyError(f"Embedding 服务不存在：{eid}")
                items.append(_normalize({
                    "id": eid,
                    "label": virtual["label"],
                    "kind": virtual["kind"],
                    "backend": virtual["backend"],
                    "base_url": "",
                    "model": "",
                    "api_key_env": virtual["api_key_env"],
                    "dimensions": virtual["dimensions"],
                    "enabled": True,
                }))
            else:
                items[idx] = _normalize({**items[idx], "enabled": True})
            self._save(eid, items)
            return self.get(eid)  # type: ignore[return-value]

    def delete(self, eid: str) -> None:
        with _lock:
            active, items = self._load_raw()
            if not any(x["id"] == eid for x in items):
                if self.get(eid):
                    raise PermissionError("这个服务来自环境变量 EMBEDDING_BASE_URL / EMBEDDING_MODEL，去掉环境变量即可")
                raise KeyError(f"Embedding 服务不存在：{eid}")
            remaining = [x for x in items if x["id"] != eid]
            if active == eid:
                active = self._pick_fallback_active(remaining)
            self._save(active, remaining)
            self.set_key(eid, None)

    # ---- 调用落点 / 推理 / 连通性测试 ----
    def target(self, eid: str | None = None, *, include_disabled: bool = False) -> EmbeddingTarget:
        """eid 为空时使用当前 active 服务；服务不可用时返回 usable=False 的 EmbeddingTarget。"""
        if eid:
            item = self.get(eid)
            if item is None or (not item["enabled"] and not include_disabled):
                return EmbeddingTarget(provider=eid, backend="", model="")
        else:
            aid, items = self._list_with_active()
            item = next((x for x in items if x["id"] == aid), None) if aid else None
            if not include_disabled and (item is None or not self.usable(item)):
                fallback = next((x for x in items if self.usable(x)), None)
                item = fallback
            if item is None or (not item["enabled"] and not include_disabled):
                return EmbeddingTarget(provider=aid, backend="", model="")
        return EmbeddingTarget(
            provider=item["id"],
            backend=item["backend"],
            model=item["model"],
            kind=item["kind"],
            base_url=item["base_url"],
            api_key=self.key_for(item)[0],
            dimensions=item["dimensions"],
        )

    def embed(self, texts: Sequence[str], eid: str | None = None) -> list[list[float]]:
        """统一文本向量化入口。"""
        return embed_texts(texts, self.target(eid))

    def test(self, eid: str | None = None, *, text: str = "测试连通性 ping") -> dict[str, Any]:
        """测试指定（或当前 active）Embedding 服务连通性，返回维度与耗时，绝不泄露密钥。"""
        if eid and self.get(eid) is None:
            raise KeyError(f"Embedding 服务不存在：{eid}")
        target = self.target(eid, include_disabled=True)
        t0 = time.perf_counter()
        try:
            vectors = embed_texts([text], target)
            dims = len(vectors[0]) if vectors and vectors[0] else target.dimensions
            res: dict[str, Any] = {
                "ok": True,
                "model": target.model,
                "backend": target.backend,
                "dimensions": dims,
            }
        except EmbeddingError as e:
            res = {
                "ok": False,
                "model": target.model,
                "backend": target.backend,
                "dimensions": target.dimensions,
                "error": redact_secret(str(e), target.api_key),
            }
        res["latency_ms"] = int((time.perf_counter() - t0) * 1000)
        return res


def configured(embeddings: Embeddings | None = None) -> bool:
    """有没有可用的 Embedding 服务。不传 embeddings 时只看环境变量。"""
    if embeddings is not None:
        return embeddings.any_usable()
    return bool(os.environ.get("EMBEDDING_BASE_URL", "").strip() and os.environ.get("EMBEDDING_MODEL", "").strip())


def env_target() -> EmbeddingTarget:
    dims: int | None = None
    if os.environ.get("EMBEDDING_DIMENSIONS"):
        try:
            dims = _parse_dimensions(os.environ.get("EMBEDDING_DIMENSIONS"))
        except ValueError:
            dims = None
    return EmbeddingTarget(
        provider=ENV_ID,
        backend="openai",
        model=os.environ.get("EMBEDDING_MODEL", "").strip(),
        kind="remote",
        base_url=os.environ.get("EMBEDDING_BASE_URL", "").strip(),
        api_key=os.environ.get("EMBEDDING_API_KEY", ""),
        dimensions=dims,
    )
