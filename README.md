<p align="center">
  <img src="assets/logo.png" alt="Personal Career Agent Logo" width="128" />
</p>

# B2B RSI Agent

融合 **[Linger](https://github.com/simplexai-labs/linger)** 与 **[Hermes Agent](https://github.com/NousResearch/hermes-agent)** 核心思路的轻量级 B2B Agent 框架，内置**从无参数进化到模型权重训练的三层 RSI（Recursive Self-Improvement，递归自我改进）飞轮**。

## 核心设计原则

- **短平快、零数据库起步**：全部业务状态、记忆、规则、技能与训练样本均以可读文件（Markdown / JSON / JSONL）落盘，Git 原生可追踪，调试零黑盒。
- **从实战中学习**：从历史真人对话提取经验，工作人员可针对错误回复填写思路与正确回法。
- **分层自我进化**：按更新成本由轻到重拆为 **规则（Rule）→ 技能（Skill）→ 模型权重（LoRA）** 三层闭环，配合固定评测集防止越改越歪。
- **万物皆插件**：工具统一通过插件注册。内置工具、外部连接器、渠道和 MCP 服务器使用同一插件目录，模型服务在设置中维护。

---

## 三层 RSI 飞轮架构（目标设计）

> **实现进度**：学习模型输出有序 `actions`，服务端校验结构，客服模型按提示选择分支，实际调用受工具权限限制。Playbook 自动学习，Wiki 和 SOP 仍需审核。离线训练是规划项。

```mermaid
flowchart TD
    H["历史真人聊天"] --> L["Proposal 学习模型：逐条提取经验"]
    L --> P["Layer 1 · 常驻 Playbook"]
    P -->|"定期归纳五层决策链"| S["Layer 2 · 专项 SOP"]
    C["客户消息与前文"] --> A["客服模型"]
    P --> A
    A -->|"按需加载"| S
    S -->|"包内规则"| A
    A --> T["按顺序执行 actions"]
    T -->|"工具回执"| B["选择匹配分支"]
    B --> T
    T --> R["回复客户或等待补充"]
    R -->|"员工纠正：思路与正确回复"| L
    R -->|"筛选人工定稿与执行记录"| M["Layer 3 · 离线训练与评测"]
```

### Layer 1 与 Layer 2：共用规则，按需加载

| 层级 | 组成 | 职责 |
| --- | --- | --- |
| 知识组织 | Playbook、SOP | Playbook 常驻；SOP 按需加载，可打包同一主题下的并列情况，也可组织有先后依赖的长任务。 |
| 经验决策 | `condition`、`strategy`、`examples`、`actions` | 结合前文和业务状态判断适用条件，明确处理思路、参考说法及动作顺序。 |
| 动作执行 | `reply`、`tool`、`sop`、`wait` | 分别表示回复、调用工具、加载经验包、暂停并等待客户补充。 |

**每条规则和每个结果分支都用有序的 `actions` 数组。** 例如需要客户补充位置时，先用 `reply` 询问，再用 `wait` 暂停；客户补充后按新上下文继续。动作可以连续执行，不必每次调用工具前都发过渡消息。

- `tool` 说明调用哪个工具、何时及如何使用。收到实际结果后，只执行匹配分支的 `actions`。分支可以再调用工具，每一层都按新结果判断。查询失败不等于业务上明确不存在。
- `sop` 仅限 Playbook 使用，包括它的工具结果分支。SOP 包内可以继续调用工具，但任何深度都不能调用自身或其他 SOP。
- `examples` 绑定到具体条件。只压缩前文，保留脱敏后的客户原话和完整员工回复；没有对应真人案例就留空。情况一致可直接复用，业务事实和执行结果以当前 Wiki 与工具回执为准。

**精简示例：就近安排岗位。** 客户还没提供位置，先询问再等待。

```json
{
  "operation": "add",
  "rule_id": null,
  "scene": "就近安排岗位",
  "condition": "需要就近安排，客户尚未提供位置",
  "strategy": "先问所在区域，再邀请客户发定位",
  "examples": [{
    "context_summary": "客户首次打招呼，所在区域未知。",
    "customer": "你好",
    "reply": "目前在哪个区域啊，方便发个位置就近安排"
  }],
  "actions": [
    {"type": "reply", "instruction": "询问区域并邀请发送定位"},
    {"type": "wait", "instruction": "等待客户提供区域或定位"}
  ]
}
```

**工具分支示例：** 以下是雨具咨询规则中的一个动作。只有查询结果改变处理策略时才分支。

```json
{
  "type": "tool",
  "name": "search_wiki",
  "instruction": "查询当前站点是否提供雨衣",
  "branches": [
    {
      "condition": "资料明确说明是否提供",
      "strategy": "直接回答，按资料说明适用条件",
      "examples": [],
      "actions": [{"type": "reply", "instruction": "告知查询结论"}]
    },
    {
      "condition": "资料未说明或查询失败",
      "strategy": "说明暂时无法确认，不承诺可领取",
      "examples": [],
      "actions": [{"type": "reply", "instruction": "说明尚未确认"}]
    }
  ]
}
```

SOP 外层用 `sop_id`、`name`、`description`、`strategy` 和 `rules` 组织经验。包内每条规则复用上述结构；Playbook 通过 `{"type":"sop","sop_id":"rainy_delivery"}` 加载对应包。

*(注：单客户的一次性状态变更，如“客户下周休假”，直接更新 `clients/*.md`，不进入 `clues.json`。)*

### Layer 3 · 模型权重蒸馏与训练（借鉴 Hermes `Trajectory Compression` + SFT / DPO / RL · 周/月级）
将高频消耗的“大模型推理 + 长上下文规则 + 人类调教直觉”内化进自家轻量模型权重：
- **SFT 黄金轨迹（`sft.jsonl`）**：对人工直接点击 `批准` 的执行记录进行 **Trajectory Compression**（剪除中间试错与冗余绕路，仅保留干净最优调用链）；
- **DPO 偏好样本（`dpo.jsonl`）**：当人工在 Inbox **修改 Diff 后批准**，自动落盘天然偏好对 `(prompt, rejected=Agent原稿, chosen=人工定稿)`；
- **可验真强化学习（GRPO / RL，进阶）**：针对工具 Schema 合法性、未编造档案外数字/日期等客观指标，用规则打分器直接提供奖励信号；
- **离线微调闭环**：定期基于 `trajectories/` 训练 7B/14B/32B LoRA（Mac 本地可用 `MLX-LM`，GPU 环境可用 `Unsloth / TRL`），通过评测门后热切换回在线服务。

### 按需回放与离线评测

纠错保存时不自动重跑历史案例。需要验证时，截取历史对话至客户发言处，用最新规则在隔离环境中试答，不发送给客户。评判模型根据适用条件、处理策略和可用回执判断是否通过，依据不足时标记为「无法判断」。历史真人回复只作来源证据，回放失败不自动改写规则。模型权重发布前的离线评测另行执行。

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
| AI 员工 | `core/agents.py` · `workspace/agents/<id>/` | 每个员工一个目录：`agent.yaml`（头像、模型/LoRA、工具白名单、认领渠道、是否默认）+ `persona.md` + `playbook.md` |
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

### 6. Proposal 学习与定期整理（目标设计）

- **学习记录**：Playbook 自动生效，可在员工页查看和撤回变更。待审只显示知识库和 SOP。升级首次启动会归档旧版待审规则、口吻、示范及尚未整理的消息标注，保留正文和证据。历史口吻素材只读，用于静态表达风格统计。发送前的草稿编辑、打回和工具写入审批仍然保留。
- **历史学习**：每条有依据的真人回复都可独立形成线索。学习模型结合案例、前文和历次工具结果判断是否拆分策略，不预设分类字段。只有数值或措辞变化时共用策略；信息取舍、沟通方式或下一步操作实质不同时分开。一次性客户状态归客户档案，业务事实归 Wiki。
- **即时纠错**：在 AI 文字消息下点「纠正回复」，填写回复思路和正确回复，点「保存并学习」。学习模型结合当时的 Playbook 快照和当前版本修改或新增规则，保留未改分支。保存不发送消息，不自动回放。可在原消息的纠正历史撤销；若目标规则又被修改则拒绝覆盖。切换员工版本后不能用旧版本消息改写新版本。
- **单条回放**：选择客户消息或 AI 回复，点「试回复并评判」。客服模型根据最新规则和可用历史查询摘要生成模拟文本，学习模型独立评判。不会实际执行工具；缺少必要依据时应返回「无法判断」。
- **调度**：启用自动整理时，除收到线索后合并处理外，每天北京时间 03:00 检查有待处理记录或五层路径的启用员工。可在员工页手动整理。
- **定期归纳 SOP**：沿同一条路径，每进入一次工具结果分支计一层。嵌套达到五层时，Proposal 将这段决策链归纳为 SOP，结构和策略相同的部分共用一个包，Playbook 保留入口条件和调用动作。保留分支差异、真人案例、规则 ID 与来源。五个并列分支不算五层；已在 SOP 内的深层路径只在包内整理，不能再嵌套 SOP。

Skill 采用 Anthropic Agent Skills 的 `SKILL.md` 格式，记录调用次数、成功率与最后修改原因，作为合并与归档依据。客服场景额外的线索信号：人工接管、客户反复追问、客户要求转人工。

### 7. 员工聊天记录与模型训练

员工记录**先整理知识，再拿来训练**——直接全量 SFT 会学进错误、过时价格与情绪化回复。用法优先级：抽知识进 wiki → 挑典型对话做评测集 → 筛少量高质量对话做 SFT。

- **选择性 SFT 流程**：解析并按会话切分 → 脱敏（Microsoft Presidio + 中文手机号 / 身份证 / 地址规则）→ 质量打分（是否解决、客户情绪变化、LLM 评审、与当前 wiki 是否一致）→ 去重 → 按场景配比只留高分 → 用当前 wiki 事实改写过时信息。借鉴 Hermes 轨迹压缩与 LIMA “少而精”。
- **日常 DPO**：控制台 `(Agent 原稿, 人工定稿)` 偏好对，用 `python -m data.cli export-dpo` 离线导出；也可让 AI 出两个候选由人工二选一。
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
| 人设 | `data/persona.py` | 本地统计（句长、`<sep>` 拆条比例、气泡内多行比例、句末标点、语气词、跨会话复现的惯用语、称呼、表情）+ LLM 风格规则 + 处理规则草稿 + 口吻素材（只用于静态 Voice Profile）；AI 腔禁用表自动剔除员工本人常用的说法 |

产物（`data/out/<员工>/`）：**`samples.jsonl` 是唯一的训练主文件**（不再单独产出 `sft_candidates.jsonl`），每行含 `id`、`conversation_id`、`time`、`messages`（OpenAI 格式），启用 LLM 打分后同行追加 `quality`、`style`、`situation`、`add_more_intention`、`action`、`has_facts`、`reason`（失败时含 `error`）；其余产物为 `persona.md`、`style_stats.json`、`examples.jsonl`、`playbook_draft.md`、`new_intents.json`、`report.json` 及 `llm_cache/`。模型请求按内容缓存，重跑不重复计费。

- **SFT 筛选示例**：从 `samples.jsonl` 筛出 `quality >= 4` 且 `has_facts == 0` 的行，直接取 `row["messages"]` 即可训练（`report.json` 的 `sft_ready` 同步给出条数统计）。
- **DPO 扩展**：后续做偏好对齐时，可直接基于 `samples.jsonl` 按 `situation` 将同情境下的高分与低分回复配对。

---

## 极简目录骨架

采用 **Python（FastAPI）+ React（Vite + Tailwind）** 同栈打通在线推理、渠道网关、轨迹压缩、回归评测与离线训练：

```text
.
├── workspace/                    # 全透明业务状态与无参数记忆
│   ├── persona.md                # Agent 人格（常驻加载，基本不变）
│   ├── playbook.md               # 生效中的全局通用业务规则（常驻加载，持续进化）
│   ├── skills/*/SKILL.md         # 按需加载的专项场景或长任务 SOP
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
| **P3 · 经验学习与回放** | Playbook 与 SOP 共用有序 `actions`，Proposal 定期整理 | 人工纠错精准更新分支；五层决策链归纳成 SOP；按需回放检查执行效果 |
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
