"""中文客服聊天脱敏：用占位符替换个人信息。

正则只能覆盖格式固定的信息（手机号、证件号、邮箱、银行卡、链接、长编号、带关键词的地址/账号）。
人名无法可靠识别：用 names 参数传入已知姓名（如导出里的客户昵称、员工姓名）一并替换。
不保证 100% 识别，训练或对外使用前仍需抽查。
"""

from __future__ import annotations

import re
from typing import Iterable

from .ingest import BUBBLE_SEP, join_bubbles, split_bubbles

# 顺序有意义：先替换长且具体的模式，避免被更宽泛的数字规则提前吃掉
_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("<邮箱>", re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")),
    ("<链接>", re.compile(r"https?://[^\s<>，。！？、]+|www\.[^\s<>，。！？、]+")),
    ("<身份证>", re.compile(r"(?<!\d)\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)")),
    ("<银行卡>", re.compile(r"(?<!\d)(?:62|4\d|5[1-5])\d{14,17}(?!\d)")),
    ("<手机号>", re.compile(r"(?<!\d)(?:\+?86[ \t-]?)?1[3-9]\d[ \t-]?\d{4}[ \t-]?\d{4}(?!\d)")),
    ("<电话>", re.compile(r"(?<!\d)0\d{2,3}-?\d{7,8}(?!\d)")),
    ("<账号>", re.compile(r"(?:微信号?|vx|VX|wx|WX|QQ号?|qq号?)[ \t]*[:：]?[ \t]*[A-Za-z0-9_-]{5,20}")),
    ("<地址>", re.compile(
        r"[一-龥]{2,}(?:省|市|自治区)?[一-龥]{1,10}(?:区|县|镇)[一-龥\d]{1,20}"
        r"(?:路|街|道|巷|弄|村)[\d一-龥-]{0,15}?(?:号|栋|幢|单元|室|楼)(?:[\d-]*(?:号|栋|幢|单元|室|楼))*")),
    ("<编号>", re.compile(r"(?<![\dA-Za-z])[A-Za-z]{0,4}\d{10,}(?![\dA-Za-z])")),  # 订单号、运单号等
]


class Redactor:
    def __init__(
        self,
        names: Iterable[str] = (),
        blocked_words: Iterable[str] = (),
        allow: Iterable[str] = (),
    ):
        names = sorted({n.strip() for n in names if n and len(n.strip()) >= 2}, key=len, reverse=True)
        self._names = re.compile("|".join(map(re.escape, names))) if names else None
        allow_list = sorted({a.strip() for a in allow if a and a.strip()}, key=len, reverse=True)
        self._allow = re.compile("|".join(map(re.escape, allow_list))) if allow_list else None
        self.blocked_words = [w for w in blocked_words if w]
        self.counts: dict[str, int] = {}

    def _redact_bubble(self, text: str) -> str:
        protected: list[str] = []
        if self._allow:
            def _stash(match: re.Match[str]) -> str:
                token = f"\ue000{len(protected)}\ue001"
                protected.append(match.group(0))
                return token

            text = self._allow.sub(_stash, text)
        for placeholder, pattern in _PATTERNS:
            text, n = pattern.subn(placeholder, text)
            if n:
                self.counts[placeholder] = self.counts.get(placeholder, 0) + n
        if self._names:
            text, n = self._names.subn("<姓名>", text)
            if n:
                self.counts["<姓名>"] = self.counts.get("<姓名>", 0) + n
        if protected:
            for idx, original in enumerate(protected):
                text = text.replace(f"\ue000{idx}\ue001", original)
        return text

    def __call__(self, text: str) -> str:
        if BUBBLE_SEP not in text:
            return self._redact_bubble(text)
        return join_bubbles(self._redact_bubble(b) for b in split_bubbles(text))

    def blocked(self, text: str) -> bool:
        return any(w in text for w in self.blocked_words)

    def apply(self, samples: list[dict]) -> list[dict]:
        """脱敏上下文（messages[1:-1]）和回复（messages[-1]）；回复命中禁用词的样本整条丢弃。"""
        kept = []
        for s in samples:
            msgs = s["messages"]
            reply_msg = msgs[-1]
            reply = self(reply_msg["content"])
            if self.blocked(reply):
                self.counts["丢弃:禁用词"] = self.counts.get("丢弃:禁用词", 0) + 1
                continue
            context_msgs = [{**m, "content": self(m["content"])} for m in msgs[1:-1]]
            kept.append({**s, "messages": [msgs[0], *context_msgs, {**reply_msg, "content": reply}]})
        return kept
