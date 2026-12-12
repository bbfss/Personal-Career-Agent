<p align="center">
  <img src="assets/logo.png" alt="Personal Career Agent Logo" width="128" />
</p>

# B2B RSI Agent

融合 **[Linger](https://github.com/simplexai-labs/linger)** 与 **[Hermes Agent](https://github.com/NousResearch/hermes-agent)** 核心思路的轻量级 B2B Agent 框架，内置**从无参数进化到模型权重训练的三层 RSI（Recursive Self-Improvement，递归自我改进）飞轮**。

## 核心设计原则

- **短平快、零数据库起步**：全部业务状态、记忆、规则、技能与训练样本均以可读文件（Markdown / JSON / JSONL）落盘，Git 原生可追踪，调试零黑盒。
- **审批流即数据飞轮（HITL as Data Engine）**：不靠纯聊天窗口交互，而是以 **Inbox Diff 审批流** 为核心；人类的每一次“批准 / 改 Diff / 打回”同时完成业务风控与高质量训练样本采集。
- **分层自我进化**：按更新成本由轻到重拆为 **规则（Rule）→ 技能（Skill）→ 模型权重（LoRA）** 三层闭环，配合固定评测集防止越改越歪。
- **万物皆插件**：工具统一通过插件注册。内置工具、外部连接器、渠道和 MCP 服务器使用同一插件目录，模型服务在设置中维护。

---

## 三层 RSI 飞轮架构

```mermaid
flowchart TD
    E["外部业务输入<br/>(邮件 / 会议纪要 / 客户消息)"] --> W["更新实体档案<br/>workspace/clients/*.md"]
    W --> A["Agent 推理与提案生成<br/>常驻读取 playbook.md + 按需加载 skills/*/SKILL.md"]
    A --> I["Inbox 人工拍板<br/>批准 / 改 Diff / 打回 / 直接下指令"]

    I -->|"显式直说 (当场生效)"| D["实时直通更新<br/>员工接待规则 → playbook.md ｜ 单个SOP → skills/*/SKILL.md"]
    I -->|"隐式行为 (改Diff / 普通打回)"| N["记入 clues.json → 夜间统一整理<br/>同类满 ≥2 次才修改 playbook.md 或 skills/*/SKILL.md"]
    I -->|"批准轨迹 & 修改前后对比"| L3["Layer 3 · 模型权重训练 (周/月级)<br/>trajectories/{sft,dpo}.jsonl → LoRA 微调"]

    D --> G{"防退化评测门<br/>evals/ 回归测试"}
    N --> G
    L3 --> G
    G -->|"涨分晋级 / 跌分回滚"| A
```

### Layer 1 & Layer 2 统一机制：无参数进化的「2×2 矩阵」

将 **存储边界（去哪）** 与 **触发时机（何时生效）** 彻底正交统一，共用同一套底层状态机，既保证白天交互零延迟，又防止单次偶发特例污染全局规则或改坏 SOP：

| 信号强度 \ 作用范围 | **员工接待规则 → `Rule` (`playbook.md`)**<br/>*每次对话常驻加载（行业规则、员工语气与行为）* | **单个业务流程 → `Skill` (`skills/*/SKILL.md`)**<br/>*仅命中 60 字目录时按需加载（多步 SOP 与专属避坑）* |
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

### 1. 插件内核

静态插件的清单位于 `plugins/<id>/plugin.yaml`，工具 Python 文件放在清单同目录。工作区状态写入 `workspace/plugins.yaml`，包括启停、公开配置和已授权账号。API key、OAuth 凭据和令牌、MCP 环境变量与模型密钥共用 `data/secrets.json`，文件权限为 `0600`。示例工作区直接继承清单默认值。

| 插件 ID | 提供的工具或渠道 |
|---|---|
| `knowledge` | `search_wiki` |
| `riders` | `get_rider_profile`、`update_rider_profile`、`check_job_available`、`schedule_interview` |
| `messaging` | `send_message`、`send_file`、`send_map_location`、`search_chat_history` |
| `handoff` | `handoff_human` |
| `amap` | `amap_query`，优先使用插件 API Key，其次使用 `AMAP_KEY` |
| `google-calendar` | `google_calendar_list_events`、`google_calendar_create_event`、`google_calendar_find_free_slots` |
| `outlook` | `outlook_list_messages`、`outlook_send_mail`、`outlook_list_events`、`outlook_create_event` |
| `gmail` | `gmail_list_messages`、`gmail_send_mail` |
| `web-channel` | 内置网页会话渠道，始终启用 |
| `feishu` | 飞书多账号渠道（长连接 PBBP2 / Webhook 加密回调 / `lark_cli` 本机托管） |
| `dingtalk` | 钉钉多账号渠道（Stream 长连接 / Webhook 验签，支持单群聊） |
| `wechat-channel` | 微信多账号渠道（MimicWX-Linux v0.6.1，支持多账号隔离与历史补拉） |
| `wecom`、`qq-channel` | 渠道接入开发中，默认停用 |

要由渠道页自动安装微信实例，在托管设备的 CareerAgent 服务中设置 `PCA_WECHAT_MANAGED_IMAGE`，指向本机已安装的 MimicWX-Linux v0.6.1 派生 Docker 镜像。镜像内需安装 `imagemagick` 和 `zbar-tools`，服务账号需可调用 Docker。如设备使用自定义 Docker 网络，通过 `PCA_WECHAT_MANAGED_NETWORK` 选择该网络。

如果已有项目默认的 `local/mimicwx-linux:0.6.1` 镜像，可用以下命令构建带二维码识别工具的版本：

```sh
docker build -t local/mimicwx-with-qr:0.6.1 plugins/wechat-channel
```

创建时输入账号名称即可。服务为账号分配独立容器、数据目录和仅监听回环的 API 端口，扫码弹层通过设备连接显示二维码。删除或取消安装会清理此账号的容器和登录数据，保留 CareerAgent 的历史会话。

可以由托管设备预先提供微信实例。在服务密钥文件（通常为 `data/secrets.json`）旁放置仅服务账号可读的 `wechat_instances.json`，以账号 ID 为键，每项提供 `name` 和 `config`（`base_url`，以及该实例需要的 `api_token`、`novnc_url` 等）。例如：

```json
{"wx-main":{"name":"微信主号","config":{"base_url":"http://127.0.0.1:8899"}}}
```

用户在所选设备上挑选预配置实例并填写账号名称。每个实例需要独立的 MimicWX 服务地址，已被账号使用的实例会从可选项中移除。

微信扫码可在「渠道 → 账号 → 扫码登录」完成。使用 MimicWX-Linux Docker 时，在托管设备上配置：

- 给每个微信实例使用独立容器，并在该容器镜像中安装 `imagemagick` 和 `zbar-tools`。采集使用容器的 `wechat` 用户与 `DISPLAY=:1`。
- 由设备管理员在 CareerAgent 服务环境中设置 `PCA_WECHAT_LOGIN_CONTAINERS='{"wx-main":"mimicwx"}'`，将渠道账号 ID 映射到对应容器名。服务需要能对该容器执行 `docker exec`。
- 在渠道高级设置填写微信的 noVNC 地址，供刷新二维码或填写微信验证码时打开登录窗口。二维码通过已授权的设备连接返回，虚拟桌面截图留在托管设备。

**编写插件。** 新建 `plugins/<id>/plugin.yaml`，填写 `id`、`name`、`icon`、`category`、`description`、`version`、`kind`、`auth`、`config_schema`、`default_enabled`。目录名须与 `id` 一致。类别键为 `knowledge`、`rider`、`communication`、`map`、`workflow`、`calendar`、`email`、`channel`、`mcp`。配置项在 `config_schema` 中声明 `name`、`label`、`type`，可选 `secret`、`required`、`options`。在同目录普通 Python 文件里定义工具并重启后端加载清单。

```python
from core.tools import ToolContext, tool


@tool("count_jobs", "统计工作区中记录的招聘岗位。", {"type": "object", "properties": {}})
def count_jobs(ctx: ToolContext) -> dict:
    return {"count": len(list(ctx.workspace.jobs()))}
```

工具通过 `ctx.config` 读取所属插件配置。设置 `writes=True` 标记写入数据或对外发送的工具，人工草稿模式仅使用只读工具。员工白名单存工具名，留空时可使用全部已启用工具。

**添加 MCP 服务器。** 在「插件」中选择「添加 MCP 服务器」，填写 stdio 启动命令、参数和环境变量，或填写 Streamable HTTP 端点 URL。也可通过 API 添加。

```bash
curl -X POST http://localhost:8787/api/plugins/mcp \
  -H 'Content-Type: application/json' \
  -d '{"name":"Echo","transport":"stdio","command":".venv/bin/python","args":["tests/fixtures/echo_mcp.py"]}'
```

MCP 插件启用后复用同一个连接，通过 `tools/list` 发现工具，通过 `tools/call` 调用。工具名为 `mcp_<插件ID>__<原工具名>`。连接失败会显示错误，可重新启用重连。传入的环境变量保存为凭据，API 配置只返回掩码。stdio 相对路径从后端进程的工作目录解析。

**配置 OAuth。** 本地后端直接访问时，将 Web 应用回调地址登记为 `http://localhost:8787/api/plugins/oauth/callback`，并从相同主机名访问控制台。默认回调 URL 使用后端从连接请求看到的协议和主机名。经反向代理部署时，可设置 `PCA_OAUTH_REDIRECT_URI` 为用户浏览器实际可达的完整地址，路径保留 `/api/plugins/oauth/callback`。服务商应用设置中的地址须与授权请求的 `redirect_uri` 匹配。

- **Google Cloud**。启用 Google Calendar API 和 Gmail API 中需要接入的服务，配置 OAuth 同意屏幕，创建「Web 应用」OAuth 客户端，并登记授权重定向 URI。外部应用处于测试模式时，把授权账号加入测试用户。连接器申请的范围列于各自的 `plugin.yaml`，Google Calendar 和 Gmail 分别授权。 [Google OAuth Web 应用设置](https://developers.google.com/identity/protocols/oauth2/web-server)
- **Microsoft Entra**。创建应用注册，按需要选择 `/common` 支持的账号类型，在「身份验证」中添加 Web 平台并登记重定向 URI。配置 Microsoft Graph 委托权限 `User.Read`、`Mail.ReadBasic`、`Mail.Send`、`Calendars.ReadWrite` 和 `offline_access`，再创建客户端机密。 [Microsoft 授权码流程](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow)

在对应插件配置填写 Client ID 和 Client Secret，再点击「连接」。OAuth 使用授权码与 PKCE。回调保存账号和令牌并更新插件状态，调用时会刷新过期的访问令牌。「断开」清除本地令牌和账号，保留插件的客户端配置。

| API | 用途 |
|---|---|
| `GET /api/plugins` | 插件、状态、工具、配置字段及脱敏后的配置 |
| `POST /api/plugins/{id}/enable`、`POST /api/plugins/{id}/disable` | 启停插件。网页会话停用请求返回 409 |
| `PATCH /api/plugins/{id}/config` | 提交 `{"config":{...}}`，向 secret 字段传空字符串可清除 |
| `POST /api/plugins/{id}/connect`、`POST /api/plugins/{id}/disconnect` | 获取 `auth_url` 或断开 OAuth 账号 |
| `GET /api/plugins/oauth/callback` | 接收服务商回调，完成后发出 SSE 事件 `{"type":"plugin","id":"..."}` |
| `POST /api/plugins/mcp`、`DELETE /api/plugins/{id}` | 创建或删除 MCP 插件 |
| `GET /api/tools`、`POST /api/tools/{name}` | 列出当前可用工具或执行指定工具 |

### 2. 通用提示词与员工接待规则

- `core/prompt/system_prompt/` 定义各行业共用的身份、权限、事实核查和消息发送规则。
- 每个员工版本只加载一份 `workspace/agents/<id>/versions/<版本>/playbook.md`，一起写入行业规则、个人语气和场景决策。例如招聘客服如何区分咨询面试时间与正式预约。新增行业时，沿用通用提示词，为员工配置这份文件和相应的工具、知识库。
- 新工作区不预置业务技能。从真实业务对话、员工处理记录和复核反馈中提炼可重复的流程，确认后再加入技能目录。黄金对比例子按对话检索，用于参考表达和接话方式。当前事实与执行结果以本次查询和操作回执为准。

### 3. Wiki 知识库

- Markdown 每主题一页（产品、价格、流程、FAQ），YAML 头部记录生效日期、来源、负责人；客户档案沿用 `clients/*.md`。
- 骑手客服通过 `search_wiki` 一次取得最多 5 篇完整可见正文（默认值）。先按权限和分类筛选，再用 BM25 与本地 FastEmbed 分别排序，按倒数排名融合。向量按小节计算，长小节每 350 字符分段，单篇取最高余弦相似度，低于 0.50 的向量命中不加入排序。分数用于当次排序，不能当作答对概率。
- 默认使用 `BAAI/bge-small-zh-v1.5`，首次运行需准备模型。向量缓存在工作区内存中，内容或模型改变后重新计算。使用远程向量配置、本地后端缺失或推理失败时仅用 BM25，不把正文发送给远程向量服务。通用工作区仍按小节返回并保留 `read_wiki`。
- 常规咨询查完直接答。站点或班次不明确时先澄清，实时状态以业务工具为准。
- 运行 `python scripts/rider_eval.py --judge-model MODEL --out data/out/hybrid.json` 可用演示库复测 20 组连续追问。使用已配置的 `env` 客服模型及同一服务上的独立评委，另加 `--lexical-only` 并换输出路径可测纯 BM25。退出码 1 表示有用例未达标，2 表示评测未完成。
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

#### 已实现：骑手招聘客服控制台（首个业务场景）

我们是招聘方，客户是来咨询跑单的骑手候选人。

```bash
uv venv .venv && uv pip install -p .venv -r requirements.txt
scripts/dev.sh            # 构建前端并在 :8787 启动；无 workspace/ 时自动用 examples/workspace 演示数据初始化
scripts/dev.sh --dev      # 前端热更新（:5173）+ 后端 --reload
# 接模型（OpenAI 兼容）：LLM_BASE_URL / LLM_API_KEY / LLM_MODEL；高德：AMAP_KEY；跨域：PCA_CORS_ORIGINS
```

| 部分 | 位置 | 说明 |
|---|---|---|
| 工作区 | `workspace/`（不入库）· `examples/workspace/`（演示） | 岗位 `wiki/jobs/*.md`、通用知识 `wiki/*.md`、骑手档案 `clients/*.md`（字段由 `clients/_schema.yaml` 定义）、可发文件 `files/` |
| 内核 | `core/workspace.py` · `core/store.py` · `core/tools.py` | Markdown+YAML 读写与字段校验、SQLite 会话/消息/转人工 + 事件广播、工具注册与调用 |
| 工具插件 | `plugins/<id>/plugin.yaml` · `workspace/plugins.yaml` | 十个内置工具、Google Calendar、Gmail、Outlook、渠道及 MCP |
| AI 接待 | `core/agent.py` · `core/llm.py` | 人设 + playbook + 档案摘要 → 最多 6 轮工具调用 → 回复按 `<sep>` 拆气泡发出（气泡内保留 `\n`）；已转人工不自动回复 |
| 接口与渠道 | `core/server.py` · `core/channels_adapter.py` | REST + SSE；`ChannelAdapter` 多账号隔离，支持网页、飞书、钉钉、微信与 `POST /api/inbound` 统一入站 |
| 控制台 | `web/`（React + TS + Vite + Tailwind） | Chatwoot 式三栏 + Linear 式侧栏；岗位、知识库、骑手档案、插件调试、设置（可配服务器地址） |
| 多端 | `web/src/core/`（平台无关）· `desktop/`（Electron） | 桌面端 Electron（Win / macOS / Linux），移动端后续用 React Native 复用 `web/src/core/` |
| AI 员工 | `core/agent_registry.py` · `workspace/agents/<id>/` | 每个员工一个目录：`agent.yaml`（头像、模型/LoRA、工具白名单、认领渠道、是否默认）+ `versions/<版本>/playbook.md` |
| 模型服务 | `core/llm.py` · `workspace/models.yaml` | OpenAI 兼容服务列表；API key 依次取 `data/secrets.json`（0600，Git 忽略）、`api_key_env` 指定的变量、`LLM_API_KEY` |

新会话按渠道分给认领该渠道的员工，未匹配时分给默认员工。控制台可通过 `POST /api/contacts/{id}/assign` 改派。
员工指定了 `lora` 时，请求里的 `model` 使用 LoRA 名。每条 AI 消息的 `meta` 记录员工、服务及实际模型和 LoRA。
旧配置仍可用。设置 `LLM_BASE_URL` 和 `LLM_MODEL` 会提供 `env` 服务，缺少 `agents/` 时用旧的 `persona.md` 和 `playbook.md` 生成默认员工。

测试：`.venv/bin/python -m pytest -q tests`，前端 `npm --prefix web test`。

#### 更新

控制台左下角「设置」同一行最右侧的图标用来检查和更新，手机在「更多」里。应用启动、设备重新连上和回到前台时会自动检查，但不会自动更新。

后端一键更新默认信任 `origin/main`，不要求提交签名。需要强制验签时，在后端服务环境中设置 `PCA_UPDATE_VERIFY_SIGNATURE=1`，并配置 `<device>/update/allowed_signers`（SSH）或 `<device>/update/gnupg`（GPG）。开启后，无法验证签名的更新会被拒绝。

- **后端**：由 systemd 管理、工作区干净且可快进到最新 `main` 的设备可以一键更新。「全部更新」会让各设备同时更新，一台失败不影响其他设备。重启前会等正在发送的回复发完；健康检查不通过会自动恢复到原版本。提示「正在提交」时不要关闭页面，提交完成后可以关闭，重新打开会继续显示进度。
- **需手动更新**：弹窗会写明原因，可用时提供命令，执行后重启服务。不支持更新功能的旧后端需先手动更新一次：在设备的仓库目录运行 `git pull --ff-only`，依赖有变化时重新安装，然后重启服务。
- **需登录设备处理**：更新和自动恢复都失败时出现。按弹窗里的任务编号在设备上排查，不能从控制台重试。
- **网页控制端**：有新版本时点「刷新」。刷新前会确认未保存的修改和未发送的回复。
- **桌面端**：点「下载」打开 GitHub Releases，下载后重新安装，见 [desktop/README.md](desktop/README.md)。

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

完整管线说明、字段定义与产物清单见 [`data/README.md`](data/README.md)。

```bash
# 原始导出放 data/raw/（不入库）；不调用模型时加 --no-llm
export LLM_BASE_URL=https://<OpenAI 兼容服务>/v1 LLM_API_KEY=... LLM_MODEL=...
python3 -m data.cli --input data/raw/<员工> --out data/out/<员工> --intents data/intents.txt --names names.txt
```

| 步骤 | 文件 | 做法 |
| :--- | :--- | :--- |
| 读取与切分 | `data/ingest.py` | 支持通用 JSONL / CSV 与微信导出 CSV（WeClone 通用 CSV 同款列，`is_sender=1` 为员工）；会话层采用字符 5-gram + 128 维 MinHash 近似去重（默认阈值 `0.8`，保留消息更多者；样本层同步做回复近似重复统计，暂只统计不删除）；非文字消息保留为 `[图片]` 等占位符（加 `--text-only` 整条丢弃），纯媒体回合不成样本；采用**双符号分离**：气泡内保留普通 `\n`，同一人 2 分钟内连发用 `<sep>` 合并为一个回合；不按时间切对话（同一 `conversation_id` 即同一段对话），每个员工回合取最近 6 个回合上下文并直接产出 OpenAI `messages`（`system` + 以 `user` 开头的上下文 + 末尾待评价的 `assistant` 回复）并去重；`--max-per-conversation`（默认 1000）限制单个联系人的样本数 |
| 脱敏 | `data/redact.py` | 按气泡独立脱敏（避免跨 `<sep>` 粘连，仅处理 `messages[1:-1]` 和 `messages[-1]`）：手机、座机、身份证、银行卡、邮箱、链接、微信 / QQ 号、地址、长编号替换为占位符；已知姓名用 `--names` 传入；`--blocked` 命中的回复整条丢弃 |
| 打分 | `data/score.py` · `data/intents.txt` | 一次请求输出 `quality`（1–5）、`style`（1–5）、`situation`（按 `data/intents.txt` 做客户意图识别）、`add_more_intention`（0/1，清单无合适项时新增意图）、`action`、`has_facts`（0/1，标记是否含事实性信息）、`reason`；新增意图汇总到 `new_intents.json` 供人工审核，不自动改写 `data/intents.txt` |
| 人设 | `data/persona.py` | 本地统计（句长、`<sep>` 拆条比例、气泡内多行比例、句末标点、语气词、跨会话复现的惯用语、称呼、表情）+ LLM 风格规则 + 处理规则草稿 + 动态示范库；AI 腔禁用表自动剔除员工本人常用的说法 |

产物（`data/out/<员工>/`）：**`samples.jsonl` 是唯一的训练主文件**（不再单独产出 `sft_candidates.jsonl`），每行含 `id`、`conversation_id`、`time`、`messages`（OpenAI 格式），启用 LLM 打分后同行追加 `quality`、`style`、`situation`、`add_more_intention`、`action`、`has_facts`、`reason`（失败时含 `error`）；其余产物为 `persona.md`、`style_stats.json`、`examples.jsonl`、`playbook_draft.md`、`new_intents.json`、`report.json` 及 `llm_cache/`。模型请求按内容缓存，重跑不重复计费。

- **SFT 筛选示例**：从 `samples.jsonl` 筛出 `quality >= 4` 且 `has_facts == 0` 的行，直接取 `row["messages"]` 即可训练（`report.json` 的 `sft_ready` 同步给出条数统计）。
- **DPO 扩展**：后续做偏好对齐时，可直接基于 `samples.jsonl` 按 `situation` 将同情境下的高分与低分回复配对。

---

## 极简目录骨架

采用 **Python（FastAPI）+ React（Vite + Tailwind）** 同栈打通在线推理、渠道网关、轨迹压缩、回归评测与离线训练：

```text
.
├── workspace/                    # 全透明业务状态与无参数记忆
│   ├── agents/<id>/agent.yaml    # 员工配置与启用版本
│   ├── agents/<id>/versions/<版本>/playbook.md  # 行业规则与员工行为
│   ├── skills/*/SKILL.md         # 单个业务流程的多步 SOP 技能（目录按需加载）
│   ├── plugins.yaml              # 启停、公开配置与连接的账号
│   ├── wiki/*.md                 # 知识库：产品 / 价格 / 流程 / FAQ
│   ├── clients/*.md              # 客户档案（YAML 头部存阶段/截止日，正文存事实与自动 Change Log）
│   ├── clues.json                # 隐式信号观察池（待晋升的 Rule 与 Skill 线索）
│   └── inbox.json                # 待人工拍板的提案队列（草稿 / Diff / 溯源）
│
├── core/                         # 插件注册、事件、渠道与工作区
├── plugins/
│   ├── knowledge/                # plugin.yaml + search_wiki.py
│   ├── riders/                   # 骑手档案、岗位与面试
│   ├── messaging/                # 会话历史与消息发送
│   ├── handoff/                   # 转人工
│   ├── amap/                     # 高德地图
│   ├── google-calendar/          # Google 日历连接器
│   ├── gmail/ · outlook/          # 邮件连接器，Outlook 也提供日历工具
│   └── web-channel/ …             # 渠道清单
│
├── data/                         # 本地会话库与凭据，不入库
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
| **P3 · Skill / Rule 持续进化 + 评测门** | `review` 采集埋点、`proposing`（提议：Rule / 说话规律 / 示范）、`background_review` + `curator`（Skill）、`evals/` | 同类修改两次自动长出新 Rule；流程跑通自动生成 Skill；闲置 Skill 自动归档；注入冲突规则被评测拦截回滚 |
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
