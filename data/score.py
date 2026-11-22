"""用 LLM 给客服样本打分，并顺带抽取「情境 → 动作」，一次请求两用。

与 WeClone 偏重“有个性”不同，客服场景先看处理得对不对，再看像不像本人。
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

from .llm import LLM, LLMError

SYSTEM = """你在审核客服聊天语料。语料用来教 AI 客服模仿这位员工：既学他怎么处理问题，也学他怎么说话。
只评价「员工」这一回合的回复，客户发言是上下文。输出一个 JSON 对象，字段如下：

- quality：1-5 整数，处理质量。
  5 回复切中客户问题，处理得当（给出答案、推进下一步或合理转交），语气自然；
  4 处理正确但略有欠缺（信息不全、绕了一点）；
  3 能接住话但没推进问题，或答得含糊；
  2 答非所问、态度生硬、明显推诿；
  1 上下文缺失无法判断、乱码、内容错误。
  “好的”“收到”“稍等哈”这类短回复在合适语境下是正确处理，不要因为短而扣分；错别字和随后的自我更正不扣分。
- style：1-5 整数，这条回复对学习本人说话方式的价值。有口头禅、语气词、个人化的标点或节奏给高分；模板话术、纯复制粘贴的长段说明给低分。
- situation：一句话概括客户此刻的情境或诉求，抽象成可复用的类别（如“询问价格”“催发货”“要求退款”“对效果不满”），不写具体人名数字。
- action：一句话概括员工采取的动作及做法（如“先确认订单号再查物流”“先道歉再给补偿方案”“报价前先问采购量”）。
- has_facts：回复里是否包含价格、政策、时效、规格等事实性信息（true/false）。这类内容可能过时，需要和知识库核对。
- reason：不超过 30 字的理由。

格式说明：同一回合内若出现 `<sep>`，表示该人把回复拆成多条消息气泡连续发出；普通的换行符表示同一条气泡内部的排版换行。
不要因为涉及负面情绪或日常琐碎而扣分。只输出 JSON。"""

_ROLE = {"staff": "员工", "customer": "客户"}


def render(sample: dict, *, target_label: str = "员工（待评价）") -> str:
    lines = [f"{_ROLE[c['role']]}：{c['text']}" for c in sample["context"]]
    lines.append(f"{target_label}：{sample['reply']}")
    return "\n".join(lines)


def score_one(llm: LLM, sample: dict) -> dict:
    try:
        r = llm.chat_json([{"role": "system", "content": SYSTEM}, {"role": "user", "content": render(sample)}],
                          max_tokens=300)
        return {**sample,
                "quality": int(r.get("quality", 0)), "style": int(r.get("style", 0)),
                "situation": str(r.get("situation", "")).strip(), "action": str(r.get("action", "")).strip(),
                "has_facts": bool(r.get("has_facts", False)), "reason": str(r.get("reason", "")).strip()}
    except (LLMError, ValueError, TypeError) as e:
        return {**sample, "quality": 0, "style": 0, "error": str(e)}


def score_all(llm: LLM, samples: list[dict], workers: int = 8) -> list[dict]:
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(lambda s: score_one(llm, s), samples))
