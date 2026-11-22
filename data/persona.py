"""从员工回复中形成人设：本地风格统计 + LLM 风格规则 + 处理方式规则 + 动态示范库。

产物：
- persona.md：说话方式与硬性约束（身份部分由人填写）
- playbook_draft.md：从「情境 → 动作」归纳的处理规则草稿，同类出现 ≥2 次才收录，需人工审核后再并入 playbook.md
- examples.jsonl：高分样本，运行时按当前问题检索相似情境作为示范
- style_stats.json：统计依据，后续也作为风格评测的基准
"""

from __future__ import annotations

import json
import random
import re
from collections import Counter, defaultdict
from statistics import quantiles

from .ingest import BUBBLE_SEP, split_bubbles
from .llm import LLM, LLMError
from .score import render

PARTICLES = ["哈哈", "嗯嗯", "好嘞", "好滴", "哈", "嗯", "呢", "啦", "哦", "噢", "喔", "嘛", "呀", "吧", "哒", "嘞", "咯", "滴", "亲", "哈喽"]
# AI 腔常见措辞；员工本人确实常用的会自动从禁用表中剔除
AI_PHRASES = ["作为AI", "作为一个AI", "人工智能", "语言模型", "很高兴为您服务", "很高兴为你服务", "希望对您有所帮助",
              "希望对你有帮助", "如有任何问题", "如有其他问题", "请随时联系", "随时为您", "首先，", "其次，", "最后，",
              "总之，", "综上所述", "您说得对", "您的问题", "感谢您的耐心", "我理解您的", "我非常理解"]
_EMOJI = re.compile(r"[\U0001F300-\U0001FAFF☀-➿]|\[[一-龥A-Za-z]{1,4}\]")
_PUNCT_END = {"。": "句号", "！": "感叹号", "!": "感叹号", "？": "问号", "?": "问号", "~": "波浪号", "～": "波浪号",
              "…": "省略号", ".": "点号"}
_SPLIT = re.compile(r"[，,。！!？?~～…\s]")


def _pct(values: list[float]) -> dict:
    if not values:
        return {}
    if len(values) < 4:
        return {"p50": sorted(values)[len(values) // 2], "max": max(values)}
    q = quantiles(values, n=10)
    return {"p10": q[0], "p50": q[4], "p90": q[8], "max": max(values)}


def _share(counter: Counter, total: int, top: int = 8) -> list[list]:
    return [[k, round(v / total, 3)] for k, v in counter.most_common(top)] if total else []


def style_stats(samples: list[dict]) -> dict:
    replies = [s["messages"][-1]["content"] for s in samples]
    reply_bubbles = [split_bubbles(r) for r in replies]
    bubbles = [b for bs in reply_bubbles for b in bs]
    n_turn, n_bubble = len(replies), len(bubbles)
    ends = Counter(_PUNCT_END.get(b.rstrip()[-1], "无标点") for b in bubbles if b.strip())
    particles = Counter()
    for bs in reply_bubbles:
        joined = "\n".join(bs)
        for p in PARTICLES:
            if p in joined:
                particles[p] += 1
    openings = Counter(_SPLIT.split(bs[0].strip(), 1)[0][:6] for bs in reply_bubbles if bs and bs[0].strip())
    closings = Counter(
        (_SPLIT.split(bs[-1].strip())[-1][-6:] or bs[-1].strip()[-6:]) for bs in reply_bubbles if bs and bs[-1].strip()
    )

    # 个人惯用语：在 ≥3 个不同会话中出现的 2–6 字片段（只看跨会话复现，避免单次话题词）
    gram_convs: dict[str, set] = defaultdict(set)
    gram_count: Counter = Counter()
    for s in samples:
        for b in split_bubbles(s["messages"][-1]["content"]):
            for piece in _SPLIT.split(b):
                for n in range(2, 7):
                    for i in range(len(piece) - n + 1):
                        g = piece[i:i + n]
                        gram_convs[g].add(s["conversation_id"])
                        gram_count[g] += 1
    min_convs = 3 if len({s["conversation_id"] for s in samples}) >= 6 else 2
    # 含数字或占位符的片段多是价格、编号等事实，不算说话习惯
    phrases = [g for g in gram_count if len(gram_convs[g]) >= min_convs and not re.search(r"[\d<>]", g)]
    signature: list[str] = []
    # 优先取“长且常用”的片段；与已选片段互相包含或错位重叠（如“订单号发我下”与“单号发我下哈”）的跳过
    for g in sorted(phrases, key=lambda g: -(gram_count[g] * len(g))):
        if any(g in s or s in g or g[1:] in s or g[:-1] in s or s[1:] in g or s[:-1] in g for s in signature):
            continue
        signature.append(g)
        if len(signature) >= 15:
            break

    staff_text = "\n".join(bubbles)
    return {
        "turns": n_turn,
        "conversations": len({s["conversation_id"] for s in samples}),
        "turn_length": _pct([len(re.sub(r"\s", "", "".join(bs))) for bs in reply_bubbles if bs]),
        "bubble_length": _pct([len(re.sub(r"\s", "", b)) for b in bubbles if b.strip()]),
        "bubbles_per_turn": _share(Counter(min(len(bs), 5) for bs in reply_bubbles if bs), n_turn),
        "multiline_bubble_rate": round(sum("\n" in b for b in bubbles) / n_bubble, 3) if n_bubble else 0,
        "bubble_end_punct": _share(ends, n_bubble),
        "particles_per_turn": _share(particles, n_turn, top=12),
        "emoji_turn_rate": round(sum(bool(_EMOJI.search("\n".join(bs))) for bs in reply_bubbles) / n_turn, 3) if n_turn else 0,
        "address": {"您": round(staff_text.count("您") / max(n_turn, 1), 3), "亲": round(staff_text.count("亲") / max(n_turn, 1), 3)},
        "openings": _share(openings, n_turn),
        "closings": _share(closings, n_turn),
        "signature_phrases": signature,
        "ai_phrases_used_by_staff": {p: staff_text.count(p) for p in AI_PHRASES if staff_text.count(p)},
    }


def stats_rules(st: dict) -> list[str]:
    """不依赖模型、直接由统计得出的规则，作为保底并附在 persona 里作数据依据。"""
    rules = []
    tl, bl = st.get("turn_length", {}), st.get("bubble_length", {})
    if tl:
        rules.append(f"一次回复通常 {tl.get('p50', 0):.0f} 字左右，很少超过 {tl.get('p90', tl.get('max', 0)):.0f} 字；不要长篇解释。")
    multi = sum(v for k, v in st.get("bubbles_per_turn", []) if k >= 2)
    if multi >= 0.2 and bl:
        rules.append(
            f"习惯把一次回复拆成几条短消息连发（约 {multi:.0%} 的回复是多条），"
            f"每条 {bl.get('p50', 0):.0f} 字左右，不同气泡之间用 {BUBBLE_SEP} 分隔。"
        )
    if st.get("multiline_bubble_rate", 0) >= 0.05:
        rules.append(
            f"发报价、地址或清单等多行信息时，在同一条气泡内用普通换行排版（约 {st['multiline_bubble_rate']:.0%} 的气泡含内部换行），"
            f"不要逐行拆成 {BUBBLE_SEP}。"
        )
    ends = dict(st.get("bubble_end_punct", []))
    if ends.get("无标点", 0) >= 0.4:
        rules.append(f"句末常常不加标点（约 {ends['无标点']:.0%}）。")
    if ends.get("句号", 0) < 0.1:
        rules.append("几乎不用句号收尾。")
    for name in ("波浪号", "感叹号", "省略号"):
        if ends.get(name, 0) >= 0.08:
            rules.append(f"常用{name}收尾（约 {ends[name]:.0%}）。")
    tops = [p for p, r in st.get("particles_per_turn", []) if r >= 0.05][:6]
    if tops:
        rules.append("常用语气词：" + "、".join(tops) + "。")
    if st.get("signature_phrases"):
        rules.append("惯用说法：" + "、".join(st["signature_phrases"][:8]) + "。")
    addr = st.get("address", {})
    if addr.get("亲", 0) >= 0.1:
        rules.append("称呼客户常用“亲”。")
    elif addr.get("您", 0) < 0.05:
        rules.append("称呼客户用“你”，很少用“您”。")
    if st.get("emoji_turn_rate", 0) >= 0.1:
        rules.append(f"会用表情（约 {st['emoji_turn_rate']:.0%} 的回复带表情）。")
    elif st.get("emoji_turn_rate", 0) < 0.02:
        rules.append("基本不用表情。")
    return rules


STYLE_SYSTEM = """你是对话风格分析师。下面是同一位客服员工的真实聊天片段（“员工”就是要被模仿的人）。
注意片段采用「双符号分离」：`<sep>` 表示同一回合拆成多条气泡连续发出，普通的换行符表示单条气泡内部的排版换行。
总结他的说话方式，写成另一个模型可以照做的规则。只写可观察、可执行的语言习惯：句长与断句、何时用 `<sep>` 拆多条气泡连发 vs 何时在单条气泡内换行、语气词、口头禅、标点、
称呼、开场与收尾、被问住或要拒绝时怎么说、是否主动追问、情绪表达。不要写“热情”“专业”这类评价，不要推测性格，
不要写具体客户信息。输出 JSON：{"rules": ["规则1", ...]}，5–8 条，每条一句话。"""

HANDLING_SYSTEM = """下面是客服员工处理客户问题的记录，每行是「客户情境 → 员工做法」。
把同类情境合并，归纳成处理规则。只收录在记录中出现 2 次及以上的做法，忽略一次性的特例。
不要写具体价格、日期、人名。输出 JSON：
{"rules": [{"situation": "情境类别", "action": "该怎么做（具体到先做什么后做什么）", "count": 支持的记录条数}]}"""


def llm_style_rules(llm: LLM, examples: list[dict]) -> list[str]:
    text = "\n\n---\n\n".join(render(e, target_label="员工") for e in examples)
    r = llm.chat_json([{"role": "system", "content": STYLE_SYSTEM}, {"role": "user", "content": text}], max_tokens=800)
    return [str(x).strip() for x in r.get("rules", []) if str(x).strip()]


def llm_handling_rules(llm: LLM, scored: list[dict], limit: int = 300) -> list[dict]:
    items = [s for s in scored if s.get("quality", 0) >= 4 and s.get("situation") and s.get("action")]
    random.Random(42).shuffle(items)
    lines = "\n".join(f"{s['situation']} → {s['action']}" for s in items[:limit])
    if not lines:
        return []
    r = llm.chat_json([{"role": "system", "content": HANDLING_SYSTEM}, {"role": "user", "content": lines}], max_tokens=1500)
    rules = [x for x in r.get("rules", []) if isinstance(x, dict) and int(x.get("count", 0) or 0) >= 2]
    return sorted(rules, key=lambda x: -int(x.get("count", 0)))


def _spoken_len(reply: str) -> int:
    return sum(len(re.sub(r"\s", "", b)) for b in split_bubbles(reply))


def pick_examples(samples: list[dict], st: dict, limit: int = 300) -> list[dict]:
    """示范库：处理质量和风格都好的样本；未打分时退化为按长度过滤。每种情境最多占 10%。"""
    max_len = st.get("turn_length", {}).get("p90", 200) * 1.2
    scored = any("quality" in s for s in samples)
    pool = [s for s in samples if _spoken_len(s["messages"][-1]["content"]) <= max_len and
            (not scored or (s.get("quality", 0) >= 4 and s.get("style", 0) >= 3))]
    pool.sort(key=lambda s: -(s.get("quality", 0) + s.get("style", 0)))
    per_situation: Counter = Counter()
    cap = max(3, limit // 10)
    picked = []
    for s in pool:
        key = s.get("situation") or s["id"]
        if per_situation[key] >= cap:
            continue
        per_situation[key] += 1
        picked.append({
            k: s[k]
            for k in (
                "id", "conversation_id", "time", "messages",
                "quality", "style", "situation", "add_more_intention", "action", "has_facts", "reason",
            )
            if k in s
        })
        if len(picked) >= limit:
            break
    return picked


def render_persona(st: dict, style_rules: list[str], base_rules: list[str], demo_examples: list[dict] = ()) -> str:
    banned = [p for p in AI_PHRASES if st.get("ai_phrases_used_by_staff", {}).get(p, 0) < 2]
    tl = st.get("turn_length", {})
    parts = [
        "# 人设",
        "",
        "## 身份",
        "",
        "<!-- 待填写：你是谁、负责什么业务、对客户的立场、红线、什么情况转人工 -->",
        "",
        "## 说话方式",
        "",
        *[f"- {r}" for r in (style_rules or base_rules)],
        "",
        "## 硬性约束",
        "",
        "- 像真人在聊天软件里回消息：口语、短句，不用 Markdown 加粗、代码块或小标题。",
        f"- 回复长度跟随客户：客户说得短你也短；单次回复不超过 {max(60, int(tl.get('p90', 80) * 1.5))} 字。",
        f"- 双符号分段：需要把一次回复拆成多条气泡连发时，气泡之间用 `{BUBBLE_SEP}` 分隔（单回合最多 2～3 条，避免刷屏）；同一条气泡内部的清单、报价、地址等排版换行直接用普通换行符 `\\n`，不要把气泡内换行写成 `{BUBBLE_SEP}`。",
        "- 不确定的事实（价格、政策、时效）不要编，按知识库回答，查不到就说去确认或转人工。",
        "- 不要使用以下说法：" + "、".join(f"“{p.rstrip('，')}”" for p in banned) + "。",
        "",
        "## 示范",
        "",
        f"运行时优先从 `examples.jsonl` 检索与当前问题最相似的真实回复作为动态示范；未接入检索时参考以下真实片段（模仿长度、语气及 `{BUBBLE_SEP}` 与换行的节奏，不照抄具体事实）：",
    ]
    if demo_examples:
        parts += ["", "```text", "\n\n---\n\n".join(render(e, target_label="员工") for e in demo_examples[:5]), "```"]
    if style_rules and base_rules:
        parts += ["", "## 数据依据（统计得出，供核对）", "", *[f"- {r}" for r in base_rules]]
    return "\n".join(parts) + "\n"


def render_playbook(rules: list[dict]) -> str:
    lines = ["# 处理规则草稿", "", "从员工历史对话归纳，同类出现 ≥2 次才收录。审核后再并入 workspace/playbook.md 或写成 skill。", ""]
    for r in rules:
        lines.append(f"- **{r.get('situation', '').strip()}**：{r.get('action', '').strip()}（{int(r.get('count', 0))} 次）")
    return "\n".join(lines) + "\n"


def build(samples: list[dict], llm: LLM | None, n_style_examples: int = 25) -> dict:
    st = style_stats(samples)
    base = stats_rules(st)
    examples = pick_examples(samples, st)
    style_rules, handling, notes = [], [], []
    if llm:
        good = sorted(samples, key=lambda s: -(s.get("style", 0) * 2 + s.get("quality", 0)))
        try:
            style_rules = llm_style_rules(llm, good[:n_style_examples])
        except LLMError as e:
            notes.append(f"风格规则生成失败，改用统计规则：{e}")
        try:
            handling = llm_handling_rules(llm, samples)
        except LLMError as e:
            notes.append(f"处理规则生成失败：{e}")
    return {
        "stats": st,
        "persona_md": render_persona(st, style_rules, base, examples[:5]),
        "playbook_md": render_playbook(handling) if handling else "",
        "examples": examples,
        "notes": notes,
    }
