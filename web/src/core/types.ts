// 后端 API 契约中的数据类型，字段名与 core/server.py 一一对应

export type ConvStatus = "bot" | "draft" | "human" | "resolved";
export type Role = "customer" | "agent" | "human" | "system";
export type Kind = "text" | "file" | "event" | "location";
export type FieldType = "string" | "int" | "number" | "bool" | "enum" | "list" | "date";
export type OptionTone = "gray" | "blue" | "ok" | "warn" | "danger";
export type FieldPlacement = "key" | "more";
export type FieldAiAccess = "write" | "read" | "none";
export type Urgency = "low" | "normal" | "high";

export interface Health { llm: boolean; amap: boolean; workspace: string }

export interface ConversationItem {
  contact_id: string;
  agent_id?: string | null;
  name: string;
  stage: string;
  channel: string;
  channel_account_id?: string;
  account_name?: string | null;
  status: ConvStatus;
  unread: number;
  updated_at: number;
  last_text: string;
  last_role: Role | null;
  last_kind: Kind | null;
  open_handoff: boolean;
  has_draft?: boolean;
  tags?: string[];
}

export interface FieldSpec {
  name: string;
  label: string;
  type: FieldType;
  /** enum：非空且不重复；list：非空为多选，省略或为空是自由标签 */
  options?: string[];
  option_tones?: Record<string, OptionTone>;
  editable: boolean;
  /** 系统字段：id、name、phone、channel、stage、tags */
  system?: boolean;
  required?: boolean;
  default?: unknown;
  placement?: FieldPlacement;
  in_table?: boolean;
  /** 已停用：界面不显示，磁盘上的值保留 */
  hidden?: boolean;
  ai_access?: FieldAiAccess;
  format?: "plain" | "currency" | "percent" | "progress" | "rating" | "url" | "phone" | "email";
  unit?: string;
}

export interface WorkspaceInfo {
  revision: string;
  name: string;
  description: string;
  preset: "general" | "rider";
  modules: string[];
}
export interface WorkspacePatch { revision: string; name?: string; description?: string }

export interface FieldUsage {
  revision: string;
  filled: number;
  options: Record<string, number>;
  invalid: number;
}
export interface ClientSchemaPayload { revision: string; fields: FieldSpec[]; effective_fields: FieldSpec[] }
export interface FieldCreate { revision: string; request_id?: string; field: Omit<FieldSpec, "name"> & { name?: string } }
export interface FieldPatch {
  revision: string;
  changes: Partial<Omit<FieldSpec, "name">>;
  /** 旧选项 → 新选项；null 表示清空 */
  replacements?: Record<string, string | null>;
}
export interface FieldOrderItem { name: string; placement: FieldPlacement }
export interface ContactCreate {
  name: string;
  phone?: string;
  channel?: string;
  city?: string;
  fields?: Record<string, unknown>;
}

export interface Handoff { id: string | number; reason: string; urgency: Urgency; created_at: number }

export interface DraftToolTrace {
  name: string;
  arguments: Record<string, unknown>;
  ok: boolean;
  result?: unknown;
  staged?: boolean;
}

export interface DraftPendingAction {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  writes: boolean;
}

export interface DraftLineageReason {
  draft_id: string;
  attempt: number;
  reason: string;
}

export interface ActiveDraft {
  id: string;
  contact_id: string;
  text: string;
  bubbles: string[];
  tool_trace: DraftToolTrace[];
  pending_actions: DraftPendingAction[];
  turn_id?: string | null;
  parent_draft_id?: string | null;
  root_draft_id?: string | null;
  attempt?: number;
  lineage_reasons?: DraftLineageReason[];
  status: string;
  last_customer_id?: number | null;
  stale?: boolean;
  meta: Record<string, unknown>;
  created_at: number;
  updated_at: number;
}

export interface Contact {
  id: string;
  meta: Record<string, unknown>;
  body: string;
  schema: FieldSpec[];
  conversation: Pick<ConversationItem, "contact_id" | "agent_id" | "channel" | "channel_account_id" | "status" | "unread" | "updated_at">;
  identities?: ChannelIdentity[];
  handoffs: Handoff[];
  active_draft?: ActiveDraft | null;
  ai_pending?: boolean;
  started_at?: number | null;
  last_ai?: { agent_id?: string; provider?: string; model?: string; lora?: string } | null;
}

export interface BoardRow extends ConversationItem {
  meta: Record<string, unknown>;
  handoff: Pick<Handoff, "reason" | "urgency" | "created_at"> | null;
}

export interface Board { schema: FieldSpec[]; rows: BoardRow[] }

export interface FileMeta { path: string; name: string; size: number; url: string }

export interface Message {
  id: number;
  contact_id: string;
  role: Role;
  kind: Kind;
  text: string;
  meta: Record<string, any>;
  created_at: number;
}

export interface FileEntry { path: string; name: string; size: number }

export interface Job {
  id: string;
  title: string;
  company: string;
  city: string;
  district: string;
  address: string;
  location: string;
  salary: string;
  headcount: number | null; // null：名额待确认
  filled: number | null;
  remaining: number | null;
  status: string;
  requirements: string[];
  tags: string[];
  updated: string;
  body: string;
}

export interface WikiCategory { id: string; name: string }
export interface WikiCategoriesPayload { revision: string; items: WikiCategory[] }
export interface WikiCategoriesPut {
  revision: string;
  items: { id?: string; name: string }[];
  /** 被删分类 → 目标分类；空串为未分类 */
  moves?: Record<string, string>;
}
export interface WikiEntry {
  path: string;
  title: string;
  /** 空串为未分类 */
  category: string;
  updated: string;
  agent_access: boolean;
  revision: string;
  readonly: boolean;
}
export interface WikiDoc extends WikiEntry { meta: Record<string, unknown>; body: string }
export interface WikiDocCreate { request_id?: string; title: string; category?: string; body: string; agent_access?: boolean }
export interface WikiDocUpdate { path: string; revision: string; title?: string; category?: string; body?: string; agent_access?: boolean }
export interface WikiHit { path: string; title: string; snippet: string; score: number; meta: Record<string, unknown> }
export interface WikiTableSummary {
  id: string;
  title: string;
  description: string;
  category: string;
  agent_access: boolean;
  row_count: number;
  field_count: number;
  updated: string;
  revision: string;
}
export interface WikiTableRow {
  id: string;
  contact_id?: string | null;
  values: Record<string, unknown>;
  body?: string;
  created_at?: number;
  updated_at?: number;
}
export interface WikiTable {
  id: string;
  title: string;
  description: string;
  category: string;
  agent_access: boolean;
  updated: string;
  revision: string;
  fields: FieldSpec[];
  views?: import("./table").TableView[];
  rows: WikiTableRow[];
}
export interface WikiTableCreate {
  id?: string;
  title: string;
  description?: string;
  category?: string;
  agent_access?: boolean;
  fields?: Partial<FieldSpec>[];
  views?: Partial<import("./table").TableView>[];
}
export interface WikiTableMetaPatch {
  revision: string;
  title?: string;
  description?: string;
  category?: string;
  agent_access?: boolean;
}
export interface WikiSyncOp {
  op_id: string;
  origin_device: string;
  origin_name: string;
  origin_seq: number;
  action: "create" | "update" | "delete";
  path: string;
  title: string;
  content: string | null;
  content_sha: string;
  parent_op_id: string;
  created_at: number;
}
export interface WikiSyncOpsPayload {
  device_id: string;
  device_name: string;
  ops: WikiSyncOp[];
}
export interface WikiSyncApplyResult {
  applied: number;
  skipped: number;
  conflicts: number;
  rejected: number;
  items: { op_id: string; path: string; action: string; conflict: boolean }[];
}

export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  tools: string[];
}

export interface Skill extends SkillSummary {
  body: string;
}

export type SkillPatch = Partial<Omit<Skill, "id">>;
export type SkillCreate = SkillPatch & { name: string; id?: string };

export interface JsonSchema {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  default?: unknown;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  minimum?: number;
  maximum?: number;
}

export interface ToolDef {
  type: string;
  function: { name: string; description: string; parameters: JsonSchema };
  writes: boolean;
}

export interface ToolResult { ok: boolean; result?: unknown; error?: string }

export type AnnotationSource = "selection" | "message" | "draft_edit" | "human_reply";

export interface AnnotationSpanEdit {
  message_id: number;
  start: number;
  end: number;
  quote: string;
  replacement: string | null;
  comment?: string | null;
}

export interface AnnotationTurnEdit {
  message_id: null;
  bubbles: string[];
  comment?: string | null;
}

export type AnnotationEdit = AnnotationSpanEdit | AnnotationTurnEdit;

export interface ToolFeedbackItem {
  step_index: number;
  tool_name: string;
  verdict: "reject" | "issue";
  reason: string;
}

export type AnnotationEntryMode = "human_reply" | "human_rewrite" | "critique_only";

export interface AnnotationSample {
  v: number;
  context: { role: string; content: string }[];
  rejected: string;
  chosen: string | null;
  comment?: string;
  edit_ratio: number;
  tool_trace: { name: string; arguments: Record<string, unknown>; ok: boolean; result?: unknown; staged?: boolean }[];
  tool_feedback?: ToolFeedbackItem[];
  divergence?: "shared_readonly_prefix" | "tool_path";
  retry_count?: number;
  redaction: Record<string, number>;
  entry_mode?: AnnotationEntryMode;
  chosen_human_written?: boolean;
}

export interface Annotation {
  id: number;
  contact_id: string;
  turn_key: string;
  message_ids: number[];
  source: AnnotationSource;
  edits: AnnotationEdit[];
  comment: string;
  tool_feedback?: ToolFeedbackItem[];
  has_rewrite: boolean;
  dpo_eligible: boolean;
  ineligible_reason: string | null;
  sample: AnnotationSample;
  sample_sha: string;
  agent_id: string | null;
  persona_id: string | null;
  persona_version: string | null;
  provider: string | null;
  model: string | null;
  base_model: string | null;
  lora: string | null;
  prompt_sha: string | null;
  proposal_status: string;
  proposal_run_id: number | null;
  attribution: Record<string, unknown> | null;
  revision: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface AssistantRef {
  kind: "contact" | "wiki" | "conversation";
  id: string;
  title: string;
}

export interface AssistantMessage {
  id: number;
  role: "user" | "assistant";
  text: string;
  refs: AssistantRef[];
  steps: string[];
  created_at: number;
}

export type ServerEvent =
  | { type: "account.changed" | "account.revoked" | "fleet.changed"; contact_id?: never }
  | { type: "pair_request"; action?: "created" | "resolved"; request_id?: string; contact_id?: never }
  | { type: "enroll.pin_rejected"; request_id: string; attempts_left: number; contact_id?: never }
  | { type: "assistant.step"; request_id: string; text: string; contact_id?: never }
  | {
      type: "agent";
      agent_id: string;
      deleted?: boolean;
      action?: "create" | "update" | "delete";
      name?: string;
      actor?: string;
      device_id?: string;
      contact_id?: never;
    }
  | { type: "persona"; persona_id: string; deleted?: boolean; contact_id?: never }
  | { type: "plugin"; id: string; contact_id?: never }
  | { type: "channel"; account_id: string; deleted?: boolean; contact_id?: never }
  | { type: "skill"; skill_id: string; deleted?: boolean; contact_id?: never }
  | { type: "workspace"; revision: string; contact_id?: never }
  | { type: "client_schema"; revision: string; contact_id?: never }
  | {
      type: "wiki";
      path?: string;
      table_id?: string;
      table_row?: boolean;
      deleted?: boolean;
      categories?: boolean;
      action?: "create" | "update" | "delete";
      title?: string;
      actor?: string;
      origin_device?: string;
      origin_name?: string;
      op_id?: string;
      remote?: boolean;
      conflict?: boolean;
      contact_id?: never;
    }
  | { type: "message"; message: Message; unread?: number }
  | { type: "draft"; contact_id: string; draft: ActiveDraft | null; cleared_id?: string }
  | { type: "annotation"; contact_id: string; annotation?: Annotation; deleted?: number }
  | { type: "agent_turn"; contact_id: string; active: boolean }
  | { type: "conversation"; contact_id: string; status?: ConvStatus; unread?: number; agent_id?: string | null; [k: string]: unknown }
  /** 新建转人工带 handoff；人工切换会话状态后后端关闭全部未处理请求，发 resolved: true */
  | { type: "handoff"; contact_id?: string; handoff?: Handoff & { contact_id: string }; resolved?: boolean; [k: string]: unknown }
  | { type: "contact"; contact_id: string; deleted?: boolean; [k: string]: unknown }
  | { type: "proposal"; persona_id: string; run_id: number; status: string; proposal_id?: number; contact_id?: never }
  | { type: "boss_alert"; proposal_id: number; proposal_ids?: number[]; persona_id: string; acked?: boolean; contact_id?: never }
  | { type: "import_batch"; persona_id: string; batch_id: string; deleted?: boolean; contact_id?: never };

// ---------------------------------------------------------------- 提议

export interface ProposalSettings {
  provider: string | null;
  model: string | null;
  temperature: number;
  effective: { provider: string | null; model: string | null; usable: boolean };
}
export type ProposalSettingsPatch = { provider?: string | null; model?: string | null; temperature?: number | null };

// ---------------------------------------------------------------- 历史导入

export interface ImportBatch {
  id: string;
  persona_id: string;
  label: string;
  staff_name: string;
  file_names: string[];
  conversation_count: number;
  message_count: number;
  reply_count: number;
  pending_count: number;
  proposed_count: number;
  /** 已处理但未产出提议（无法归因 / 已覆盖等） */
  processed_count: number;
  running: boolean;
  created_at: number;
}
export interface ImportedMessage {
  id: number;
  contact_id: string;
  role: "customer" | "human" | "agent" | "system";
  kind: string;
  text: string;
  meta: Record<string, unknown>;
  created_at: number;
  learned: boolean;
  annotation_id: number | null;
  /** 已学习的人工回复轮次的最后一个气泡 */
  turn_last: boolean;
}
export interface ImportConversation {
  contact_id: string;
  display_name: string;
  message_count: number;
  reply_count: number;
  messages: ImportedMessage[];
}
export interface ImportBatchDetail extends ImportBatch { conversations: ImportConversation[] }
export interface ImportBatchDeleteResult {
  ok: boolean;
  id: string;
  deleted_conversations: number;
  deleted_pending_annotations: number;
  kept_annotations: number;
}

export type ProposalRunStatus = "queued" | "attributing" | "merging" | "done" | "no_change" | "failed";
export interface ProposalRunCounts {
  total: number; attributed: number; unattributable: number; covered: number; clues: number; expired: number;
  proposals: number; feedback_proposals: number; boss_alerts: number;
}
export interface ProposalRun {
  id: number;
  persona_id: string;
  base_version: string;
  status: ProposalRunStatus;
  trigger: string;
  annotation_ids: number[];
  counts: ProposalRunCounts;
  provider: string | null;
  model: string | null;
  error: string | null;
  started_at: number;
  finished_at: number | null;
}

export type ProposalTarget = "persona_style" | "playbook_rule" | "skill_sop" | "wiki_fact" | "example";
export interface ProposalEvidence { from: "rejected" | "chosen" | "comment"; quote: string }
export interface ProposalAttribution {
  verdict: string;
  target: ProposalTarget | null;
  reason_code: string | null;
  confidence: number | null;
  observed_error: string;
  evidence: ProposalEvidence[];
  gate_failed: string | null;
  gate_note: string | null;
  sensitive: boolean;
  data_source_issue: boolean;
  explicit: boolean;
  payload: Record<string, unknown>;
  /** 同一条标注拆出的其余独立归因（每条各成一条提议） */
  more?: { target: ProposalTarget | null; observed_error: string; payload: Record<string, unknown> }[];
}
export interface ProposalRunItem {
  annotation_id: number;
  contact_id: string;
  contact_hash: string;
  source: AnnotationSource;
  rejected: string;
  chosen: string | null;
  comment: string;
  edit_ratio: number;
  tool_trace_count?: number;
  tool_feedback_count?: number;
  proposal_status: string;
  attribution: ProposalAttribution | null;
  proposal_ids: number[];
}
export interface ProposalRunDetail extends ProposalRun { items: ProposalRunItem[] }

export type ProposalCategory = "feedback" | "example";
export type ProposalStatus = "open" | "accepted" | "reverted" | "rejected" | "stale";
export type ProposalScope = "persona" | "company";
export type ConflictChoice = "wiki" | "chat" | "scoped";
export interface ProposalQuoteEvidence {
  contact_id: string;
  persona_id: string;
  observed_at: number;
  message_id: number | null;
  quote: string;
}
export interface ProposalEvidenceRecord {
  proposal_id: number;
  observation_id: number;
  contact_id: string;
  persona_id: string;
  kind: string;
  payload: Record<string, unknown>;
  quotes: { turn?: string; message_id?: number | null; quote: string; observed_at?: number }[];
  observed_at: number;
  cluster_id: string | null;
}
export interface Proposal {
  id: number;
  run_id: number;
  persona_id: string;
  persona_version: string;
  scope?: ProposalScope;
  source_persona_ids?: string[];
  category: ProposalCategory;
  target: ProposalTarget;
  target_ref: string | null;
  title: string;
  rationale: string;
  base_sha: string | null;
  before_text: string | null;
  after_text: string | null;
  payload: Record<string, unknown>;
  applied_patch: Record<string, unknown> | null;
  signature: string;
  sensitive: boolean;
  source_annotation_ids: number[];
  evidence?: ProposalQuoteEvidence[];
  flags?: string[];
  status: ProposalStatus;
  decided_at: number | null;
  decision_note: string | null;
  applied_ref: string | null;
  reverted_at: number | null;
  revert_note: string | null;
  boss_notified: boolean;
  boss_ack_at: number | null;
  created_at: number;
}
export interface ProposalAcceptAll {
  accepted: Proposal[];
  skipped: { proposal_id: number; title: string; target: ProposalTarget; reason: "sensitive" | "manual_required" }[];
  failed: { proposal_id: number; title: string; target: ProposalTarget; error: string }[];
}

export interface BossAlert {
  id: number;
  proposal_id: number;
  run_id: number;
  persona_id: string;
  persona_name: string;
  persona_version: string;
  scope?: ProposalScope;
  target: ProposalTarget;
  target_ref: string | null;
  title: string;
  rationale: string;
  data_source_issue: boolean;
  tool_name: string | null;
  sensitive: boolean;
  flags?: string[];
  payload?: Record<string, unknown>;
  before_text: string | null;
  after_text: string | null;
  status: ProposalStatus;
  boss_ack_at: number | null;
  source_annotation_ids: number[];
  created_at: number;
}

export interface AgentModel {
  provider: string | null;
  model: string | null;
  lora: string | null;
  temperature: number | null;
  embedding?: string | null;
}

export interface AgentSettings {
  name: string;
  avatar: string;
  enabled: boolean;
  description: string;
  default: boolean;
  /** 兼容旧设备的学习资料编号与线上版本 */
  persona_id: string | null;
  persona_version: string | null;
  model: AgentModel;
  tools: string[];
  skills: string[] | null;
  channels: string[];
}

export interface AgentSummary extends AgentSettings {
  active_version?: string;
  versions?: string[];
  id: string;
  persona_name: string | null;
  conversations: number;
}

export interface Agent extends AgentSummary {
  version_revision?: string;
  settings_revision?: string;
  version?: string;
  active_model?: AgentModel;
  persona: string;
  playbook: string;
}

export type AgentSetup = Omit<AgentSettings, "persona_id" | "persona_version" | "model">;
export type AgentPatch = Partial<AgentSetup> & { active_version?: string; expected_settings_revision?: string };
export type VersionDraft = Pick<Agent, "model" | "persona" | "playbook">;
export type AgentVersionSave = Partial<Omit<VersionDraft, "model">> & { model?: AgentModel | null; expected_revision?: string };
export type AgentVersionPut = AgentVersionSave;
export type AgentVersionCreate = AgentVersionPut & { client_request_id?: string; from_version: string; activate?: boolean };
export type AgentCreate = Partial<AgentSetup> & AgentVersionPut & { client_request_id?: string; name: string; id?: string; copy_from?: string; copy_from_version?: string };

export interface AgentExampleMessage {
  role: "user" | "assistant";
  text: string;
}

export interface AgentExample {
  id: string;
  index: number;
  source: string;
  situation: string;
  action: string;
  time: string;
  comparison_source: string;
  proposal_id?: number | null;
  context: AgentExampleMessage[];
  comparison: string[];
  staff: string[];
  is_contrastive: boolean;
}

export interface AgentExamplesResponse {
  version: string;
  total: number;
  items: AgentExample[];
}

export interface ModelLora { name: string; label: string; base?: string }

export type ModelKind = "local" | "remote";

export interface ModelSettings {
  label: string;
  kind: ModelKind;
  base_url: string;
  model: string;
  service_tier?: string | null;
  supports_lora: boolean;
  loras: ModelLora[];
}

export interface ModelService extends ModelSettings {
  id: string;
  key_configured: boolean;
  key_source: "secrets" | "env" | "none";
  api_key_env?: string | null;
  enabled?: boolean;
  usable?: boolean;
  virtual?: boolean;
}

export type ModelPatch = Partial<Omit<ModelSettings, "loras"> & Pick<ModelService, "api_key_env" | "enabled">> & {
  loras?: (string | { name: string; label?: string; base?: string })[];
  api_key?: string | null;
};
export type ModelCreate = ModelPatch & { id?: string };

export type EmbeddingKind = ModelKind;

export interface EmbeddingSettings {
  label: string;
  kind: EmbeddingKind;
  backend: string;
  base_url: string;
  model: string;
  dimensions: number | null;
  api_key_env?: string | null;
  enabled: boolean;
}

export interface EmbeddingService extends EmbeddingSettings {
  id: string;
  key_configured: boolean;
  key_source: "secrets" | "env" | "none";
  active: boolean;
  usable: boolean;
  available: boolean;
  virtual: boolean;
}

export type EmbeddingPatch = Partial<EmbeddingSettings> & { api_key?: string | null };
export type EmbeddingCreate = EmbeddingPatch & { id?: string };

export interface EmbeddingTest {
  ok: boolean;
  latency_ms: number;
  model: string;
  backend: string;
  dimensions: number | null;
  error?: string;
}

export interface ModelTest {
  ok: boolean;
  latency_ms: number;
  model: string;
  error?: string;
}

export interface PluginTool {
  name: string;
  description: string;
  writes: boolean;
  parameters: JsonSchema;
  available?: boolean;
}

export interface PluginField {
  name: string;
  label: string;
  type: string;
  secret?: boolean;
  required?: boolean;
  options?: string[];
}

export interface Plugin {
  id: string;
  name: string;
  icon: string;
  category: string;
  description: string;
  version: string;
  kind: "builtin" | "connector" | "mcp";
  auth: "none" | "api_key" | "oauth2";
  status: "enabled" | "disabled" | "needs_auth" | "error";
  account?: string;
  error?: string;
  tools: PluginTool[];
  config_schema: PluginField[];
  config: Record<string, unknown>;
}

export interface McpSettings {
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
}

export interface ChannelCapabilities {
  text: boolean;
  file: boolean;
  image: boolean;
  location: boolean;
  webhook: boolean;
  long_connection: boolean;
  qr_login: boolean;
  group_chat: boolean;
}

export type ChannelAccountStatus =
  | "disabled"
  | "disconnected"
  | "needs_auth"
  | "qr_pending"
  | "connecting"
  | "connected"
  | "error";

export interface ChannelLoginState {
  status: ChannelAccountStatus;
  qr_url?: string;
  qr_data?: string;
  account_label?: string;
  error?: string;
  updated_at: number;
}

export type ChannelLoginStage =
  | "starting"
  | "qr_ready"
  | "confirm_on_phone"
  | "qr_expired"
  | "quick_login"
  | "risk_notice"
  | "verify"
  | "syncing"
  | "connected"
  | "unavailable"
  | "waiting_bridge"
  | "wechat_not_running"
  | "wechat_logged_out";

export type ChannelLoginAction =
  | "dismiss_notice"
  | "quick_login"
  | "switch_to_qr"
  | "refresh_qr"
  | "rotate_token"
  | "unbind_bridge";

export interface WeChatBridgeStatus {
  mode: "home_bridge";
  connected: boolean;
  bridge_id: string;
  host: string;
  platform: string;
  gui_backend: string;
  wechat_status: string;
  wechat_account: string;
  wechat_version: string;
  last_heartbeat_at: number;
  bound_bridge_id: string;
  bound_bridge_host: string;
  msgs_last_minute: number;
  msgs_last_hour: number;
  max_msgs_per_minute: number;
  max_msgs_per_hour: number;
  quiet_hours: string;
  in_quiet_hours: boolean;
}

export interface WeChatBridgeChallenge extends WeChatBridgeStatus {
  account_id: string;
  token: string;
  server_url: string;
  server_url_is_placeholder?: boolean;
  suggested_server_urls?: string[];
  command_unix: string;
  command_win: string;
}

export interface WeChatBridgeLauncher {
  platform: "macos" | "windows";
  filename: string;
  mime: string;
  encoding: "utf-8" | "base64";
  content: string;
  server_url: string;
}

export interface WeChatBridgeTestResult {
  ok: boolean;
  chat_name: string;
  text: string;
  bridge_host?: string;
}

export interface ChannelLoginChallenge {
  stage?: ChannelLoginStage;
  qr_payload?: string;
  nickname?: string;
  notice?: string;
  message?: string;
  actions?: ChannelLoginAction[];
  status?: ChannelAccountStatus;
  /** 飞书扫码创建应用：浏览器打开的配置链接，须与 qr_payload 一致 */
  open_url?: string;
  /** 微信本机纯 GUI 桥接配置与实时状态 */
  bridge?: WeChatBridgeChallenge;
}

export interface LarkCliProfile {
  name: string;
  app_id: string;
  brand: string;
  active: boolean;
  in_use: "external" | "account" | null;
  bound_account?: { id: string; name: string } | null;
}

export interface ChannelDriver {
  id: string;
  channel_type: string;
  name: string;
  icon: string;
  description: string;
  version: string;
  auth: string;
  config_schema: PluginField[];
  capabilities: ChannelCapabilities;
  implemented: boolean;
  builtin: boolean;
  account_count: number;
  can_install?: boolean;
  configured_instances?: { id: string; name: string }[];
  lark_cli?: { available: boolean; profiles: LarkCliProfile[]; error?: string | null };
  home_bridge?: {
    supported: boolean;
    default_server_url?: string;
    bridges: { id: string; name: string; risk_level: string }[];
  };
}

export interface ChannelAccount {
  id: string;
  driver: string;
  driver_name: string;
  channel_type: string;
  icon: string;
  name: string;
  enabled: boolean;
  builtin: boolean;
  managed_instance?: boolean;
  status: ChannelAccountStatus;
  login_state: ChannelLoginState;
  error?: string | null;
  auth: string;
  config_schema: PluginField[];
  config: Record<string, unknown>;
  capabilities: ChannelCapabilities;
  webhook_path?: string | null;
  bridge_status?: WeChatBridgeStatus;
}

export interface ChannelAccountCreate {
  driver: string;
  configured_instance?: string;
  managed_instance?: boolean;
  cli_setup?: "new";
  name: string;
  id?: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
}

export interface ChannelAccountPatch {
  name?: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
}

export interface ChannelIdentity {
  account_id: string;
  account_name?: string;
  external_user_id: string;
  driver: string;
  channel_type: string;
  contact_id: string;
  external_chat_id: string;
  union_id?: string;
  phone?: string;
  sender_name?: string;
  meta: Record<string, unknown>;
  created_at: number;
  updated_at: number;
}

// ---------------------------------------------------------------- 更新（update_v1）

export type UpdatePhase =
  | "preparing" | "draining" | "switching" | "succeeded"
  | "failed" | "rolled_back" | "rollback_failed" | "interrupted";

export type UpdateBlockerCode =
  | "NOT_GIT" | "WRONG_BRANCH" | "LOCAL_CHANGES" | "DIVERGED"
  | "GIT_BUSY" | "IGNORED_CONFLICT" | "UNVERIFIED_SIGNATURE" | "UNMANAGED" | "LOW_DISK";

export type UpdateCheckErrorCode = "REMOTE_AUTH" | "REMOTE_UNREACHABLE" | "CHECK_FAILED";

export interface UpdateBlocker { code: UpdateBlockerCode; message: string; }
export interface UpdateCommitChange { commit: string; subject: string; }
export interface UpdateCurrent { version: string; commit: string | null; dirty: boolean; epoch: string; }
export interface UpdateLatest { version: string | null; commit: string; behind: number; changes: UpdateCommitChange[]; }
export interface DesktopReleaseInfo { version: string; tag: string; url: string; }
export interface UpdateApplyInfo {
  mode: "systemd" | "manual";
  ready: boolean;
  blockers: UpdateBlocker[];
  command: string | null;
  service_name: string | null;
  web_notice: string | null;
}
export interface UpdateJob {
  id: string;
  request_id: string;
  from_commit: string;
  from_version: string;
  target_commit: string;
  target_version: string | null;
  phase: UpdatePhase;
  error: string | null;
  error_code: string | null;
  web_notice: string | null;
  started_at: number;
  updated_at: number;
  finished_at: number | null;
}
export interface UpdateSnapshot {
  current: UpdateCurrent;
  disk_commit: string | null;
  latest: UpdateLatest | null;
  desktop_release: DesktopReleaseInfo | null;
  checked_at: number | null;
  checking: boolean;
  check_error: { code: UpdateCheckErrorCode; message: string } | null;
  apply: UpdateApplyInfo;
  job: UpdateJob | null;
}
export interface UpdateApplyRequest { request_id: string; expected_current: string; target: string; }

export type ProposalKind = "knowledge" | "skill" | "style";
export interface BossCount {
  kind: ProposalKind; persona_id: string | null; open: number; unacked: number; urgent: number;
}
export interface BossDigest extends Omit<BossCount, "urgent"> {
  accepted: number; rejected: number; other: number; titles: string[]; open_ids: number[];
  latest_at: number; handled_at: number | null;
}
export interface BossFeed {
  generated_at: number; window_start: number;
  counts: BossCount[];
  alerts: (BossAlert & { handled_at: number | null })[];
  digests: BossDigest[];
  customers: { contact_id: string; outcome: "approved" | "ai" | "resolved"; handled_at: number }[];
}
export interface BossAckResult {
  updated_ids: number[];
  skipped: { id: number; reason: "not_found" | "not_open" }[];
}
