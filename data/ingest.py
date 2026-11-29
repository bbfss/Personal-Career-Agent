"""读取聊天导出，切分成「客户上下文 → 员工回复」样本。

支持两种输入：
- 微信导出 CSV（MemoTrace/留痕 等工具，WeClone 通用 CSV 同款列）：
  id,MsgSvrID,type_name,is_sender,talker,room_name,msg,src,CreateTime
  is_sender=1 为导出者本人（即要模仿的员工）。可传单个文件或「每个客户一个文件夹」的目录。
- 通用 CSV / JSONL：conversation_id,time,role,text[,sender]
  role 取 staff/customer（也接受 assistant/user、员工/客户、1/0）。

切分规则（在「双符号分离」基础上按对话人划分会话）：
1. 单条气泡内部的排版换行保留为普通 `\n`（如报价明细、地址、分步说明）；
2. 同一人连续发送、间隔不超过 merge_minutes 的多条气泡合并成一个回合，气泡之间用显式分隔符 `<sep>` 连接；
3. 不按时间切分对话：同一个 conversation_id 即为同一段对话，不同 conversation_id 彼此独立；
4. 每个前面有客户发言的员工回合生成一个样本，上下文固定取同对话内最近 max_context_turns 个回合（默认 6，不按字数裁剪；开头若是员工回合则去掉，使上下文从客户开头）。

非文字消息（图片、语音、表情包、文件、链接、转账等）默认保留为占位符，如 "[图片]"，
路径和标题去掉；只有占位符的员工回合不生成样本。text_only=True 时整条丢弃。
系统消息、撤回、拍一拍始终丢弃；微信自带小表情（如 [微笑]）本身是文字。
"""

from __future__ import annotations

import csv
import hashlib
import json
import random
import re
from dataclasses import dataclass, field
from datetime import datetime
from functools import lru_cache
from operator import eq
from pathlib import Path
from typing import Iterable, Iterator

BUBBLE_SEP = "<sep>"
DEFAULT_NGRAM_SIZE = 5
DEFAULT_NUM_PERM = 128
DEFAULT_MINHASH_SEED = 42
DEFAULT_DEDUPE_THRESHOLD = 0.8
_MINHASH_PRIME = (1 << 61) - 1
_WHITESPACE = re.compile(r"\s+")
SFT_SYSTEM = (
    "你是客服，用自己的口吻回复客户。"
    f"需要分多条消息连发时用 {BUBBLE_SEP} 分隔不同气泡；同一条气泡内的排版换行用普通换行符 \n。"
)
STAFF, CUSTOMER = "staff", "customer"
_ROLE_ALIASES = {
    "staff": STAFF, "assistant": STAFF, "员工": STAFF, "客服": STAFF, "me": STAFF, "1": STAFF,
    "human": STAFF, "employee": STAFF,
    "customer": CUSTOMER, "user": CUSTOMER, "客户": CUSTOMER, "0": CUSTOMER,
    "rider": CUSTOMER, "骑手": CUSTOMER, "candidate": CUSTOMER,
}
_TEXT_TYPES = {"文本", "text", ""}  # 微信 CSV 的 type_name
_SKIP = {"系统消息", "撤回消息", "拍一拍"}
# 导出工具写的非文字占位（可带路径或标题，如 "[图片] C:\\...\\x.dat"），只保留方括号部分
_NON_TEXT = re.compile(r"^\[(图片|语音|视频|文件|表情|动画表情|位置|链接|分享链接|链接/文件|名片|通话|音视频通话|"
                       r"视频号|小程序|转账|红包|音乐|聊天记录|系统消息|撤回消息|拍一拍|type=\d+)\]")


def _placeholder(tag: str) -> str | None:
    """非文字类型 → 占位符；需丢弃的系统类返回 None。"""
    return None if tag in _SKIP else f"[{tag}]"


_TIME_FORMATS = ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y/%m/%d %H:%M:%S", "%Y/%m/%d %H:%M")


@dataclass
class Message:
    conversation_id: str
    time: datetime
    role: str
    text: str
    media: bool = False


@dataclass
class Turn:
    role: str
    bubbles: list[str] = field(default_factory=list)
    start: datetime | None = None
    end: datetime | None = None
    media: list[bool] = field(default_factory=list)

    @property
    def text(self) -> str:
        return join_bubbles(self.bubbles)


def clean_bubble_text(raw: str, *, strip_literal_sep: bool = False) -> str:
    """清理单条气泡文本：保留气泡内部的排版换行 \n，规整回车与多余空行。"""
    text = str(raw or "").replace("\r\n", "\n").replace("\r", "\n")
    if strip_literal_sep and BUBBLE_SEP in text:
        text = text.replace(BUBBLE_SEP, " ")
    text = "\n".join(line.rstrip() for line in text.split("\n")).strip()
    return re.sub(r"\n{3,}", "\n\n", text)


def split_bubbles(text: str, sep: str = BUBBLE_SEP) -> list[str]:
    """按显式气泡分隔符拆回多条气泡，保留每条气泡内部的普通 \n。"""
    out: list[str] = []
    for part in str(text or "").split(sep):
        cleaned = clean_bubble_text(part)
        if cleaned:
            out.append(cleaned)
    return out


def join_bubbles(bubbles: Iterable[str], sep: str = BUBBLE_SEP) -> str:
    """把同一回合的多条气泡用显式分隔符连接。"""
    return sep.join(cleaned for b in bubbles if (cleaned := clean_bubble_text(b)))


def parse_time(value: str) -> datetime:
    value = str(value).strip()
    if value.replace(".", "", 1).isdigit():  # Unix 时间戳（秒或毫秒）
        ts = float(value)
        return datetime.fromtimestamp(ts / 1000 if ts > 1e11 else ts)
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        pass
    for fmt in _TIME_FORMATS:
        try:
            return datetime.strptime(value, fmt)
        except ValueError:
            continue
    raise ValueError(f"无法解析时间：{value!r}")


def _wechat_rows(path: Path, conversation_id: str) -> Iterator[Message]:
    with path.open(encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
            kind = (row.get("type_name") or "").strip()
            media = kind not in _TEXT_TYPES
            text = _placeholder(kind) if media else clean_bubble_text(row.get("msg") or "", strip_literal_sep=True)
            if not text:
                continue
            role = STAFF if str(row.get("is_sender", "")).strip() == "1" else CUSTOMER
            yield Message(conversation_id, parse_time(row["CreateTime"]), role, text, media)


def _generic_rows(records: Iterable[dict]) -> Iterator[Message]:
    for row in records:
        role = _ROLE_ALIASES.get(str(row.get("role", "")).strip().lower())
        raw = str(row.get("text") or "")
        if role is None or not raw.strip():
            continue
        if BUBBLE_SEP in raw:
            parts: list[str] = []
            all_media = True
            for p in split_bubbles(raw):
                m = _NON_TEXT.match(p)
                if m:
                    ph = _placeholder(m.group(1))
                    if ph:
                        parts.append(ph)
                else:
                    parts.append(p)
                    all_media = False
            if not parts:
                continue
            yield Message(str(row["conversation_id"]), parse_time(row["time"]), role, join_bubbles(parts), all_media)
        else:
            text = clean_bubble_text(raw)
            if not text:
                continue
            m = _NON_TEXT.match(text)
            if m:
                text = _placeholder(m.group(1)) or ""
                if not text:
                    continue
            yield Message(str(row["conversation_id"]), parse_time(row["time"]), role, text, bool(m))


class _UnionFind:
    def __init__(self, n: int) -> None:
        self.parent = list(range(n))

    def find(self, x: int) -> int:
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]
            x = self.parent[x]
        return x

    def union(self, a: int, b: int) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[rb] = ra


@lru_cache(maxsize=16)
def _minhash_params(
    num_perm: int = DEFAULT_NUM_PERM,
    seed: int = DEFAULT_MINHASH_SEED,
) -> tuple[tuple[int, int], ...]:
    rng = random.Random(seed)
    return tuple((rng.randrange(1, _MINHASH_PRIME), rng.randrange(0, _MINHASH_PRIME)) for _ in range(num_perm))


def _shingle_hash(shingle: str) -> int:
    digest = hashlib.blake2b(shingle.encode("utf-8"), digest_size=8).digest()
    return int.from_bytes(digest, "big") % _MINHASH_PRIME


def char_ngrams(text: str, n: int = DEFAULT_NGRAM_SIZE) -> set[str]:
    """去掉空白字符后提取字符 n-gram（shingle）集合；长度不足 n 时返回空集合。"""
    compact = _WHITESPACE.sub("", text)
    if len(compact) < n:
        return set()
    return {compact[i : i + n] for i in range(len(compact) - n + 1)}


def minhash_signature(
    shingles: Iterable[str],
    num_perm: int = DEFAULT_NUM_PERM,
    seed: int = DEFAULT_MINHASH_SEED,
) -> tuple[int, ...]:
    """基于固定种子 (a*x + b) mod p 哈希族计算 MinHash 签名；shingles 为空返回空元组。"""
    unique = shingles if isinstance(shingles, (set, frozenset)) else set(shingles)
    if not unique:
        return ()
    xs = tuple(_shingle_hash(s) for s in unique)
    p = _MINHASH_PRIME
    return tuple(min((a * x + b) % p for x in xs) for a, b in _minhash_params(num_perm, seed))


def minhash_jaccard(sig_a: tuple[int, ...], sig_b: tuple[int, ...]) -> float:
    """用两条 MinHash 签名估计 Jaccard 相似度。"""
    if not sig_a or not sig_b:
        return 0.0
    if len(sig_a) != len(sig_b):
        raise ValueError("MinHash 签名长度不一致")
    return sum(map(eq, sig_a, sig_b)) / len(sig_a)


def _conversation_text(conv_msgs: list[Message]) -> str:
    return "\n".join(f"{'S' if m.role == STAFF else 'C'}:{m.text}" for m in conv_msgs)


def _pair_jaccard(sig_a: tuple[int, ...], compact_a: str, sig_b: tuple[int, ...], compact_b: str) -> float:
    if sig_a and sig_b:
        return minhash_jaccard(sig_a, sig_b)
    if not sig_a and not sig_b and compact_a and compact_a == compact_b:
        return 1.0
    return 0.0


def dedupe_conversations(
    messages: list[Message],
    threshold: float = DEFAULT_DEDUPE_THRESHOLD,
    *,
    num_perm: int = DEFAULT_NUM_PERM,
    ngram_size: int = DEFAULT_NGRAM_SIZE,
    seed: int = DEFAULT_MINHASH_SEED,
) -> tuple[list[Message], list[dict]]:
    """按 conversation_id 分组做字符 n-gram + MinHash 近似去重。

    估计 Jaccard >= threshold 视为重复并用并查集合并；每簇保留消息条数最多的会话，
    条数相同时保留 conversation_id 排序靠前的那个。
    """
    by_conv: dict[str, list[Message]] = {}
    for m in sorted(messages, key=lambda m: (m.conversation_id, m.time)):
        by_conv.setdefault(m.conversation_id, []).append(m)

    conv_ids = list(by_conv)
    n = len(conv_ids)
    compacts: list[str] = []
    sigs: list[tuple[int, ...]] = []
    for cid in conv_ids:
        text = _conversation_text(by_conv[cid])
        compact = _WHITESPACE.sub("", text)
        compacts.append(compact)
        shingles = {compact[i : i + ngram_size] for i in range(len(compact) - ngram_size + 1)} if len(compact) >= ngram_size else set()
        sigs.append(minhash_signature(shingles, num_perm=num_perm, seed=seed))

    uf = _UnionFind(n)
    for i in range(n):
        for j in range(i + 1, n):
            if uf.find(i) == uf.find(j):
                continue
            if _pair_jaccard(sigs[i], compacts[i], sigs[j], compacts[j]) >= threshold:
                uf.union(i, j)

    clusters: dict[int, list[int]] = {}
    for idx in range(n):
        clusters.setdefault(uf.find(idx), []).append(idx)

    kept_set: set[int] = set()
    pairs: list[dict] = []
    for members in clusters.values():
        kept_idx = min(members, key=lambda idx: (-len(by_conv[conv_ids[idx]]), conv_ids[idx]))
        kept_set.add(kept_idx)
        for dropped_idx in members:
            if dropped_idx == kept_idx:
                continue
            sim = _pair_jaccard(sigs[kept_idx], compacts[kept_idx], sigs[dropped_idx], compacts[dropped_idx])
            pairs.append({
                "kept": conv_ids[kept_idx],
                "dropped": conv_ids[dropped_idx],
                "jaccard": round(sim, 3),
            })

    pairs.sort(key=lambda p: (p["kept"], p["dropped"]))
    kept = [m for idx, cid in enumerate(conv_ids) if idx in kept_set for m in by_conv[cid]]
    return kept, pairs


def near_duplicate_replies_stats(
    samples: list[dict],
    threshold: float = DEFAULT_DEDUPE_THRESHOLD,
    *,
    num_perm: int = DEFAULT_NUM_PERM,
    ngram_size: int = DEFAULT_NGRAM_SIZE,
    seed: int = DEFAULT_MINHASH_SEED,
) -> dict:
    """统计样本最后一条 assistant 回复的字符 n-gram + MinHash 近似重复簇（只统计、不删除、不输出文本）。"""
    sig_cache: dict[str, tuple[int, ...]] = {}
    sig_counts: dict[tuple[int, ...], int] = {}
    short_replies_skipped = 0

    for sample in samples:
        reply = ""
        for msg in reversed(sample.get("messages") or []):
            if msg.get("role") == "assistant":
                reply = str(msg.get("content") or "")
                break
        compact = _WHITESPACE.sub("", reply)
        if len(compact) < ngram_size:
            short_replies_skipped += 1
            continue
        sig = sig_cache.get(compact)
        if sig is None:
            shingles = {compact[i : i + ngram_size] for i in range(len(compact) - ngram_size + 1)}
            sig = minhash_signature(shingles, num_perm=num_perm, seed=seed)
            sig_cache[compact] = sig
        sig_counts[sig] = sig_counts.get(sig, 0) + 1

    unique_sigs = list(sig_counts)
    counts = [sig_counts[s] for s in unique_sigs]
    u = len(unique_sigs)
    uf = _UnionFind(u)
    if threshold <= 1.0:
        for i in range(u):
            sig_i = unique_sigs[i]
            for j in range(i + 1, u):
                if uf.find(i) == uf.find(j):
                    continue
                if sum(map(eq, sig_i, unique_sigs[j])) / num_perm >= threshold:
                    uf.union(i, j)
        cluster_sizes: dict[int, int] = {}
        for idx, cnt in enumerate(counts):
            root = uf.find(idx)
            cluster_sizes[root] = cluster_sizes.get(root, 0) + cnt
        dup_sizes = sorted((sz for sz in cluster_sizes.values() if sz >= 2), reverse=True)
    else:
        dup_sizes = []

    return {
        "clusters": len(dup_sizes),
        "samples_in_clusters": sum(dup_sizes),
        "largest_cluster_sizes": dup_sizes[:10],
        "short_replies_skipped": short_replies_skipped,
    }


def load_messages(
    path: str | Path,
    text_only: bool = False,
    *,
    dedupe_threshold: float = DEFAULT_DEDUPE_THRESHOLD,
    duplicate_pairs: list[dict] | None = None,
) -> list[Message]:
    """读取文件或目录，返回按会话、时间排序且近似去重后的消息；text_only 丢弃所有非文字消息。"""
    path = Path(path)
    files = sorted(p for p in path.rglob("*") if p.suffix in {".csv", ".jsonl"}) if path.is_dir() else [path]
    messages: list[Message] = []
    for file in files:
        if file.suffix == ".jsonl":
            with file.open(encoding="utf-8") as f:
                messages.extend(_generic_rows(json.loads(line) for line in f if line.strip()))
            continue
        with file.open(encoding="utf-8-sig", newline="") as f:
            header = next(csv.reader(f), [])
        if "is_sender" in header:
            # 目录结构下以文件夹名（客户）作会话 ID，单文件以文件名作会话 ID
            conv = file.parent.name if path.is_dir() and file.parent != path else file.stem
            messages.extend(_wechat_rows(file, conv))
        else:
            with file.open(encoding="utf-8-sig", newline="") as f:
                messages.extend(_generic_rows(csv.DictReader(f)))
    if text_only:
        messages = [m for m in messages if not m.media]
    messages, pairs = dedupe_conversations(messages, threshold=dedupe_threshold)
    if duplicate_pairs is not None:
        duplicate_pairs.extend(pairs)
    return messages


def build_turns(messages: list[Message], merge_minutes: float) -> dict[str, list[Turn]]:
    """会话 ID → 回合列表：同一人间隔不超过 merge_minutes 的连发合并为一个回合。"""
    by_conv: dict[str, list[Turn]] = {}
    for m in messages:
        turns = by_conv.setdefault(m.conversation_id, [])
        last = turns[-1] if turns else None
        msg_bubbles = split_bubbles(m.text)
        if not msg_bubbles:
            continue
        msg_media = [bool(_NON_TEXT.match(b)) if len(msg_bubbles) > 1 else m.media for b in msg_bubbles]
        if last and last.role == m.role and (m.time - last.end).total_seconds() <= merge_minutes * 60:
            last.bubbles.extend(msg_bubbles)
            last.media.extend(msg_media)
            last.end = m.time
        else:
            turns.append(Turn(m.role, msg_bubbles, m.time, m.time, msg_media))
    return by_conv


def segment(
    messages: list[Message],
    merge_minutes: float = 2,
    max_context_turns: int = 6,
) -> list[dict]:
    """生成训练/示范样本：{id, conversation_id, time, messages}（OpenAI messages 格式）。"""
    samples: list[dict] = []
    seen: set[str] = set()
    for conv, turns in build_turns(messages, merge_minutes).items():
        history: list[Turn] = []
        for turn in turns:
            if turn.role == STAFF and not all(turn.media) and max_context_turns > 0:
                context = history[-max_context_turns:]
                while context and context[0].role == STAFF:  # 上下文以客户开头更自然
                    context = context[1:]
                if context:
                    reply = turn.text
                    key = hashlib.sha256(json.dumps([context[-1].text, reply], ensure_ascii=False).encode()).hexdigest()[:16]
                    if reply and key not in seen:
                        seen.add(key)
                        msgs = [{"role": "system", "content": SFT_SYSTEM}]
                        for t in context:
                            msgs.append({"role": "assistant" if t.role == STAFF else "user", "content": t.text})
                        msgs.append({"role": "assistant", "content": reply})
                        while len(msgs) > 2 and msgs[1]["role"] == "assistant":
                            msgs.pop(1)
                        samples.append({
                            "id": key,
                            "conversation_id": conv,
                            "time": turn.start.isoformat(timespec="minutes"),
                            "messages": msgs,
                        })
            history.append(turn)
    return samples
