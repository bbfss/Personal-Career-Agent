"""Embedding 适配器（embedding_adapter）：可扩展的后端适配与内置实现（openai / fastembed）及余弦相似度工具。

扩展方式：
    @register_backend("my_backend")
    def my_backend(texts: list[str], target: EmbeddingTarget) -> list[list[float]]:
        ...

内置后端：
- openai：兼容 OpenAI `/v1/embeddings` 的在线或本地 HTTP 服务（SiliconFlow、OpenAI、vLLM、Ollama 等），
  仅用标准库 urllib.request，绝不把 API key 写进日志或报错信息。
- fastembed：本地 ONNX CPU 轻量推理（默认模型 BAAI/bge-small-zh-v1.5），惰性导入并按模型名缓存实例；
  未安装 fastembed 时仅在调用时抛出清晰中文 EmbeddingError，绝不阻断服务启动。
"""

from __future__ import annotations

import importlib.util
import json
import math
import os
import sys
import threading
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Sequence

DEFAULT_FASTEMBED_MODEL = "BAAI/bge-small-zh-v1.5"

BackendFn = Callable[[list[str], "EmbeddingTarget"], list[list[float]]]
AvailabilityFn = Callable[[], bool]


class EmbeddingError(RuntimeError):
    """Embedding 配置、连接、依赖缺失或推理异常。"""


@dataclass(frozen=True)
class BackendSpec:
    name: str
    fn: BackendFn
    requires_base_url: bool = False
    is_available: AvailabilityFn = lambda: True


_registry_lock = threading.RLock()
_BACKENDS: dict[str, BackendSpec] = {}
_fastembed_lock = threading.RLock()
_fastembed_cache: dict[str, Any] = {}


@dataclass
class EmbeddingTarget:
    """一次向量化调用的落点。"""

    provider: str | None
    backend: str
    model: str
    kind: str = "remote"
    base_url: str = ""
    api_key: str = field(default="", repr=False)
    dimensions: int | None = None

    @property
    def usable(self) -> bool:
        if not (self.backend and self.model):
            return False
        spec = get_backend(self.backend)
        if spec is None:
            return False
        if self.kind == "remote" or spec.requires_base_url:
            return bool(self.base_url)
        return True

    def meta(self) -> dict[str, Any]:
        return {
            "provider": self.provider,
            "backend": self.backend,
            "kind": self.kind,
            "base_url": self.base_url,
            "model": self.model,
            "dimensions": self.dimensions,
        }


def redact_secret(text: str, secret: str) -> str:
    """防止密钥意外出现在报错文本中。"""
    if secret and secret in text:
        return text.replace(secret, "***")
    return text


def register_backend(
    name: str,
    fn: BackendFn | None = None,
    *,
    requires_base_url: bool = False,
    is_available: AvailabilityFn | None = None,
):
    """注册一个 Embedding 后端；支持装饰器 `@register_backend(name)` 或直接传入函数。"""
    key = str(name or "").strip().lower()
    if not key:
        raise ValueError("Embedding 后端名称不能为空")
    checker = is_available or (lambda: True)

    def _decorator(func: BackendFn) -> BackendFn:
        if not callable(func):
            raise TypeError("Embedding 后端实现必须是可调用对象")
        with _registry_lock:
            _BACKENDS[key] = BackendSpec(
                name=key,
                fn=func,
                requires_base_url=bool(requires_base_url),
                is_available=checker,
            )
        return func

    return _decorator(fn) if fn is not None else _decorator


def get_backend(name: str) -> BackendSpec | None:
    key = str(name or "").strip().lower()
    with _registry_lock:
        return _BACKENDS.get(key)


def available_backends() -> list[str]:
    """返回当前已注册的所有后端名称列表。"""
    with _registry_lock:
        return sorted(_BACKENDS.keys())


def backend_available(name: str) -> bool:
    """检查指定后端是否已注册且运行环境依赖就绪（不触发重量级模块导入）。"""
    spec = get_backend(name)
    if spec is None:
        return False
    try:
        return bool(spec.is_available())
    except Exception:
        return False


def clear_fastembed_cache() -> None:
    """清空进程内 fastembed 模型缓存（主要用于测试或释放内存）。"""
    with _fastembed_lock:
        _fastembed_cache.clear()


def _fastembed_installed() -> bool:
    if "fastembed" in sys.modules:
        return sys.modules["fastembed"] is not None
    try:
        return importlib.util.find_spec("fastembed") is not None
    except (ImportError, ValueError, AttributeError):
        return False


def _get_fastembed_model(model_name: str) -> Any:
    name = (model_name or DEFAULT_FASTEMBED_MODEL).strip() or DEFAULT_FASTEMBED_MODEL
    with _fastembed_lock:
        cached = _fastembed_cache.get(name)
        if cached is not None:
            return cached
        try:
            from fastembed import TextEmbedding  # type: ignore[import-not-found]
        except ImportError:
            raise EmbeddingError(
                "本地 fastembed 后端未安装，请先运行 `pip install fastembed` 安装，"
                "或在设置中切换为在线 Embedding 服务"
            ) from None
        try:
            kwargs: dict[str, Any] = {"model_name": name}
            cache_dir = os.environ.get("FASTEMBED_CACHE_PATH", "").strip()
            if cache_dir:
                kwargs["cache_dir"] = cache_dir
            instance = TextEmbedding(**kwargs)
        except Exception as e:
            raise EmbeddingError(f"加载本地 fastembed 模型 {name} 失败：{type(e).__name__}: {e}") from None
        _fastembed_cache[name] = instance
        return instance


@register_backend("openai", requires_base_url=True)
def _openai_backend(texts: list[str], target: EmbeddingTarget) -> list[list[float]]:
    """OpenAI `/v1/embeddings` 兼容后端（SiliconFlow / OpenAI / vLLM / Ollama）。"""
    base = target.base_url.rstrip("/")
    url = base if base.endswith("/embeddings") else f"{base}/embeddings"
    body: dict[str, Any] = {"model": target.model, "input": texts}
    if target.dimensions is not None:
        body["dimensions"] = int(target.dimensions)
    headers = {"Content-Type": "application/json"}
    if target.api_key:
        headers["Authorization"] = f"Bearer {target.api_key}"
    timeout = float(os.environ.get("EMBEDDING_TIMEOUT", 60))
    try:
        req = urllib.request.Request(
            url,
            json.dumps(body, ensure_ascii=False).encode("utf-8"),
            headers,
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        e.close()
        raise EmbeddingError(f"Embedding 接口返回 HTTP {e.code}") from None
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise EmbeddingError(f"Embedding 接口连接失败：{type(e).__name__}") from None
    except ValueError:
        raise EmbeddingError("Embedding 请求地址或参数无效") from None

    try:
        payload = json.loads(raw)
        items = payload["data"]
        if not isinstance(items, list) or len(items) != len(texts):
            raise EmbeddingError("Embedding 返回格式异常")
        if all(isinstance(x, dict) and isinstance(x.get("index"), int) for x in items):
            items = sorted(items, key=lambda x: x["index"])
        vectors: list[list[float]] = []
        for item in items:
            vec = item["embedding"]
            if not isinstance(vec, list) or not vec:
                raise EmbeddingError("Embedding 返回向量为空或格式异常")
            vectors.append([float(v) for v in vec])
    except EmbeddingError:
        raise
    except (KeyError, IndexError, TypeError, ValueError):
        raise EmbeddingError("Embedding 返回格式异常") from None
    return vectors


@register_backend("fastembed", requires_base_url=False, is_available=_fastembed_installed)
def _fastembed_backend(texts: list[str], target: EmbeddingTarget) -> list[list[float]]:
    """本地 ONNX CPU 推理后端（fastembed，按模型名进程内缓存实例）。"""
    model = _get_fastembed_model(target.model or DEFAULT_FASTEMBED_MODEL)
    try:
        raw = list(model.embed(texts))
    except EmbeddingError:
        raise
    except Exception as e:
        raise EmbeddingError(f"本地 fastembed 推理失败：{type(e).__name__}: {e}") from None
    if len(raw) != len(texts):
        raise EmbeddingError("本地 fastembed 返回的向量数量与输入不匹配")
    vectors: list[list[float]] = []
    for vec in raw:
        vals = vec.tolist() if hasattr(vec, "tolist") else list(vec)
        if not vals:
            raise EmbeddingError("本地 fastembed 返回了空向量")
        vectors.append([float(v) for v in vals])
    return vectors


def embed_texts(texts: Sequence[str], target: EmbeddingTarget | None) -> list[list[float]]:
    """统一文本向量化入口：根据 target.backend 路由到已注册后端。"""
    if isinstance(texts, (str, bytes)):
        raise EmbeddingError("texts 必须是字符串列表，不能直接传入单个字符串")
    items = [str(t) for t in texts]
    if target is None or not target.usable:
        provider = target.provider if target else None
        raise EmbeddingError(
            f"Embedding 未配置：服务 {provider or '（未指定）'} 不可用，请在设置中配置 Embedding 服务"
        )
    spec = get_backend(target.backend)
    if spec is None:
        raise EmbeddingError(f"不支持的 Embedding 后端：{target.backend}")
    if not items:
        return []
    try:
        raw_vectors = spec.fn(items, target)
    except EmbeddingError as e:
        raise EmbeddingError(redact_secret(str(e), target.api_key)) from None
    except Exception as e:
        msg = redact_secret(f"{type(e).__name__}: {e}", target.api_key)
        raise EmbeddingError(f"Embedding 后端 {target.backend} 执行失败：{msg}") from None

    if not isinstance(raw_vectors, list) or len(raw_vectors) != len(items):
        raise EmbeddingError("Embedding 返回的向量数量与输入不匹配")
    vectors: list[list[float]] = []
    for vec in raw_vectors:
        vals = vec.tolist() if hasattr(vec, "tolist") else list(vec)
        if not vals:
            raise EmbeddingError("Embedding 返回了空向量")
        vectors.append([float(v) for v in vals])
    return vectors


def cosine_similarity(a: Sequence[float], b: Sequence[float]) -> float:
    """计算两个等长数值向量的余弦相似度（纯标准库实现）。"""
    if len(a) != len(b):
        raise ValueError(f"向量维度不一致：{len(a)} != {len(b)}")
    if not a:
        return 0.0
    dot = 0.0
    norm_a = 0.0
    norm_b = 0.0
    for x, y in zip(a, b):
        fx, fy = float(x), float(y)
        dot += fx * fy
        norm_a += fx * fx
        norm_b += fy * fy
    if norm_a <= 0.0 or norm_b <= 0.0:
        return 0.0
    return max(-1.0, min(1.0, dot / (math.sqrt(norm_a) * math.sqrt(norm_b))))
