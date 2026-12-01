"""提议机制：专用提议模型配置 + 逐条归因与 G1–G8 门禁 + 跨客户合并 + 立即生效与单条撤回 + Boss Bot 告警。

核心原则：
1. 100% 全提议起步：运行 提议只读分析脱敏 sample，绝不自动改 persona.md / playbook.md / examples.jsonl / SKILL.md / wiki/*.md，也不新建版本。
2. 唯一源头 4 桶（feedback）：persona_style / playbook_rule / skill_sop / wiki_fact（严禁独立 tool_policy 桶）；
   加上独立栏目 example（示范样本 Examples → examples.jsonl）。
3. 接受即刻生效 + Git 式单条精准撤回（applied_patch）+ 墓碑去重（removed_rules.json + DB 签名）。
4. 涉钱敏感项（G6）与工具数据源异常（G8）绝不自动改涉钱数字或 .py 源码；wiki_fact / 工具异常自动通过 Boss Bot 向老板汇报。
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import threading
import time
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime
from pathlib import Path
from typing import Any, Callable

import yaml

from data.persona import (
    CLUE_RETENTION_DAYS,
    PROPOSAL_BEGIN,
    PROPOSAL_END,
    MAX_CLUES,
    MAX_PLAYBOOK_RULES,
    MAX_RULES_PER_PROPOSAL_RUN,
    STYLE_PROPOSAL_MIN_CONTACTS,
    STYLE_PROPOSAL_WINDOW_DAYS,
    apply_playbook_managed_block,
    extract_managed_rule_situations,
    extract_persona_speaking_bullets,
    extract_persona_speaking_section,
    normalize_rule_signature,
    revert_persona_speaking_bullets,
    update_persona_speaking_section,
)

from . import agent_loop, llm
from .agent_registry import RevisionConflict, Staff
from .contrastive_examples import (
    build_real_draft_contrastive_fields,
    enrich_human_example,
    is_trivial_staff_reply,
)
from .store import Store
from .workspace_files import sha
from .workspace import DOMAIN_SENSITIVE_KEYWORDS, Workspace, parse_doc, parse_wiki

log = logging.getLogger(__name__)

VALID_CATEGORIES = ("feedback", "example")
VALID_FEEDBACK_TARGETS = ("persona_style", "playbook_rule", "skill_sop", "wiki_fact")
VALID_TARGETS = (*VALID_FEEDBACK_TARGETS, "example")
VALID_PROPOSAL_STATUSES = ("open", "accepted", "reverted", "rejected", "stale")
VALID_REASON_CODES = (
    "style_nuance",
    "insufficient_evidence",
    "one_off_fact",
    "client_state",
    "contradictory",
    "other",
)
VALID_EVIDENCE_SOURCES = ("rejected", "chosen", "comment")

ATTRIBUTION_BATCH_SIZE = 8
MIN_CONFIDENCE = 0.7
SKILL_CREATE_WINDOW_DAYS = 30
SKILL_CREATE_MIN_CONTACTS = 2
DEFAULT_TEMPERATURE = 0.2

_SETTINGS_HEADER = (
    "# 提议提议模型配置（明文，不含 API key；密钥仍走 models.yaml + data/secrets.json）。\n"
)
_WS_RE = re.compile(r"\s+")
_REDACT_PLACEHOLDER_RE = re.compile(r"<(?:邮箱|链接|身份证|银行卡|手机号|电话|账号|地址|编号|姓名)>")
_LONG_DIGITS_RE = re.compile(r"\d{4,}")
_COMMITMENT_RE = re.compile(r"免费|免押|免收|全免|包吃|包住|报销|退款|赔付|返现|打折|减免|零元|(?<!\d)0元")
_MONEY_AMOUNT_RE = re.compile(r"[\d元块¥￥%折]")
_NUM_TOKEN_RE = re.compile(r"\d+(?:\.\d+)?")
_CJK_TOKEN_RE = re.compile(r"[\u4e00-\u9fff]{2,}")

_settings_lock = threading.RLock()
_apply_lock = threading.RLock()
_active_lock = threading.Lock()
_active_personas: set[str] = set()


class ProposalError(RuntimeError):
    """提议基础异常。"""


class ProposalNotFoundError(LookupError):
    """目标人格、运行记录、提议或告警不存在。"""


class ProposalValidationError(ValueError):
    """提议参数或配置不合法。"""


class ProposalBusyError(RuntimeError):
    """同一人格已有运行中的 提议任务。"""


class ProposalConflictError(RuntimeError):
    """提议状态冲突、文件基线已变化（stale）或撤回冲突。"""


class ProposalModelUnavailableError(RuntimeError):
    """未配置可用的 提议提议模型。"""


# ---- 提议专用模型配置（workspace/proposals.yaml；旧名 dreaming.yaml 仍可读） ----

class ProposalSettings:
    """提议模型配置（workspace/proposals.yaml），每次读盘、不含 API key。"""

    def __init__(self, root: str | Path, secrets: str | Path | None = None):
        self.root = Path(root)
        self.path = self.root / "proposals.yaml"
        legacy = self.root / "dreaming.yaml"
        if not self.path.is_file() and legacy.is_file():
            try:
                legacy.rename(self.path)
            except OSError:
                self.path = legacy
        self.secrets_file = Path(secrets) if secrets else llm.secrets_path()

    @staticmethod
    def _parse_temperature(raw: Any, *, default: float = DEFAULT_TEMPERATURE) -> float:
        if raw in (None, ""):
            return default
        if isinstance(raw, bool):
            raise ProposalValidationError("temperature 必须是数字")
        try:
            value = float(raw)
        except (TypeError, ValueError):
            raise ProposalValidationError("temperature 必须是数字") from None
        if not 0.0 <= value <= 2.0:
            raise ProposalValidationError("temperature 需在 0 到 2 之间")
        return round(value, 4)

    def read(self) -> dict[str, Any]:
        with _settings_lock:
            if not self.path.is_file():
                return {"provider": None, "model": None, "temperature": DEFAULT_TEMPERATURE}
            try:
                raw = yaml.safe_load(self.path.read_text(encoding="utf-8")) or {}
            except (OSError, yaml.YAMLError):
                return {"provider": None, "model": None, "temperature": DEFAULT_TEMPERATURE}
        if not isinstance(raw, dict):
            return {"provider": None, "model": None, "temperature": DEFAULT_TEMPERATURE}
        provider = str(raw.get("provider") or "").strip() or None
        model = str(raw.get("model") or "").strip() or None
        try:
            temp = self._parse_temperature(raw.get("temperature"), default=DEFAULT_TEMPERATURE)
        except ProposalValidationError:
            temp = DEFAULT_TEMPERATURE
        return {"provider": provider, "model": model, "temperature": temp}

    def resolve(
        self,
        models: llm.Models | None = None,
        *,
        provider_override: str | None = None,
        model_override: str | None = None,
        temperature_override: float | None = None,
    ) -> tuple[dict[str, Any], llm.Target]:
        cfg = self.read()
        provider = (str(provider_override).strip() or None) if provider_override is not None else cfg["provider"]
        model = (str(model_override).strip() or None) if model_override is not None else cfg["model"]
        temp = (
            self._parse_temperature(temperature_override, default=cfg["temperature"])
            if temperature_override is not None
            else cfg["temperature"]
        )
        registry = models or llm.Models(self.root, self.secrets_file)
        target = registry.target(provider, model, temperature=temp)
        return {"provider": provider, "model": model, "temperature": temp}, target

    def public(self, models: llm.Models | None = None) -> dict[str, Any]:
        cfg, target = self.resolve(models)
        return {
            "provider": cfg["provider"],
            "model": cfg["model"],
            "temperature": cfg["temperature"],
            "effective": {
                "provider": target.provider,
                "model": target.model or None,
                "usable": target.usable,
            },
        }

    def update(self, fields: dict[str, Any], models: llm.Models | None = None) -> dict[str, Any]:
        if not isinstance(fields, dict):
            raise ProposalValidationError("配置体必须是对象")
        registry = models or llm.Models(self.root, self.secrets_file)
        cur = self.read()

        provider = cur["provider"]
        if "provider" in fields:
            raw_provider = fields.get("provider")
            provider = str(raw_provider or "").strip() or None
            if provider is not None and registry.get(provider) is None:
                raise ProposalValidationError(f"模型服务不存在：{provider}")

        model = cur["model"]
        if "model" in fields:
            model = str(fields.get("model") or "").strip() or None

        temp = cur["temperature"]
        if "temperature" in fields:
            temp = self._parse_temperature(fields.get("temperature"), default=DEFAULT_TEMPERATURE)

        data = {"provider": provider, "model": model, "temperature": temp}
        with _settings_lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            body = yaml.safe_dump(data, allow_unicode=True, sort_keys=False)
            tmp = self.path.with_suffix(".yaml.tmp")
            tmp.write_text(_SETTINGS_HEADER + body, encoding="utf-8")
            tmp.replace(self.path)
        return self.public(registry)


# ---- 内部基础工具 ----

def _compact_ws(text: str) -> str:
    return _WS_RE.sub("", str(text or ""))


def _text_sha(text: str) -> str:
    return hashlib.sha256((text or "").encode("utf-8")).hexdigest()[:16]


def _contact_hash(contact_id: str) -> str:
    return hashlib.sha256(str(contact_id or "").encode("utf-8")).hexdigest()[:12]


def _atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        tmp.write_text(text, encoding="utf-8")
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def _safe_wiki_path(ws: Workspace, rel_path: str, *, allow_jobs: bool = False, allow_private: bool = False) -> tuple[str, Path]:
    rel = str(rel_path or "").strip().replace("\\", "/").lstrip("/").removeprefix("wiki/")
    try:
        path = ws.wiki_path(rel, write=True, allow_jobs=allow_jobs)
    except ValueError as exc:
        raise ProposalValidationError(str(exc)) from None
    if not allow_private and path.is_file() and parse_wiki(path, actor="agent", metadata_only=True) is None:
        raise ProposalValidationError("文档不存在")
    return rel, path


def _check_sensitive(*values: Any, domain: dict[str, Any] | None = None, general: bool = False) -> bool:
    chunks: list[str] = []

    def _collect(v: Any) -> None:
        if isinstance(v, str) and v.strip():
            chunks.append(v)
        elif isinstance(v, dict):
            for item in v.values():
                _collect(item)
        elif isinstance(v, (list, tuple)):
            for item in v:
                _collect(item)

    for v in values:
        _collect(v)
    joined = "\n".join(chunks)
    keywords = (*DOMAIN_SENSITIVE_KEYWORDS, *(domain or {}).get("sensitive_keywords", []))
    has_keyword = any(word in joined for word in keywords) or (
        general and bool(re.search("价格|收费|报价|退款|折扣|赔付|费用", joined))
    )
    return bool(_COMMITMENT_RE.search(joined) or (_MONEY_AMOUNT_RE.search(joined) and has_keyword))


def _has_redaction_placeholder(*texts: str) -> bool:
    return any(_REDACT_PLACEHOLDER_RE.search(str(t or "")) for t in texts)


def _has_long_digits(*texts: str) -> bool:
    return any(_LONG_DIGITS_RE.search(str(t or "")) for t in texts)


def _parse_llm_json(raw: Any) -> dict[str, Any]:
    """健壮解析提议模型返回的 JSON（兼容 dict/list/Markdown fenced JSON/带前后解释文本）。"""
    if isinstance(raw, dict):
        if "items" in raw and isinstance(raw["items"], list):
            return raw
        if "content" in raw:
            return _parse_llm_json(raw.get("content"))
        return raw
    if isinstance(raw, list):
        return {"items": raw}
    text = str(raw or "").strip()
    if not text:
        return {"items": []}

    # 尝试提取 ```json ... ``` 或 ``` ... ```
    fence = re.search(r"```(?:json)?\s*([\s\S]*?)```", text, re.I)
    candidates = [fence.group(1).strip()] if fence else []
    candidates.append(text)

    for cand in candidates:
        try:
            parsed = json.loads(cand)
            if isinstance(parsed, dict):
                return parsed
            if isinstance(parsed, list):
                return {"items": parsed}
        except ValueError:
            pass

    # 从文本中扫描最外层 JSON 对象或数组
    decoder = json.JSONDecoder()
    for idx, ch in enumerate(text):
        if ch not in "{[":
            continue
        try:
            parsed, _ = decoder.raw_decode(text[idx:])
            if isinstance(parsed, dict):
                return parsed
            if isinstance(parsed, list):
                return {"items": parsed}
        except ValueError:
            continue
    return {"items": []}


def _parse_iso_day(value: str) -> date | None:
    try:
        return date.fromisoformat(str(value or "")[:10])
    except ValueError:
        return None


def _annotation_seen_at(ann: dict[str, Any], *, now_ts: float, now_override: bool, real_now: float) -> float:
    ann_ts = float(ann.get("updated_at") or ann.get("created_at") or now_ts)
    if now_override and abs(real_now - ann_ts) < 300.0:
        return now_ts
    return ann_ts


# ---- Stage 1：逐条归因 Prompt 与 G1–G8 确定性门禁 ----

ATTRIBUTION_SYSTEM_PROMPT = """你是客服标注归因分析专家（提议机制第一阶段）。
请逐条分析经过脱敏的客服标注快照，并输出严格 JSON。
说明：`source="draft_edit"` 为人机交互模式发前实时审批/改稿/拒稿重试沉淀，`source="selection"` 或 `"message"` 为人机交互模式历史消息复盘标注，两者均为同等效力的人工监督信号；均附带 `tool_trace`（含只读查询结果与暂存写操作）以及人工对工具调用的拒绝/标错明细 `tool_feedback`（原因同时已汇总至 `comment` 供逐字引用）。

核心铁律：
1. **默认答案是 `unattributable`**！只有当你能从 `rejected / chosen / comment` 中逐字引用证据，指出一个可观察、可复现、与具体{customer_label}无关的 AI 错误行为时，才判为 `attributed`。
2. 仅涉及语感、语气词、措辞润色或语序微调且没有批注说明可复用规律的，一律判为 `unattributable`（`reason_code="style_nuance"`），绝不强行编造规则。
3. 严禁输出 `tool_policy` 或任何规定以外的 target！唯一允许的 4 个目标桶为：
   - `persona_style`：可复现的表达习惯 / 说话规律（归入 persona.md 的「## 说话规律」）。payload: `{"habit": "...", "replace_old": "可选，需替换的旧条目原文"}`
   - `playbook_rule`：业务处理打法与场景级工具用法（例如“查询库存后再确认交付”）（归入 playbook.md 托管块）。payload: `{"situation": "客户情境", "action": "具体处理步骤或工具用法"}`
   - `skill_sop`：多步业务 SOP 修改或新建（归入 workspace/skills/<id>/SKILL.md）。payload: `{"skill_id": "...", "action": "update|create", "before_text": "可选待替换原文片段", "after_text": "修改后的片段或正文", "name": "新建时必填", "description": "新建时选填", "tools": []}`
   - `wiki_fact`：知识库过时事实修订，或工具返回错误数据告警（归入 workspace/wiki/*.md 或工具数据源告警，绝不修改源码）。
     - 若是 Wiki 过时事实：payload: `{"wiki_path": "相对 wiki/ 的 .md 路径", "stale_quote": "文档中原文片段", "correction": "修订后表述", "data_source_issue": false}`
     - 若 tool_trace / tool_feedback 显示错误事实来自工具返回：payload: `{"data_source_issue": true, "tool_name": "工具名", "stale_quote": "错误数据片段", "correction": "实际正确信息（如有）"}`
4. `evidence` 中的每一条 `quote` 必须逐字出自对应字段（`rejected` / `chosen` / `comment`），禁止改写或臆造。
5. `situation / habit / action` 不得包含脱敏占位符（如 `<手机号>`、`<姓名>`）或 ≥4 位数字串。
6. 一条提议只含一件事：每个 item 只写一个 target、一条说话规律 / 一条规则 / 一处 SOP 修改。同一条标注里若有多个互相独立、都有证据支撑的问题，就输出多个 item（共用同一个 `annotation_id`），不要把几件事塞进一个 item；没有可归因的问题时只输出一个 `unattributable` item。

输出严格 JSON（不要附加解释文字）：
{
  "items": [
    {
      "annotation_id": 1,
      "verdict": "attributed | unattributable",
      "reason_code": "style_nuance | insufficient_evidence | one_off_fact | client_state | contradictory | other | null",
      "confidence": 0.85,
      "observed_error": "简洁描述可观察的错误行为",
      "evidence": [{"from": "rejected | chosen | comment", "quote": "逐字引用子串"}],
      "target": "persona_style | playbook_rule | skill_sop | wiki_fact | null",
      "explicit": false,
      "payload": {}
    }
  ]
}"""


def _domain_prompt(prompt: str, domain: dict[str, Any] | None) -> str:
    domain = domain or {}
    return prompt.replace("{customer_label}", domain.get("customer_label", "客户")).replace(
        "{staff_label}", domain.get("staff_label", "员工"),
    )


def _build_attribution_messages(
    batch: list[dict[str, Any]],
    *,
    persona_speaking_bullets: list[str],
    playbook_rules: list[dict[str, Any]],
    skills: list[dict[str, Any]],
    wiki_paths: list[str],
    domain: dict[str, Any] | None = None,
    general: bool = False,
) -> list[dict[str, str]]:
    inventory = {
        "existing_speaking_habits": persona_speaking_bullets[:20],
        "existing_playbook_rules": [
            {"situation": r.get("situation"), "action": r.get("action")}
            for r in playbook_rules[:MAX_PLAYBOOK_RULES]
        ],
        "available_skills": [
            {"id": s["id"], "name": s["name"], "description": s.get("description", "")}
            for s in skills
        ],
        "available_wiki_paths": wiki_paths[:60],
    }
    annotations_payload = []
    for ann in batch:
        sample = ann.get("sample") or {}
        annotations_payload.append({
            "annotation_id": ann["id"],
            "source": ann.get("source"),
            "context": (sample.get("context") or [])[-6:],
            "rejected": sample.get("rejected") or "",
            "chosen": sample.get("chosen"),
            "comment": sample.get("comment") or "",
            "edit_ratio": float(sample.get("edit_ratio") or 0.0),
            "tool_trace": sample.get("tool_trace") or [],
            "tool_feedback": sample.get("tool_feedback") or [],
        })
    user_content = json.dumps(
        {"workspace_inventory": inventory, "annotations": annotations_payload},
        ensure_ascii=False,
        indent=2,
    )
    return [
        {"role": "system", "content": (_domain_prompt(ATTRIBUTION_SYSTEM_PROMPT, domain).replace("推荐岗位前先查名额", "说明服务前先核实政策") if general else _domain_prompt(ATTRIBUTION_SYSTEM_PROMPT, domain))},
        {"role": "user", "content": user_content},
    ]


HUMAN_REPLY_LABEL_SYSTEM_PROMPT = """下面是{staff_label}**亲自打字发出**的回复，每条附带发出前的对话上下文。
逐条判断是否值得收进示范库：有代表性、答到点上、语气自然、像真人{staff_label}说话的才收；
单纯寒暄、只有“好的/收到”、内容空泛或和已有示范重复的不收。
收的话再标两项：
- situation：只看最后一条{customer_label}发言，概括他的意图（一句话）；
- action：一句话概括这条回复针对这句发言的回应动作（如“先要定位再答”“确认需求后约定下一步”），不复述具体数字和政策内容。
输出严格 JSON：{"items": [{"annotation_id": 1, "keep": true, "situation": "...", "action": "..."}]}"""


def _is_human_reply(ann: dict[str, Any]) -> bool:
    """人工亲自发出的回复：没有 AI 草稿可比，不做错误归因，直接作为示范候选。"""
    return ann.get("source") == "human_reply" or bool((ann.get("sample") or {}).get("human_written"))


def _label_human_replies(
    anns: list[dict[str, Any]],
    invoke: Callable[[list[dict[str, str]]], Any] | None,
    domain: dict[str, Any] | None = None,
) -> dict[int, dict[str, Any]]:
    """让模型挑出值得收进示范库的人工回复，并标注 situation / action；模型失败时跳过该批样本。"""
    out: dict[int, dict[str, Any]] = {}
    for ann in anns:
        ctx = (ann.get("sample") or {}).get("context") or []
        last_user = next((str(m.get("content") or "") for m in reversed(ctx) if m.get("role") == "user"), "")
        out[int(ann["id"])] = {"keep": False, "situation": last_user.replace("<sep>", " ")[:40], "action": ""}
    if invoke is None or not anns:
        return out
    for i in range(0, len(anns), ATTRIBUTION_BATCH_SIZE):
        batch = anns[i : i + ATTRIBUTION_BATCH_SIZE]
        payload = [
            {
                "annotation_id": a["id"],
                "context": ((a.get("sample") or {}).get("context") or [])[-6:],
                "reply": str((a.get("sample") or {}).get("chosen") or ""),
            }
            for a in batch
        ]
        try:
            parsed = _parse_llm_json(invoke([
                {"role": "system", "content": _domain_prompt(HUMAN_REPLY_LABEL_SYSTEM_PROMPT, domain)},
                {"role": "user", "content": json.dumps({"replies": payload}, ensure_ascii=False, indent=1)},
            ]))
        except Exception:
            log.warning("人工回复标注失败，跳过该批样本", exc_info=True)
            continue
        for item in parsed.get("items") or []:
            try:
                aid = int(item.get("annotation_id"))
            except (TypeError, ValueError):
                continue
            if aid not in out:
                continue
            sit = str(item.get("situation") or "").strip().rstrip("。.") or out[aid]["situation"]
            out[aid] = {
                "keep": bool(item.get("keep")),
                "situation": sit[:60],
                "action": str(item.get("action") or "").strip().rstrip("。.")[:80],
            }
    return out


SEMANTIC_MERGE_SYSTEM_PROMPT = """你负责给「提议」去重。下面列出本轮新归纳出的候选（N*），以及已有的说话规律（H*）、已有规则（R*）、
还在待审的提议（O*）、尚未达到门槛的线索（C*）、之前被拒绝或撤回过的提议（X*）。
找出**意思相同**的条目：措辞不同但指的是同一个做法、同一条规律，就算相同；只是话题相近、做法不同的不算。
只能把同一类型的条目放在一起（说话规律只和说话规律比，业务规则只和业务规则比）。
输出严格 JSON：{"same": [["N0", "R2"], ["N1", "N3", "X0"]]}，每组至少两个 id，每个 id 最多出现一次；没有相同的就输出 {"same": []}。"""


def _semantic_merge(
    pairs: list[tuple[dict[str, Any], dict[str, Any]]],
    *,
    speaking_bullets: list[str],
    rules: list[dict[str, Any]],
    open_proposals: list[dict[str, Any]],
    rejected_proposals: list[dict[str, Any]],
    clues: list[dict[str, Any]],
    invoke: Callable[[list[dict[str, str]]], Any],
) -> None:
    """让模型找出语义相同的提议，把同义候选的文字统一成同一条，后续按签名分组时自然合并计数。

    - 和已有规律/规则同义 → 改写成已有文字，后面判为「已覆盖」；
    - 和待审提议或线索同义 → 改写成它们的文字，并入同一提议或累计客户数；
    - 和被拒绝/撤回过的提议同义 → 不拦截，照常提议并标记 previously_rejected。
    只处理 persona_style 与 playbook_rule；模型失败时保持原样（仍有精确去重兜底）。
    """
    kinds = {"persona_style": "说话规律", "playbook_rule": "业务规则"}

    def _text(target: str, p: dict[str, Any]) -> str:
        if target == "persona_style":
            return str(p.get("habit") or "")
        return f"遇到「{p.get('situation') or ''}」：{p.get('action') or ''}"

    entries: dict[str, dict[str, Any]] = {}
    cand_ids: list[str] = []
    for i, (_, attr) in enumerate(pairs):
        if attr.get("target") in kinds:
            eid = f"N{i}"
            entries[eid] = {"target": attr["target"], "payload": attr["payload"], "attr": attr}
            cand_ids.append(eid)
    if not cand_ids:
        return
    for i, b in enumerate(speaking_bullets):
        entries[f"H{i}"] = {"target": "persona_style", "payload": {"habit": b}}
    for i, r in enumerate(rules):
        if r.get("situation"):
            entries[f"R{i}"] = {"target": "playbook_rule", "payload": {"situation": r.get("situation"), "action": r.get("action")}}
    for prefix, props in (("O", open_proposals), ("X", rejected_proposals)):
        for prop in props:
            if prop.get("target") in kinds:
                entries[f"{prefix}{prop['id']}"] = {
                    "target": prop["target"], "payload": prop.get("payload") or {}, "proposal_id": prop["id"],
                }
    for i, c in enumerate(clues):
        if c.get("target") in kinds:
            entries[f"C{i}"] = {"target": c["target"], "payload": c}
    if len(entries) < 2:
        return

    listing = {
        eid: {"类型": kinds[e["target"]], "内容": _text(e["target"], e["payload"])}
        for eid, e in entries.items()
    }
    try:
        parsed = _parse_llm_json(invoke([
            {"role": "system", "content": SEMANTIC_MERGE_SYSTEM_PROMPT},
            {"role": "user", "content": json.dumps(listing, ensure_ascii=False, indent=1)},
        ]))
    except Exception:
        log.warning("提议语义去重失败，退回精确去重", exc_info=True)
        return

    used: set[str] = set()
    for group in parsed.get("same") or []:
        if not isinstance(group, list):
            continue
        ids = [g for g in dict.fromkeys(str(x) for x in group) if g in entries and g not in used]
        cands = [g for g in ids if g.startswith("N")]
        if not cands:
            continue
        target = entries[cands[0]]["target"]
        ids = [g for g in ids if entries[g]["target"] == target]  # 不同类型不合并
        cands = [g for g in ids if g.startswith("N")]
        if len(ids) < 2:
            continue
        used.update(ids)
        rejected = [entries[g]["proposal_id"] for g in ids if g.startswith("X")]
        # 统一用哪条文字：已有 > 待审 > 线索 > 本轮第一条（被拒绝过的不沿用其文字）
        canon = next((g for pre in ("H", "R", "O", "C", "N") for g in ids if g.startswith(pre)), cands[0])
        cp = entries[canon]["payload"]
        for g in cands:
            attr = entries[g]["attr"]
            if g != canon:
                if target == "persona_style":
                    attr["payload"] = {**attr["payload"], "habit": str(cp.get("habit") or attr["payload"]["habit"])}
                else:
                    new_p = {**attr["payload"], "situation": str(cp.get("situation") or attr["payload"]["situation"])}
                    if canon[0] in ("H", "R", "O", "C"):  # 并入已有条目时连同做法一起统一
                        new_p["action"] = str(cp.get("action") or attr["payload"]["action"])
                    attr["payload"] = new_p
                attr["merged_with"] = canon
            if rejected:
                attr["previously_rejected"] = sorted(set(attr.get("previously_rejected") or []) | set(rejected))



def _detect_tool_data_source_issue(
    sample: dict[str, Any],
    payload: dict[str, Any],
    observed_error: str,
    evidence: list[dict[str, str]],
    ws: Workspace,
) -> tuple[bool, str | None, str | None]:
    """G8：检测错误事实是否源自非暂存的实际执行工具返回（优先对照根草稿 d1 的 root_tool_trace，防止幻觉编造工具名）。"""
    raw_trace = (
        sample.get("root_tool_trace")
        if "root_tool_trace" in sample
        else sample.get("tool_trace")
    )
    tool_trace = [
        ev for ev in (raw_trace or [])
        if isinstance(ev, dict) and not ev.get("staged")
    ]
    feedback_tool_names = {
        str(tf.get("tool_name") or "").strip()
        for tf in (sample.get("tool_feedback") or [])
        if isinstance(tf, dict) and str(tf.get("tool_name") or "").strip()
    }
    trace_tool_names = {
        str(ev.get("name") or "").strip()
        for ev in tool_trace
        if str(ev.get("name") or "").strip()
    }
    known_tool_names = trace_tool_names | feedback_tool_names

    stale_quote = str(payload.get("stale_quote") or "").strip()
    correction = str(payload.get("correction") or payload.get("after_text") or "").strip()
    rejected = str(sample.get("rejected") or "")
    chosen = str(sample.get("chosen") or "")

    # 情形 1：LLM 显式标记 data_source_issue=True（必须真实匹配非暂存 tool_trace 或 tool_feedback 中出现过的工具名）
    if payload.get("data_source_issue") is True:
        tool_name = str(payload.get("tool_name") or "").strip()
        if not tool_name:
            non_wiki = [ev for ev in tool_trace if str(ev.get("name") or "") not in ("search_wiki", "read_skill")]
            pick = non_wiki[0] if non_wiki else (tool_trace[0] if tool_trace else None)
            tool_name = str(pick.get("name") or "").strip() if pick else ""
        if not tool_name or tool_name not in known_tool_names:
            return False, None, None
        matched_ev = next((ev for ev in tool_trace if str(ev.get("name") or "") == tool_name), None)
        excerpt = ""
        if matched_ev is not None:
            excerpt = json.dumps(matched_ev.get("result"), ensure_ascii=False, default=str)[:300]
        return True, tool_name, excerpt

    if not tool_trace:
        return False, None, None

    # 判断 wiki_path 里是否真的存在 stale_quote
    wiki_has_quote = False
    wiki_path_raw = str(payload.get("wiki_path") or "").strip()
    if wiki_path_raw and stale_quote:
        try:
            _, wp = _safe_wiki_path(ws, wiki_path_raw)
            if wp.is_file():
                wiki_text = wp.read_text(encoding="utf-8")
                wiki_has_quote = stale_quote in wiki_text or _compact_ws(stale_quote) in _compact_ws(wiki_text)
        except ProposalValidationError:
            wiki_has_quote = False

    # 收集错误事实中的“差异数字”与关键词（出现在 stale_quote/rejected 但不在 correction/chosen）
    chosen_nums = set(_NUM_TOKEN_RE.findall(correction or chosen))
    wrong_nums = set(_NUM_TOKEN_RE.findall(stale_quote or rejected)) - chosen_nums
    rejected_quotes = [str(ev.get("quote") or "").strip() for ev in evidence if ev.get("from") == "rejected"]
    entity_tokens = set(_CJK_TOKEN_RE.findall(stale_quote + " " + rejected))

    for ev in tool_trace:
        tname = str(ev.get("name") or "").strip()
        if not tname:
            continue
        is_wiki_tool = tname in ("search_wiki", "read_skill")
        if is_wiki_tool and ev.get("ok", True):
            continue
        res_str = json.dumps(ev.get("result"), ensure_ascii=False, default=str)
        args_str = json.dumps(ev.get("arguments") or {}, ensure_ascii=False, default=str)
        compact_res = _compact_ws(res_str)
        combined_tool_str = res_str + " " + args_str

        # 命中条件 A：工具调用失败（ok=False）且本条归因为事实错误
        if ev.get("ok") is False:
            return True, tname, res_str[:300]

        # 命中条件 B：stale_quote 或 rejected 引用逐字命中非 wiki 工具返回
        if len(_compact_ws(stale_quote)) >= 2 and _compact_ws(stale_quote) in compact_res:
            return True, tname, res_str[:300]
        if any(len(_compact_ws(q)) >= 3 and _compact_ws(q) in compact_res for q in rejected_quotes):
            return True, tname, res_str[:300]

        # 命中条件 C：错误数字出现在工具返回里，且 wiki 未命中 stale_quote（或同实体词也在工具入参/结果中）
        if wrong_nums and any(num in res_str for num in wrong_nums):
            if (not wiki_has_quote) or any(tok in combined_tool_str for tok in entity_tokens):
                return True, tname, res_str[:300]

        # 命中条件 D：observed_error / payload 明确提到该工具名且非 wiki_has_quote
        if not wiki_has_quote and tname in (observed_error + " " + str(payload.get("tool_name") or "")):
            return True, tname, res_str[:300]

    return False, None, None


def _demote(
    ann_id: int,
    *,
    reason_code: str,
    gate_failed: str,
    confidence: float,
    observed_error: str,
    evidence: list[dict[str, str]],
    explicit: bool = False,
    payload: dict[str, Any] | None = None,
    gate_note: str | None = None,
) -> dict[str, Any]:
    return {
        "annotation_id": ann_id,
        "verdict": "unattributable",
        "target": None,
        "reason_code": reason_code if reason_code in VALID_REASON_CODES else "other",
        "confidence": confidence,
        "observed_error": observed_error,
        "evidence": evidence,
        "explicit": bool(explicit),
        "payload": payload if isinstance(payload, dict) else {},
        "gate_failed": gate_failed,
        "gate_note": gate_note,
        "sensitive": False,
        "data_source_issue": False,
    }


def _apply_gates(raw_item: dict[str, Any] | None, ann: dict[str, Any], ws: Workspace) -> dict[str, Any]:
    """服务端确定性门禁 G1–G8：任一阻断性门禁不通过即改判 unattributable。"""
    ann_id = int(ann["id"])
    sample = ann.get("sample") or {}

    if not isinstance(raw_item, dict):
        return _demote(
            ann_id,
            reason_code="insufficient_evidence",
            gate_failed="G1:missing_item",
            confidence=0.0,
            observed_error="",
            evidence=[],
        )

    verdict = str(raw_item.get("verdict") or "unattributable").strip().lower()
    raw_conf = raw_item.get("confidence", 0.0)
    if isinstance(raw_conf, bool):
        conf = -1.0
    else:
        try:
            conf = float(raw_conf)
        except (TypeError, ValueError):
            conf = -1.0

    observed_error = str(raw_item.get("observed_error") or "").strip()
    raw_reason = str(raw_item.get("reason_code") or "").strip()
    explicit = bool(raw_item.get("explicit", False))
    raw_evidence = raw_item.get("evidence")
    evidence: list[dict[str, str]] = []
    if isinstance(raw_evidence, list):
        for ev in raw_evidence:
            if isinstance(ev, dict):
                evidence.append({
                    "from": str(ev.get("from") or "").strip(),
                    "quote": str(ev.get("quote") or "").strip(),
                })

    if verdict != "attributed":
        return {
            "annotation_id": ann_id,
            "verdict": "unattributable",
            "target": None,
            "reason_code": raw_reason if raw_reason in VALID_REASON_CODES else "other",
            "confidence": max(0.0, min(1.0, conf)) if conf >= 0 else 0.0,
            "observed_error": observed_error,
            "evidence": evidence,
            "explicit": explicit,
            "payload": raw_item.get("payload") if isinstance(raw_item.get("payload"), dict) else {},
            "gate_failed": None,
            "gate_note": None,
            "sensitive": False,
            "data_source_issue": False,
        }

    # ---- G1：schema 合法性 + 严格 4 桶（严禁 tool_policy）+ payload 匹配 ----
    target = str(raw_item.get("target") or "").strip()
    payload = raw_item.get("payload")
    if target not in VALID_FEEDBACK_TARGETS:
        return _demote(
            ann_id,
            reason_code="other",
            gate_failed=f"G1:invalid_target:{target or 'empty'}",
            confidence=max(0.0, min(1.0, conf)) if conf >= 0 else 0.0,
            observed_error=observed_error,
            evidence=evidence,
            explicit=explicit,
        )
    if not isinstance(payload, dict):
        return _demote(
            ann_id,
            reason_code="other",
            gate_failed="G1:invalid_payload",
            confidence=max(0.0, min(1.0, conf)) if conf >= 0 else 0.0,
            observed_error=observed_error,
            evidence=evidence,
            explicit=explicit,
        )
    if conf < 0.0 or conf > 1.0:
        return _demote(
            ann_id,
            reason_code="other",
            gate_failed="G1:invalid_confidence",
            confidence=0.0,
            observed_error=observed_error,
            evidence=evidence,
            explicit=explicit,
            payload=payload,
        )
    if not evidence or any(ev["from"] not in VALID_EVIDENCE_SOURCES or not ev["quote"] for ev in evidence):
        return _demote(
            ann_id,
            reason_code="insufficient_evidence",
            gate_failed="G1:invalid_evidence",
            confidence=conf,
            observed_error=observed_error,
            evidence=evidence,
            explicit=explicit,
            payload=payload,
        )

    payload = dict(payload)
    if target == "persona_style":
        habit = str(payload.get("habit") or "").strip()
        if not habit:
            return _demote(
                ann_id, reason_code="other", gate_failed="G1:missing_habit",
                confidence=conf, observed_error=observed_error, evidence=evidence, explicit=explicit, payload=payload,
            )
        payload["habit"] = habit
        if payload.get("replace_old"):
            payload["replace_old"] = str(payload["replace_old"]).strip()
    elif target == "playbook_rule":
        sit = str(payload.get("situation") or "").strip()
        act = str(payload.get("action") or "").strip()
        if not (sit and act):
            return _demote(
                ann_id, reason_code="other", gate_failed="G1:missing_situation_or_action",
                confidence=conf, observed_error=observed_error, evidence=evidence, explicit=explicit, payload=payload,
            )
        payload["situation"] = sit
        payload["action"] = act
    elif target == "skill_sop":
        sid = str(payload.get("skill_id") or "").strip()
        s_action = str(payload.get("action") or "update").strip().lower()
        after_text = str(payload.get("after_text") or payload.get("body") or "").strip()
        if not sid or s_action not in ("update", "create") or not after_text:
            return _demote(
                ann_id, reason_code="other", gate_failed="G1:invalid_skill_payload",
                confidence=conf, observed_error=observed_error, evidence=evidence, explicit=explicit, payload=payload,
            )
        payload["skill_id"] = sid
        payload["action"] = s_action
        payload["after_text"] = after_text
        if payload.get("before_text") is not None:
            payload["before_text"] = str(payload["before_text"])
    elif target == "wiki_fact":
        is_ds = payload.get("data_source_issue") is True
        wiki_path = str(payload.get("wiki_path") or "").strip()
        stale_quote = str(payload.get("stale_quote") or "").strip()
        tool_name = str(payload.get("tool_name") or "").strip()
        if is_ds:
            if not tool_name and not (sample.get("tool_trace") or []):
                return _demote(
                    ann_id, reason_code="other", gate_failed="G1:missing_tool_name",
                    confidence=conf, observed_error=observed_error, evidence=evidence, explicit=explicit, payload=payload,
                )
        else:
            if not (wiki_path and stale_quote):
                return _demote(
                    ann_id, reason_code="other", gate_failed="G1:missing_wiki_path_or_quote",
                    confidence=conf, observed_error=observed_error, evidence=evidence, explicit=explicit, payload=payload,
                )

    # ---- G2：逐字引用证据校验（去空白比对，防编造证据） ----
    field_map = {
        "rejected": str(sample.get("rejected") or ""),
        "chosen": str(sample.get("chosen") or ""),
        "comment": str(sample.get("comment") or ""),
    }
    for ev in evidence:
        q_compact = _compact_ws(ev["quote"])
        src_text = field_map[ev["from"]]
        src_compact = _compact_ws(src_text)
        src_no_sep = _compact_ws(src_text.replace("<sep>", ""))
        if not q_compact or (q_compact not in src_compact and q_compact not in src_no_sep):
            return _demote(
                ann_id,
                reason_code="insufficient_evidence",
                gate_failed=f"G2:evidence_not_found:{ev['from']}",
                confidence=conf,
                observed_error=observed_error,
                evidence=evidence,
                explicit=explicit,
                payload=payload,
            )

    # ---- G3：置信度门槛 >= 0.7 ----
    if conf < MIN_CONFIDENCE:
        return _demote(
            ann_id,
            reason_code="insufficient_evidence",
            gate_failed="G3:low_confidence",
            confidence=conf,
            observed_error=observed_error,
            evidence=evidence,
            explicit=explicit,
            payload=payload,
        )

    # ---- G4：去个人化（不含脱敏占位符，不含 >=4 位数字串；wiki_fact 除外） ----
    if target == "persona_style":
        checked = [payload["habit"], str(payload.get("replace_old") or "")]
        if _has_redaction_placeholder(*checked) or _has_long_digits(*checked):
            return _demote(
                ann_id, reason_code="one_off_fact", gate_failed="G4:redaction_or_digits",
                confidence=conf, observed_error=observed_error, evidence=evidence, explicit=explicit, payload=payload,
            )
    elif target == "playbook_rule":
        checked = [payload["situation"], payload["action"]]
        if _has_redaction_placeholder(*checked) or _has_long_digits(*checked):
            return _demote(
                ann_id, reason_code="one_off_fact", gate_failed="G4:redaction_or_digits",
                confidence=conf, observed_error=observed_error, evidence=evidence, explicit=explicit, payload=payload,
            )
    elif target == "skill_sop":
        checked = [str(payload.get("name") or ""), str(payload.get("description") or ""), payload["after_text"]]
        if _has_redaction_placeholder(*checked):
            return _demote(
                ann_id, reason_code="one_off_fact", gate_failed="G4:redaction_placeholder",
                confidence=conf, observed_error=observed_error, evidence=evidence, explicit=explicit, payload=payload,
            )

    # ---- G5：persona_style 且无批注且 edit_ratio < 0.2 → style_nuance ----
    has_comment = bool(str(sample.get("comment") or "").strip())
    edit_ratio = float(sample.get("edit_ratio") or 0.0)
    if target == "persona_style" and not has_comment and edit_ratio < 0.2:
        return _demote(
            ann_id,
            reason_code="style_nuance",
            gate_failed="G5:style_nuance",
            confidence=conf,
            observed_error=observed_error,
            evidence=evidence,
            explicit=explicit,
            payload=payload,
        )

    # ---- G8（先于 G7 检查 wiki_fact 是否来自工具返回脏数据） ----
    data_source_issue = False
    gate_note: str | None = None
    if target == "wiki_fact":
        is_ds, tool_name, excerpt = _detect_tool_data_source_issue(sample, payload, observed_error, evidence, ws)
        if is_ds and tool_name:
            data_source_issue = True
            payload["data_source_issue"] = True
            payload["tool_name"] = tool_name
            if excerpt:
                payload["tool_result_excerpt"] = excerpt
            if payload.get("wiki_path"):
                payload["original_wiki_path"] = payload.pop("wiki_path")
            gate_note = "G8:tool_data_source_issue"
        elif payload.get("data_source_issue") is True:
            return _demote(
                ann_id,
                reason_code="insufficient_evidence",
                gate_failed="G8:tool_not_in_trace",
                confidence=conf,
                observed_error=observed_error,
                evidence=evidence,
                explicit=explicit,
                payload=payload,
            )

    # ---- G7：skill_id / wiki_path 存在性与原文命中校验 ----
    if target == "skill_sop":
        sid = payload["skill_id"]
        try:
            spath = ws.skill_path(sid)
        except ValueError:
            return _demote(
                ann_id, reason_code="insufficient_evidence", gate_failed="G7:invalid_skill_id",
                confidence=conf, observed_error=observed_error, evidence=evidence, explicit=explicit, payload=payload,
            )
        exists = spath.is_file()
        if payload["action"] == "update":
            if not exists:
                return _demote(
                    ann_id, reason_code="insufficient_evidence", gate_failed="G7:skill_not_found",
                    confidence=conf, observed_error=observed_error, evidence=evidence, explicit=explicit, payload=payload,
                )
            before_text = str(payload.get("before_text") or "")
            if before_text:
                raw_skill = spath.read_text(encoding="utf-8")
                if before_text not in raw_skill:
                    return _demote(
                        ann_id, reason_code="insufficient_evidence", gate_failed="G7:skill_quote_not_found",
                        confidence=conf, observed_error=observed_error, evidence=evidence, explicit=explicit, payload=payload,
                    )
        else:  # create
            if exists:
                return _demote(
                    ann_id, reason_code="other", gate_failed="G7:skill_already_exists",
                    confidence=conf, observed_error=observed_error, evidence=evidence, explicit=explicit, payload=payload,
                )
    elif target == "wiki_fact" and not data_source_issue:
        try:
            norm_rel, wpath = _safe_wiki_path(ws, str(payload.get("wiki_path") or ""))
        except ProposalValidationError:
            return _demote(
                ann_id, reason_code="insufficient_evidence", gate_failed="G7:invalid_wiki_path",
                confidence=conf, observed_error=observed_error, evidence=evidence, explicit=explicit, payload=payload,
            )
        if not wpath.is_file():
            return _demote(
                ann_id, reason_code="insufficient_evidence", gate_failed="G7:wiki_not_found",
                confidence=conf, observed_error=observed_error, evidence=evidence, explicit=explicit, payload=payload,
            )
        wiki_raw = wpath.read_text(encoding="utf-8")
        stale_quote = str(payload.get("stale_quote") or "").strip()
        if not stale_quote or stale_quote not in wiki_raw:
            return _demote(
                ann_id, reason_code="insufficient_evidence", gate_failed="G7:stale_quote_not_found",
                confidence=conf, observed_error=observed_error, evidence=evidence, explicit=explicit, payload=payload,
            )
        payload["wiki_path"] = norm_rel
        payload["data_source_issue"] = False

    # ---- G6：涉钱敏感项标记（不拒收，但显著标红且一键全部接受默认跳过） ----
    sensitive = _check_sensitive(payload, observed_error, domain=ws.domain(), general=ws.preset == "general")

    return {
        "annotation_id": ann_id,
        "verdict": "attributed",
        "target": target,
        "reason_code": None,
        "confidence": round(conf, 4),
        "observed_error": observed_error,
        "evidence": evidence,
        "explicit": explicit,
        "payload": payload,
        "gate_failed": None,
        "gate_note": gate_note,
        "sensitive": sensitive,
        "data_source_issue": data_source_issue,
    }


# ---- 墓碑与线索辅助 ----

def _load_tombstones(personas: Staff, pid: str, ver: str) -> list[dict[str, Any]]:
    raw = personas.read_json(pid, ver, "removed_rules.json", default=[])
    return [x for x in raw if isinstance(x, dict)] if isinstance(raw, list) else []


def _append_tombstone(
    personas: Staff,
    pid: str,
    ver: str,
    *,
    signature: str,
    target: str,
    label: str = "",
    reason: str = "",
    now_ts: float | None = None,
) -> None:
    items = _load_tombstones(personas, pid, ver)
    if any(str(x.get("signature") or "") == signature for x in items):
        return
    ts = float(now_ts if now_ts is not None else time.time())
    items.append({
        "signature": signature,
        "target": target,
        "label": label,
        "reason": reason,
        "removed_at": date.fromtimestamp(ts).isoformat(),
        "timestamp": ts,
    })
    personas.write_json(pid, ver, "removed_rules.json", items)


def _sync_manual_playbook_deletions(
    personas: Staff,
    pid: str,
    ver: str,
    playbook_md: str,
    rules: list[dict[str, Any]],
    now_ts: float,
) -> tuple[list[dict[str, Any]], set[str]]:
    """检测人工从 playbook.md 托管块删掉的规则并自动记入 removed_rules.json 墓碑。"""
    has_managed_block = PROPOSAL_BEGIN in playbook_md and PROPOSAL_END in playbook_md
    managed_sigs = {
        normalize_rule_signature(sit, target="playbook_rule")
        for sit in extract_managed_rule_situations(playbook_md)
    }
    kept: list[dict[str, Any]] = []
    newly_tombstoned: set[str] = set()
    for r in rules:
        if not isinstance(r, dict) or not str(r.get("situation") or "").strip():
            continue
        sit = str(r["situation"]).strip()
        sig = str(r.get("signature") or normalize_rule_signature(sit, target="playbook_rule"))
        should_check = has_managed_block or r.get("source") == "proposals"
        if should_check and sig not in managed_sigs:
            newly_tombstoned.add(sig)
            _append_tombstone(
                personas,
                pid,
                ver,
                signature=sig,
                target="playbook_rule",
                label=sit,
                reason="manual_delete_from_playbook",
                now_ts=now_ts,
            )
            continue
        kept.append(r)
    return kept, newly_tombstoned


def _clue_contacts(clue: dict[str, Any], window_days: int, now_ts: float) -> list[dict[str, Any]]:
    cutoff = now_ts - window_days * 86400.0
    raw_contacts = clue.get("contacts")
    out: list[dict[str, Any]] = []
    if isinstance(raw_contacts, list):
        for entry in raw_contacts:
            if not isinstance(entry, dict):
                continue
            cid = str(entry.get("contact_id") or "").strip()
            seen_at = float(entry.get("seen_at") or 0.0)
            if cid and seen_at >= cutoff:
                out.append({
                    "contact_id": cid,
                    "seen_at": seen_at,
                    "annotation_id": entry.get("annotation_id"),
                })
        return out
    # 兼容旧版 data/persona.py 产出的 clues.json（仅含 last_seen + seen）
    seen_day = _parse_iso_day(str(clue.get("last_seen") or ""))
    if seen_day is None:
        return []
    seen_ts = datetime.combine(seen_day, datetime.min.time()).timestamp()
    if seen_ts < cutoff:
        return []
    n = max(1, int(clue.get("seen", 1) or 1))
    return [{"contact_id": f"legacy:{i}", "seen_at": seen_ts, "annotation_id": None} for i in range(n)]


def _merge_contact_entries(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """按 (contact_id, annotation_id) 去重并按时间升序排列。"""
    seen: set[tuple[str, Any]] = set()
    out: list[dict[str, Any]] = []
    for e in sorted(entries, key=lambda x: float(x.get("seen_at") or 0.0)):
        key = (str(e["contact_id"]), e.get("annotation_id"))
        if key in seen:
            continue
        seen.add(key)
        out.append(e)
    return out


# ---- 核心状态机：start_proposal_run / execute_proposal_run / run_proposals ----

def start_proposal_run(
    store: Store,
    ws: Workspace,
    persona_id: str,
    *,
    version: str | None = None,
    trigger: str = "manual",
    llm_fn: Callable[[list[dict[str, Any]]], Any] | None = None,
    target: llm.Target | None = None,
    config: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], llm.Target | None]:
    """校验人格/模型/并发并同步创建 queued 状态 proposal_run（供异步 HTTP 202 与同步执行复用）。"""
    personas = ws.staff_registry(store)
    try:
        persona = personas.get(persona_id, version=version, full=True)
    except ValueError as e:
        raise ProposalValidationError(str(e)) from None
    if persona is None:
        raise ProposalNotFoundError(f"人格不存在：{persona_id}")
    base_version = str(persona["version"])

    resolved_target = target
    if llm_fn is None and resolved_target is None:
        secrets_file = (config or {}).get("secrets_path")
        settings = ProposalSettings(ws.root, secrets_file)
        _, resolved_target = settings.resolve(llm.Models(ws.root, secrets_file))
    if llm_fn is None and (resolved_target is None or not resolved_target.usable):
        raise ProposalModelUnavailableError("提议模型未配置或不可用，请在模型服务中配置提议模型")

    with _active_lock:
        if persona_id in _active_personas or store.has_active_proposal_run(persona_id):
            raise ProposalBusyError(f"人格 {persona_id} 正在运行 提议，请等待当前任务完成")
        _active_personas.add(persona_id)

    try:
        run = store.create_proposal_run(
            persona_id,
            base_version,
            trigger=trigger,
            status="queued",
            provider=resolved_target.provider if resolved_target else None,
            model=resolved_target.model if resolved_target else None,
        )
    except BaseException:
        with _active_lock:
            _active_personas.discard(persona_id)
        raise

    store.publish({"type": "proposal", "persona_id": persona_id, "run_id": run["id"], "status": "queued"})
    return run, resolved_target


def execute_proposal_run(
    store: Store,
    ws: Workspace,
    run_id: int,
    *,
    llm_fn: Callable[[list[dict[str, Any]]], Any] | None = None,
    merge_fn: Callable[[list[dict[str, Any]]], Any] | None = None,
    label_fn: Callable[[list[dict[str, Any]]], Any] | None = None,
    map_fn: Callable[[list[dict[str, Any]]], Any] | None = None,
    cluster_fn: Callable[[list[dict[str, Any]]], Any] | None = None,
    synth_fn: Callable[[list[dict[str, Any]]], Any] | None = None,
    contrastive_fn: Callable[[list[dict[str, Any]]], Any] | None = None,
    available_tools: list[str] | None = None,
    target: llm.Target | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """执行已创建的 提议run（状态机：queued → attributing → merging → done | no_change | failed）。"""
    run = store.get_proposal_run(run_id)
    if run is None:
        raise ProposalNotFoundError(f"提议运行记录不存在：{run_id}")
    persona_id = str(run["persona_id"])
    base_version = str(run["base_version"])
    real_now = time.time()
    now_override = now is not None
    now_ts = float(now if now is not None else real_now)
    today_str = date.fromtimestamp(now_ts).isoformat()

    try:
        leased = store.lease_pending_annotations(persona_id, run_id)
        leased_ids = [int(a["id"]) for a in leased]
        if not leased:
            finished = store.update_proposal_run(
                run_id,
                status="no_change",
                annotation_ids=[],
                counts={
                    "total": 0, "attributed": 0, "unattributable": 0,
                    "covered": 0, "clues": 0, "expired": 0,
                    "proposals": 0, "feedback_proposals": 0, "example_proposals": 0, "boss_alerts": 0,
                },
                items_snapshot=[],
                finished_at=time.time(),
            )
            store.publish({"type": "proposal", "persona_id": persona_id, "run_id": run_id, "status": "no_change"})
            return finished

        store.update_proposal_run(run_id, status="attributing", annotation_ids=leased_ids)
        store.publish({"type": "proposal", "persona_id": persona_id, "run_id": run_id, "status": "attributing"})

        personas = ws.staff_registry(store)
        persona = personas.get(persona_id, version=base_version, full=True)
        if persona is None:
            raise ProposalNotFoundError(f"人格不存在：{persona_id}")
        cur_persona_md = str(persona.get("persona") or "")
        cur_playbook_md = str(persona.get("playbook") or "")
        speaking_bullets = extract_persona_speaking_bullets(cur_persona_md)
        raw_rules = personas.read_json(persona_id, base_version, "playbook_rules.json", default=[])
        raw_rules = [r for r in raw_rules if isinstance(r, dict)] if isinstance(raw_rules, list) else []
        domain = ws.domain()
        customer_label = domain["customer_label"]
        skills_list = ws.skills(enabled_only=False, full=False)
        wiki_root = ws.wiki_dir.resolve()
        subject = "客户" if ws.preset == "general" else "骑手"
        from .workspace import private_wiki_docs, text_references_private_wiki
        inventory = ws.wiki_docs(metadata_only=True)
        wiki_paths = [d.path.relative_to(wiki_root).as_posix() for d in inventory if d.meta.get("agent_access") is not False]
        private_docs = private_wiki_docs(ws)

        # ---- Stage 1：按 ≤8 条分批归因 + G1–G8 确定性门禁 ----
        def _invoke_llm(messages: list[dict[str, str]]) -> Any:
            if llm_fn is not None:
                return llm_fn(messages)
            return llm.chat(
                messages,
                target=target,
                temperature=target.temperature if target else DEFAULT_TEMPERATURE,
                max_tokens=4096,
                timeout=max(120.0, float(os.environ.get("LLM_TIMEOUT", 90))),
            )

        attributions: dict[int, dict[str, Any]] = {}  # 每条标注的主归因（附 more），用于回写与明细
        attribution_lists: dict[int, list[dict[str, Any]]] = {}  # 每条标注的全部归因结果
        eligible: list[dict[str, Any]] = []
        private_demoted: list[int] = []
        for ann in leased:
            # 历史标注（含无路径的正文引用或不可核验轨迹）若引用了已设为仅内部的文档，禁止送入归因模型。
            sample_obj = ann.get("sample") if isinstance(ann.get("sample"), dict) else {}
            blob = json.dumps(
                {"sample": sample_obj, "comment": ann.get("comment"), "edits": ann.get("edits")},
                ensure_ascii=False,
                default=str,
            )
            trajs = [
                *(sample_obj.get("trajectory") or ()),
                *(sample_obj.get("shared_tool_prefix") or ()),
                *(sample_obj.get("rejected_trajectory") or ()),
                *(sample_obj.get("chosen_trajectory") or ()),
            ]
            if text_references_private_wiki(
                ws,
                blob,
                private_docs,
                wiki_sources=sample_obj.get("wiki_sources"),
                tool_trace=sample_obj.get("tool_trace"),
                trajectory=trajs or None,
            ):
                aid = int(ann["id"])
                demoted = _demote(
                    aid, reason_code="other", gate_failed="private_wiki",
                    confidence=0, observed_error="", evidence=[],
                )
                attribution_lists[aid] = [demoted]
                attributions[aid] = {**demoted, "more": []}
                private_demoted.append(aid)
            else:
                eligible.append(ann)
        human_replies = [a for a in eligible if _is_human_reply(a)]
        to_attribute = [a for a in eligible if not _is_human_reply(a)]
        for ann in human_replies:  # 人工亲自写的回复没有可归因的 AI 错误，直接走示范候选
            aid = int(ann["id"])
            attribution_lists[aid] = [{"verdict": "human_reply", "target": "example", "payload": {}, "observed_error": ""}]
            attributions[aid] = {**attribution_lists[aid][0], "more": []}
        for i in range(0, len(to_attribute), ATTRIBUTION_BATCH_SIZE):
            batch = to_attribute[i : i + ATTRIBUTION_BATCH_SIZE]
            msgs = _build_attribution_messages(
                batch,
                persona_speaking_bullets=speaking_bullets,
                playbook_rules=raw_rules,
                skills=skills_list,
                wiki_paths=wiki_paths,
                domain=domain,
                general=ws.preset == "general",
            )
            parsed = _parse_llm_json(_invoke_llm(msgs))
            raw_items = parsed.get("items") if isinstance(parsed.get("items"), list) else []
            by_ann_id: dict[int, list[dict[str, Any]]] = {}
            for item in raw_items:
                if isinstance(item, dict) and item.get("annotation_id") is not None:
                    try:
                        by_ann_id.setdefault(int(item["annotation_id"]), []).append(item)
                    except (TypeError, ValueError):
                        continue
            for ann in batch:
                aid = int(ann["id"])
                with ws.transaction():
                    gated = [_apply_gates(it, ann, ws) for it in (by_ann_id.get(aid) or [None])]
                kept: list[dict[str, Any]] = []
                seen_keys: set[str] = set()
                for g in gated:  # 一条标注可归因出多条互相独立的提议；同 target+payload 去重
                    if g["verdict"] != "attributed":
                        continue
                    key = json.dumps([g["target"], g["payload"]], ensure_ascii=False, sort_keys=True)
                    if key not in seen_keys:
                        seen_keys.add(key)
                        kept.append(g)
                attribution_lists[aid] = kept or gated[:1]
                attributions[aid] = {**attribution_lists[aid][0], "more": attribution_lists[aid][1:]}

        # ---- Stage 2：合并、跨客户独立计数、墓碑去重、线索池维护 ----
        store.update_proposal_run(run_id, status="merging")
        store.publish({"type": "proposal", "persona_id": persona_id, "run_id": run_id, "status": "merging"})

        active_rules, newly_tombstoned = _sync_manual_playbook_deletions(
            personas, persona_id, base_version, cur_playbook_md, raw_rules, now_ts,
        )
        induction_props: list[dict[str, Any]] = []
        labels: dict[int, dict[str, Any]] = {}
        observed_ids: set[int] = set()
        legacy_labels = label_fn is not None and not any((map_fn, cluster_fn, synth_fn))
        use_contrastive = contrastive_fn is not None or (
            llm_fn is None and map_fn is None and synth_fn is None and label_fn is None
        )
        if human_replies and legacy_labels:
            labels = _label_human_replies(human_replies, label_fn, domain)
        elif human_replies:
            from .distill import distill

            store.update_proposal_run(run_id, kind="dual" if to_attribute else "induct")
            induction_props, labels, observed_ids = distill(
                store, ws, run, human_replies,
                map_invoke=map_fn or _invoke_llm,
                cluster_invoke=cluster_fn or _invoke_llm,
                synth_invoke=synth_fn or _invoke_llm,
                merge_invoke=merge_fn or _invoke_llm,
                bullets=speaking_bullets, rules=active_rules,
                tombstones={str(row.get("signature") or "")
                            for row in _load_tombstones(personas, persona_id, base_version)} | newly_tombstoned,
                now=now_ts, domain=domain, available_tools=available_tools,
                map_workers=4 if (llm_fn is None and map_fn is None) else 1,
                cluster_workers=4 if (llm_fn is None and cluster_fn is None) else 1,
                synth_workers=4 if (llm_fn is None and synth_fn is None) else 1,
                include_style=not use_contrastive,
            )

        # 被拒绝 / 撤回 / 手动删除过的条目不再拦截：再次出现说明之前可能拒绝错了，照常提议并标记
        tombstone_sigs = {str(x.get("signature") or "") for x in _load_tombstones(personas, persona_id, base_version)}
        tombstone_sigs.update(newly_tombstoned)
        rejected_proposals: list[dict[str, Any]] = []
        rejected_ids_by_sig: dict[str, list[int]] = {}
        for prev_prop in [
            *store.list_proposals(persona_id=persona_id, scope="persona", limit=1000),
            *store.list_proposals(scope="company", limit=1000),
        ]:
            if prev_prop["status"] in ("rejected", "reverted"):
                tombstone_sigs.add(prev_prop["signature"])
                rejected_proposals.append(prev_prop)
                rejected_ids_by_sig.setdefault(prev_prop["signature"], []).append(int(prev_prop["id"]))

        def _flag_rejected(attr: dict[str, Any], sig: str) -> None:
            if sig in tombstone_sigs:
                attr["previously_rejected"] = sorted(
                    set(attr.get("previously_rejected") or []) | set(rejected_ids_by_sig.get(sig) or [0])
                )

        def _create_proposal(rejected: Any, data: dict[str, Any]) -> dict[str, Any]:
            """建提议；与被拒绝/撤回/手动删除过的条目相同时，在 payload 里记下（界面显示「曾被拒绝」）。"""
            ids = sorted({int(x) for x in (rejected or []) if x})
            if rejected:
                data = {**data, "payload": {**(data.get("payload") or {}), "previously_rejected": ids or True}}
            return store.create_proposal(data)

        open_proposals = [
            *store.list_proposals(persona_id=persona_id, scope="persona", status="open", limit=500),
            *store.list_proposals(scope="company", status="open", limit=500),
        ]
        open_sigs = {p["signature"] for p in open_proposals}
        open_new_playbook_count = sum(
            1 for p in open_proposals
            if p["target"] == "playbook_rule" and not (p.get("payload") or {}).get("prev_rule")
        )

        raw_clues = personas.read_json(persona_id, base_version, "clues.json", default=[])
        raw_clues = [c for c in raw_clues if isinstance(c, dict)] if isinstance(raw_clues, list) else []

        # 按类型拆出未过期线索
        style_clues: dict[str, dict[str, Any]] = {}
        playbook_clues: dict[str, dict[str, Any]] = {}
        skill_create_clues: dict[str, dict[str, Any]] = {}
        for c in raw_clues:
            ctarget = str(c.get("target") or ("playbook_rule" if c.get("situation") else "")).strip()
            if ctarget == "persona_style":
                habit = str(c.get("habit") or "").strip()
                if not habit:
                    continue
                contacts = _clue_contacts(c, STYLE_PROPOSAL_WINDOW_DAYS, now_ts)
                if not contacts:
                    continue
                sig = str(c.get("signature") or normalize_rule_signature(habit, target="persona_style"))
                style_clues[sig] = {
                    "target": "persona_style",
                    "signature": sig,
                    "habit": habit,
                    "replace_old": c.get("replace_old"),
                    "contacts": contacts,
                    "last_seen": date.fromtimestamp(max(x["seen_at"] for x in contacts)).isoformat(),
                }
            elif ctarget == "playbook_rule":
                sit = str(c.get("situation") or "").strip()
                act = str(c.get("action") or "").strip()
                if not (sit and act):
                    continue
                contacts = _clue_contacts(c, CLUE_RETENTION_DAYS, now_ts)
                if not contacts:
                    continue
                sig = str(c.get("signature") or normalize_rule_signature(sit, target="playbook_rule"))
                playbook_clues[sig] = {
                    "target": "playbook_rule",
                    "signature": sig,
                    "situation": sit,
                    "action": act,
                    "contacts": contacts,
                    "last_seen": date.fromtimestamp(max(x["seen_at"] for x in contacts)).isoformat(),
                }
            elif ctarget == "skill_sop":
                sid = str(c.get("skill_id") or "").strip()
                if not sid:
                    continue
                contacts = _clue_contacts(c, SKILL_CREATE_WINDOW_DAYS, now_ts)
                if not contacts:
                    continue
                sig = str(c.get("signature") or normalize_rule_signature(f"create:{sid}", target="skill_sop"))
                skill_create_clues[sig] = {
                    "target": "skill_sop",
                    "signature": sig,
                    "skill_id": sid,
                    "payload": dict(c.get("payload") or {}),
                    "contacts": contacts,
                    "last_seen": date.fromtimestamp(max(x["seen_at"] for x in contacts)).isoformat(),
                }

        ann_final_status: dict[int, str] = {}
        created_proposals = list(induction_props)
        status_rank = {"unattributable": 0, "expired": 1, "covered": 2, "clue": 3, "proposed": 4}

        def _mark(ann_id: int, status: str) -> None:
            """一条标注可能有多条归因，最终状态取最靠前的进展（proposed > clue > covered > expired）。"""
            prev = ann_final_status.get(ann_id)
            if prev is None or status_rank.get(status, 0) >= status_rank.get(prev, 0):
                ann_final_status[ann_id] = status

        for aid in observed_ids:
            _mark(aid, "clue")
        for prop in induction_props:
            for aid in set(prop["source_annotation_ids"]) & set(leased_ids):
                _mark(aid, "proposed")

        def _merge_company_correction(signature: str, ann: dict, attr: dict, aid: int) -> bool:
            with _apply_lock:
                existing = store.find_proposal_by_signature(persona_id, signature, scope="company", statuses=["open"])
                if not existing:
                    return False
                evidence = list(existing["evidence"])
                for item in attr.get("evidence") or []:
                    record = {
                        "contact_id": ann["contact_id"], "persona_id": persona_id, "quote": item["quote"],
                        "observed_at": ann["created_at"], "message_id": next(iter(ann.get("message_ids") or []), None),
                    }
                    if record not in evidence:
                        evidence.append(record)
                updated = store.update_proposal(
                    existing["id"],
                    source_persona_ids=sorted(set(existing["source_persona_ids"]) | {persona_id}),
                    source_annotation_ids=sorted(set(existing["source_annotation_ids"]) | {aid}),
                    evidence=evidence,
                )
            created_proposals[:] = [item for item in created_proposals if item["id"] != updated["id"]]
            created_proposals.append(updated)
            _mark(aid, "proposed")
            return True

        # 先记录未通过归因的标注；通过的按 (标注, 单条归因) 展开
        for aid in private_demoted:
            _mark(aid, "unattributable")
        attributed_anns: list[dict[str, Any]] = []
        attributed_pairs: list[tuple[dict[str, Any], dict[str, Any]]] = []
        for ann in to_attribute:
            aid = int(ann["id"])
            items = [a for a in attribution_lists[aid] if a["verdict"] == "attributed"]
            if not items:
                _mark(aid, "unattributable")
            else:
                attributed_anns.append(ann)
                attributed_pairs.extend((ann, a) for a in items)

        # ---- 2.0 语义去重：让模型把意思相同的候选、已有条目、待审提议、线索、被拒提议对齐 ----
        merge_invoke = merge_fn if merge_fn is not None else (None if llm_fn is not None else _invoke_llm)
        if merge_invoke is not None:
            _semantic_merge(
                attributed_pairs,
                speaking_bullets=speaking_bullets,
                rules=active_rules,
                open_proposals=open_proposals,
                rejected_proposals=rejected_proposals,
                clues=[*style_clues.values(), *playbook_clues.values()],
                invoke=merge_invoke,
            )

        # ---- 2.1 Bucket ①：persona_style（30 天内 >=2 个不同客户；一条提议只含一条说话规律，单次可提多条） ----
        existing_style_sigs = {
            normalize_rule_signature(b, target="persona_style") for b in speaking_bullets
        }
        style_groups: dict[str, dict[str, Any]] = {}
        for ann, attr in attributed_pairs:
            aid = int(ann["id"])
            if attr["target"] != "persona_style":
                continue
            habit = attr["payload"]["habit"]
            sig = normalize_rule_signature(habit, target="persona_style")
            if sig in existing_style_sigs:
                _mark(aid, "covered")
                continue
            _flag_rejected(attr, sig)
            if sig in open_sigs:
                _mark(aid, "proposed")
                continue
            grp = style_groups.setdefault(sig, {
                "signature": sig,
                "habit": habit,
                "replace_old": attr["payload"].get("replace_old"),
                "contacts": list(style_clues.get(sig, {}).get("contacts") or []),
                "anns": [],
                "sensitive": False,
                "rationales": [],
            })
            seen_at = _annotation_seen_at(ann, now_ts=now_ts, now_override=now_override, real_now=real_now)
            if now_ts - seen_at <= STYLE_PROPOSAL_WINDOW_DAYS * 86400.0:
                grp["contacts"].append({"contact_id": ann["contact_id"], "seen_at": seen_at, "annotation_id": aid})
            grp["anns"].append(ann)
            grp.setdefault("rejected", set()).update(attr.get("previously_rejected") or [])
            grp["sensitive"] = grp["sensitive"] or attr["sensitive"]
            if attr["observed_error"]:
                grp["rationales"].append(attr["observed_error"])

        eligible_styles: list[tuple[int, float, dict[str, Any]]] = []
        for sig, grp in style_groups.items():
            grp["contacts"] = _merge_contact_entries(grp["contacts"])
            distinct_cnt = len({c["contact_id"] for c in grp["contacts"]})
            latest_ts = max((c["seen_at"] for c in grp["contacts"]), default=now_ts)
            if distinct_cnt >= STYLE_PROPOSAL_MIN_CONTACTS:
                eligible_styles.append((distinct_cnt, latest_ts, grp))
            else:
                if grp["contacts"]:
                    style_clues[sig] = {
                        "target": "persona_style",
                        "signature": sig,
                        "habit": grp["habit"],
                        "replace_old": grp["replace_old"],
                        "contacts": grp["contacts"],
                        "seen": distinct_cnt,
                        "last_seen": date.fromtimestamp(latest_ts).isoformat(),
                    }
                for a in grp["anns"]:
                    _mark(int(a["id"]), "clue")

        eligible_styles.sort(key=lambda x: (-x[0], -x[1]))
        for distinct_cnt, latest_ts, grp in eligible_styles:
            sig = grp["signature"]
            habit = grp["habit"]
            replace_old = grp.get("replace_old") if grp.get("replace_old") in speaking_bullets else None
            added_preview = [] if replace_old else [habit]
            replaced_preview = [{"old": replace_old, "new": habit}] if replace_old else []
            before_section = extract_persona_speaking_section(cur_persona_md)
            after_md_preview = update_persona_speaking_section(
                cur_persona_md, added_preview, replace_bullets=replaced_preview,
            )
            after_section = extract_persona_speaking_section(after_md_preview)
            source_ids = sorted({
                int(x["annotation_id"]) for x in grp["contacts"] if x.get("annotation_id") is not None
            } | {int(a["id"]) for a in grp["anns"]})
            rationale = "；".join(dict.fromkeys(grp["rationales"])) or f"30 天内 {distinct_cnt} 位不同{customer_label}指向同一表达习惯"
            prop = _create_proposal(grp.get("rejected"), {
                "run_id": run_id,
                "persona_id": persona_id,
                "persona_version": base_version,
                "category": "feedback",
                "target": "persona_style",
                "target_ref": "persona.md",
                "title": f"更新说话规律：{habit[:36]}",
                "rationale": f"{rationale}（{distinct_cnt} 位不同{customer_label}）",
                "base_sha": _text_sha(cur_persona_md),
                "before_text": before_section,
                "after_text": after_section,
                "payload": {
                    "habit": habit,
                    "replace_old": replace_old,
                    "distinct_contacts": distinct_cnt,
                },
                "signature": sig,
                "sensitive": grp["sensitive"],
                "source_annotation_ids": source_ids,
                "boss_notified": False,
            })
            created_proposals.append(prop)
            open_sigs.add(sig)
            style_clues.pop(sig, None)
            for a in grp["anns"]:
                _mark(int(a["id"]), "proposed")

        # ---- 2.2 Bucket ②：playbook_rule（>=2 不同客户或 explicit=True，单次 <=5、总数 <=20） ----
        active_rule_by_sig: dict[str, dict[str, Any]] = {}
        for r in active_rules:
            sit = str(r.get("situation") or "").strip()
            if sit:
                rsig = str(r.get("signature") or normalize_rule_signature(sit, target="playbook_rule"))
                active_rule_by_sig[rsig] = r

        playbook_groups: dict[str, dict[str, Any]] = {}
        for ann, attr in attributed_pairs:
            aid = int(ann["id"])
            if attr["target"] != "playbook_rule":
                continue
            sit = attr["payload"]["situation"]
            act = attr["payload"]["action"]
            sig = normalize_rule_signature(sit, target="playbook_rule")
            existing_rule = active_rule_by_sig.get(sig)
            if existing_rule and normalize_rule_signature(existing_rule.get("action", ""), target="act") == normalize_rule_signature(act, target="act"):
                _mark(aid, "covered")
                continue
            _flag_rejected(attr, sig)
            if sig in open_sigs:
                _mark(aid, "proposed")
                continue
            grp = playbook_groups.setdefault(sig, {
                "signature": sig,
                "situation": sit,
                "actions": Counter(),
                "latest_action": act,
                "prev_rule": dict(existing_rule) if existing_rule else None,
                "contacts": list(playbook_clues.get(sig, {}).get("contacts") or []),
                "anns": [],
                "explicit": False,
                "sensitive": False,
                "rationales": [],
            })
            seen_at = _annotation_seen_at(ann, now_ts=now_ts, now_override=now_override, real_now=real_now)
            if now_ts - seen_at <= CLUE_RETENTION_DAYS * 86400.0:
                grp["contacts"].append({"contact_id": ann["contact_id"], "seen_at": seen_at, "annotation_id": aid})
            grp["actions"][act] += 1
            grp["latest_action"] = act
            grp["anns"].append(ann)
            grp.setdefault("rejected", set()).update(attr.get("previously_rejected") or [])
            grp["explicit"] = grp["explicit"] or bool(attr.get("explicit"))
            grp["sensitive"] = grp["sensitive"] or attr["sensitive"]
            if attr["observed_error"]:
                grp["rationales"].append(attr["observed_error"])

        eligible_playbook: list[tuple[int, int, float, dict[str, Any]]] = []
        for sig, grp in playbook_groups.items():
            grp["contacts"] = _merge_contact_entries(grp["contacts"])
            distinct_cnt = len({c["contact_id"] for c in grp["contacts"]})
            latest_ts = max((c["seen_at"] for c in grp["contacts"]), default=now_ts)
            chosen_action = grp["actions"].most_common(1)[0][0] if grp["actions"] else grp["latest_action"]
            grp["chosen_action"] = chosen_action
            if distinct_cnt >= 2 or grp["explicit"]:
                eligible_playbook.append((distinct_cnt, 1 if grp["explicit"] else 0, latest_ts, grp))
            else:
                if grp["contacts"]:
                    playbook_clues[sig] = {
                        "target": "playbook_rule",
                        "signature": sig,
                        "situation": grp["situation"],
                        "action": chosen_action,
                        "contacts": grp["contacts"],
                        "seen": distinct_cnt,
                        "last_seen": date.fromtimestamp(latest_ts).isoformat(),
                    }
                for a in grp["anns"]:
                    _mark(int(a["id"]), "clue")

        eligible_playbook.sort(key=lambda x: (-x[0], -x[1], -x[2]))
        pb_proposed_count = sum(prop["target"] == "playbook_rule" and prop["run_id"] == run_id
                                for prop in induction_props)
        pb_new_projected = len(active_rules) + open_new_playbook_count
        pb_base_sha = _text_sha(cur_playbook_md)
        for distinct_cnt, _, latest_ts, grp in eligible_playbook:
            sig = grp["signature"]
            is_update = grp["prev_rule"] is not None
            over_run_cap = pb_proposed_count >= MAX_RULES_PER_PROPOSAL_RUN
            over_total_cap = (not is_update) and (pb_new_projected >= MAX_PLAYBOOK_RULES)
            if over_run_cap or over_total_cap:
                playbook_clues[sig] = {
                    "target": "playbook_rule",
                    "signature": sig,
                    "situation": grp["situation"],
                    "action": grp["chosen_action"],
                    "contacts": grp["contacts"],
                    "seen": distinct_cnt,
                    "last_seen": date.fromtimestamp(latest_ts).isoformat(),
                }
                for a in grp["anns"]:
                    _mark(int(a["id"]), "clue")
                continue
            sit = grp["situation"]
            act = grp["chosen_action"]
            prev_rule = grp["prev_rule"]
            before_line = f"- 遇到「{prev_rule['situation']}」：{prev_rule['action']}" if prev_rule else ""
            after_line = f"- 遇到「{sit}」：{act}"
            source_ids = sorted({
                int(x["annotation_id"]) for x in grp["contacts"] if x.get("annotation_id") is not None
            } | {int(a["id"]) for a in grp["anns"]})
            rationale = "；".join(dict.fromkeys(grp["rationales"])) or f"遇到「{sit}」需要统一业务打法"
            reason_suffix = (
                f"（{distinct_cnt} 位不同{customer_label}，含明确规则批注）" if grp["explicit"]
                else f"（{distinct_cnt} 位不同{customer_label}）"
            )
            prop = _create_proposal(grp.get("rejected"), {
                "run_id": run_id,
                "persona_id": persona_id,
                "persona_version": base_version,
                "category": "feedback",
                "target": "playbook_rule",
                "target_ref": "playbook.md",
                "title": f"{'更新' if is_update else '新增'}接待规则：{sit[:32]}",
                "rationale": f"{rationale}{reason_suffix}",
                "base_sha": pb_base_sha,
                "before_text": before_line,
                "after_text": after_line,
                "payload": {
                    "situation": sit,
                    "action": act,
                    "count": max(distinct_cnt, 2 if grp["explicit"] else distinct_cnt),
                    "explicit": grp["explicit"],
                    "prev_rule": prev_rule,
                },
                "signature": sig,
                "sensitive": grp["sensitive"],
                "source_annotation_ids": source_ids,
                "boss_notified": False,
            })
            created_proposals.append(prop)
            open_sigs.add(sig)
            playbook_clues.pop(sig, None)
            pb_proposed_count += 1
            if not is_update:
                pb_new_projected += 1
            for a in grp["anns"]:
                _mark(int(a["id"]), "proposed")

        # ---- 2.3 Bucket ③：skill_sop（修改已有技能校验存在；新建需 >=2 不同客户） ----
        skill_update_groups: dict[str, dict[str, Any]] = {}
        skill_create_groups: dict[str, dict[str, Any]] = {}
        for ann, attr in attributed_pairs:
            aid = int(ann["id"])
            if attr["target"] != "skill_sop":
                continue
            p = attr["payload"]
            sid = p["skill_id"]
            if p["action"] == "create":
                sig = normalize_rule_signature(f"create:{sid}", target="skill_sop")
                _flag_rejected(attr, sig)
                if _merge_company_correction(sig, ann, attr, aid):
                    continue
                grp = skill_create_groups.setdefault(sig, {
                    "signature": sig,
                    "skill_id": sid,
                    "payload": dict(p),
                    "contacts": list(skill_create_clues.get(sig, {}).get("contacts") or []),
                    "anns": [],
                    "sensitive": False,
                    "rationales": [],
                })
                seen_at = _annotation_seen_at(ann, now_ts=now_ts, now_override=now_override, real_now=real_now)
                if now_ts - seen_at <= SKILL_CREATE_WINDOW_DAYS * 86400.0:
                    grp["contacts"].append({"contact_id": ann["contact_id"], "seen_at": seen_at, "annotation_id": aid})
                grp["payload"] = dict(p)
                grp["anns"].append(ann)
                grp.setdefault("rejected", set()).update(attr.get("previously_rejected") or [])
                grp["sensitive"] = grp["sensitive"] or attr["sensitive"]
                if attr["observed_error"]:
                    grp["rationales"].append(attr["observed_error"])
            else:
                sig = normalize_rule_signature(f"update:{sid}:{p['after_text'][:120]}", target="skill_sop")
                _flag_rejected(attr, sig)
                if _merge_company_correction(sig, ann, attr, aid):
                    continue
                grp = skill_update_groups.setdefault(sig, {
                    "signature": sig,
                    "skill_id": sid,
                    "payload": dict(p),
                    "anns": [],
                    "sensitive": False,
                    "rationales": [],
                })
                grp["anns"].append(ann)
                grp.setdefault("rejected", set()).update(attr.get("previously_rejected") or [])
                grp["sensitive"] = grp["sensitive"] or attr["sensitive"]
                if attr["observed_error"]:
                    grp["rationales"].append(attr["observed_error"])

        for sig, grp in skill_update_groups.items():
            sid = grp["skill_id"]
            p = grp["payload"]
            spath = ws.skill_path(sid)
            raw_skill = spath.read_text(encoding="utf-8")
            doc = parse_doc(spath)
            before_text = str(p.get("before_text") or "")
            if before_text and before_text in raw_skill:
                prop_before = before_text
                prop_after = p["after_text"]
                mode = "snippet"
            else:
                prop_before = doc.body
                prop_after = p["after_text"]
                mode = "full"
            rationale = "；".join(dict.fromkeys(grp["rationales"])) or f"优化技能 {sid} 的执行步骤"
            prop = _create_proposal(grp.get("rejected"), {
                "run_id": run_id,
                "persona_id": persona_id,
                "persona_version": base_version,
                "category": "feedback",
                "target": "skill_sop",
                "target_ref": sid,
                "title": f"修订技能 SOP：{sid}",
                "rationale": rationale,
                "base_sha": _text_sha(raw_skill),
                "before_text": prop_before,
                "after_text": prop_after,
                "payload": {
                    "action": "update",
                    "skill_id": sid,
                    "mode": mode,
                    "before_text": prop_before,
                    "after_text": prop_after,
                },
                "signature": sig,
                "sensitive": grp["sensitive"],
                "source_annotation_ids": [int(a["id"]) for a in grp["anns"]],
                "boss_notified": False,
            })
            created_proposals.append(prop)
            open_sigs.add(sig)
            for a in grp["anns"]:
                _mark(int(a["id"]), "proposed")

        for sig, grp in skill_create_groups.items():
            grp["contacts"] = _merge_contact_entries(grp["contacts"])
            distinct_cnt = len({c["contact_id"] for c in grp["contacts"]})
            latest_ts = max((c["seen_at"] for c in grp["contacts"]), default=now_ts)
            if distinct_cnt < SKILL_CREATE_MIN_CONTACTS:
                if grp["contacts"]:
                    skill_create_clues[sig] = {
                        "target": "skill_sop",
                        "signature": sig,
                        "skill_id": grp["skill_id"],
                        "payload": grp["payload"],
                        "contacts": grp["contacts"],
                        "seen": distinct_cnt,
                        "last_seen": date.fromtimestamp(latest_ts).isoformat(),
                    }
                for a in grp["anns"]:
                    _mark(int(a["id"]), "clue")
                continue
            p = grp["payload"]
            sid = grp["skill_id"]
            source_ids = sorted({
                int(x["annotation_id"]) for x in grp["contacts"] if x.get("annotation_id") is not None
            } | {int(a["id"]) for a in grp["anns"]})
            rationale = "；".join(dict.fromkeys(grp["rationales"])) or f"多个{customer_label}触发同类多步流程，建议新建技能 {sid}"
            prop = _create_proposal(grp.get("rejected"), {
                "run_id": run_id,
                "persona_id": persona_id,
                "persona_version": base_version,
                "category": "feedback",
                "target": "skill_sop",
                "target_ref": sid,
                "title": f"新建技能 SOP：{p.get('name') or sid}",
                "rationale": f"{rationale}（{distinct_cnt} 位不同{customer_label}）",
                "base_sha": None,
                "before_text": "",
                "after_text": p["after_text"],
                "payload": {
                    "action": "create",
                    "skill_id": sid,
                    "name": str(p.get("name") or sid),
                    "description": str(p.get("description") or ""),
                    "tools": p.get("tools") if isinstance(p.get("tools"), list) else [],
                    "body": p["after_text"],
                },
                "signature": sig,
                "sensitive": grp["sensitive"],
                "source_annotation_ids": source_ids,
                "boss_notified": False,
            })
            created_proposals.append(prop)
            open_sigs.add(sig)
            skill_create_clues.pop(sig, None)
            for a in grp["anns"]:
                _mark(int(a["id"]), "proposed")

        # ---- 2.4 Bucket ④：wiki_fact（Wiki 事实修订 & G8 工具数据源告警 → Boss Bot 汇报） ----
        wiki_groups: dict[str, dict[str, Any]] = {}
        for ann, attr in attributed_pairs:
            aid = int(ann["id"])
            if attr["target"] != "wiki_fact":
                continue
            p = attr["payload"]
            is_ds = bool(attr.get("data_source_issue") or p.get("data_source_issue"))
            if is_ds:
                tname = str(p.get("tool_name") or "unknown").strip()
                key_text = f"tool:{tname}:{p.get('stale_quote') or attr['observed_error'][:80]}"
            else:
                key_text = f"wiki:{p['wiki_path']}:{p['stale_quote']}"
            sig = normalize_rule_signature(key_text, target="wiki_fact")
            _flag_rejected(attr, sig)
            if _merge_company_correction(sig, ann, attr, aid):
                continue
            grp = wiki_groups.setdefault(sig, {
                "signature": sig,
                "data_source_issue": is_ds,
                "payload": dict(p),
                "anns": [],
                "sensitive": False,
                "rationales": [],
            })
            grp["anns"].append(ann)
            grp.setdefault("rejected", set()).update(attr.get("previously_rejected") or [])
            grp["sensitive"] = grp["sensitive"] or attr["sensitive"]
            if attr["observed_error"]:
                grp["rationales"].append(attr["observed_error"])

        for sig, grp in wiki_groups.items():
            p = grp["payload"]
            is_ds = grp["data_source_issue"]
            rationale = "；".join(dict.fromkeys(grp["rationales"]))
            if is_ds:
                tname = str(p.get("tool_name") or "unknown").strip()
                target_ref = f"tool:{tname}"
                title = f"工具数据源异常：{tname}"
                rationale = rationale or f"工具 {tname} 返回了疑似错误数据，需人工排查数据源"
                base_sha = None
                before_text = str(p.get("stale_quote") or p.get("tool_result_excerpt") or "")
                after_text = str(p.get("correction") or p.get("after_text") or "")
                prop_payload = {
                    "data_source_issue": True,
                    "tool_name": tname,
                    "tool_result_excerpt": p.get("tool_result_excerpt"),
                    "stale_quote": before_text,
                    "correction": after_text,
                }
            else:
                wiki_rel = str(p["wiki_path"])
                with ws.transaction():
                    _, wpath = _safe_wiki_path(ws, wiki_rel)
                    wiki_raw = wpath.read_text(encoding="utf-8")
                target_ref = wiki_rel
                title = f"Wiki 事实修订：{wiki_rel}"
                rationale = rationale or f"Wiki 文档 {wiki_rel} 中存在过时事实"
                base_sha = sha(wiki_raw)
                before_text = str(p["stale_quote"])
                after_text = str(p.get("correction") or p.get("after_text") or "").strip()
                prop_payload = {
                    "data_source_issue": False,
                    "wiki_path": wiki_rel,
                    "stale_quote": before_text,
                    "correction": after_text,
                }
            prop = _create_proposal(grp.get("rejected"), {
                "run_id": run_id,
                "persona_id": persona_id,
                "persona_version": base_version,
                "category": "feedback",
                "target": "wiki_fact",
                "target_ref": target_ref,
                "title": title,
                "rationale": rationale,
                "base_sha": base_sha,
                "before_text": before_text,
                "after_text": after_text,
                "payload": prop_payload,
                "signature": sig,
                "sensitive": grp["sensitive"],
                "source_annotation_ids": [int(a["id"]) for a in grp["anns"]],
                "boss_notified": True,
            })
            created_proposals.append(prop)
            open_sigs.add(sig)
            store.publish({
                "type": "boss_alert",
                "proposal_id": prop["id"],
                "persona_id": persona_id,
            })
            for a in grp["anns"]:
                _mark(int(a["id"]), "proposed")

        # ---- Stage 3：栏目二 示范样本 Examples（category="example"） ----
        existing_examples = personas.read_examples(persona_id, base_version)
        existing_example_shas: set[str] = set()
        situation_counts: Counter[str] = Counter()
        for row in existing_examples:
            if row.get("sample_sha"):
                existing_example_shas.add(str(row["sample_sha"]))
            if row.get("situation"):
                situation_counts[normalize_rule_signature(str(row["situation"]), target="ex_sit")] += 1
        open_example_props = [p for p in open_proposals if p["category"] == "example"]
        for p in open_example_props:
            ex_sha = str((p.get("payload") or {}).get("sample_sha") or "")
            if ex_sha:
                existing_example_shas.add(ex_sha)
            ex_sit = str((p.get("payload") or {}).get("situation") or "")
            if ex_sit:
                situation_counts[normalize_rule_signature(ex_sit, target="ex_sit")] += 1

        seen_example_shas: set[str] = set()
        example_added_in_run = 0
        existing_pool_size = len(existing_examples) + len(open_example_props)
        for ann, attr in attributed_pairs:
            aid = int(ann["id"])
            sample = ann.get("sample") or {}
            chosen = str(sample.get("chosen") or "").strip()
            rejected = str(sample.get("rejected") or "").strip()
            if not chosen or _compact_ws(chosen) == _compact_ws(rejected):
                continue
            if agent_loop._unsafe_text(chosen):
                continue
            ctx_msgs = [
                {"role": m["role"], "content": str(m.get("content") or "")}
                for m in (sample.get("context") or [])
                if m.get("role") in ("user", "assistant") and str(m.get("content") or "").strip()
            ]
            if not ctx_msgs or ctx_msgs[-1]["role"] != "user":
                continue

            sample_sha = str(ann.get("sample_sha") or "")
            if not sample_sha:
                sample_sha = hashlib.sha256(
                    json.dumps({"context": ctx_msgs, "chosen": chosen}, ensure_ascii=False, sort_keys=True).encode("utf-8")
                ).hexdigest()[:24]
            sig = normalize_rule_signature(sample_sha, target="example")
            if (
                sample_sha in existing_example_shas
                or sample_sha in seen_example_shas
                or sig in open_sigs
            ):
                continue

            # 同情境占比控制：已有样本池 >=10 条时严格 <=10%（至少 1 条），小池单情境上限 3 条
            p = attr.get("payload") or {}
            sit_label = str(
                p.get("situation")
                or p.get("habit")
                or p.get("skill_id")
                or p.get("wiki_path")
                or p.get("tool_name")
                or f"ann-{aid}"
            ).strip()
            sit_key = normalize_rule_signature(sit_label, target="ex_sit")
            total_pool = existing_pool_size + example_added_in_run
            cap = max(1, total_pool // 10) if existing_pool_size >= 10 else 3
            if situation_counts[sit_key] >= cap:
                continue

            example_id = f"ex-{uuid.uuid4().hex[:10]}"
            contrastive_fields = build_real_draft_contrastive_fields(rejected, chosen, action=sit_label)
            example_row = {
                "id": example_id,
                "source": "proposals",
                "annotation_id": aid,
                "sample_sha": sample_sha,
                "situation": sit_label,
                "time": datetime.fromtimestamp(now_ts).isoformat(timespec="seconds"),
                "messages": [*ctx_msgs[-6:], {"role": "assistant", "content": chosen}],
                **contrastive_fields,
            }
            user_q = ctx_msgs[-1]["content"].replace("<sep>", " ").strip()
            ex_sensitive = bool(attr.get("sensitive")) or _check_sensitive(chosen, domain=domain, general=ws.preset == "general")
            prop = _create_proposal(rejected_ids_by_sig.get(sig) or ([0] if sig in tombstone_sigs else []), {
                "run_id": run_id,
                "persona_id": persona_id,
                "persona_version": base_version,
                "category": "example",
                "target": "example",
                "target_ref": "examples.jsonl",
                "title": f"新增示范样本：{user_q[:28]}",
                "rationale": attr.get("observed_error") or f"优质人工改写示范（情境：{sit_label}）",
                "base_sha": None,
                "before_text": rejected,
                "after_text": chosen,
                "payload": {
                    "example_id": example_id,
                    "sample_sha": sample_sha,
                    "situation": sit_label,
                    "action": contrastive_fields["action"],
                    "comparison_source": contrastive_fields["comparison_source"],
                    "example": example_row,
                },
                "signature": sig,
                "sensitive": ex_sensitive,
                "source_annotation_ids": [aid],
                "boss_notified": False,
            })
            created_proposals.append(prop)
            seen_example_shas.add(sample_sha)
            open_sigs.add(sig)
            situation_counts[sit_key] += 1
            example_added_in_run += 1

        # ---- Stage 3b：人工亲自发出的回复 → 黄金对比例子（实跑）或传统示范样本（兼容旧测试桩） ----
        if use_contrastive and human_replies:
            contrastive_invoke = contrastive_fn or _invoke_llm
            contrastive_jobs: list[tuple[dict[str, Any], dict[str, Any], list[dict[str, Any]], str, str, str]] = []
            for ann in human_replies:
                aid = int(ann["id"])
                lab = labels.get(aid) or {}
                attributions[aid]["payload"] = lab
                sample = ann.get("sample") or {}
                reply = str(sample.get("chosen") or "").strip()
                ctx_msgs = [
                    {"role": m["role"], "content": str(m.get("content") or "")}
                    for m in (sample.get("context") or [])
                    if m.get("role") in ("user", "assistant") and str(m.get("content") or "").strip()
                ]
                if (
                    not reply
                    or not ctx_msgs
                    or ctx_msgs[-1]["role"] != "user"
                    or agent_loop._unsafe_text(reply)
                    or is_trivial_staff_reply(reply)
                ):
                    attributions[aid]["gate_note"] = "not_example"
                    _mark(aid, "unattributable")
                    continue
                sample_sha = str(ann.get("sample_sha") or "") or hashlib.sha256(
                    json.dumps({"context": ctx_msgs, "chosen": reply}, ensure_ascii=False, sort_keys=True).encode("utf-8")
                ).hexdigest()[:24]
                sig = normalize_rule_signature(sample_sha, target="example")
                if sample_sha in existing_example_shas or sample_sha in seen_example_shas or sig in open_sigs:
                    _mark(aid, "covered")
                    continue
                seen_example_shas.add(sample_sha)
                contrastive_jobs.append((ann, lab, ctx_msgs, reply, sample_sha, sig))

            def _enrich_one(job: tuple[dict[str, Any], dict[str, Any], list[dict[str, Any]], str, str, str]) -> tuple[dict[str, Any] | None, Exception | None]:
                ann, lab, ctx_msgs, reply, _, _ = job
                try:
                    enriched = enrich_human_example(
                        ctx_msgs,
                        reply,
                        contrastive_invoke,
                        domain=domain,
                        action_hint=str(lab.get("action") or ""),
                    )
                    return enriched, None
                except Exception as exc:
                    log.warning("构造黄金对比例子失败（annotation_id=%s）", ann["id"], exc_info=True)
                    return None, exc

            workers = 4 if (contrastive_fn is None and llm_fn is None and len(contrastive_jobs) > 1) else 1
            if workers > 1:
                with ThreadPoolExecutor(max_workers=min(workers, len(contrastive_jobs))) as pool:
                    enriched_results = list(pool.map(_enrich_one, contrastive_jobs))
            else:
                enriched_results = [_enrich_one(job) for job in contrastive_jobs]

            errors = [err for _, err in enriched_results if err is not None]
            if contrastive_jobs and len(errors) == len(contrastive_jobs):
                raise errors[0]

            for (ann, lab, ctx_msgs, reply, sample_sha, sig), (enriched, err) in zip(contrastive_jobs, enriched_results):
                aid = int(ann["id"])
                if err is not None or enriched is None:
                    attributions[aid]["gate_note"] = "contrastive_error"
                    _mark(aid, "unattributable")
                    continue
                if enriched.get("skip"):
                    attributions[aid]["gate_note"] = str(enriched.get("skip_reason") or "not_example")
                    _mark(aid, "unattributable")
                    continue
                ai_bubbles = list(enriched.get("comparison") or [])
                meta = enriched.get("contrastive_meta") or {}
                if not ai_bubbles:
                    status_tag = str(meta.get("status") or "skipped")
                    attributions[aid]["gate_note"] = f"contrastive_{status_tag}"
                    _mark(aid, "covered" if status_tag == "minimal_style_gap" else "unattributable")
                    continue

                cluster_id = lab.get("cluster_id")
                user_q = ctx_msgs[-1]["content"].replace("<sep>", " ").strip()
                action_str = str(enriched.get("action") or lab.get("action") or "").strip()
                sit_label = str(lab.get("situation") or action_str or user_q[:30] or f"ann-{aid}")
                example_id = f"ex-{uuid.uuid4().hex[:10]}"
                example_row = {
                    "id": example_id,
                    "schema_version": enriched["schema_version"],
                    "source": "human",
                    "cluster_id": cluster_id,
                    "annotation_id": aid,
                    "sample_sha": sample_sha,
                    "situation": sit_label,
                    "action": action_str,
                    "actions": enriched.get("actions") or [],
                    "reference_facts": enriched.get("reference_facts") or [],
                    "comparison": ai_bubbles,
                    "staff": enriched.get("staff") or [],
                    "comparison_source": enriched.get("comparison_source") or "synthetic_on_policy",
                    "time": datetime.fromtimestamp(now_ts).isoformat(timespec="seconds"),
                    "messages": [*ctx_msgs[-6:], {"role": "assistant", "content": reply}],
                }
                attributions[aid]["payload"] = {
                    **lab,
                    "situation": sit_label,
                    "action": action_str,
                    "comparison_source": example_row["comparison_source"],
                }
                prop = _create_proposal(rejected_ids_by_sig.get(sig) or ([0] if sig in tombstone_sigs else []), {
                    "run_id": run_id,
                    "persona_id": persona_id,
                    "persona_version": base_version,
                    "category": "example",
                    "target": "example",
                    "target_ref": "examples.jsonl",
                    "title": f"黄金对比例子：{user_q[:28]}",
                    "rationale": "",
                    "base_sha": None,
                    "before_text": "\n".join(ai_bubbles),
                    "after_text": reply,
                    "payload": {
                        "example_id": example_id,
                        "cluster_id": cluster_id,
                        "sample_sha": sample_sha,
                        "situation": sit_label,
                        "action": action_str,
                        "actions": example_row["actions"],
                        "reference_facts": example_row["reference_facts"],
                        "comparison_source": example_row["comparison_source"],
                        "contrastive_meta": meta,
                        "example": example_row,
                    },
                    "signature": sig,
                    "sensitive": False,
                    "source_annotation_ids": [aid],
                    "boss_notified": False,
                })
                if lab.get("observation_ids"):
                    store.link_proposal_evidence(prop["id"], lab["observation_ids"])
                created_proposals.append(prop)
                open_sigs.add(sig)
                example_added_in_run += 1
                _mark(aid, "proposed")
        else:
            move_counts = Counter(
                prop["payload"].get("cluster_id") for prop in open_example_props
            )
            move_counts.update(row.get("cluster_id") for row in existing_examples)
            for ann in human_replies:
                aid = int(ann["id"])
                lab = labels.get(aid) or {}
                attributions[aid]["payload"] = lab
                cluster_id = lab.get("cluster_id")
                sample = ann.get("sample") or {}
                reply = str(sample.get("chosen") or "").strip()
                ctx_msgs = [
                    {"role": m["role"], "content": str(m.get("content") or "")}
                    for m in (sample.get("context") or [])
                    if m.get("role") in ("user", "assistant") and str(m.get("content") or "").strip()
                ]
                if not lab.get("keep") or not reply or not ctx_msgs or ctx_msgs[-1]["role"] != "user" or agent_loop._unsafe_text(reply):
                    attributions[aid]["gate_note"] = "not_example"
                    _mark(aid, "unattributable")
                    continue
                sample_sha = str(ann.get("sample_sha") or "") or hashlib.sha256(
                    json.dumps({"context": ctx_msgs, "chosen": reply}, ensure_ascii=False, sort_keys=True).encode("utf-8")
                ).hexdigest()[:24]
                sig = normalize_rule_signature(sample_sha, target="example")
                sit_label = str(lab.get("situation") or f"ann-{aid}")
                sit_key = normalize_rule_signature(sit_label, target="ex_sit")
                total_pool = existing_pool_size + example_added_in_run
                cap = max(1, total_pool // 10) if existing_pool_size >= 10 else 3
                if sample_sha in existing_example_shas or sample_sha in seen_example_shas or sig in open_sigs:
                    _mark(aid, "covered")
                    continue
                if situation_counts[sit_key] >= cap or (cluster_id and move_counts[cluster_id] >= 2):
                    attributions[aid]["gate_note"] = "situation_cap"
                    _mark(aid, "covered")
                    continue
                example_id = f"ex-{uuid.uuid4().hex[:10]}"
                example_row = {
                    "id": example_id,
                    "source": "human",
                    "cluster_id": cluster_id,
                    "annotation_id": aid,
                    "sample_sha": sample_sha,
                    "situation": sit_label,
                    "action": str(lab.get("action") or ""),
                    "time": datetime.fromtimestamp(now_ts).isoformat(timespec="seconds"),
                    "messages": [*ctx_msgs[-6:], {"role": "assistant", "content": reply}],
                }
                user_q = ctx_msgs[-1]["content"].replace("<sep>", " ").strip()
                prop = _create_proposal(rejected_ids_by_sig.get(sig) or ([0] if sig in tombstone_sigs else []), {
                    "run_id": run_id,
                    "persona_id": persona_id,
                    "persona_version": base_version,
                    "category": "example",
                    "target": "example",
                    "target_ref": "examples.jsonl",
                    "title": f"新增示范样本：{user_q[:28]}",
                    "rationale": "人工亲自发出的回复",
                    "base_sha": None,
                    "before_text": "",
                    "after_text": reply,
                    "payload": {
                        "example_id": example_id,
                        "cluster_id": cluster_id,
                        "sample_sha": sample_sha,
                        "situation": sit_label,
                        "action": str(lab.get("action") or ""),
                        "example": example_row,
                    },
                    "signature": sig,
                    "sensitive": _check_sensitive(reply, domain=domain),
                    "source_annotation_ids": [aid],
                    "boss_notified": False,
                })
                if lab.get("observation_ids"):
                    store.link_proposal_evidence(prop["id"], lab["observation_ids"])
                created_proposals.append(prop)
                seen_example_shas.add(sample_sha)
                open_sigs.add(sig)
                situation_counts[sit_key] += 1
                example_added_in_run += 1
                move_counts[cluster_id] += 1
                _mark(aid, "proposed")

        # 持久化未满门槛的观察线索池（仅写 clues.json，绝不改 persona.md/playbook.md/examples.jsonl/SKILL.md/wiki）
        merged_clues: list[dict[str, Any]] = []
        for bucket_clues in (playbook_clues, style_clues, skill_create_clues):
            ranked = sorted(
                bucket_clues.values(),
                key=lambda c: (-len({x["contact_id"] for x in c["contacts"]}), str(c.get("last_seen") or "")),
            )
            for item in ranked[:MAX_CLUES]:
                merged_clues.append({
                    **item,
                    "seen": len({x["contact_id"] for x in item["contacts"]}),
                    "last_seen": str(item.get("last_seen") or today_str)[:10],
                })
        if merged_clues or raw_clues:
            personas.write_json(persona_id, base_version, "clues.json", merged_clues)

        # 回写每条标注的最终归因结果与状态（带租约+revision 保护，避免覆盖并发 PATCH 重置回 pending 的标注）
        ann_to_proposals: dict[int, list[int]] = {}
        for prop in created_proposals:
            for sid in prop.get("source_annotation_ids") or []:
                ann_to_proposals.setdefault(int(sid), []).append(int(prop["id"]))

        items_snapshot: list[dict[str, Any]] = []
        for ann in leased:
            aid = int(ann["id"])
            status_val = ann_final_status.get(aid, "unattributable")
            store.set_annotation_proposal(
                aid,
                status_val,
                attributions[aid],
                run_id,
                expected_revision=int(ann.get("revision") or 1),
            )
            items_snapshot.append(
                _format_run_item(
                    ann,
                    proposal_status=status_val,
                    raw_attr=attributions.get(aid),
                    proposal_ids=ann_to_proposals.get(aid, []),
                )
            )

        counts = {
            "total": len(leased),
            "attributed": len(attributed_anns),
            "unattributable": sum(1 for v in ann_final_status.values() if v == "unattributable"),
            "covered": sum(1 for v in ann_final_status.values() if v == "covered"),
            "clues": sum(1 for v in ann_final_status.values() if v == "clue"),
            "expired": sum(1 for v in ann_final_status.values() if v == "expired"),
            "proposals": len(created_proposals),
            "feedback_proposals": sum(1 for p in created_proposals if p["category"] == "feedback"),
            "example_proposals": sum(1 for p in created_proposals if p["category"] == "example"),
            "boss_alerts": sum(1 for p in created_proposals if p["boss_notified"]),
        }
        final_status = "done" if created_proposals else "no_change"
        finished = store.update_proposal_run(
            run_id,
            status=final_status,
            counts=counts,
            items_snapshot=items_snapshot,
            finished_at=time.time(),
        )
        store.publish({"type": "proposal", "persona_id": persona_id, "run_id": run_id, "status": final_status})
        return finished
    except Exception as exc:
        log.exception("提议运行失败（persona_id=%s, run_id=%s）", persona_id, run_id)
        try:
            store.release_leased_annotations(run_id)
        except Exception:
            log.warning("释放 提议租约失败（run_id=%s）", run_id, exc_info=True)
        failed = store.update_proposal_run(
            run_id,
            status="failed",
            error=f"{type(exc).__name__}: {exc}",
            finished_at=time.time(),
        )
        store.publish({"type": "proposal", "persona_id": persona_id, "run_id": run_id, "status": "failed"})
        return failed
    finally:
        with _active_lock:
            _active_personas.discard(persona_id)


def run_proposals(
    store: Store,
    ws: Workspace,
    persona_id: str,
    *,
    version: str | None = None,
    trigger: str = "manual",
    llm_fn: Callable[[list[dict[str, Any]]], Any] | None = None,
    merge_fn: Callable[[list[dict[str, Any]]], Any] | None = None,
    label_fn: Callable[[list[dict[str, Any]]], Any] | None = None,
    map_fn: Callable[[list[dict[str, Any]]], Any] | None = None,
    cluster_fn: Callable[[list[dict[str, Any]]], Any] | None = None,
    synth_fn: Callable[[list[dict[str, Any]]], Any] | None = None,
    contrastive_fn: Callable[[list[dict[str, Any]]], Any] | None = None,
    available_tools: list[str] | None = None,
    target: llm.Target | None = None,
    config: dict[str, Any] | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """同步运行一次完整 提议归因流程，返回最终 proposal_run 记录。"""
    run, resolved_target = start_proposal_run(
        store,
        ws,
        persona_id,
        version=version,
        trigger=trigger,
        llm_fn=llm_fn,
        target=target,
        config=config,
    )
    return execute_proposal_run(
        store, ws, run["id"], llm_fn=llm_fn, merge_fn=merge_fn, label_fn=label_fn,
        map_fn=map_fn, cluster_fn=cluster_fn, synth_fn=synth_fn,
        contrastive_fn=contrastive_fn, available_tools=available_tools,
        target=resolved_target, now=now,
    )


class AutoProposer:
    """按人格合并学习更新，串行运行提议任务。"""

    def __init__(self, store: Store, ws: Workspace, *, config: dict[str, Any] | None = None,
                 available_tools: Callable[[], list[str]] | None = None):
        self.store = store
        self.ws = ws
        self.config = config
        self.available_tools = available_tools
        self.enabled = os.getenv("PCA_AUTO_PROPOSE", "true").strip().lower() not in {"0", "false", "off", "no"}
        try:
            debounce = float(os.getenv("PCA_AUTO_PROPOSE_DEBOUNCE", "3"))
        except ValueError:
            debounce = 3.0
        self.debounce = max(0.0, debounce) if math.isfinite(debounce) else 3.0
        self._lock = threading.Lock()
        self._timers: dict[str, threading.Timer] = {}
        self._running: dict[str, threading.Thread] = {}
        self._dirty: set[str] = set()
        self._closed = False

    def _schedule(self, persona_id: str, delay: float) -> None:
        old = self._timers.pop(persona_id, None)
        if old is not None:
            old.cancel()
        timer = threading.Timer(delay, self._work, args=(persona_id,))
        timer.daemon = True
        self._timers[persona_id] = timer
        timer.start()

    def notify(self, persona_id: str | None) -> bool:
        with self._lock:
            if not self.enabled or self._closed or not persona_id:
                return False
            if persona_id in self._running:
                self._dirty.add(persona_id)
            elif self.store.has_active_proposal_run(persona_id):
                self._dirty.add(persona_id)
                # CLI runs can share the DB and have no HTTP completion callback.
                if persona_id not in self._timers:
                    self._schedule(persona_id, max(self.debounce, 0.2))
            else:
                self._schedule(persona_id, self.debounce)
            return True

    def cancel_pending(self, persona_id: str) -> None:
        with self._lock:
            timer = self._timers.pop(persona_id, None)
            if timer is not None:
                timer.cancel()

    def on_external_run_finished(self, persona_id: str) -> None:
        with self._lock:
            if self._closed or persona_id in self._running or persona_id not in self._dirty:
                return
            self._dirty.discard(persona_id)
            if self.store.has_pending_annotations(persona_id):
                self._schedule(persona_id, self.debounce)

    def is_running(self, persona_id: str) -> bool:
        with self._lock:
            return persona_id in self._running or self.store.has_active_proposal_run(persona_id)

    def close(self, wait: bool = False) -> None:
        with self._lock:
            self._closed = True
            for timer in self._timers.values():
                timer.cancel()
            self._timers.clear()
            self._dirty.clear()
            workers = list(self._running.values())
        if wait:
            for worker in workers:
                if worker is not threading.current_thread():
                    worker.join()

    def _work(self, persona_id: str) -> None:
        worker = threading.current_thread()
        with self._lock:
            if self._closed or self._timers.get(persona_id) is not worker:
                return
            del self._timers[persona_id]
            self._running[persona_id] = worker
            self._dirty.discard(persona_id)

        while True:
            busy = self._run_once(persona_id)
            with self._lock:
                dirty = persona_id in self._dirty
                self._dirty.discard(persona_id)
                if not self._closed and dirty and not busy:
                    continue
                del self._running[persona_id]
                if busy and not self._closed:
                    self._dirty.add(persona_id)
                    self._schedule(persona_id, max(self.debounce, 0.2))
                return

    def _run_once(self, persona_id: str) -> bool:
        """返回是否被另一运行占用，需要延迟重试。"""
        try:
            if not self.store.has_pending_annotations(persona_id):
                return False
            run, target = start_proposal_run(self.store, self.ws, persona_id, trigger="auto", config=self.config)
            execute_proposal_run(
                self.store, self.ws, run["id"], target=target,
                available_tools=self.available_tools() if self.available_tools else None,
            )
        except ProposalBusyError:
            return True
        except (ProposalModelUnavailableError, ProposalNotFoundError, ProposalValidationError) as exc:
            log.debug("跳过自动提议（persona_id=%s）：%s", persona_id, exc)
        except Exception:
            log.warning("自动提议失败（persona_id=%s）", persona_id, exc_info=True)
        return False


# ---- 提议审阅操作：接受 / 忽略 / 单条精准撤回 / 一键全部接受 ----

def _apply_wiki_proposal(
    store: Store, ws: Workspace, prop: dict[str, Any], edits: dict[str, Any] | None,
    *, resolution: str | None = None,
) -> tuple[str, dict[str, Any]]:
    payload = prop["payload"]
    action = payload.get("action")
    before = str(prop.get("before_text") or payload.get("stale_quote") or "")
    changes = {key: edits[key] for key in ("after_text", "wiki_path", "scope_note", "title")
               if edits is not None and key in edits}
    if any(not isinstance(value, str) for value in changes.values()):
        raise ProposalValidationError("Wiki 编辑字段必须是字符串")
    wiki_path = changes.get("wiki_path", payload.get("wiki_path") or "")
    after = changes.get("after_text", prop.get("after_text") or payload.get("after_text") or "")
    scope_note = changes.get("scope_note", payload.get("scope_note") or "").strip()
    title = changes.get("title", prop["title"])

    if resolution == "chat":
        before = str(payload.get("stale_quote", before) or "")
        action = "replace" if before else "append"
    elif resolution == "scoped":
        if not scope_note:
            raise ProposalValidationError("限定范围的事实需要 scope_note")
        action = "append"

    sensitive = prop["sensitive"] or (edits is not None and _check_sensitive(after, domain=ws.domain()))
    confirmed = bool(edits and scope_note and (
        str(edits.get("scope_note") or "").strip() or edits.get("confirm_sensitive") is True or resolution
    ))
    if (payload.get("data_source_issue") or action in ("conflict", "commitment")
            or (sensitive and not confirmed and not resolution)
            or (not action and not (wiki_path and before and after))):
        return "manual", {
            "manual": True, "data_source_issue": bool(payload.get("data_source_issue")),
            "sensitive": bool(sensitive), "edits": changes,
        }

    legacy = not action and edits is None
    action = action or "replace"
    if action not in ("create_doc", "append", "replace") or not after.strip():
        raise ProposalValidationError("Wiki 提议需要有效操作和正文")
    if _has_redaction_placeholder(after, scope_note, title):
        raise ProposalValidationError("Wiki 正文包含脱敏占位符")
    if action == "create_doc" and not wiki_path:
        wiki_path = f"learned/fact-p{prop['id']}.md"
    norm_rel, path = _safe_wiki_path(ws, wiki_path)

    def stale(reason: str) -> None:
        if resolution is None:
            store.update_proposal(prop["id"], status="stale", decided_at=time.time())
            store.publish({"type": "proposal", "persona_id": prop["persona_id"],
                           "run_id": prop["run_id"], "proposal_id": prop["id"], "status": "stale"})
        raise ProposalConflictError(reason)

    patch = {"mode": action, "wiki_path": norm_rel, "edits": changes}
    if action == "create_doc":
        if path.exists():
            stale(f"Wiki 文档 {norm_rel} 已存在")
        path.parent.mkdir(parents=True, exist_ok=True)
        metadata = yaml.safe_dump({"title": title, "source": "proposals", "proposal_id": prop["id"]},
                                  allow_unicode=True, sort_keys=False)
        raw = f"---\n{metadata}---\n"
    else:
        if not path.is_file():
            stale(f"Wiki 文档 {norm_rel} 不存在")
        raw = path.read_text(encoding="utf-8")

    if scope_note:
        after = f"{after.rstrip()}\n适用范围：{scope_note}"
    if action == "replace":
        before_sha = sha(raw)
        if legacy and prop.get("base_sha") and prop["base_sha"] not in (before_sha, before_sha[:16]):
            stale(f"Wiki 文档 {norm_rel} 已被修改")
        if not before or raw.count(before) != 1:
            stale(f"Wiki 文档 {norm_rel} 中无法唯一匹配待替换片段")
        updated = raw.replace(before, after, 1)
        patch.update(before_text=before, after_text=after, before_sha=before_sha, offset=raw.index(before))
    else:
        anchor_id = f"fact:p{prop['id']}"
        block = f"\n\n<!-- {anchor_id} -->\n{after.strip()}\n<!-- /{anchor_id} -->\n"
        updated = raw + block
        patch.update(anchor_id=anchor_id, block=block)
    _atomic_write_text(path, updated)
    patch["after_sha"] = sha(updated)
    return f"wiki/{norm_rel}", patch


def resolve_conflict_proposal(
    store: Store, ws: Workspace, proposal_id: int, *, choice: str,
    edits: dict[str, Any] | None = None, note: str = "",
) -> dict[str, Any]:
    with _apply_lock:
        prop = store.get_proposal(proposal_id)
        if prop is None:
            raise ProposalNotFoundError(f"提议不存在：{proposal_id}")
        if (prop["status"] != "open" or prop["target"] != "wiki_fact"
                or "conflict" not in prop["flags"] and prop["payload"].get("action") != "conflict"):
            raise ProposalConflictError("仅可处理待审阅的 Wiki 冲突")
        if choice == "wiki":
            return reject_proposal(store, ws, proposal_id, note=note)
        if choice not in ("chat", "scoped"):
            raise ProposalValidationError("choice 只能取 wiki / chat / scoped")
        return accept_proposal(store, ws, proposal_id, note=note, edits=edits, _resolution=choice)


def _save_proposal_version(personas: Staff, pid: str, ver: str, fields: dict[str, Any], expected_revision: str | None) -> None:
    try:
        personas.save_version(pid, ver, {**fields, "expected_revision": expected_revision})
    except RevisionConflict:
        raise ProposalConflictError("目标版本刚被修改，请刷新后重试") from None


def accept_proposal(
    store: Store,
    ws: Workspace,
    proposal_id: int,
    *,
    note: str = "",
    edits: dict[str, Any] | None = None,
    _resolution: str | None = None,
) -> dict[str, Any]:
    """接受一条 open 提议：直接写入当前目标版本/文件立刻生效，保留记录并落盘结构化 applied_patch。"""
    with _apply_lock, ws.transaction():
        prop = store.get_proposal(proposal_id)
        if prop is None:
            raise ProposalNotFoundError(f"提议不存在：{proposal_id}")
        if prop["status"] != "open":
            raise ProposalConflictError(f"提议当前状态为 {prop['status']}，仅待审阅（open）提议可接受")

        from .workspace import private_wiki_docs, text_references_private_wiki
        private_docs = private_wiki_docs(ws)
        if private_docs:
            prop_blob = json.dumps(
                {
                    "target_ref": prop.get("target_ref"),
                    "title": prop.get("title"),
                    "rationale": prop.get("rationale"),
                    "before_text": prop.get("before_text"),
                    "after_text": prop.get("after_text"),
                    "payload": prop.get("payload"),
                },
                ensure_ascii=False,
                default=str,
            )
            if text_references_private_wiki(ws, prop_blob, private_docs):
                raise ProposalConflictError("提案内容引用了仅内部可见文档，无法接受生效")
            for aid in prop.get("source_annotation_ids") or []:
                source = store.annotation(aid, include_deleted=True) or {}
                sample_obj = source.get("sample") if isinstance(source.get("sample"), dict) else {}
                src_blob = json.dumps(
                    {"sample": sample_obj, "comment": source.get("comment"), "edits": source.get("edits")},
                    ensure_ascii=False,
                    default=str,
                )
                src_trajs = [
                    *(sample_obj.get("trajectory") or ()),
                    *(sample_obj.get("shared_tool_prefix") or ()),
                    *(sample_obj.get("rejected_trajectory") or ()),
                    *(sample_obj.get("chosen_trajectory") or ()),
                ]
                if text_references_private_wiki(
                    ws,
                    src_blob,
                    private_docs,
                    wiki_sources=sample_obj.get("wiki_sources"),
                    tool_trace=sample_obj.get("tool_trace"),
                    trajectory=src_trajs or None,
                ):
                    raise ProposalConflictError("提案来源文档已设为仅内部使用")
        pid = prop["persona_id"]
        ver = prop["persona_version"]
        target = prop["target"]
        payload = prop.get("payload") or {}
        personas = ws.staff_registry(store)
        now = time.time()
        applied_ref: str
        applied_patch: dict[str, Any]
        extra_updates: dict[str, Any] = {}
        sse_events: list[dict[str, Any]] = []

        if target == "persona_style":
            persona = personas.get(pid, version=ver, full=True)
            if persona is None:
                raise ProposalNotFoundError(f"人格不存在：{pid}")
            cur_md = str(persona.get("persona") or "")
            cur_sha = _text_sha(cur_md)
            before_section = extract_persona_speaking_section(cur_md)
            habit = str(payload.get("habit") or "").strip()
            replace_old = str(payload.get("replace_old") or "").strip() or None
            cur_bullets = extract_persona_speaking_bullets(cur_md)
            # 每条提议只增/换一条规律，基于接受时的最新 persona.md 应用，同批多条可依次接受；
            # 仅当这条规律已在文件里（人工或其他提议已写入）时判为过期，避免重复写入。
            if habit in cur_bullets:
                store.update_proposal(proposal_id, status="stale", decided_at=now)
                store.publish({"type": "proposal", "persona_id": pid, "run_id": prop["run_id"], "proposal_id": proposal_id, "status": "stale"})
                raise ProposalConflictError("persona.md 已包含这条说话规律，该提议已过期（stale）")
            if replace_old and replace_old in cur_bullets:
                added_bullets: list[str] = []
                replaced_bullets = [{"old": replace_old, "new": habit}]
            else:
                added_bullets = [habit]
                replaced_bullets = []
            new_md = update_persona_speaking_section(cur_md, added_bullets, replace_bullets=replaced_bullets)
            _save_proposal_version(personas, pid, ver, {"persona": new_md}, persona.get("version_revision"))
            after_sha = _text_sha(new_md)
            after_section = extract_persona_speaking_section(new_md)
            applied_ref = f"{ver}/persona.md"
            applied_patch = {
                "ver": ver,
                "before_sha": cur_sha,
                "after_sha": after_sha,
                "added_bullets": added_bullets,
                "replaced_bullets": replaced_bullets,
                "before_section": before_section,
                "after_section": after_section,
                "had_section": bool(before_section),
                "before_md_prefix_created": not bool(before_section),
            }
            sse_events.append({"type": "persona", "persona_id": pid})
            sse_events.append({"type": "agent", "agent_id": pid})

        elif target == "playbook_rule":
            persona = personas.get(pid, version=ver, full=True)
            if persona is None:
                raise ProposalNotFoundError(f"人格不存在：{pid}")
            cur_pb = str(persona.get("playbook") or "")
            raw_rules = personas.read_json(pid, ver, "playbook_rules.json", default=[])
            raw_rules = [r for r in raw_rules if isinstance(r, dict)] if isinstance(raw_rules, list) else []
            rules, _ = _sync_manual_playbook_deletions(personas, pid, ver, cur_pb, raw_rules, now)
            tomb_sigs = {str(x.get("signature") or "") for x in _load_tombstones(personas, pid, ver)}
            rules = [
                r for r in rules
                if str(r.get("signature") or normalize_rule_signature(str(r.get("situation") or ""), target="playbook_rule")) not in tomb_sigs
            ]

            sit = str(payload.get("situation") or "").strip()
            act = str(payload.get("action") or "").strip()
            sig = prop["signature"]
            existing_idx = next(
                (
                    idx for idx, r in enumerate(rules)
                    if str(r.get("signature") or normalize_rule_signature(str(r.get("situation") or ""), target="playbook_rule")) == sig
                ),
                None,
            )
            if existing_idx is not None:
                prev_rule = dict(rules[existing_idx])
                rule_id = str(prev_rule.get("id") or f"rule-{uuid.uuid4().hex[:10]}")
                new_rule = {
                    **prev_rule,
                    "id": rule_id,
                    "situation": sit,
                    "action": act,
                    "count": max(int(prev_rule.get("count", 2) or 2), int(payload.get("count", 2) or 2)),
                    "signature": sig,
                    "source": "proposals",
                    "proposal_id": proposal_id,
                    "updated_at": now,
                }
                rules[existing_idx] = new_rule
            else:
                if len(rules) >= MAX_PLAYBOOK_RULES:
                    raise ProposalConflictError(f"当前版本接待规则已达上限 {MAX_PLAYBOOK_RULES} 条，无法继续新增")
                prev_rule = None
                rule_id = f"rule-{uuid.uuid4().hex[:10]}"
                new_rule = {
                    "id": rule_id,
                    "situation": sit,
                    "action": act,
                    "count": max(1, int(payload.get("count", 2) or 2)),
                    "signature": sig,
                    "source": "proposals",
                    "proposal_id": proposal_id,
                    "created_at": now,
                }
                rules.append(new_rule)

            new_pb = apply_playbook_managed_block(cur_pb, rules)
            _save_proposal_version(personas, pid, ver, {"playbook": new_pb}, persona.get("version_revision"))
            personas.write_json(pid, ver, "playbook_rules.json", rules)
            applied_ref = f"{ver}/playbook.md#{rule_id}"
            applied_patch = {
                "ver": ver,
                "rule_id": rule_id,
                "prev_rule": prev_rule,
                "rule": new_rule,
            }
            sse_events.append({"type": "persona", "persona_id": pid})
            sse_events.append({"type": "agent", "agent_id": pid})

        elif target == "example":
            persona = personas.get(pid, version=ver, full=True)
            if persona is None:
                raise ProposalNotFoundError(f"人格不存在：{pid}")
            examples = personas.read_examples(pid, ver)
            row = dict(payload.get("example") or {})
            sample_sha = str(row.get("sample_sha") or payload.get("sample_sha") or "")
            if sample_sha and any(str(r.get("sample_sha") or "") == sample_sha for r in examples):
                raise ProposalConflictError("该示范样本已存在于 examples.jsonl 中")
            example_id = str(row.get("id") or payload.get("example_id") or f"ex-{uuid.uuid4().hex[:10]}")
            row["id"] = example_id
            row["proposal_id"] = proposal_id
            if sample_sha:
                row["sample_sha"] = sample_sha
            examples.append(row)
            personas.write_examples(pid, ver, examples)
            applied_ref = f"{ver}/examples.jsonl#{example_id}"
            applied_patch = {
                "ver": ver,
                "example_id": example_id,
                "sample_sha": sample_sha,
            }
            sse_events.append({"type": "persona", "persona_id": pid})
            sse_events.append({"type": "agent", "agent_id": pid})

        elif target == "skill_sop":
            sid = str(payload.get("skill_id") or prop.get("target_ref") or "").strip()
            action = str(payload.get("action") or "update").strip()
            try:
                spath = ws.skill_path(sid)
            except ValueError as e:
                raise ProposalConflictError(str(e)) from None

            if action == "create":
                if spath.exists():
                    store.update_proposal(proposal_id, status="stale", decided_at=now)
                    store.publish({"type": "proposal", "persona_id": pid, "run_id": prop["run_id"], "proposal_id": proposal_id, "status": "stale"})
                    raise ProposalConflictError(f"技能 {sid} 已存在，该新建提议已过期（stale）")
                ws.create_skill(sid, {
                    "name": payload.get("name") or sid,
                    "description": payload.get("description") or "",
                    "enabled": payload.get("enabled", True),
                    "tools": payload.get("tools") or [],
                    "body": payload.get("body") or prop.get("after_text") or "",
                })
                after_raw = spath.read_text(encoding="utf-8")
                applied_ref = f"skills/{sid}/SKILL.md"
                applied_patch = {
                    "skill_id": sid,
                    "created": True,
                    "before_sha": None,
                    "after_sha": _text_sha(after_raw),
                    "before_text": "",
                    "after_text": after_raw,
                }
            else:
                if not spath.is_file():
                    store.update_proposal(proposal_id, status="stale", decided_at=now)
                    store.publish({"type": "proposal", "persona_id": pid, "run_id": prop["run_id"], "proposal_id": proposal_id, "status": "stale"})
                    raise ProposalConflictError(f"技能 {sid} 不存在，该提议已过期（stale）")
                cur_raw = spath.read_text(encoding="utf-8")
                cur_sha = _text_sha(cur_raw)
                if prop.get("base_sha") and cur_sha != prop["base_sha"]:
                    store.update_proposal(proposal_id, status="stale", decided_at=now)
                    store.publish({"type": "proposal", "persona_id": pid, "run_id": prop["run_id"], "proposal_id": proposal_id, "status": "stale"})
                    raise ProposalConflictError(f"技能 {sid} 已被修改，该提议已过期（stale）")
                mode = str(payload.get("mode") or "snippet")
                before_text = str(prop.get("before_text") or payload.get("before_text") or "")
                after_text = str(prop.get("after_text") or payload.get("after_text") or "")
                if mode == "snippet" and before_text and cur_raw.count(before_text) == 1:
                    new_raw = cur_raw.replace(before_text, after_text, 1)
                    _atomic_write_text(spath, new_raw)
                    patch_before, patch_after = before_text, after_text
                else:
                    ws.update_skill(sid, {"body": after_text})
                    new_raw = spath.read_text(encoding="utf-8")
                    patch_before, patch_after = cur_raw, new_raw
                    mode = "full"
                applied_ref = f"skills/{sid}/SKILL.md"
                applied_patch = {
                    "skill_id": sid,
                    "created": False,
                    "mode": mode,
                    "before_sha": cur_sha,
                    "after_sha": _text_sha(new_raw),
                    "before_text": patch_before,
                    "after_text": patch_after,
                }
            sse_events.append({"type": "skill", "skill_id": sid})

        elif target == "wiki_fact":
            applied_ref, applied_patch = _apply_wiki_proposal(store, ws, prop, edits, resolution=_resolution)
            if applied_ref != "manual" and applied_patch.get("wiki_path"):
                sse_events.append({"type": "wiki", "path": applied_patch["wiki_path"]})
            extra_updates["boss_ack_at"] = prop.get("boss_ack_at") or now
            sse_events.append({"type": "boss_alert", "proposal_id": proposal_id, "persona_id": pid})

        else:
            raise ProposalConflictError(f"不支持的提议目标类型：{target}")

        updated = store.update_proposal(
            proposal_id,
            status="accepted",
            decided_at=now,
            decision_note=str(note or ""),
            applied_ref=applied_ref,
            applied_patch=applied_patch,
            **extra_updates,
        )
        for ev in sse_events:
            store.publish(ev)
        store.publish({
            "type": "proposal",
            "persona_id": pid,
            "run_id": prop["run_id"],
            "proposal_id": proposal_id,
            "status": "accepted",
        })
        return updated


def revert_proposal(
    store: Store,
    ws: Workspace,
    proposal_id: int,
    *,
    note: str = "",
) -> dict[str, Any]:
    """Git 式单条精准撤回已接受提议：不破坏后续其它提议改动；冲突时抛 ProposalConflictError（409）。"""
    with _apply_lock, ws.transaction():
        prop = store.get_proposal(proposal_id)
        if prop is None:
            raise ProposalNotFoundError(f"提议不存在：{proposal_id}")
        if prop["status"] != "accepted":
            raise ProposalConflictError(f"提议当前状态为 {prop['status']}，仅已接受（accepted）提议可撤回")

        pid = prop["persona_id"]
        patch = prop.get("applied_patch") or {}
        ver = str(patch.get("ver") or prop["persona_version"])
        target = prop["target"]
        personas = ws.staff_registry(store)
        now = time.time()
        sse_events: list[dict[str, Any]] = []

        if target == "playbook_rule":
            persona = personas.get(pid, version=ver, full=True)
            if persona is None:
                raise ProposalNotFoundError(f"人格不存在：{pid}")
            cur_pb = str(persona.get("playbook") or "")
            rules = personas.read_json(pid, ver, "playbook_rules.json", default=[])
            rules = [r for r in rules if isinstance(r, dict)] if isinstance(rules, list) else []

            rule_id = str(patch.get("rule_id") or "")
            sig = prop["signature"]
            idx = next(
                (
                    i for i, r in enumerate(rules)
                    if (rule_id and str(r.get("id") or "") == rule_id)
                    or str(r.get("signature") or normalize_rule_signature(str(r.get("situation") or ""), target="playbook_rule")) == sig
                ),
                None,
            )
            if idx is None:
                raise ProposalConflictError("目标规则已不在 playbook_rules.json 中，无法撤回")
            applied_rule = patch.get("rule") or {}
            if applied_rule.get("action") and rules[idx].get("action") != applied_rule.get("action"):
                raise ProposalConflictError("该条规则已被后续修改，无法安全撤回")
            prev_rule = patch.get("prev_rule")
            if isinstance(prev_rule, dict):
                rules[idx] = prev_rule
            else:
                del rules[idx]

            new_pb = apply_playbook_managed_block(cur_pb, rules)
            _save_proposal_version(personas, pid, ver, {"playbook": new_pb}, persona.get("version_revision"))
            personas.write_json(pid, ver, "playbook_rules.json", rules)
            _append_tombstone(
                personas,
                pid,
                ver,
                signature=sig,
                target="playbook_rule",
                label=str((prop.get("payload") or {}).get("situation") or prop["title"]),
                reason="reverted",
                now_ts=now,
            )
            sse_events.append({"type": "persona", "persona_id": pid})
            sse_events.append({"type": "agent", "agent_id": pid})

        elif target == "example":
            persona = personas.get(pid, version=ver, full=True)
            if persona is None:
                raise ProposalNotFoundError(f"人格不存在：{pid}")
            examples = personas.read_examples(pid, ver)
            example_id = str(patch.get("example_id") or "")
            remaining = [r for r in examples if str(r.get("id") or "") != example_id]
            if len(remaining) == len(examples):
                raise ProposalConflictError("目标示范样本已不在 examples.jsonl 中，无法撤回")
            personas.write_examples(pid, ver, remaining)
            _append_tombstone(
                personas,
                pid,
                ver,
                signature=prop["signature"],
                target="example",
                label=prop["title"],
                reason="reverted",
                now_ts=now,
            )
            sse_events.append({"type": "persona", "persona_id": pid})
            sse_events.append({"type": "agent", "agent_id": pid})

        elif target == "persona_style":
            persona = personas.get(pid, version=ver, full=True)
            if persona is None:
                raise ProposalNotFoundError(f"人格不存在：{pid}")
            cur_md = str(persona.get("persona") or "")
            cur_sha = _text_sha(cur_md)
            if patch.get("after_sha") and cur_sha == patch["after_sha"]:
                if not patch.get("had_section"):
                    # 该提议是从零新建了「## 说话规律」段落，整段干净移回
                    after_section = str(patch.get("after_section") or "")
                    idx = cur_md.rfind(after_section) if after_section else -1
                    if idx != -1:
                        restored_md = cur_md[:idx].rstrip("\n")
                        restored_md = (restored_md + "\n") if restored_md else ""
                    else:
                        restored_md = revert_persona_speaking_bullets(
                            cur_md, patch.get("added_bullets") or [], patch.get("replaced_bullets") or [],
                        )
                else:
                    before_section = str(patch.get("before_section") or "")
                    after_section = str(patch.get("after_section") or "")
                    if after_section and cur_md.count(after_section) == 1:
                        restored_md = cur_md.replace(after_section, before_section, 1)
                    else:
                        restored_md = revert_persona_speaking_bullets(
                            cur_md, patch.get("added_bullets") or [], patch.get("replaced_bullets") or [],
                        )
            else:
                try:
                    restored_md = revert_persona_speaking_bullets(
                        cur_md, patch.get("added_bullets") or [], patch.get("replaced_bullets") or [],
                    )
                except ValueError as e:
                    raise ProposalConflictError(f"persona.md 中的目标习惯已被手工改动，无法安全撤回：{e}") from None
            _save_proposal_version(personas, pid, ver, {"persona": restored_md}, persona.get("version_revision"))
            _append_tombstone(
                personas,
                pid,
                ver,
                signature=prop["signature"],
                target="persona_style",
                label=str((prop.get("payload") or {}).get("habit") or prop["title"]),
                reason="reverted",
                now_ts=now,
            )
            sse_events.append({"type": "persona", "persona_id": pid})
            sse_events.append({"type": "agent", "agent_id": pid})

        elif target == "skill_sop":
            if prop.get("applied_ref") == "manual" or patch.get("manual"):
                pass
            else:
                sid = str(patch.get("skill_id") or prop.get("target_ref") or "").strip()
                try:
                    spath = ws.skill_path(sid)
                except ValueError as e:
                    raise ProposalConflictError(str(e)) from None
                if patch.get("created"):
                    if not spath.is_file():
                        raise ProposalConflictError(f"新建技能 {sid} 已不存在，无法撤回")
                    cur_sha = _text_sha(spath.read_text(encoding="utf-8"))
                    if patch.get("after_sha") and cur_sha != patch["after_sha"]:
                        raise ProposalConflictError(f"技能 {sid} 已被手工修改，无法安全删除撤回")
                    ws.delete_skill(sid)
                else:
                    if not spath.is_file():
                        raise ProposalConflictError(f"技能 {sid} 已不存在，无法撤回")
                    cur_raw = spath.read_text(encoding="utf-8")
                    cur_sha = _text_sha(cur_raw)
                    before_text = str(patch.get("before_text") or "")
                    after_text = str(patch.get("after_text") or "")
                    if patch.get("after_sha") and cur_sha == patch["after_sha"]:
                        if patch.get("mode") == "full":
                            restored = before_text
                        elif after_text and after_text in cur_raw:
                            restored = cur_raw.replace(after_text, before_text, 1)
                        else:
                            raise ProposalConflictError(f"技能 {sid} 无法匹配撤回片段")
                    elif after_text and cur_raw.count(after_text) == 1:
                        restored = cur_raw.replace(after_text, before_text, 1)
                    else:
                        raise ProposalConflictError(f"技能 {sid} 已被手工修改，目标片段无法唯一匹配，拒绝盲目覆盖")
                    _atomic_write_text(spath, restored)
                sse_events.append({"type": "skill", "skill_id": sid})

        elif target == "wiki_fact":
            if prop.get("applied_ref") == "manual" or patch.get("manual"):
                pass
            else:
                wiki_rel = str(patch.get("wiki_path") or prop.get("target_ref") or "").strip()
                try:
                    _, wpath = _safe_wiki_path(ws, wiki_rel, allow_jobs=True, allow_private=True)
                except ProposalValidationError as e:
                    raise ProposalConflictError(str(e)) from None
                if not wpath.is_file():
                    raise ProposalConflictError(f"Wiki 文档 {wiki_rel} 已不存在，无法撤回")
                cur_raw = wpath.read_text(encoding="utf-8")
                cur_sha = sha(cur_raw)
                same_sha = bool(patch.get("after_sha") and patch["after_sha"] in (cur_sha, cur_sha[:16]))
                if patch.get("mode") == "create_doc" and same_sha:
                    wpath.unlink()
                elif patch.get("mode") in ("append", "create_doc"):
                    block = patch["block"]
                    if cur_raw.count(block) != 1:
                        raise ProposalConflictError(f"Wiki 文档 {wiki_rel} 的事实块已被修改，无法撤回")
                    _atomic_write_text(wpath, cur_raw.replace(block, "", 1))
                else:
                    before_text = str(patch.get("before_text") or "")
                    after_text = str(patch.get("after_text") or "")
                    offset = patch.get("offset")
                    if offset is not None and same_sha:
                        restored = cur_raw[:offset] + before_text + cur_raw[offset + len(after_text):]
                    elif (same_sha and after_text in cur_raw) or (after_text and cur_raw.count(after_text) == 1):
                        restored = cur_raw.replace(after_text, before_text, 1)
                    else:
                        raise ProposalConflictError(f"Wiki 文档 {wiki_rel} 中无法唯一匹配撤回片段")
                    _atomic_write_text(wpath, restored)
                sse_events.append({"type": "wiki", "path": wpath.relative_to(ws.wiki_dir).as_posix()})
            sse_events.append({"type": "boss_alert", "proposal_id": proposal_id, "persona_id": pid})

        else:
            raise ProposalConflictError(f"不支持撤回的提议类型：{target}")

        updated = store.update_proposal(
            proposal_id,
            status="reverted",
            reverted_at=now,
            revert_note=str(note or ""),
        )
        for ev in sse_events:
            store.publish(ev)
        store.publish({
            "type": "proposal",
            "persona_id": pid,
            "run_id": prop["run_id"],
            "proposal_id": proposal_id,
            "status": "reverted",
        })
        return updated


def reject_proposal(
    store: Store,
    ws: Workspace,
    proposal_id: int,
    *,
    note: str = "",
) -> dict[str, Any]:
    """忽略一条 open 提议；playbook_rule 同步写入 removed_rules.json 墓碑防止重复提出。"""
    with _apply_lock:
        prop = store.get_proposal(proposal_id)
        if prop is None:
            raise ProposalNotFoundError(f"提议不存在：{proposal_id}")
        if prop["status"] != "open":
            raise ProposalConflictError(f"提议当前状态为 {prop['status']}，仅待审阅（open）提议可忽略")
        now = time.time()
        if prop["target"] == "playbook_rule":
            personas = ws.staff_registry(store)
            if personas.get(prop["persona_id"]):
                _append_tombstone(
                    personas,
                    prop["persona_id"],
                    prop["persona_version"],
                    signature=prop["signature"],
                    target="playbook_rule",
                    label=str((prop.get("payload") or {}).get("situation") or prop["title"]),
                    reason="rejected",
                    now_ts=now,
                )
        updated = store.update_proposal(
            proposal_id,
            status="rejected",
            decided_at=now,
            decision_note=str(note or ""),
        )
        store.publish({
            "type": "proposal",
            "persona_id": prop["persona_id"],
            "run_id": prop["run_id"],
            "proposal_id": proposal_id,
            "status": "rejected",
        })
        return updated


def accept_all_proposals(
    store: Store,
    ws: Workspace,
    *,
    persona_id: str | None = None,
    scope: str = "persona",
    target: str | None = None,
    category: str,
    run_id: int | None = None,
    include_sensitive: bool = False,
    note: str = "",
    _legacy: bool = False,
) -> dict[str, list[dict[str, Any]]]:
    """一键全部接受指定栏目下的 open 提议：默认跳过涉钱敏感项与 G8 人工排查单。"""
    if category not in VALID_CATEGORIES:
        raise ProposalValidationError(f"category 只能取：{' / '.join(VALID_CATEGORIES)}")
    if target is not None and target not in VALID_TARGETS:
        raise ProposalValidationError(f"target 只能取：{' / '.join(VALID_TARGETS)}")
    if scope not in ("persona", "company") or (scope == "persona" and not persona_id):
        raise ProposalValidationError("人格范围需要 persona_id")
    if scope == "persona" and ws.staff_registry(store).get(persona_id) is None:
        raise ProposalNotFoundError(f"人格不存在：{persona_id}")

    pending = store.list_proposals(
        persona_id=persona_id,
        scope=None if _legacy else scope,
        target=target,
        category=category,
        status="open",
        run_id=run_id,
        limit=500,
        order="asc",
    )
    accepted: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []
    failed: list[dict[str, Any]] = []

    for prop in pending:
        payload = prop.get("payload") or {}
        if _legacy and prop["scope"] == "company" and payload.get("engine") == "induction":
            continue
        if (set(prop["flags"]) & {"single_source", "conflict", "commitment"}
                or payload.get("data_source_issue")
                or (prop["target"] == "wiki_fact" and not payload.get("action")
                    and not (payload.get("wiki_path") and prop.get("before_text") and prop.get("after_text")))):
            skipped.append({
                "proposal_id": prop["id"],
                "title": prop["title"],
                "target": prop["target"],
                "reason": "manual_required",
            })
            continue
        if prop["sensitive"]:
            skipped.append({
                "proposal_id": prop["id"],
                "title": prop["title"],
                "target": prop["target"],
                "reason": "sensitive",
            })
            continue
        try:
            res = accept_proposal(store, ws, prop["id"], note=note)
            accepted.append(res)
        except (ProposalConflictError, ProposalValidationError, ProposalNotFoundError, OSError, ValueError) as exc:
            failed.append({
                "proposal_id": prop["id"],
                "title": prop["title"],
                "target": prop["target"],
                "error": str(exc),
            })

    return {"accepted": accepted, "skipped": skipped, "failed": failed}


# ---- 逐条透明归因明细 & Boss Bot 告警 ----

def _format_run_item(
    ann: dict[str, Any],
    *,
    proposal_status: str,
    raw_attr: dict[str, Any] | None,
    proposal_ids: list[int],
) -> dict[str, Any]:
    sample = ann.get("sample") or {}
    attr: dict[str, Any] | None = None
    if isinstance(raw_attr, dict):
        attr = {
            "verdict": raw_attr.get("verdict"),
            "target": raw_attr.get("target"),
            "reason_code": raw_attr.get("reason_code"),
            "confidence": raw_attr.get("confidence"),
            "observed_error": raw_attr.get("observed_error") or "",
            "evidence": raw_attr.get("evidence") or [],
            "gate_failed": raw_attr.get("gate_failed"),
            "gate_note": raw_attr.get("gate_note"),
            "sensitive": bool(raw_attr.get("sensitive")),
            "data_source_issue": bool(raw_attr.get("data_source_issue")),
            "explicit": bool(raw_attr.get("explicit")),
            "payload": raw_attr.get("payload") or {},
            "more": [
                {"target": m.get("target"), "observed_error": m.get("observed_error") or "", "payload": m.get("payload") or {}}
                for m in (raw_attr.get("more") or []) if isinstance(m, dict)
            ],
        }
    chash = _contact_hash(ann["contact_id"])
    return {
        "annotation_id": ann["id"],
        "contact_id": chash,
        "contact_hash": chash,
        "source": ann["source"],
        "rejected": str(sample.get("rejected") or ""),
        "chosen": sample.get("chosen"),
        "comment": str(sample.get("comment") or ""),
        "edit_ratio": float(sample.get("edit_ratio") or 0.0),
        "tool_trace_count": len(sample.get("tool_trace") or []),
        "tool_feedback_count": len(sample.get("tool_feedback") or []),
        "proposal_status": proposal_status,
        "attribution": attr,
        "proposal_ids": sorted(set(proposal_ids)),
    }


def get_run_detail(store: Store, run_id: int) -> dict[str, Any]:
    """返回 proposal_run 详情 + 该次运行处理过的每一条标注的脱敏归因明细 items（优先使用冻结的 items_snapshot）。"""
    run = store.get_proposal_run(run_id)
    if run is None:
        raise ProposalNotFoundError(f"提议运行记录不存在：{run_id}")

    snap = run.get("items_snapshot")
    if isinstance(snap, list):
        return {**run, "items": snap}

    anns = store.annotations_by_ids(run.get("annotation_ids") or [], include_deleted=True)
    proposals = store.list_proposals(run_id=run_id, limit=500, order="asc")
    ann_to_proposals: dict[int, list[int]] = {}
    for prop in proposals:
        for aid in prop.get("source_annotation_ids") or []:
            ann_to_proposals.setdefault(int(aid), []).append(int(prop["id"]))

    items = [
        _format_run_item(
            ann,
            proposal_status=ann["proposal_status"],
            raw_attr=ann.get("attribution"),
            proposal_ids=ann_to_proposals.get(int(ann["id"]), []),
        )
        for ann in anns
    ]
    return {**run, "items": items}


def format_boss_alert(prop: dict[str, Any], persona_names: dict[str, str]) -> dict[str, Any]:
    payload = prop.get("payload") or {}
    pid = prop["persona_id"]
    return {
        "id": prop["id"],
        "proposal_id": prop["id"],
        "run_id": prop["run_id"],
        "persona_id": pid,
        "persona_name": persona_names.get(pid, pid),
        "persona_version": prop["persona_version"],
        "scope": prop.get("scope") or ("company" if prop["target"] in ("wiki_fact", "skill_sop") else "persona"),
        "target": prop["target"],
        "target_ref": prop.get("target_ref"),
        "title": prop["title"],
        "rationale": prop["rationale"],
        "data_source_issue": bool(payload.get("data_source_issue")),
        "tool_name": payload.get("tool_name"),
        "sensitive": bool(prop.get("sensitive")),
        "flags": prop.get("flags") or [],
        "payload": payload,
        "before_text": prop.get("before_text"),
        "after_text": prop.get("after_text"),
        "status": prop["status"],
        "boss_ack_at": prop.get("boss_ack_at"),
        "source_annotation_ids": prop.get("source_annotation_ids") or [],
        "created_at": prop["created_at"],
    }


def list_boss_alerts(
    store: Store,
    ws: Workspace,
    *,
    status: str | None = None,
    include_acked: bool = False,
    limit: int = 100,
) -> list[dict[str, Any]]:
    if status is not None and status not in ("open", "all"):
        raise ProposalValidationError("status 只能取：open / all")
    rows = store.list_boss_alerts(include_acked=include_acked, status=status, limit=limit)
    names = {p["id"]: p["name"] for p in ws.staff_registry(store).list()}
    return [format_boss_alert(r, names) for r in rows]


def ack_boss_alert(store: Store, ws: Workspace, proposal_id: int) -> dict[str, Any]:
    updated = store.ack_boss_alert(proposal_id)
    if updated is None:
        raise ProposalNotFoundError(f"Boss 告警不存在：{proposal_id}")
    store.publish({
        "type": "boss_alert",
        "proposal_id": proposal_id,
        "persona_id": updated["persona_id"],
        "acked": True,
    })
    names = {p["id"]: p["name"] for p in ws.staff_registry(store).list()}
    return format_boss_alert(updated, names)


__all__ = [
    "ATTRIBUTION_BATCH_SIZE",
    "DEFAULT_TEMPERATURE",
    "MIN_CONFIDENCE",
    "VALID_CATEGORIES",
    "VALID_FEEDBACK_TARGETS",
    "VALID_PROPOSAL_STATUSES",
    "VALID_REASON_CODES",
    "VALID_TARGETS",
    "ProposalBusyError",
    "ProposalConflictError",
    "ProposalError",
    "ProposalModelUnavailableError",
    "ProposalNotFoundError",
    "ProposalSettings",
    "ProposalValidationError",
    "accept_all_proposals",
    "accept_proposal",
    "ack_boss_alert",
    "execute_proposal_run",
    "format_boss_alert",
    "get_run_detail",
    "list_boss_alerts",
    "reject_proposal",
    "revert_proposal",
    "run_proposals",
    "start_proposal_run",
]
