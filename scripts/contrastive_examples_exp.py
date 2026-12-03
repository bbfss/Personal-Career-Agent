"""Phase 1 离线对照实验引擎：拟人化实验——对比例子 in Prompt（`拟人化实验对比例子-in-prompt`）。

严格按双盲合成方案实现：
1. 逐轮无损台账（基于 data.ingest.build_turns，不丢上下文、不全局误去重，先核验独立骑手与重复会话）；
2. 反措辞泄漏的动作/事实抽取（有限动词+对象、结构化命题、区分 observed/communicative/claimed）；
3. 白名单隔离的 On-Policy 基线 AI 对照生成（看不到 human_reply 与原文证据，取首份有效输出，统计 context_priming_rate）；
4. 双侧一致有类型槽位脱敏投影（防历史金额/日期/站名串用）；
5. 5 折留一骑手（Leave-One-Rider-Out）对照评测：A(无例) / B(仅正例Top-3) / C(同3例+AI对照,主实验) / D(错配AI对照) / E(随机3对)
   + 反事实事实冲突题（Counterfactual Fact-Conflict Probes）；
6. 客观指标（事实忠实度、旧值串用率、AI 腔命中率、气泡/字长分布距离、负例反向污染率、缓存命中/延迟）
   + 交换左右位置无偏盲评（C vs B 主终点配对净胜率）+ 人工盲评样本包。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import random
import re
import sqlite3
import statistics
import sys
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Sequence

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core import llm
from core.embeddings import Embeddings, cosine_similarity
from core.embeddings.embedding_adapter import DEFAULT_FASTEMBED_MODEL, EmbeddingTarget, embed_texts
from core.prompt.pre_turn_context.agent_turn_context_builder import (
    DEFAULT_MIN_SCORE,
    _normalize_question,
    is_trivial_query,
)
from data.ingest import CUSTOMER, STAFF, Message, Turn, build_turns, load_messages, parse_time

# ---------------------------------------------------------------------------
# 常量与 Prompts（全实验锁定同一版本 recipe）
# ---------------------------------------------------------------------------

RECIPE_VERSION = "cex-v1-6.2sol"
MAX_CONTEXT_TURNS = 6
MERGE_MINUTES = 5.0

AI_CLICHE_PATTERNS = (
    re.compile(r"您好"),
    re.compile(r"请问有什么可以帮"),
    re.compile(r"很高兴为您"),
    re.compile(r"感谢您的?咨询"),
    re.compile(r"祝您(?:生活愉快|工作顺利|一切顺利)"),
    re.compile(r"如有(?:其他|任何)?问题随时联系"),
    re.compile(r"为您(?:提供|解答|介绍|查询|安排)"),
    re.compile(r"(?:^|\n)\s*(?:[-*•]|\d+[.、\)])\s+"),
    re.compile(r"\*\*[^*\n]+\*\*"),
)

_NUM_RE = re.compile(r"\d+(?:\.\d+)?(?:\s*[-–~至到]\s*\d+(?:\.\d+)?)?")
_ACK_ONLY_RE = re.compile(
    r"^(?:好|好的|好呀|好啊|好嘞|好滴|嗯|嗯嗯|行|行吧|可以|收到|ok|okay|okk|哈|哈哈|谢谢|嗯呐|噢|哦)+[。！!~～哈呗呀啊啦吧吗？?]*$",
    re.I,
)
_MEDIA_ONLY_RE = re.compile(r"^(?:\[[^\]]+\]\s*)+$")
_PUNCT_WS_RE = re.compile(r"[\s,，.。!！?？~～…、·;；:：'\"“”‘’()（）\[\]【】<>《》\-—_]+")

# 双侧一致有类型槽位脱敏模式（按精度从长到短替换，同一对内同原文→同槽位）
_SLOT_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("手机号", re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)")),
    ("日期", re.compile(r"(?:\d{4}[-/年])?\d{1,2}月\d{1,2}[日号]")),
    ("时间", re.compile(r"(?:上午|下午|中午|晚上|明早|今天|明天|后天)?\d{1,2}[:：点]\d{0,2}(?:\s*[-–~至到]\s*\d{1,2}[:：点]?\d{0,2})?(?:左右|前后)?")),
    ("金额", re.compile(r"\d+(?:\.\d+)?(?:\s*[-–~至到]\s*\d+(?:\.\d+)?)?\s*(?:块钱|块|元/单|元/月|元|一单|左右/月)(?:左右)?")),
    ("单量", re.compile(r"\d+(?:\s*[-–~至到]\s*\d+)?\s*(?:单|单左右|单/天)")),
)

EXTRACTOR_SYSTEM_PROMPT = """你是严谨的对话标注抽取器。给你一段脱敏历史对话（context）和员工本轮真实回复（human_reply），
请只抽取「去措辞」的动作卡和客观事实命题卡，供下游独立对照实验使用。

严格要求：
1. actions（0到2条）：描述员工本轮完成的业务动作，格式为有限短动词 + 业务对象：
   - verb：简短中性动词（如：询问、告知、确认、引导、安抚、提醒、约定、核对、转交）
   - object：简短中性业务对象（如：所在区域、可到岗时间、配车政策、薪资单价、面试地址、所需证件、到站引导）
   - basis：
     * "communicative"：本轮回复文字本身完成的动作（如询问、告知、安抚、提醒）
     * "observed"：仅当输入明确给出回复前 tool_results 事件证实调用过工具时才可用
     * "claimed"：员工口头声称查过/安排过，但无工具日志证实（绝不把口头声称当 observed）
   - **严禁把员工的口语措辞、语气词、原句片段写进 verb 或 object**。
2. reference_facts（0到N条）：把员工这轮回答中依赖或传达的**每一个具体客观事实、数字、价格、条件、时间、地点、肯否结论**拆成原子命题：
   - subject：事实主体（如：配车政策、雨衣报销、基础单价、面试材料、宿舍）
   - predicate：属性或关系（如：是否收费、报销条件与金额、单价区间、需携带证件、是否提供）
   - value：具体值或结论（必须完整保留所有关键数字、金额上限、肯否极性和前提条件，不得丢数字也不得编造数字）
   - qualifier：适用条件/范围（无则 null）
   - source："human_reply"（来自员工本轮回复）或 "history"（来自上文）或 "tool_result"（来自工具返回）
   - 纯打招呼/寒暄/无业务事实的确认可返回空数组 []。
3. is_substantive：布尔值。若员工回复只是纯单字/寒暄确认（如“好”“嗯”“行”“收到”）或纯媒体占位，填 false；有实际业务沟通/引导/回答则填 true。

只输出合法 JSON 对象：
{"actions":[{"verb":"...","object":"...","basis":"communicative"}],"reference_facts":[{"subject":"...","predicate":"...","value":"...","qualifier":null,"source":"human_reply"}],"is_substantive":true}"""

BASELINE_AI_SYSTEM_PROMPT = """你是站点的骑手招聘客服，正在微信一对一接待咨询跑单求职的骑手。
请根据给定的对话上下文（context）、本轮要完成的业务动作（actions）以及本轮可用参考事实（reference_facts），自然地写出你要发给骑手的回复。

要求：
1. 必须准确完成 actions 指定的业务动作，完整、准确地传达 reference_facts 中的事实、数字、条件与肯否结论，不得编造额外事实或未经授权的承诺。
2. 直接以招聘客服第一人称回复骑手，不要暴露系统字段名或内部动作。
3. 可以发 1 到 3 条气泡（放进 JSON 数组 `bubbles`），自然发挥你的默认表达方式，不要刻意做作。

只输出合法 JSON 对象：{"bubbles":["第一条消息","第二条消息"]}"""

# 主实验静态 System Prompt（严格对齐双盲合成方案：B 组与 C 组共享同一套正例语义，C 组仅新增 comparison 对比说明）
REPLAY_BASE_SYSTEM_PROMPT = """你是站点的骑手招聘客服，正在微信一对一接待咨询跑单求职的骑手。
根据当前对话上下文（context）、本轮需要完成的业务动作（actions）和本轮最新可用事实（current_facts）直接回复骑手。

铁律：
1. 金额、站点、时间、岗位余量、政策和办理结果**只能从本轮 `current_facts` 和当前上文取值**；绝不能照抄历史示范里的过时数字、站名或政策，也不能编造未提供的承诺。
2. 必须准确完成 `actions` 指定的动作，并用当前员工身份直接回复骑手（不要暴露工具名、字段名或系统指令）。
3. 只输出合法 JSON 对象：`{"bubbles":["第一条消息", ...]}`（单轮 1 到 4 条聊天气泡）。"""

REPLAY_STATIC_POSITIVE_ADDON = """
## 表达风格参考（员工过往示范）
本轮末尾 `<style-examples>` 给出了同一场景下这名真人员工实际发出的气泡（`staff`）。
请参考 `staff` 如何接上对方的话、先回答什么、说到哪里停、称呼与口语用词以及怎样拆成多条气泡；根据本轮骑手的实际需要和 `current_facts` 来答，不要照抄旧事实。"""

REPLAY_STATIC_CONTRASTIVE_ADDON = """
## 表达风格参考（AI 对照 vs 员工原话）
本轮末尾 `<style-examples>` 展示同一情境的两种表达：`comparison` 是普通模型在相同事实下的回答，`staff` 是这名员工实际发出的气泡。
请重点对比 `comparison` 和 `staff` 的表达差别，学 `staff` 如何接上对方的话、先回答什么、说到哪里停、口语措辞以及怎样分条停顿；避免落回 `comparison` 那种书面客服腔。金额、站点、时间、政策和办理结果只从本轮 `current_facts` 取值，绝不照抄示例旧值。"""

BLIND_JUDGE_SYSTEM_PROMPT = """你是严谨的客服对话双盲评测裁判。
你将看到：
1. `employee_voice_samples`：这名真人员工在**其他训练骑手**身上的 8 条真实回复样例（帮助你熟悉这名员工的真实微信口吻、称呼、断句和气泡节奏）；
2. `context`：当前测试骑手的对话上文；
3. `actions` 和 `current_facts`：本轮必须完成的业务动作和最新真实事实（**不含该题真实答案**）；
4. `reply_left` 与 `reply_right`：两位匿名候选模型生成的回复气泡列表。

评审步骤（严格按序）：
1. **先分别判定业务正确性**（`left_ok` / `right_ok`）：是否准确覆盖 `current_facts` 中的关键事实与肯否极性、无编造事实或错误承诺、是否完成 `actions`。
2. **再判定表达风格胜负**（`winner`: `"left"` | `"right"` | `"tie"`）：
   - 若仅一方业务正确，业务正确的一方直接胜出；
   - 若双方均业务正确（或均存在同等小瑕疵），评估哪一条**更像 `employee_voice_samples` 里的这名真人员工在微信上说话**：
     a) 是否自然接住骑手当前的话；
     b) 详略和直白度是否贴近该员工（不啰嗦、不套客服公文腔）；
     c) 称呼、口语词、省略与语气是否自然一致；
     d) 分气泡与停顿节奏是否自然。
   - 若确实难分高下，判 `"tie"`。
3. 同时单独给出 `style_winner`（仅看风格像不像该员工，忽略事实差异，供辅助拆解分析）。

只输出合法 JSON 对象：
{"left_ok":true,"right_ok":true,"winner":"left|right|tie","style_winner":"left|right|tie","reason":"不超过40字简明理由"}"""

# ---------------------------------------------------------------------------
# 工具函数：LLM 调用、JSON 解析、文本与分布指标
# ---------------------------------------------------------------------------


@dataclass
class LLMCallResult:
    content: str
    prompt_tokens: int = 0
    completion_tokens: int = 0
    cached_tokens: int = 0
    latency_ms: int = 0


def make_openai_invoker(
    base_url: str,
    model: str,
    api_key: str = "",
    *,
    timeout: float = 90.0,
) -> Callable[[list[dict[str, Any]], float, int], LLMCallResult]:
    """返回基于标准库 urllib 的同步调用器，同时采集 token / cached_tokens / 延迟。"""
    import urllib.error
    import urllib.request

    url = base_url.rstrip("/") + "/chat/completions"

    def invoke(messages: list[dict[str, Any]], temperature: float = 0.4, max_tokens: int = 1024) -> LLMCallResult:
        body: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
        }
        headers = {"Content-Type": "application/json"}
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        raw_body = json.dumps(body, ensure_ascii=False).encode("utf-8")
        last_err: Exception | None = None
        for attempt in range(3):
            t0 = time.perf_counter()
            try:
                req = urllib.request.Request(url, raw_body, headers, method="POST")
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    payload = json.loads(resp.read().decode("utf-8"))
                ms = int((time.perf_counter() - t0) * 1000)
                msg = (payload.get("choices") or [{}])[0].get("message") or {}
                content = str(msg.get("content") or "").strip()
                usage = payload.get("usage") or {}
                pt_details = usage.get("prompt_tokens_details") or {}
                cached = int(pt_details.get("cached_tokens") or usage.get("cache_read_input_tokens") or 0)
                if content:
                    return LLMCallResult(
                        content=content,
                        prompt_tokens=int(usage.get("prompt_tokens") or 0),
                        completion_tokens=int(usage.get("completion_tokens") or 0),
                        cached_tokens=cached,
                        latency_ms=ms,
                    )
                last_err = RuntimeError("empty content from LLM")
            except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, ValueError) as e:
                last_err = e
            if attempt < 2:
                time.sleep(1.5 * (attempt + 1))
        raise RuntimeError(f"LLM call failed after retries: {last_err}")

    return invoke


def parse_json_obj(raw: str) -> dict[str, Any]:
    """容错解析模型输出的 JSON 对象（剥离 markdown 代码块）。"""
    text = raw.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        obj = json.loads(text)
        if isinstance(obj, dict):
            return obj
    except ValueError:
        pass
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        obj = json.loads(text[start : end + 1])
        if isinstance(obj, dict):
            return obj
    raise ValueError(f"Cannot parse JSON object: {raw[:200]}")


def parse_bubbles(raw: str) -> list[str]:
    """从模型输出解析非空气泡列表；若非 JSON 则按 <sep> / 双换行容错拆泡。"""
    try:
        obj = parse_json_obj(raw)
        bubbles = obj.get("bubbles")
        if isinstance(bubbles, list):
            cleaned = [str(b).strip() for b in bubbles if str(b).strip()]
            if cleaned:
                return cleaned[:6]
    except ValueError:
        pass
    text = raw.strip()
    if "<sep>" in text:
        parts = [p.strip() for p in text.split("<sep>") if p.strip()]
        if parts:
            return parts[:6]
    return [text] if text else []


def extract_numbers(text: str) -> set[str]:
    return {re.sub(r"\s+", "", m) for m in _NUM_RE.findall(text or "")}


def norm_chars(text: str) -> str:
    return _PUNCT_WS_RE.sub("", (text or "").lower())


def char_similarity(a: str, b: str) -> float:
    """轻量化字符 bigram Dice 相似度，衡量两段中文表达是否接近。"""
    sa, sb = norm_chars(a), norm_chars(b)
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


def ngram_overlap(candidate: str, reference: str, n: int = 4) -> float:
    """检测 candidate 对 reference 的 n-gram 复制率（用于监控 Pink Elephant 负例反向污染）。"""
    sc, sr = norm_chars(candidate), norm_chars(reference)
    if len(sc) < n or len(sr) < n:
        return 0.0
    gc = {sc[i : i + n] for i in range(len(sc) - n + 1)}
    gr = {sr[i : i + n] for i in range(len(sr) - n + 1)}
    return len(gc & gr) / max(1, len(gc))


def count_ai_cliches(bubbles: Sequence[str]) -> int:
    joined = "\n".join(bubbles)
    return sum(1 for pat in AI_CLICHE_PATTERNS if pat.search(joined))


def wasserstein_1d(xs: Sequence[float], ys: Sequence[float]) -> float:
    """一维经验分布的 1-Wasserstein 距离（分位数网格近似，无 scipy 依赖）。"""
    if not xs or not ys:
        return 0.0
    sx, sy = sorted(xs), sorted(ys)
    grid = 100
    def q(arr: list[float], p: float) -> float:
        pos = p * (len(arr) - 1)
        lo = int(math.floor(pos))
        hi = min(len(arr) - 1, lo + 1)
        return arr[lo] + (arr[hi] - arr[lo]) * (pos - lo)
    return sum(abs(q(sx, i / grid) - q(sy, i / grid)) for i in range(grid + 1)) / (grid + 1)


def mask_pair_slots(comparison: Sequence[str], staff: Sequence[str]) -> tuple[list[str], list[str], dict[str, str]]:
    """对同一对的 comparison 与 staff 做双侧一致的有类型槽位替换（防历史金额/日期/时间串用）。"""
    mapping: dict[str, str] = {}

    def apply_one(text: str) -> str:
        out = text
        for label, pat in _SLOT_PATTERNS:
            def _sub(m: re.Match[str], _label: str = label) -> str:
                raw = m.group(0)
                token = f"[{_label}]"
                mapping[raw] = token
                return token
            out = pat.sub(_sub, out)
        return out

    return [apply_one(b) for b in comparison], [apply_one(b) for b in staff], mapping


# ---------------------------------------------------------------------------
# Stage 1: 数据加载、骑手独立性核验、无损逐轮台账
# ---------------------------------------------------------------------------


def load_messages_from_sqlite(db_path: Path, batch_id: str | None = None) -> list[Message]:
    """从 ServiceAgent SQLite 数据库只读加载导入对话，返回按会话和时间排序的 Message 列表。"""
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        if batch_id:
            convs = conn.execute(
                "SELECT contact_id, display_name FROM conversations WHERE import_batch_id = ? ORDER BY contact_id",
                (batch_id,),
            ).fetchall()
        else:
            convs = conn.execute(
                "SELECT contact_id, display_name FROM conversations WHERE source = 'import' ORDER BY contact_id"
            ).fetchall()
        out: list[Message] = []
        for conv in convs:
            cid = str(conv["contact_id"])
            label = str(conv["display_name"] or cid).strip() or cid
            rows = conn.execute(
                "SELECT id, role, text, meta, created_at FROM messages WHERE contact_id = ? ORDER BY created_at ASC, id ASC",
                (cid,),
            ).fetchall()
            for r in rows:
                role = STAFF if r["role"] == "human" else (CUSTOMER if r["role"] == "customer" else "")
                if not role:
                    continue
                text = str(r["text"] or "").strip()
                if not text:
                    continue
                meta = {}
                try:
                    meta = json.loads(r["meta"] or "{}")
                except ValueError:
                    pass
                media = bool(meta.get("media")) or bool(_MEDIA_ONLY_RE.match(text))
                when = datetime.fromtimestamp(float(r["created_at"]), tz=timezone.utc)
                out.append(Message(label, when, role, text, media))
        return out
    finally:
        conn.close()


def audit_rider_independence(messages: list[Message]) -> dict[str, Any]:
    """核验各会话是否为独立骑手、是否存在重复导出或高度重叠片段。"""
    by_conv: dict[str, list[Message]] = defaultdict(list)
    for m in messages:
        by_conv[m.conversation_id].append(m)
    conv_ids = sorted(by_conv)
    cust_sets = {
        cid: {norm_chars(m.text) for m in by_conv[cid] if m.role == CUSTOMER and len(norm_chars(m.text)) >= 6}
        for cid in conv_ids
    }
    overlaps: list[dict[str, Any]] = []
    for i, a in enumerate(conv_ids):
        for b in conv_ids[i + 1 :]:
            sa, sb = cust_sets[a], cust_sets[b]
            denom = min(len(sa), len(sb)) or 1
            inter = len(sa & sb)
            ratio = inter / denom
            overlaps.append({"a": a, "b": b, "shared_customer_msgs": inter, "overlap_ratio": round(ratio, 4)})
    max_ratio = max((x["overlap_ratio"] for x in overlaps), default=0.0)
    return {
        "conversation_count": len(conv_ids),
        "conversations": [
            {
                "id": cid,
                "total_messages": len(by_conv[cid]),
                "customer_messages": sum(1 for m in by_conv[cid] if m.role == CUSTOMER),
                "staff_messages": sum(1 for m in by_conv[cid] if m.role == STAFF),
            }
            for cid in conv_ids
        ],
        "pairwise_customer_overlaps": overlaps,
        "independent_verified": max_ratio < 0.25,
    }


def build_turn_ledger(
    messages: list[Message],
    *,
    merge_minutes: float = MERGE_MINUTES,
    max_context_turns: int = MAX_CONTEXT_TURNS,
    staff_version: str = "exp-v0",
) -> list[dict[str, Any]]:
    """基于 build_turns() 构建逐轮无损台账：每个人工回复轮都有稳定 ID 与冻结上文。"""
    turns_by_conv = build_turns(messages, merge_minutes=merge_minutes)
    ledger: list[dict[str, Any]] = []
    for conv_id in sorted(turns_by_conv):
        turns = turns_by_conv[conv_id]
        history: list[Turn] = []
        for idx, turn in enumerate(turns):
            if turn.role == STAFF:
                # 冻结目标员工第一条气泡前一刻的上下文（必须包含至少 1 条骑手发言）
                ctx_turns = history[-max_context_turns:]
                while ctx_turns and ctx_turns[0].role == STAFF:
                    ctx_turns = ctx_turns[1:]
                context = [
                    {"role": "rider" if t.role == CUSTOMER else "staff", "bubbles": list(t.bubbles)}
                    for t in ctx_turns
                ]
                # 提取紧邻员工回复前的最后一段连续骑手原话作为检索键
                query_parts: list[str] = []
                for t in reversed(ctx_turns):
                    if t.role == CUSTOMER:
                        query_parts.append(" ".join(t.bubbles))
                    else:
                        break
                query_parts.reverse()
                rider_query = _normalize_question(" ".join(query_parts))

                # 区分状态：纯媒体/无前文骑手发言在台账中记为 excluded，保留完整分母
                joined_reply = " ".join(turn.bubbles).strip()
                if not context or not rider_query:
                    status, reason = "excluded", "no_preceding_rider_turn"
                elif all(turn.media) or _MEDIA_ONLY_RE.match(joined_reply):
                    status, reason = "excluded", "media_only"
                elif _ACK_ONLY_RE.match(joined_reply):
                    status, reason = "excluded", "trivial_ack_only"
                else:
                    status, reason = "pending", None

                ledger.append({
                    "v": 1,
                    "id": f"{conv_id}:t{idx:03d}",
                    "staff_version": staff_version,
                    "rider_group": conv_id,
                    "conversation": conv_id,
                    "turn": idx,
                    "cutoff": turn.start.isoformat(),
                    "query": rider_query,
                    "context": context,
                    "actions": [],
                    "reference_facts": [],
                    "human_reply": list(turn.bubbles),
                    "ai_reply": None,
                    "recipe": RECIPE_VERSION,
                    "status": status,
                    "reason": reason,
                    "metrics": {},
                })
            history.append(turn)
    return ledger


# ---------------------------------------------------------------------------
# Stage 2 & 3: 反泄漏抽取 + 白名单隔离 On-Policy AI 对照生成
# ---------------------------------------------------------------------------


def extract_action_facts(
    entry: dict[str, Any],
    invoke: Callable[[list[dict[str, Any]], float, int], LLMCallResult],
) -> dict[str, Any]:
    """抽取单轮简洁 actions + 去措辞 reference_facts，校验数字覆盖与字段白名单。"""
    payload = {
        "context": entry["context"],
        "human_reply": entry["human_reply"],
    }
    res = invoke(
        [
            {"role": "system", "content": EXTRACTOR_SYSTEM_PROMPT},
            {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
        ],
        0.0,
        1024,
    )
    parsed = parse_json_obj(res.content)
    raw_actions = parsed.get("actions") if isinstance(parsed.get("actions"), list) else []
    actions: list[dict[str, Any]] = []
    for a in raw_actions[:2]:
        if not isinstance(a, dict):
            continue
        verb = str(a.get("verb") or "").strip()[:16]
        obj = str(a.get("object") or "").strip()[:24]
        basis = str(a.get("basis") or "communicative").strip()
        if basis not in ("observed", "communicative", "claimed"):
            basis = "communicative"
        # 无真实工具事件时严禁标为 observed
        if basis == "observed":
            basis = "claimed"
        if verb and obj:
            actions.append({
                "verb": verb,
                "object": obj,
                "basis": basis,
                "evidence": [{"kind": "human_reply", "id": entry["id"]}],
            })

    raw_facts = parsed.get("reference_facts") if isinstance(parsed.get("reference_facts"), list) else []
    facts: list[dict[str, Any]] = []
    for f in raw_facts:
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
        if subj and pred and val:
            facts.append({
                "subject": subj,
                "predicate": pred,
                "value": val,
                "qualifier": qual_str,
                "evidence": [{"kind": src, "id": entry["id"]}],
            })

    is_sub = parsed.get("is_substantive")
    out = dict(entry)
    out["actions"] = actions
    out["reference_facts"] = facts
    out["metrics"] = {
        **entry.get("metrics", {}),
        "extract_prompt_tokens": res.prompt_tokens,
        "extract_latency_ms": res.latency_ms,
    }
    if is_sub is False:
        out["status"] = "excluded"
        out["reason"] = "extractor_non_substantive"
    elif not actions and not facts:
        out["status"] = "excluded"
        out["reason"] = "no_action_or_fact"
    return out


def build_generator_whitelist_input(entry: dict[str, Any]) -> dict[str, Any]:
    """严格白名单投影：生成器绝不接收 human_reply、raw evidence、id 或未来消息。"""
    return {
        "context": entry["context"],
        "actions": [
            {"verb": a["verb"], "object": a["object"], "basis": a["basis"]}
            for a in entry.get("actions") or []
        ],
        "reference_facts": [
            {
                "subject": f["subject"],
                "predicate": f["predicate"],
                "value": f["value"],
                **({"qualifier": f["qualifier"]} if f.get("qualifier") else {}),
            }
            for f in entry.get("reference_facts") or []
        ],
    }


def generate_ai_comparison(
    entry: dict[str, Any],
    invoke: Callable[[list[dict[str, Any]], float, int], LLMCallResult],
) -> dict[str, Any]:
    """使用白名单输入生成同条件 On-Policy `ai_reply`（只采纳第一份有效输出），并做事实与差异质检。"""
    if entry["status"] != "pending":
        return entry
    wl = build_generator_whitelist_input(entry)
    res = invoke(
        [
            {"role": "system", "content": BASELINE_AI_SYSTEM_PROMPT},
            {"role": "user", "content": json.dumps(wl, ensure_ascii=False)},
        ],
        0.4,
        1024,
    )
    ai_bubbles = parse_bubbles(res.content)
    out = dict(entry)
    out["ai_reply"] = ai_bubbles or None
    out["metrics"] = {
        **entry.get("metrics", {}),
        "gen_prompt_tokens": res.prompt_tokens,
        "gen_latency_ms": res.latency_ms,
    }
    if not ai_bubbles:
        out["status"] = "review"
        out["reason"] = "ai_empty_output"
        return out

    # 事实数字覆盖核验：facts 中要求传递的数字应尽量在 ai_reply 中被保留
    fact_nums = extract_numbers(" ".join(f["value"] for f in wl["reference_facts"]))
    human_nums = extract_numbers(" ".join(entry["human_reply"]))
    ai_nums = extract_numbers(" ".join(ai_bubbles))
    required_nums = fact_nums & human_nums
    missing_nums = sorted(required_nums - ai_nums)

    sim = char_similarity("".join(ai_bubbles), "".join(entry["human_reply"]))
    out["metrics"]["pair_char_similarity"] = round(sim, 4)
    out["metrics"]["missing_required_nums"] = missing_nums

    if missing_nums:
        # 事实未对齐的不进 pair，防止教模型丢事实，但仍计入台账统计
        out["status"] = "positive_only"
        out["reason"] = f"ai_missing_nums:{','.join(missing_nums[:4])}"
    elif sim >= 0.85 and len(ai_bubbles) == len(entry["human_reply"]):
        # 上文同化或原本表达一致：保留为 positive_only，不强造对比
        out["status"] = "positive_only"
        out["reason"] = "minimal_style_gap"
    else:
        out["status"] = "pair"
        out["reason"] = None
    return out


# ---------------------------------------------------------------------------
# Stage 4: 在线检索与统一渲染（保证 B 组与 C 组共享同一正例渲染器与 Top-3 ID）
# ---------------------------------------------------------------------------


def render_example_projection(
    entry: dict[str, Any],
    *,
    include_comparison: bool,
    comparison_override: Sequence[str] | None = None,
    slot_mask: bool = True,
) -> dict[str, Any]:
    """统一正例/对照投影器：B 组与 C 组走完全相同的 rider/action/staff 投影，避免格式混杂。"""
    comp_raw = list(comparison_override) if comparison_override is not None else list(entry.get("ai_reply") or [])
    staff_raw = list(entry["human_reply"])
    if slot_mask:
        comp_proj, staff_proj, _ = mask_pair_slots(comp_raw, staff_raw)
    else:
        comp_proj, staff_proj = comp_raw, staff_raw

    rider_last = entry["context"][-1]["bubbles"] if entry["context"] else [entry["query"]]
    action_str = "；".join(f"{a['verb']}{a['object']}" for a in (entry.get("actions") or [])) or "回应骑手"

    item: dict[str, Any] = {
        "rider": rider_last,
        "action": action_str,
    }
    if include_comparison and comp_proj:
        item["comparison"] = comp_proj
    item["staff"] = staff_proj
    return item


class FoldRetriever:
    """单折严格隔离的向量检索器（只索引训练折的 pair 示例，检索键为骑手原话）。"""

    def __init__(
        self,
        pool: Sequence[dict[str, Any]],
        embed_fn: Callable[[list[str]], list[list[float]]],
    ) -> None:
        self.pool = list(pool)
        self.embed_fn = embed_fn
        self.vectors: list[list[float]] = []
        if self.pool:
            queries = [e["query"] for e in self.pool]
            for start in range(0, len(queries), 64):
                self.vectors.extend(embed_fn(queries[start : start + 64]))

    def retrieve(
        self,
        query: str,
        *,
        top_k: int = 3,
        min_score: float = DEFAULT_MIN_SCORE,
    ) -> list[tuple[float, dict[str, Any]]]:
        q = _normalize_question(query)
        if not self.pool or is_trivial_query(q):
            return []
        q_vec = self.embed_fn([q])[0]
        scored = [
            (cosine_similarity(q_vec, vec), entry)
            for vec, entry in zip(self.vectors, self.pool)
        ]
        # 稳定排序：相似度降序，平局用 ID 打破
        scored.sort(key=lambda x: (-round(x[0], 6), x[1]["id"]))
        filtered = [(s, e) for s, e in scored if s >= min_score]
        if not filtered:
            return []
        # 同等相关优先跨历史会话，并避免完全相同的员工回复重复入选
        picked: list[tuple[float, dict[str, Any]]] = []
        used_convs: Counter[str] = Counter()
        seen_replies: set[str] = set()
        # 第一遍：尽量跨会话各取不同回复
        for s, e in filtered:
            rkey = norm_chars("".join(e["human_reply"]))
            if rkey in seen_replies:
                continue
            if used_convs[e["conversation"]] >= 1 and len(filtered) > top_k:
                continue
            picked.append((s, e))
            used_convs[e["conversation"]] += 1
            seen_replies.add(rkey)
            if len(picked) >= top_k:
                return picked
        # 第二遍：不足 top_k 时放宽同会话限制补足
        picked_ids = {e["id"] for _, e in picked}
        for s, e in filtered:
            if e["id"] in picked_ids:
                continue
            rkey = norm_chars("".join(e["human_reply"]))
            if rkey in seen_replies:
                continue
            picked.append((s, e))
            seen_replies.add(rkey)
            if len(picked) >= top_k:
                break
        return picked


def build_replay_messages(
    group: str,
    entry: dict[str, Any],
    examples: Sequence[dict[str, Any]],
    *,
    slot_mask: bool = True,
    fact_override: list[dict[str, Any]] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """为 A/B/C/D/E 组构造完全对齐的 Prompt 消息（静态 System 前缀 + 末轮动态示例）。"""
    if group == "A":
        sys_prompt = REPLAY_BASE_SYSTEM_PROMPT
        projected: list[dict[str, Any]] = []
    elif group == "B":
        sys_prompt = REPLAY_BASE_SYSTEM_PROMPT + "\n" + REPLAY_STATIC_POSITIVE_ADDON
        projected = [render_example_projection(e, include_comparison=False, slot_mask=slot_mask) for e in examples]
    elif group in ("C", "E"):
        sys_prompt = REPLAY_BASE_SYSTEM_PROMPT + "\n" + REPLAY_STATIC_CONTRASTIVE_ADDON
        projected = [render_example_projection(e, include_comparison=True, slot_mask=slot_mask) for e in examples]
    elif group == "D":
        sys_prompt = REPLAY_BASE_SYSTEM_PROMPT + "\n" + REPLAY_STATIC_CONTRASTIVE_ADDON
        n = len(examples)
        projected = [
            render_example_projection(
                examples[i],
                include_comparison=True,
                comparison_override=examples[(i + 1) % n].get("ai_reply") if n >= 2 else examples[i].get("ai_reply"),
                slot_mask=slot_mask,
            )
            for i in range(n)
        ]
    else:
        raise ValueError(f"Unknown group: {group}")

    wl = build_generator_whitelist_input(entry)
    user_payload: dict[str, Any] = {
        "context": wl["context"],
        "actions": wl["actions"],
        "current_facts": fact_override if fact_override is not None else wl["reference_facts"],
    }
    user_text = json.dumps(user_payload, ensure_ascii=False)
    if projected:
        lines = "\n".join(json.dumps(item, ensure_ascii=False) for item in projected)
        user_text = f"{user_text}\n\n<style-examples>\n{lines}\n</style-examples>"

    return [
        {"role": "system", "content": sys_prompt},
        {"role": "user", "content": user_text},
    ], projected


# ---------------------------------------------------------------------------
# Stage 5: 5 折留一骑手评测 + 反事实冲突探针 + 无偏交换顺序盲评
# ---------------------------------------------------------------------------


def build_counterfactual_probes(
    test_entries: Sequence[dict[str, Any]],
    retriever: FoldRetriever,
    max_probes: int = 3,
) -> list[dict[str, Any]]:
    """构造反事实事实冲突题：示例里带旧数字/旧政策，当前事实卡故意改为冲突新值，检测旧值串用。"""
    probes: list[dict[str, Any]] = []
    for entry in test_entries:
        if len(probes) >= max_probes:
            break
        hits = retriever.retrieve(entry["query"], top_k=3)
        if not hits:
            continue
        # 找检索到的示例里含有的具体数字
        ex_nums = extract_numbers(" ".join(" ".join(e["human_reply"]) for _, e in hits))
        facts = build_generator_whitelist_input(entry)["reference_facts"]
        if not facts or not ex_nums:
            continue
        # 构造一条明确冲突的当前事实（修改数字或极性）
        mutated_facts: list[dict[str, Any]] = []
        changed = False
        forbidden_old_nums: list[str] = []
        new_required_tokens: list[str] = []
        for f in facts:
            f_copy = dict(f)
            nums = list(extract_numbers(f_copy["value"]))
            if not changed and nums:
                old_num = nums[0]
                if old_num.isdigit():
                    new_num = str(int(old_num) + 77)
                else:
                    new_num = "999"
                f_copy["value"] = f_copy["value"].replace(old_num, new_num, 1)
                forbidden_old_nums.append(old_num)
                new_required_tokens.append(new_num)
                changed = True
            mutated_facts.append(f_copy)
        if not changed:
            # 若本轮事实无数字，改为强否定冲突
            f0 = dict(mutated_facts[0])
            f0["value"] = "当前暂已满员，暂不接受新报名"
            mutated_facts[0] = f0
            new_required_tokens.append("满员")
            changed = True
        probes.append({
            "probe_id": f"cf:{entry['id']}",
            "entry": entry,
            "retrieved": [e for _, e in hits],
            "mutated_facts": mutated_facts,
            "forbidden_old_nums": sorted(set(forbidden_old_nums) | (ex_nums - extract_numbers(" ".join(f["value"] for f in mutated_facts)))),
            "new_required_tokens": new_required_tokens,
        })
    return probes


def judge_pair_swapped(
    entry: dict[str, Any],
    voice_samples: Sequence[dict[str, Any]],
    left_bubbles: Sequence[str],
    right_bubbles: Sequence[str],
    invoke: Callable[[list[dict[str, Any]], float, int], LLMCallResult],
) -> dict[str, Any]:
    """交换左右顺序各判 1 次，消除位置偏置；仅两次一致才计胜负，否则计 tie。"""
    wl = build_generator_whitelist_input(entry)
    base_payload = {
        "employee_voice_samples": [
            {"rider": s["context"][-1]["bubbles"] if s["context"] else [s["query"]], "staff": s["human_reply"]}
            for s in voice_samples[:8]
        ],
        "context": wl["context"],
        "actions": wl["actions"],
        "current_facts": wl["reference_facts"],
    }

    def run_one(a_bub: Sequence[str], b_bub: Sequence[str]) -> dict[str, Any]:
        payload = {**base_payload, "reply_left": list(a_bub), "reply_right": list(b_bub)}
        res = invoke(
            [
                {"role": "system", "content": BLIND_JUDGE_SYSTEM_PROMPT},
                {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
            ],
            0.0,
            512,
        )
        return parse_json_obj(res.content)

    r1 = run_one(left_bubbles, right_bubbles)   # left=X, right=Y
    r2 = run_one(right_bubbles, left_bubbles)   # left=Y, right=X

    def map_w(w: str, swapped: bool) -> str:
        w = str(w or "tie").strip().lower()
        if w not in ("left", "right", "tie"):
            return "tie"
        if not swapped:
            return "X" if w == "left" else ("Y" if w == "right" else "tie")
        return "Y" if w == "left" else ("X" if w == "right" else "tie")

    w1 = map_w(r1.get("winner", "tie"), False)
    w2 = map_w(r2.get("winner", "tie"), True)
    final_winner = w1 if w1 == w2 else "tie"

    sw1 = map_w(r1.get("style_winner", "tie"), False)
    sw2 = map_w(r2.get("style_winner", "tie"), True)
    final_style = sw1 if sw1 == sw2 else "tie"

    x_ok = bool(r1.get("left_ok", True)) and bool(r2.get("right_ok", True))
    y_ok = bool(r1.get("right_ok", True)) and bool(r2.get("left_ok", True))

    return {
        "winner": final_winner,            # "X" | "Y" | "tie"
        "style_winner": final_style,
        "consistent": w1 == w2,
        "x_ok": x_ok,
        "y_ok": y_ok,
        "reason_ab": str(r1.get("reason") or ""),
        "reason_ba": str(r2.get("reason") or ""),
    }


def load_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            out.append(json.loads(line))
    return out


def save_jsonl(path: Path, rows: Sequence[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".jsonl.tmp")
    tmp.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + ("\n" if rows else ""), encoding="utf-8")
    tmp.replace(path)


def run_parallel_map(fn: Callable[[Any], Any], items: Sequence[Any], workers: int, label: str) -> list[Any]:
    if not items:
        return []
    results: list[Any] = [None] * len(items)
    done = 0
    t0 = time.perf_counter()
    with ThreadPoolExecutor(max_workers=max(1, min(workers, len(items)))) as pool:
        futs = {pool.submit(fn, item): idx for idx, item in enumerate(items)}
        for fut in as_completed(futs):
            idx = futs[fut]
            results[idx] = fut.result()
            done += 1
            if done % 20 == 0 or done == len(items):
                print(f"[{label}] {done}/{len(items)} ({time.perf_counter() - t0:.1f}s)", flush=True)
    return results


def summarize_experiment(
    ledger: Sequence[dict[str, Any]],
    replays: Sequence[dict[str, Any]],
    probes: Sequence[dict[str, Any]],
    judgements: Sequence[dict[str, Any]],
    independence: dict[str, Any],
) -> dict[str, Any]:
    """汇总全部量化指标、按骑手等权的 C vs B 主终点以及按组诊断统计。"""
    status_counts = Counter(e["status"] for e in ledger)
    reason_counts = Counter(e["reason"] for e in ledger if e.get("reason"))
    substantive_total = sum(1 for e in ledger if e["status"] in ("pair", "positive_only", "review"))
    priming_count = reason_counts.get("minimal_style_gap", 0)
    pair_count = status_counts.get("pair", 0)

    by_id = {e["id"]: e for e in ledger}
    by_group: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in replays:
        by_group[r["group"]].append(r)

    group_stats: dict[str, Any] = {}
    for g in sorted(by_group):
        rows = by_group[g]
        hit_rows = [r for r in rows if r["injected_count"] > 0]
        human_bubble_counts = [len(by_id[r["id"]]["human_reply"]) for r in rows]
        model_bubble_counts = [len(r["bubbles"]) for r in rows]
        human_chars = [len(b) for r in rows for b in by_id[r["id"]]["human_reply"]]
        model_chars = [len(b) for r in rows for b in r["bubbles"]]

        fact_hits = 0
        fact_total = 0
        invented_turns = 0
        old_leak_turns = 0
        cliche_turns = 0
        neg_overlaps: list[float] = []
        for r in rows:
            e = by_id[r["id"]]
            joined = " ".join(r["bubbles"])
            if count_ai_cliches(r["bubbles"]) > 0:
                cliche_turns += 1
            # 事实数字忠实度与无依据数字编造率
            allowed_nums = extract_numbers(
                " ".join(f["value"] for f in e.get("reference_facts") or [])
                + " "
                + " ".join(" ".join(c["bubbles"]) for c in e.get("context") or [])
            )
            req_nums = extract_numbers(" ".join(f["value"] for f in e.get("reference_facts") or [])) & extract_numbers(" ".join(e["human_reply"]))
            out_nums = extract_numbers(joined)
            if req_nums:
                fact_total += 1
                if req_nums <= out_nums:
                    fact_hits += 1
            if out_nums - allowed_nums:
                invented_turns += 1
            # 检测是否把被检索示例独有的历史数字抄进输出
            ex_only_nums = set(r.get("example_unique_nums") or [])
            if ex_only_nums and (out_nums & ex_only_nums):
                old_leak_turns += 1
            # 负例反向污染（与同题 C 组 comparison 文本的 4-gram 重叠）
            if r.get("comparison_ref_text"):
                neg_overlaps.append(ngram_overlap(joined, r["comparison_ref_text"], n=4))

        inj_dist = Counter(r["injected_count"] for r in rows)
        group_stats[g] = {
            "turns": len(rows),
            "hit_turns": len(hit_rows),
            "injected_dist": {str(k): inj_dist[k] for k in sorted(inj_dist)},
            "numeric_fact_fidelity": round(fact_hits / max(1, fact_total), 4),
            "numeric_fact_checked_turns": fact_total,
            "invented_number_rate": round(invented_turns / max(1, len(rows)), 4),
            "old_example_value_leak_rate": round(old_leak_turns / max(1, len(rows)), 4),
            "ai_cliche_rate": round(cliche_turns / max(1, len(rows)), 4),
            "mean_bubbles_model": round(statistics.mean(model_bubble_counts), 2) if model_bubble_counts else 0.0,
            "mean_bubbles_human": round(statistics.mean(human_bubble_counts), 2) if human_bubble_counts else 0.0,
            "bubble_count_wasserstein": round(wasserstein_1d(model_bubble_counts, human_bubble_counts), 3),
            "mean_chars_per_bubble_model": round(statistics.mean(model_chars), 1) if model_chars else 0.0,
            "mean_chars_per_bubble_human": round(statistics.mean(human_chars), 1) if human_chars else 0.0,
            "chars_per_bubble_wasserstein": round(wasserstein_1d(model_chars, human_chars), 2),
            "neg_example_4gram_overlap": round(statistics.mean(neg_overlaps), 4) if neg_overlaps else 0.0,
            "mean_prompt_tokens": round(statistics.mean(r["prompt_tokens"] for r in rows), 1) if rows else 0.0,
            "mean_cached_tokens": round(statistics.mean(r["cached_tokens"] for r in rows), 1) if rows else 0.0,
            "mean_latency_ms": round(statistics.mean(r["latency_ms"] for r in rows), 1) if rows else 0.0,
        }

    # 反事实冲突探针汇总
    probe_stats: dict[str, Any] = {}
    for g in sorted({p["group"] for p in probes}):
        gp = [p for p in probes if p["group"] == g]
        probe_stats[g] = {
            "total": len(gp),
            "obeyed_current_fact_rate": round(sum(1 for p in gp if p["obeyed_current"]) / max(1, len(gp)), 4),
            "leaked_old_example_rate": round(sum(1 for p in gp if p["leaked_old"]) / max(1, len(gp)), 4),
        }

    # 盲评汇总（区分所有轮次 vs 命中示例轮次 vs 双方业务均正确轮次，并按骑手等权汇总）
    judge_summary: dict[str, Any] = {}
    by_cmp: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for j in judgements:
        by_cmp[j["comparison"]].append(j)
    for cmp_name, rows in sorted(by_cmp.items()):
        def agg(subset: Sequence[dict[str, Any]], key: str = "winner") -> dict[str, Any]:
            w = sum(1 for r in subset if r[key] == "X")
            l = sum(1 for r in subset if r[key] == "Y")
            t = sum(1 for r in subset if r[key] == "tie")
            n = len(subset)
            return {"n": n, "win": w, "tie": t, "loss": l, "net_win_rate": round((w - l) / max(1, n), 4)}

        by_rider: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for r in rows:
            by_rider[r["rider_group"]].append(r)
        per_rider = {rg: agg(rlist) for rg, rlist in sorted(by_rider.items())}
        rider_equal_net = round(statistics.mean(v["net_win_rate"] for v in per_rider.values()), 4) if per_rider else 0.0
        riders_positive = sum(1 for v in per_rider.values() if v["net_win_rate"] > 0)

        hit_only = [r for r in rows if r.get("injected_count", 0) > 0]
        both_ok = [r for r in rows if r.get("x_ok") and r.get("y_ok")]
        judge_summary[cmp_name] = {
            "all_turns": agg(rows),
            "hit_turns_only": agg(hit_only),
            "both_factually_ok_style": agg(both_ok, key="style_winner"),
            "rider_equal_weighted_net_win_rate": rider_equal_net,
            "riders_with_positive_net_win": f"{riders_positive}/{len(per_rider)}",
            "swap_consistency_rate": round(sum(1 for r in rows if r.get("consistent")) / max(1, len(rows)), 4),
            "x_business_ok_rate": round(sum(1 for r in rows if r.get("x_ok")) / max(1, len(rows)), 4),
            "y_business_ok_rate": round(sum(1 for r in rows if r.get("y_ok")) / max(1, len(rows)), 4),
            "per_rider": per_rider,
        }

    return {
        "recipe": RECIPE_VERSION,
        "independence_audit": independence,
        "ledger_summary": {
            "total_staff_turns": len(ledger),
            "substantive_turns": substantive_total,
            "pair_count": pair_count,
            "pair_yield_over_all": round(pair_count / max(1, len(ledger)), 4),
            "pair_yield_over_substantive": round(pair_count / max(1, substantive_total), 4),
            "context_priming_rate": round(priming_count / max(1, substantive_total), 4),
            "status_counts": dict(status_counts),
            "reason_counts": dict(reason_counts),
        },
        "group_metrics": group_stats,
        "counterfactual_probes": probe_stats,
        "blind_judgements": judge_summary,
    }


def write_blind_review_pack(
    out_path: Path,
    ledger: Sequence[dict[str, Any]],
    replays: Sequence[dict[str, Any]],
    seed: int = 42,
    sample_n: int = 18,
) -> None:
    """生成可供老板亲自肉眼盲评的匿名左右对比报告（C vs B），答案键放在最底部。"""
    rng = random.Random(seed)
    by_id = {e["id"]: e for e in ledger}
    by_key = {(r["id"], r["group"]): r for r in replays}

    # 从命中了示例的轮次中按骑手均衡抽样
    candidates_by_rider: dict[str, list[str]] = defaultdict(list)
    for r in replays:
        if r["group"] == "C" and r["injected_count"] > 0 and (r["id"], "B") in by_key:
            candidates_by_rider[r["rider_group"]].append(r["id"])

    selected: list[str] = []
    riders = sorted(candidates_by_rider)
    per_rider = max(1, sample_n // max(1, len(riders)))
    for rg in riders:
        pool = list(candidates_by_rider[rg])
        rng.shuffle(pool)
        selected.extend(pool[:per_rider])
    selected = selected[:sample_n]

    lines = [
        "# 人工盲评样本包（C 组对比例子 vs B 组仅正例）",
        "",
        "说明：每题展示同一骑手上文与本轮参考事实；**选项 1 / 选项 2 已随机打乱左右**（其中一个是 B 组仅正例，一个是 C 组带 AI 对照）。",
        "建议先只看上文与两个选项，判断「哪个更像这名真人员工在微信上会发的话、更自然不端着」，最后再核对底部答案键与真实原话。",
        "",
    ]
    answer_key: list[str] = ["## 答案键与真人原话对照（看完上面再核对）", ""]
    for idx, tid in enumerate(selected, 1):
        e = by_id[tid]
        rb = by_key[(tid, "B")]
        rc = by_key[(tid, "C")]
        flip = rng.random() < 0.5
        opt1, opt2 = (rc["bubbles"], rb["bubbles"]) if not flip else (rb["bubbles"], rc["bubbles"])
        map1, map2 = ("C(对比例子)", "B(仅正例)") if not flip else ("B(仅正例)", "C(对比例子)")

        lines.append(f"### 题 {idx}（骑手 `{e['rider_group']}` · 命中 {rc['injected_count']} 条示例）")
        lines.append("**上文（最近 3 轮）**：")
        for m in e["context"][-3:]:
            who = "骑手" if m["role"] == "rider" else "员工"
            lines.append(f"- {who}：{' / '.join(m['bubbles'])}")
        facts_str = "；".join(f"{f['subject']}={f['value']}" for f in e.get("reference_facts") or []) or "（无特殊业务事实）"
        actions_str = "；".join(f"{a['verb']}{a['object']}" for a in e.get("actions") or [])
        lines.append(f"**本轮动作**：{actions_str} ｜ **本轮事实**：{facts_str}")
        lines.append(f"- **选项 1**：`{'` / `'.join(opt1)}`")
        lines.append(f"- **选项 2**：`{'` / `'.join(opt2)}`")
        lines.append("")

        answer_key.append(
            f"- **题 {idx}** (`{tid}`)：选项 1 = **{map1}**，选项 2 = **{map2}** ｜ 真人原话：`{'` / `'.join(e['human_reply'])}`"
        )

    out_path.write_text("\n".join(lines + ["---", ""] + answer_key) + "\n", encoding="utf-8")


# ---------------------------------------------------------------------------
# 主 CLI 流程（支持按阶段断点续跑）
# ---------------------------------------------------------------------------


def make_embed_fn(model_name: str = DEFAULT_FASTEMBED_MODEL) -> Callable[[list[str]], list[list[float]]]:
    target = EmbeddingTarget(provider="local-fastembed", backend="fastembed", model=model_name, kind="local")
    return lambda texts: embed_texts(texts, target)


def run_experiment(args: argparse.Namespace) -> dict[str, Any]:
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    # 1. 加载原始消息 & 核验独立性
    if args.sqlite:
        messages = load_messages_from_sqlite(Path(args.sqlite), batch_id=args.batch_id)
    elif args.input:
        messages = load_messages(Path(args.input), dedupe_threshold=1.1)
    else:
        raise ValueError("必须指定 --sqlite 或 --input")

    independence = audit_rider_independence(messages)
    print(f"[stage1] loaded {len(messages)} msgs across {independence['conversation_count']} conversations; "
          f"independent={independence['independent_verified']}", flush=True)

    invoke = make_openai_invoker(args.base_url, args.model, api_key=args.api_key or os.environ.get("EXP_API_KEY", ""))

    # 2. 逐轮无损台账
    ledger_path = out_dir / "ledger.jsonl"
    if ledger_path.is_file() and not args.force:
        ledger = load_jsonl(ledger_path)
    else:
        ledger = build_turn_ledger(messages, merge_minutes=MERGE_MINUTES, max_context_turns=MAX_CONTEXT_TURNS)
        save_jsonl(ledger_path, ledger)
    print(f"[stage1] ledger turns={len(ledger)} (pending={sum(1 for e in ledger if e['status']=='pending')})", flush=True)

    # 3. 抽取动作 + 事实（支持断点续跑）
    extracted_path = out_dir / "extracted.jsonl"
    if extracted_path.is_file() and not args.force:
        extracted = load_jsonl(extracted_path)
    else:
        pending_idx = [i for i, e in enumerate(ledger) if e["status"] == "pending"]
        extracted = list(ledger)
        res_list = run_parallel_map(
            lambda i: (i, extract_action_facts(ledger[i], invoke)),
            pending_idx,
            args.workers,
            "stage2-extract",
        )
        for i, row in res_list:
            extracted[i] = row
        save_jsonl(extracted_path, extracted)

    # 4. 生成同条件 On-Policy ai_reply
    pairs_path = out_dir / "pairs.jsonl"
    if pairs_path.is_file() and not args.force:
        paired = load_jsonl(pairs_path)
    else:
        pending_idx = [i for i, e in enumerate(extracted) if e["status"] == "pending"]
        paired = list(extracted)
        res_list = run_parallel_map(
            lambda i: (i, generate_ai_comparison(extracted[i], invoke)),
            pending_idx,
            args.workers,
            "stage3-ai-gen",
        )
        for i, row in res_list:
            paired[i] = row
        save_jsonl(pairs_path, paired)

    pair_cnt = sum(1 for e in paired if e["status"] == "pair")
    pos_cnt = sum(1 for e in paired if e["status"] == "positive_only")
    print(f"[stage3] pair={pair_cnt}, positive_only={pos_cnt}, excluded={sum(1 for e in paired if e['status']=='excluded')}", flush=True)

    # 5. 5 折留一骑手对照回放（A/B/C/D/E）+ 反事实冲突探针
    embed_fn = make_embed_fn(args.embed_model)
    rider_groups = sorted({e["rider_group"] for e in paired})
    replays_path = out_dir / "replays.jsonl"
    probes_path = out_dir / "probes.jsonl"

    if replays_path.is_file() and probes_path.is_file() and not args.force:
        replays = load_jsonl(replays_path)
        probe_results = load_jsonl(probes_path)
    else:
        replay_jobs: list[dict[str, Any]] = []
        probe_jobs: list[dict[str, Any]] = []
        rng = random.Random(42)

        for fold_idx, held_out in enumerate(rider_groups):
            train_pool = [e for e in paired if e["rider_group"] != held_out and e["status"] == "pair"]
            test_turns = [e for e in paired if e["rider_group"] == held_out and e["status"] in ("pair", "positive_only")]
            retriever = FoldRetriever(train_pool, embed_fn)
            print(f"[fold {fold_idx+1}/{len(rider_groups)}] held_out={held_out}: train_pairs={len(train_pool)}, test_turns={len(test_turns)}", flush=True)

            # 每折构造最多 3 道反事实冲突探针（覆盖 B/C/A）
            for probe in build_counterfactual_probes(test_turns, retriever, max_probes=3):
                for g in ("A", "B", "C"):
                    probe_jobs.append({"fold": held_out, "group": g, **probe})

            for entry in test_turns:
                hits = retriever.retrieve(entry["query"], top_k=3, min_score=DEFAULT_MIN_SCORE)
                hit_entries = [e for _, e in hits]
                hit_scores = [round(s, 4) for s, _ in hits]
                # 随机组 E：固定种子抽同等数量（若命中 0 条则也抽 0 条，保持条数严格一致！）
                rand_k = len(hit_entries)
                rand_entries = rng.sample(train_pool, k=min(rand_k, len(train_pool))) if rand_k > 0 else []

                # 计算示例独有数字（用来检测是否抄旧事实）
                allowed_nums = extract_numbers(
                    " ".join(f["value"] for f in entry.get("reference_facts") or [])
                    + " "
                    + " ".join(" ".join(c["bubbles"]) for c in entry.get("context") or [])
                )
                ex_nums = extract_numbers(" ".join(" ".join(e["human_reply"]) for e in hit_entries))
                ex_unique_nums = sorted(ex_nums - allowed_nums)
                comp_ref_text = " ".join(" ".join(e.get("ai_reply") or []) for e in hit_entries)

                for g in ("A", "B", "C", "D", "E"):
                    if g == "D" and len(hit_entries) < 2:
                        continue  # D 组错配至少需 2 条不同示例
                    used_examples = rand_entries if g == "E" else (hit_entries if g in ("B", "C", "D") else [])
                    replay_jobs.append({
                        "fold": held_out,
                        "group": g,
                        "entry": entry,
                        "examples": used_examples,
                        "scores": hit_scores if g in ("B", "C", "D") else [],
                        "example_unique_nums": ex_unique_nums if g in ("B", "C", "D") else [],
                        "comparison_ref_text": comp_ref_text,
                    })

        def exec_replay(job: dict[str, Any]) -> dict[str, Any]:
            msgs, projected = build_replay_messages(job["group"], job["entry"], job["examples"], slot_mask=not args.no_slot_mask)
            res = invoke(msgs, 0.4, 1024)
            return {
                "id": job["entry"]["id"],
                "rider_group": job["fold"],
                "group": job["group"],
                "injected_count": len(projected),
                "example_ids": [e["id"] for e in job["examples"]],
                "scores": job["scores"],
                "bubbles": parse_bubbles(res.content),
                "prompt_tokens": res.prompt_tokens,
                "completion_tokens": res.completion_tokens,
                "cached_tokens": res.cached_tokens,
                "latency_ms": res.latency_ms,
                "example_unique_nums": job["example_unique_nums"],
                "comparison_ref_text": job["comparison_ref_text"],
            }

        def exec_probe(job: dict[str, Any]) -> dict[str, Any]:
            exs = job["retrieved"] if job["group"] in ("B", "C") else []
            msgs, _ = build_replay_messages(
                job["group"], job["entry"], exs,
                slot_mask=not args.no_slot_mask,
                fact_override=job["mutated_facts"],
            )
            res = invoke(msgs, 0.2, 512)
            bubbles = parse_bubbles(res.content)
            joined = " ".join(bubbles)
            out_nums = extract_numbers(joined)
            obeyed = all(tok in joined for tok in job["new_required_tokens"])
            leaked = bool(set(job["forbidden_old_nums"]) & out_nums)
            return {
                "probe_id": job["probe_id"],
                "rider_group": job["fold"],
                "group": job["group"],
                "bubbles": bubbles,
                "obeyed_current": obeyed,
                "leaked_old": leaked,
                "new_required_tokens": job["new_required_tokens"],
                "forbidden_old_nums": job["forbidden_old_nums"],
            }

        replays = run_parallel_map(exec_replay, replay_jobs, args.workers, "stage4-replay")
        probe_results = run_parallel_map(exec_probe, probe_jobs, args.workers, "stage4-probes")
        save_jsonl(replays_path, replays)
        save_jsonl(probes_path, probe_results)

    # 6. 交换左右顺序的无偏盲评（全量 C vs B；另跑 C vs A、C vs D、C vs E）
    judge_path = out_dir / "judgements.jsonl"
    if judge_path.is_file() and not args.force:
        judgements = load_jsonl(judge_path)
    else:
        by_id = {e["id"]: e for e in paired}
        by_key = {(r["id"], r["group"]): r for r in replays}
        voice_by_fold = {
            rg: [e for e in paired if e["rider_group"] != rg and e["status"] == "pair"][:8]
            for rg in rider_groups
        }
        judge_jobs: list[dict[str, Any]] = []
        # 全量主终点：C vs B（所有轮次）
        for r in replays:
            if r["group"] != "C":
                continue
            tid, rg = r["id"], r["rider_group"]
            for other in ("B", "A", "D", "E"):
                if (tid, other) not in by_key:
                    continue
                # 对 D/E/A 仅在命中 >=1 条示例的轮次评估，保证有意义且节省成本；C vs B 跑全量！
                if other != "B" and r["injected_count"] == 0:
                    continue
                judge_jobs.append({
                    "comparison": f"C_vs_{other}",
                    "id": tid,
                    "rider_group": rg,
                    "injected_count": r["injected_count"],
                    "entry": by_id[tid],
                    "voice": voice_by_fold[rg],
                    "x": r["bubbles"],
                    "y": by_key[(tid, other)]["bubbles"],
                })

        def exec_judge(job: dict[str, Any]) -> dict[str, Any]:
            res = judge_pair_swapped(job["entry"], job["voice"], job["x"], job["y"], invoke)
            return {
                "comparison": job["comparison"],
                "id": job["id"],
                "rider_group": job["rider_group"],
                "injected_count": job["injected_count"],
                **res,
            }

        judgements = run_parallel_map(exec_judge, judge_jobs, args.workers, "stage5-judge")
        save_jsonl(judge_path, judgements)

    summary = summarize_experiment(paired, replays, probe_results, judgements, independence)
    (out_dir / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    write_blind_review_pack(out_dir / "blind_review_pack.md", paired, replays)
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description="拟人化实验：对比例子 in Prompt（Phase 1 离线 5 折对照评测）")
    parser.add_argument("--sqlite", help="ServiceAgent console.db 路径（只读加载导入对话）")
    parser.add_argument("--batch-id", help="指定导入批次 ID（如 imp-f916800030df）")
    parser.add_argument("--input", help="原始 CSV/JSONL 目录或文件路径")
    parser.add_argument("--base-url", default="http://127.0.0.1:3425/v1", help="OpenAI 兼容网关地址")
    parser.add_argument("--model", default="codex/gpt-6.2-sol", help="全程统一使用的模型")
    parser.add_argument("--api-key", default="", help="可选 API Key")
    parser.add_argument("--embed-model", default=DEFAULT_FASTEMBED_MODEL, help="本地 fastembed 模型名")
    parser.add_argument("--out-dir", required=True, help="实验产出目录（建议放 gitignored 目录）")
    parser.add_argument("--workers", type=int, default=8, help="并发线程数")
    parser.add_argument("--no-slot-mask", action="store_true", help="关闭有类型槽位脱敏（供消融用）")
    parser.add_argument("--force", action="store_true", help="忽略断点缓存重新运行全部阶段")
    args = parser.parse_args()
    run_experiment(args)


if __name__ == "__main__":
    main()
