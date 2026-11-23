"""独立 Embedding 服务子系统：支持本地 ONNX（fastembed）与在线 OpenAI 兼容服务自由切换与扩展。"""

from .embedding_adapter import (
    DEFAULT_FASTEMBED_MODEL,
    BackendSpec,
    EmbeddingError,
    EmbeddingTarget,
    available_backends,
    backend_available,
    clear_fastembed_cache,
    cosine_similarity,
    embed_texts,
    get_backend,
    register_backend,
)
from .embedding_registry import ENV_ID, FIELDS, KINDS, Embeddings, configured, env_target

__all__ = [
    "BackendSpec",
    "DEFAULT_FASTEMBED_MODEL",
    "ENV_ID",
    "EmbeddingError",
    "EmbeddingTarget",
    "Embeddings",
    "FIELDS",
    "KINDS",
    "available_backends",
    "backend_available",
    "clear_fastembed_cache",
    "configured",
    "cosine_similarity",
    "embed_texts",
    "env_target",
    "get_backend",
    "register_backend",
]
