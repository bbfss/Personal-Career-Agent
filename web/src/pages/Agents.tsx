import { useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, Bot, ChevronDown, ChevronRight, Plus } from "lucide-react";
import {
  api,
  emit,
  type Agent,
  type AgentModel,
  type AgentSummary,
  type ModelService,
  type ModelTest,
  type Plugin,
} from "../core";
import { CHANNELS, usePlugins } from "../management";
import { Avatar, Empty, errText, go, href, Markdown, Modal, Spinner, Switch, Tip, toast } from "../ui";
import { Field } from "./Inbox";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

const DEFAULT_SENTINEL = "__default__";
const NONE_SENTINEL = "__none__";

const emptyAgent: Agent = {
  id: "",
  name: "",
  avatar: "",
  description: "",
  enabled: true,
  default: false,
  model: { provider: null, model: null, lora: null, temperature: null },
  tools: [],
  channels: [],
  persona: "",
  playbook: "",
  conversations: 0,
};

export default function Agents({
  routeId,
  agents,
  error,
  refresh,
}: {
  routeId?: string;
  agents?: AgentSummary[];
  error: string;
  refresh: () => Promise<void>;
}) {
  if (routeId) return <AgentEditor key={routeId} id={routeId} refresh={refresh} />;
  return (
    <div className="h-full overflow-y-auto bg-background">
      <div className="page-content">
        <header className="page-heading">
          <h1>AI 员工</h1>
          <Button asChild>
            <a href={href("agents", "new")}>
              <Plus strokeWidth={1.75} />
              添加员工
            </a>
          </Button>
        </header>
        {error ? (
          <div role="alert" className="flex items-center gap-3 rounded-xl border border-destructive/20 bg-destructive-soft p-4 text-[14px] text-destructive-text">
            <span>{error}</span>
            <Button variant="outline" size="sm" onClick={refresh}>
              重试
            </Button>
          </div>
        ) : !agents ? (
          <div className="flex justify-center py-12 text-muted-foreground">
            <Spinner />
          </div>
        ) : !agents.length ? (
          <Empty icon={<Bot className="size-7" />} title="暂无 AI 员工" />
        ) : (
          <div className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
            <ul className="divide-y divide-border">
              {agents.map((a) => (
                <li key={a.id}>
                  <a href={href("agents", a.id)} className="data-row rounded-none px-5 py-4">
                    <Avatar name={a.name} image={a.avatar} size={42} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[15px] font-semibold text-foreground">{a.name}</span>
                        {a.default && <Badge variant="soft">默认员工</Badge>}
                      </div>
                      {a.description && (
                        <p className="mt-0.5 truncate text-[13.5px] text-muted-foreground">{a.description}</p>
                      )}
                    </div>
                    <Badge variant={a.enabled ? "success" : "secondary"} className="hidden sm:inline-flex">
                      {a.enabled ? "已启用" : "已停用"}
                    </Badge>
                    <span className="shrink-0 text-[13px] tabular-nums text-muted-foreground">
                      {a.conversations} 个会话
                    </span>
                    <ChevronRight className="size-4 shrink-0 text-faint" />
                  </a>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

function AgentEditor({ id, refresh }: { id: string; refresh: () => Promise<void> }) {
  const isNew = id === "new";
  const [saved, setSaved] = useState<Agent | null>(isNew ? emptyAgent : null);
  const [draft, setDraft] = useState<Agent | null>(saved);
  const [models, setModels] = useState<ModelService[]>();
  const [loadError, setLoadError] = useState("");
  const [modelError, setModelError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ModelTest>();
  const pluginData = usePlugins();
  const dirty = draft !== saved;

  const load = () => {
    if (isNew) return;
    setLoadError("");
    api
      .agent(id)
      .then((a) => {
        setSaved(a);
        setDraft(a);
      })
      .catch((e) => setLoadError(errText(e)));
  };
  const loadModels = () => {
    setModelError("");
    api
      .models()
      .then(setModels)
      .catch((e) => setModelError(errText(e)));
  };
  useEffect(load, [id]);
  useEffect(loadModels, []);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  if (loadError) {
    return (
      <div className="page-content">
        <p role="alert" className="mb-3 text-[14px] text-destructive-text">
          {loadError}
        </p>
        <Button variant="outline" onClick={load}>
          重试
        </Button>
      </div>
    );
  }
  if (!draft) {
    return (
      <div className="page-content flex justify-center py-12 text-muted-foreground">
        <Spinner />
      </div>
    );
  }

  const update = <K extends keyof Agent>(key: K, value: Agent[K]) => setDraft((a) => a && { ...a, [key]: value });
  const updateModel = (patch: Partial<AgentModel>) => {
    update("model", { ...draft.model, ...patch });
    setResult(undefined);
  };
  const provider = models?.find((m) =>
    draft.model.provider ? m.id === draft.model.provider : m.usable ?? (m.enabled !== false && !!m.model && !!m.base_url),
  );
  const selectedLora = draft.model.lora || "";
  const setTools = (value: string[]) => update("tools", value);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError("");
    setBusy(true);
    const { id: _id, conversations: _count, ...fields } = draft;
    try {
      const a = isNew
        ? await api.createAgent({ ...fields, name: fields.name.trim() })
        : await api.patchAgent(id, { ...fields, name: fields.name.trim() });
      const next = { ...a, persona: a.persona ?? fields.persona, playbook: a.playbook ?? fields.playbook };
      setDraft(next);
      setSaved(next);
      void refresh();
      emit({ type: "agent", agent_id: a.id });
      if (isNew) go("agents", a.id);
      toast("员工已保存", "ok");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    if (!provider) return;
    setTesting(true);
    setResult(undefined);
    try {
      setResult(await api.testModel(provider.id, { model: draft.model.model || undefined, lora: selectedLora || undefined }));
    } catch (e) {
      setResult({ ok: false, model: "", latency_ms: 0, error: errText(e) });
    } finally {
      setTesting(false);
    }
  };

  const deleteAgent = async () => {
    setBusy(true);
    try {
      await api.deleteAgent(id);
      emit({ type: "agent", agent_id: id, deleted: true });
      go("agents");
      toast("员工已删除", "ok");
    } catch (e) {
      toast(errText(e), "error");
      setRemove(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="editor-bar">
        <Tip label="返回 AI 员工" side="bottom">
          <Button variant="ghost" size="icon-sm" asChild aria-label="返回 AI 员工">
            <a href={href("agents")}>
              <ArrowLeft strokeWidth={1.75} />
            </a>
          </Button>
        </Tip>
        {!isNew && <Avatar name={saved?.name ?? draft.name} image={saved?.avatar} size={32} />}
        <h1 className="min-w-0 flex-1 truncate">{isNew ? "添加 AI 员工" : saved?.name}</h1>
        <Button form="agent-form" type="submit" disabled={busy || testing || (!isNew && !dirty)}>
          {busy && <Spinner className="size-3.5" />}
          {isNew ? "创建员工" : "保存"}
        </Button>
      </header>
      {error && (
        <p className="border-b border-destructive/20 bg-destructive-soft px-5 py-2.5 text-[14px] text-destructive-text" role="alert">
          {error}
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <form id="agent-form" onSubmit={save} className="page-content settings-form">
          <section>
            <h2>基本信息</h2>
            <div className="grid gap-4 sm:grid-cols-[1fr_180px]">
              <Field label="名字" required>
                <Input
                  className="h-10"
                  name="name"
                  required
                  autoComplete="off"
                  value={draft.name}
                  onChange={(e) => update("name", e.target.value)}
                />
              </Field>
              <Field label="头像">
                <Input
                  className="h-10"
                  name="avatar"
                  autoComplete="off"
                  value={draft.avatar}
                  placeholder="文字、表情或网址…"
                  onChange={(e) => update("avatar", e.target.value)}
                />
              </Field>
            </div>
            <Field label="一句话描述">
              <Input
                className="h-10"
                name="description"
                autoComplete="off"
                value={draft.description}
                onChange={(e) => update("description", e.target.value)}
              />
            </Field>
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 pt-1">
              <div className="flex items-center gap-2.5">
                <Switch label="启用员工" checked={draft.enabled} onChange={(v) => update("enabled", v)} />
                <span className="text-[14px] text-foreground">启用员工</span>
              </div>
              {saved?.default ? (
                <Badge variant="soft">默认员工</Badge>
              ) : (
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={draft.default}
                    onChange={(e) => update("default", e.target.checked)}
                  />
                  设为默认
                </label>
              )}
            </div>
          </section>

          <section>
            <h2>模型</h2>
            {modelError && (
              <div role="alert" className="flex items-center gap-2 text-[14px] text-destructive-text">
                <span>{modelError}</span>
                <Button type="button" variant="outline" size="sm" onClick={loadModels}>
                  重试
                </Button>
              </div>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="模型服务">
                <Select
                  value={draft.model.provider ?? DEFAULT_SENTINEL}
                  disabled={!models}
                  onValueChange={(v) => updateModel({ provider: v === DEFAULT_SENTINEL ? null : v, model: null, lora: null })}
                >
                  <SelectTrigger className="h-10" aria-label="模型服务">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={DEFAULT_SENTINEL}>系统默认</SelectItem>
                      {draft.model.provider && !provider && (
                        <SelectItem value={draft.model.provider}>{draft.model.provider}</SelectItem>
                      )}
                      {models?.map((m) => (
                        <SelectItem key={m.id} value={m.id}>
                          {m.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </Field>
              <Field label="模型">
                <Input
                  className="h-10"
                  name="model"
                  list="agent-models"
                  autoComplete="off"
                  value={draft.model.model ?? ""}
                  placeholder={provider?.model || "服务默认模型"}
                  onChange={(e) => updateModel({ model: e.target.value || null })}
                />
                <datalist id="agent-models">{provider?.model && <option value={provider.model} />}</datalist>
              </Field>
              {provider?.supports_lora && (
                <Field label="LoRA">
                  <Select
                    value={selectedLora || NONE_SENTINEL}
                    onValueChange={(v) => updateModel({ lora: v === NONE_SENTINEL ? null : v })}
                  >
                    <SelectTrigger className="h-10" aria-label="LoRA">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value={NONE_SENTINEL}>不使用</SelectItem>
                        {selectedLora && !provider.loras.some((x) => x.name === selectedLora) && (
                          <SelectItem value={selectedLora}>{selectedLora}</SelectItem>
                        )}
                        {provider.loras.map((lora) => (
                          <SelectItem value={lora.name} key={lora.name}>
                            {lora.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
              )}
              <Field label="采样温度">
                <Input
                  className="h-10"
                  name="temperature"
                  type="number"
                  min={0}
                  max={2}
                  step="any"
                  value={draft.model.temperature ?? ""}
                  placeholder="系统默认"
                  onChange={(e) => updateModel({ temperature: e.target.value === "" ? null : e.target.valueAsNumber })}
                />
              </Field>
            </div>
            <div className="flex flex-wrap items-center gap-3 pt-1">
              <Button type="button" variant="secondary" onClick={test} disabled={!provider || testing}>
                {testing && <Spinner className="size-3.5" />}
                测试连接
              </Button>
              <ModelFeedback result={result} />
            </div>
          </section>

          <section>
            <h2>人设和规则</h2>
            <Prompt label="人设" text={draft.persona} onChange={(text) => update("persona", text)} />
            <Prompt label="接待规则" text={draft.playbook} onChange={(text) => update("playbook", text)} />
          </section>

          <section>
            <h2>可用插件</h2>
            {pluginData.error ? (
              <div role="alert" className="flex items-center gap-2 text-[14px] text-destructive-text">
                <span>{pluginData.error}</span>
                <Button type="button" variant="outline" size="sm" onClick={pluginData.reload}>
                  重试
                </Button>
              </div>
            ) : !pluginData.plugins ? (
              <Spinner />
            ) : (
              <AvailablePlugins plugins={pluginData.plugins} value={draft.tools} onChange={setTools} />
            )}
          </section>

          <section>
            <h2>自动分配渠道</h2>
            <div className="flex flex-wrap gap-x-6 gap-y-2">
              {CHANNELS.map((channel) => (
                <label key={channel.id} className="check-row">
                  <input
                    type="checkbox"
                    checked={draft.channels.includes(channel.id)}
                    onChange={(e) =>
                      update(
                        "channels",
                        e.target.checked
                          ? [...draft.channels, channel.id]
                          : draft.channels.filter((c) => c !== channel.id),
                      )
                    }
                  />
                  {channel.name}
                </label>
              ))}
            </div>
          </section>

          {!isNew && (
            <section className="flex-row flex-wrap items-center justify-between gap-3">
              <h2>删除员工</h2>
              <Button
                type="button"
                variant="destructive"
                disabled={busy || !!saved?.default}
                onClick={() => setRemove(true)}
              >
                {saved?.default ? "默认员工不可删除" : "删除员工"}
              </Button>
            </section>
          )}
        </form>
      </div>

      <Modal open={remove} onClose={() => !busy && setRemove(false)} title={`删除「${saved?.name ?? ""}」？`}>
        <p className="text-[14px] text-muted-foreground">该员工负责的会话将交给默认员工。</p>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" disabled={busy} onClick={() => setRemove(false)}>
            取消
          </Button>
          <Button variant="destructive-solid" disabled={busy} onClick={deleteAgent}>
            {busy && <Spinner className="size-3.5" />}
            确认删除
          </Button>
        </div>
      </Modal>
    </div>
  );
}

function AvailablePlugins({
  plugins,
  value,
  onChange,
}: {
  plugins: Plugin[];
  value: string[];
  onChange: (value: string[]) => void;
}) {
  const tools = [...new Set(plugins.filter((p) => p.status === "enabled").flatMap((p) => p.tools.map((t) => t.name)))];
  const all = value.length === 0;
  const selected = all ? tools : value;
  return (
    <div className="flex flex-col gap-3">
      {!tools.length ? (
        <p className="text-[14px] text-muted-foreground">暂无提供工具的已启用插件。</p>
      ) : (
        <label className="check-row font-medium">
          <input type="checkbox" checked={all} onChange={(e) => onChange(e.target.checked ? [] : tools)} />
          使用所有已启用插件的工具
        </label>
      )}
      <div className="divide-y divide-border rounded-xl border border-border">
        {plugins
          .filter((p) => p.tools.length > 0)
          .map((p) => {
            const names = p.tools.map((t) => t.name);
            const picked = names.filter((name) => selected.includes(name)).length;
            const toggle = (targetNames: string[], checked: boolean) => {
              const next = checked
                ? [...new Set([...selected, ...targetNames])]
                : selected.filter((name) => !targetNames.includes(name));
              if (!next.length) {
                toast("自定义时至少保留一个工具", "info");
                return;
              }
              onChange(next);
            };
            return (
              <div key={p.id} className="relative px-2 py-1">
                <label className="absolute left-2 top-1 flex h-10 w-9 items-center justify-center">
                  <input
                    type="checkbox"
                    className="size-4"
                    aria-label={`选择 ${p.name} 的全部工具`}
                    checked={picked === names.length}
                    ref={(el) => {
                      if (el) el.indeterminate = picked > 0 && picked < names.length;
                    }}
                    disabled={all || p.status !== "enabled"}
                    onChange={(e) => toggle(names, e.target.checked)}
                  />
                </label>
                <details className="group pl-10 pr-2">
                  <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
                    <span className="min-w-0 flex-1 text-[14px] font-medium text-foreground">{p.name}</span>
                    <span className="shrink-0 text-[12.5px] tabular-nums text-muted-foreground">
                      {p.status !== "enabled" ? "未启用" : `${picked}/${names.length}`}
                    </span>
                    <ChevronDown className="size-4 shrink-0 text-faint transition-transform group-open:rotate-180" />
                  </summary>
                  <div className="flex flex-col gap-1 pb-2.5 pt-1">
                    {p.tools.map((t) => (
                      <label key={t.name} className="check-row break-all font-mono text-[13px]">
                        <input
                          type="checkbox"
                          checked={selected.includes(t.name)}
                          disabled={all || p.status !== "enabled"}
                          onChange={(e) => toggle([t.name], e.target.checked)}
                        />
                        {t.name}
                      </label>
                    ))}
                  </div>
                </details>
              </div>
            );
          })}
      </div>
    </div>
  );
}

function Prompt({ label, text, onChange }: { label: string; text: string; onChange: (text: string) => void }) {
  const [preview, setPreview] = useState(false);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13.5px] font-medium text-muted-foreground">{label}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-[13px]"
          aria-label={`${preview ? "编辑" : "预览"}${label}`}
          onClick={() => setPreview((v) => !v)}
        >
          {preview ? "编辑" : "预览"}
        </Button>
      </div>
      {preview ? (
        <div className="min-h-28 rounded-lg border border-input bg-muted/25 px-3.5 py-3 text-[14px]">
          {text.trim() ? <Markdown text={text} /> : <p className="text-muted-foreground">暂无内容</p>}
        </div>
      ) : (
        <Textarea
          className="min-h-28 resize-y"
          aria-label={label}
          name={label}
          value={text}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </div>
  );
}

export function ModelFeedback({ result }: { result?: ModelTest }) {
  return (
    <span role="status" className={result?.ok ? "text-[13px] text-success-text" : "text-[13px] text-destructive-text"}>
      {result && (result.ok ? `连接成功 · ${result.latency_ms} ms · ${result.model}` : result.error || "连接失败")}
    </span>
  );
}
