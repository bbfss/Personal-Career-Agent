"""用 LLM 给骑手招聘聊天样本打分，并顺带抽取「客户意图 → 员工动作」，一次请求两用。

与 WeClone 偏重“有个性”不同，招聘客服场景先看处理得对不对，再看像不像本人。
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from .llm import LLM, LLMError

DEFAULT_INTENTS_PATH = Path(__file__).with_name("intents.txt")

_SYSTEM_BASE = """你在审核骑手招聘客服聊天语料（员工是招聘方，客户是求职骑手）。语料用来教 AI 招聘客服模仿这位员工：既学他怎么处理问题，也学他怎么说话。
只评价「员工」这一回合的回复，客户发言是上下文。输出一个 JSON 对象，字段如下：

- quality：1-5 整数，处理质量。
  5 回复切中客户问题，处理得当（给出答案、推进下一步或合理转交），语气自然；
  4 处理正确但略有欠缺（信息不全、绕了一点）；
  3 能接住话但没推进问题，或答得含糊；
  2 答非所问、态度生硬、明显推诿；
  1 看不懂、上下文缺失无法判断或内容有错。
  “好的”“收到”“稍等哈”这类短回复在合适语境下是正确处理，不要因为短而扣分；错别字和随后的自我更正不扣分。
- style：1-5 整数，这条回复对学习本人说话方式的价值。有口头禅、语气词、个人化的标点或节奏给高分；模板话术、纯复制粘贴的长段说明给低分。
- situation：意图识别，只看最后一条客户发言（即被检索的那句话）的意图，前面的对话仅作理解参考。必须优先从下方「已有意图清单」中选择最匹配的一个，原样输出名称；只有清单里确实没有合适意图时，才自行新增一个简短的意图名（抽象类别，不含人名和数字，如“询问兼职或全职”）。不能为空。
- add_more_intention：0 或 1 整数。清单里没有合适的意图、由你自行新增意图名填进 situation 时设为 1；从已有意图清单中选用时设为 0。
- action：一句话概括员工针对这句客户发言的回应动作（如“先要定位再答”“直接肯定并邀约到站”“说明单价构成并约明天到站面试”），不复述具体数字和政策内容。
- has_facts：0 或 1 整数。员工回复中包含价格、政策、补贴、时效、规格等事实性信息时为 1，否则为 0。
- reason：不超过 30 字的理由。

格式说明：同一回合内若出现 `<sep>`，表示该人把回复拆成多条消息气泡连续发出；普通的换行符表示同一条气泡内部的排版换行。
不要因为涉及负面情绪或日常琐碎而扣分。只输出 JSON。"""

_ROLE = {"assistant": "员工", "user": "客户"}


def load_intents(path: str | Path = DEFAULT_INTENTS_PATH) -> list[str]:
    """读取意图清单（每行一个，忽略空行）。"""
    return [line.strip() for line in Path(path).read_text(encoding="utf-8").splitlines() if line.strip()]


def build_system_prompt(intents: Sequence[str] | None = None) -> str:
    items = [item.strip() for item in (intents or ()) if str(item).strip()]
    if not items:
        return _SYSTEM_BASE
    listing = "\n".join(f"- {item}" for item in items)
    return f"{_SYSTEM_BASE}\n\n已有意图清单（优先原样从中选择）：\n{listing}"


SYSTEM = build_system_prompt()


def render(sample: dict, *, target_label: str = "员工（待评价）") -> str:
    msgs = sample["messages"]
    lines = [f"{_ROLE[m['role']]}：{m['content']}" for m in msgs[1:-1]]
    lines.append(f"{target_label}：{msgs[-1]['content']}")
    return "\n".join(lines)


def _parse_flag(value: object, *, field: str) -> int:
    """将 0/1、true/false、"0"/"1" 统一转成 int 0/1。"""
    if value is None:
        return 0
    if isinstance(value, bool):
        return 1 if value else 0
    if isinstance(value, (int, float)):
        if value in (0, 1):
            return int(value)
        raise ValueError(f"{field} 需为 0/1，实际：{value!r}")
    if isinstance(value, str):
        norm = value.strip().lower()
        if norm in ("1", "true"):
            return 1
        if norm in ("0", "false"):
            return 0
    raise ValueError(f"{field} 需为 0/1 或布尔值，实际：{value!r}")


def score_one(llm: LLM, sample: dict, intents: Sequence[str] | None = None) -> dict:
    system = build_system_prompt(intents)
    try:
        r = llm.chat_json(
            [{"role": "system", "content": system}, {"role": "user", "content": render(sample)}],
            max_tokens=350,
        )
        if not isinstance(r, dict):
            raise TypeError(f"模型返回不是 JSON 对象：{type(r).__name__}")
        situation = str(r.get("situation") or "").strip()
        if not situation:
            raise ValueError("situation 为空")
        return {
            **sample,
            "quality": int(r.get("quality", 0)),
            "style": int(r.get("style", 0)),
            "situation": situation,
            "add_more_intention": _parse_flag(r.get("add_more_intention", 0), field="add_more_intention"),
            "action": str(r.get("action") or "").strip(),
            "has_facts": _parse_flag(r.get("has_facts", 0), field="has_facts"),
            "reason": str(r.get("reason") or "").strip(),
        }
    except (LLMError, ValueError, TypeError) as e:
        return {**sample, "quality": 0, "style": 0, "error": str(e)}


def score_all(
    llm: LLM,
    samples: list[dict],
    workers: int = 8,
    intents: Sequence[str] | None = None,
) -> list[dict]:
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(lambda s: score_one(llm, s, intents=intents), samples))


def summarize_new_intents(samples: Sequence[dict]) -> dict[str, int]:
    """汇总 add_more_intention=1 的新增意图出现次数，按次数降序、名称升序排列。"""
    counts = Counter(
        s["situation"]
        for s in samples
        if not s.get("error") and s.get("add_more_intention") == 1 and s.get("situation")
    )
    return dict(sorted(counts.items(), key=lambda kv: (-kv[1], kv[0])))
