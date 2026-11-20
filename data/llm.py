"""OpenAI 兼容接口的最小客户端（仅标准库），带按请求内容寻址的磁盘缓存。

配置读环境变量：LLM_BASE_URL（以 /v1 结尾）、LLM_API_KEY、LLM_MODEL。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path


class LLMError(RuntimeError):
    pass


class LLM:
    def __init__(self, cache_dir: str | Path, base_url: str | None = None, api_key: str | None = None,
                 model: str | None = None, timeout: float = 120, retries: int = 3):
        self.base_url = (base_url or os.environ.get("LLM_BASE_URL", "")).rstrip("/")
        self.api_key = api_key or os.environ.get("LLM_API_KEY", "")
        self.model = model or os.environ.get("LLM_MODEL", "")
        if not (self.base_url and self.api_key and self.model):
            raise LLMError("缺少 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL；不调用模型时请加 --no-llm")
        self.timeout, self.retries = timeout, retries
        self.cache_dir = Path(cache_dir)
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.usage = {"requests": 0, "cache_hits": 0, "prompt_tokens": 0, "completion_tokens": 0}
        self._lock = threading.Lock()

    def chat_json(self, messages: list[dict], max_tokens: int = 800, temperature: float = 0.2) -> dict:
        """请求并解析 JSON 对象回复；相同请求命中缓存不再计费。"""
        body = {"model": self.model, "messages": messages, "max_tokens": max_tokens,
                "temperature": temperature, "response_format": {"type": "json_object"}}
        key = hashlib.sha256(json.dumps(body, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
        cached = self.cache_dir / f"{key}.json"
        if cached.exists():
            with self._lock:
                self.usage["cache_hits"] += 1
            return json.loads(cached.read_text(encoding="utf-8"))

        last_error: Exception | None = None
        for attempt in range(self.retries):
            try:
                data = self._post(body)
                text = data["choices"][0]["message"]["content"]
                result = _parse_json(text)
                with self._lock:
                    self.usage["requests"] += 1
                    for k in ("prompt_tokens", "completion_tokens"):
                        self.usage[k] += int((data.get("usage") or {}).get(k, 0))
                tmp = cached.with_suffix(".tmp")
                tmp.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
                tmp.replace(cached)
                return result
            except (urllib.error.URLError, TimeoutError, KeyError, ValueError) as e:
                last_error = e
                if isinstance(e, urllib.error.HTTPError) and e.code in (400, 401, 403, 404):
                    break  # 参数或鉴权错误，重试无意义
                time.sleep(2 ** attempt)
        raise LLMError(f"模型请求失败：{last_error}")

    def _post(self, body: dict) -> dict:
        req = urllib.request.Request(
            f"{self.base_url}/chat/completions",
            data=json.dumps(body).encode(),
            headers={"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            return json.loads(resp.read())


def _parse_json(text: str) -> dict:
    text = text.strip()
    fenced = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, re.S)
    if fenced:
        text = fenced.group(1)
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end < start:
        raise ValueError(f"回复不是 JSON：{text[:200]}")
    return json.loads(text[start:end + 1])
