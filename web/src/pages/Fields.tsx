// 工作区设置：通用设置里的业务信息（名称、业务说明），以及联系人档案表格里用的字段编辑与删除对话框
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Network, Pencil, Plus, X } from "lucide-react";
import {
  AI_ACCESS_LABEL, ApiError, errCode, errText, FIELD_KIND_LABEL, fieldKind, isEmptyValue, isSystemField, isUnconfirmed,
  optionChanges, optionsProblem, placementOf, requestIds, useDeviceConn, useScopedOnlineConns, useWorkspace, valueProblem,
  type DeviceConn, type FieldAiAccess, type FieldCreate, type FieldKind, type FieldPlacement, type FieldSpec, type FieldUsage,
  type OptionRow, type OptionTone, type WorkspaceInfo,
} from "../core";
import { cx, DeviceBadge, Empty, FieldInput, Modal, ReadOnlyBadge, Select, Spinner, Switch, toast, useLeaveGuard } from "../ui";
import { SettingsSection, useSettingsRevealDisclosure } from "../components/SettingsModal";
import { Field, FormRow } from "./Inbox";

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 编辑期间别处保存了新版本：不覆盖草稿，由用户决定 */
function StaleNotice({ text, onLoad, onKeep, children }: { text: string; onLoad: () => void; onKeep?: () => void; children?: ReactNode }) {
  return <div role="status" className="rounded-lg border border-warn/30 bg-warn-soft px-3 py-2.5 text-[13px]">
    <p className="font-medium text-warn">{text}</p>
    {children}
    <div className="mt-2 flex flex-wrap gap-2">
      <button type="button" className="btn-outline" onClick={onLoad}>载入最新版本</button>
      {onKeep && <button type="button" className="btn-ghost" onClick={onKeep}>保留我的修改</button>}
    </div>
  </div>;
}


// ---------------------------------------------------------------- 业务信息

function LoadState({ status, error, what, onRetry }: { status: string; error: string | null; what: string; onRetry: () => void }) {
  if (status === "loading") return <div className="flex h-40 items-center justify-center text-muted"><Spinner /></div>;
  if (status === "error") return <p role="alert" className="text-danger">{what}加载失败：{error} <button type="button" className="btn-outline" onClick={onRetry}>重试</button></p>;
  return <Empty icon={<Network className="h-6 w-6" />} title="设备未连接" />;
}

const PRESET_LABEL: Record<WorkspaceInfo["preset"], string> = { general: "通用", rider: "岗位与面试" };
const MODULE_LABEL: Record<string, string> = { jobs: "岗位", interview: "面试" };
const NAME_MAX = 80, DESCRIPTION_MAX = 200;

/** 通用设置里的「业务信息」：每台设备一份名称和业务说明 */
export function BusinessSettings() {
  const routeConn = useDeviceConn();
  const scopedConns = useScopedOnlineConns();
  const targets = scopedConns.length ? scopedConns : routeConn ? [routeConn] : [];
  const isMulti = targets.length > 1;
  return (
    <SettingsSection id="setting-business-info" title="业务信息">
      {!targets.length ? (
        <div className="px-4 py-6">
          <LoadState status="offline" error={null} what="业务信息" onRetry={() => {}} />
        </div>
      ) : (
        targets.map((c) => (
          <WorkspaceServerSection key={`${c.key}:${c.identityKey}`} conn={c} showDevice={isMulti} />
        ))
      )}
    </SettingsSection>
  );
}

/** 搜索跳到「工作区名称 / 业务说明」时自动进入编辑 */
const WORKSPACE_EDIT = "workspace-edit";

function WorkspaceServerSection({ conn, showDevice }: { conn: DeviceConn; showDevice: boolean }) {
  const view = useWorkspace(conn.key);
  const readOnly = !conn.canOperate;
  const canEdit = !!view.info && !view.legacy && !readOnly;
  const [editing, setEditing] = useState(false);
  const reveal = useSettingsRevealDisclosure(WORKSPACE_EDIT);
  useEffect(() => {
    if (reveal > 0 && canEdit) setEditing(true);
  }, [reveal, canEdit]);
  const retry = () => void conn.workspace.loadWorkspace();

  if (!view.info) {
    return (
      <div className="flex flex-col gap-3 px-4 py-4">
        {showDevice && <DeviceBadge name={conn.name} platform={conn.platform} />}
        <LoadState status={view.status} error={view.error} what="业务信息" onRetry={retry} />
      </div>
    );
  }
  const info = view.info;
  const name = info.name.trim();
  const modules = view.modules.map((m) => MODULE_LABEL[m] ?? m).join("、") || "无";
  // 可编辑时目标 id 只挂在编辑表单上，避免搜索先定位到即将被替换的摘要
  const staticId = (id: string) => (canEdit ? {} : { id, tabIndex: -1 });

  return (
    <div className="divide-y divide-line/55">
      {editing && canEdit ? (
        <div className="px-4 py-4">
          <WorkspaceForm conn={conn} info={info} readOnly={false} onDone={() => setEditing(false)} />
        </div>
      ) : (
        <div className="flex items-start gap-3 px-4 py-3.5">
          <span
            aria-hidden
            className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-[15px] font-semibold text-primary"
          >
            {name ? [...name][0].toUpperCase() : "?"}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <p {...staticId("setting-workspace-name")} className="min-w-0 scroll-mt-6 truncate text-sm font-medium text-fg outline-none">
                {name || <span className="text-muted">未命名</span>}
              </p>
              {showDevice && <DeviceBadge name={conn.name} platform={conn.platform} />}
              {view.legacy ? <span className="quiet-badge">需更新此设备</span> : readOnly && <ReadOnlyBadge />}
            </div>
            <p
              {...staticId("setting-workspace-description")}
              className={cx("mt-0.5 line-clamp-2 scroll-mt-6 break-words text-2xs leading-4 outline-none", info.description ? "text-muted" : "text-faint")}
            >
              {info.description || "未填写业务说明"}
            </p>
          </div>
          {canEdit && (
            <button type="button" className="btn-outline shrink-0" onClick={() => setEditing(true)}>
              <Pencil className="h-3.5 w-3.5" aria-hidden />编辑
            </button>
          )}
        </div>
      )}
      {view.error && (
        <div className="px-4 py-3">
          <LoadState status="error" error={view.error} what="业务信息" onRetry={retry} />
        </div>
      )}
      <dl id="setting-workspace-modules" tabIndex={-1} className="flex scroll-mt-6 flex-wrap gap-x-6 gap-y-1 px-4 py-2.5 text-2xs outline-none">
        <div className="flex gap-1.5"><dt className="text-muted">预设</dt><dd className="text-fg">{PRESET_LABEL[info.preset]}</dd></div>
        <div className="flex gap-1.5"><dt className="text-muted">已启用模块</dt><dd className="text-fg">{modules}</dd></div>
      </dl>
    </div>
  );
}

function WorkspaceForm({ conn, info, readOnly, onDone }: { conn: DeviceConn; info: WorkspaceInfo; readOnly: boolean; onDone?: () => void }) {
  const pick = ({ name, description }: WorkspaceInfo) => ({ name, description });
  const [base, setBase] = useState(info);
  const [draft, setDraft] = useState(() => pick(info));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const dirty = !same(draft, pick(base));
  const changed = !same(pick(info), pick(base));
  const load = (next: WorkspaceInfo) => { setBase(next); setDraft(pick(next)); setErr(""); };
  useLeaveGuard(dirty, () => setDraft(pick(base)));
  useEffect(() => {
    if (info.revision === base.revision) return;
    if (!dirty) load(info);
    else if (!changed) setBase(info); // 名称和说明没变，只是版本号前进
  }, [info, base, dirty, changed]);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !dirty) return;
    setBusy(true);
    setErr("");
    try {
      const next = await conn.client.patchWorkspace({
        revision: base.revision,
        ...(draft.name !== base.name ? { name: draft.name.trim() } : {}),
        ...(draft.description !== base.description ? { description: draft.description.trim() } : {}),
      });
      load(next);
      conn.workspace.applyWorkspace(next);
      toast("业务信息已保存", "ok");
      onDone?.();
    } catch (error) {
      const conflict = errCode(error) === "REVISION_CONFLICT";
      if (conflict || isUnconfirmed(error)) await conn.workspace.loadWorkspace();
      setErr(conflict ? "保存前已有新版本，你的修改已保留" : errText(error));
    } finally {
      setBusy(false);
    }
  };
  const cancel = () => { setDraft(pick(base)); setErr(""); onDone?.(); };
  const counter = (n: number, max: number) => <span className={cx(n >= max && "text-warn")}>{n}/{max}</span>;
  return (
    <form onSubmit={save} className="flex flex-col gap-3.5">
      <fieldset disabled={readOnly || busy} className="contents">
        {dirty && changed && <StaleNotice text="有新版本" onLoad={() => load(info)} onKeep={() => { setBase(info); setErr(""); }}>
          <p className="mt-1 break-words">{info.name || "未命名"}</p>
          {info.description && <p className="mt-0.5 break-words text-muted">{info.description}</p>}
        </StaleNotice>}
        <div id="setting-workspace-name" tabIndex={-1} className="scroll-mt-6 outline-none">
          <FormRow label="名称" hint={counter(draft.name.length, NAME_MAX)}>
            <input className="input" name="workspace-name" aria-label="名称" autoComplete="off" autoFocus maxLength={NAME_MAX} value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </FormRow>
        </div>
        <div id="setting-workspace-description" tabIndex={-1} className="scroll-mt-6 outline-none">
          <FormRow label="业务说明" hint={counter(draft.description.length, DESCRIPTION_MAX)}>
            <textarea className="input h-20 resize-none py-2" name="workspace-description" aria-label="业务说明" maxLength={DESCRIPTION_MAX} value={draft.description}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
          </FormRow>
        </div>
        {err && <p className="text-[13px] text-danger" role="alert">{err}</p>}
        {!readOnly && (
          <div className="flex items-center justify-end gap-2">
            {onDone && <button type="button" className="btn-ghost" onClick={cancel}>取消</button>}
            <button type="submit" className="btn-primary" disabled={!dirty || busy}>{busy && <Spinner className="h-3.5 w-3.5" />}保存</button>
          </div>
        )}
      </fieldset>
    </form>
  );
}

// ---------------------------------------------------------------- 字段编辑

const GROUPS: [FieldPlacement, string][] = [["key", "关键信息"], ["more", "更多信息"]];

const KINDS: FieldKind[] = ["string", "number", "enum", "multi", "date", "bool", "tags"];
const TONES: [OptionTone, string, string][] = [
  ["gray", "灰", "bg-faint"], ["blue", "蓝", "bg-primary"], ["ok", "绿", "bg-ok"], ["warn", "黄", "bg-warn"], ["danger", "红", "bg-danger"],
];
const LABEL_MAX = 40;

interface DraftOption extends OptionRow { id: number; tone: OptionTone }
interface Draft {
  label: string; kind: FieldKind; options: DraftOption[]; def: unknown;
  required: boolean; in_table: boolean; ai_access: FieldAiAccess; placement: FieldPlacement;
}
let optionId = 0;
const newOption = (): DraftOption => ({ id: ++optionId, value: "", tone: "gray" });
const toDraft = (f?: FieldSpec): Draft => f ? {
  label: f.label, kind: fieldKind(f), def: f.default ?? null, required: !!f.required, in_table: !!f.in_table,
  ai_access: f.ai_access ?? "none", placement: placementOf(f),
  options: (f.options ?? []).map((value) => ({ id: ++optionId, value, original: value, tone: f.option_tones?.[value] ?? "gray" })),
} : { label: "", kind: "string", options: [], def: null, required: false, in_table: false, ai_access: "none", placement: "more" };
const hasOptions = (kind: FieldKind) => kind === "enum" || kind === "multi";
/** 草稿转为字段属性；两次转换结果可直接比较得出改动 */
function toProps(d: Draft, toned: boolean) {
  const values = hasOptions(d.kind) ? d.options.map((o) => o.value.trim()) : [];
  return {
    label: d.label.trim(),
    type: d.kind === "multi" || d.kind === "tags" ? "list" as const : d.kind,
    options: values,
    option_tones: (d.kind === "enum" && (toned || d.options.some((o) => o.tone !== "gray"))
      ? Object.fromEntries(d.options.map((o) => [o.value.trim(), o.tone])) : {}) as Record<string, OptionTone>,
    default: isEmptyValue(d.def) ? null : d.def,
    required: d.required, in_table: d.in_table, ai_access: d.ai_access, placement: d.placement,
  };
}
type Props = ReturnType<typeof toProps>;

interface Affected { option: string; count: number; suggested?: string }
/** 409 OPTIONS_IN_USE 的 usage：选项 → 人数 */
function usageCounts(raw: unknown): Record<string, number> {
  const source = raw && typeof raw === "object" && "options" in raw && raw.options && typeof raw.options === "object" ? raw.options : raw;
  return Object.fromEntries(Object.entries(source ?? {}).filter((e): e is [string, number] => typeof e[1] === "number"));
}

export function FieldEditor({ conn, fields, revision, name, readOnly, onCreated, onClose }: {
  conn: DeviceConn; fields: FieldSpec[]; revision: string; name: string | null; readOnly: boolean;
  onCreated: (name: string) => void; onClose: () => void;
}) {
  const latest = name === null ? undefined : fields.find((f) => f.name === name);
  const [base, setBase] = useState({ spec: latest, revision });
  const [draft, setDraft] = useState(() => toDraft(latest));
  const [usage, setUsage] = useState<FieldUsage | null>(null);
  const [usageError, setUsageError] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [affected, setAffected] = useState<Affected[] | null>(null);
  const nextId = useRef(requestIds());
  const isNew = name === null;
  const spec = base.spec;
  const toned = Object.keys(spec?.option_tones ?? {}).length > 0;
  const initial = useMemo(() => toProps(toDraft(spec), toned), [spec, toned]);
  const props = toProps(draft, toned);
  const changes = Object.fromEntries((Object.keys(props) as (keyof Props)[]).filter((k) => !same(props[k], initial[k])).map((k) => [k, props[k]])) as Partial<Props>;
  const dirty = !same(props, initial);
  const changed = !isNew && !!latest && !same(latest, spec);
  const removed = !isNew && !latest;
  const load = (next: FieldSpec | undefined, rev: string) => { setBase({ spec: next, revision: rev }); setDraft(toDraft(next)); setErr(""); };
  useLeaveGuard(dirty, () => setDraft(toDraft(spec)));

  useEffect(() => {
    if (isNew || !latest || base.revision === revision) return;
    if (!changed) setBase({ spec: latest, revision }); // 改的是别的字段，跟上版本号即可
    else if (!dirty) load(latest, revision);
  }, [isNew, latest, revision, base, changed, dirty]);

  const loadUsage = async () => {
    if (name === null) return null;
    setUsageError("");
    try {
      const next = await conn.client.fieldUsage(name);
      setUsage(next);
      return next;
    } catch (e) {
      setUsageError(errText(e));
      throw e;
    }
  };
  useEffect(() => {
    if (!readOnly) void loadUsage().catch(() => { /* 已显示错误，类型保持锁定 */ });
  }, [name, readOnly]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (patch: Partial<Draft>) => { setDraft((d) => ({ ...d, ...patch })); setErr(""); };
  const savedKind = spec ? fieldKind(spec) : null;
  const system = !!spec && isSystemField(spec);
  const isChannel = name === "channel", isName = name === "name";
  // 已有数据时只允许整数改数字；人数未知时先按有数据处理
  const locked = !isNew && (system || !usage || usage.filled > 0);
  const kinds: FieldKind[] = system ? [draft.kind]
    : locked ? (savedKind === "int" && usage ? ["int", "number"] : [savedKind!])
    : [...(savedKind === "int" ? ["int" as const] : []), ...KINDS];
  const setKind = (kind: FieldKind) => set({
    kind, def: null,
    options: hasOptions(kind) ? (draft.options.length ? draft.options : [newOption()]) : savedKind && hasOptions(savedKind) ? draft.options : [],
  });
  const mapDefault = (from: string, to: string | null) => {
    if (Array.isArray(draft.def)) return draft.def.flatMap((v) => (v === from ? (to ? [to] : []) : [v]));
    return draft.def === from && from ? to : draft.def;
  };
  const editOption = (o: DraftOption, patch: Partial<DraftOption>) => set({
    options: draft.options.map((x) => (x.id === o.id ? { ...x, ...patch } : x)),
    def: patch.value === undefined ? draft.def : mapDefault(o.value, patch.value),
  });
  const shiftOption = (index: number, dir: -1 | 1) => {
    const options = [...draft.options];
    [options[index], options[index + dir]] = [options[index + dir], options[index]];
    set({ options });
  };

  const previous = spec?.options ?? [];
  const problem = () => {
    if (!props.label) return "请填写名称";
    if (fields.some((f) => f.name !== name && f.label === props.label)) return "已有同名字段";
    if (hasOptions(draft.kind) && !isChannel) {
      if (!draft.options.length) return "至少添加一个选项";
      const bad = optionsProblem(previous, draft.options);
      if (bad) return bad;
    }
    const bad = valueProblem({ name: "", label: "默认值", editable: true, type: props.type, options: props.options }, props.default);
    return bad && `默认值：${bad}`;
  };
  const affectedBy = (counts: Record<string, number>): Affected[] => {
    const diff = optionChanges(previous, hasOptions(draft.kind) ? draft.options : []);
    return [
      ...Object.entries(diff.renamed).map(([option, suggested]) => ({ option, suggested, count: counts[option] ?? 0 })),
      ...diff.removed.map((option) => ({ option, count: counts[option] ?? 0 })),
    ].filter((a) => a.count > 0);
  };

  const submit = async (replacements?: Record<string, string | null>) => {
    const invalid = problem();
    if (invalid) return setErr(invalid);
    setBusy(true);
    setErr("");
    try {
      if (isNew) {
        const { options, option_tones, default: def, ...rest } = props;
        const body: Omit<FieldCreate, "request_id"> = {
          revision,
          field: {
            ...rest, editable: true,
            ...(options.length ? { options } : {}),
            ...(Object.keys(option_tones).length ? { option_tones } : {}),
            ...(def === null ? {} : { default: def }),
          },
        };
        const { created, ...payload } = await conn.client.createField({ ...body, request_id: nextId.current(body) });
        load(undefined, payload.revision);
        conn.workspace.applySchema(payload);
        toast(`已添加「${created.label}」`, "ok");
        onCreated(created.name);
        return;
      }
      if (changes.options && !replacements && previous.length) {
        const hit = affectedBy(usageCounts((await loadUsage())?.options));
        if (hit.length) return setAffected(hit);
      }
      const payload = await conn.client.patchField(name, { revision: base.revision, changes, ...(replacements ? { replacements } : {}) });
      const merged = { ...payload.effective_fields.find((f) => f.name === name), ...payload.fields.find((f) => f.name === name) } as FieldSpec;
      setAffected(null);
      load(merged, payload.revision);
      conn.workspace.applySchema(payload);
      toast("字段已保存", "ok");
      void loadUsage().catch(() => {});
    } catch (e) {
      setAffected(null);
      const code = errCode(e);
      if (code === "OPTIONS_IN_USE" && e instanceof ApiError) {
        const hit = affectedBy(usageCounts(e.data?.usage));
        if (hit.length) return setAffected(hit);
      }
      if (code === "TYPE_LOCKED") void loadUsage().catch(() => {});
      if (code === "REVISION_CONFLICT" || isUnconfirmed(e)) await conn.workspace.loadSchema();
      setErr(code === "REVISION_CONFLICT" ? "字段已在别处更新，你的修改已保留，请核对后再次保存" : errText(e));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (key: "required" | "in_table", label: string, disabled = false) => (
    <div className="flex min-h-9 items-center justify-between gap-3 text-[13px] [@media(pointer:coarse)]:min-h-11">
      <span>{label}</span><Switch label={label} checked={draft[key]} disabled={disabled} onChange={(v) => set({ [key]: v })} />
    </div>
  );
  return <>
    <form className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => { e.preventDefault(); if (!busy && dirty && !removed) void submit(); }}>
      <div className="min-h-0 flex-1 overflow-y-auto p-5">
        <fieldset disabled={readOnly || busy} className="flex min-w-0 flex-col gap-4">
          {removed && <p role="status" className="rounded-lg bg-warn-soft px-3 py-2 text-[13px] text-warn">此字段已在别处删除</p>}
          {changed && dirty && <StaleNotice text="有新版本" onLoad={() => load(latest, revision)} onKeep={() => { setBase({ spec: latest, revision }); setErr(""); }} />}
          <Field label="名称" required>
            <input className="input" name="field-label" data-autofocus={isNew || undefined} autoComplete="off" maxLength={LABEL_MAX} value={draft.label} onChange={(e) => set({ label: e.target.value })} />
          </Field>
          <Field label="类型">
            <Select
              value={draft.kind}
              disabled={kinds.length < 2}
              onChange={(v) => setKind(v as FieldKind)}
              options={kinds.map((k) => ({ value: k, label: FIELD_KIND_LABEL[k] }))}
            />
          </Field>
          {!isNew && !readOnly && !system && (usageError
            ? <p className="-mt-2 text-2xs text-danger" role="alert">{usageError} <button type="button" className="underline underline-offset-2" onClick={() => void loadUsage().catch(() => {})}>重试</button></p>
            : usage && usage.filled > 0 && <p className="-mt-2 text-2xs text-faint">{usage.filled} 位联系人已填写{kinds.length < 2 ? "，不能更改类型" : ""}</p>)}
          {hasOptions(draft.kind) && !isChannel && <FormRow label="选项" required>
            <ul className="flex flex-col gap-1.5">
              {draft.options.map((o, i) => <li key={o.id} className="flex items-center gap-1">
                {draft.kind === "enum" && (
                  <Select
                    variant="custom"
                    chevron={false}
                    matchWidth={false}
                    menuClassName="w-28"
                    title="颜色"
                    aria-label={`${o.value || `选项 ${i + 1}`} 的颜色`}
                    className="flex h-9 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md hover:bg-hover aria-expanded:bg-hover disabled:cursor-not-allowed disabled:opacity-60 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:w-10"
                    value={o.tone}
                    onChange={(v) => editOption(o, { tone: v as OptionTone })}
                    options={TONES.map(([tone, label, dot]) => ({
                      value: tone,
                      label,
                      content: (
                        <span className="flex items-center gap-2">
                          <span aria-hidden className={cx("h-2.5 w-2.5 shrink-0 rounded-full", dot)} />
                          <span>{label}</span>
                        </span>
                      ),
                    }))}
                  >
                    <span aria-hidden className={cx("h-3 w-3 rounded-full", TONES.find(([t]) => t === o.tone)?.[2])} />
                  </Select>
                )}
                <input className="input min-w-0 flex-1" aria-label={`选项 ${i + 1}`} value={o.value} onChange={(e) => editOption(o, { value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                    e.preventDefault();
                    set({ options: [...draft.options.slice(0, i + 1), newOption(), ...draft.options.slice(i + 1)] });
                  }} />
                <button type="button" className="icon-btn h-8 w-7 shrink-0" aria-label={`上移 ${o.value || `选项 ${i + 1}`}`} disabled={i === 0} onClick={() => shiftOption(i, -1)}><ArrowUp className="h-3.5 w-3.5" aria-hidden /></button>
                <button type="button" className="icon-btn h-8 w-7 shrink-0" aria-label={`下移 ${o.value || `选项 ${i + 1}`}`} disabled={i === draft.options.length - 1} onClick={() => shiftOption(i, 1)}><ArrowDown className="h-3.5 w-3.5" aria-hidden /></button>
                <button type="button" className="icon-btn h-8 w-7 shrink-0" aria-label={`删除 ${o.value || `选项 ${i + 1}`}`}
                  onClick={() => set({ options: draft.options.filter((x) => x.id !== o.id), def: mapDefault(o.value, null) })}><X className="h-3.5 w-3.5" aria-hidden /></button>
              </li>)}
            </ul>
            <button type="button" className="btn-ghost mt-1.5 px-2" onClick={() => set({ options: [...draft.options, newOption()] })}><Plus className="h-4 w-4" aria-hidden />添加选项</button>
          </FormRow>}
          {!isChannel && !isName && <FormRow label="默认值">
            <FieldInput key={draft.kind} disabled={readOnly || busy} value={draft.def} onChange={(def) => set({ def })}
              spec={{ name: "default", label: "默认值", type: props.type, options: hasOptions(draft.kind) ? props.options.filter(Boolean) : undefined }} />
          </FormRow>}
          <Field label="位置">
            <Select
              value={draft.placement}
              onChange={(v) => set({ placement: v as FieldPlacement })}
              options={GROUPS.map(([p, label]) => ({ value: p, label }))}
            />
          </Field>
          <Field label="AI 权限">
            <Select
              value={draft.ai_access}
              onChange={(v) => set({ ai_access: v as FieldAiAccess })}
              options={(Object.keys(AI_ACCESS_LABEL) as FieldAiAccess[])
                .filter((a) => a !== "write" || !spec || spec.editable || draft.ai_access === a)
                .map((a) => ({ value: a, label: AI_ACCESS_LABEL[a] }))}
            />
          </Field>
          <div>
            {!isChannel && toggle("required", "必填", readOnly || busy || isName)}
            {!isName && !isChannel && toggle("in_table", "在列表显示", readOnly || busy)}
          </div>
        </fieldset>
      </div>
      {!readOnly && <footer className="shrink-0 border-t border-line p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        {err && <p className="mb-3 text-[13px] text-danger" role="alert">{err}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>取消</button>
          <button className="btn-primary" disabled={!dirty || busy || removed}>{busy && <Spinner className="h-3.5 w-3.5" />}{isNew ? "创建" : "保存"}</button>
        </div>
      </footer>}
    </form>
    {affected && <ReplaceDialog affected={affected} options={props.options} required={draft.required} busy={busy}
      onClose={() => setAffected(null)} onConfirm={(r) => void submit(r)} />}
  </>;
}

const CLEAR = "\0clear";
/** 删除或改名正在使用的选项：逐个选择替换成什么，必填字段不能清空 */
function ReplaceDialog({ affected, options, required, busy, onClose, onConfirm }: {
  affected: Affected[]; options: string[]; required: boolean; busy: boolean;
  onClose: () => void; onConfirm: (replacements: Record<string, string | null>) => void;
}) {
  const [picks, setPicks] = useState<Record<string, string>>(() => Object.fromEntries(affected.map((a) => [a.option, a.suggested ?? ""])));
  const ready = affected.every((a) => picks[a.option]);
  return <Modal open onClose={() => !busy && onClose()} title="选项正在使用">
    <div className="space-y-3">
      {affected.map((a) => <Field key={a.option} label={`${a.option}（${a.count} 位联系人）`}>
        <Select
          value={picks[a.option]}
          placeholder="请选择"
          disabled={busy}
          onChange={(v) => setPicks({ ...picks, [a.option]: v })}
          options={[
            ...options.map((o) => ({ value: o, label: `替换为 ${o}` })),
            ...(!required ? [{ value: CLEAR, label: "清空", muted: true }] : []),
          ]}
        />
      </Field>)}
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="btn-primary" disabled={!ready || busy}
          onClick={() => onConfirm(Object.fromEntries(affected.map((a) => [a.option, picks[a.option] === CLEAR ? null : picks[a.option]])))}>
          {busy && <Spinner className="h-3.5 w-3.5" />}替换并保存</button>
      </div>
    </div>
  </Modal>;
}

export function DeleteDialog({ conn, spec, onClose }: { conn: DeviceConn; spec: FieldSpec; onClose: (deleted?: boolean) => void }) {
  const [usage, setUsage] = useState<FieldUsage | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const load = () => conn.client.fieldUsage(spec.name).then(setUsage, (e) => { setUsage(null); setErr(errText(e)); });
  useEffect(() => { void load(); }, [conn, spec.name]); // eslint-disable-line react-hooks/exhaustive-deps
  const filled = usage?.filled ?? 0;
  const remove = async (e: FormEvent) => {
    e.preventDefault();
    const revision = conn.workspace.state.schema.data?.revision;
    if (!usage || !revision || busy) return;
    setBusy(true);
    setErr("");
    let hid = false;
    try {
      // 服务端要求先停用再删除；表格里没有单独的停用步骤，这里一并完成，删除失败再恢复
      let rev = revision;
      if (!spec.hidden) {
        const hidden = await conn.client.patchField(spec.name, { revision: rev, changes: { hidden: true } });
        hid = true;
        rev = hidden.revision;
      }
      conn.workspace.applySchema(await conn.client.deleteField(spec.name, rev, filled > 0 ? typed : undefined));
      toast(`已删除「${spec.label}」`, "ok");
      onClose(true);
    } catch (error) {
      let stuck = false;
      if (hid) {
        const latest = await conn.client.clientSchema().catch(() => null);
        stuck = !latest || !(await conn.client.patchField(spec.name, { revision: latest.revision, changes: { hidden: false } }).then(() => true, () => false));
      }
      if (stuck) toast(`「${spec.label}」已停用但没有删除，表格里暂时看不到这一列`, "error");
      // 人数或版本已变化：重新读取，由用户核对后再决定
      setErr(errCode(error) === "REVISION_CONFLICT" ? "字段已在别处更新，请核对后再次删除" : errText(error));
      setBusy(false);
      await Promise.all([conn.workspace.loadSchema(), load()]);
    }
  };
  return <Modal open onClose={() => !busy && onClose()} title={`删除字段「${spec.label}」？`}>
    <form onSubmit={remove} className="space-y-3">
      {usage ? <p>{filled > 0 ? `${filled} 位联系人的此项内容会一并删除。` : "没有联系人填写此字段。"}</p> : !err && <Spinner />}
      {filled > 0 && <Field label={`输入「${spec.label}」确认`} required>
        <input className="input" data-autofocus autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
      </Field>}
      {err && <p className="text-[13px] text-danger" role="alert">{err}{!usage && <> <button type="button" className="underline underline-offset-2" onClick={() => { setErr(""); void load(); }}>重试</button></>}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" disabled={busy} onClick={() => onClose()}>取消</button>
        <button className="btn-danger" disabled={!usage || busy || (filled > 0 && typed !== spec.label)}>{busy && <Spinner className="h-3.5 w-3.5" />}删除</button>
      </div>
    </form>
  </Modal>;
}
