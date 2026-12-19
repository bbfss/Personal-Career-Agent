"""search_wiki：在 workspace/wiki 里做中文友好的 BM25 检索（纯 Python，无外部依赖）。"""

from __future__ import annotations

import math
import re
from collections import Counter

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


def _job_meta(meta: dict) -> dict:
    out = dict(meta)
    if out.get("headcount") not in (None, ""):
        try:
            out["remaining"] = int(out.get("headcount") or 0) - int(out.get("filled") or 0)
        except (TypeError, ValueError):
            pass
    return jsonable(out)


def _meta_text(doc: Doc) -> str:
    parts = []
    for k in _META_KEYS:
        v = doc.meta.get(k)
        if isinstance(v, list):
            parts.extend(map(str, v))
        elif v not in (None, ""):
            parts.append(str(v))
    return " ".join(parts)


@tool(
    name="search_wiki",
    description=(
        "检索招聘知识库（岗位详情、招聘 FAQ、入职流程、话术与红线）。"
        "骑手问到薪资构成、押金、装备、保险、结算、健康证、面试流程、某个站点情况等政策或岗位细节时，先用它查原文再回答，不要凭印象编。"
        "如果对方一次问多个主题（如同时问押金、电动车、带啥材料），直接用 queries 数组在单次调用里批量检索并合并去重返回，不必拆成多轮。"
        "需要算距离、查路线或发定位时，先用本工具查出对应文档里的地址、坐标和名额等字段，再填入 amap_query 或 send_map_location；查以前聊过什么用 search_chat_history。"
        "按相关度排序，snippet 包含每篇命中文档的完整可见正文，岗位文档另附头部字段 meta。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "query": {"type": "string", "description": "单主题检索词，如“押金 退还”“晚班 兼职 上城区”（与 queries 二选一）"},
            "queries": {
                "type": "array",
                "items": {"type": "string"},
                "maxItems": 4,
                "description": "多主题批量检索词列表（最多 4 组），如 [\"押金 费用\", \"电动车 租车\", \"入职 材料\"]；一次调用合并去重返回",
            },
            "top_k": {"type": "integer", "minimum": 1, "maximum": 20, "default": 5, "description": "返回条数"},
            "category": {"type": ["string", "null"], "enum": ["jobs", "general", None],
                         "description": "jobs 只查岗位，general 只查通用文档，不传则全部"},
        },
        "required": [],
    },
)
def search_wiki(
    ctx: ToolContext,
    query: str | None = None,
    top_k: int = 5,
    category: str | None = None,
    queries: list[str] | None = None,
) -> list[dict]:
    raw_queries: list[str] = []
    seen_q: set[str] = set()
    candidates: list[str] = []
    if isinstance(query, str) and query.strip():
        candidates.append(query.strip())
    if isinstance(queries, str) and queries.strip():
        candidates.append(queries.strip())
    elif isinstance(queries, list):
        candidates.extend(q.strip() for q in queries if isinstance(q, str) and q.strip())
    for q in candidates:
        if q not in seen_q:
            seen_q.add(q)
            raw_queries.append(q)
            if len(raw_queries) >= 4:
                break

    query_tokens: list[tuple[str, list[str]]] = []
    for q in raw_queries:
        toks = list(dict.fromkeys(tokenize(q)))
        if toks:
            query_tokens.append((q, toks))
    if not query_tokens:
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

    def _score_one(qtokens: list[str]) -> list[tuple[float, Doc, bool]]:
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
        return scored

    k = max(1, min(20, int(top_k)))
    if len(query_tokens) == 1:
        _, qtokens = query_tokens[0]
        scored = _score_one(qtokens)
        out = []
        for score, doc, is_job in scored[:k]:
            body = _visible_body(doc, ctx.actor)
            item = {
                "path": doc.path.relative_to(wiki).as_posix(),
                "title": _title(doc),
                "snippet": body if rider else section(body, qtokens),
                "score": round(score, 3),
            }
            if is_job:
                item["meta"] = _job_meta(doc.meta)
            out.append(item)
        return out

    # 多主题批量检索：每个子主题保底取前若干篇并按轮转优先级去重合并，防止单一长词挤掉其他子问题
    per_q = max(2, min(k, 4))
    max_total = max(k, min(10, len(query_tokens) * 3))
    ranked_per_q = [(q, toks, _score_one(toks)[:per_q]) for q, toks in query_tokens]
    merged: dict[str, dict] = {}
    order: list[str] = []
    for rank in range(per_q):
        for q, toks, hits in ranked_per_q:
            if rank >= len(hits):
                continue
            score, doc, is_job = hits[rank]
            rel = doc.path.relative_to(wiki).as_posix()
            entry = merged.get(rel)
            if entry is None:
                entry = {
                    "doc": doc,
                    "is_job": is_job,
                    "score": score,
                    "matched_queries": [q],
                    "token_groups": [toks],
                }
                merged[rel] = entry
                order.append(rel)
            else:
                if score > entry["score"]:
                    entry["score"] = score
                if q not in entry["matched_queries"]:
                    entry["matched_queries"].append(q)
                    entry["token_groups"].append(toks)

    out = []
    for rel in order[:max_total]:
        entry = merged[rel]
        doc = entry["doc"]
        body = _visible_body(doc, ctx.actor)
        snippet = body if rider else sections_for_queries(body, entry["token_groups"])
        item = {
            "path": rel,
            "title": _title(doc),
            "snippet": snippet,
            "score": round(entry["score"], 3),
            "matched_queries": entry["matched_queries"],
        }
        if entry["is_job"]:
            item["meta"] = _job_meta(doc.meta)
        out.append(item)
    return out


def sections_for_queries(body: str, token_groups: list[list[str]]) -> str:
    parts: list[str] = []
    for toks in token_groups:
        s = section(body, toks)
        if s and s not in parts:
            parts.append(s)
    return "\n\n".join(parts)[:2400]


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
