# 跨设备连接架构

目标：Agent 跑在任意一台设备上；用户登录同一邮箱后，在手机、浏览器或另一台电脑上看到并操作所有设备的会话，调用会话所在设备的 LLM。开箱即用，用户无需装 Tailscale、买域名或自建服务器。

确认日期：2026-11-28。先面向海外；中国大陆的可达性问题（Cloudflare/海外登录服务不稳）后续以可迁移的控制面单独解决。

## 核心原则（参考 T3 Code）

- **不复制数据，远程控制。** 每台设备是一个 Environment：自己运行 Agent、调用 LLM、保存会话与文件。客户端只显示和操作，同时直连多台设备，合并显示。
- **账号负责找到设备，设备密钥负责信任。** 邮箱登录只回答“我名下有哪些设备”；每台设备持有自己的密钥、签发自己的会话、按权限范围放行。默认开启“新设备需批准”，邮箱被盗也无法直接操作设备。
- **渠道归属各设备。** 飞书、钉钉等渠道只是输出通道，由各设备自己配置和负责，不跨设备同步；客户端操作某台设备的渠道设置时，改的就是那台设备的配置（2026-11-28 用户确认）。
- **路线只是提示。** 连接后先核对对方的 device-id，再发送凭据。
- **控制面不经手明文。** 正常流量走 P2P；仅打洞失败时经控制面中继，且端到端加密。

## 三层结构

| 层 | 运行位置 | 职责 |
|---|---|---|
| 客户端 | 桌面 Electron、手机浏览器 | 连接目录；每台设备一个连接负责者（选路、指数退避、探活后换路）；会话合并视图；每台设备一个 `seq` 续传游标，离线只读缓存 |
| 控制面 | Cloudflare Worker（你部署一次，所有用户共用） | 邮箱验证码登录（Better Auth + Resend，数据在 D1）；设备登记（D1）；每账号一个 Durable Object 房间：在线状态、WebRTC 信令、加密中继兜底 |
| 设备端 | 用户自己的电脑 | 现有 `core/server`（FastAPI）+ Connector：device-id、设备密钥、配对与权限、连房间、P2P（aiortc）与中继，只把本机 loopback API 暴露给已认证对端 |

## 可达路线（按优先级）

1. 局域网直连。
2. WebRTC P2P：公共 STUN 打洞（主路）。
3. 端到端加密中继：经账号房间 Durable Object 转发（兜底，必通）。

## 分期

1. **设备身份与访问控制**（仅设备端）：device-id、设备密钥、配对码换会话 token、只读/可操作两级权限、事件 `seq` 与 SSE 续传。loopback 本机访问保持现状。

   | 设备端接口 | 权限 | 请求和结果 |
   |---|---|---|
   | `GET /api/env/info` | 公开 | 返回 `device_id`（UUID）、`name`、`platform`、`public_key`（Ed25519 原始公钥的 Base64）、`version`、`capabilities` 和本次启动的 `epoch`。 |
   | `POST /api/auth/pairings` | operate | 默认（空请求体）授予 operate；仅显式提交 `{"scopes":["read"]}` 时为只读。返回一次性 `code`、授权范围和 `expires_at`，有效期 10 分钟。 |
   | `POST /api/auth/pair` | 有效配对码 | 提交 `code`、`client_label`，可选 `scopes` 收窄授权。成功时消费短码，返回 `session_id`、`scopes` 和一次显示的 `token`。 |
   | `GET /api/auth/session` | read / 本机 | 返回当前请求凭据的 `session_id`（本机免鉴权为 `null`）与 `scopes`，供客户端识别只读/可操作态。 |
   | `GET /api/auth/sessions` | read | 列出有效会话的 ID、名称、权限、创建和最后使用时间。 |
   | `DELETE /api/auth/sessions/{id}` | operate | 吊销会话及其未使用的票据，成功返回 204。 |
   | `POST /api/auth/ticket` | Bearer read，含本机 | 返回事件流专用的 `ticket` 和 `expires_at`，60 秒内可用一次。 |
   | `POST /api/auth/media` | Bearer read | 返回只读、1 小时、可复用的媒体票据 `media`，仅白名单放行 `GET /api/files/*`、`/api/contacts/*/export`、`/api/annotations/export.jsonl`。 |
   | `GET /api/events` | read 或一次性 `?ticket=` | SSE 的 `id` 为 `<epoch>:<seq>`。重连优先取 `Last-Event-ID`，其次取同格式的 `?since=`；首次订阅从当前进度开始。 |

   远端请求用 `Authorization: Bearer <token>`。operate 包含 read，会话连续 30 天未使用即失效。除表中的公开接口外，只读 GET 需要 read，修改操作（含 OAuth 回调）需要 operate；渠道 webhook 不走 Bearer，由渠道驱动校验平台签名。只读会话查看消息时保留未读数。直连 loopback 且没有 `X-Forwarded-For` 和 `Forwarded` 头时，桌面端继续免鉴权；本机反向代理须写入转发头，以便后端识别远端请求。

   事件只在当前服务进程内缓存。epoch 改变、游标无效或缓存已无法补齐时，首条数据事件为 `type=resync`，携带当前游标；客户端应全量重拉并接续后续事件。EventSource 每次重连前须重新取票并传回最近游标。设备端使用单个服务进程。

   | 环境变量 | 默认值 | 用途 |
   |---|---|---|
   | `PCA_DEVICE_DIR` | `$PCA_WORKSPACE/.device/`（工作区默认 `workspace/`） | 本设备专用私有目录。SQLite 文件保存设备身份、授权记录与票据摘要；在 POSIX 系统上权限为 0600。 |
   | `PCA_DEVICE_NAME` | 主机名 | 对外显示的设备名。 |
   | `PCA_EVENT_BUFFER_SIZE` | `1000` | 内存中保留的最近事件条数，正整数。 |

2. **多设备客户端**（入口：设置页新增“环境”和“共享与访问”）：前端连接目录、并连多台、全视图合并、按设备直发请求与续传；先在局域网跑通。
   已完成（2026-11-28，局域网双端验证）：参照 T3 Code 去掉全局“切换当前设备”与整页重载——每台设备独立 `DeviceConn`（多路线 `DeviceRoute[]` 监督器支持 `loopback` / `lan` / `direct` / `tailscale` / `ssh` / `connect`，先核对 `device_id` 再发凭据，401 停重试，独立 `ApiClient`、`EventBus` `<epoch>:<seq>` 续传、`ConvStore`、`AgentStore`、工具缓存与后台媒体票据）；路由 `#/d/<deviceId>/<page>/<id>`（本机省略前缀）与 `DeviceContext` 严格隔离；会话列表、骑手档案、老板台（含单一合并骑手总表）、侧栏与 AI 员工列表、⌘K 全部混合展示并附带小设备标识，点开即直连目标设备；新建骑手/模拟消息/新建员工按需选择目标设备；配置与工作区页提供页头设备选择器与只读态；设置 › 环境（地图 / 列表，支持查看会话与重试）与 共享与访问（按设备作用域管理）。

3. **控制面与多传输连接**（控制面域名 `serviceagent.bbfss.net`，`bbfss.net` 托管在用户的 Cloudflare 账号；验证码邮件也从该域名发出）：Worker + D1 + Durable Object、邮箱登录、设备登记与批准、多路线扩展（直连、Tailscale、SSH 隧道、WebRTC P2P 与 Cloud Connect 加密中继）。
4. （可选）设备间 Agent 互相委派，对应 T3 的 Peer link。

## 参考实现

- [pingdotgg/t3code](https://github.com/pingdotgg/t3code)（MIT）：`docs/internals/01_architecture.md`、`04_environment-auth.md`、`05_remote.md`、`06_t3-connect.md`、`09_connection-runtime.md`；`packages/client-runtime/src/connection/supervisor.ts`。
- [slopus/happy](https://github.com/slopus/happy)（MIT）：`docs/encryption.md`、`docs/protocol.md`（每用户单调 `seq`、持久 update 与临时 ephemeral 分离）、`docs/realtime-sync-and-rpc.md`（按账号/设备分房间、RPC 路由）。
- [aiortc/aiortc](https://github.com/aiortc/aiortc)（BSD）：Python 端 WebRTC。
- [dmotz/trystero](https://github.com/dmotz/trystero)（MIT）：浏览器端 WebRTC 封装。
- [cloudflare/partykit](https://github.com/cloudflare/partykit)（ISC）：Durable Object 房间写法。
- 仅借鉴思路、不复制代码：rustdesk-server（AGPL）、PairDrop（GPL）。
