// 工作区资料与客户字段：每条连接一份内存缓存、能力协商与旧服务端回退，以及字段工具函数。
// 公司名、字段定义属于客户公司的数据，只放内存，不写入任何持久化存储。
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { errText, type ApiClient } from "./api";
import { useConnections, useDeviceConn, type DeviceConn, type DeviceKey, type EnvInfo } from "./devices";
import type { EventBus } from "./events";
import { channelLabel } from "./format";
import { getConvState, notifyStores, subscribeConvs, useMergedConvs, type Scope } from "./store";
import type { ClientSchemaPayload, FieldAiAccess, FieldOrderItem, FieldPlacement, FieldSpec, FieldType, OptionTone, WikiCategory, WikiDoc, WikiEntry, WorkspaceInfo } from "./types";

// ---------------------------------------------------------------- 能力协商

export type Capability = "workspace_v1" | "client_schema_v1" | "contact_expect_v1" | "wiki_write_v1" | "wiki_sync_v1" | "wiki_tables_v1" | "status_auto_reply_v1" | "agent_versions_v1" | "boss_feed_v1" | "assistant_v1";
/** 尚未取得 env/info 时返回 null：未知不等于不支持 */
export const supports = (conn: Pick<DeviceConn, "info"> | undefined, cap: Capability): boolean | null =>
  conn?.info ? (conn.info.capabilities ?? []).includes(cap) : null;

// ---------------------------------------------------------------- 旧服务端回退
// 没有 workspace_v1 / client_schema_v1 的服务端都是当年的骑手招聘工作区，字段没有位置、颜色等属性。

const LEGACY_WORKSPACE: WorkspaceInfo = { revision: "", name: "", description: "", preset: "rider", modules: ["jobs", "interview"] };
const LEGACY_KEY_FIELDS = new Set(["stage", "city", "district", "address", "next_followup", "tags"]);
const LEGACY_STAGE_TONES: Record<string, OptionTone> = { 已入职: "ok", 不合适: "gray", 流失: "gray" };
const LEGACY_WIKI_CATEGORIES: Record<string, string> = { general: "通用文档", jobs: "岗位" };

export function adaptLegacySchema(schema: FieldSpec[]): FieldSpec[] {
  return schema.map((f) => ({
    ...f,
    system: isSystemField(f),
    placement: f.placement ?? (LEGACY_KEY_FIELDS.has(f.name) ? "key" : "more"),
    in_table: f.in_table ?? (f.name !== "id" && f.name !== "name"),
    ...(f.name === "stage" && !f.option_tones
      ? { option_tones: Object.fromEntries((f.options ?? []).map((o) => [o, LEGACY_STAGE_TONES[o] ?? "blue"])) }
      : {}),
  }));
}
/** 旧服务端的知识库没有版本和写接口，一律只读 */
export function adaptLegacyWiki<T extends Partial<WikiEntry> & { path: string; meta?: Record<string, unknown> }>(entry: T): T & WikiEntry {
  const updated = entry.meta?.updated, title = entry.meta?.title, category = entry.meta?.category;
  return {
    ...entry,
    title: entry.title ?? (typeof title === "string" ? title : entry.path),
    category: entry.category ?? (typeof category === "string" ? category : ""),
    updated: entry.updated ?? (typeof updated === "string" ? updated : ""),
    agent_access: true, revision: "", readonly: true,
  };
}
export const legacyWikiCategories = (entries: WikiEntry[]): WikiCategory[] =>
  [...new Set(entries.map((e) => e.category).filter(Boolean))].map((id) => ({ id, name: LEGACY_WIKI_CATEGORIES[id] ?? id }));
export const adaptLegacyDoc = (doc: Pick<WikiDoc, "path" | "meta" | "body">): WikiDoc => adaptLegacyWiki(doc);

// ---------------------------------------------------------------- 每台设备的缓存

/** legacy：数据来自旧服务端回退，不能编辑 */
export interface Slot<T> { data: T | null; error: string | null; legacy: boolean }
export interface DeviceWorkspaceState { workspace: Slot<WorkspaceInfo>; schema: Slot<ClientSchemaPayload> }
const EMPTY: DeviceWorkspaceState = {
  workspace: { data: null, error: null, legacy: false },
  schema: { data: null, error: null, legacy: false },
};

let revision = 0;
function bump() {
  revision++;
  notifyStores();
}

export function createDeviceWorkspaceStore(client: ApiClient, events: EventBus, getGeneration: () => number, getInfo: () => EnvInfo | null, isEnabled: () => boolean = () => true) {
  let destroyed = false;
  let state = EMPTY;

  function slot<K extends keyof DeviceWorkspaceState>(
    key: K, cap: Capability, fetch: () => Promise<NonNullable<DeviceWorkspaceState[K]["data"]>>, fallback: DeviceWorkspaceState[K]["data"],
  ) {
    type Value = DeviceWorkspaceState[K];
    let seq = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const put = (next: Partial<Value>) => {
      state = { ...state, [key]: { ...state[key], ...next } };
      bump();
    };
    async function load() {
      clearTimeout(timer);
      const info = getInfo();
      // 没连上或处于纯遥控模式就跳过加载
      if (destroyed || !info || !isEnabled()) return;
      const generation = getGeneration(), mine = ++seq;
      if (!(info.capabilities ?? []).includes(cap)) {
        put({ data: state[key].legacy ? state[key].data : fallback, error: null, legacy: true } as Partial<Value>);
        return;
      }
      // 设备已升级：回退数据作废，请求失败也不再沿用
      if (state[key].legacy) put({ data: null, error: null, legacy: false } as Partial<Value>);
      const stale = () => destroyed || mine !== seq || generation !== getGeneration();
      try {
        const data = await fetch();
        if (!stale()) put({ data, error: null, legacy: false } as Partial<Value>);
      } catch (e) {
        if (!stale()) put({ error: errText(e) } as Partial<Value>);
      }
    }
    return {
      load,
      soon() {
        clearTimeout(timer);
        timer = setTimeout(load, 200);
      },
      /** 写入成功后直接采用返回值，并作废更早发出的读取 */
      apply(data: NonNullable<Value["data"]>) {
        if (destroyed) return;
        seq++;
        put({ data, error: null, legacy: false } as Partial<Value>);
      },
      cancel() {
        seq++;
        clearTimeout(timer);
      },
    };
  }

  const workspace = slot("workspace", "workspace_v1", () => client.workspace(), LEGACY_WORKSPACE);
  const schema = slot("schema", "client_schema_v1", () => client.clientSchema(), null);
  const load = async () => { await Promise.all([workspace.load(), schema.load()]); };
  const offReconnect = events.onReconnect(() => void load());
  const offEvent = events.onEvent((e) => {
    if (e.type === "workspace") { if (e.revision !== state.workspace.data?.revision) workspace.soon(); }
    // 启停插件会改变 modules
    else if (e.type === "plugin") workspace.soon();
    else if (e.type === "client_schema") { if (e.revision !== state.schema.data?.revision) schema.soon(); }
  });
  return {
    get state() { return state; },
    load,
    loadWorkspace: workspace.load,
    loadSchema: schema.load,
    applyWorkspace: workspace.apply,
    applySchema: ({ revision, fields, effective_fields }: ClientSchemaPayload) => schema.apply({ revision, fields, effective_fields }),
    /** 旧服务端没有字段接口，沿用档案和总表里自带的字段定义 */
    learn(fields: FieldSpec[] | undefined) {
      const info = getInfo();
      if (destroyed || !fields || !info || (info.capabilities ?? []).includes("client_schema_v1")) return;
      const effective = adaptLegacySchema(fields);
      if (JSON.stringify(effective) === JSON.stringify(state.schema.data?.fields)) return;
      state = { ...state, schema: { data: { revision: "", fields: effective, effective_fields: effective }, error: null, legacy: true } };
      bump();
    },
    reset() {
      workspace.cancel();
      schema.cancel();
      state = EMPTY;
      bump();
    },
    destroy() {
      destroyed = true;
      workspace.cancel();
      schema.cancel();
      offReconnect();
      offEvent();
    },
  };
}
export interface DeviceWorkspaceStore extends ReturnType<typeof createDeviceWorkspaceStore> {}

// ---------------------------------------------------------------- 视图

export type LoadStatus = "offline" | "loading" | "error" | "ready";
function slotStatus(conn: DeviceConn | undefined, { data, error }: Slot<unknown>): LoadStatus {
  const phase = conn?.status.phase;
  if (phase !== "online" && phase !== "connecting") return "offline";
  return error ? "error" : data ? "ready" : "loading";
}

/** 工作区名称；未命名、旧服务端或未知时为空串 */
export function companyName(conn: DeviceConn | undefined): string {
  const slot = conn?.workspace.state.workspace;
  if (slot?.data) return slot.data.name.trim();
  return supports(conn, "workspace_v1") ? (conn?.info?.workspace_name ?? "").trim() : "";
}
export const workspaceTitle = (conn: DeviceConn | undefined): string => companyName(conn) || conn?.name || "";

export interface WorkspaceView {
  status: LoadStatus;
  /** 离线时是本次打开后读到的最后一份，从未读到则为 null */
  info: WorkspaceInfo | null;
  modules: readonly string[];
  error: string | null;
  legacy: boolean;
}
const NO_MODULES: readonly string[] = [];
export function workspaceView(conn: DeviceConn | undefined): WorkspaceView {
  const slot = conn?.workspace.state.workspace ?? EMPTY.workspace;
  return { status: slotStatus(conn, slot), info: slot.data, modules: slot.data?.modules ?? NO_MODULES, error: slot.error, legacy: slot.legacy };
}
export interface SchemaView { status: LoadStatus; payload: ClientSchemaPayload | null; fields: readonly FieldSpec[]; error: string | null; legacy: boolean }
const NO_FIELDS: readonly FieldSpec[] = [];
export function schemaView(conn: DeviceConn | undefined): SchemaView {
  const slot = conn?.workspace.state.schema ?? EMPTY.schema;
  return { status: slotStatus(conn, slot), payload: slot.data, fields: slot.data?.effective_fields ?? NO_FIELDS, error: slot.error, legacy: slot.legacy };
}

export function useWorkspaceRevision() {
  useConnections();
  return useSyncExternalStore(subscribeConvs, () => revision);
}
export function useWorkspace(device?: DeviceKey): WorkspaceView {
  useWorkspaceRevision();
  return workspaceView(useDeviceConn(device));
}
export function useSchema(device?: DeviceKey): SchemaView {
  useWorkspaceRevision();
  return schemaView(useDeviceConn(device));
}
/** 旧服务端没有字段接口：从该设备任意一份档案里取字段定义 */
export function useLegacySchema(conns: readonly DeviceConn[]) {
  const rev = useWorkspaceRevision();
  const { convs } = useMergedConvs();
  const asked = useRef(new Set<string>());
  useEffect(() => {
    for (const c of conns) {
      const id = c.convs.convs?.[0]?.contact_id;
      const key = `${c.identityKey}:${c.generation}`;
      if (!id || c.status.phase !== "online" || supports(c, "client_schema_v1") !== false || c.workspace.state.schema.data || asked.current.has(key)) continue;
      asked.current.add(key);
      c.client.contact(id).then((contact) => c.workspace.learn(contact.schema)).catch(() => { /* 取不到时不显示字段 */ });
    }
  }, [conns, convs, rev]);
}
/** 当前范围内的字段：单台设备为其有效字段，「全部」为已加载设备的交集 */
export function useScopeFields(): FieldSpec[] {
  const rev = useWorkspaceRevision();
  const { scope } = useMergedConvs();
  const connections = useConnections();
  return useMemo(
    () => scopeFields(connections.filter((c) => c.enabled && (scope === "all" || c.key === scope))),
    [rev, scope, connections], // eslint-disable-line react-hooks/exhaustive-deps
  );
}
export const scopeFields = (conns: DeviceConn[]): FieldSpec[] => {
  if (!conns.length) return [];
  if (conns.length > 1 && conns.some((c) => !c.workspace.state.schema.data)) return [];
  return intersectFields(conns.flatMap((c) => (c.workspace.state.schema.data ? [c.workspace.state.schema.data.effective_fields] : [])));
};
/** 核验单行所属设备已加载 schema，且目标字段未停用且类型一致 */
export function rowFieldCompatible(conns: readonly DeviceConn[], deviceKey: DeviceKey, spec: Pick<FieldSpec, "name" | "type">): boolean {
  const fields = conns.find((c) => c.key === deviceKey)?.workspace.state.schema.data?.effective_fields;
  if (!fields) return false;
  const own = fields.find((f) => f.name === spec.name && !f.hidden);
  return !!own && own.type === spec.type;
}
/** 设备能否写入；默认看操作权限和在线状态，需要特定能力的页面自行收紧 */
export type Writable = (conn: DeviceConn) => boolean;
const canOperate: Writable = (c) => c.canOperate;
/** 新建内容的写入目标：单公司范围锁定当前设备（不可写时禁止回退到其他公司），「全部」范围在多设备下始终显示实际目标 */
export function createTargetState(connections: readonly DeviceConn[], scope: Scope, routeDevice?: DeviceKey, writable: Writable = canOperate) {
  const enabled = connections.filter((c) => c.enabled);
  if (scope !== "all") {
    const scoped = enabled.find((c) => c.key === scope) ?? connections.find((c) => c.key === scope) ?? null;
    const usable = scoped && writable(scoped) ? [scoped] : [];
    return {
      locked: true as const,
      usable,
      canCreate: usable.length > 0,
      defaultDevice: scope,
      showTarget: false,
    };
  }
  const usable = enabled.filter(writable);
  const defaultDevice = (routeDevice && usable.find((c) => c.key === routeDevice)?.key) ?? usable[0]?.key ?? "local";
  return {
    locked: false as const,
    usable,
    canCreate: usable.length > 0,
    defaultDevice,
    showTarget: enabled.length >= 2,
  };
}
/** 表单打开期间固定已选设备，失去写权限时不自动漂移到另一家公司，必须由操作者显式改选 */
export function resolveWriteTarget(
  connections: readonly DeviceConn[],
  scope: Scope,
  pinnedDevice: DeviceKey,
  routeDevice?: DeviceKey,
  writable: Writable = canOperate,
) {
  const base = createTargetState(connections, scope, routeDevice, writable);
  const device = base.locked ? base.defaultDevice : pinnedDevice;
  const conn = connections.find((c) => c.key === device) ?? null;
  const canWrite = !!conn && writable(conn);
  const showPicker = base.showTarget && (base.usable.length >= 2 || (base.usable.length >= 1 && !canWrite));
  return { ...base, device, conn, canWrite, showPicker };
}

/** 打开表单时记下的范围、设备和设备身份；自动范围变化或设备换了身份都不会改写目标 */
export interface PinnedTarget { scope: Scope; device: DeviceKey; identity: string }
/** 新建深链接的目标范围：「全部」保持跨设备，单范围先按路由设备初始化，不等 effect 里的 followDevice */
export const routeWriteScope = (scope: Scope, routeDevice: DeviceKey): Scope => (scope === "all" ? "all" : routeDevice);
/** 有可写设备时固定目标；preferred 首次连接还没有结果时先等它，返回 null */
export function pinWriteTarget(connections: readonly DeviceConn[], scope: Scope, preferred: DeviceKey, writable?: Writable): PinnedTarget | null {
  const wanted = connections.find((c) => c.key === preferred);
  if (wanted?.enabled && wanted.status.phase === "connecting" && !wanted.info) return null;
  const { canCreate, defaultDevice: device } = createTargetState(connections, scope, preferred, writable);
  const conn = connections.find((c) => c.key === device);
  return canCreate && conn ? { scope, device, identity: conn.identityKey } : null;
}
export function resolvePinnedTarget(connections: readonly DeviceConn[], pinned: PinnedTarget, writable?: Writable) {
  const state = resolveWriteTarget(connections, pinned.scope, pinned.device, undefined, writable);
  return !state.conn || state.conn.identityKey === pinned.identity ? state
    : { ...state, canWrite: false, showPicker: state.showTarget && state.usable.length > 0 };
}
/** 新建表单的写入目标；组件挂载期间固定。没有任何可写设备时为 null */
export function useWriteTarget(preferred: DeviceKey, writable?: Writable, scopeOverride?: Scope) {
  useWorkspaceRevision();
  const { scope: storeScope } = useMergedConvs();
  const scope = scopeOverride ?? storeScope;
  const connections = useConnections();
  const [pinned, setPinned] = useState<PinnedTarget | null>(null);
  const current = pinned ?? pinWriteTarget(connections, scope, preferred, writable);
  if (current !== pinned) setPinned(current);
  if (!current) return null;
  return {
    ...resolvePinnedTarget(connections, current, writable),
    /** 由操作者改选 */
    pick(device: DeviceKey) {
      const conn = connections.find((c) => c.key === device);
      if (conn) setPinned({ ...current, device, identity: conn.identityKey });
    },
  };
}
export type WriteTarget = NonNullable<ReturnType<typeof useWriteTarget>>;

/** 一组设备能否使用某模块：任意一台启用即可；反复重连的离线设备不拖住其他设备的结论，全部没连上才算离线 */
export function moduleGate(conns: readonly DeviceConn[], name: string): "ready" | "loading" | "error" | "disabled" | "offline" {
  const views = conns.map(workspaceView);
  if (views.some((v) => v.modules.includes(name))) return "ready";
  const known = views.some((v) => v.info);
  if (views.some((v, i) => v.status === "loading" && (conns[i].status.phase === "online" || !known))) return "loading";
  if (views.some((v) => v.status === "error")) return "error";
  return known ? "disabled" : "offline";
}
/** 「全部」范围内仅一台在线设备或名称一致时用该名称 */
export function scopeTitle(conns: DeviceConn[]): string {
  const { scope } = getConvState();
  if (scope !== "all") return workspaceTitle(conns.find((c) => c.key === scope));
  const online = conns.filter((c) => c.enabled && c.status.phase === "online");
  if (online.length === 1) return workspaceTitle(online[0]);
  const names = new Set(online.map(companyName));
  return names.size === 1 && [...names][0] ? [...names][0] : "全部工作区";
}

// ---------------------------------------------------------------- 字段

const SYSTEM_FIELDS = new Set(["id", "name", "nickname", "phone", "channel", "stage", "tags"]);
export const isSystemField = (f: FieldSpec): boolean => f.system ?? SYSTEM_FIELDS.has(f.name);
/** 始终启用的字段 */
export const canHideField = (f: FieldSpec): boolean => !["id", "name", "nickname", "channel"].includes(f.name);
export const placementOf = (f: FieldSpec) => f.placement ?? "more";
export const fieldLabel = (fields: readonly FieldSpec[] | undefined, name: string): string =>
  fields?.find((f) => f.name === name)?.label ?? name;
export const stageField = (fields: readonly FieldSpec[]): FieldSpec | undefined =>
  fields.find((f) => f.name === "stage" && f.type === "enum" && !f.hidden && !!f.options?.length);
/** 阶段按字段设置的顺序排列，数据里残留的旧阶段接在后面 */
export const stageOrder = (stage: FieldSpec, present: Iterable<string>): string[] =>
  [...new Set([...(stage.options ?? []), ...[...present].filter(Boolean)])];
export const AI_ACCESS_LABEL: Record<FieldAiAccess, string> = { write: "可读写", read: "只读", none: "不可见" };

/** 界面上的字段类型：list 按有无选项分为多选和标签 */
export type FieldKind = Exclude<FieldType, "list"> | "multi" | "tags";
export const FIELD_KIND_LABEL: Record<FieldKind, string> = {
  string: "文本", number: "数字", int: "整数", enum: "单选", multi: "多选", date: "日期", bool: "是/否", tags: "标签",
};
export const fieldKind = (f: Pick<FieldSpec, "type" | "options">): FieldKind =>
  f.type === "list" ? (f.options?.length ? "multi" : "tags") : f.type;

export const isEmptyValue = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

export function formatValue(spec: Pick<FieldSpec, "name" | "type">, v: unknown): string {
  if (isEmptyValue(v)) return "";
  if (typeof v === "boolean") return v ? "是" : "否";
  if (Array.isArray(v)) return v.map((x) => (x && typeof x === "object" ? JSON.stringify(x) : String(x))).join("、");
  if (typeof v === "object") return JSON.stringify(v);
  return spec.name === "channel" ? channelLabel(String(v)) : String(v);
}

function isDate(v: unknown) {
  const m = typeof v === "string" && /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
/** 值与字段的类型、选项是否相符；空值不算不符 */
export function valueProblem(spec: FieldSpec, v: unknown): string | null {
  if (isEmptyValue(v)) return null;
  switch (spec.type) {
    case "int": return Number.isSafeInteger(v) ? null : "需填写整数";
    case "number": return typeof v === "number" && Number.isFinite(v) ? null : "需填写数字";
    case "bool": return typeof v === "boolean" ? null : "需选择是或否";
    case "date": return isDate(v) ? null : "日期格式应为 YYYY-MM-DD";
    case "enum": return (spec.options ?? []).includes(v as string) ? null : "不在选项中";
    case "list": {
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) return "格式不符";
      const unknown = spec.options?.length ? v.filter((x) => !spec.options!.includes(x)) : [];
      return unknown.length ? `不在选项中：${unknown.join("、")}` : null;
    }
    default: return typeof v === "string" || typeof v === "number" ? null : "格式不符";
  }
}
/** 保存前校验：必填与格式 */
export const validateField = (spec: FieldSpec, v: unknown): string | null =>
  isEmptyValue(v) ? (spec.required ? `请填写${spec.label}` : null) : valueProblem(spec, v);
/** 文本框内容转字段值；不能转换时原样返回，交给校验提示 */
export function parseFieldText(spec: Pick<FieldSpec, "type">, text: string): unknown {
  const t = text.trim();
  if (!t) return null;
  return (spec.type === "int" || spec.type === "number") && Number.isFinite(Number(t)) ? Number(t) : t;
}

/** 「全部」范围的公共字段：每台设备都有且 name + type 一致；阶段选项不一致时不合并阶段 */
export function intersectFields(lists: readonly (readonly FieldSpec[])[]): FieldSpec[] {
  const [first = [], ...rest] = lists.map((list) => list.filter((f) => !f.hidden));
  if (!rest.length) return first;
  return first.flatMap((f) => {
    const all = [f, ...rest.flatMap((list) => list.find((x) => x.name === f.name && x.type === f.type) ?? [])];
    if (all.length !== rest.length + 1) return [];
    const same = all.every((x) => JSON.stringify(x.options ?? []) === JSON.stringify(f.options ?? []));
    if (f.name === "stage" && !same) return [];
    return [{
      ...f,
      in_table: all.every((x) => x.in_table),
      options: same ? f.options : all.every((x) => x.options?.length) ? [...new Set(all.flatMap((x) => x.options!))] : undefined,
      option_tones: Object.assign({}, ...all.map((x) => x.option_tones).reverse()) as Record<string, OptionTone>,
    }];
  });
}

// 筛选：同一字段的多个取值为「或」，不同字段为「且」；空串代表「未填写」
export const UNFILLED = "";
export type FieldFilters = Record<string, string[]>;
export const filterValues = (v: unknown): string[] => isEmptyValue(v) ? [UNFILLED] : Array.isArray(v) ? v.map(String) : [String(v)];
export const matchesFilters = (filters: FieldFilters, valuesOf: (key: string) => string[]): boolean =>
  Object.entries(filters).every(([key, picks]) => !picks.length || valuesOf(key).some((v) => picks.includes(v)));
export function toggleFilter(filters: FieldFilters, key: string, value: string): FieldFilters {
  const { [key]: picks = [], ...rest } = filters;
  const next = picks.includes(value) ? picks.filter((v) => v !== value) : [...picks, value];
  return next.length ? { ...rest, [key]: next } : rest;
}

/** 字段顺序：关键信息在前、更多信息在后，各自保持原有先后；不含 id 和已停用字段 */
export function fieldOrder(fields: readonly FieldSpec[]): FieldOrderItem[] {
  const items = fields.filter((f) => f.name !== "id" && !f.hidden).map((f) => ({ name: f.name, placement: placementOf(f) }));
  return [...items.filter((i) => i.placement === "key"), ...items.filter((i) => i.placement !== "key")];
}
/** 放到某分组的 before 之前；before 为 null 时放到分组末尾 */
export function placeField(items: readonly FieldOrderItem[], name: string, placement: FieldPlacement, before: string | null): FieldOrderItem[] {
  if (before === name) return [...items];
  const rest = items.filter((i) => i.name !== name);
  const at = before === null ? -1 : rest.findIndex((i) => i.name === before);
  const index = at >= 0 ? at : placement === "key" ? rest.filter((i) => i.placement === "key").length : rest.length;
  return [...rest.slice(0, index), { name, placement }, ...rest.slice(index)];
}
/** 上移 / 下移一位；到分组边缘时进入相邻分组 */
export function moveField(items: readonly FieldOrderItem[], name: string, dir: -1 | 1): FieldOrderItem[] {
  const i = items.findIndex((x) => x.name === name);
  if (i < 0) return [...items];
  const next = [...items], item = items[i], peer = items[i + dir];
  if (peer?.placement === item.placement) [next[i], next[i + dir]] = [peer, item];
  else if (item.placement === (dir < 0 ? "more" : "key")) next[i] = { ...item, placement: dir < 0 ? "key" : "more" };
  return next;
}

/** 选项编辑结果：original 是保存前的名称，新增项没有 */
export interface OptionRow { value: string; original?: string }
export function optionChanges(before: readonly string[], rows: readonly OptionRow[]) {
  const renamed: Record<string, string> = {};
  const kept = new Set<string>();
  for (const { value, original } of rows) {
    if (original === undefined) continue;
    kept.add(original);
    if (value.trim() !== original) renamed[original] = value.trim();
  }
  return { renamed, removed: before.filter((o) => !kept.has(o)) };
}
export function optionsProblem(before: readonly string[], rows: readonly OptionRow[]): string | null {
  const values = rows.map((r) => r.value.trim());
  if (values.some((v) => !v)) return "选项不能为空";
  if (new Set(values).size !== values.length) return "选项不能重复";
  // 改名后占用另一个旧选项的名称时，已有档案无法区分归属，需要分两次保存
  return rows.some((r) => r.value.trim() !== r.original && before.includes(r.value.trim()))
    ? "新名称与原有选项相同，请分两次保存" : null;
}

// ---------------------------------------------------------------- 知识库

export const WIKI_MAX_BYTES = 200 * 1024;
export const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;
/** 分类列表是整体保存的：冲突后在最新列表上重放本地改动，避免冲掉别人刚加的分类 */
export function mergeCategories(base: readonly WikiCategory[], mine: readonly { id?: string; name: string }[], latest: readonly WikiCategory[]) {
  const names = new Map(base.map((c) => [c.id, c.name]));
  const fresh = new Map(latest.map((c) => [c.id, c.name]));
  const kept = mine.filter((c) => !c.id || fresh.has(c.id))
    .map((c) => (c.id && names.get(c.id) === c.name ? { ...c, name: fresh.get(c.id)! } : c));
  return [...kept, ...latest.filter((c) => !names.has(c.id) && !mine.some((m) => m.id === c.id))];
}
