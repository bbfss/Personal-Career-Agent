import { useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, ChevronRight, Plus, Server, X } from "lucide-react";
import { api, type ModelService, type ModelSettings, type ModelTest } from "../core";
import { Empty, errText, go, href, Modal, Spinner, Switch, Tip, toast } from "../ui";
import { ModelFeedback } from "./Agents";
import { Field } from "./Inbox";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const SOURCE = { none: "未配置", env: "来自环境变量", secrets: "已配置" } as const;
const blank: ModelSettings = { label: "", base_url: "", model: "", supports_lora: false, loras: [] };

export default function Models({ routeId }: { routeId?: string }) {
  const [models, setModels] = useState<ModelService[]>();
  const [error, setError] = useState("");
  const load = () => {
    setError("");
    api
      .models()
      .then(setModels)
      .catch((e) => setError(errText(e)));
  };
  useEffect(load, []);
  const model = models?.find((m) => m.id === routeId);
  if (routeId === "new" || model) {
    return (
      <ModelEditor
        key={routeId}
        model={model}
        onSave={(saved) => {
          setModels((items) =>
            items?.some((entry) => entry.id === saved.id)
              ? items.map((entry) => (entry.id === saved.id ? saved : entry))
              : [...(items ?? []), saved],
          );
          void load();
        }}
        onDelete={load}
      />
    );
  }
  return (
    <div className="h-full overflow-y-auto bg-background">
      <div className="page-content">
        <header className="page-heading">
          <h1>模型服务</h1>
          <Button asChild>
            <a href={href("models", "new")}>
              <Plus strokeWidth={1.75} />
              添加服务
            </a>
          </Button>
        </header>
        {error ? (
          <div role="alert" className="flex items-center gap-3 rounded-xl border border-destructive/20 bg-destructive-soft p-4 text-[14px] text-destructive-text">
            <span>{error}</span>
            <Button variant="outline" size="sm" onClick={load}>
              重试
            </Button>
          </div>
        ) : !models ? (
          <div className="flex justify-center py-12 text-muted-foreground">
            <Spinner />
          </div>
        ) : routeId ? (
          <Empty title="未找到模型服务">
            <Button variant="outline" size="sm" asChild>
              <a href={href("models")}>返回模型服务</a>
            </Button>
          </Empty>
        ) : !models.length ? (
          <Empty icon={<Server className="size-7" />} title="暂无模型服务" />
        ) : (
          <div className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
            <ul className="divide-y divide-border">
              {models.map((m) => (
                <ModelRow key={m.id} model={m} />
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

function ModelRow({ model }: { model: ModelService }) {
  const [result, setResult] = useState<ModelTest>();
  const [testing, setTesting] = useState(false);
  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <a href={href("models", model.id)} className="data-row min-w-0 flex-1 px-2 py-2">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-secondary text-muted-foreground">
            <Server className="size-[18px]" strokeWidth={1.75} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[15px] font-semibold text-foreground">{model.label}</span>
            <span className="mt-0.5 block truncate text-[13px] text-muted-foreground">
              {model.model || "未设置默认模型"} · {model.base_url || "未设置服务地址"}
            </span>
          </span>
          {model.supports_lora && <Badge variant="soft">LoRA</Badge>}
          {model.enabled === false && <Badge variant="secondary">已停用</Badge>}
          <ChevronRight className="size-4 shrink-0 text-faint" />
        </a>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={testing}
          onClick={async () => {
            setTesting(true);
            try {
              setResult(await api.testModel(model.id));
            } catch (e) {
              setResult({ ok: false, latency_ms: 0, model: "", error: errText(e) });
            } finally {
              setTesting(false);
            }
          }}
        >
          {testing && <Spinner className="size-3.5" />}
          测试连接<span className="sr-only"> {model.label}</span>
        </Button>
      </div>
      {result && (
        <div className="px-2 pt-1">
          <ModelFeedback result={result} />
        </div>
      )}
    </li>
  );
}

function ModelEditor({
  model,
  onSave,
  onDelete,
}: {
  model?: ModelService;
  onSave: (model: ModelService) => void;
  onDelete: () => void;
}) {
  const [draft, setDraft] = useState<ModelSettings>(model ?? blank);
  const [info, setInfo] = useState(model);
  const [key, setKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [remove, setRemove] = useState(false);
  const [enabled, setEnabled] = useState(model?.enabled ?? true);

  const set = <K extends keyof ModelSettings>(k: K, value: ModelSettings[K]) => setDraft((d) => ({ ...d, [k]: value }));
  const changeLora = (i: number, value: Partial<ModelSettings["loras"][number]>) =>
    set(
      "loras",
      draft.loras.map((l, index) => (i === index ? { ...l, ...value } : l)),
    );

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
    const fields = {
      enabled,
      label: draft.label.trim(),
      base_url: draft.base_url.trim(),
      model: draft.model.trim(),
      supports_lora: draft.supports_lora,
      loras,
      ...(clearKey ? { api_key: "" } : key ? { api_key: key } : {}),
    };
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

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="editor-bar">
        <Tip label="返回模型服务" side="bottom">
          <Button variant="ghost" size="icon-sm" asChild aria-label="返回模型服务">
            <a href={href("models")}>
              <ArrowLeft strokeWidth={1.75} />
            </a>
          </Button>
        </Tip>
        <h1 className="min-w-0 flex-1 truncate">{info?.label || "添加模型服务"}</h1>
        <Button form="model-form" type="submit" disabled={busy}>
          {busy && <Spinner className="size-3.5" />}
          保存
        </Button>
      </header>
      {error && (
        <p role="alert" className="border-b border-destructive/20 bg-destructive-soft px-5 py-2.5 text-[14px] text-destructive-text">
          {error}
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <form id="model-form" className="page-content settings-form" onSubmit={save}>
          <section>
            <div className="flex items-center justify-between gap-3">
              <h2>连接</h2>
              <div className="flex items-center gap-2.5">
                <span className="text-[14px] text-muted-foreground">启用服务</span>
                <Switch checked={enabled} onChange={setEnabled} label="启用服务" />
              </div>
            </div>
            <Field label="服务名称" required>
              <Input
                className="h-10"
                name="label"
                required
                autoComplete="off"
                value={draft.label}
                onChange={(e) => set("label", e.target.value)}
              />
            </Field>
            <Field label="服务地址" required={enabled}>
              <Input
                className="h-10 font-mono"
                name="base_url"
                type="url"
                required={enabled}
                autoComplete="off"
                spellCheck={false}
                placeholder="https://api.example.com/v1"
                value={draft.base_url}
                onChange={(e) => set("base_url", e.target.value)}
              />
            </Field>
            <Field label="默认模型" required={enabled}>
              <Input
                className="h-10 font-mono"
                name="model"
                required={enabled}
                autoComplete="off"
                spellCheck={false}
                value={draft.model}
                onChange={(e) => set("model", e.target.value)}
              />
            </Field>
            <Field label={`API Key · ${SOURCE[info?.key_source ?? "none"]}`}>
              <Input
                className="h-10"
                type="password"
                name="api_key"
                autoComplete="new-password"
                disabled={clearKey}
                value={key}
                onChange={(e) => setKey(e.target.value)}
              />
            </Field>
            {info?.key_source === "secrets" && (
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={clearKey}
                  onChange={(e) => {
                    setClearKey(e.target.checked);
                    if (e.target.checked) setKey("");
                  }}
                />
                保存时清除已写入的密钥
              </label>
            )}
          </section>

          <section>
            <div className="flex items-center justify-between gap-2">
              <h2>LoRA</h2>
              <div className="flex items-center gap-2.5">
                <span className="text-[14px] text-muted-foreground">支持 LoRA</span>
                <Switch label="支持 LoRA" checked={draft.supports_lora} onChange={(v) => set("supports_lora", v)} />
              </div>
            </div>
            {draft.supports_lora && (
              <>
                {draft.loras.map((lora, i) => (
                  <div className="grid grid-cols-[1fr_1fr_auto] items-end gap-2.5" key={i}>
                    <Field label="名称" required>
                      <Input
                        className="h-10"
                        name={`lora-name-${i}`}
                        required
                        value={lora.name}
                        onChange={(e) => changeLora(i, { name: e.target.value })}
                      />
                    </Field>
                    <Field label="显示名称">
                      <Input
                        className="h-10"
                        name={`lora-label-${i}`}
                        value={lora.label}
                        onChange={(e) => changeLora(i, { label: e.target.value })}
                      />
                    </Field>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`移除 LoRA ${i + 1}`}
                      onClick={() => set("loras", draft.loras.filter((_, index) => index !== i))}
                    >
                      <X strokeWidth={1.75} />
                    </Button>
                  </div>
                ))}
                <Button
                  type="button"
                  variant="secondary"
                  className="self-start"
                  onClick={() => set("loras", [...draft.loras, { name: "", label: "" }])}
                >
                  <Plus strokeWidth={1.75} />
                  添加 LoRA
                </Button>
              </>
            )}
          </section>

          {info && !info.virtual && (
            <section className="flex-row flex-wrap items-center justify-between gap-3">
              <h2>删除服务</h2>
              <Button type="button" variant="destructive" disabled={busy} onClick={() => setRemove(true)}>
                删除服务
              </Button>
            </section>
          )}
        </form>
      </div>

      <Modal open={remove} onClose={() => !busy && setRemove(false)} title={`删除「${info?.label ?? ""}」？`}>
        <p className="text-[14px] text-muted-foreground">删除后，此服务的连接配置和密钥将移除。</p>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setRemove(false)} disabled={busy}>
            取消
          </Button>
          <Button variant="destructive-solid" disabled={busy} onClick={deleteModel}>
            {busy && <Spinner className="size-3.5" />}
            确认删除
          </Button>
        </div>
      </Modal>
    </div>
  );
}
