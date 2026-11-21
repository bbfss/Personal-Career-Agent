# 微信骑手招聘客服的训练与持续改进研究

2026-11-21 核对公开文档、源代码与报告。将产品运行中的规则、记忆和技能更新，与通过 SFT、DPO 或 RL 更新权重分别核对。产品评测数字沿用原作者口径。项目建议、配比及验收阈值均标为「推断」。

## 1. Linger

[官方网站](https://heylinger.com/)和[文档站](https://docs.heylinger.com/)对应 [simplexai-labs/linger](https://github.com/simplexai-labs/linger)。公开技术说明集中在仓库的 docs 和 Releases。核对的官网、文档索引和项目主页没有列出独立博客。 [官方文档索引](https://docs.heylinger.com/llms.txt) · [发布记录](https://github.com/simplexai-labs/linger/releases)

### 架构与工具

```mermaid
flowchart LR
  U["浏览器或桌面端"] <--> T["TeamHub 与 PostgreSQL"]
  T <--> N["Node 服务 · Agent Service / Wiki / Memory"]
  T <--> D["本机 Computer Daemon · 出站 WebSocket"]
  D --> R["Claude Code / Codex / Pi"]
  R <--> M["本地推理或远程模型端点"]
  R --> C["teamhub CLI"]
  C <--> T
  R --> G["本机工具与适用的权限检查"]
  G --> A["Shell / 桌面 Cua / Chrome Playwright"]
  N --> D
```

Room、Task 或 Document 内的一名 Agent 对应一个 Context 和工作目录。Daemon 按 Context 排队，把消息和文件交给运行时。运行时直接请求模型，走自己原有的工具循环。协作、任务、知识检索和连接器操作通过 `teamhub` CLI 回到服务端，命令定义同时生成帮助、schema 和权限清单。桌面与浏览器通过本机 MCP 工具，连接器通过 Composio。文档区分确定性检查、可选 LLM 审查和外部写入确认，并标明 Pi 不经过该模型审查。 [架构说明](https://docs.heylinger.com/developers/architecture.md) · [CLI 定义与扩展](https://docs.heylinger.com/developers/teamhub-cli.md) · [审批文档](https://docs.heylinger.com/security/approvals.md)

技能是 `SKILL.md` 加引用和资源，可用内置技能或从 GitHub 安装并分配给 Agent。比如 `proactive-response` 定义何时跟进及如何准备提醒，与 nightly Dreaming 生成的用户规则一起用于主动决策。公开的 Dreaming 实现将学习产物写入规则表。 [技能文档](https://docs.heylinger.com/skills/overview.md) · [打包技能](https://docs.heylinger.com/developers/build-a-skill.md) · [内置主动提醒技能](https://github.com/simplexai-labs/linger/tree/main/skills/builtin/proactive-response) · [Dreaming 源码](https://github.com/simplexai-labs/linger/blob/main/apps/node-services/src/memory/proactive-dreaming.ts)

### 模型、窗口与评测

- 公开交付的是模型选择、量化和推理。硬件目录列出 Spark-X2.6-4B、Qwen3.6-35B-A3B、Qwen3.8-27B 等现成模型。所查资料没有披露 Linger 自有模型的训练语料、清洗、SFT/LoRA/DPO/RL 顺序、风格/工具/通用数据比例或训练窗口。安装器的 64K 及以上共享上下文是推理配置，受模型、量化、内存和并发槽影响。 [本地推理](https://docs.heylinger.com/models/local-inference.md) · [硬件目录](https://docs.heylinger.com/hardware/compatibility.md) · [仓库说明](https://github.com/simplexai-labs/linger)
- Agent 记忆从最近成功运行中的消息和工具调用提取候选，文档给出每 5 次成功运行提取、空闲约 6 小时合并的流程，单次提取或合并使用至多一半模型上下文。主动判断使用 20 条消息组成的聊天窗口。Dreaming 另读取主动输出及其后最多 20 条同 Room 消息。 [记忆实现说明](https://github.com/simplexai-labs/linger/blob/main/docs/wiki-and-memory.md) · [运行窗口](https://docs.heylinger.com/knowledge/memory.md) · [主动提醒数据流](https://github.com/simplexai-labs/linger/blob/main/docs/proactive.md)
- 官方公布分硬件、量化、上下文和并发的推理吞吐、自测与安装自检。部分 Mac 数据来自模拟档位。README 的宣传图自报 LoCoMo 记忆问答 95%，该数字没有给出微信风格、客服工具成功率或 Dreaming 前后行为差值。 [基准条件](https://docs.heylinger.com/hardware/benchmarks.md) · [README 原文及图注](https://raw.githubusercontent.com/simplexai-labs/linger/main/README.md)

### 记忆、RSI 与部署

- **已实现的知识更新。** 邮件、聊天、会议与文件进入 Personal Wiki，增量编译实体页面，变更核对来源并保留历史。Agent Memory 把候选合并为跨 Room 的 `MEMORY.md` 和摘要，供同一 Agent 后续会话获取。 [Wiki 与双层记忆](https://github.com/simplexai-labs/linger/blob/main/docs/wiki-and-memory.md) · [个人记忆](https://docs.heylinger.com/knowledge/personal-memory.md)
- **已实现的策略闭环。** 每晚按用户汇总主动提醒、触发来源及后续回复。明确偏好可直接成规则，同类隐式纠正两次可成规则，普通肯定或沉默不计。实现用结构化 schema 校验，规则与待确认线索各最多 20 条，线索保留 14 天，保存新版本和变更说明后清理已处理记录，失败留待重跑。决策读取生效规则，忽略待确认线索。代码保留历史版本，文档称暂时没有规则列表 UI。公开路径可验证到规则产物与单测，未见上线前行为回放门禁或从该数据自动重训权重的流程。 [产品行为](https://docs.heylinger.com/agents/proactive.md) · [源码](https://github.com/simplexai-labs/linger/blob/main/apps/node-services/src/memory/proactive-dreaming.ts) · [单测](https://github.com/simplexai-labs/linger/blob/main/apps/node-services/tests/memory/proactive-dreaming.test.ts)
- **部署。** 支持 Apple Silicon macOS 14+、Windows x64、Linux x64 桌面包和 Docker Compose 自托管。官方本地推理起步档为 Apple Silicon 16 GiB 统一内存，或具备足够系统 RAM 的 NVIDIA 8 GiB，按平台采用 llama.cpp/Metal、llama.cpp/CUDA 或 PolyStrata。Pi 可切到自带 OpenAI 兼容或 Anthropic 端点。公开入口有 Rooms、桌面和语音，连接器文档列出 Slack、邮件等，未核实原生微信或企微收发适配器。 [桌面安装](https://docs.heylinger.com/install/desktop-app.md) · [模型配置](https://docs.heylinger.com/models/local-and-cloud.md) · [硬件](https://docs.heylinger.com/hardware/compatibility.md) · [连接应用](https://docs.heylinger.com/computer/connected-apps.md)

## 2. Hermes

「Hermes」在本题涵盖 Nous Research 的 **Hermes Agent 运行时**、**Hermes 权重系列**和独立 **Self-Evolution** 实验。模型系列另有 Hermes 2 Pro、DeepHermes 等。下文用 Hermes 3/4 报告解释训练，用当前 Agent 主分支核对运行与部署。 [官方产品与模型发布](https://nousresearch.tech/releases) · [Agent](https://github.com/NousResearch/hermes-agent) · [Self-Evolution](https://github.com/NousResearch/hermes-agent-self-evolution)

### 架构与工具

```mermaid
flowchart LR
  U["CLI / Desktop / API / 消息平台"] <--> G["入口与 Gateway 会话路由"]
  G <--> A["AIAgent · prompt / 历史 / 压缩 / 循环"]
  A <--> P["模型适配器与本地或远程端点"]
  A -->|tool calls| T["Registry 与已启用 toolsets"]
  T --> X["原生处理器 / 插件 / MCP"]
  X -->|tool results| A
  A <--> S["SQLite 会话与 FTS5 检索"]
  A --> B["后台记忆与技能审查"]
  B --> K["MEMORY.md / USER.md / SKILL.md"]
  K --> A
  A --> E["离线批量轨迹或可选生产 trace"]
```

`AIAgent` 使用历史、系统上下文和当前 toolset 的 schema 请求模型，执行返回的工具调用，把工具结果追加后再请求模型，最后经入口返回文本。原生 Python 工具通过 `registry.register` 注册名称、JSON Schema、handler、可用性检查与工具集。插件可注册工具和生命周期 hooks，MCP 接入外部工具。技能目录先暴露名称与描述，相关时读取完整 `SKILL.md`，可按平台启用。运行时可压缩长会话，记忆以会话起始快照进入上下文。 [架构](https://hermes-agent.nousresearch.com/docs/developer-guide/architecture) · [添加工具](https://hermes-agent.nousresearch.com/docs/developer-guide/adding-tools) · [插件](https://hermes-agent.nousresearch.com/docs/developer-guide/plugins) · [技能](https://hermes-agent.nousresearch.com/docs/guides/work-with-skills) · [记忆](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory)

### 模型训练

| 项目 | Hermes 3 | Hermes 4 |
| --- | --- | --- |
| 数据来源与清洗 | 筛选已有指令数据与分领域合成数据，参考 Evol-Instruct。过滤空轮次、无效格式、拒答及长度异常样本，优先较强生成模型。 [报告 §3](https://arxiv.org/pdf/2408.11857#page=3) · [公开数据卡](https://huggingface.co/datasets/NousResearch/Hermes-3-Dataset) | DataForge 从 DCLM、FineWeb 种子出发，ModernBERT cosine 0.7 去重，LLM 过滤不完整内容、按 rubric 审题并合成答案。保留部分 Hermes 3 数据。Atropos 针对约千个任务验证器做 rejection sampling，可收多个正确轨迹。 [报告 §2](https://arxiv.org/abs/2508.18255) |
| 配比 | 约 3.90 亿训练语料 tokens，其中 2.70 亿计入输出损失。通用指令 60.6%，领域专家 12.8%，数学 6.7%，角色扮演 6.1%，代码 4.5%，工具/Agent/RAG 合计 4.3%，内容生成 3.0%，引导对齐 2.5%。个人微信风格没有单列。 [报告表 1](https://arxiv.org/pdf/2408.11857#page=3) | 约 350 万 reasoning 样本、160 万 non-reasoning 样本，约 19B 数据集 tokens，reasoning 平均约为其余样本的 5 倍长。表 1 的 56B 是每个尺寸的训练 token 量。未披露个人风格、工具和通用三类的精确占比。 [报告 §2、表 1](https://arxiv.org/abs/2508.18255) |
| 基座与顺序 | Llama 3.1 8B/70B/405B → SFT → 用 LoRA 做 DPO（rank 32、alpha 16、dropout 0.05，覆盖所有线性层）。8B 采用 DPO 结果，70B/405B 因收益小保留 SFT checkpoint。报告未列在线 RL，也未披露 DPO 偏好对构造细节。 [报告 §4.2](https://arxiv.org/pdf/2408.11857#page=5) | Qwen3-14B、Llama 3.1 70B/405B → 首轮 SFT。14B 再用模型自产超长轨迹和首轮样本做长度控制 SFT。70B/405B 未做该阶段。报告把 Atropos 用于采样和评测，未列发布权重的 DPO、LoRA 或在线 RL 阶段。4.3 另以 Seed-OSS-36B-Base 在 Psyche 做分布式后训练。 [报告 §3 及附录 B](https://arxiv.org/abs/2508.18255) · [4.3 官方技术文](https://nousresearch.com/introducing-hermes-4-3/) |
| 上下文与损失 | Llama 3.1 支持 128K。SFT 按 8,192 token 打包，通过 Flash Attention 2 隔离样本，只监督回复和工具调用，遮罩指令与工具结果。 [报告 §4.1](https://arxiv.org/pdf/2408.11857#page=4) | 首轮 16,384 token，First-Fit Decreasing 打包，Flex Attention 隔离样本，只计算 assistant 生成 token 的损失。14B 第二轮用 32K 训练窗口，超长样本重点监督结束思考的标记，兼用首轮样本。 [报告 §3 及附录 B](https://arxiv.org/abs/2508.18255) |
| 训练硬件 | SFT 表列 8B/70B 各 48 张 H100，405B 用 128 张 H100。 [报告 §4.1](https://arxiv.org/pdf/2408.11857#page=5) | 报告使用 192 张 B200，按模型尺寸组合数据并行、张量并行和全分片数据并行。 [报告 §3](https://arxiv.org/pdf/2508.18255#page=6) |
| 评测 | GPT4All、AGIEval、Big Bench、TruthfulQA、IFEval、MT-Bench 等，§2 示范函数调用和 RAG。 [报告 §2、表 4、§5](https://arxiv.org/pdf/2408.11857) | lighteval 跑 AIME、GPQA、MATH-500、IFEval 等，EQBench 做主观项，Atropos 跑 LiveCodeBench 等，经统一推理端点并公开样本与参数。14B 长度干预会影响部分准确率。 [报告 §3.1、§4](https://arxiv.org/abs/2508.18255) · [评测数据](https://huggingface.co/collections/NousResearch/hermes-4-evals-68a72e80ad150b5dcf7586b6) |

**函数调用语料与训练环境。** Hermes 2 Pro 公开的 Function Calling V1 混合单轮、多轮调用、Glaive 清洗数据和 JSON 模式，工具定义、调用、返回分别由模板编码。另有数据作者发布的 51,004 条 ShareGPT 工具推理样本，覆盖单轮、多轮、多步与无合适工具的相关性判断。它适合参考轨迹结构，项目没有披露它在 Hermes 4 中的占比。Hermes 4 报告展示了在一个 assistant turn 中交替生成、执行和回灌工具结果的环境，由程序核对最终答案，并给有贡献的正确调用少量加分。 [V1 数据卡](https://huggingface.co/datasets/NousResearch/hermes-function-calling-v1) · [模板与验证器](https://github.com/NousResearch/Hermes-Function-Calling) · [51k 数据卡](https://huggingface.co/datasets/interstellarninja/hermes_reasoning_tool_use) · [Hermes 4 §2.2.5](https://arxiv.org/abs/2508.18255)

### 记忆、RSI 与部署

- **运行时学习已实现。** `MEMORY.md`、`USER.md` 提供可装入提示词的精简持久信息，SQLite/FTS5 保存并按需搜索历史。复杂任务中可调用 `skill_manage` 生成或修订技能。后台 review 定期提取反复纠正及可复用流程，`/refine` 可触发，`write_approval` 可等待审阅。Curator 保存变更账本，支持归档、恢复。该回路落盘的是文本和状态。 [记忆与审阅](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory) · [后台实现](https://github.com/NousResearch/hermes-agent/blob/main/agent/background_review.py) · [命令](https://hermes-agent.nousresearch.com/docs/reference/slash-commands) · [Curator](https://hermes-agent.nousresearch.com/docs/user-guide/features/curator)
- **轨迹采集已实现。** Batch runner 以任务 JSONL 跑隔离会话，导出 ShareGPT 对话及工具统计。可选 NeMo Relay 给在线会话记录模型、工具参数及结果、重试和耗时，导出 ATIF 供离线分析。渠道实际投递另查网关。 [批量轨迹](https://hermes-agent.nousresearch.com/docs/user-guide/features/batch-processing) · [在线 trace 及覆盖范围](https://hermes-agent.nousresearch.com/docs/integrations/nemo-relay)
- **优化实验与旧训练集成。** 独立 Self-Evolution 仓库实现技能文本实验，支持合成或会话样本，以 DSPy/GEPA 生成候选，分 train/val/holdout、过约束检查、输出基线对照供审阅，完整测试需选 `--run-tests`。工具描述、系统提示词、代码和自动持续发布在该仓库仍为规划。旧版 Hermes 的 Atropos 集成曾支持 OpenAI 端点采样，以及带 token、mask、logprob 的 GRPO/PPO 训练路径。当前 Nous 主分支已移除该集成，独立 Atropos 仓库已归档，Tinker 桥另有仓库。当前 Agent 可采集轨迹，公开材料中未核实从用户反馈到模型权重自动训练、验收和上线的完整闭环。 [实验路线图](https://github.com/NousResearch/hermes-agent-self-evolution) · [实验代码](https://github.com/NousResearch/hermes-agent-self-evolution/blob/main/evolution/skills/evolve_skill.py) · [旧版环境说明](https://github.com/NousResearch/hermes-agent/blob/d36413211449057c28aaaab52a2be5133bc59ef7/environments/README.md) · [主仓移除记录](https://github.com/NousResearch/hermes-agent/pull/26106) · [Atropos](https://github.com/NousResearch/atropos) · [Tinker 桥](https://github.com/NousResearch/tinker-atropos)
- **部署。** CLI、桌面或 Docker 网关可以调用远程 API，桌面和 CLI 也可管理本地 llama.cpp/GGUF，按显存或统一内存选模型。个人微信适配器用腾讯 iLink Bot 和长轮询，二维码绑定的是机器人身份，普通微信群事件通常收不到。企微有 AI Bot WebSocket 和企业自建应用回调两种适配，覆盖的会话以所接入的身份及渠道为准。另有 Telegram、Slack 等。 [安装](https://hermes-agent.nousresearch.com/docs/) · [本地模型](https://hermes-agent.nousresearch.com/docs/user-guide/local-models) · [个人微信](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/weixin) · [企微机器人](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/wecom) · [企微自建应用](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/wecom-callback) · [渠道总览](https://hermes-agent.nousresearch.com/docs/user-guide/messaging)

## 3. WeClone

[官方站](https://docs.weclone.love/)与 [xming521/WeClone](https://github.com/xming521/WeClone) 目前公开两条主线。微调分身学习本人回复，画像管道提炼可审阅的结构化记忆，另有独立的云代理子目录。 [项目现状与路线图](https://github.com/xming521/WeClone/blob/master/README_zh.md)

### 架构与工具

```mermaid
flowchart LR
  I["聊天导出 · Telegram 或通用 CSV"] --> D["make-dataset · 合并 / 配对 / 清洗"]
  D --> S["LLaMA Factory · SFT + LoRA"]
  S --> A["FastAPI /v1 · 基座与适配器"]
  A <--> B["AstrBot / LangBot / 渠道"]
  I --> P["build-profile · 分段 / 画像 / 事件"]
  P --> R["网页审阅 · 版本与隐私级别"]
  P --> V["可选语言风格抽取"]
  R --> M["MCP 只读或导出摘要"]
  M --> E["外部个人助手"]
```

微调路径读聊天数据、产出训练文件及 adapter，再通过 `/v1` 被 Bot 框架调用。项目明确要求部署微调分身时关闭 AstrBot 工具。画像路线上，外部助手可调用两个只读 MCP 工具，`weclone_profile` 返回获批摘要，`weclone_search` 检索授权范围内的事实记录，可包含待审条目并排除驳回项。工具执行、技能、插件循环属于调用方的 Agent 或 Bot 框架。 [微调](https://github.com/xming521/WeClone/blob/master/docs/zh/finetune.md) · [机器人](https://github.com/xming521/WeClone/blob/master/docs/zh/chatbot.md) · [画像与 MCP](https://github.com/xming521/WeClone/blob/master/docs/zh/profile.md)

### 模型训练

- **数据与清洗。** 主线文档列 Telegram 原生导入，其他来源可转通用 CSV，包含已经结构化的微信导出。默认训练文本，可配置图片及 Qwen2.5-VL-7B-Instruct。Presidio 和自定义禁用词处理个人信息，默认关闭 LLM 打分，可按 1–5 分设置阈值，Linux vLLM 离线或 OpenAI 兼容 API 在线执行，线上打分与图片转文字会发数据给所配服务。 [准备数据](https://github.com/xming521/WeClone/blob/master/docs/zh/data.md) · [预处理](https://docs.weclone.love/zh/docs/deploy/data_preprocessing) · [配置模板](https://github.com/xming521/WeClone/blob/master/settings.template.jsonc) · [数据流向](https://github.com/xming521/WeClone/blob/master/docs/zh/security.md)
- **窗口与配比。** 默认合并同一说话人连续 2 分钟内的消息，按 5 分钟相邻间隔组织问答，保留按角色交替的消息，代码可在同一样本附上多组问答，提供字符上限和训练 `cutoff_len=2048`。本人发言进入 assistant，部分开场样本用特殊标记，时间与关系可选注入 system。默认构建链路输入为所选个人聊天，未提供独立工具轨迹或通用指令的混配比例。画像风格抽取用另一条会话段流程，仅度量本人发言，可用本地 LTP 和 LLM 做表面统计、语义标注与分层抽样。 [预处理](https://docs.weclone.love/zh/docs/deploy/data_preprocessing) · [QA 源码](https://github.com/xming521/WeClone/blob/master/weclone/data/qa_generator.py#L200) · [配置模板](https://github.com/xming521/WeClone/blob/master/settings.template.jsonc) · [风格抽取](https://github.com/xming521/WeClone/blob/master/docs/zh/style.md)
- **顺序与评测。** 默认 Qwen2.5-7B-Instruct → LLaMA Factory 的 SFT LoRA，模板 rank 8、两轮，可改用 4-bit QLoRA、继续训练已有 adapter。公开默认流程未列 DPO 或 RL。用 webchat demo 调采样、用 `test-model` 跑日常问题并落盘人工看回复。风格抽取报告描述原语料的表达特征，未提供分身对比总分。公开文档没有工具成功率或上线验收基线。 [训练与评测](https://github.com/xming521/WeClone/blob/master/docs/zh/finetune.md) · [测试实现](https://github.com/xming521/WeClone/blob/master/weclone/eval/test_model.py) · [风格统计口径](https://github.com/xming521/WeClone/blob/master/docs/zh/style.md)

### 记忆、RSI 与部署

- **已实现。** `build-profile` 通过 Codex 或 OpenAI 兼容端点，将聊天按联系人和会话分段，抽取画像与事件、按领域和主题归纳，保留来源、时间和隐私级别，支持认领、编辑、驳回与切换画像版本。画像重建和手动继续训练已有 adapter 都有入口。官方仍把结合画像、记忆和语言风格实时驱动的 Agent 分身标为开发中。主线未公开从生产轨迹自动形成新技能、重训和门禁发布的闭环。 [画像管道](https://github.com/xming521/WeClone/blob/master/docs/zh/profile.md) · [继续训练配置](https://www.weclone.love/zh/docs/config/weclone-config) · [官方路线图](https://docs.weclone.love/en/)
- **本地与渠道。** 官方估算 7B LoRA 约需 16 GB VRAM，4-bit QLoRA 约 6 GB，主线训练文档以 NVIDIA/CUDA 为主，支持 DeepSpeed 多卡，加密模式下暂不支持分布式训练。服务以 LLaMA Factory ChatModel 提供 OpenAI 兼容 API，vLLM 也用于可选的本地打分。AstrBot/LangBot 对接 Telegram、Discord、Slack、飞书等，仓库渠道表另列基于 openclaw-weixin 的个人微信路径。所查主线文档未列企微外部客服的原生接入。 [安装](https://github.com/xming521/WeClone/blob/master/docs/zh/installation.md) · [训练硬件](https://github.com/xming521/WeClone/blob/master/docs/zh/finetune.md) · [推理实现](https://github.com/xming521/WeClone/blob/master/weclone/server/api_service.py) · [渠道](https://github.com/xming521/WeClone/blob/master/docs/en/chatbot.md)
- **云代理子项目。** `weclone-cloud` 复用数据处理，可调用兼容 API 打分、选真实示例形成人设提示词、导出训练与验证 JSONL，有支持微调接口的提供方才能提交云训练任务。其 Windows/Docker 微信部署是单独路径，说明同样要求关闭工具，并提示个人号协议接入风险。 [子项目说明与限制](https://github.com/xming521/WeClone/tree/master/weclone-cloud)

## 4. 横向比较

| 工程问题 | Linger | Hermes | WeClone |
| --- | --- | --- | --- |
| 学到个人表达 | 偏好规则与可检索记忆，未公开风格 LoRA。 [记忆](https://docs.heylinger.com/knowledge/memory.md) | 可配置人格和记忆，模型报告给通用训练配方。 [运行时文件](https://hermes-agent.nousresearch.com/docs/user-guide/which-file-does-what) · [模型报告](https://arxiv.org/abs/2508.18255) | 个人回复直接做 SFT LoRA，并有独立风格统计。 [微调](https://github.com/xming521/WeClone/blob/master/docs/zh/finetune.md) · [统计](https://github.com/xming521/WeClone/blob/master/docs/zh/style.md) |
| 学会选工具和读返回 | 由选定运行时、CLI/MCP 工具和权限控制实现。 [架构](https://docs.heylinger.com/developers/architecture.md) | 原生工具循环，公开工具 schema、轨迹语料和验证环境。 [架构](https://hermes-agent.nousresearch.com/docs/developer-guide/architecture) · [工具数据](https://huggingface.co/datasets/NousResearch/hermes-function-calling-v1) | 微调分身文档要求关闭工具，画像的 MCP 可供外部 Agent 使用。 [Bot](https://github.com/xming521/WeClone/blob/master/docs/en/chatbot.md) · [画像](https://github.com/xming521/WeClone/blob/master/docs/zh/profile.md) |
| 使用后如何变好 | 每晚把反馈写成版本化提醒规则，同时更新记忆。 [Dreaming](https://github.com/simplexai-labs/linger/blob/main/apps/node-services/src/memory/proactive-dreaming.ts) | 后台写记忆/技能，支持批量及在线轨迹导出，有独立技能优化实验。 [记忆](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory) · [轨迹](https://hermes-agent.nousresearch.com/docs/integrations/nemo-relay) · [实验](https://github.com/NousResearch/hermes-agent-self-evolution) | 人工审核画像、手动重建与再训练。 [画像](https://github.com/xming521/WeClone/blob/master/docs/zh/profile.md) · [配置](https://www.weclone.love/zh/docs/config/weclone-config) |
| Mac 常驻与微信 | 按硬件档配置本地推理，微信原生入口未核实。 [安装](https://docs.heylinger.com/install/desktop-app.md) · [连接应用](https://docs.heylinger.com/computer/connected-apps.md) | Mac 可作网关和推理主机，微信 iLink 与企微各有适配，需实测候选人可达性。 [本地推理](https://hermes-agent.nousresearch.com/docs/user-guide/local-models) · [微信](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/weixin) · [企微](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/wecom) | 主线训练以 CUDA 为主，聊天框架接个人微信。Mac 可作为调用端。 [安装](https://github.com/xming521/WeClone/blob/master/docs/zh/installation.md) · [机器人](https://github.com/xming521/WeClone/blob/master/docs/en/chatbot.md) |

## 5. 骑手招聘客服落地方案

**推断。** 沿用现有客服执行器和业务工具，借 WeClone 的个人回复处理、Hermes 的可回放工具轨迹、Linger 的分版本反馈归纳。先验收渠道和零微调基线，再做共享业务 SFT 与每名 AI 员工一个 LoRA。岗位事实交给实时工具和知识库，表达交给可替换的适配器，副作用和人工交接归业务运行时。 [WeClone 预处理](https://docs.weclone.love/zh/docs/deploy/data_preprocessing) · [Hermes 函数调用](https://github.com/NousResearch/Hermes-Function-Calling) · [Linger 反馈更新](https://docs.heylinger.com/agents/proactive.md)

### 5.1 训练与上线

1. **推断｜先验收渠道。** 在常开的 Mac mini 或桌面跑渠道、会话队列和业务执行器，以服务自启并测试断网、重启后恢复。外部联系人招募优先验证腾讯「微信客服」入口与允许的接待、转人工能力，企微 AI Bot、自建应用、个人微信 iLink 分别测目标身份能否发起双向会话。微信客服发送接口允许在客户主动发消息后的 48 小时内最多回复 5 条，并支持文件、地理位置。把回复额度和会话状态纳入渠道层。用测试账号验证文本、附件、地图或链接降级、重连、重复事件及人工接管，再选首发渠道。Mac 用本地推理时以 Qwen3-8B 作为可复现首测，资源允许再对照 14B。比较 4-bit 量化后的工具准确率、首字延迟和并发，不预设设备容量。有 NVIDIA 训练机可跑 LLaMA Factory，Apple Silicon 可试 MLX LM LoRA。选择任何后端都要走同一工具模板和解析回归。 [腾讯云微信客服入口](https://cloud.tencent.com/document/product/269/117050) · [官方接收接口](https://developer.work.weixin.qq.com/document/path/94670) · [官方发送接口](https://developer.work.weixin.qq.com/document/path/94677) · [官方分配会话](https://developer.work.weixin.qq.com/document/path/94669) · [会话事件](https://cloud.tencent.com/document/product/679/116644) · [个人微信接入](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/weixin) · [企微机器人](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/wecom) · [Qwen3 工具模板](https://github.com/QwenLM/Qwen3/blob/main/docs/source/framework/function_call.md) · [llama.cpp 工具调用](https://github.com/ggml-org/llama.cpp/blob/master/docs/function-calling.md) · [MLX LM LoRA](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/LORA.md)
2. **推断｜把现有约 30 人的已清洗轮次做成训练集。** 保留原有轮次和连发节奏，标注作者、会话、候选人、意图、日期和来源。只有目标员工签发的消息作为该员工的 assistant 监督。其他人发言按真实角色作上下文，其他员工的答案可进入去人格化的共享业务集。对手机号、姓名、证件、地址等做占位和抽样复核，排除误发、引用转述、失效岗位信息和未获使用许可的材料。先按联系人和完整会话去重及分组，再切约 70/15/15。封存集留出较新的日期及完整未见联系人，任何滑窗、改写和派生轨迹同组。如果这 30 人是对话联系人，样本量按本人有效回复和意图覆盖计。如果多人是不同说话风格，按本人授权语料单独建 LoRA。 [WeClone 清洗和窗口](https://docs.weclone.love/zh/docs/deploy/data_preprocessing) · [本人风格抽取](https://github.com/xming521/WeClone/blob/master/docs/zh/style.md)
3. **推断｜把工具轨迹和风格写在同一格式。** 固定模型 tokenizer/chat template，使用 `system + tools + messages`。样本保留调用名、参数、call ID、对应结构化返回和最终回复。初始上下文留最近 4–8 个交替轮次、必要槽位和工具结果，设 4K token 上限。需截断时删最老完整轮，保留当前请求和成对工具调用。风格样本只监督目标回复。工具样本监督 assistant 调用及最后一句，遮罩 system、候选人和工具返回。真实聊天若缺工具记录，由标注者给动作及必要参数补标签，用模拟器实际执行生成返回并标注来源，涉及历史岗位状态的样本用明确的合成状态。 [Hermes 3 损失遮罩](https://arxiv.org/pdf/2408.11857#page=4) · [Qwen3 schema 与模板](https://github.com/QwenLM/Qwen3/blob/main/docs/source/framework/function_call.md)
4. **推断｜两阶段 SFT 的起跑配方。** 先记录原模型配同一套工具与短风格提示词的成绩。共享业务 SFT 试用 **60% 已验证工具轨迹、25% 招聘直接答复/澄清、15% 通用中文指令回放**，按样本计并同时记录各桶受监督 token。共享阶段可先用 LoRA 训练并合并成只读业务基座，后续每人从同一业务基座独立训练一个适配器，试用 **50% 本人微信风格、35% 共享工具轨迹、15% 通用/业务回放**。最后一类同时覆盖常见直接答复与通用指令。工具轨迹中给一部分最终回复标上目标员工的真实表达习惯。对照一组 65/20/15 的风格偏重配比，先做 1–2 epoch、rank 8/16 试验，在开发集上选配置，候选冻结后与现网版本同测封存集。有稳定的同上下文优劣对再试 DPO。只有模拟器与终态验证成熟、离线 SFT 边际收益变弱时才试 RL。 [Hermes 3 数据混配及 SFT/DPO](https://arxiv.org/pdf/2408.11857) · [Hermes 4 验证式采样](https://arxiv.org/abs/2508.18255) · [WeClone LoRA 配置](https://github.com/xming521/WeClone/blob/master/settings.template.jsonc)
5. **推断｜工具契约与业务状态。** `search_wiki` 给政策和流程，`search_chat_history` 限定当前候选人，`check_job_available` 给当前岗位事实。三者返回来源 ID、查询时刻和结构化状态。预约须有候选人、岗位、时段及确认，`schedule_interview` 成功返回预约 ID 后才确认给候选人。`update_client` 仅接受允许字段及预期状态。`handoff_human` 返回接管状态，接管后路由不给模型自动发言。当前会话最终文本统一由网关走一次 `send_message`，只有明确的独立发送动作才暴露给模型，`send_file` 和 `send_map_location` 校验渠道能力及已批准存档或位置。用平台入站 ID 去重，用稳定的动作幂等键与外部回执处理重试。结果未知先查状态，保留人工核对入口。 [Hermes 工具注册](https://hermes-agent.nousresearch.com/docs/developer-guide/adding-tools) · [Linger 写入重试语义](https://docs.heylinger.com/developers/architecture.md)
6. **推断｜先补足行为覆盖再调风格。** 用模拟工具实际跑通可约、无岗、地点不明、需要澄清、不需调用、空结果、超时、时段冲突、重复消息、撤回、转人工、禁止跨候选人查询。给出符合本人表达习惯的微信短答，并显示 AI 招聘助手身份。合成例「今天还能去看站点吗」应先确认站点或城区，再查岗位及地点。未约成只能解释或给下一步，成功后使用真实回执和时间。将落地量化版与服务模板一起验收。若用 llama.cpp，把共享业务基座和每名员工的 LoRA 转为对应 GGUF，量化基座，由网关按可信员工 ID 指定当次请求的适配器，先验收两名员工并发时的隔离。 [llama.cpp LoRA 转换](https://github.com/ggml-org/llama.cpp/blob/master/tools/completion/README.md) · [llama.cpp LoRA 请求参数](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) · [工具数据中的相关性场景](https://huggingface.co/datasets/interstellarninja/hermes_reasoning_tool_use) · [WeClone 公开身份披露说明](https://github.com/xming521/WeClone)

### 5.2 RSI 的记录、回放、门禁和回滚

1. **推断｜每个客服回合落一条可关联的轨迹。** 最小字段为候选人脱敏 ID、渠道及入站事件 ID、时间、员工/会话/回合 ID、模型与 LoRA、prompt/技能/知识/工具 schema 版本、脱敏后的模型输入与回复草稿、每次 tool call 的参数与结果状态、是否重试、幂等键、发送回执、人工是否接管、最终人工改文和修正原因。单记预约成功/撤销、候选人纠正、跨人错误、延迟。密钥、完整证件或原始联系方式不进训练用日志。短期原始审计与可训练脱敏数据按不同访问权限保存，用源记录 ID 追溯补标与撤回。 [Hermes 在线观测范围](https://hermes-agent.nousresearch.com/docs/integrations/nemo-relay) · [WeClone 最小审计实例](https://github.com/xming521/WeClone/blob/master/docs/zh/security.md)
2. **推断｜每日把反馈归到能修复它的产物。** 按原因归类。岗位信息错误修知识库或接口，工具结果无法重放修运行时，重复流程错误进入技能提案，表达不合适才进入风格样本。一个明确且批准的规则修正，或至少两个独立会话中同向的人工纠正，生成带来源、适用条件、反例和预期行为的技能或规则草案。每晚生成，人工验收并跑相关回放后版本化发布。沉默、客户礼貌回应、发送成功和客户转化均单独记录，只有有证据的行为正确或有标签的人工反馈进入训练。 [Linger 规则证据与版本](https://github.com/simplexai-labs/linger/blob/main/apps/node-services/src/memory/proactive-dreaming.ts) · [Hermes 技能审阅](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory)
3. **推断｜每周整理候选训练批。** 用仿真工具重放修正后的调用序列，校验参数、业务终态、最后一句和出站次数。人工改答、可验证的成功轨迹进 SFT。同一上下文下的正确动作和曾失败动作，可作后续 DPO 的 chosen/rejected。错误原样留作回归案例。每批先混 20% 新样本与 80% 已审核回放，按失败类型采样，排除封存测试及其派生案例。样本不足时只发规则或工具修复。较难场景可让候选模型生成 2–4 条，由终态验证器和人工风格审阅选出通过样本。 [Hermes 4 验证轨迹](https://arxiv.org/abs/2508.18255) · [Hermes 技能优化对照实验](https://github.com/NousResearch/hermes-agent-self-evolution/blob/main/evolution/skills/evolve_skill.py)
4. **推断｜离线门禁以真实动作结果和盲评为准。** 同一推理栈回放线上版和候选版，模拟发送与写入。首轮至少准备 100 个业务场景，其中至少 30 个高影响或易错场景，门槛先设为 schema 合规 ≥99%、必要工具选择及关键参数正确 ≥95%、预约/交接等终态成功 ≥95%，并要求各关键意图对现网无可见回退。测试出现一次错收件人、越权跨候选人、重复发送/预约、虚报确认或人工接管后仍自动发出即阻断。风格用至少 50 条独立上下文由本人或合格人工做匿名 A/B，记录胜/平/负，候选全体胜率先以 60% 为门槛，且事实准确率不降。记录分母、区间和典型错误，区间仍含五五开时继续积累盲评样本。对比实际量化版本的 P95 回复耗时，首发 SLO 用试点实测设定。 [Hermes 4 逐样本评测与统一端点](https://arxiv.org/abs/2508.18255) · [WeClone 风格口径](https://github.com/xming521/WeClone/blob/master/docs/zh/style.md)
5. **推断｜灰度与回滚。** 按顺序跑影子流量（日志和模拟写入）、人工确认试点、按整个会话分配约 5% 的真实低风险灰度。每个候选版本绑定基座、LoRA、推理参数、prompt、技能、工具契约和可回放评测结果。等人工确认试点无严重事件且有足量已完成回合才扩大比例。发生硬门禁事件立刻停灰度、切到上一稳定组合或人工接管。排空或重新归属尚未执行的动作，在途副作用查回执确认终态，保留幂等账本，已经发出的消息或已生效的预约按业务流程补救。回滚后复跑触发案例并纳入下一轮回归。 [Linger 输入结果未知处理](https://docs.heylinger.com/developers/architecture.md) · [Hermes 轨迹导出](https://hermes-agent.nousresearch.com/docs/user-guide/features/batch-processing)
