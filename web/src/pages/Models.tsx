import { useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, ChevronRight, Plus, Server, X } from "lucide-react";
import { api, type ModelService, type ModelSettings, type ModelTest } from "../core";
import { Empty, errText, go, href, Modal, Spinner, Switch, toast } from "../ui";
import { ModelFeedback } from "./Agents";
import { Field } from "./Inbox";

const SOURCE = { none: "未配置", env: "来自环境变量", secrets: "已配置" } as const;
const blank: ModelSettings = { label: "", base_url: "", model: "", supports_lora: false, loras: [] };

export default function Models({ routeId }: { routeId?: string }) {
  const [models, setModels] = useState<ModelService[]>();
  const [error, setError] = useState("");
  const load = () => {
    setError("");
    api.models().then(setModels).catch((e) => setError(errText(e)));
  };
  useEffect(load, []);
  const model = models?.find((m) => m.id === routeId);
  if (routeId === "new" || model) return <ModelEditor key={routeId} model={model} onSave={(saved) => {
    setModels((items) => items?.some((entry) => entry.id === saved.id) ? items.map((entry) => entry.id === saved.id ? saved : entry) : [...(items ?? []), saved]);
    void load();
  }} onDelete={load} />;
  return <div className="h-full overflow-y-auto">
    <div className="page-content">
      <header className="page-heading"><h1>模型服务</h1><a className="btn-primary" href={href("models", "new")}><Plus className="h-4 w-4" />添加服务</a></header>
      {error ? <p role="alert" className="text-danger">{error} <button className="btn-outline" onClick={load}>重试</button></p>
        : !models ? <Spinner />
        : routeId ? <Empty title="未找到模型服务"><a className="btn-outline" href={href("models")}>返回模型服务</a></Empty>
        : !models.length ? <Empty icon={<Server />} title="暂无模型服务" />
        : <ul className="divide-y divide-line border-t border-line">{models.map((m) => <ModelRow key={m.id} model={m} />)}</ul>}
    </div>
  </div>;
}

function ModelRow({ model }: { model: ModelService }) {
  const [result, setResult] = useState<ModelTest>();
  const [testing, setTesting] = useState(false);
  return <li className="py-3">
    <div className="flex flex-wrap items-center gap-2">
      <a href={href("models", model.id)} className="data-row min-w-0 flex-1">
        <Server className="h-4 w-4 shrink-0 text-muted" />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-semibold">{model.label}</span>
          <span className="block truncate text-2xs text-muted">{model.model || "未设置默认模型"} · {model.base_url || "未设置服务地址"}</span>
        </span>
        {model.supports_lora && <span className="quiet-badge">LoRA</span>}
        {model.enabled === false && <span className="quiet-badge">已停用</span>}
        <ChevronRight className="h-4 w-4 shrink-0 text-faint" />
      </a>
      <button type="button" className="btn-outline" disabled={testing} onClick={async () => {
        setTesting(true);
        try { setResult(await api.testModel(model.id)); }
        catch (e) { setResult({ ok: false, latency_ms: 0, model: "", error: errText(e) }); }
        finally { setTesting(false); }
      }}>{testing && <Spinner />}测试连接<span className="sr-only"> {model.label}</span></button>
    </div>
    <div className="px-3"><ModelFeedback result={result} /></div>
  </li>;
}

function ModelEditor({ model, onSave, onDelete }: { model?: ModelService; onSave: (model: ModelService) => void; onDelete: () => void }) {
  const [draft, setDraft] = useState<ModelSettings>(model ?? blank);
  const [info, setInfo] = useState(model);
  const [key, setKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [remove, setRemove] = useState(false);
  const [enabled, setEnabled] = useState(model?.enabled ?? true);
  const set = <K extends keyof ModelSettings,>(k: K, value: ModelSettings[K]) => setDraft((d) => ({ ...d, [k]: value }));
  const changeLora = (i: number, value: Partial<ModelSettings["loras"][number]>) => set("loras", draft.loras.map((l, index) => i === index ? { ...l, ...value } : l));
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    const loras = draft.loras.map((l) => ({ ...l, name: l.name.trim(), label: l.label.trim() || l.name.trim() }));
    if (draft.supports_lora && (loras.some((l) => !l.name) || new Set(loras.map((l) => l.name)).size !== loras.length)) {
      setError("请为每个 LoRA 填写唯一的名称");
      setBusy(false);
      return;
    }
    const fields = { enabled, label: draft.label.trim(), base_url: draft.base_url.trim(), model: draft.model.trim(), supports_lora: draft.supports_lora, loras,
      ...(clearKey ? { api_key: "" } : key ? { api_key: key } : {}) };
    try {
      const res = info ? await api.patchModel(info.id, fields) : await api.createModel(fields);
      setKey("");
      setClearKey(false);
      setInfo(res);
      setDraft(res);
      setEnabled(res.enabled ?? true);
      onSave(res);
      if (!model) go("models", res.id);
      toast("模型服务已保存", "ok");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const deleteModel = async () => {
    if (!info) return;
    setBusy(true);
    try {
      await api.deleteModel(info.id);
      onDelete();
      go("models");
      toast("模型服务已删除", "ok");
    } catch (e) {
      toast(errText(e), "error");
      setRemove(false);
    } finally {
      setBusy(false);
    }
  };

  return <div className="flex h-full min-h-0 flex-col">
    <header className="editor-bar">
      <a href={href("models")} className="icon-btn" aria-label="返回模型服务"><ArrowLeft className="h-4 w-4" /></a>
      <h1 className="min-w-0 flex-1 truncate">{info?.label || "添加模型服务"}</h1>
      <button form="model-form" className="btn-primary" disabled={busy}>{busy && <Spinner />}保存</button>
    </header>
    {error && <p role="alert" className="bg-danger-soft px-5 py-2 text-danger">{error}</p>}
    <div className="min-h-0 flex-1 overflow-y-auto">
      <form id="model-form" className="page-content settings-form" onSubmit={save}>
        <section>
          <div className="flex items-center justify-between gap-3"><h2>连接</h2><div className="flex items-center gap-2">
            <span className="text-muted">启用服务</span><Switch checked={enabled} onChange={setEnabled} label="启用服务" />
          </div></div>
          <Field label="服务名称" required><input className="input" name="label" required autoComplete="off" value={draft.label} onChange={(e) => set("label", e.target.value)} /></Field>
          <Field label="服务地址" required={enabled}><input className="input" name="base_url" type="url" required={enabled} autoComplete="off" spellCheck={false} placeholder="https://api.example.com/v1" value={draft.base_url} onChange={(e) => set("base_url", e.target.value)} /></Field>
          <Field label="默认模型" required={enabled}><input className="input" name="model" required={enabled} autoComplete="off" spellCheck={false} value={draft.model} onChange={(e) => set("model", e.target.value)} /></Field>
          <Field label={`API Key · ${SOURCE[info?.key_source ?? "none"]}`}>
            <input className="input" type="password" name="api_key" autoComplete="new-password" disabled={clearKey} value={key} onChange={(e) => setKey(e.target.value)} />
          </Field>
          {info?.key_source === "secrets" && <label className="check-row"><input type="checkbox" checked={clearKey} onChange={(e) => { setClearKey(e.target.checked); if (e.target.checked) setKey(""); }} />保存时清除已写入的密钥</label>}
        </section>
        <section>
          <div className="flex items-center justify-between gap-2"><h2>LoRA</h2><div className="flex items-center gap-2"><span className="text-muted">支持 LoRA</span><Switch label="支持 LoRA" checked={draft.supports_lora} onChange={(v) => set("supports_lora", v)} /></div></div>
          {draft.supports_lora && <>
            {draft.loras.map((lora, i) => <div className="grid grid-cols-[1fr_1fr_auto] items-end gap-2" key={i}>
              <Field label="名称" required><input className="input" name={`lora-name-${i}`} required value={lora.name} onChange={(e) => changeLora(i, { name: e.target.value })} /></Field>
              <Field label="显示名称"><input className="input" name={`lora-label-${i}`} value={lora.label} onChange={(e) => changeLora(i, { label: e.target.value })} /></Field>
              <button type="button" className="icon-btn" aria-label={`移除 LoRA ${i + 1}`} onClick={() => set("loras", draft.loras.filter((_, index) => index !== i))}><X className="h-4 w-4" /></button>
            </div>)}
            <button type="button" className="btn-outline self-start" onClick={() => set("loras", [...draft.loras, { name: "", label: "" }])}><Plus className="h-4 w-4" />添加 LoRA</button>
          </>}
        </section>
        {info && !info.virtual && <section className="flex-row flex-wrap items-center justify-between gap-3">
          <h2>删除服务</h2><button type="button" className="btn-outline text-danger" disabled={busy} onClick={() => setRemove(true)}>删除服务</button>
        </section>}
      </form>
    </div>
    <Modal open={remove} onClose={() => !busy && setRemove(false)} title={`删除「${info?.label ?? ""}」？`}>
      <p className="text-muted">删除后，此服务的连接配置和密钥将移除。</p>
      <div className="mt-4 flex justify-end gap-2"><button className="btn-ghost" onClick={() => setRemove(false)} disabled={busy}>取消</button><button className="btn-danger" disabled={busy} onClick={deleteModel}>{busy && <Spinner />}确认删除</button></div>
    </Modal>
  </div>;
}
