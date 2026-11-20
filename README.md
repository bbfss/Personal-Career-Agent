<p align="center">
  <img src="assets/logo.png" alt="Personal Career Agent Logo" width="128" />
</p>

# B2B RSI Agent

融合 **[Linger](https://github.com/simplexai-labs/linger)** 与 **[Hermes Agent](https://github.com/NousResearch/hermes-agent)** 核心思路的轻量级 B2B Agent 框架，内置**从无参数进化到模型权重训练的三层 RSI（Recursive Self-Improvement，递归自我改进）飞轮**。

## 核心设计原则

- **短平快、零数据库起步**：全部业务状态、记忆、规则、技能与训练样本均以可读文件（Markdown / JSON / JSONL）落盘，Git 原生可追踪，调试零黑盒。
- **审批流即数据飞轮（HITL as Data Engine）**：不靠纯聊天窗口交互，而是以 **Inbox Diff 审批流** 为核心；人类的每一次“批准 / 改 Diff / 打回”同时完成业务风控与高质量训练样本采集。
- **分层自我进化**：按更新成本由轻到重拆为 **规则（Rule）→ 技能（Skill）→ 模型权重（LoRA）** 三层闭环，配合固定评测集防止越改越歪。

---

## 三层 RSI 飞轮架构

```mermaid
flowchart TD
    E["外部业务输入<br/>(邮件 / 会议纪要 / 客户消息)"] --> W["更新实体档案<br/>workspace/clients/*.md"]
    W --> A["Agent 推理与提案生成<br/>常驻读取 playbook.md + 按需加载 skills/*.md"]
    A --> I["Inbox 人工拍板<br/>批准 / 改 Diff / 打回 / 直接下指令"]

    I -->|"显式直说 (当场生效)"| D["实时直通更新<br/>通用 → playbook.md ｜ 单个SOP → skills/*.md"]
    I -->|"隐式行为 (改Diff / 普通打回)"| N["记入 clues.json → 夜间统一整理<br/>同类满 ≥2 次才修改 playbook.md 或 skills/*.md"]
    I -->|"批准轨迹 & 修改前后对比"| L3["Layer 3 · 模型权重训练 (周/月级)<br/>trajectories/{sft,dpo}.jsonl → LoRA 微调"]

    D --> G{"防退化评测门<br/>evals/ 回归测试"}
    N --> G
    L3 --> G
    G -->|"涨分晋级 / 跌分回滚"| A
```

### Layer 1 & Layer 2 统一机制：无参数进化的「2×2 矩阵」

将 **存储边界（去哪）** 与 **触发时机（何时生效）** 彻底正交统一，共用同一套底层状态机，既保证白天交互零延迟，又防止单次偶发特例污染全局规则或改坏 SOP：

| 信号强度 \ 作用范围 | **全局通用约束 → `Rule` (`playbook.md`)**<br/>*每次对话常驻加载（语气、红线、通用偏好）* | **单个业务流程 → `Skill` (`skills/*.md`)**<br/>*仅命中 60 字目录时按需加载（多步 SOP 与专属避坑）* |
| :--- | :--- | :--- |
| **显式直说**<br/>*(明确指出“记住以后…”、“存成/修改某SOP”)* | **实时直通**：跳过观察池，当场写入或覆写 `playbook.md` | **实时直通**：当场新建或原地修补对应的 `skills/<name>.md` |
| **隐式行为**<br/>*(未明说规则，仅改了 Diff、普通打回或默默跑通流程)* | **夜间整理（满 ≥2 次晋升）**：白天先记入 `clues.json`，晚上批处理归纳；同类出现 ≥2 次才正式写入 `playbook.md` | **夜间整理（满 ≥2 次晋升）**：白天先记入 `clues.json`，晚上批处理归纳；同一流程跑通或同类修补出现 ≥2 次才新建/修改 `skills/<name>.md` |

*(注：单客户的一次性状态变更，如“客户下周休假”，直接更新 `clients/*.md`，不进入 `clues.json`。)*

### Layer 3 · 模型权重蒸馏与训练（借鉴 Hermes `Trajectory Compression` + SFT / DPO / RL · 周/月级）
将高频消耗的“大模型推理 + 长上下文规则 + 人类调教直觉”内化进自家轻量模型权重：
- **SFT 黄金轨迹（`sft.jsonl`）**：对人工直接点击 `批准` 的执行记录进行 **Trajectory Compression**（剪除中间试错与冗余绕路，仅保留干净最优调用链）；
- **DPO 偏好样本（`dpo.jsonl`）**：当人工在 Inbox **修改 Diff 后批准**，自动落盘天然偏好对 `(prompt, rejected=Agent原稿, chosen=人工定稿)`；
- **可验真强化学习（GRPO / RL，进阶）**：针对工具 Schema 合法性、未编造档案外数字/日期等客观指标，用规则打分器直接提供奖励信号；
- **离线微调闭环**：定期基于 `trajectories/` 训练 7B/14B/32B LoRA（Mac 本地可用 `MLX-LM`，GPU 环境可用 `Unsloth / TRL`），通过评测门后热切换回在线服务。

### 防退化安全阀（`evals/` 回归门禁）
任何自动进化的系统都必须绑定回归评测集（哪怕初期只有 15–20 条真实历史 Case）：
- 无论是更新 `playbook.md`、修订 `skills/*.md`，还是挂载新训练的 LoRA 权重，上线前一律运行 `evals/eval_runner.py`；
- 核心指标（事实准确率、规则遵循率、格式合规率）不降才放行，退化则自动回滚。

---

## 极简目录骨架

采用 **Python（FastAPI）+ React（Vite + Tailwind）** 同栈打通在线推理、轨迹压缩、回归评测与离线训练：

```text
.
├── workspace/                    # 全透明业务状态与无参数记忆
│   ├── clients/*.md              # 实体档案（YAML 头部存阶段/截止日，正文存事实与自动 Change Log）
│   ├── clues.json                # 隐式信号观察池（统一记录待晋升的 Rule 与 Skill 线索，夜间满 ≥2 次生效）
│   ├── playbook.md               # 生效中的全局通用业务规则（常驻加载）
│   ├── skills/*.md               # 单个业务流程的多步 SOP 技能（60 字目录按需加载）
│   └── inbox.json                # 待人工拍板的提案队列（草稿 / Diff / 溯源）
│
├── trajectories/                 # 自动采集的模型训练金矿
│   ├── sft.jsonl                 # 压缩后的批准轨迹
│   └── dpo.jsonl                 # 人工修改 Diff 自动产出的 (rejected, chosen) 偏好对
│
├── evals/                        # 防退化评测门禁
│   ├── cases.jsonl               # 固定业务回归测试集
│   └── eval_runner.py            # 规则 / Skill / 新权重上线前验证脚本
│
├── server/                       # 极简后端（3 个核心模块）
│   ├── main.py                   # API 入口 + 模型路由（云端 API / 本地 MLX / vLLM 无缝切换）
│   ├── review.py                 # 处理拍板：显式指令当场更新；隐式行为写 clues.json + sft/dpo.jsonl
│   └── evolve.py                 # 夜间批处理整理：扫描 clues.json，满 ≥2 次晋升修改 playbook 或 skills
│
├── train/                        # 离线参数化进化
│   └── train_lora.py             # 读取 trajectories/ 执行 SFT / DPO LoRA 微调
│
└── web/                          # 单页工作台 UI（Inbox 审批流 / Clients 台账 / Playbook & Skills）
```

---

## 分阶段搭建路线（每次只加 1 个核心模块）

坚持 **“每一步都能独立跑通、肉眼可见结果、绝不推倒重来”** 的节奏，把整套系统拆成 **5 个递进阶段**：

| 阶段 | 本阶段只加什么 | 跑通什么能力 | 完成验收标准 |
| :--- | :--- | :--- | :--- |
| **Stage 0 · 最小工作台骨架** | `server/main.py` + `web/`（Inbox + Clients）+ `clients/*.md` | 暂不碰进化与训练；跑通「输入业务消息 → 更新客户档案 → 生成提案草稿 → 前端拍板」 | 贴一段客户消息，能在网页看到草稿并点批准/修改/打回 |
| **Stage 1 · 埋点采集 + 显式直通** | `server/review.py` + `playbook.md` + `trajectories/` | ① 批准写 `sft.jsonl`，改 Diff 写 `dpo.jsonl` + `clues.json`；② 显式指令当场改 `playbook.md` 或 `skills/*.md` | 拍板几次后 JSONL 自动攒出训练样本；直接说一句新规，下一轮立刻生效 |
| **Stage 2 · 夜间无参数进化** | `server/evolve.py` + 前端「夜间整理」调试按钮 | 扫描 `clues.json`，把累计 `seen >= 2` 的隐式反馈自动晋升写入 `playbook.md` 或修补 `skills/*.md` | 连续两次在草稿里做同类微调（不明说），点一下整理按钮，自动长出新 Rule / Skill |
| **Stage 3 · 防退化评测门** | `evals/cases.jsonl` + `evals/eval_runner.py` | 从真实历史挑 10–15 条固定题；任何 Rule / Skill 变更保存前自动跑分，跌分回滚 | 故意注入冲突规则时，评测脚本能自动拦截并恢复原文件 |
| **Stage 4 · 离线权重微调** | `train/train_lora.py` | 攒够 50–100 条真实 `sft/dpo.jsonl` 后训 LoRA（MLX-LM / Unsloth），通过 Stage 3 评测门后切回在线推理 | 本地轻量模型挂载上线，三层 RSI 飞轮彻底闭环 |

---

## 参考致敬

- [simplexai-labs/linger](https://github.com/simplexai-labs/linger)：实体化 Markdown Wiki、自动 Change Log 与 `Dreaming`（Clue → Rule）机制灵感来源（本项目采用 Clean-room 独立实现）。
- [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent)：自主 Skill 闭环与 Trajectory Compression 训练数据流灵感来源。
