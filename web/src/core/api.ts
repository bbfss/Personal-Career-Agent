import type { DeviceTransport } from "./tunnel/transport";
import { UnconfirmedMutation } from "./tunnel/mux";
// API 客户端：服务器地址解析、请求封装、错误处理。只依赖全局 fetch（浏览器、Electron、RN 都有）。
import { platform } from "./platform";
import type { DeviceKey, DeviceScope, EnvInfo } from "./devices";
import type {
  ActiveDraft, AssistantMessage, Annotation, Board, DraftPendingAction, DraftToolTrace,
  Agent, AgentCreate, AgentExamplesResponse, AgentPatch, AgentSummary, ChannelAccount, ChannelAccountCreate, ChannelAccountPatch, ChannelDriver, ChannelIdentity, ChannelLoginAction, ChannelLoginChallenge, WeChatBridgeLauncher, WeChatBridgeTestResult,
  ClientSchemaPayload, Contact, ContactCreate, ConversationItem, ConvStatus, FieldCreate, FieldOrderItem, FieldPatch, FieldSpec, FieldUsage,
  FileEntry, Health, Job,
  McpSettings, Message, ModelCreate, ModelPatch, ModelService, ModelTest,
  EmbeddingCreate, EmbeddingPatch, EmbeddingService, EmbeddingTest, AgentVersionCreate, AgentVersionPut, Plugin, Skill, SkillCreate, SkillPatch,
  SkillSummary, ToolDef, ToolResult, WikiCategoriesPayload, WikiCategoriesPut, WikiDoc, WikiDocCreate, WikiDocUpdate, WikiEntry, WikiHit, WikiSyncApplyResult, WikiSyncOp, WikiSyncOpsPayload,
  WikiTable, WikiTableCreate, WikiTableMetaPatch, WikiTableRow, WikiTableSummary,
  WorkspaceInfo, WorkspacePatch,
  UpdateApplyRequest, UpdateJob, UpdateSnapshot,
  BossAckResult, BossFeed, BossAlert, ConflictChoice, ProposalAcceptAll, ProposalCategory, Proposal, ProposalEvidenceRecord, ProposalScope, ProposalStatus, ProposalTarget, ProposalRun, ProposalRunDetail, ProposalSettings, ProposalSettingsPatch,
  ImportBatch, ImportBatchDetail, ImportBatchDeleteResult,
} from "./types";

// ---------------------------------------------------------------- 服务器地址
// 优先级：设置页填写（platform.storage）→ 宿主默认值（platform.defaultApiBase）→ 空串（同源）

const BASE_KEY = "api-base";
const norm = (u: string) => u.trim().replace(/\/+$/, "");
let managedApiBase = "";
export function setManagedApiBase(url: string) {
  managedApiBase = norm(url);
}
export function storedApiBase(): string {
  try {
    return norm(platform().storage.get(BASE_KEY) || "");
  } catch {
    return "";
  }
}
export const envApiBase = () => norm(platform().defaultApiBase ?? "");

/** 本客户端自己的设备地址（托管桌面端固定指向内置宿主，不受历史手动配置影响） */
export const localBase = () => (platform().managedHost ? (managedApiBase || envApiBase()) : (storedApiBase() || envApiBase()));
export function isLocalHostTarget(targetBase: string): boolean {
  const b = norm(targetBase);
  const lb = localBase();
  if (!lb) return !b || b.startsWith("/api/peers/");
  return b === lb || b.startsWith(lb + "/api/peers/");
}
export function localTokenHeaders(targetBase: string): Record<string, string> {
  const tok = platform().localToken;
  if (!tok || !isLocalHostTarget(targetBase)) return {};
  return { "X-PCA-Local": tok };
}
export function saveApiBase(u: string) {
  try {
    if (norm(u)) platform().storage.set(BASE_KEY, norm(u));
    else platform().storage.remove(BASE_KEY);
  } catch {
    /* 存储不可用 */
  }
}
export type Correction = {
  id: string; undo: string | null; rule_ids: string[]; note: string; reply: string; time: number;
};

export class ApiError extends Error {
  /** code / data 来自新版错误信封 { detail, code, data }；旧服务端只返回 detail */
  constructor(public status: number, public detail: string, public code?: string, public data?: Record<string, unknown>) {
    super(detail);
  }
}

/** 测试某个服务器地址能否连通（设置页用，不经过 mock） */
export async function probeHealth(url: string, timeoutMs = 6000): Promise<Health> {
  const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const t = setTimeout(() => ctl?.abort(), timeoutMs);
  try {
    const res = await fetch(`${norm(url)}/api/health`, { signal: ctl?.signal, headers: localTokenHeaders(url) });
    if (!res.ok) throw new ApiError(res.status, `${res.status} ${res.statusText}`);
    const data = await res.json();
    if (!data || typeof data !== "object" || !("llm" in data)) throw new ApiError(0, "返回内容不是本系统的健康检查");
    return data as Health;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if ((e as Error)?.name === "AbortError") throw new ApiError(0, "连接超时");
    throw new ApiError(0, "无法连接（地址错误、服务未启动或跨域被拒）");
  } finally {
    clearTimeout(t);
  }
}

// ---------------------------------------------------------------- 请求

type MockHandler = (method: string, path: string, body: unknown) => Promise<unknown>;
let mock: MockHandler | null = null;
export const isMock = () => mock !== null;
export function installMock(handler: MockHandler | null) {
  mock = handler;
}

function detailOf(data: unknown, fallback: string): string {
  if (data && typeof data === "object" && "detail" in data) {
    const d = (data as { detail: unknown }).detail;
    if (typeof d === "string") return d;
    if (Array.isArray(d)) return d.map((x) => (x && typeof x === "object" && "msg" in x ? String(x.msg) : JSON.stringify(x))).join("；");
    return JSON.stringify(d);
  }
  return fallback;
}

function apiError(status: number, body: unknown, fallback: string): ApiError {
  const { code, data } = (body && typeof body === "object" ? body : {}) as { code?: unknown; data?: unknown };
  const detail = (body as { detail?: { code?: string; message?: string } } | null)?.detail;
  if (detail?.code === "REVISION_CONFLICT") return new ApiError(status, detail.message ?? fallback, detail.code, detail);
  return new ApiError(
    status, detailOf(body, fallback),
    typeof code === "string" ? code : undefined,
    data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : undefined,
  );
}
export const errCode = (e: unknown) => (e instanceof ApiError ? e.code : undefined);
/** 写操作已发出但连接中断：结果未知，调用方须重新读取后由用户决定，不得自动重试 */
export const isUnconfirmed = (e: unknown): boolean => e instanceof UnconfirmedMutation;

export const newRequestId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** 幂等编号：同一份内容沿用同一编号，内容变化后换新。randomUUID 在局域网 http 页面不可用，改用 getRandomValues */
export function requestIds() {
  let key = "", id = "";
  return (payload: unknown) => {
    const next = JSON.stringify(payload);
    if (next !== key || !id) {
      key = next;
      id = newRequestId();
    }
    return id;
  };
}

const qs = (p: Record<string, string | number | undefined | null>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== null && v !== "") s.set(k, String(v));
  const out = s.toString();
  return out ? `?${out}` : "";
};
const enc = encodeURIComponent;

/** 上传文件：浏览器传 File/Blob；RN 传 { uri, name, type } */
export type Upload = Blob | { uri: string; name: string; type?: string };

export interface NetworkEndpoint { kind: "lan" | "tailscale" | "direct"; url: string; label: string; https: boolean }
export interface TailscaleStatus {
  installed: boolean;
  running: boolean;
  magic_dns: string | null;
  ips: string[];
  https_enabled: boolean;
  serve_active: boolean;
  serve_url: string | null;
}
export interface NetworkAccess {
  lan: boolean;
  listening: boolean;
  port: number;
  addresses: string[];
  direct_urls?: string[];
  tailscale?: TailscaleStatus;
  endpoints?: NetworkEndpoint[];
}
export interface NetworkUpdate { lan?: boolean; direct_urls?: string[]; tailscale_serve?: boolean }
export interface SshTunnelInfo {
  id: string;
  target: string;
  ssh_port: number;
  remote_port: number;
  local_port: number;
  local_url: string;
  label: string;
  device_id?: string | null;
  device_name?: string | null;
  status: "running" | "stopped";
  error?: string | null;
}
export interface PairingCode { code: string; scopes: string[]; expires_at: number }
export interface AuthSession { id: string; client_label: string; scopes: string[]; created_at: number; last_used_at: number }
export interface DeviceAccessCodeInfo {
  enabled: boolean;
  device_code: string;
  password: string;
  scopes: DeviceScope[];
  allow_persistent: boolean;
  session_ttl: number;
  updated_at: number;
  device_id: string;
  name: string;
  endpoints: NetworkEndpoint[];
  listening: boolean;
}
export interface AccessCodePatch {
  enabled?: boolean;
  refresh_password?: boolean;
  scopes?: DeviceScope[];
  allow_persistent?: boolean;
}
export interface DiscoveredPeer {
  device_id: string;
  name: string;
  platform: string;
  kind: "lan" | "tailscale";
  url: string;
  host: string;
  latency_ms: number;
  routes: { kind: "lan" | "tailscale" | "direct"; url: string }[];
  device_code?: string | null;
}
export interface DiscoveryResult {
  peers: DiscoveredPeer[];
  tailscale_running: boolean;
  lan_scanned: boolean;
}
export interface ResolvedDeviceCode {
  device_id: string;
  name: string;
  platform: string;
  route_hints: { kind: "lan" | "tailscale" | "direct"; url: string }[];
  online: boolean;
  same_account: boolean;
}
export interface NearbyPairRequest {
  id: string;
  verify_code: string;
  client_label: string;
  platform: string;
  source_ip: string;
  scopes: DeviceScope[];
  persistent: boolean;
  created_at: number;
  expires_at: number;
}

export const errText = (e: unknown) =>
  isUnconfirmed(e) ? "连接中断，结果待确认，请核对后再操作" : e instanceof Error ? e.message : String(e);

export interface ClientOptions {
  transport?(): DeviceTransport | undefined;
  unavailable?(): boolean;
  device: DeviceKey;
  base(): string;
  token?(): string | null;
  media?(): string | null;
  expectedDeviceId?(): string | null;
  available?(): boolean;
  generation?(): number;
  /** 目标设备声明的能力（env/info.capabilities） */
  supports?(capability: string): boolean | null;
  onUnauthorized?(): void;
  onMismatch?(): void;
}

export function createApiClient(options: ClientOptions) {
  const { device, base } = options;
  type LearningAgent = Pick<Agent, "id" | "persona_id">;
  function learningBase(agent: LearningAgent) {
    const supported = options.supports?.("agent_versions_v1");
    if (supported == null) throw new ApiError(0, "正在读取设备能力");
    if (supported) return `/api/agents/${enc(agent.id)}`;
    if (!agent.persona_id) throw new ApiError(0, "需更新此设备");
    return `/api/personas/${enc(agent.persona_id)}`;
  }
  function absUrl(path: string) {
    if (!path.startsWith("/") || path.startsWith("//")) return path;
    if (options.unavailable?.()) return "";
    const url = base() + path;
    const parsed = new URL(path, "http://local.invalid");
    const allowed = parsed.origin === "http://local.invalid" &&
      /^(?:\/api\/files\/.+|\/api\/contacts\/[^/]+\/export|\/api\/annotations\/export\.jsonl)$/.test(parsed.pathname);
    if (!allowed) return url;
    const transport = options.transport?.();
    if (transport?.mediaUrl) return transport.mediaUrl(path);
    const ticket = options.media?.();
    const targetId = options.expectedDeviceId?.();
    if (!ticket && !targetId) return url;
    if (ticket) parsed.searchParams.set("media", ticket);
    if (targetId) parsed.searchParams.set("target_device", targetId);
    return base() + parsed.pathname + parsed.search + parsed.hash;
  }
  async function req<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const generation = options.generation?.();
    if (options.unavailable?.()) throw new ApiError(0, "设备未连接");
    if (mock) {
      if (device !== "local") throw new ApiError(0, "演示模式未连接远端设备");
      const result = await mock(method, path, body);
      if (options.generation?.() !== generation) throw new ApiError(0, "连接已更改");
      return result as T;
    }
    const publicInfo = path === "/api/env/info";
    if (!publicInfo && options.available && !options.available()) throw new ApiError(0, "设备未连接");
    const token = publicInfo ? null : options.token?.();
    const targetId = publicInfo ? null : options.expectedDeviceId?.();
    const headers: Record<string, string> = { ...localTokenHeaders(base()) };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (targetId) headers["X-Target-Device-Id"] = targetId;
    const init: RequestInit = { method, redirect: "error", headers, ...(signal && { signal }) };
    if (typeof FormData !== "undefined" && body instanceof FormData) init.body = body;
    else if (body !== undefined) {
      init.body = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
    }
    let res: Response;
    try {
      const transport = options.transport?.();
      res = await (transport ? transport.fetch(path, init) : fetch(base() + path, init));
    } catch (e) {
      if (e instanceof UnconfirmedMutation) throw e;
      throw new ApiError(0, "无法连接后端");
    }
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (
      res.headers.get("X-PCA-Unconfirmed-Mutation") === "1" ||
      (data && typeof data === "object" && (data as { code?: unknown }).code === "UNCONFIRMED_MUTATION")
    ) {
      throw new UnconfirmedMutation();
    }
    if (options.generation?.() !== generation) throw new ApiError(0, "连接已更改");
    if (!publicInfo && res.status === 401) options.onUnauthorized?.();
    if (!publicInfo && res.status === 421) options.onMismatch?.();
    if (!res.ok) throw apiError(res.status, data, `${res.status} ${res.statusText}`);
    return data as T;
  }

  const api = {
    envInfo: () => req<EnvInfo>("GET", "/api/env/info"),
    network: () => req<NetworkAccess>("GET", "/api/env/network"),
    setNetwork: (patch: boolean | NetworkUpdate) =>
      req<NetworkAccess>("PUT", "/api/env/network", typeof patch === "boolean" ? { lan: patch } : patch),
    accessCode: () => req<DeviceAccessCodeInfo>("GET", "/api/env/access-code"),
    updateAccessCode: (patch: AccessCodePatch) => req<DeviceAccessCodeInfo>("POST", "/api/env/access-code", patch),
    discoverNearby: () => req<DiscoveryResult>("GET", "/api/env/discover"),
    pairRequests: () => req<{ requests: NearbyPairRequest[] }>("GET", "/api/env/pair-requests"),
    decidePairRequest: (
      requestId: string,
      body: { action: "approve" | "deny"; scopes?: DeviceScope[]; persistent?: boolean },
    ) =>
      req<{ id: string; status: "approved" | "denied"; session_id?: string; scopes?: DeviceScope[]; temporary?: boolean }>(
        "POST",
        `/api/env/pair-requests/${enc(requestId)}/decision`,
        body,
      ),
    resolveDeviceCode: (deviceCode: string, password: string) =>
      req<ResolvedDeviceCode>("POST", "/api/account/device-code/resolve", { device_code: deviceCode, password }),
    sshTunnels: () => req<{ tunnels: SshTunnelInfo[] }>("GET", "/api/ssh-tunnels"),
    createSshTunnel: (body: { target: string; remote_port?: number; local_port?: number; ssh_port?: number; identity_file?: string; label?: string }) =>
      req<SshTunnelInfo>("POST", "/api/ssh-tunnels", body),
    deleteSshTunnel: (id: string) => req<null>("DELETE", `/api/ssh-tunnels/${enc(id)}`),
    createPairing: (scopes?: DeviceScope[]) => req<PairingCode>("POST", "/api/auth/pairings", scopes && { scopes }),
    authSession: () => req<{session_id: string | null; scopes: DeviceScope[]}>("GET", "/api/auth/session"),
    authSessions: () => req<AuthSession[]>("GET", "/api/auth/sessions"),
    revokeSession: (id: string) => req<null>("DELETE", `/api/auth/sessions/${enc(id)}`),
    plugins: () => req<Plugin[]>("GET", "/api/plugins"),
    enablePlugin: (id: string) => req<unknown>("POST", `/api/plugins/${enc(id)}/enable`),
    disablePlugin: (id: string) => req<unknown>("POST", `/api/plugins/${enc(id)}/disable`),
    patchPlugin: (id: string, config: Record<string, unknown>) =>
      req<unknown>("PATCH", `/api/plugins/${enc(id)}/config`, { config }),
    connectPlugin: (id: string) => req<{ auth_url: string }>("POST", `/api/plugins/${enc(id)}/connect`),
    disconnectPlugin: (id: string) => req<unknown>("POST", `/api/plugins/${enc(id)}/disconnect`),
    createMcp: (body: McpSettings) => req<Plugin>("POST", "/api/plugins/mcp", body),
    deletePlugin: (id: string) => req<unknown>("DELETE", `/api/plugins/${enc(id)}`),
    channelDrivers: () => req<ChannelDriver[]>("GET", "/api/channel-drivers"),
    channels: () => req<ChannelAccount[]>("GET", "/api/channels"),
    createChannel: (body: ChannelAccountCreate) => req<ChannelAccount>("POST", "/api/channels", body),
    patchChannel: (id: string, body: ChannelAccountPatch) => req<ChannelAccount>("PATCH", `/api/channels/${enc(id)}`, body),
    enableChannel: (id: string) => req<ChannelAccount>("POST", `/api/channels/${enc(id)}/enable`),
    disableChannel: (id: string) => req<ChannelAccount>("POST", `/api/channels/${enc(id)}/disable`),
    reconnectChannel: (id: string) => req<ChannelAccount>("POST", `/api/channels/${enc(id)}/reconnect`),
    loginChannel: (id: string) => req<ChannelAccount>("POST", `/api/channels/${enc(id)}/login`),
    channelLoginChallenge: (id: string) => req<ChannelLoginChallenge>("POST", `/api/channels/${enc(id)}/login-challenge`),
    channelLoginAction: (id: string, action: ChannelLoginAction) =>
      req<ChannelLoginChallenge>("POST", `/api/channels/${enc(id)}/login-action`, { action }),
    wechatBridgeLauncher: (id: string, body: { platform: "macos" | "windows"; server_url?: string }) =>
      req<WeChatBridgeLauncher>("POST", `/api/channels/${enc(id)}/bridge/launcher`, body),
    wechatBridgeTest: (id: string, body: { chat_name?: string; text?: string } = {}) =>
      req<WeChatBridgeTestResult>("POST", `/api/channels/${enc(id)}/bridge/test`, body),
    logoutChannel: (id: string) => req<ChannelAccount>("POST", `/api/channels/${enc(id)}/logout`),
    deleteChannel: (id: string) => req<{ ok: boolean }>("DELETE", `/api/channels/${enc(id)}`),
    contactIdentities: (id: string) => req<ChannelIdentity[]>("GET", `/api/contacts/${enc(id)}/identities`),
    bindContactIdentity: (id: string, body: { account_id: string; external_user_id: string; external_chat_id?: string; union_id?: string; phone?: string; sender_name?: string }) =>
      req<ChannelIdentity>("POST", `/api/contacts/${enc(id)}/identities`, body),
    mergeContact: (targetId: string, sourceContactId: string) =>
      req<{ ok: boolean; contact: Contact }>("POST", `/api/contacts/${enc(targetId)}/merge`, { source_contact_id: sourceContactId }),
    agents: () => req<AgentSummary[]>("GET", "/api/agents"),
    agent: (id: string, version?: string) => req<Agent>("GET", `/api/agents/${enc(id)}${qs({ version })}`),
    createAgent: (body: AgentCreate) => req<Agent>("POST", "/api/agents", body),
    patchAgent: (id: string, body: AgentPatch) => req<Agent>("PATCH", `/api/agents/${enc(id)}`, body),
    deleteAgent: (id: string) =>
      req<{ ok: boolean; reassigned_to: string; reassigned: number }>("DELETE", `/api/agents/${enc(id)}`),
    models: () => req<ModelService[]>("GET", "/api/models"),
    createModel: (body: ModelCreate) => req<ModelService>("POST", "/api/models", body),
    patchModel: (id: string, body: ModelPatch) => req<ModelService>("PATCH", `/api/models/${enc(id)}`, body),
    deleteModel: (id: string) => req<{ ok: boolean }>("DELETE", `/api/models/${enc(id)}`),
    testModel: (id: string, body: { model?: string | null; lora?: string | null } = {}) =>
      req<ModelTest>("POST", `/api/models/${enc(id)}/test`, body),
    saveAgentVersion: (id: string, version: string, body: AgentVersionPut) =>
      req<Agent>("PUT", `/api/agents/${enc(id)}/versions/${enc(version)}`, body),
    createAgentVersion: (id: string, body: AgentVersionCreate) =>
      req<Agent>("POST", `/api/agents/${enc(id)}/versions`, body),
    agentExamples: (id: string, version?: string) =>
      req<AgentExamplesResponse>("GET", `/api/agents/${enc(id)}/examples${qs({ version })}`),
    imports: async (agent: LearningAgent) => req<ImportBatch[]>("GET", `${learningBase(agent)}/imports`),
    importDetail: async (agent: LearningAgent, batchId: string) => req<ImportBatchDetail>("GET", `${learningBase(agent)}/imports/${enc(batchId)}`),
    uploadImports: async (agent: LearningAgent, files: Upload[], opts: { staff_name?: string; label?: string } = {}) => {
      const fd = new FormData();
      for (const f of files) fd.append("files", f as Blob);
      if (opts.staff_name?.trim()) fd.append("staff_name", opts.staff_name.trim());
      if (opts.label?.trim()) fd.append("label", opts.label.trim());
      return req<ImportBatch>("POST", `${learningBase(agent)}/imports`, fd);
    },
    deleteImport: async (agent: LearningAgent, batchId: string) =>
      req<ImportBatchDeleteResult>("DELETE", `${learningBase(agent)}/imports/${enc(batchId)}`),
    embeddings: () => req<EmbeddingService[]>("GET", "/api/embeddings"),
    createEmbedding: (body: EmbeddingCreate) => req<EmbeddingService>("POST", "/api/embeddings", body),
    patchEmbedding: (id: string, body: EmbeddingPatch) => req<EmbeddingService>("PATCH", `/api/embeddings/${enc(id)}`, body),
    deleteEmbedding: (id: string) => req<{ ok: boolean }>("DELETE", `/api/embeddings/${enc(id)}`),
    activateEmbedding: (id: string) => req<EmbeddingService>("POST", `/api/embeddings/${enc(id)}/activate`),
    testEmbedding: (id: string, text?: string) => req<EmbeddingTest>("POST", `/api/embeddings/${enc(id)}/test`, text ? { text } : {}),
    assignAgent: (id: string, agent_id: string) =>
      req<Contact>("POST", `/api/contacts/${enc(id)}/assign`, { agent_id }),
    health: () => req<Health>("GET", "/api/health"),
    conversations: (p: { status?: ConvStatus; q?: string; account_id?: string } = {}, signal?: AbortSignal) =>
      req<ConversationItem[]>("GET", `/api/conversations${qs(p)}`, undefined, signal),
    workspace: () => req<WorkspaceInfo>("GET", "/api/workspace"),
    patchWorkspace: (body: WorkspacePatch) => req<WorkspaceInfo>("PATCH", "/api/workspace", body),
    clientSchema: () => req<ClientSchemaPayload>("GET", "/api/client-schema"),
    fieldUsage: (name: string) => req<FieldUsage>("GET", `/api/client-schema/fields/${enc(name)}/usage`),
    createField: (body: FieldCreate) => req<ClientSchemaPayload & { created: FieldSpec }>("POST", "/api/client-schema/fields", body),
    patchField: (name: string, body: FieldPatch) => req<ClientSchemaPayload>("PATCH", `/api/client-schema/fields/${enc(name)}`, body),
    reorderFields: (body: { revision: string; items: FieldOrderItem[] }) => req<ClientSchemaPayload>("PUT", "/api/client-schema/order", body),
    deleteField: (name: string, rev: string, confirmName?: string) =>
      req<ClientSchemaPayload>("DELETE", `/api/client-schema/fields/${enc(name)}${qs({ rev, confirm_name: confirmName })}`),
    board: () => req<Board>("GET", "/api/board"),
    contact: (id: string) => req<Contact>("GET", `/api/contacts/${enc(id)}`),
    /** expected：编辑开始时看到的值，服务端发现已被别人改过会返回 409 CONTACT_CONFLICT（data.contact 是最新档案）。旧服务端不认识，只发给声明了 contact_expect_v1 的设备 */
    patchContact: (id: string, updates: Record<string, unknown>, expected?: Record<string, unknown>) =>
      req<Contact>("PATCH", `/api/contacts/${enc(id)}`, expected && options.supports?.("contact_expect_v1") ? { updates, expected } : { updates }),
    /** 旧服务端会静默丢弃 fields，因此只允许发给声明了 client_schema_v1 的设备 */
    createContact: async (b: ContactCreate) => {
      if (b.fields && !options.supports?.("client_schema_v1")) throw new ApiError(0, "需更新此设备后才能填写自定义字段");
      return req<Contact>("POST", "/api/contacts", b);
    },
    messages: (id: string, p: { limit?: number; before_id?: number; after_id?: number } = {}) =>
      req<Message[]>("GET", `/api/contacts/${enc(id)}/messages${qs(p)}`),
    markRead: (id: string, through_id: number) =>
      req<void>("POST", `/api/contacts/${enc(id)}/read`, { through_id }),
    send: (id: string, text: string, draft_id?: string | null, comment?: string, account_id?: string) =>
      req<Message[] | Message>(
        "POST",
        `/api/contacts/${enc(id)}/messages`,
        {
          text,
          ...(draft_id ? { draft_id, ...(comment ? { comment } : {}) } : {}),
          ...(account_id ? { account_id } : {}),
        },
      ),
    deleteContact: (id: string) => req<void>("DELETE", `/api/contacts/${enc(id)}`),
    annotations: (id: string) => req<Annotation[]>("GET", `/api/contacts/${enc(id)}/annotations`),
    corrections: (cid: string, mid: number) =>
      req<Correction[]>("GET", `/api/contacts/${enc(cid)}/messages/${mid}/corrections`),
    correct: (cid: string, mid: number, body: {strategy: string; reply: string} | {undo: string}) =>
      req<Correction>("POST", `/api/contacts/${enc(cid)}/messages/${mid}/corrections`, body),
    replayReply: (cid: string, mid: number) =>
      req<{status: string; reason: string; reply: string}>("POST", `/api/contacts/${enc(cid)}/messages/${mid}/replay`, {}),
    uploadFile: (id: string, file: Upload, caption?: string) => {
      const fd = new FormData();
      fd.append("file", file as Blob);
      if (caption) fd.append("caption", caption);
      return req<Message>("POST", `/api/contacts/${enc(id)}/files`, fd);
    },
    sendExistingFile: (id: string, path: string) => req<Message>("POST", `/api/contacts/${enc(id)}/files`, { path }),
    files: () => req<FileEntry[]>("GET", "/api/files"),
    setStatus: (id: string, status: ConvStatus, awaitingHandoff = false, triggerReply = true) =>
      req<Contact>("POST", `/api/contacts/${enc(id)}/status`, {
        status,
        awaiting_handoff: awaitingHandoff,
        ...(triggerReply ? {} : { trigger_reply: false }),
      }),
    inbound: (b: { contact_id?: string; name?: string; text: string }) =>
      req<{ contact_id: string; message: Message }>("POST", "/api/inbound", b),
    agentReply: (id: string) => req<unknown>("POST", `/api/contacts/${enc(id)}/agent/reply`),
    getDraft: (id: string) => req<{ draft: ActiveDraft | null }>("GET", `/api/contacts/${enc(id)}/draft`),
    agentDraft: (id: string) =>
      req<{
        draft: string;
        draft_id?: string | null;
        draft_obj?: ActiveDraft | null;
        tool_trace?: DraftToolTrace[];
        pending_actions?: DraftPendingAction[];
      }>("POST", `/api/contacts/${enc(id)}/agent/draft`),
    sendDraft: (
      id: string,
      draftId: string,
      body: {
        text?: string;
        bubbles?: string[];
        comment?: string;
        approved_action_ids?: string[];
        rejected_action_reasons?: Record<string, string>;
      },
    ) =>
      req<{
        messages: Message[];
        action_results: ({ id?: string; name?: string; ok?: boolean; result?: unknown; error?: unknown } & Record<string, unknown>)[];
        annotation: Annotation | null;
        draft?: ActiveDraft | null;
      }>(
        "POST",
        `/api/contacts/${enc(id)}/drafts/${enc(draftId)}/send`,
        body,
      ),
    retryDraft: (
      id: string,
      draftId: string,
      body: { reason: string; rejected_action_ids?: string[] },
    ) =>
      req<{ draft: ActiveDraft | null; rejected_draft_id: string }>(
        "POST",
        `/api/contacts/${enc(id)}/drafts/${enc(draftId)}/retry`,
        body,
      ),
    discardDraft: (id: string, draftId: string, comment?: string) =>
      req<{ ok: boolean; annotation: Annotation | null }>(
        "POST",
        `/api/contacts/${enc(id)}/drafts/${enc(draftId)}/discard`,
        comment ? { comment } : {},
      ),
    jobs: (status?: string) => req<Job[]>("GET", `/api/jobs${qs({ status })}`),
    wiki: () => req<WikiEntry[]>("GET", "/api/wiki"),
    wikiDoc: (path: string) => req<WikiDoc>("GET", `/api/wiki/doc${qs({ path })}`),
    createWikiDoc: (body: WikiDocCreate) => req<WikiDoc>("POST", "/api/wiki/doc", body),
    updateWikiDoc: (body: WikiDocUpdate) => req<WikiDoc>("PUT", "/api/wiki/doc", body),
    deleteWikiDoc: (path: string, rev: string) => req<{ ok: boolean; path: string }>("DELETE", `/api/wiki/doc${qs({ path, rev })}`),
    wikiCategories: () => req<WikiCategoriesPayload>("GET", "/api/wiki/categories"),
    updateWikiCategories: (body: WikiCategoriesPut) => req<WikiCategoriesPayload>("PUT", "/api/wiki/categories", body),
    wikiSearch: (q: string, top_k?: number) => req<{ ok: boolean; result: WikiHit[] }>("GET", `/api/wiki/search${qs({ q, top_k })}`),
    wikiSyncOps: (since?: number, limit?: number) => req<WikiSyncOpsPayload>("GET", `/api/wiki/sync/ops${qs({ since, limit })}`),
    wikiSyncApply: (ops: WikiSyncOp[]) => req<WikiSyncApplyResult>("POST", "/api/wiki/sync/apply", { ops }),
    wikiTables: () => req<WikiTableSummary[]>("GET", "/api/wiki/tables"),
    wikiTable: (id: string) => req<WikiTable>("GET", `/api/wiki/tables/${enc(id)}`),
    createWikiTable: (body: WikiTableCreate) => req<WikiTable>("POST", "/api/wiki/tables", body),
    patchWikiTable: (id: string, body: WikiTableMetaPatch) => req<WikiTable>("PATCH", `/api/wiki/tables/${enc(id)}`, body),
    deleteWikiTable: (id: string, rev: string) => req<{ ok: boolean; id: string }>("DELETE", `/api/wiki/tables/${enc(id)}${qs({ rev })}`),
    upsertWikiTableView: (id: string, body: { revision?: string; view: Record<string, unknown> }) =>
      req<WikiTable & { view: import("./table").TableView }>("POST", `/api/wiki/tables/${enc(id)}/views`, body),
    patchWikiTableView: (id: string, viewId: string, body: { revision?: string; view: Record<string, unknown> }) =>
      req<WikiTable & { view: import("./table").TableView }>("PATCH", `/api/wiki/tables/${enc(id)}/views/${enc(viewId)}`, body),
    deleteWikiTableView: (id: string, viewId: string, rev?: string) =>
      req<WikiTable>("DELETE", `/api/wiki/tables/${enc(id)}/views/${enc(viewId)}${qs({ rev })}`),
    createWikiTableField: (id: string, body: { revision: string; field: Partial<FieldSpec> }) =>
      req<WikiTable & { created: FieldSpec }>("POST", `/api/wiki/tables/${enc(id)}/fields`, body),
    patchWikiTableField: (id: string, name: string, body: { revision: string; changes: Record<string, unknown>; replacements?: Record<string, string | null> }) =>
      req<WikiTable>("PATCH", `/api/wiki/tables/${enc(id)}/fields/${enc(name)}`, body),
    deleteWikiTableField: (id: string, name: string, rev: string) =>
      req<WikiTable>("DELETE", `/api/wiki/tables/${enc(id)}/fields/${enc(name)}${qs({ rev })}`),
    createWikiTableRow: (id: string, body: { values: Record<string, unknown>; contact_id?: string | null; body?: string }) =>
      req<{ row: WikiTableRow; revision: string; table_id: string }>("POST", `/api/wiki/tables/${enc(id)}/rows`, body),
    patchWikiTableRow: (id: string, rowId: string, body: { values: Record<string, unknown>; contact_id?: string | null; body?: string; expected?: Record<string, unknown> }) =>
      req<{ row: WikiTableRow; revision: string; table_id: string }>("PATCH", `/api/wiki/tables/${enc(id)}/rows/${enc(rowId)}`, body),
    deleteWikiTableRow: (id: string, rowId: string) =>
      req<{ ok: boolean; id: string; revision: string }>("DELETE", `/api/wiki/tables/${enc(id)}/rows/${enc(rowId)}`),
    skills: () => req<SkillSummary[]>("GET", "/api/skills"),
    skill: (id: string) => req<Skill>("GET", `/api/skills/${enc(id)}`),
    createSkill: (body: SkillCreate) => req<Skill>("POST", "/api/skills", body),
    putSkill: (id: string, body: SkillPatch) => req<Skill>("PUT", `/api/skills/${enc(id)}`, body),
    deleteSkill: (id: string) => req<{ ok: boolean }>("DELETE", `/api/skills/${enc(id)}`),
    tools: () => req<ToolDef[]>("GET", "/api/tools"),
    runTool: (name: string, args: Record<string, unknown>, contact_id?: string) =>
      req<ToolResult>("POST", `/api/tools/${enc(name)}`, { arguments: args, contact_id }),
    proposalSettings: () => req<ProposalSettings>("GET", "/api/proposals/settings"),
    putProposalSettings: (body: ProposalSettingsPatch) => req<ProposalSettings>("PUT", "/api/proposals/settings", body),
    triggerProposals: async (agent: LearningAgent, body: { version?: string; sync?: boolean } = {}) => req<ProposalRun>("POST", `${learningBase(agent)}/propose`, body),
    proposalRuns: (p: { persona_id?: string; limit?: number } = {}) => req<ProposalRun[]>("GET", `/api/proposals/runs${qs(p)}`),
    proposalRun: (id: number) => req<ProposalRunDetail>("GET", `/api/proposals/runs/${id}`),
    proposalProposals: (p: { persona_id?: string; scope?: ProposalScope; target?: ProposalTarget; category?: ProposalCategory; status?: ProposalStatus; run_id?: number; limit?: number } = {}) =>
      req<Proposal[]>("GET", `/api/proposals${qs(p)}`),
    proposalEvidence: (id: number) => req<ProposalEvidenceRecord[]>("GET", `/api/proposals/${id}/evidence`),
    acceptProposal: (id: number, body?: string | { note?: string; edits?: Record<string, unknown> }) =>
      req<Proposal>("POST", `/api/proposals/${id}/accept`, typeof body === "string" ? { note: body } : body ?? {}),
    resolveConflictProposal: (id: number, body: { choice: ConflictChoice; note?: string; edits?: Record<string, unknown> }) =>
      req<Proposal>("POST", `/api/proposals/${id}/resolve-conflict`, body),
    rejectProposal: (id: number, note?: string) => req<Proposal>("POST", `/api/proposals/${id}/reject`, note ? { note } : {}),
    revertProposal: (id: number, note?: string) => req<Proposal>("POST", `/api/proposals/${id}/revert`, note ? { note } : {}),
    acceptAllProposals: (body: { persona_id?: string; scope?: ProposalScope; target?: ProposalTarget; category: ProposalCategory; run_id?: number; include_sensitive?: boolean; note?: string }) =>
      req<ProposalAcceptAll>("POST", "/api/proposals/accept-all", body),
    assistantMessages: (params: { limit?: number; before?: number } = {}) =>
      req<{ items: AssistantMessage[]; has_more: boolean }>("GET", `/api/assistant/messages${qs(params)}`),
    sendAssistant: (body: { text: string; context?: { page: string; id?: string }; request_id?: string }) =>
      req<{ user: AssistantMessage; assistant: AssistantMessage }>("POST", "/api/assistant/messages", body),
    clearAssistant: async (): Promise<void> => { await req<void>("DELETE", "/api/assistant/messages"); },
    bossFeed: (hours = 48) => req<BossFeed>("GET", `/api/boss/feed${qs({ hours })}`),
    setBossAcks: (proposal_ids: number[], acked: boolean) => req<BossAckResult>("POST", "/api/boss/acks", { proposal_ids, acked }),
    bossAlerts: (p: { status?: "open" | "all"; include_acked?: boolean; limit?: number } = {}) =>
      req<BossAlert[]>("GET", `/api/boss/alerts${qs({ ...p, include_acked: p.include_acked === undefined ? undefined : String(p.include_acked) })}`),
    ackBossAlert: (proposalId: number) => req<BossAlert>("POST", `/api/boss/alerts/${proposalId}/ack`),
    updateSnapshot: (signal?: AbortSignal) => req<UpdateSnapshot>("GET", "/api/update", undefined, signal),
    checkUpdate: (signal?: AbortSignal) => req<UpdateSnapshot>("POST", "/api/update/check", undefined, signal),
    /** 不带超时：中途取消可能打断已送达的提交，由调用方标记为待确认 */
    applyUpdate: (body: UpdateApplyRequest) => req<{ job: UpdateJob }>("POST", "/api/update/apply", body),
  };

  // 工具定义缓存：调用工具前按 schema 决定是否在 arguments 里带 contact_id
  let toolsCache: Promise<ToolDef[]> | null = null;
  function cachedTools(): Promise<ToolDef[]> {
    if (!toolsCache) {
      const pending = api.tools();
      toolsCache = pending;
      void pending.catch(() => { if (toolsCache === pending) toolsCache = null; });
    }
    return toolsCache;
  }
  async function callTool(name: string, args: Record<string, unknown>, contactId?: string) {
    const generation = options.generation?.();
    let a = args;
    try {
      const def = (await cachedTools()).find((t) => t.function.name === name);
      const props = def?.function.parameters?.properties;
      if (contactId && props && "contact_id" in props && !("contact_id" in a)) a = { ...a, contact_id: contactId };
    } catch {
      /* 拿不到 schema 时照原样调用 */
    }
    if (generation !== options.generation?.()) throw new ApiError(0, "连接已更改");
    return api.runTool(name, a, contactId);
  }

  return {
    ...api, device, base, absUrl, cachedTools, callTool,
    clearToolsCache: () => { toolsCache = null; },
    fileUrl: (path: string) => absUrl("/api/files/" + path.split("/").map(enc).join("/")),
    exportUrl: (id: string) => absUrl(`/api/contacts/${enc(id)}/export`),
  };
}

export interface ApiClient extends ReturnType<typeof createApiClient> {}
