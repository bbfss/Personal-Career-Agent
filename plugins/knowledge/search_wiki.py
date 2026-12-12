"""中文 BM25 检索。骑手工作区可使用本地向量模型补充语义命中。"""

from __future__ import annotations

import logging
import math
import re
from collections import Counter

from core.embeddings import EmbeddingError, Embeddings, backend_available, cosine_similarity, embed_texts
from core.tools import ToolContext, ToolError, tool
from core.workspace import Doc

from .._common import jsonable

_FACT_COMMENT = re.compile(r"<!--\s*/?fact:[^>]*?-->")


def _visible_body(doc: Doc, actor: str) -> str:
    return _FACT_COMMENT.sub("", doc.body) if actor == "agent" else doc.body


_CJK = re.compile(r"[㐀-鿿豈-﫿]+")
_WORD = re.compile(r"[a-z0-9]+(?:\.[0-9]+)?")
# 岗位头部里参与检索的字段（标题单独加权）
_META_KEYS = ("company", "city", "district", "address", "salary", "tags", "requirements", "shift", "category")
_W_TITLE, _W_META, _W_HEAD, _W_BODY = 3.0, 2.0, 1.0, 1.0  # 正文小标题在正文基础上再加 1 倍
_K1, _B = 1.5, 0.75
_MIN_SIMILARITY = 0.50
log = logging.getLogger(__name__)


def tokenize(text: str) -> list[str]:
    """中文按字符二元组（单字成段时保留单字），英文和数字按词。"""
    text = text.lower()
    tokens: list[str] = []
    for run in _CJK.findall(text):
        tokens.extend([run] if len(run) == 1 else (run[i:i + 2] for i in range(len(run) - 1)))
    tokens.extend(_WORD.findall(text))
    return tokens


def _title(doc: Doc) -> str:
    if doc.meta.get("title"):
        return str(doc.meta["title"])
    m = re.search(r"^#\s+(.+)$", doc.body, re.M)
    return m.group(1).strip() if m else doc.path.stem


def _meta_text(doc: Doc) -> str:
    parts = []
    for k in _META_KEYS:
        v = doc.meta.get(k)
        if isinstance(v, list):
            parts.extend(map(str, v))
        elif v not in (None, ""):
            parts.append(str(v))
    return " ".join(parts)


def _passages(doc: Doc, actor: str):
    """分节向量用于匹配，返回给客服的仍是整篇文档。"""
    title = _title(doc)
    for part in re.split(r"(?m)(?=^#{1,6}\s)", _visible_body(doc, actor)):
        part = part.strip()
        if not part or part.lstrip("# ").strip() == title:
            continue
        for start in range(0, len(part), 350):
            yield title + "\n" + part[start:start + 350]


def _semantic_ranking(ctx: ToolContext, query: str, docs):
    ws = ctx.workspace
    services = Embeddings(ws.root, ctx.plugins.secrets_file if ctx.plugins else None)
    target = services.target(services.active_id())
    # 仅在本地编码整库，避免把正文发给远端服务。
    if target.backend != "fastembed" or not target.usable or not backend_available(target.backend):
        return []
    passages = [(doc.path, text) for doc, *_ in docs for text in _passages(doc, ctx.actor)]
    if not passages:
        return []
    cache = ws.wiki_vectors
    keys = list(dict.fromkeys((target.model, text) for _, text in passages))
    vectors = {k: cache[k] for k in keys if k in cache}
    missing = [k for k in keys if k not in vectors]
    for i in range(0, len(missing), 32):
        batch = missing[i:i + 32]
        vectors.update(zip(batch, embed_texts([text for _, text in batch], target), strict=True))
    query_vector = embed_texts([query], target)[0]
    best = {}
    for path, text in passages:
        score = cosine_similarity(query_vector, vectors[target.model, text])
        if score >= _MIN_SIMILARITY and score > best.get(path, 0):
            best[path] = score
    ws.wiki_vectors = vectors
    return sorted(best, key=best.get, reverse=True)


def _hybrid(ctx, query, docs, scored):
    try:
        semantic = _semantic_ranking(ctx, query, docs)
    except (EmbeddingError, ValueError, OSError):
        log.warning("本地知识库向量检索不可用，使用 BM25")
        return scored
    if not semantic:
        return scored
    # 倒数排名融合，避免直接相加不同量纲的 BM25 与余弦分值。
    ranks = Counter()
    for ranking in (semantic, [doc.path for _, doc, _ in scored]):
        for rank, path in enumerate(ranking, 1):
            ranks[path] += 1 / (1 + rank)
    by_path = {doc.path: (doc, job) for doc, job, *_ in docs}
    return [(score, *by_path[path]) for path, score in ranks.most_common()]


@tool(
    name="search_wiki",
    description=(
        "检索招聘知识库（岗位详情、招聘 FAQ、入职流程、话术与红线）。"
        "骑手问到薪资构成、押金、装备、保险、结算、健康证、面试流程、某个站点情况等政策或岗位细节时，先用它查原文再回答，不要凭印象编。"
        "只想知道哪些岗位还有名额、离骑手多远时用 check_job_available；查以前聊过什么用 search_chat_history。"
        "按相关度排序，snippet 包含每篇命中文档的完整可见正文，岗位文档另附头部字段 meta。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "query": {"type": "string", "description": "检索词，可以是一句话或几个关键词，如“押金 退还”“晚班 兼职 上城区”"},
            "top_k": {"type": "integer", "minimum": 1, "maximum": 20, "default": 5, "description": "返回条数"},
            "category": {"type": ["string", "null"], "enum": ["jobs", "general", None],
                         "description": "jobs 只查岗位，general 只查通用文档，不传则全部"},
        },
        "required": ["query"],
    },
)
def search_wiki(ctx: ToolContext, query: str, top_k: int = 5, category: str | None = None) -> list[dict]:
    qtokens = list(dict.fromkeys(tokenize(query or "")))
    if not qtokens:
        raise ToolError("检索词为空，请给出关键词")
    rider = ctx.workspace.preset == "rider"
    if rider and category not in (None, "jobs", "general"):
        raise ToolError("category 只能是 jobs / general 或不传")
    wiki = ctx.workspace.wiki_dir
    jobs_dir = ctx.workspace.jobs_dir
    docs = []
    for doc in ctx.workspace.wiki_docs(actor=ctx.actor):
        is_job = jobs_dir in doc.path.parents
        if not rider and category is not None and category != doc.meta.get("category", ""):
            continue
        if rider and ((category == "jobs" and not is_job) or (category == "general" and is_job)):
            continue
        tf: Counter[str] = Counter()
        heads = " ".join(re.findall(r"^#{1,6}\s+(.+)$", doc.body, re.M))
        for text, w in ((_title(doc), _W_TITLE), (_meta_text(doc), _W_META), (heads, _W_HEAD), (doc.body, _W_BODY)):
            for t in tokenize(text):
                tf[t] += w
        docs.append((doc, is_job, tf, sum(tf.values())))
    if not docs:
        return []

    n = len(docs)
    avgdl = sum(d[3] for d in docs) / n or 1.0
    df = Counter(t for _, _, tf, _ in docs for t in qtokens if t in tf)
    scored = []
    for doc, is_job, tf, dl in docs:
        score = 0.0
        for t in qtokens:
            f = tf.get(t)
            if not f:
                continue
            idf = math.log(1 + (n - df[t] + 0.5) / (df[t] + 0.5))
            score += idf * f * (_K1 + 1) / (f + _K1 * (1 - _B + _B * dl / avgdl))
        if score > 0:
            scored.append((score, doc, is_job))
    scored.sort(key=lambda x: x[0], reverse=True)
    if rider:
        scored = _hybrid(ctx, query, docs, scored)

    out = []
    for score, doc, is_job in scored[:max(1, int(top_k))]:
        body = _visible_body(doc, ctx.actor)
        item = {
            "path": doc.path.relative_to(wiki).as_posix(),
            "title": _title(doc),
            "snippet": body if rider else section(body, qtokens),
            "score": round(score, 3),
        }
        if is_job:
            item["meta"] = jsonable(doc.meta)
        out.append(item)
    return out


def section(body, tokens):
    sections = [s for s in re.split(r"(?m)(?=^#{1,6}\s)", body) if s.strip()]
    if not sections:
        return ""
    best = max(range(len(sections)), key=lambda i: sum(sections[i].lower().count(t) for t in tokens))
    depth = len(sections[best]) - len(sections[best].lstrip("#"))
    end = best + 1
    while end < len(sections) and sections[end].startswith("#" * (depth + 1)):
        end += 1
    return "".join(sections[best:end]).strip()[:2000]


@tool(name="read_wiki", description="读取知识库文档正文，用于核实检索结果的完整上下文。",
      parameters={"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]})
def read_wiki(ctx, path):
    from core.workspace import parse_wiki
    dest = ctx.workspace.wiki_path(path)
    if not dest.is_file():
        raise ToolError("文档不存在")
    doc = parse_wiki(dest, actor=ctx.actor)
    if doc is None:
        raise ToolError("文档不存在")
    return {"path": path, "title": _title(doc), "body": _visible_body(doc, ctx.actor)[:8000]}
