# 数据清洗管线（`data/`）

面向骑手招聘场景（`staff` 为招聘方员工，`customer` 为求职骑手）的聊天记录清洗、脱敏、打分与人设归纳管线，纯 Python 标准库实现。

## 输入格式

支持以下两类输入，可传单个文件或目录（目录会递归扫描全部 `.jsonl` / `.csv`）：

- **通用 JSONL / CSV**：字段 `conversation_id`、`time`、`role`、`text`。
  - `role`：`staff` / `customer`（兼容 `assistant`/`user`、`员工`/`客户`、`me`、`1`/`0`）。
  - `time`：支持 ISO 8601、常见日期时间字符串或 Unix 秒/毫秒时间戳。
- **微信导出 CSV**（MemoTrace / 留痕等工具，WeClone 通用 CSV 同款列：`id,MsgSvrID,type_name,is_sender,talker,room_name,msg,src,CreateTime`）：
  - `is_sender=1` 为员工，其余为客户。
  - 传入目录时用子目录名作为 `conversation_id`，单文件用文件名作为 `conversation_id`。

## 管线步骤

### ① 读取（`data/ingest.py`）

- 读取上述输入并统一为消息流，按 `(conversation_id, time)` 排序。
- 按 `conversation_id` 做**字符 5-gram + MinHash（128 哈希）近似去重**：将每段会话按顺序拼接带角色前缀（`C:`/`S:`）的消息文本，去掉空白后取字符 5-gram 集合并计算固定种子 128 维 MinHash 签名；估计 Jaccard `>= 0.8`（可通过 `--dedupe-threshold` 调整）视为重复并用并查集合并，每簇保留消息条数最多的会话（条数相同时保留 `conversation_id` 排序靠前者）。去重结果（`count`、`threshold`、`pairs`）记入 `report.json` 的 `duplicate_conversations`。
- 系统消息、撤回消息、拍一拍始终丢弃；图片、语音、视频、表情包、文件、链接、转账等非文字消息默认保留为 `[图片]` 等占位符（去掉路径和标题），传 `--text-only` 则整条丢弃。
- 单条气泡内部的排版换行保留为普通 `\n`。

### ② 拼回合（`data/ingest.py`）

- 按 `conversation_id` 分组，同一人间隔 `<= merge_minutes`（默认 `2` 分钟）的连发合并为一个回合。
- 同一回合内的多条气泡用 `<sep>` 分隔，与气泡内部的 `\n` 保持双符号分离。

### ③ 切样本（`data/ingest.py`、`data/cli.py`）

- **不按时间切对话**：同一 `conversation_id` 即为同一段对话，不同 `conversation_id` 彼此独立。
- **员工回合直接产出 OpenAI `messages`**：每个员工回合在 `ingest` 阶段即生成 `{id, conversation_id, time, messages}`（`--no-llm` 模式下结构完全一致）：
  - `messages[0]` 为固定的 `system` 提示（`SFT_SYSTEM`）；
  - `messages[1:-1]` 为上下文（客户=`user`，员工=`assistant`），取同对话内最近 `max_context_turns`（默认 `6`）个回合（不按字数裁剪），去掉 `system` 后开头连续的 `assistant` 轮，保证第二条消息必为 `user`；
  - `messages[-1]` 为待评价的员工回复（`assistant`），同回合多气泡仍用 `<sep>` 连接。
- **过滤条件**：纯媒体占位回合、前面没有客户发言（或去掉开头员工回合后上下文为空）的回合不生成样本。
- **去重与限额**：按 `[最后一条上下文文本, 员工回复]` 的 SHA-256 前 16 位去重；随后按 `--max-per-conversation`（默认 `1000`，`0` 为不限）对超限会话随机抽样，避免单个联系人主导人设。脱敏后对每条样本的最后一条 `assistant` 回复做同样的字符 5-gram + MinHash 128 近似重复聚类统计（暂只统计、不删除，去空白不足 5 字的短回复跳过计数），写入 `report.json` 的 `near_duplicate_replies`。

### ④ 脱敏（`data/redact.py`）

- 仅对上下文（`messages[1:-1]`）与回复（`messages[-1]`）按气泡独立脱敏（不跨 `<sep>` 粘连，保留 `messages[0]` 不变），依次将邮箱、链接、身份证、银行卡、手机号、座机、微信 / QQ 号、地址、10 位以上长编号替换为 `<手机号>` 等占位符。
- 通过 `--names` 传入已知姓名列表（每行一个，长度 ≥2）替换为 `<姓名>`。
- 通过 `--blocked` 传入禁用词列表（每行一个），员工回复（`messages[-1]`）命中禁用词则整条样本丢弃。

### ⑤ 打分（`data/score.py`、`data/intents.txt`）

并发调用 OpenAI 兼容接口（`--workers` 默认 `8`，按请求内容哈希缓存至 `llm_cache/`），每条样本输出以下字段：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `quality` | `1–5` 整数 | 处理质量：`5` 切中问题、给答案或推进下一步；`4` 处理正确但略有欠缺；`3` 接住了话但没推进；`2` 答非所问、生硬、推诿；`1` 看不懂或内容有错。“好的”“收到”等短回复在合适语境下不扣分 |
| `style` | `1–5` 整数 | 这条回复对学习本人说话方式的价值（口头禅、语气词、标点节奏高分；模板话术低分） |
| `situation` | 字符串 | **意图识别**，客户此刻的意图；必须优先从「已有意图清单」原样选用，为空时视为失败样本（`quality=0, style=0, error=...`） |
| `add_more_intention` | `0/1` 整数 | 清单里没有合适意图、由模型自行新增简短抽象意图名（不含人名和数字）填入 `situation` 时为 `1`，否则为 `0`（解析兼容 `true`/`false` 与 `"1"`/`"0"`） |
| `action` | 字符串 | 一句话概括员工采取的动作及做法 |
| `has_facts` | `0/1` 整数 | 回复含价格、政策、补贴、时效、规格等事实性信息时为 `1`，否则为 `0`；本次仅做标记，后续集中交给 LLM 核对处理（解析兼容 `true`/`false` 与 `"1"`/`"0"`） |
| `reason` | 字符串 | 不超过 30 字的理由 |

**意图清单与新增流程**：

- 初始清单位于 [`data/intents.txt`](intents.txt)（纳入 git，不含个人信息），每行一个意图，可通过 `--intents` 指定其他文件。
- 打分结束后，所有 `add_more_intention=1` 的新意图按名称汇总出现次数写入 `new_intents.json`，并同步记入 `report.json`。
- 管线**不会自动改写** `data/intents.txt`，新增意图由人工审核后手动并入。

### ⑥ 归纳（`data/persona.py`、`data/cli.py`）

- **本地风格统计**（`style_stats`）：统计回合与气泡字数分位、多条连发比例、气泡内多行比例、句末标点、语气词、表情比例、称呼、开场/收尾、跨会话复现的 2–6 字惯用语（会话数 ≥6 时至少出现在 3 个会话，否则至少 2 个，排除数字与占位符），并自动从 AI 腔禁用表中剔除员工本人使用 ≥2 次的说法。
- **风格规则**（`llm_style_rules`）：按 `style * 2 + quality` 降序取前 25 条样本，交由 LLM 归纳 5–8 条可执行语言习惯写入 `persona.md`；未启用 LLM 或失败时使用本地统计规则（`stats_rules`）。
- **处理规则**（`llm_handling_rules`）：筛选 `quality >= 4` 且 `situation`、`action` 非空的样本（随机打乱后最多取 300 条），合并同类「意图 → 做法」，仅保留支持记录 `>= 2` 次的规则写入 `playbook_draft.md`。
- **口吻素材**（`pick_examples`）：保留回复（`messages[-1]`）去空白字数 `<= p90 * 1.2`（无 p90 时默认 `200 * 1.2`）的样本；已打分时额外要求 `quality >= 4` 且 `style >= 3`，按 `quality + style` 降序取最多 300 条，且每种 `situation` 最多占 10%（`max(3, limit // 10)`），输出与 `samples.jsonl` 相同的结构。
- **SFT 可用计数**（`data/cli.py`）：不再单独写 `sft_candidates.jsonl`；启用 LLM 打分时，在 `report.json` 记录 `sft_ready`（满足 `quality >= --sft-min-quality` 且 `has_facts == 0` 且无 `error` 的条数）。

## 训练主文件：`samples.jsonl`

`samples.jsonl` 是唯一的训练主文件，每行采用 OpenAI `messages` 格式存储对话，并把打分字段写在同一行（不再包含 `context` / `reply` / `bubbles`）：

- **基础字段**（`ingest` 即产出，`--no-llm` 模式同样具备）：
  - `id`：样本唯一 ID（SHA-256 前 16 位）
  - `conversation_id`：所属会话 ID
  - `time`：员工回复时间（精确到分钟）
  - `messages`：OpenAI 对话数组，`messages[0]` 为 `system`，`messages[1:-1]` 为上下文（首条必为 `user`），`messages[-1]` 为待评价的员工回复（`assistant`）
- **打分字段**（启用 LLM 打分后追加到同一行）：
  - `quality`、`style`、`situation`、`add_more_intention`、`action`、`has_facts`、`reason`
  - 打分失败时写入 `quality: 0`、`style: 0`、`error`

### SFT 筛选与 DPO 扩展

直接从 `samples.jsonl` 按需筛选 SFT 数据（例如 `quality >= 4` 且 `has_facts == 0`，只取 `messages`）：

```python
import json
from pathlib import Path

with Path("data/out/<名称>/samples.jsonl").open(encoding="utf-8") as f:
    sft = [
        {"messages": row["messages"]}
        for row in map(json.loads, f)
        if not row.get("error") and row.get("quality", 0) >= 4 and row.get("has_facts") == 0
    ]
```

后续如需构造 DPO 偏好数据，也可直接基于同一份 `samples.jsonl`，按 `situation` 将同情境下的高分与低分回复配对。

## 产物清单（`data/out/<名称>/`）

| 文件 | 用途 |
| :--- | :--- |
| `samples.jsonl` | **唯一训练主文件**：OpenAI `messages` 格式对话 + 同行打分字段 |
| `persona.md` | 说话方式与硬性约束（身份部分待人工填写） |
| `style_stats.json` | 本地风格统计数据，兼作风格评测基准 |
| `examples.jsonl` | 口吻素材（与 `samples.jsonl` 相同结构；打分后只收 quality≥4、style≥3 的样本），只用于生成静态 Voice Profile，在线回复不检索 |
| `playbook_draft.md` | 同类出现 ≥2 次的处理规则草稿（启用 LLM 且有规则时生成，人工审核后并入 `playbook.md`） |
| `new_intents.json` | `add_more_intention == 1` 的新增意图及出现次数汇总（启用 LLM 时生成） |
| `report.json` | 消息数、会话数、会话层近似去重统计（`duplicate_conversations`：字符 5-gram + MinHash 128，默认阈值 `0.8`，保留消息更多者）、样本数、样本层回复近似重复统计（`near_duplicate_replies`，暂只统计不删除）、脱敏统计、打分分布、`sft_ready` 计数、新意图汇总及模型用量 |
| `llm_cache/` | 按请求内容哈希的 LLM 响应缓存，重跑不重复计费 |

## 用法命令

```bash
# 仅跑切分、脱敏与本地统计（不调用模型）
.venv/bin/python -m data.cli \
  --input data/raw/<名称> \
  --out data/out/<名称> \
  --no-llm

# 完整管线（含 LLM 打分与归纳）
export LLM_BASE_URL=https://<OpenAI 兼容服务>/v1
export LLM_API_KEY=<你的密钥>
export LLM_MODEL=<模型名>

.venv/bin/python -m data.cli \
  --input data/raw/<名称> \
  --out data/out/<名称> \
  --intents data/intents.txt \
  --names names.txt \
  --blocked blocked.txt \
  --merge-minutes 2 \
  --max-context-turns 6 \
  --max-per-conversation 1000 \
  --sft-min-quality 4 \
  --workers 8
```

常用可选参数：`--text-only`（丢弃所有非文字占位消息）、`--dedupe-threshold`（会话近似去重与回复近似统计的 MinHash Jaccard 阈值，默认 `0.8`）。

## 隐私约束

- `data/raw/` 与 `data/out/` 含客户与员工个人信息及其衍生数据，已在 `.gitignore` 中忽略，**严禁提交到 git、打印正文或外发**。
- `data/intents.txt` 仅含抽象意图名称，不含个人信息，纳入 git 管理。
