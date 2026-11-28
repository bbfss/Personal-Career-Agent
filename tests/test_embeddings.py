import json
import math
import shutil
import stat
import sys
import types
import urllib.error
from io import BytesIO
from pathlib import Path

import pytest
import yaml
from fastapi.testclient import TestClient

from core.embeddings import (
    EmbeddingError,
    Embeddings,
    EmbeddingTarget,
    available_backends,
    clear_fastembed_cache,
    configured,
    cosine_similarity,
    embed_texts,
    env_target,
    register_backend,
)
from core.embeddings import embedding_adapter as emb_adapter
from core.server import create_app

ROOT = Path(__file__).resolve().parent.parent
PUBLIC_KEYS = {
    "id",
    "label",
    "kind",
    "backend",
    "base_url",
    "model",
    "api_key_env",
    "dimensions",
    "enabled",
    "key_configured",
    "key_source",
    "active",
    "usable",
    "available",
    "virtual",
}
EMBEDDING_ENV_VARS = (
    "EMBEDDING_BASE_URL",
    "EMBEDDING_MODEL",
    "EMBEDDING_API_KEY",
    "EMBEDDING_DIMENSIONS",
    "SILICONFLOW_API_KEY",
    "PCA_SECRETS",
    "LLM_BASE_URL",
    "LLM_MODEL",
    "LLM_API_KEY",
)


def _clear_env(monkeypatch):
    for k in EMBEDDING_ENV_VARS:
        monkeypatch.delenv(k, raising=False)


def _make_client(tmp_path, monkeypatch, *, copy_workspace=True):
    ws = tmp_path / "workspace"
    if copy_workspace:
        shutil.copytree(ROOT / "examples" / "workspace", ws)
    else:
        ws.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("PCA_WORKSPACE", str(ws))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "data" / "console.db"))
    monkeypatch.setenv("PCA_BUBBLE_DELAY", "0")
    _clear_env(monkeypatch)
    app = create_app()
    c = TestClient(app, client=("127.0.0.1", 50000))
    c.__enter__()
    c.state = app.state.pca
    return c


@pytest.fixture()
def client(tmp_path, monkeypatch):
    c = _make_client(tmp_path, monkeypatch)
    yield c
    c.__exit__(None, None, None)


@pytest.fixture(autouse=True)
def reset_fastembed_cache():
    clear_fastembed_cache()
    yield
    clear_fastembed_cache()


class _FakeResponse:
    def __init__(self, payload: dict):
        self._data = json.dumps(payload, ensure_ascii=False).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self):
        return self._data


class _FakeArray:
    """模拟 fastembed 返回的 numpy.ndarray（带 tolist()）。"""

    def __init__(self, values: list[float]):
        self._values = values

    def tolist(self):
        return list(self._values)


def test_cosine_similarity_and_edge_cases():
    assert math.isclose(cosine_similarity([1.0, 0.0], [1.0, 0.0]), 1.0, rel_tol=1e-9)
    assert math.isclose(cosine_similarity([1.0, 0.0], [0.0, 1.0]), 0.0, abs_tol=1e-9)
    assert math.isclose(cosine_similarity([1.0, 2.0], [-1.0, -2.0]), -1.0, rel_tol=1e-9)
    assert math.isclose(cosine_similarity([3.0, 4.0], [6.0, 8.0]), 1.0, rel_tol=1e-9)
    assert cosine_similarity([0.0, 0.0], [1.0, 2.0]) == 0.0
    assert cosine_similarity([], []) == 0.0
    with pytest.raises(ValueError, match="维度不一致"):
        cosine_similarity([1.0, 2.0], [1.0])


def test_registry_crud_active_switch_and_yaml_persistence(tmp_path, monkeypatch):
    _clear_env(monkeypatch)
    shutil.copy2(ROOT / "examples" / "workspace" / "embeddings.yaml", tmp_path / "embeddings.yaml")
    reg = Embeddings(tmp_path, tmp_path / "secrets.json")

    items = reg.list()
    assert [x["id"] for x in items] == ["local-bge-small-zh", "env", "siliconflow-bge-m3"]
    assert reg.active_id() == "local-bge-small-zh"
    assert reg.usable(reg.get("local-bge-small-zh")) is True
    assert reg.usable(reg.get("env")) is False
    assert reg.usable(reg.get("siliconflow-bge-m3")) is False

    # 新建服务并校验字段
    created = reg.create({
        "id": "ollama-bge",
        "label": "本地 Ollama BGE",
        "kind": "local",
        "backend": "openai",
        "base_url": "http://127.0.0.1:11434/v1",
        "model": "bge-m3",
        "dimensions": 1024,
        "enabled": True,
    })
    assert created["id"] == "ollama-bge"
    assert created["dimensions"] == 1024
    assert reg.usable(created) is True
    assert reg.active_id() == "local-bge-small-zh"

    with pytest.raises(FileExistsError):
        reg.create({"id": "ollama-bge", "kind": "local", "backend": "openai", "base_url": "http://x/v1", "model": "m"})
    with pytest.raises(ValueError):
        reg.create({"id": "bad id!", "kind": "local", "backend": "fastembed", "model": "m"})
    with pytest.raises(ValueError):
        reg.create({"id": "bad-kind", "kind": "cloud", "backend": "openai", "base_url": "http://x/v1", "model": "m"})
    with pytest.raises(ValueError):
        reg.create({"id": "bad-backend", "kind": "local", "backend": "nonexistent", "model": "m"})
    with pytest.raises(ValueError):
        reg.create({"id": "bad-dim", "kind": "local", "backend": "fastembed", "model": "m", "dimensions": -1})
    with pytest.raises(ValueError):
        reg.create({"id": "bad-dim-bool", "kind": "local", "backend": "fastembed", "model": "m", "dimensions": True})

    # 更新字段
    updated = reg.update("ollama-bge", {"label": "Ollama BGE v2", "dimensions": 512})
    assert updated["label"] == "Ollama BGE v2" and updated["dimensions"] == 512
    cleared = reg.update("ollama-bge", {"dimensions": None})
    assert cleared["dimensions"] is None

    # 一键切换到原停用的在线服务：自动启用并写入顶层 active
    switched = reg.set_active("siliconflow-bge-m3")
    assert switched["enabled"] is True
    assert reg.active_id() == "siliconflow-bge-m3"
    saved_yaml = yaml.safe_load((tmp_path / "embeddings.yaml").read_text(encoding="utf-8"))
    assert saved_yaml["active"] == "siliconflow-bge-m3"
    assert reg.target().provider == "siliconflow-bge-m3"

    # 删除当前 active 服务后自动回落到其他可用服务
    reg.delete("siliconflow-bge-m3")
    assert reg.get("siliconflow-bge-m3") is None
    assert reg.active_id() == "local-bge-small-zh"

    with pytest.raises(KeyError):
        reg.delete("no-such-id")
    with pytest.raises(KeyError):
        reg.set_active("no-such-id")


def test_env_fallback_virtual_and_configured_entry(tmp_path, monkeypatch):
    _clear_env(monkeypatch)
    reg = Embeddings(tmp_path, tmp_path / "secrets.json")
    assert reg.list() == []
    assert reg.active_id() is None
    assert configured(reg) is False
    assert configured() is False

    monkeypatch.setenv("EMBEDDING_BASE_URL", "https://emb.example/v1")
    monkeypatch.setenv("EMBEDDING_MODEL", "text-embedding-3-small")
    monkeypatch.setenv("EMBEDDING_API_KEY", "sk-env-embed")
    monkeypatch.setenv("EMBEDDING_DIMENSIONS", "512")

    assert configured() is True
    assert configured(reg) is True
    (only,) = reg.list()
    assert only["id"] == "env" and only["virtual"] is True
    assert only["dimensions"] == 512
    assert reg.active_id() == "env"
    pub = reg.public(only)
    assert pub["active"] is True and pub["key_source"] == "env" and pub["usable"] is True and pub["available"] is True

    t = reg.target()
    assert (t.provider, t.backend, t.base_url, t.model, t.api_key, t.dimensions) == (
        "env",
        "openai",
        "https://emb.example/v1",
        "text-embedding-3-small",
        "sk-env-embed",
        512,
    )
    assert "sk-env-embed" not in repr(t)
    assert env_target().model == "text-embedding-3-small"

    # 虚拟 env 不可直接删除，提示通过去掉环境变量移除
    with pytest.raises(PermissionError):
        reg.delete("env")


def test_secrets_permissions_priority_and_no_leak(tmp_path, monkeypatch):
    _clear_env(monkeypatch)
    shutil.copy2(ROOT / "examples" / "workspace" / "embeddings.yaml", tmp_path / "embeddings.yaml")
    secrets_file = tmp_path / "data" / "secrets.json"
    reg = Embeddings(tmp_path, secrets_file)

    # 1. 无密钥
    sf = reg.get("siliconflow-bge-m3")
    assert reg.key_for(sf) == ("", "none")

    # 2. 全局 EMBEDDING_API_KEY 兜底（remote 生效，local fastembed 不误继承）
    monkeypatch.setenv("EMBEDDING_API_KEY", "sk-global-emb")
    assert reg.key_for(reg.get("siliconflow-bge-m3")) == ("sk-global-emb", "env")
    assert reg.key_for(reg.get("local-bge-small-zh")) == ("", "none")

    # 3. 专用 api_key_env 优先于全局 EMBEDDING_API_KEY
    monkeypatch.setenv("SILICONFLOW_API_KEY", "sk-sf-env")
    assert reg.key_for(reg.get("siliconflow-bge-m3")) == ("sk-sf-env", "env")

    # 4. secrets.json 最高优先级，0600 权限，且绝不写入 embeddings.yaml
    reg.update("siliconflow-bge-m3", {"api_key": "sk-sf-secret-999", "enabled": True})
    assert stat.S_IMODE(secrets_file.stat().st_mode) == 0o600
    assert json.loads(secrets_file.read_text(encoding="utf-8"))["embeddings"]["siliconflow-bge-m3"] == "sk-sf-secret-999"
    assert "sk-sf-secret-999" not in (tmp_path / "embeddings.yaml").read_text(encoding="utf-8")
    assert reg.key_for(reg.get("siliconflow-bge-m3")) == ("sk-sf-secret-999", "secrets")

    # 5. 清空 secrets 后回落到 SILICONFLOW_API_KEY，仍保持 0600
    reg.update("siliconflow-bge-m3", {"api_key": ""})
    assert "siliconflow-bge-m3" not in json.loads(secrets_file.read_text(encoding="utf-8"))["embeddings"]
    assert stat.S_IMODE(secrets_file.stat().st_mode) == 0o600
    assert reg.key_for(reg.get("siliconflow-bge-m3")) == ("sk-sf-env", "env")


def test_openai_backend_request_ordering_and_error_sanitization(monkeypatch):
    captured = {}

    def fake_urlopen(req, timeout=None):
        captured["url"] = req.full_url
        captured["body"] = json.loads(req.data.decode("utf-8"))
        captured["auth"] = req.get_header("Authorization")
        # 故意乱序返回 index，验证客户端按 index 重排
        return _FakeResponse({
            "data": [
                {"object": "embedding", "index": 1, "embedding": [0.0, 1.0, 0.0]},
                {"object": "embedding", "index": 0, "embedding": [1.0, 0.0, 0.0]},
            ]
        })

    monkeypatch.setattr(emb_adapter.urllib.request, "urlopen", fake_urlopen)
    target = EmbeddingTarget(
        provider="sf",
        backend="openai",
        model="BAAI/bge-m3",
        kind="remote",
        base_url="https://api.siliconflow.cn/v1/",
        api_key="sk-secret-key-xyz",
        dimensions=3,
    )
    vecs = embed_texts(["第一句", "第二句"], target)
    assert captured["url"] == "https://api.siliconflow.cn/v1/embeddings"
    assert captured["body"] == {"model": "BAAI/bge-m3", "input": ["第一句", "第二句"], "dimensions": 3}
    assert captured["auth"] == "Bearer sk-secret-key-xyz"
    assert vecs == [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]]
    assert embed_texts([], target) == []

    # 直接传完整 /embeddings 路径不重复拼接
    target_full = EmbeddingTarget(
        provider="ollama",
        backend="openai",
        model="bge-m3",
        kind="local",
        base_url="http://127.0.0.1:11434/v1/embeddings",
    )
    embed_texts(["a", "b"], target_full)
    assert captured["url"] == "http://127.0.0.1:11434/v1/embeddings"

    # 上游 401 回显 Authorization 时绝不透传密钥
    def rejected(req, timeout=None):
        auth = req.get_header("Authorization") or ""
        raise urllib.error.HTTPError(req.full_url, 401, "Unauthorized", {}, BytesIO(auth.encode("utf-8")))

    monkeypatch.setattr(emb_adapter.urllib.request, "urlopen", rejected)
    with pytest.raises(EmbeddingError) as exc:
        embed_texts(["hi"], target)
    assert "401" in str(exc.value)
    assert "sk-secret-key-xyz" not in str(exc.value)

    # 非法输入与不可用 target
    with pytest.raises(EmbeddingError):
        embed_texts("not-a-list", target)
    with pytest.raises(EmbeddingError):
        embed_texts(["hi"], EmbeddingTarget(provider="empty", backend="openai", model="", base_url=""))


def test_fastembed_backend_missing_dependency_and_caching(tmp_path, monkeypatch):
    _clear_env(monkeypatch)
    shutil.copy2(ROOT / "examples" / "workspace" / "embeddings.yaml", tmp_path / "embeddings.yaml")
    reg = Embeddings(tmp_path, tmp_path / "secrets.json")

    # 1. 模拟未安装 fastembed：不阻断读取，available=False，调用时给出清晰中文安装提示
    monkeypatch.setitem(sys.modules, "fastembed", None)
    local_pub = reg.public(reg.get("local-bge-small-zh"))
    assert local_pub["usable"] is True and local_pub["available"] is False
    with pytest.raises(EmbeddingError) as exc:
        reg.embed(["你好"])
    assert "pip install fastembed" in str(exc.value)
    test_res = reg.test("local-bge-small-zh")
    assert test_res["ok"] is False and "pip install fastembed" in test_res["error"]

    # 2. 模拟已安装 fastembed：惰性导入 + 按模型名进程内缓存
    created_models: list[str] = []

    class FakeTextEmbedding:
        def __init__(self, model_name: str, **kwargs):
            self.model_name = model_name
            created_models.append(model_name)

        def embed(self, texts):
            for text in texts:
                yield _FakeArray([float(len(text)), 1.0, 0.5])

    fake_mod = types.ModuleType("fastembed")
    fake_mod.TextEmbedding = FakeTextEmbedding
    monkeypatch.setitem(sys.modules, "fastembed", fake_mod)

    local_pub_ready = reg.public(reg.get("local-bge-small-zh"))
    assert local_pub_ready["usable"] is True and local_pub_ready["available"] is True

    v1 = reg.embed(["你好", "骑手招聘"])
    v2 = reg.embed(["二次调用走缓存"])
    assert v1 == [[2.0, 1.0, 0.5], [4.0, 1.0, 0.5]]
    assert v2 == [[7.0, 1.0, 0.5]]
    assert created_models == ["BAAI/bge-small-zh-v1.5"]  # 同模型只初始化一次

    # 换另一个本地模型名会独立缓存
    reg.create({
        "id": "local-bge-large",
        "kind": "local",
        "backend": "fastembed",
        "model": "BAAI/bge-large-zh-v1.5",
        "enabled": True,
    })
    reg.embed(["测试"], eid="local-bge-large")
    assert created_models == ["BAAI/bge-small-zh-v1.5", "BAAI/bge-large-zh-v1.5"]


def test_custom_register_backend_extension(tmp_path, monkeypatch):
    _clear_env(monkeypatch)
    monkeypatch.setattr(emb_adapter, "_BACKENDS", dict(emb_adapter._BACKENDS))

    @register_backend("mock_hash")
    def mock_hash_backend(texts: list[str], target: EmbeddingTarget) -> list[list[float]]:
        dim = target.dimensions or 4
        return [[float((len(t) + i) % 7 + 1) for i in range(dim)] for t in texts]

    assert {"fastembed", "openai", "mock_hash"} <= set(available_backends())

    reg = Embeddings(tmp_path, tmp_path / "secrets.json")
    item = reg.create({
        "id": "my-custom",
        "label": "自定义哈希向量",
        "kind": "local",
        "backend": "mock_hash",
        "model": "hash-v1",
        "dimensions": 4,
        "enabled": True,
    })
    assert reg.public(item)["usable"] is True and reg.public(item)["available"] is True
    vecs = reg.embed(["招聘骑手", "面试地点"])
    assert len(vecs) == 2 and len(vecs[0]) == 4
    res = reg.test("my-custom")
    assert res["ok"] is True and res["backend"] == "mock_hash" and res["model"] == "hash-v1"
    assert res["dimensions"] == 4 and res["latency_ms"] >= 0


def test_http_api_embeddings_full_lifecycle(client, tmp_path, monkeypatch):
    # 1. GET /api/embeddings
    resp = client.get("/api/embeddings")
    assert resp.status_code == 200
    items = resp.json()
    assert [x["id"] for x in items] == ["local-bge-small-zh", "env", "siliconflow-bge-m3"]
    assert all(PUBLIC_KEYS <= set(x) for x in items)
    by_id = {x["id"]: x for x in items}
    assert by_id["local-bge-small-zh"]["active"] is True
    assert by_id["siliconflow-bge-m3"]["active"] is False and by_id["siliconflow-bge-m3"]["enabled"] is False
    assert all("api_key" not in x for x in items)

    # 2. POST /api/embeddings（支持显式 id 与自动生成 id，保存 api_key 到 0600 secrets.json）
    created = client.post(
        "/api/embeddings",
        json={
            "id": "custom-openai",
            "label": "自定义在线向量",
            "kind": "remote",
            "backend": "openai",
            "base_url": "https://api.example.com/v1",
            "model": "text-embedding-3-small",
            "dimensions": 256,
            "api_key": "sk-api-secret-123",
            "enabled": True,
        },
    )
    assert created.status_code == 200
    c_body = created.json()
    assert c_body["id"] == "custom-openai"
    assert c_body["key_configured"] is True and c_body["key_source"] == "secrets"
    assert c_body["usable"] is True and c_body["available"] is True and c_body["active"] is False
    assert "sk-api-secret-123" not in created.text

    secrets_file = tmp_path / "data" / "secrets.json"
    assert stat.S_IMODE(secrets_file.stat().st_mode) == 0o600
    assert json.loads(secrets_file.read_text(encoding="utf-8"))["embeddings"]["custom-openai"] == "sk-api-secret-123"
    assert "sk-api-secret-123" not in (client.state.ws.root / "embeddings.yaml").read_text(encoding="utf-8")

    # 重复 ID -> 409；非法后端/字段 -> 422；省略 ID 自动生成 e-*
    assert client.post("/api/embeddings", json={"id": "custom-openai", "model": "x"}).status_code == 409
    assert client.post("/api/embeddings", json={"id": "bad", "backend": "unknown_be", "model": "x"}).status_code == 422
    auto = client.post(
        "/api/embeddings",
        json={"label": "自动编号", "kind": "local", "backend": "fastembed", "model": "BAAI/bge-small-zh-v1.5"},
    )
    assert auto.status_code == 200 and auto.json()["id"].startswith("e-")
    auto_id = auto.json()["id"]

    # 3. PATCH /api/embeddings/{eid}
    patched = client.patch(
        "/api/embeddings/siliconflow-bge-m3",
        json={"label": "SiliconFlow BGE-M3 已配置", "api_key": "sk-sf-http-456", "dimensions": 1024},
    )
    assert patched.status_code == 200
    p_body = patched.json()
    assert p_body["label"] == "SiliconFlow BGE-M3 已配置"
    assert p_body["dimensions"] == 1024
    assert p_body["key_source"] == "secrets" and p_body["key_configured"] is True
    assert "sk-sf-http-456" not in patched.text
    assert client.patch("/api/embeddings/no-such", json={"label": "x"}).status_code == 404
    assert client.patch("/api/embeddings/siliconflow-bge-m3", json={"dimensions": 0}).status_code == 422

    # 4. POST /api/embeddings/{eid}/test（成功返回维度与耗时；报错不泄露密钥）
    def fake_ok(req, timeout=None):
        return _FakeResponse({"data": [{"index": 0, "embedding": [0.1] * 1024}]})

    monkeypatch.setattr(emb_adapter.urllib.request, "urlopen", fake_ok)
    # 即使 siliconflow-bge-m3 尚未 enabled，也支持先连通性测试
    t_ok = client.post("/api/embeddings/siliconflow-bge-m3/test", json={"text": "骑手入职流程"})
    assert t_ok.status_code == 200
    t_data = t_ok.json()
    assert t_data["ok"] is True
    assert t_data["model"] == "BAAI/bge-m3"
    assert t_data["backend"] == "openai"
    assert t_data["dimensions"] == 1024
    assert t_data["latency_ms"] >= 0
    assert "sk-sf-http-456" not in t_ok.text

    def fake_401(req, timeout=None):
        auth = req.get_header("Authorization") or ""
        raise urllib.error.HTTPError(req.full_url, 401, "Unauthorized", {}, BytesIO(auth.encode("utf-8")))

    monkeypatch.setattr(emb_adapter.urllib.request, "urlopen", fake_401)
    t_err = client.post("/api/embeddings/custom-openai/test")
    assert t_err.status_code == 200
    e_data = t_err.json()
    assert e_data["ok"] is False and "401" in e_data["error"] and e_data["backend"] == "openai"
    assert "sk-api-secret-123" not in t_err.text
    assert client.post("/api/embeddings/no-such/test").status_code == 404

    # 5. POST /api/embeddings/{eid}/activate（一键切换到在线服务）
    act = client.post("/api/embeddings/siliconflow-bge-m3/activate")
    assert act.status_code == 200
    a_body = act.json()
    assert a_body["id"] == "siliconflow-bge-m3" and a_body["active"] is True and a_body["enabled"] is True
    listed = {x["id"]: x for x in client.get("/api/embeddings").json()}
    assert listed["siliconflow-bge-m3"]["active"] is True
    assert listed["local-bge-small-zh"]["active"] is False
    assert client.post("/api/embeddings/no-such/activate").status_code == 404

    # 全接口扫描绝无密钥泄露
    for url in ("/api/embeddings", "/api/models", "/api/health"):
        text = client.get(url).text
        assert "sk-api-secret-123" not in text and "sk-sf-http-456" not in text

    # 6. DELETE /api/embeddings/{eid}（同时清理 secrets.json）
    assert client.delete("/api/embeddings/custom-openai").json() == {"ok": True}
    assert "custom-openai" not in json.loads(secrets_file.read_text(encoding="utf-8"))["embeddings"]
    assert client.delete(f"/api/embeddings/{auto_id}").json() == {"ok": True}
    assert client.delete("/api/embeddings/no-such").status_code == 404


def test_agent_embedding_choice_validated_used_and_protected(client, monkeypatch):
    client.post("/api/embeddings", json={"id": "emb-a", "kind": "remote", "base_url": "http://127.0.0.1:9/v1", "model": "a"})
    client.post("/api/embeddings", json={"id": "emb-b", "kind": "remote", "base_url": "http://127.0.0.1:9/v1", "model": "b"})
    aid = client.get("/api/agents").json()[0]["id"]

    assert client.patch(f"/api/agents/{aid}", json={"model": {"embedding": "no-such"}}).status_code == 422
    r = client.patch(f"/api/agents/{aid}", json={"model": {"embedding": "emb-b"}})
    assert r.status_code == 200 and r.json()["model"]["embedding"] == "emb-b"
    assert client.get("/api/agents").json()[0]["model"]["embedding"] == "emb-b"

    resp = client.delete("/api/embeddings/emb-b")
    assert resp.status_code == 409 and "在用" in resp.json()["detail"]
    client.patch(f"/api/agents/{aid}", json={"model": {"embedding": None}})
    assert client.delete("/api/embeddings/emb-b").status_code == 200


def test_retrieve_golden_examples_uses_given_embedding_id(tmp_path):
    from core.embeddings import Embeddings
    from core.prompt.pre_turn_context.agent_turn_context_builder import retrieve_golden_examples
    reg = Embeddings(tmp_path, secrets=tmp_path / "secrets.json")
    reg.create({"id": "emb-a", "kind": "remote", "base_url": "http://127.0.0.1:9/v1", "model": "a"})
    reg.create({"id": "emb-b", "kind": "remote", "base_url": "http://127.0.0.1:9/v1", "model": "b"})
    calls: list[str | None] = []
    reg.embed = lambda texts, eid=None: calls.append(eid) or [[1.0, 0.0] for _ in texts]  # type: ignore[method-assign]
    ex = tmp_path / "examples.jsonl"
    row = {"id": "e1", "messages": [{"role": "user", "content": "租车押金多少钱"}, {"role": "assistant", "content": "两百"}]}
    ex.write_text(json.dumps(row, ensure_ascii=False) + "\n", encoding="utf-8")
    retrieve_golden_examples(ex, "租车押金多少钱", embeddings=reg, embedding_id="emb-b")
    assert calls and set(calls) == {"emb-b"}
