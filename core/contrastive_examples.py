"""历史口吻素材的对照工具：离线实验脚本生成同条件普通 AI 回复，静态 Voice Profile 复用双侧槽位脱敏。

在线回复不再检索或注入这些例子。
"""

from __future__ import annotations

import json
import re
from collections import Counter
from typing import Any, Callable, Sequence

from data.ingest import split_bubbles

_NUM_RE = re.compile(r"\d+(?:\.\d+)?(?:\s*[-–~至到]\s*\d+(?:\.\d+)?)?")
_VOICE_DURATION_RE = re.compile(r"""\d{1,3}\s*(?:"|''|″|”)""")
_PUNCT_WS_RE = re.compile(r"[\s,，.。!！?？~～…、·;；:：'\"“”‘’()（）\[\]【】<>《》\-—_]+")

_AMT_NUM = r"\d+(?:,\d{3})*(?:\.\d+)?"
_AMT_RANGE = rf"{_AMT_NUM}(?:\s*[-–~至到]\s*{_AMT_NUM})?"
_CURRENCY_PREFIX = r"(?:(?:HK|US|CN|NT|RMB)?\s*[$￥¥]|(?:USD|HKD|CNY|RMB|NTD)\s+)"

# 双侧一致有类型槽位脱敏模式：同一对的 comparison 与 staff 对称替换，保留句式口吻、切断旧值串用
_SLOT_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("手机号", re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)")),
    ("日期", re.compile(r"(?:\d{4}[-/年])?\d{1,2}月\d{1,2}[日号]")),
    ("时间", re.compile(r"(?:上午|下午|中午|晚上|明早|今天|明天|后天)?\d{1,2}[:：点]\d{0,2}(?:\s*[-–~至到]\s*\d{1,2}[:：点]?\d{0,2})?(?:左右|前后)?")),
    ("金额", re.compile(
        rf"{_CURRENCY_PREFIX}\s*{_AMT_NUM}(?:\s*[-–~至到]\s*(?:{_CURRENCY_PREFIX}\s*)?{_AMT_NUM})?"
        rf"(?:\s*(?:左右)?\s*/\s*[月天单周]|左右)?"
        rf"|{_AMT_NUM}\s*[-–~至到]\s*{_CURRENCY_PREFIX}\s*{_AMT_NUM}(?:\s*(?:左右)?\s*/\s*[月天单周]|左右)?"
        rf"|{_AMT_RANGE}\s*(?:(?:元|块钱?)?\s*(?:左右)?\s*/\s*[月天单周]|块钱|块|元|一单)(?:左右)?"
    )),
    ("单量", re.compile(r"\d+(?:\s*[-–~至到]\s*\d+)?\s*(?:单|单左右|单/天)")),
)

EXTRACTOR_SYSTEM_PROMPT = """你是严谨的对话标注抽取器。给你一段脱敏历史对话（context）和{staff_label}本轮真实回复（human_reply），
请只抽取「去措辞」的动作卡和客观事实命题卡，供下游构造黄金对比例子使用。

严格要求：
1. actions（0到2条）：描述{staff_label}本轮完成的简洁业务动作，格式为有限短动词 + 业务对象：
   - verb：简短中性动词（如：询问、告知、确认、引导、安抚、提醒、约定、核对、转交）
   - object：简短中性业务对象（如：所在区域、可到场时间、费用政策、办理材料、服务说明、售后安排）
   - basis：
     * "communicative"：本轮回复文字本身完成的动作（如询问、告知、安抚、提醒）
     * "observed"：仅当输入明确提供 tool_results 证实执行过查询/操作时才可用
     * "claimed"：{staff_label}口头声称查过/安排过，但无工具日志证实（严禁脑补工具调用）
   - 严禁把{staff_label}的口语措辞、语气词、原句片段写进 verb 或 object。
2. reference_facts（0到N条）：把{staff_label}本轮回答中依赖或传达的每一个具体客观事实、数字、价格、条件、时间、地点、肯否结论拆成原子命题：
   - subject：事实主体
   - predicate：属性或关系
   - value：具体值或结论（完整保留所有关键数字、金额上限、肯否极性和前提条件，不丢数字也不编造数字）
   - qualifier：适用条件或范围（无则 null）
   - source："human_reply" | "history" | "tool_result"
3. is_substantive：布尔值。若回复仅为纯单字确认（如“好”“嗯”“行”“收到”）或纯媒体占位，填 false；有实际业务沟通/引导/安抚/回答则填 true。

只输出合法 JSON 对象：
{{"actions":[{{"verb":"...","object":"...","basis":"communicative"}}],"reference_facts":[{{"subject":"...","predicate":"...","value":"...","qualifier":null,"source":"human_reply"}}],"is_substantive":true}}"""

BASELINE_AI_SYSTEM_PROMPT = """你是专业的{staff_label}，正在一对一私聊接待{customer_label}。
请根据给定的对话上下文（context）、本轮要完成的业务动作（actions）以及本轮可用参考事实（reference_facts），自然地写出你要发给{customer_label}的回复。

要求：
1. 必须准确完成 actions 指定的业务动作，完整、准确地传达 reference_facts 中的事实、数字、条件与肯否结论，不得编造额外事实或未经授权的承诺。
2. 直接以第一人称回复{customer_label}，不要暴露系统字段名或内部动作。
3. 可以发 1 到 3 条消息气泡（放进 JSON 数组 `bubbles`），自然发挥你的默认表达方式。

只输出合法 JSON 对象：{{"bubbles":["第一条消息","第二条消息"]}}"""


def _norm_chars(text: str) -> str:
    return _PUNCT_WS_RE.sub("", (text or "").lower())


def _extract_numbers(text: str) -> set[str]:
    return {re.sub(r"\s+", "", m) for m in _NUM_RE.findall(text or "")}


def _char_similarity(a: str, b: str) -> float:
    sa, sb = _norm_chars(a), _norm_chars(b)
    if not sa and not sb:
        return 1.0
    if not sa or not sb:
        return 0.0
    if sa == sb:
        return 1.0
    if len(sa) < 2 or len(sb) < 2:
        return 1.0 if sa == sb else 0.0
    ga = Counter(sa[i : i + 2] for i in range(len(sa) - 1))
    gb = Counter(sb[i : i + 2] for i in range(len(sb) - 1))
    inter = sum((ga & gb).values())
    return (2.0 * inter) / (sum(ga.values()) + sum(gb.values()))


def _parse_json_obj(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        if "content" in raw and not any(k in raw for k in ("actions", "reference_facts", "bubbles")):
            return _parse_json_obj(raw.get("content"))
        return raw
    text = str(raw or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        obj = json.loads(text)
        if isinstance(obj, dict):
            return obj
    except ValueError:
        pass
    start, end = text.find("{"), text.rfind("}")
    if start != -1 and end > start:
        try:
            obj = json.loads(text[start : end + 1])
            if isinstance(obj, dict):
                return obj
        except ValueError:
            pass
    return {}


def _parse_bubbles(raw: Any) -> list[str]:
    obj = _parse_json_obj(raw)
    bubbles = obj.get("bubbles")
    if isinstance(bubbles, list):
        cleaned = [str(b).strip() for b in bubbles if str(b).strip()]
        if cleaned:
            return cleaned[:6]
    text_raw = raw.get("content") if isinstance(raw, dict) and isinstance(raw.get("content"), str) else raw
    if isinstance(text_raw, str):
        text = text_raw.strip()
        if text and not text.startswith("{"):
            return split_bubbles(text)[:6]
    return []


def mask_pair_slots(comparison: Sequence[str], staff: Sequence[str]) -> tuple[list[str], list[str], dict[str, str]]:
    """对同一对的 comparison 与 staff 做双侧一致的有类型槽位替换（防历史金额/日期/时间串用）。"""
    mapping: dict[str, str] = {}

    def apply_one(text: str) -> str:
        out = str(text or "")
        for label, pat in _SLOT_PATTERNS:
            def _sub(m: re.Match[str], _label: str = label) -> str:
                raw = m.group(0)
                token = f"[{_label}]"
                mapping[raw] = token
                return token
            out = pat.sub(_sub, out)
        return out

    return [apply_one(b) for b in comparison], [apply_one(b) for b in staff], mapping


def is_contrastive_row(row: dict[str, Any]) -> bool:
    """判断 examples.jsonl 的单行记录是否为带 AI 对照的黄金对比例子。"""
    if not isinstance(row, dict):
        return False
    comp = row.get("comparison") or row.get("ai_reply")
    if isinstance(comp, str):
        return bool(comp.strip())
    return isinstance(comp, list) and any(str(b).strip() for b in comp)


def _row_bubbles(value: Any) -> list[str]:
    if isinstance(value, list):
        return [str(b).strip() for b in value if str(b).strip()]
    if isinstance(value, str) and value.strip():
        return split_bubbles(value)
    return []


def _context_for_llm(ctx_msgs: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for m in ctx_msgs[-6:]:
        role = m.get("role")
        if role in ("user", "customer", "rider"):
            norm_role = "customer"
        elif role in ("assistant", "staff", "human"):
            norm_role = "staff"
        else:
            continue
        bubbles = _row_bubbles(m.get("bubbles") if "bubbles" in m else m.get("content"))
        if bubbles:
            out.append({"role": norm_role, "bubbles": bubbles})
    return out


def _domain_labels(domain: dict[str, Any] | None) -> tuple[str, str]:
    d = domain or {}
    return str(d.get("customer_label") or "客户"), str(d.get("staff_label") or "员工")


def extract_action_facts(
    ctx_msgs: Sequence[dict[str, Any]],
    human_reply: str | Sequence[str],
    invoke: Callable[[list[dict[str, Any]]], Any],
    *,
    domain: dict[str, Any] | None = None,
    tool_results: Sequence[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """反向提炼简洁动作卡 + 去措辞客观事实卡（区分 observed/communicative/claimed）。"""
    customer_label, staff_label = _domain_labels(domain)
    human_bubbles = _row_bubbles(human_reply)
    payload: dict[str, Any] = {
        "context": _context_for_llm(ctx_msgs),
        "human_reply": human_bubbles,
    }
    has_tools = bool(tool_results)
    if has_tools:
        payload["tool_results"] = list(tool_results)

    sys_prompt = EXTRACTOR_SYSTEM_PROMPT.format(customer_label=customer_label, staff_label=staff_label)
    parsed = _parse_json_obj(invoke([
        {"role": "system", "content": sys_prompt},
        {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
    ]))
    if not parsed:
        return {"actions": [], "reference_facts": [], "is_substantive": True, "parsed": False}

    actions: list[dict[str, Any]] = []
    for a in (parsed.get("actions") if isinstance(parsed.get("actions"), list) else [])[:2]:
        if not isinstance(a, dict):
            continue
        verb = str(a.get("verb") or "").strip()[:16]
        obj = str(a.get("object") or "").strip()[:24]
        basis = str(a.get("basis") or "communicative").strip()
        if basis not in ("observed", "communicative", "claimed"):
            basis = "communicative"
        if basis == "observed" and not has_tools:
            basis = "claimed"
        if verb and obj:
            actions.append({"verb": verb, "object": obj, "basis": basis})

    facts: list[dict[str, Any]] = []
    for f in (parsed.get("reference_facts") if isinstance(parsed.get("reference_facts"), list) else []):
        if not isinstance(f, dict):
            continue
        subj = str(f.get("subject") or "").strip()
        pred = str(f.get("predicate") or "").strip()
        val = str(f.get("value") or "").strip()
        qual = f.get("qualifier")
        qual_str = str(qual).strip() if isinstance(qual, str) and qual.strip() else None
        src = str(f.get("source") or "human_reply").strip()
        if src not in ("human_reply", "history", "tool_result"):
            src = "human_reply"
        if src == "tool_result" and not has_tools:
            src = "human_reply"
        if subj and pred and val:
            facts.append({
                "subject": subj,
                "predicate": pred,
                "value": val,
                "qualifier": qual_str,
                "source": src,
            })

    return {
        "actions": actions,
        "reference_facts": facts,
        "is_substantive": parsed.get("is_substantive") is not False,
        "parsed": True,
    }


def build_generator_whitelist(
    ctx_msgs: Sequence[dict[str, Any]],
    actions: Sequence[dict[str, Any]],
    reference_facts: Sequence[dict[str, Any]],
) -> dict[str, Any]:
    """严格白名单投影：生成器绝不接收 human_reply、raw evidence 或其他示范。"""
    return {
        "context": _context_for_llm(ctx_msgs),
        "actions": [
            {"verb": a["verb"], "object": a["object"], "basis": a.get("basis", "communicative")}
            for a in actions
            if isinstance(a, dict) and a.get("verb") and a.get("object")
        ],
        "reference_facts": [
            {
                "subject": f["subject"],
                "predicate": f["predicate"],
                "value": f["value"],
                **({"qualifier": f["qualifier"]} if f.get("qualifier") else {}),
            }
            for f in reference_facts
            if isinstance(f, dict) and f.get("subject") and f.get("predicate") and f.get("value")
        ],
    }


def generate_ai_comparison(
    ctx_msgs: Sequence[dict[str, Any]],
    actions: Sequence[dict[str, Any]],
    reference_facts: Sequence[dict[str, Any]],
    human_reply: str | Sequence[str],
    invoke: Callable[[list[dict[str, Any]]], Any],
    *,
    domain: dict[str, Any] | None = None,
) -> tuple[list[str], dict[str, Any]]:
    """使用严格白名单输入生成同条件 On-Policy 普通 AI 回答，并做事实与差异质检。"""
    customer_label, staff_label = _domain_labels(domain)
    wl = build_generator_whitelist(ctx_msgs, actions, reference_facts)
    sys_prompt = BASELINE_AI_SYSTEM_PROMPT.format(customer_label=customer_label, staff_label=staff_label)
    ai_bubbles = _parse_bubbles(invoke([
        {"role": "system", "content": sys_prompt},
        {"role": "user", "content": json.dumps(wl, ensure_ascii=False)},
    ]))
    if not ai_bubbles:
        return [], {"status": "empty"}

    human_bubbles = _row_bubbles(human_reply)
    fact_nums = _extract_numbers(" ".join(f["value"] for f in wl["reference_facts"]))
    human_nums = _extract_numbers(" ".join(human_bubbles))
    ai_nums = _extract_numbers(" ".join(ai_bubbles))
    missing_nums = sorted((fact_nums & human_nums) - ai_nums)
    sim = _char_similarity("".join(ai_bubbles), "".join(human_bubbles))

    if missing_nums:
        return [], {"status": "missing_nums", "missing_nums": missing_nums, "similarity": round(sim, 4)}
    if sim >= 0.88 and len(ai_bubbles) == len(human_bubbles):
        return [], {"status": "minimal_style_gap", "similarity": round(sim, 4)}
    return ai_bubbles, {"status": "pair", "similarity": round(sim, 4)}
