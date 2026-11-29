# Phase 3 跨设备统一登录、零信任入组与端到端加密协议规范（Frozen Contract v1）

> **状态**：Wave 0 冻结契约（基线：`main@1c8448c`）。
> **适用轨道**：T1（控制面认证与目录）、T2（账号房间 DO 与可迁移 Hub）、T3（Python Fleet 信任与 E2EE）、T4（Python Connector / Mux / ASGI 边界）、T5（Web Core E2EE / 隧道 / SW / Devices）、T6（统一登录与引导审批 UI）。
> **硬约束**：任何轨道不得擅自变更本文件定义的路径、字段名、字节序、域标签或向量校验规则；实现必须全部通过 `protocol/phase3/vectors.json`。

---

## 1. 通用编码与密码原语约定

- **编码**：
  - 所有二进制字段在 JSON 中均采用 **Standard Base64（保留 `=` 填充）**，除非明确注明 `base64url`（无填充）或 `hex`（小写）。
  - 设备与客户端指纹 `fp`：`SHA256(ed25519_public_key_raw_32B)[:16]`（16 字节；JSON 中为 32 位小写 hex，二进制房间帧头为原始 16 字节）。
  - 规范化 JSON（JCS）：严格遵守 **RFC 8785** 键字典序（按 UTF-16 code unit / ASCII 键名，所有协议键均限于 ASCII）、无多余空白、禁止 `NaN`/`Infinity`、整数不带小数点。
- **固定算法套件（`PCA3-SIGMA-AES256GCM-V1`）**：
  - 长期身份签名：**Ed25519**（原始 32 字节公钥 / 32 字节私钥种子）。
  - 临时密钥协商：**X25519**（原始 32 字节公钥；若计算得到的 32 字节共享密钥全零，必须立即中止握手）。
  - 密钥派生：**HKDF-SHA256**（RFC 5869）。
  - 对称认证加密：**AES-256-GCM**（32 字节密钥、12 字节 nonce、16 字节 tag 附于密文末尾）。
  - 哈希 / MAC：**SHA-256** / **HMAC-SHA256**。

---

## 2. 控制面 HTTP API 契约（`serviceagent.bbfss.net`）

### 2.1 认证与身份接口（T1 负责）
所有提供方上游回调均指向 Worker 固定 HTTPS 地址；上游 `access_token` 取得主体后立即丢弃，绝不落库。

| 方法与路径 | 鉴权 | 说明 |
|---|---|---|
| `GET /api/cp/providers` | 公开 | 返回 `{ providers: Array<{ id: "wechat" \| "qq" \| "google" \| "email", enabled: boolean, mode: "oauth" \| "otp" }>, control_plane_url: string }`。未配置服务端密钥的提供方 `enabled: false`。 |
| `POST /api/auth/email/send` | 公开（按邮箱+IP 限速） | 请求 `{ email: string, intent?: "login" \| "link" }`。生成 **8 位随机数字 OTP**（5 分钟有效、最多 5 次尝试、60 秒重发冷却并作废旧码）。D1 存 `HMAC-SHA256(OTP_SECRET, challenge_id ‖ ":" ‖ norm_email ‖ ":" ‖ code)`。响应统一返回 `{ ok: true, challenge_id: string, expires_in: 300, cooldown: 60 }`（不暴露邮箱是否已注册）。邮箱规范化仅 `trim().toLowerCase()`，禁止去掉 `+tag` 或点。 |
| `POST /api/auth/email/verify` | 公开 / `link` 需已登录且近期重验 | 请求 `{ challenge_id: string, email: string, code: string, client_kind?: "web" \| "desktop" }`。D1 原子条件写消耗 OTP（并发仅一次成功）。Web 设 `__Host-pca_session` Cookie（Secure, HttpOnly, SameSite=Lax）；桌面返回 `{ account, session_token, refresh_token }`。 |
| `GET /api/auth/oauth/:provider/start` | 公开（`intent=link` 需会话） | `:provider` ∈ `google \| wechat \| qq`。生成随机 `state`、`nonce`（OIDC）、S256 `code_verifier`，写入 `login_transactions`（10 分钟有效），302 跳转至提供方。支持可选桌面回环参数 `app_redirect_uri`（**仅允许** `http://127.0.0.1:<port>/api/account/callback` 或 `http://localhost:<port>/api/account/callback`）与 `app_code_challenge`（S256）。 |
| `GET /api/auth/oauth/:provider/callback` | 公开（凭 `state` 单次消费） | 校验 `state`、交易未过期且同 `intent`。• **Google**：`oauth4webapi` 验签名、`iss`、`aud`、`exp`、`nonce`，subject=`sub`，namespace=规范化 `iss`。• **WeChat**：`/sns/oauth2/access_token` 验 `errcode`，subject=`openid`，namespace=`WECHAT_APP_ID`，可空 `unionid`。• **QQ**：`/oauth2.0/token` → `/oauth2.0/me?unionid=1`（显式支持 `callback( {...} );` JSONP、JSON 与 form 编码，校验 `client_id === QQ_APP_ID`），subject=`openid`，namespace=`QQ_APP_ID`。命中既有 `(provider, namespace, subject)` 则登录；未命中时**严禁按相同邮箱自动合并**：若 `contact_email` 已被其他账号占用，返回 `409 EMAIL_EXISTS_USE_EXISTING_LOGIN` 引导用户在原账号内显式绑定；否则原子建新账号。若交易含 `app_redirect_uri`，生成 60 秒一次性 `app_code` 302 回跳 `app_redirect_uri?code=<app_code>&state=<app_state>`。 |
| `POST /api/auth/app/exchange` | 公开（一次性 `app_code` + PKCE） | 请求 `{ code: string, code_verifier: string, redirect_uri: string, client_label?: string }`。校验 S256 PKCE 与 `redirect_uri` 完全一致，原子消费 `app_code`，返回 `{ account, access_token, refresh_token, expires_in }`。 |
| `POST /api/auth/refresh` | Refresh Token | 轮换 refresh token 并签发新短期 EdDSA JWT `access_token`（15 分钟有效）。 |
| `POST /api/auth/logout` | 账号会话 | 吊销当前会话并清理 Cookie。 |
| `POST /api/auth/device/start` | 公开 | RFC 8628 无界面设备登录。请求 `{ device_id, device_name, platform, public_key }`。返回 `{ device_code, user_code, verification_uri, verification_uri_complete, expires_in: 600, interval: 5 }`。 |
| `POST /api/auth/device/approve` | 账号会话 | 已登录用户在网页/桌面提交 `{ user_code, decision: "approve" \| "deny" }`。 |
| `POST /api/auth/device/token` | 公开（`device_code` + Ed25519 持有证明） | 轮询接口。未决返回 `400 { error: "authorization_pending" }` / `"slow_down"` / `"access_denied"` / `"expired_token"`；已批校验 `sig = Ed25519(device_priv, "pca-device-poll-v1:" ‖ device_code)` 后一次性返回 `{ account, access_token, refresh_token }`。 |
| `GET /api/cp/me` | 账号会话 | 返回 `{ account, identities: Array<{ id, provider, subject_masked, email, created_at }> }`。 |
| `DELETE /api/auth/identities/:id` | 账号会话（需近期重验） | 解绑身份；若为最后一种登录方式返回 `409 LAST_IDENTITY`。 |
| `GET /api/cp/.well-known/jwks.json` | 公开 | 返回验证控制面 EdDSA `access_token` 的公钥集（支持独立国内中继节点无状态验签）。 |

### 2.2 设备目录、Fleet Log 与入组审批接口（T1 负责）

| 方法与路径 | 鉴权 | 说明 |
|---|---|---|
| `GET /api/cp/devices` | 账号会话 | 列出账号下设备目录 `{ devices: CloudDevice[] }`（`device_id, public_key, kind, name, platform, route_hints, online, last_seen_at, hidden_at`）。 |
| `PUT /api/cp/devices/:device_id` | 账号会话 | 注册/更新设备目录元数据。首次注册或更换 `public_key` 须附带设备 Ed25519 对 `"pca-register-v1:" ‖ account_id ‖ ":" ‖ device_id ‖ ":" ‖ ts` 的签名；同一 `device_id` 公钥变化时记录 `key_changed_at` 告警标记。 |
| `DELETE /api/cp/devices/:device_id` | 账号会话 | 在目录中软隐藏设备（真实信任吊销必须写 Fleet Log `remove`）。 |
| `GET /api/cp/fleet/log?since=<seq>` | 账号会话 | 返回 `{ entries: FleetLogEntry[], head_seq: number, head_hash: string }`（`seq > since`，按 `seq` 升序）。 |
| `POST /api/cp/fleet/log` | 账号会话 | 追加一条已签名 `FleetLogEntry`（`seq=0` 为 genesis）。强校验 `prev_hash === current_head_hash` 且 `seq === current_head_seq + 1`（数据库 `PRIMARY KEY(account_id, seq)` 原子保证），冲突返回 `409 { detail, head_seq, head_hash }`。控制面做结构与链头校验，最终密码学验签由各设备端完成。 |
| `POST /api/cp/fleet/requests` | 账号会话 | 新设备提交入组申请 `{ public_key, kind: "device" \| "client", device_id?, name, platform, head_seq, head_hash }`。写入 `enroll_requests`（5 分钟 TTL）并通知 `AccountRoom` 广播 `fleet.enroll_request`。 |
| `GET /api/cp/fleet/requests` | 账号会话 | 列出当前账号 `status='pending'` 且未过期的入组申请。 |
| `POST /api/cp/fleet/requests/:id/challenge` | 账号会话 | 批准设备 A 为申请 `:id` 注册其随机 128-bit `challenge_nonce` 与 `approver_public_key`（经 `AccountRoom` 推送 `fleet.enroll_challenge` 给新设备 N，供 N 展示确认码与二维码）。 |
| `POST /api/cp/fleet/requests/:id/resolve` | 账号会话 | 批准设备提交 `{ status: "approved" \| "denied", fleet_entry?: FleetLogEntry }`；若为 `approved`，在同事务中先校验并写入 `fleet_entry`（冲突返回 409），再更新申请状态并广播 `fleet.updated`。 |
| `POST /api/cp/enroll-tokens` | 账号会话 | 为无界面 VPS 生成 15 分钟一次性 `enroll_token`（可携带由生成端预先用 Ed25519 签名的 `preauth_grant_hint` 或绑定 `approver_public_key`）。 |
| `POST /api/cp/room-ticket` | 账号会话 | 签发 30 秒一次性 WebSocket 入场票据 `{ ticket, expires_at, room_url }`，绑定 `account_id`, `endpoint_fp`, `kind`, `device_id`。 |
| `GET /api/cp/room?ticket=<ticket>` | 一次性票据 | 升级 WebSocket 并路由至 `AccountRoom.idFromName(account_id)`（T2 负责）。 |

---

## 3. 账号级签名信任链（Fleet Log）与提交-挑战入组

### 3.1 Fleet Log 条目格式（JCS 规范化 JSON）
```json
{
  "v": 1,
  "account_id": "<account_uuid>",
  "seq": 0,
  "prev_hash": "",
  "op": "genesis",
  "subject": {
    "public_key": "<base64_32B_ed25519>",
    "kind": "device",
    "device_id": "<device_uuid>",
    "label": "Mac-Studio",
    "platform": "mac"
  },
  "scopes": ["read", "operate"],
  "targets": "*",
  "policy": { "require_approval": true },
  "ts": 1764320000,
  "signer": "<base64_32B_ed25519>",
  "sig": "<base64_64B_ed25519>"
}
```
- **签名计算**：取去掉 `"sig"` 键后的对象做 RFC 8785 JCS 序列化为 UTF-8 字节 `body_no_sig`；签名消息为 `b"pca-fleet-v1:" + body_no_sig`，用 `signer` 的 Ed25519 私钥签名得 64 字节 `sig`。
- **条目哈希 `hash`**：对**包含 `"sig"` 的完整对象**做 RFC 8785 JCS 序列化得 `body_jcs`，`hash = hex(SHA256(body_jcs))`。
- **操作语义**：
  - `genesis`：仅允许 `seq === 0` 且 `prev_hash === ""`，自签名（`signer === subject.public_key`），必须含 `["read", "operate"]` 与 `targets === "*"`。
  - `add`：`signer` 在 `seq - 1` 状态下必须为活跃成员且拥有 `"operate"`，且授出的 `scopes` 必须为 `signer` 权限的子集（不可越权提权）；若 `signer.targets !== "*"` 则 `subject.targets` 必须为其子集。
  - `remove`：`signer` 必须为活跃 `"operate"` 成员；将 `subject.public_key` 移出活跃成员表，触发立即断链与本地 `revoke`。
  - `set-policy`：`signer` 必须为活跃 `"operate"` 成员且 `targets === "*"`；更新账号策略。
- **防分叉 / 防扣留吊销**：所有设备在每次 E2EE 握手 `C2` 中携带本地已验证的最新 `(head_seq, head_hash)`。若收到对端更高的 `head_seq`，立刻向控制面补拉并验签；若同一 `seq` 出现不同 `hash` 或无法补齐，判定控制面作恶/分叉，立即中止连接并在 UI 告警。

### 3.2 提交-挑战双向校验（防 40-bit 离线碰撞 + 扫码优先）
1. 新设备 N 在提交 `enroll_request` 时已冻结自身 `N_pub`（32B）与所见链头 `(head_seq, head_hash)`（`head_hash` 为 32B 原始哈希，空链时为 32B 全零）。
2. 批准设备 A 收到申请并确认 `A` 的本机链头与申请一致后，生成 16 字节随机 `challenge_nonce`，发送到控制面转发给 N。
3. 双方计算完整 32 字节校验摘要：
   ```
   digest = SHA256(
     b"pca-enroll-v1"
     || N_pub_raw_32B
     || A_pub_raw_32B
     || uint64be(head_seq)
     || head_hash_raw_32B
     || challenge_nonce_raw_16B
   )
   ```
4. **8 位短确认码（手动兜底）**：取 `digest[:5]`（40 bit）按 Crockford Base32 字母表 `0123456789ABCDEFGHJKMNPQRSTVWXYZ` 编码为 8 字符，格式化为 `XXXX-XXXX`。因 `N_pub` 在 `challenge_nonce` 揭晓前已由 A 固定，恶意控制面无法离线穷举（单次命中率 $2^{-40}$）。
5. **二维码载荷（首选扫码路径）**：
   `pca-enroll:v1:<base64url(JCS({v:1, request_id, n_fp, a_fp, head_seq, digest_b64}))>`
   批准端（手机/带摄像头桌面）扫码校验全部 256-bit `digest`，零手动输入；无摄像头桌面输入 8 位 `XXXX-XXXX` 校验前 40-bit。
6. **VPS 一步接入**：桌面生成 `enroll_token`（含 `secret_32B`）拼成一条可复制命令 `python -m core.connector join <token>`，用户经自己信任的 SSH 粘贴后，VPS 用 `HMAC(secret_32B, b"pca-vps-join-v1" || N_pub || head_hash)` 证明带外通道归属，批准端自动匹配完成 `add` 签名。

---

## 4. SIGMA-I 端到端加密握手与记录层

### 4.1 三消息握手（1.5 RTT，身份签名密文保护）
1. **Initiator → Responder (`C1`, 明文 JSON)**：
   `{ t: "c1", v: 1, suite: "PCA3-SIGMA-AES256GCM-V1", account_id, target_device_id, i_eph: b64(32B), n_i: b64(32B) }`
2. **Responder → Initiator (`S1`, JSON)**：
   - 生成临时 X25519 `r_eph`、随机 `n_r`（32B）。
   - 计算 `Z = X25519(r_eph_priv, i_eph_pub)`（全零即拒绝）。
   - 计算 `h1 = SHA256(b"pca-hs-v1:c1:" || JCS(C1) || r_eph_raw || n_r_raw)`。
   - 派生握手密钥：
     `prk_hs = HKDF-Extract(salt=h1, IKM=Z)`
     `k_hs_s2c = HKDF-Expand(prk_hs, b"pca-hs-v1:k_s2c", 32)`
     `iv_hs_s2c = HKDF-Expand(prk_hs, b"pca-hs-v1:iv_s2c", 12)`
     `k_hs_c2s = HKDF-Expand(prk_hs, b"pca-hs-v1:k_c2s", 32)`
     `iv_hs_c2s = HKDF-Expand(prk_hs, b"pca-hs-v1:iv_c2s", 12)`
   - Responder 构造内层载荷 `s1_plain = JCS({ r_pub, device_id, fleet_head: { seq, hash }, sig_r })`，其中 `sig_r = Ed25519(r_priv, b"pca-sigma-v1:resp:" || h1 || r_pub_raw)`。
   - 用 `AES-256-GCM(k_hs_s2c, iv_hs_s2c, s1_plain, aad=b"pca-hs-v1:s1:" || h1)` 加密得 `enc`。
   - 发送 `{ t: "s1", r_eph: b64(32B), n_r: b64(32B), enc: b64(ct+tag) }`。
3. **Initiator → Responder (`C2`, JSON)**：
   - 解密 `S1`，校验 `sig_r`、`device_id === target_device_id`，校验 `r_pub` 匹配本机已验证 Fleet Log 中该 `device_id` 的公钥（否则中止并报身份冲突）。
   - 计算 `h2 = SHA256(b"pca-hs-v1:s1:" || h1 || s1_plain)`。
   - 构造 `c2_plain = JCS({ i_pub, client_kind, fleet_head: { seq, hash }, sig_i })`，其中 `sig_i = Ed25519(i_priv, b"pca-sigma-v1:init:" || h2 || i_pub_raw)`。
   - 用 `AES-256-GCM(k_hs_c2s, iv_hs_c2s, c2_plain, aad=b"pca-hs-v1:c2:" || h2)` 加密得 `enc`。
   - 发送 `{ t: "c2", enc: b64(ct+tag) }`。
4. **交通密钥派生**：
   - Responder 解密 `C2`，校验 `sig_i`，验证 `i_pub` 在本地已验证 Fleet Log 中为活跃成员且对本 `device_id` 拥有有效权限（`read` 或 `operate`）。
   - 双方计算最终 transcript `T = SHA256(b"pca-hs-v1:done:" || h2 || c2_plain)`（32B）。
   - `prk_app = HKDF-Extract(salt=T, IKM=Z)`
   - `k_c2s = HKDF-Expand(prk_app, b"pca-app-v1:k_c2s", 32)`，`p_c2s = HKDF-Expand(prk_app, b"pca-app-v1:p_c2s", 4)`
   - `k_s2c = HKDF-Expand(prk_app, b"pca-app-v1:k_s2c", 32)`，`p_s2c = HKDF-Expand(prk_app, b"pca-app-v1:p_s2c", 4)`

### 4.2 记录层（加密帧封装）
- 每个方向独立维护从 `0` 开始严格递增的 `uint64` 序号 `seq`（上限 `2^20 = 1,048,576` 帧或会话时长 `3600s`，到达前主动重建握手）。
- **线缆格式**：`[u8 version=1][u8 dir (0=c2s, 1=s2c)][u64be seq][u32be ct_len][ciphertext || gcm_tag_16B]`
- **Nonce（12 字节）**：`prefix_4B || uint64be(seq)`
- **AAD（46 字节）**：`[u8 version=1][u8 dir][32B T][u64be seq][u32be ct_len]`
- 任意缺号、重复号、方向错、认证失败均**立刻关闭连接并销毁会话密钥**，严禁复原旧密钥/计数器。

---

## 5. 隧道内多路复用帧与房间信封

### 5.1 隧道内明文 Mux 帧（由记录层整帧加密）
线缆头固定 9 字节：`[u8 type][u32be stream_id][u32be payload_len][payload]`
- 客户端发起流使用单调递增奇数 `stream_id`（`1, 3, 5, ...`）；连接级控制帧 `stream_id = 0`。
- 帧类型：
  - `1 = OPEN`：UTF-8 JSON `{ method, path, query, headers }`（仅允许相对 `/api/...` 白名单路径；拒绝 hop-by-hop、`host`、`forwarded`、`x-forwarded-for`、`authorization`、`cookie`）。
  - `2 = DATA`：原始字节块（每帧最大 `16384` 字节）。
  - `3 = END`：空载荷，表示该方向半关闭。
  - `4 = HEADERS`：UTF-8 JSON `{ status: number, headers: Array<[string, string]> }`。
  - `5 = WINDOW`：4 字节 `uint32be delta`（`stream_id=0` 为连接级信用，`stream_id>0` 为单流信用）。
  - `6 = CANCEL`：UTF-8 JSON `{ reason: string }`（客户端取消请求 / 关闭 SSE）。
  - `7 = RESET`：UTF-8 JSON `{ code: number, detail: string }`（服务端中止流）。
  - `8 = PING` / `9 = PONG`：8 字节 `uint64be ts_ms`（`stream_id=0`）。
- 初始流控预算：单帧 `16 KiB`、每流 `64 KiB`、单连接 `1 MiB`、最大并发流 `16`。

### 5.2 AccountRoom Durable Object 信封（T2 负责）
- 文本帧（JSON，控制面可见）：
  - `presence.snapshot` / `presence.update`（在线端点 `fp`, `kind`, `device_id`, `route_hints`）
  - `fleet.updated`（最新 `head_seq`, `head_hash`）
  - `fleet.enroll_request` / `fleet.enroll_challenge` / `fleet.enroll_resolved`
  - `signal`（3B WebRTC SDP/ICE 预留转发）
  - 自动心跳：`state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))`（不唤醒休眠 DO）。
- 二进制帧（密文中继，控制面只读 33 字节路由头，不解载荷）：
  `[u8 kind (1=handshake, 2=record)][16B to_fp][16B from_fp][opaque_payload]`
  **安全规则**：DO 收到二进制帧后，**无条件用当前连接附件中的真实 `sender_fp` 覆盖 `from_fp`**，再仅转发给同一 `account_id` 房间内标签匹配 `to_fp` 的 socket；单帧超过 `1 MiB` 直接拒收。

---

## 6. 端侧关键边界契约（T4 / T5 / T6）

1. **Python 远端入站 ASGI 边界（T4）**：
   - `core/connector.py` 直接调用 `await app(scope, receive, send)`，绝不通过 TCP 转发到 `127.0.0.1:8787`。
   - `scope` 设置 `client=None`、`extensions={"pca.remote": RemoteTunnelContext(account_id, client_fp, session_id, level, target_device_id, generation)}`（服务端内存对象，不可由 HTTP 头伪造），**不启用 `http.response.pathsend`**。
   - `direct_loopback(request)` 检测到 `pca.remote` 直接返回 `False`；`authorize(request)` 在所有公开/票据/loopback 分支之前优先校验 `pca.remote`（验内存句柄、`target_device_id === access.device_id`、会话未撤销与方法/路径 scope；隔离 `/api/peers/*`、`/api/account/*`、`/api/fleet/*`、`/api/auth/pair*`、渠道 webhook 与 OAuth 回调）。
   - `CANCEL` / 链路断连映射为 ASGI `http.disconnect`，确保 `/api/events` SSE 生成器 `finally` 正常退订。
2. **Python 桌面本地代理 `/api/peers/{device_id}/{path:path}`（T4）**：
   - `authorize()` 对 `/api/peers/*` **严格只放行 `direct_loopback` + `trusted_origin` 且无 `Authorization` 头**，禁止任何远端 Bearer 借本机跳板。
   - 对 `/api/peers/{device_id}/*`，`X-Target-Device-Id` / `target_device` 421 校验改为与路径 `{device_id}` 比对并原样转发给远端。
   - 桌面前端对账号目录中的远端设备自动注入 `{ kind: "connect", url: localBase() + "/api/peers/" + device_id }`，本机代理内部按 `lan/ts E2EE WS (/api/tunnel)` → `DO E2EE Relay` 自动选路，**桌面端 `<img>`、下载、上传、SSE 与 Electron CSP 全程零破坏**。
3. **前端数据面与云端纯网页（T5）**：
   - 修复 `devices.ts` 两处既有隐患：① `selectRoute()` 对 `connect` 路线即使无 Phase-2 token 也必须调 `/api/auth/session` 与 `/api/auth/ticket` 获取真实 `scopes`（防止只读误判可操作）；② `useClient(key)` 当显式远端 `key` 离线/不存在时返回不可用客户端（不再静默回落 `getHostConn()`）。
   - 写操作在未收到响应前断线时返回明确错误态 `UNCONFIRMED_MUTATION`（提示“连接中断，结果待确认”），严禁自动重试写请求。
   - 独立云端网页（`https://careeragent.bbfss.net`）启用 **仅控制端模式（`controlOnly`）**，不把同源 Worker 当本机 FastAPI；通过 `web/src/core/tunnel/`（WebCrypto）建隧道，`web/public/pca-media-sw.js` 代理 `/__pca_media/<handle>`（仅允许安全图片/音视频内联，HTML/SVG/JS 强制 `Content-Disposition: attachment` 且 `Cache-Control: no-store` 防同源 XSS），SSE 直接经隧道解析（不走 SW），SW 不可用时降级 Blob URL。
