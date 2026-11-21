<p align="center">
  <img src="assets/logo.png" alt="Personal Career Agent Logo" width="128" />
</p>

# B2B RSI Agent

融合 **[Linger](https://github.com/simplexai-labs/linger)** 与 **[Hermes Agent](https://github.com/NousResearch/hermes-agent)** 核心思路的轻量级 B2B Agent 框架，内置**从无参数进化到模型权重训练的三层 RSI（Recursive Self-Improvement，递归自我改进）飞轮**。

## 核心设计原则

- **短平快、零数据库起步**：全部业务状态、记忆、规则、技能与训练样本均以可读文件（Markdown / JSON / JSONL）落盘，Git 原生可追踪，调试零黑盒。
- **审批流即数据飞轮（HITL as Data Engine）**：不靠纯聊天窗口交互，而是以 **Inbox Diff 审批流** 为核心；人类的每一次“批准 / 改 Diff / 打回”同时完成业务风控与高质量训练样本采集。
- **分层自我进化**：按更新成本由轻到重拆为 **规则（Rule）→ 技能（Skill）→ 模型权重（LoRA）** 三层闭环，配合固定评测集防止越改越歪。
- **万物皆插件**：借鉴 DeepSeek Harness（DSH）的设计，渠道、模型、技能包、工具、知识源、UI 面板、进化器、训练器全部是可热插拔的插件，核心只保留事件总线与插件注册中心。

---

## 三层 RSI 飞轮架构

```mermaid
flowchart TD
    E["外部业务输入<br/>(邮件 / 会议纪要 / 客户消息)"] --> W["更新实体档案<br/>workspace/clients/*.md"]
    W --> A["Agent 推理与提案生成<br/>常驻读取 playbook.md + 按需加载 skills/*/SKILL.md"]
    A --> I["Inbox 人工拍板<br/>批准 / 改 Diff / 打回 / 直接下指令"]

    I -->|"显式直说 (当场生效)"| D["实时直通更新<br/>通用 → playbook.md ｜ 单个SOP → skills/*/SKILL.md"]
    I -->|"隐式行为 (改Diff / 普通打回)"| N["记入 clues.json → 夜间统一整理<br/>同类满 ≥2 次才修改 playbook.md 或 skills/*/SKILL.md"]
    I -->|"批准轨迹 & 修改前后对比"| L3["Layer 3 · 模型权重训练 (周/月级)<br/>trajectories/{sft,dpo}.jsonl → LoRA 微调"]

    D --> G{"防退化评测门<br/>evals/ 回归测试"}
    N --> G
    L3 --> G
    G -->|"涨分晋级 / 跌分回滚"| A
```

### Layer 1 & Layer 2 统一机制：无参数进化的「2×2 矩阵」

将 **存储边界（去哪）** 与 **触发时机（何时生效）** 彻底正交统一，共用同一套底层状态机，既保证白天交互零延迟，又防止单次偶发特例污染全局规则或改坏 SOP：

| 信号强度 \ 作用范围 | **全局通用约束 → `Rule` (`playbook.md`)**<br/>*每次对话常驻加载（语气、红线、通用偏好）* | **单个业务流程 → `Skill` (`skills/*/SKILL.md`)**<br/>*仅命中 60 字目录时按需加载（多步 SOP 与专属避坑）* |
| :--- | :--- | :--- |
| **显式直说**<br/>*(明确指出“记住以后…”、“存成/修改某SOP”)* | **实时直通**：跳过观察池，当场写入或覆写 `playbook.md` | **实时直通**：当场新建或原地修补对应的 `skills/<name>/SKILL.md` |
| **隐式行为**<br/>*(未明说规则，仅改了 Diff、普通打回或默默跑通流程)* | **夜间整理（满 ≥2 次晋升）**：白天先记入 `clues.json`，晚上批处理归纳；同类出现 ≥2 次才正式写入 `playbook.md` | **夜间整理（满 ≥2 次晋升）**：白天先记入 `clues.json`，晚上批处理归纳；同一流程跑通或同类修补出现 ≥2 次才新建/修改 `skills/<name>/SKILL.md` |

*(注：单客户的一次性状态变更，如“客户下周休假”，直接更新 `clients/*.md`，不进入 `clues.json`。)*

### Layer 3 · 模型权重蒸馏与训练（借鉴 Hermes `Trajectory Compression` + SFT / DPO / RL · 周/月级）
将高频消耗的“大模型推理 + 长上下文规则 + 人类调教直觉”内化进自家轻量模型权重：
- **SFT 黄金轨迹（`sft.jsonl`）**：对人工直接点击 `批准` 的执行记录进行 **Trajectory Compression**（剪除中间试错与冗余绕路，仅保留干净最优调用链）；
- **DPO 偏好样本（`dpo.jsonl`）**：当人工在 Inbox **修改 Diff 后批准**，自动落盘天然偏好对 `(prompt, rejected=Agent原稿, chosen=人工定稿)`；
- **可验真强化学习（GRPO / RL，进阶）**：针对工具 Schema 合法性、未编造档案外数字/日期等客观指标，用规则打分器直接提供奖励信号；
- **离线微调闭环**：定期基于 `trajectories/` 训练 7B/14B/32B LoRA（Mac 本地可用 `MLX-LM`，GPU 环境可用 `Unsloth / TRL`），通过评测门后热切换回在线服务。

### 防退化安全阀（`evals/` 回归门禁）
任何自动进化的系统都必须绑定回归评测集（哪怕初期只有 15–20 条真实历史 Case）：
- 无论是更新 `playbook.md`、修订 `skills/*/SKILL.md`，还是挂载新训练的 LoRA 权重，上线前一律运行 `evals/eval_runner.py`；
- 核心指标（事实准确率、规则遵循率、格式合规率）不降才放行，退化则自动回滚。

---

## 核心模块

### 1. 插件内核（借鉴 DSH 的设计，不依赖其运行时）

DSH 为 TypeScript 实现且仍处开发者预览期，本项目训练链路为 Python，因此用 Python 自写一个轻量插件内核，只借鉴其设计：

- **内核只做四件事**：事件总线（`message.received` / `reply.drafted` / `review.done` …）、Context（插件注册与卸载）、服务注入（插件间互相提供与依赖能力）、配置合并。
- **8 类插件**：`channel` 渠道 · `model` 模型 · `skill-pack` 技能包 · `tool` 工具 · `knowledge` 知识源 · `ui-panel` 界面面板 · `evolver` 进化器 · `trainer` 训练器。每个插件用 `plugin.yaml` 声明类型、提供的服务、依赖与配置格式。
- **生命周期**：`apply(ctx)` 注册，`dispose()` 清理，从而支持热插拔。
- **三层配置**：Bundle（一组插件）→ Profile（一套部署用哪些 Bundle，如“客服版”“内部助手版”）→ Patch（按 ID 覆盖单项配置）。
- 参考：DeepSeek Harness 架构、Cordis / Koishi 的 Context 与服务注入、AstrBot 插件机制、pytest 的 pluggy 钩子。

### 2. Agent 人格

- `persona.md` 常驻 system prompt：身份、语气、红线、不知道时如何回答、何时转人工。
- 与 `playbook.md` 分离：人格基本不变，规则持续进化。
- 同一人格按渠道用 Patch 做语气差异（QQ 口语、邮件正式）。

### 3. Wiki 知识库

- Markdown 每主题一页（产品、价格、流程、FAQ），YAML 头部记录生效日期、来源、负责人；客户档案沿用 `clients/*.md`。
- 检索：BM25 + 向量检索，向量库用 LanceDB / sqlite-vec 等文件型方案，保持零独立数据库。
- 回复必须引用 wiki 页面，引用不到即转人工；“无编造”同时作为评测指标。
- 参考：Linger 的实体化 Markdown wiki 与夜间分段更新（每条修改与原页面对照检查后才写入）。

### 4. 渠道网关（自写，功能对标 AstrBot）

| 组件 | 做法 | 借鉴 |
| :--- | :--- | :--- |
| 适配器基类 | `ChannelAdapter`：`start/stop`、`to_message(raw)` 转统一格式、`send(session, chain)` 发出、`meta()` 声明能力（图片 / 群聊 / Markdown / 流式） | AstrBot `core/platform/platform.py`、Hermes `gateway/platforms/base.py` |
| 注册 | `@register_channel("feishu", config_schema=...)`，界面按配置格式自动生成表单；开关即插件加载 / 卸载 | AstrBot `register.py` |
| 统一消息 | 消息链 `[Text, Image, At, Reply, File]` + 会话 ID `platform:chat_type:chat_id` | AstrBot `astrbot_message.py`、`message_session.py` |
| 接入方式 | webhook / WebSocket 长连接 / 轮询 | AstrBot `webhook_server.py` |
| 可靠性 | 事件 ID 去重、双符号分段投递（`<sep>` 拆多条气泡 + 字数比例打字延迟，气泡内保留 `\n`）、限流重试、发送账本 | Hermes `webhook_coalesce`、`base_chunking`、`base_delivery_ledger` |

渠道顺序：API（OpenAI 兼容 `/v1/chat/completions` + 带客户身份的 `/api/messages`）→ 飞书（WebSocket 长连接，本地无需公网 IP）→ QQ 官方机器人 → 其他。QQ 个人号（OneBot / NapCat）有封号风险，放最后。人工在控制台的回复走同一适配器的 `send()` 回到原平台。

### 5. 客服控制台（参考 Chatwoot）

- 三栏布局：左侧会话列表 · 中间聊天 · 右侧客户资料（点击客户展开）。
- 数据模型参考 Chatwoot：Contact / Conversation / Inbox（渠道）/ Message / 标签 / 自定义字段。
- 每个会话三种模式：全自动 · AI 草稿人工批准 · 人工接管；“修改后批准”自动产出 DPO 偏好对。
- 界面只做四页：收件箱、客户、知识与技能、设置；风格参考 Linger 的单页审批流。
- 不直接部署 Chatwoot：其 Rails + Postgres + Redis 栈过重，且不支持飞书 / QQ。

### 6. Skill / Rule 持续进化（Linger 管 Rule，Hermes 管 Skill）

| 动作 | 触发信号（来自控制台） | 机制 |
| :--- | :--- | :--- |
| 新建 / 修改 Rule | 人工明说当场生效；人工改草稿先记线索，同类满 2 次生效 | Linger Dreaming（Clue → Rule），即上文 2×2 矩阵 |
| 新建 / 修补 Skill | 每 N 轮对话或 N 次工具调用，后台另起 Agent 副本重放对话，判断是否需要保存或更新 skill；流程被人工接管或改写、同一流程跑通 ≥2 次 | Hermes `agent/background_review.py` |
| 合并 / 归档 Skill | 空闲时（约每周）按使用时间流转：14 天未用标过期、30 天归档；只归档不删除；置顶 skill 豁免；相似 skill 由 LLM 提出合并 | Hermes `agent/curator.py` |
| 所有变更 | 上线前跑 `evals/`，跌分回滚 | 防退化评测门 |

Skill 采用 Anthropic Agent Skills 的 `SKILL.md` 格式，记录调用次数、成功率与最后修改原因，作为合并与归档依据。客服场景额外的线索信号：人工接管、客户反复追问、客户要求转人工。

### 7. 员工聊天记录与模型训练

员工记录**先整理知识，再拿来训练**——直接全量 SFT 会学进错误、过时价格与情绪化回复。用法优先级：抽知识进 wiki → 挑典型对话做评测集 → 筛少量高质量对话做 SFT。

- **选择性 SFT 流程**：解析并按会话切分 → 脱敏（Microsoft Presidio + 中文手机号 / 身份证 / 地址规则）→ 质量打分（是否解决、客户情绪变化、LLM 评审、与当前 wiki 是否一致）→ 去重 → 按场景配比只留高分 → 用当前 wiki 事实改写过时信息。借鉴 Hermes 轨迹压缩与 LIMA “少而精”。
- **日常 DPO**：控制台 `(Agent 原稿, 人工定稿)` 偏好对；也可让 AI 出两个候选由人工二选一。
- **工具**：LLaMA-Factory（中文友好，SFT / DPO 均支持）、TRL / Unsloth（GPU）、MLX-LM（Mac 本地）。
- **上线**：新权重作为新的模型插件，通过评测门后灰度切换。
- **前提**：若推理只用云端 API，权重训练需服务商提供微调接口，或另行部署可训练的开源模型。

#### 已实现：聊天记录处理与人设形成（`data/`，纯标准库）

```bash
# 原始导出放 data/raw/（不入库）；不调用模型时加 --no-llm
export LLM_BASE_URL=https://<OpenAI 兼容服务>/v1 LLM_API_KEY=... LLM_MODEL=...
python3 -m data.cli --input data/raw/<员工> --out data/out/<员工> --names names.txt
```

| 步骤 | 文件 | 做法 |
| :--- | :--- | :--- |
| 读取与切分 | `data/ingest.py` | 支持微信导出 CSV（WeClone 通用 CSV 同款列，`is_sender=1` 为员工）和通用 CSV / JSONL；图片、语音、表情包、文件、链接、转账等非文字消息保留为 `[图片]` 这类占位符（去掉路径和标题），只有占位符的回复不成样本，加 `--text-only` 则整条丢弃；采用**双符号分离**：单条气泡内部保留普通 `
` 排版换行，同一人 2 分钟内连发的多条气泡用 `<sep>` 合并为一个回合（`split_bubbles` 供下游网关按渠道拆包或合成），30 分钟无消息切为新会话，每个员工回合带最近 6 个回合上下文成为一条样本；`--max-per-conversation`（默认 1000）限制单个联系人的样本数，避免一个人主导人设 |
| 脱敏 | `data/redact.py` | 按气泡独立脱敏（避免跨 `<sep>` 粘连）：手机、座机、身份证、银行卡、邮箱、链接、微信 / QQ 号、地址、长编号替换为占位符；已知姓名用 `--names` 传入；`--blocked` 命中的回复整条丢弃 |
| 打分 | `data/score.py` | 一次请求同时给出处理质量、风格价值、情境 → 动作、是否含事实；先看处理对不对，再看像不像 |
| 人设 | `data/persona.py` | 本地统计（句长、`<sep>` 拆条比例、气泡内多行比例、句末标点、语气词、跨会话复现的惯用语、称呼、表情）+ LLM 风格规则 + 代表性 Few-shot 示范；AI 腔禁用表自动剔除员工本人常用的说法 |
| 打分 | `data/score.py` | 一次请求同时给出处理质量、风格价值、情境 → 动作、是否含事实；先看处理对不对，再看像不像 |
| 人设 | `data/persona.py` | 本地统计（句长、`<sep>` 拆条比例、气泡内多行比例、句末标点、语气词、跨会话复现的惯用语、称呼、表情）+ LLM 风格规则 + 代表性 Few-shot 示范；AI 腔禁用表自动剔除员工本人常用的说法 |

产物（`data/out/<员工>/`）：`persona.md`（说话方式与硬性约束，身份部分待人工填写）、`playbook_draft.md`（同类 ≥2 次的处理规则草稿，审核后并入 `playbook.md`）、`examples.jsonl`（动态示范库）、`sft_candidates.jsonl`（质量 ≥4 且不含事实的 SFT 候选）、`style_stats.json`（风格评测基准）、`report.json`（条数、脱敏统计、模型用量）。模型请求按内容缓存，重跑不重复计费。

---

## 极简目录骨架

采用 **Python（FastAPI）+ React（Vite + Tailwind）** 同栈打通在线推理、渠道网关、轨迹压缩、回归评测与离线训练：

```text
.
├── workspace/                    # 全透明业务状态与无参数记忆
│   ├── persona.md                # Agent 人格（常驻加载，基本不变）
│   ├── playbook.md               # 生效中的全局通用业务规则（常驻加载，持续进化）
│   ├── skills/*/SKILL.md         # 单个业务流程的多步 SOP 技能（目录按需加载）
│   ├── wiki/*.md                 # 知识库：产品 / 价格 / 流程 / FAQ
│   ├── clients/*.md              # 客户档案（YAML 头部存阶段/截止日，正文存事实与自动 Change Log）
│   ├── clues.json                # 隐式信号观察池（待晋升的 Rule 与 Skill 线索）
│   └── inbox.json                # 待人工拍板的提案队列（草稿 / Diff / 溯源）
│
├── core/                         # 插件内核：事件总线 / Context / 服务注入 / 配置合并
├── plugins/                      # 万物皆插件，每个目录一个 plugin.yaml
│   ├── channels/                 # api / feishu / qq …（ChannelAdapter）
│   ├── models/                   # 云端 API / 本地 MLX / vLLM / 自训 LoRA
│   ├── knowledge/                # wiki 检索
│   ├── evolvers/                 # review（拍板处理）/ dreaming（Rule）/ curator（Skill）
│   └── trainers/                 # SFT / DPO
├── profiles/                     # Bundle / Profile / Patch 配置
│
├── data/                         # 员工聊天记录清洗、脱敏、打分（原始数据不入库）
├── trajectories/                 # 训练样本
│   ├── sft.jsonl                 # 筛选后的员工对话 + 压缩后的批准轨迹
│   └── dpo.jsonl                 # 人工修改产出的 (rejected, chosen) 偏好对
├── evals/                        # 防退化评测门禁
│   ├── cases.jsonl               # 固定业务回归测试集
│   └── eval_runner.py
│
└── web/                          # 客服控制台：收件箱 / 客户 / 知识与技能 / 设置
```

---

## 开发阶段划分（每个阶段都能独立跑通）

| 阶段 | 本阶段只加什么 | 完成验收标准 |
| :--- | :--- | :--- |
| **P0 · 插件内核 + 人格 + API 渠道** | `core/`、`persona.md`、一个模型插件、API 渠道插件、`profiles/` | curl 调接口得到带人格的回复；改配置即可启停插件，无需改代码 |
| **P1 · Wiki + 客户档案 + 客服控制台** | `wiki/` 检索、`clients/*.md`、三栏控制台、三种会话模式 | 网页看到会话，点击客户右侧弹出资料；AI 草稿可批准 / 修改 / 打回；回复带 wiki 引用 |
| **P2 · 自写渠道网关** | `ChannelAdapter` 基类 + 注册机制 → 飞书 → QQ 官方机器人 | 飞书 / QQ 消息进入同一收件箱，人工回复发回原平台；界面一键启停渠道 |
| **P3 · Skill / Rule 持续进化 + 评测门** | `review` 采集埋点、`dreaming`（Rule）、`background_review` + `curator`（Skill）、`evals/` | 同类修改两次自动长出新 Rule；流程跑通自动生成 Skill；闲置 Skill 自动归档；注入冲突规则被评测拦截回滚 |
| **P4 · 员工聊天记录数据工程** | `data/` 清洗、脱敏、知识抽取、评测集、SFT 样本筛选 | wiki 明显扩充；产出干净的 `sft.jsonl` 与评测集 |
| **P5 · 离线训练：一次 SFT + 日常 DPO** | `plugins/trainers/`、自训模型插件 | 新权重通过评测门后作为模型插件热切换上线，三层飞轮闭环 |

控制台（P1）越早上线，DPO 偏好数据越早开始积累；P4 的“知识抽取进 wiki”可从 P1 起并行。

---

## 参考致敬

- [simplexai-labs/linger](https://github.com/simplexai-labs/linger)：实体化 Markdown Wiki、夜间分段更新与 `Dreaming`（Clue → Rule）机制（本项目采用 Clean-room 独立实现）。
- [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent)：后台复盘（`background_review`）、Skill 整理器（`curator`）、渠道适配器基类与 Trajectory Compression。
- [AstrBotDevs/AstrBot](https://github.com/AstrBotDevs/AstrBot)：多平台适配器、注册机制与统一消息事件（渠道网关自写，功能对标）。
- [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)：“万物皆插件”与 Profile / Bundle / Patch 配置设计。
- [chatwoot/chatwoot](https://github.com/chatwoot/chatwoot)：客服三栏布局与 Contact / Conversation / Inbox 数据模型。
