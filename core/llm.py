"""模型服务（workspace/models.yaml）与 OpenAI 兼容的 chat.completions 客户端（标准库 urllib）。

models.yaml 每项：id / label / kind / base_url / model / api_key_env / supports_lora / loras[{name,label}] / enabled。
- kind：local（本机或局域网推理服务，如 vLLM、Ollama）或 remote（远程 API）；未填写时按 base_url 的地址推断。
- LoRA：vLLM 多 LoRA 把请求里的 model 换成 LoRA 名即可；Ollama 等可以把不同模型 tag 当作 LoRA 列出来选。
- API key 不写进 models.yaml：界面填写的存 data/secrets.json（0600，不入库）。
  优先级：secrets.json → api_key_env 指定的环境变量 → 全局 LLM_API_KEY。
- 兼容旧配置：设置了 LLM_BASE_URL / LLM_MODEL 时自动有一个 id=env 的服务；
  models.yaml 里 id=env 的项若 base_url / model 留空，也取这两个环境变量。
可选环境变量：LLM_TIMEOUT（秒，默认 90）、LLM_TEMPERATURE（默认 0.4）、PCA_SECRETS（secrets.json 路径）。
"""

from __future__ import annotations

import json
import os
import re
import threading
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

from .secrets import read_secrets, secrets_path, set_secret

ENV_ID = "env"
FIELDS = ("id", "label", "kind", "base_url", "model", "service_tier", "api_key_env", "supports_lora", "loras", "enabled")
_HEADER = "# 模型服务（OpenAI 兼容）。API key 不写在这里：界面填写的存 data/secrets.json，或用 api_key_env 指定环境变量。\n"
_lock = threading.RLock()


class LLMError(RuntimeError):
    pass


@dataclass
class Target:
    """一次调用的落点。model 是请求里实际发送的模型名（有 LoRA 时就是 LoRA 名）。"""
    provider: str | None
    base_url: str
    model: str
    base_model: str = ""
    lora: str | None = None
    api_key: str = field(default="", repr=False)
    temperature: float | None = None
    service_tier: str | None = None

    @property
    def usable(self) -> bool:
        return bool(self.base_url and self.model)

    def meta(self) -> dict[str, Any]:
        return {"provider": self.provider, "model": self.model, "base_model": self.base_model, "lora": self.lora}


def _valid_id(mid: str) -> str:
    if not re.fullmatch(r"[\w][\w\-.]*", mid or ""):
        raise ValueError(f"非法服务编号：{mid!r}（只能用字母、数字、下划线、- 和 .）")
    return mid


KINDS = ("local", "remote")
_LOCAL_HOST = re.compile(r"^(localhost|127\.|0\.0\.0\.0$|\[?::1\]?$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|.+\.local$)")


def guess_kind(base_url: str) -> str:
    """没有显式 kind 时，按服务地址判断：本机 / 局域网地址视为 local，其余为 remote。"""
    host = re.sub(r"^[a-z][a-z0-9+.-]*://", "", (base_url or "").strip().lower()).split("/")[0].rsplit("@", 1)[-1]
    host = re.sub(r":\d+$", "", host)
    return "local" if host and _LOCAL_HOST.match(host) else "remote"


def _normalize(raw: dict[str, Any]) -> dict[str, Any]:
    entries = raw.get("loras") or []
    if not isinstance(entries, list):
        raise ValueError("loras 需要是列表")
    loras = []
    for x in entries:
        if isinstance(x, str):
            x = {"name": x}
        if not isinstance(x, dict):
            raise ValueError("每个 LoRA 都需要名称")
        if x.get("name"):
            loras.append({"name": str(x["name"]), "label": str(x.get("label") or x["name"])})
    mid = str(raw.get("id") or "")
    base_url = str(raw.get("base_url") or "")
    kind = str(raw.get("kind") or "").strip().lower() or guess_kind(base_url)
    if kind not in KINDS:
        raise ValueError(f"kind 只能取：{' / '.join(KINDS)}")
    raw_tier = raw.get("service_tier")
    if raw_tier is not None and not isinstance(raw_tier, str):
        raise ValueError("service_tier 需要是字符串")
    service_tier = (raw_tier or "").strip() or None
    return {"id": mid, "label": str(raw.get("label") or mid), "kind": kind, "base_url": base_url,
            "model": str(raw.get("model") or ""), "service_tier": service_tier,
            "api_key_env": str(raw.get("api_key_env") or "") or None,
            "supports_lora": bool(raw.get("supports_lora", False)), "loras": loras,
            "enabled": raw.get("enabled", True) is not False}


class Models:
    """模型服务注册表：models.yaml + secrets.json，每次读文件，进程内无缓存。"""

    def __init__(self, root: str | Path, secrets: str | Path | None = None):
        self.path = Path(root) / "models.yaml"
        self.secrets_file = Path(secrets) if secrets else secrets_path()

    # ---- 读 ----
    def _raw(self) -> list[dict[str, Any]]:
        with _lock:
            if not self.path.exists():
                return []
            data = yaml.safe_load(self.path.read_text(encoding="utf-8")) or {}
        items = data.get("models", []) if isinstance(data, dict) else data
        return [dict(x) for x in items or [] if isinstance(x, dict) and x.get("id")]

    def list(self) -> list[dict[str, Any]]:
        out = []
        for raw in self._raw():
            m = _normalize(raw)
            if m["id"] == ENV_ID:
                m["base_url"] = m["base_url"] or os.environ.get("LLM_BASE_URL", "")
                m["model"] = m["model"] or os.environ.get("LLM_MODEL", "")
                if "service_tier" not in raw and os.environ.get("LLM_SERVICE_TIER"):
                    m["service_tier"] = os.environ["LLM_SERVICE_TIER"].strip() or None
                m["api_key_env"] = m["api_key_env"] or "LLM_API_KEY"
                if not raw.get("kind"):
                    m["kind"] = guess_kind(m["base_url"])
            out.append(m)
        if all(m["id"] != ENV_ID for m in out) and os.environ.get("LLM_BASE_URL") and os.environ.get("LLM_MODEL"):
            out.insert(0, {**_normalize({"id": ENV_ID, "label": "环境变量 LLM_*", "api_key_env": "LLM_API_KEY",
                                         "base_url": os.environ["LLM_BASE_URL"], "model": os.environ["LLM_MODEL"],
                                         "service_tier": os.environ.get("LLM_SERVICE_TIER")}),
                           "virtual": True})
        return out

    def get(self, mid: str | None) -> dict[str, Any] | None:
        return next((m for m in self.list() if m["id"] == mid), None)

    @staticmethod
    def usable(m: dict[str, Any] | None) -> bool:
        return bool(m and m["enabled"] and m["base_url"] and m["model"])

    def any_usable(self) -> bool:
        return any(self.usable(m) for m in self.list())

    # ---- key ----
    def set_key(self, mid: str, key: str | None) -> None:
        set_secret(self.secrets_file, "models", mid, key)

    def key_for(self, m: dict[str, Any]) -> tuple[str, str]:
        """返回 (key, 来源 secrets/env/none)。"""
        try:
            key = (read_secrets(self.secrets_file).get("models") or {}).get(m["id"])
        except OSError:
            key = None
        if key:
            return str(key), "secrets"
        for env in (m.get("api_key_env"), "LLM_API_KEY"):
            if env and os.environ.get(env):
                return os.environ[env], "env"
        return "", "none"

    def public(self, m: dict[str, Any]) -> dict[str, Any]:
        """接口返回用：绝不含 key 本身。"""
        source = self.key_for(m)[1]
        return {**{k: m[k] for k in FIELDS}, "key_configured": source != "none", "key_source": source,
                "usable": self.usable(m), "virtual": bool(m.get("virtual"))}

    # ---- 写 ----
    def _save(self, items: list[dict[str, Any]]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        dumped = []
        for m in items:
            out = _normalize(m)
            if "service_tier" not in m and out["service_tier"] is None:
                out.pop("service_tier", None)
            dumped.append(out)
        body = yaml.safe_dump({"models": dumped}, allow_unicode=True, sort_keys=False)
        tmp = self.path.with_suffix(".yaml.tmp")
        tmp.write_text(_HEADER + body, encoding="utf-8")
        tmp.replace(self.path)

    @staticmethod
    def _clean(fields: dict[str, Any]) -> dict[str, Any]:
        out = {k: v for k, v in fields.items() if k in FIELDS and k != "id"}
        for k in ("supports_lora", "enabled"):
            if k in out:
                out[k] = bool(out[k])
        return out

    def create(self, fields: dict[str, Any]) -> dict[str, Any]:
        mid = _valid_id(str(fields.get("id") or ""))
        with _lock:
            items = self._raw()
            if any(x["id"] == mid for x in items):
                raise FileExistsError(f"服务已存在：{mid}")
            items.append({"id": mid, **self._clean(fields)})
            self._save(items)
            if fields.get("api_key"):
                self.set_key(mid, str(fields["api_key"]))
            return self.get(mid)

    def update(self, mid: str, fields: dict[str, Any]) -> dict[str, Any]:
        with _lock:
            items = self._raw()
            cur = next((x for x in items if x["id"] == mid), None)
            if cur is None:
                virtual = self.get(mid)
                if not virtual:
                    raise KeyError(f"服务不存在：{mid}")
                cur = {"id": mid, "label": virtual["label"], "api_key_env": virtual["api_key_env"]}  # 落盘虚拟服务
                items.append(cur)
            cur.update(self._clean(fields))
            self._save(items)
            if "api_key" in fields and fields["api_key"] is not None:
                self.set_key(mid, str(fields["api_key"]))
            return self.get(mid)

    def delete(self, mid: str) -> None:
        with _lock:
            items = self._raw()
            if not any(x["id"] == mid for x in items):
                if self.get(mid):
                    raise PermissionError("这个服务来自环境变量 LLM_BASE_URL / LLM_MODEL，去掉环境变量即可")
                raise KeyError(f"服务不存在：{mid}")
            self._save([x for x in items if x["id"] != mid])
            self.set_key(mid, None)

    # ---- 调用落点 ----
    def target(self, provider: str | None = None, model: str | None = None, lora: str | None = None,
               temperature: float | None = None, *, include_disabled: bool = False) -> Target:
        """provider 为空时用第一个可用服务；服务不可用时返回 usable=False 的 Target，由 chat 报错。"""
        m = self.get(provider) if provider else next((x for x in self.list() if self.usable(x)), None)
        if m is None or (not m["enabled"] and not include_disabled):
            return Target(provider, "", "", lora=lora or None, temperature=temperature)
        base_model = model or m["model"]
        return Target(m["id"], m["base_url"], lora or base_model, base_model, lora or None,
                      self.key_for(m)[0], temperature, m.get("service_tier"))


def configured(models: Models | None = None) -> bool:
    """有没有可用的模型服务。不传 models 时只看环境变量（旧配置）。"""
    if models is not None:
        return models.any_usable()
    return bool(os.environ.get("LLM_BASE_URL") and os.environ.get("LLM_MODEL"))


def env_target() -> Target:
    return Target(ENV_ID, os.environ.get("LLM_BASE_URL", ""), os.environ.get("LLM_MODEL", ""),
                  os.environ.get("LLM_MODEL", ""), None, os.environ.get("LLM_API_KEY", ""),
                  service_tier=os.environ.get("LLM_SERVICE_TIER", "").strip() or None)


def chat(messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None = None,
         temperature: float | None = None, target: Target | None = None,
         max_tokens: int | None = None, timeout: float | None = None) -> dict[str, Any]:
    """返回 choices[0].message：{"role":"assistant","content":str|None,"tool_calls":[...]?}。"""
    target = target or env_target()
    if not target.usable:
        raise LLMError(f"LLM 未配置：模型服务 {target.provider or '（未指定）'} 不可用，请在设置里配置模型服务")
    temp = temperature if temperature is not None else target.temperature
    body: dict[str, Any] = {
        "model": target.model,
        "messages": messages,
        "temperature": temp if temp is not None else float(os.environ.get("LLM_TEMPERATURE", 0.4)),
    }
    if max_tokens:
        body["max_tokens"] = max_tokens
    if target.service_tier:
        body["service_tier"] = target.service_tier
    if target.model.rsplit("/", 1)[-1].startswith(("deepseek-v4", "deepseek-flash")):
        body["thinking"] = {"type": "disabled"}
        body["reasoning_effort"] = "none"
    if tools:
        body["tools"] = tools
        body["tool_choice"] = "auto"
    headers = {"Content-Type": "application/json"}
    if target.api_key:
        headers["Authorization"] = f"Bearer {target.api_key}"
    url = target.base_url.rstrip("/") + "/chat/completions"
    req_timeout = float(timeout) if timeout is not None else float(os.environ.get("LLM_TIMEOUT", 90))
    try:
        req = urllib.request.Request(url, json.dumps(body, ensure_ascii=False).encode(), headers, method="POST")
        with urllib.request.urlopen(req, timeout=req_timeout) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        e.close()
        raise LLMError(f"LLM 接口返回 HTTP {e.code}") from None
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise LLMError(f"LLM 接口连接失败：{type(e).__name__}") from None
    except ValueError:
        raise LLMError("LLM 请求地址或参数无效") from None
    try:
        message = json.loads(raw)["choices"][0]["message"]
    except (KeyError, IndexError, TypeError, ValueError):
        raise LLMError("LLM 返回格式异常") from None
    if not isinstance(message, dict) or not isinstance(message.get("content"), (str, type(None))):
        raise LLMError("LLM 返回格式异常")
    raw_calls = message.get("tool_calls")
    if raw_calls is not None:
        if not isinstance(raw_calls, list):
            raise LLMError("LLM 返回格式异常：tool_calls 必须是列表")
        for c in raw_calls:
            if not isinstance(c, dict):
                raise LLMError("LLM 返回格式异常：tool_calls 项必须是对象")
            fn = c.get("function")
            if not isinstance(fn, dict) or not isinstance(fn.get("name"), str) or not fn["name"].strip():
                raise LLMError("LLM 返回格式异常：tool_calls 缺少有效的 function.name")
    return message
