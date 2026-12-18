"""从员工回复中形成版本化人格资产：说话风格统计 + 浓缩 persona.md + 满 ≥2 次自动启用的 playbook.md + 待确认线索池 clues.json。

参考 Linger Dreaming（proactive-dreaming.ts）的晋升机制：
- 同类「客户情境 → 员工做法」独立出现 ≥2 次（或与上一版未过期的 1 次线索合并后满 ≥2 次），正式晋升写入 playbook.md；
- 仅出现 1 次的做法不进入 playbook.md，记入 clues.json（保留 14 天，最多 20 条）供下一版继续累计。
"""

from __future__ import annotations

import hashlib
import json
import random
import re
import secrets
from collections import Counter, defaultdict
from datetime import date
from statistics import quantiles

from .ingest import BUBBLE_SEP, split_bubbles
from .llm import LLM, LLMError
from .score import render

MAX_PLAYBOOK_RULES = 20
MAX_CLUES = 20
CLUE_RETENTION_DAYS = 14
PROPOSAL_BEGIN = "<!-- proposals:begin -->"
PROPOSAL_END = "<!-- proposals:end -->"
_LEGACY_MARKERS = (("<!-- dreaming:begin -->", PROPOSAL_BEGIN), ("<!-- dreaming:end -->", PROPOSAL_END))


def _upgrade_markers(text: str) -> str:
    """旧版 Dreaming 托管块标记换成新标记，旧 playbook.md 照常识别。"""
    for old, new in _LEGACY_MARKERS:
        text = text.replace(old, new)
    return text
STYLE_PROPOSAL_WINDOW_DAYS = 30
STYLE_PROPOSAL_MIN_CONTACTS = 2
MAX_RULES_PER_PROPOSAL_RUN = 5

_SIG_STRIP = re.compile(r"[\s,，.。!！?？~～…、·;；:：'\"“”‘’()（）\[\]【】<>《》\-—_]+")
_MANAGED_RULE_RE = re.compile(r"^\s*[-*]\s*遇到「([^」]+)」[:：]\s*(.+?)\s*$")
_SPEAKING_HEADING_RE = re.compile(r"^##\s+说话规律\s*$", re.M)
_NEXT_HEADING_RE = re.compile(r"^#{1,2}\s+", re.M)
_BULLET_LINE_RE = re.compile(r"^(\s*[-*]\s+)(.+?)\s*$")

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

HANDLING_SYSTEM = """下面是客服员工处理客户问题的记录（每行是「客户情境 → 员工做法」），以及可选的历史待确认线索。
把同类情境合并，归纳成可执行的处理规则，并如实统计每个归纳项总共由多少条记录支持（含仅出现 1 次的观察项，供后续累计）。
不要写具体价格、日期、人名。输出 JSON：
{"rules": [{"situation": "情境类别", "action": "该怎么做（具体到先做什么后做什么）", "count": 支持的记录条数}]}"""


def llm_style_rules(llm: LLM, examples: list[dict]) -> list[str]:
    text = "\n\n---\n\n".join(render(e, target_label="员工") for e in examples)
    r = llm.chat_json([{"role": "system", "content": STYLE_SYSTEM}, {"role": "user", "content": text}], max_tokens=800)
    return [str(x).strip() for x in r.get("rules", []) if str(x).strip()]


def _parse_iso_day(value: str) -> date | None:
    try:
        return date.fromisoformat(str(value)[:10])
    except ValueError:
        return None


def _active_clues(prev_clues: list[dict] | None, ref_day: str) -> list[dict]:
    if not prev_clues:
        return []
    ref = _parse_iso_day(ref_day)
    kept = []
    for c in prev_clues:
        if not isinstance(c, dict):
            continue
        sit = str(c.get("situation") or "").strip()
        act = str(c.get("action") or "").strip()
        if not (sit and act):
            continue
        seen_day = _parse_iso_day(str(c.get("last_seen") or ""))
        if ref and seen_day and (ref - seen_day).days > CLUE_RETENTION_DAYS:
            continue
        kept.append({"situation": sit, "action": act, "seen": max(1, int(c.get("seen", 1) or 1)),
                     "last_seen": str(c.get("last_seen") or ref_day)[:10]})
    return kept


def _split_rules_and_clues(
    merged: list[dict],
    today: str,
    prev_rules: list[dict] | None = None,
) -> tuple[list[dict], list[dict]]:
    """Linger Dreaming 同款分流：count >= 2 正式晋升进 playbook，count == 1 留在 clues 观察池。"""
    promoted: list[dict] = []
    clues: list[dict] = []
    seen_situations: set[str] = set()
    for item in sorted(merged, key=lambda x: -int(x.get("count", 0) or 0)):
        sit = str(item.get("situation") or "").strip()
        act = str(item.get("action") or "").strip()
        cnt = int(item.get("count", 0) or 0)
        if not (sit and act) or cnt <= 0:
            continue
        if cnt >= 2:
            if len(promoted) < MAX_PLAYBOOK_RULES and sit not in seen_situations:
                promoted.append({"situation": sit, "action": act, "count": cnt})
                seen_situations.add(sit)
        elif len(clues) < MAX_CLUES and sit not in seen_situations:
            clues.append({"situation": sit, "action": act, "seen": 1, "last_seen": today})
    for old in prev_rules or ():
        if len(promoted) >= MAX_PLAYBOOK_RULES:
            break
        sit = str(old.get("situation") or "").strip()
        act = str(old.get("action") or "").strip()
        if sit and act and sit not in seen_situations:
            promoted.append({"situation": sit, "action": act, "count": max(2, int(old.get("count", 2) or 2))})
            seen_situations.add(sit)
    previous_ids = {r["situation"].strip(): r["id"] for r in prev_rules or ()
                    if r.get("situation") and r.get("id")}
    for rule in promoted:
        rule["id"] = previous_ids.get(rule["situation"]) or "rule-" + secrets.token_hex(5)
    return promoted, clues


def extract_playbook_and_clues(
    llm: LLM | None,
    scored: list[dict],
    *,
    prev_clues: list[dict] | None = None,
    prev_rules: list[dict] | None = None,
    limit: int = 300,
) -> tuple[list[dict], list[dict]]:
    """归纳接待规则与待观察线索：返回 (满 >=2 次正式生效规则, 仅 1 次待确认线索)。"""
    days = sorted(str(s.get("time") or "")[:10] for s in scored if len(str(s.get("time") or "")) >= 10)
    today = days[-1] if days else date.today().isoformat()
    clues_in = _active_clues(prev_clues, today)
    items = [s for s in scored if s.get("quality", 0) >= 4 and s.get("situation") and s.get("action")]

    if llm and (items or clues_in):
        shuffled = list(items)
        random.Random(42).shuffle(shuffled)
        lines = [f"{s['situation']} → {s['action']}" for s in shuffled[:limit]]
        for c in clues_in:
            for _ in range(c["seen"]):
                lines.append(f"{c['situation']} → {c['action']}")
        r = llm.chat_json(
            [{"role": "system", "content": HANDLING_SYSTEM}, {"role": "user", "content": "\n".join(lines)}],
            max_tokens=1500,
        )
        raw_rules = [x for x in r.get("rules", []) if isinstance(x, dict)]
        return _split_rules_and_clues(raw_rules, today, prev_rules=prev_rules)

    # 无 LLM 时若样本或历史线索已带 situation + action，按相同情境累计独立出现次数做确定性晋升
    grouped: dict[str, dict] = {}
    for c in clues_in:
        g = grouped.setdefault(c["situation"], {"situation": c["situation"], "actions": Counter(), "count": 0})
        g["actions"][c["action"]] += c["seen"]
        g["count"] += c["seen"]
    for s in items:
        sit, act = str(s["situation"]).strip(), str(s["action"]).strip()
        g = grouped.setdefault(sit, {"situation": sit, "actions": Counter(), "count": 0})
        g["actions"][act] += 1
        g["count"] += 1
    merged = [
        {"situation": g["situation"], "action": g["actions"].most_common(1)[0][0], "count": g["count"]}
        for g in grouped.values()
        if g["actions"]
    ]
    return _split_rules_and_clues(merged, today, prev_rules=prev_rules)


def _spoken_len(reply: str) -> int:
    return sum(len(re.sub(r"\s", "", b)) for b in split_bubbles(reply))


def pick_examples(samples: list[dict], st: dict, limit: int = 300) -> list[dict]:
    """示范库：处理质量和风格都好的样本；未打分时退化为按长度过滤。每种情境最多占 10%。

    含事实（has_facts=1）的样本也保留：真人直接作答的示范同样要学。示范里的事实可能已过时，
    运行时由 golden-examples 头部提示模型说具体事实前先核实。"""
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


def render_persona(st: dict, style_rules: list[str], base_rules: list[str]) -> str:
    banned = [p for p in AI_PHRASES if st.get("ai_phrases_used_by_staff", {}).get(p, 0) < 2]
    tl = st.get("turn_length", {})
    parts = [
        "# 个人表达习惯",
        "",
        "## 说话规律",
        "",
        *[f"- {r}" for r in (style_rules or base_rules)],
        "",
        "## 个人字数与禁用词约束",
        "",
        f"- 回复长度跟随对方，单次回复一般不超过 {max(60, int(tl.get('p90', 80) * 1.5))} 字。",
        "- 不要使用本人不说的套话：" + "、".join(f"“{p.rstrip('，')}”" for p in banned) + "。",
    ]
    if style_rules and base_rules:
        parts += ["", "## 数据依据（统计得出，供核对）", "", *[f"- {r}" for r in base_rules]]
    return "\n".join(parts) + "\n"


def render_playbook(rules: list[dict]) -> str:
    if not rules:
        return ""
    lines = []
    for r in rules[:MAX_PLAYBOOK_RULES]:
        sit = str(r.get("situation") or "").strip()
        act = str(r.get("action") or "").strip()
        if sit and act:
            entry = f"场景：{sit}\n怎么做：{act}"
            if r.get("id"):
                entry = f"[{r['id']}]\n{entry}"
            if r.get("context_summary") and r.get("reply"):
                entry += f"\n前文摘要：{r['context_summary']}\n真人回复：{r['reply']}"
            for key in ("examples", "actions"):
                if r.get(key):
                    entry += f"\n{key}：" + json.dumps(r[key], ensure_ascii=False, separators=(",", ":"))
            lines.append(entry)
    return ("\n\n".join(lines) + "\n") if lines else ""


def _clean_bullet_text(text: str) -> str:
    s = str(text or "").strip()
    s = re.sub(r"^[-*•]\s+", "", s).strip()
    return s


def normalize_rule_signature(text: str, *, target: str = "playbook_rule") -> str:
    """将目标与规范化情境/习惯哈希为稳定签名，用于去重与忽略/撤回墓碑。"""
    norm = _SIG_STRIP.sub("", str(text or "")).lower()
    raw = f"{str(target or 'playbook_rule').strip().lower()}:{norm}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:20]


def render_playbook_managed_block(rules: list[dict]) -> str:
    """渲染 playbook.md 的 提议托管块（无有效规则时返回空字符串）。"""
    body = render_playbook(rules or []).rstrip()
    if not body:
        return ""
    return f"{PROPOSAL_BEGIN}\n{body}\n{PROPOSAL_END}"


def apply_playbook_managed_block(playbook_md: str, rules: list[dict]) -> str:
    """仅重写 playbook.md 中 <!-- proposals:begin -->…<!-- proposals:end --> 托管块，块外手写内容一字不改。"""
    text = _upgrade_markers(str(playbook_md or ""))
    block = render_playbook_managed_block(rules)
    begin_idx = text.find(PROPOSAL_BEGIN)
    end_idx = text.find(PROPOSAL_END, begin_idx + len(PROPOSAL_BEGIN)) if begin_idx != -1 else -1

    if begin_idx != -1 and end_idx != -1:
        prefix = text[:begin_idx]
        suffix = text[end_idx + len(PROPOSAL_END):]
        if block:
            return prefix + block + suffix
        if not prefix.strip() and not suffix.strip():
            return ""
        if not suffix.strip():
            return prefix.rstrip("\n") + "\n"
        if not prefix.strip():
            return suffix.lstrip("\n")
        return prefix.rstrip("\n") + "\n\n" + suffix.lstrip("\n")

    if not block:
        return text
    if not text.strip():
        return block + "\n"
    if text.endswith("\n\n"):
        sep = ""
    elif text.endswith("\n"):
        sep = "\n"
    else:
        sep = "\n\n"
    return text + sep + block + "\n"


def extract_managed_rule_situations(playbook_md: str) -> list[str]:
    """解析 playbook.md 托管块内现存规则的 situation 列表（无托管块返回空列表）。"""
    text = _upgrade_markers(str(playbook_md or ""))
    begin_idx = text.find(PROPOSAL_BEGIN)
    if begin_idx == -1:
        return []
    end_idx = text.find(PROPOSAL_END, begin_idx + len(PROPOSAL_BEGIN))
    if end_idx == -1:
        return []
    block = text[begin_idx + len(PROPOSAL_BEGIN) : end_idx]
    out: list[str] = []
    for line in block.splitlines():
        if line.startswith("场景："):
            out.append(line.removeprefix("场景：").strip())
            continue
        m = _MANAGED_RULE_RE.match(line)
        if m:
            sit = m.group(1).strip()
            if sit:
                out.append(sit)
    return out


def _find_speaking_section_bounds(persona_md: str) -> tuple[int, int] | None:
    text = str(persona_md or "")
    m = _SPEAKING_HEADING_RE.search(text)
    if not m:
        return None
    start = m.start()
    nxt = _NEXT_HEADING_RE.search(text, m.end())
    end = nxt.start() if nxt else len(text)
    return start, end


def extract_persona_speaking_section(persona_md: str) -> str:
    """提取 persona.md 中的「## 说话规律」段落文本（不含后续章节；不存在时返回空字符串）。"""
    bounds = _find_speaking_section_bounds(persona_md)
    if bounds is None:
        return ""
    start, end = bounds
    return str(persona_md or "")[start:end].rstrip("\n")


def extract_persona_speaking_bullets(persona_md: str) -> list[str]:
    """提取 persona.md「## 说话规律」段内的全部条目文本（去掉前导 - ）。"""
    section = extract_persona_speaking_section(persona_md)
    if not section:
        return []
    bullets: list[str] = []
    for line in section.splitlines()[1:]:
        m = _BULLET_LINE_RE.match(line)
        if m:
            bullets.append(m.group(2).strip())
    return bullets


def update_persona_speaking_section(
    persona_md: str,
    new_bullets: list[str],
    *,
    replace_bullets: list[dict[str, str]] | None = None,
) -> str:
    """仅更新 persona.md 的「## 说话规律」段（新增或替换条目），段外内容原样保留；若无此段则在文末创建。"""
    text = str(persona_md or "")
    cleaned_new = [_clean_bullet_text(b) for b in (new_bullets or []) if _clean_bullet_text(b)]
    cleaned_replace = [
        {"old": _clean_bullet_text(r.get("old", "")), "new": _clean_bullet_text(r.get("new", ""))}
        for r in (replace_bullets or [])
        if isinstance(r, dict) and _clean_bullet_text(r.get("old", "")) and _clean_bullet_text(r.get("new", ""))
    ]
    if not cleaned_new and not cleaned_replace:
        return text

    bounds = _find_speaking_section_bounds(text)
    if bounds is None:
        items = [*[r["new"] for r in cleaned_replace], *cleaned_new]
        section = "## 说话规律\n\n" + "\n".join(f"- {b}" for b in items)
        if not text.strip():
            return section + "\n"
        if text.endswith("\n\n"):
            return text + section + "\n"
        if text.endswith("\n"):
            return text + "\n" + section + "\n"
        return text + "\n\n" + section + "\n"

    start, end = bounds
    prefix = text[:start]
    raw_section = text[start:end]
    suffix = text[end:]
    trailing_newlines = raw_section[len(raw_section.rstrip("\n")):]
    lines = raw_section.rstrip("\n").splitlines()

    # 替换已有条目
    for rep in cleaned_replace:
        replaced = False
        for i in range(1, len(lines)):
            m = _BULLET_LINE_RE.match(lines[i])
            if m and m.group(2).strip() == rep["old"]:
                lines[i] = f"{m.group(1)}{rep['new']}"
                replaced = True
                break
        if not replaced:
            raise ValueError(f"说话规律中未找到待替换条目：{rep['old']}")

    existing_bullets = {
        m.group(2).strip()
        for line in lines[1:]
        if (m := _BULLET_LINE_RE.match(line)) is not None
    }
    for b in cleaned_new:
        if b not in existing_bullets:
            if len(lines) == 1:
                lines.append("")
            lines.append(f"- {b}")
            existing_bullets.add(b)

    if not trailing_newlines:
        trailing_newlines = "\n\n" if suffix else "\n"
    return prefix + "\n".join(lines) + trailing_newlines + suffix


def revert_persona_speaking_bullets(
    persona_md: str,
    added_bullets: list[str],
    replaced_bullets: list[dict[str, str]] | None = None,
) -> str:
    """精准撤回 persona.md「## 说话规律」中的单条新增/替换条目，不破坏后续其它条目；无法定位时抛出 ValueError。"""
    text = str(persona_md or "")
    bounds = _find_speaking_section_bounds(text)
    if bounds is None:
        raise ValueError("persona.md 中已不存在「## 说话规律」段落")

    start, end = bounds
    prefix = text[:start]
    raw_section = text[start:end]
    suffix = text[end:]
    trailing_newlines = raw_section[len(raw_section.rstrip("\n")):]
    lines = raw_section.rstrip("\n").splitlines()

    for b in (added_bullets or []):
        target = _clean_bullet_text(b)
        if not target:
            continue
        found_idx = None
        for i in range(1, len(lines)):
            m = _BULLET_LINE_RE.match(lines[i])
            if m and m.group(2).strip() == target:
                found_idx = i
                break
        if found_idx is None:
            raise ValueError(f"未在「## 说话规律」中找到待撤回条目：{target}")
        del lines[found_idx]

    for rep in (replaced_bullets or []):
        if not isinstance(rep, dict):
            continue
        old_b = _clean_bullet_text(rep.get("old", ""))
        new_b = _clean_bullet_text(rep.get("new", ""))
        if not (old_b and new_b):
            continue
        found_idx = None
        for i in range(1, len(lines)):
            m = _BULLET_LINE_RE.match(lines[i])
            if m and m.group(2).strip() == new_b:
                found_idx = i
                lines[i] = f"{m.group(1)}{old_b}"
                break
        if found_idx is None:
            raise ValueError(f"未在「## 说话规律」中找到待还原条目：{new_b}")

    # 清理段尾多余空行
    while len(lines) > 1 and not lines[-1].strip():
        lines.pop()

    # 若段落已无任何条目且原本没有后续内容，保留干净结构（调用方按 had_section 可整段还原）
    has_any_content = any(line.strip() for line in lines[1:])
    if not has_any_content and not suffix.strip() and not prefix.strip():
        return ""
    return prefix + "\n".join(lines) + (trailing_newlines or ("\n\n" if suffix else "\n")) + suffix


def build(
    samples: list[dict],
    llm: LLM | None,
    *,
    prev_clues: list[dict] | None = None,
    prev_rules: list[dict] | None = None,
    n_style_examples: int = 25,
) -> dict:
    st = style_stats(samples)
    base = stats_rules(st)
    examples = pick_examples(samples, st)
    style_rules, promoted_rules, clues, notes = [], [], [], []
    if llm:
        good = sorted(samples, key=lambda s: -(s.get("style", 0) * 2 + s.get("quality", 0)))
        try:
            style_rules = llm_style_rules(llm, good[:n_style_examples])
        except LLMError as e:
            notes.append(f"风格规则生成失败，改用统计规则：{e}")
    try:
        promoted_rules, clues = extract_playbook_and_clues(
            llm, samples, prev_clues=prev_clues, prev_rules=prev_rules
        )
    except LLMError as e:
        notes.append(f"处理规则生成失败：{e}")
    return {
        "stats": st,
        "persona_md": render_persona(st, style_rules, base),
        "playbook_md": render_playbook(promoted_rules),
        "playbook_rules": promoted_rules,
        "clues": clues,
        "examples": examples,
        "notes": notes,
    }
