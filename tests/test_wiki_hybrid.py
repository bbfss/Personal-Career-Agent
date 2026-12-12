from types import SimpleNamespace

import pytest

from core.embeddings import EmbeddingError
from core.tools import ToolContext
from core.workspace import Workspace
from plugins.knowledge import search_wiki as wiki


@pytest.fixture
def sample(tmp_path, monkeypatch):
    ws = Workspace(tmp_path)
    ws.jobs_dir.mkdir(parents=True)
    (tmp_path / "embeddings.yaml").write_text(
        "active: local\nembeddings:\n  - {id: local, kind: local, backend: fastembed, model: test}\n"
    )
    path = ws.jobs_dir / "east.md"
    path.write_text("# 东站\n## 费用\n电动车可租赁，每天 15 元。\n")
    (ws.wiki_dir / "rules.md").write_text("# 入职\n面试请带身份证。")
    (ws.wiki_dir / "hidden.md").write_text("---\nagent_access: false\n---\n内部电话")
    calls = []

    def embed(texts, target):
        calls.extend(texts)
        return [[1., 0.] if "电动车" in s or "电驴" in s else [0., 1.] for s in texts]

    monkeypatch.setattr(wiki, "backend_available", lambda _: True)
    monkeypatch.setattr(wiki, "embed_texts", embed)
    return SimpleNamespace(ctx=ToolContext(ws, None), calls=calls, path=path)


def test_synonym_recall_is_scoped_before_encoding(sample):
    query = "能借电驴吗"
    hits = wiki.search_wiki(sample.ctx, query, category="jobs")
    assert [h["path"] for h in hits] == ["jobs/east.md"]
    assert hits[0]["snippet"] == sample.path.read_text()
    assert not any("身份证" in t or "内部电话" in t for t in sample.calls)
    assert wiki.search_wiki(sample.ctx, query, category="general") == []
    assert not any("内部电话" in t for t in sample.calls)


def test_cache_reuses_unchanged_passages_and_invalidates_on_edit(sample):
    query = "能借电驴吗"
    wiki.search_wiki(sample.ctx, query)
    sample.calls.clear()
    wiki.search_wiki(sample.ctx, query)
    assert sample.calls == [query]
    sample.path.write_text("# 东站\n## 费用\n仅接收自带车辆。")
    assert wiki.search_wiki(sample.ctx, query) == []
    assert not any("身份证" in t for t in sample.calls)
    assert any("自带车辆" in t for t in sample.calls)


def test_no_remote_upload_and_lexical_fallback(sample, monkeypatch):
    def unavailable(*args):
        raise EmbeddingError("offline")

    monkeypatch.setattr(wiki, "embed_texts", unavailable)
    assert wiki.search_wiki(sample.ctx, "东站")[0]["path"] == "jobs/east.md"
    monkeypatch.setattr(wiki, "embed_texts", lambda *a: pytest.fail("unexpected remote request"))
    (sample.ctx.workspace.root / "embeddings.yaml").write_text(
        "embeddings:\n  - {id: remote, kind: remote, backend: openai, model: test, base_url: 'https://example.org'}\n"
    )
    assert wiki.search_wiki(sample.ctx, "东站")[0]["path"] == "jobs/east.md"
    assert wiki.search_wiki(sample.ctx, "能借电驴吗") == []


def test_general_preset_keeps_section_search(sample, monkeypatch):
    (sample.ctx.workspace.root / "workspace.yaml").write_text("preset: general\n")
    monkeypatch.setattr(wiki, "embed_texts", lambda *a: pytest.fail("general preset changed"))
    assert wiki.search_wiki(sample.ctx, "费用")[0]["snippet"].startswith("## 费用")


def test_long_tail_match_and_no_duplicate_documents(sample):
    sample.path.write_text("# 东站\n## 要求\n" + "站点介绍。" * 210 + "\n## 费用\n电动车可租赁。")
    hits = wiki.search_wiki(sample.ctx, "能借电驴吗")
    assert len(hits) == 1 and hits[0]["snippet"] == sample.path.read_text()
    assert all(len(t) < 400 for t in sample.calls)
