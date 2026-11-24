// 后端 API 契约中的数据类型，字段名与 core/server.py 一一对应

export type ConvStatus = "bot" | "human" | "resolved";
export type Role = "customer" | "agent" | "human" | "system";
export type Kind = "text" | "file" | "event" | "location";
export type FieldType = "string" | "int" | "bool" | "enum" | "list" | "date";
export type Urgency = "low" | "normal" | "high";

export interface Health { llm: boolean; amap: boolean; workspace: string }

export interface ConversationItem {
  contact_id: string;
  agent_id?: string | null;
  name: string;
  stage: string;
  channel: string;
  status: ConvStatus;
  unread: number;
  updated_at: number;
  last_text: string;
  last_role: Role | null;
  last_kind: Kind | null;
  open_handoff: boolean;
  tags?: string[];
}

export interface FieldSpec {
  name: string;
  label: string;
  type: FieldType;
  options?: string[];
  editable: boolean;
}

export interface Handoff { id: string | number; reason: string; urgency: Urgency; created_at: number }

export interface Contact {
  id: string;
  meta: Record<string, unknown>;
  body: string;
  schema: FieldSpec[];
  conversation: Pick<ConversationItem, "contact_id" | "agent_id" | "channel" | "status" | "unread" | "updated_at">;
  handoffs: Handoff[];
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

export interface WikiEntry { path: string; title: string; category: string }
export interface WikiDoc { path: string; meta: Record<string, unknown>; body: string }
export interface WikiHit { path: string; title: string; snippet: string; score: number; meta: Record<string, unknown> }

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

export type DpoFormat = "trl" | "llamafactory" | "mlx";
export type AnnotationSource = "selection" | "message" | "draft_edit";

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

export interface AnnotationSample {
  v: number;
  context: { role: string; content: string }[];
  rejected: string;
  chosen: string | null;
  comment?: string;
  edit_ratio: number;
  tool_trace: { name: string; arguments: Record<string, unknown>; ok: boolean; result?: unknown }[];
  redaction: Record<string, number>;
}

export interface Annotation {
  id: number;
  contact_id: string;
  turn_key: string;
  message_ids: number[];
  source: AnnotationSource;
  edits: AnnotationEdit[];
  comment: string;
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
  dream_status: string;
  dream_run_id: number | null;
  attribution: Record<string, unknown> | null;
  revision: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export type ServerEvent =
  | { type: "agent"; agent_id: string; deleted?: boolean; contact_id?: never }
  | { type: "persona"; persona_id: string; deleted?: boolean; contact_id?: never }
  | { type: "plugin"; id: string; contact_id?: never }
  | { type: "skill"; skill_id: string; deleted?: boolean; contact_id?: never }
  | { type: "message"; message: Message; unread?: number }
  | { type: "annotation"; contact_id: string; annotation?: Annotation; deleted?: number }
  | { type: "agent_turn"; contact_id: string; active: boolean }
  | { type: "conversation"; contact_id: string; status?: ConvStatus; unread?: number; agent_id?: string | null; [k: string]: unknown }
  /** 新建转人工带 handoff；人工切换会话状态后后端关闭全部未处理请求，发 resolved: true */
  | { type: "handoff"; contact_id?: string; handoff?: Handoff & { contact_id: string }; resolved?: boolean; [k: string]: unknown }
  | { type: "contact"; contact_id: string; deleted?: boolean; [k: string]: unknown };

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
  /** 引用人格库中的人格与固定版本 */
  persona_id: string | null;
  persona_version: string | null;
  model: AgentModel;
  tools: string[];
  skills: string[] | null;
  channels: string[];
}

export interface AgentSummary extends AgentSettings {
  id: string;
  persona_name: string | null;
  conversations: number;
}

export interface PersonaUser { id: string; name: string; avatar: string; version: string | null }

export interface PersonaSummary {
  id: string;
  name: string;
  description: string;
  versions: string[];
  users: PersonaUser[];
}

export interface Persona extends PersonaSummary {
  version: string;
  persona: string;
  playbook: string;
}

export type PersonaCreate = { name: string; description?: string; id?: string; from?: { id: string; version?: string }; persona?: string; playbook?: string };

export interface Agent extends AgentSummary {
  persona: string;
  playbook: string;
}

export type AgentPatch = Partial<Omit<AgentSettings, "model"> & Pick<Agent, "persona" | "playbook">> & {
  model?: Partial<AgentModel>;
};
export type AgentCreate = AgentPatch & { name: string; id?: string; copy_from?: string };

export interface ModelLora { name: string; label: string; base?: string }

export type ModelKind = "local" | "remote";

export interface ModelSettings {
  label: string;
  kind: ModelKind;
  base_url: string;
  model: string;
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
