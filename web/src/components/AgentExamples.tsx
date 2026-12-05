import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { BookMarked, Plus, Search, Trash2 } from "lucide-react";
import {
  agentPath,
  useClient,
  useDeviceConn,
  useDeviceKey,
  type Agent,
  type AgentExample,
  type AgentExamplesResponse,
} from "../core";
import { cx, errText, href, Spinner, toast } from "../ui";

const SOURCE_LABEL: Record<string, { label: string; pill: string }> = {
  proposals: { label: "提议沉淀", pill: "pill-blue" },
  history_import: { label: "历史导入", pill: "pill-gray" },
  manual: { label: "手动添加", pill: "pill-ok" },
};

function formatTime(raw: string) {
  if (!raw) return "";
  return raw.replace("T", " ").slice(0, 16);
}

export default function AgentExamples({ agent, version }: { agent: Agent; version: string }) {
  const client = useClient();
  const conn = useDeviceConn();
  const device = useDeviceKey();
  const readOnly = !conn?.canOperate;
  const [data, setData] = useState<AgentExamplesResponse>();
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [situation, setSituation] = useState("");
  const [customer, setCustomer] = useState("");
  const [staff, setStaff] = useState("");
  const [comparison, setComparison] = useState("");
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const load = useCallback(() => {
    const gen = conn?.generation;
    return client
      .agentExamples(agent.id, version)
      .then((res) => {
        if (gen !== conn?.generation) return;
        setData(res);
        setError("");
      })
      .catch((e) => {
        if (gen === conn?.generation) setError(errText(e));
      });
  }, [agent.id, version, client, conn]);

  useEffect(() => {
    setData(undefined);
    setError("");
    void load();
  }, [load]);

  useEffect(() => {
    if (!conn) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void load(), 150);
    };
    const offEvent = conn.events.onEvent((e) => {
      if (
        (e.type === "agent" && e.agent_id === agent.id) ||
        (e.type === "persona" && e.persona_id === agent.persona_id) ||
        (e.type === "proposal" && e.persona_id === agent.persona_id)
      ) {
        schedule();
      }
    });
    const offReconnect = conn.events.onReconnect(schedule);
    return () => {
      clearTimeout(timer);
      offEvent();
      offReconnect();
    };
  }, [conn, agent.id, agent.persona_id, load]);

  const items = data?.items ?? [];
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => {
      const hay = [
        item.situation,
        item.action,
        item.id,
        ...item.context.map((m) => m.text),
        ...item.comparison,
        ...item.staff,
      ]
        .join("\n")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [items, query]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (readOnly || saving || !customer.trim() || !staff.trim()) return;
    setSaving(true);
    try {
      await client.createAgentExample(agent.id, {
        version,
        situation: situation.trim() || undefined,
        customer: customer.trim(),
        staff: staff.trim(),
        comparison: comparison.trim() || undefined,
      });
      setSituation("");
      setCustomer("");
      setStaff("");
      setComparison("");
      setAdding(false);
      toast("已添加到黄金例子库", "ok");
      await load();
    } catch (err) {
      toast(errText(err), "error");
    } finally {
      setSaving(false);
    }
  };

  const remove = async (item: AgentExample) => {
    if (readOnly || deletingId) return;
    if (!window.confirm("确定从该版本的黄金例子库中删除这条示范？删除后不可恢复。")) return;
    setDeletingId(item.id);
    try {
      await client.deleteAgentExample(agent.id, item.id, version);
      toast("已删除", "ok");
      await load();
    } catch (err) {
      toast(errText(err), "error");
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="page-content settings-form">
      <section aria-labelledby="examples-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="examples-heading">黄金例子</h2>
            <span className="pill pill-gray font-mono tabular-nums">{version}</span>
            {data && <span className="pill pill-gray tabular-nums">{data.total} 条</span>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {items.length > 0 && (
              <label className="relative flex items-center">
                <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-faint" aria-hidden />
                <input
                  type="search"
                  className="input h-8 w-44 pl-8 text-[12px] sm:w-56"
                  placeholder="搜索情境或对话…"
                  aria-label="搜索黄金例子"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
            )}
            {!readOnly && (
              <button
                type="button"
                className={adding ? "btn-ghost" : "btn-outline"}
                onClick={() => setAdding((v) => !v)}
              >
                {adding ? "收起表单" : <><Plus className="h-3.5 w-3.5" aria-hidden />添加例子</>}
              </button>
            )}
          </div>
        </div>
        <p className="text-[13px] text-muted">
          该员工 <span className="font-mono">{version}</span> 版本的专属示范库（<code className="font-mono text-2xs">examples.jsonl</code>），回复时自动按语义检索参考。
        </p>

        {adding && !readOnly && (
          <form onSubmit={submit} className="space-y-3 rounded-lg border border-line bg-sunken/40 p-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-[12px] text-muted">
                <span>适用情境（选填）</span>
                <input
                  className="input"
                  value={situation}
                  onChange={(e) => setSituation(e.target.value)}
                  placeholder="例如：询问薪资待遇、催促回复…"
                />
              </label>
            </div>
            <label className="flex flex-col gap-1 text-[12px] text-muted">
              <span>客户消息 <span className="text-danger">*</span></span>
              <textarea
                className="input min-h-[68px] py-2"
                required
                value={customer}
                onChange={(e) => setCustomer(e.target.value)}
                placeholder="客户发来的原话或核心问题…"
              />
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-[12px] text-muted">
                <span>普通 AI 回复（选填，用于构成黄金对比）</span>
                <textarea
                  className="input min-h-[84px] py-2"
                  value={comparison}
                  onChange={(e) => setComparison(e.target.value)}
                  placeholder="普通 AI 容易说错或不够自然的版本，换行分气泡…"
                />
              </label>
              <label className="flex flex-col gap-1 text-[12px] text-muted">
                <span>理想人工回复 <span className="text-danger">*</span></span>
                <textarea
                  className="input min-h-[84px] py-2"
                  required
                  value={staff}
                  onChange={(e) => setStaff(e.target.value)}
                  placeholder="希望 AI 学习的真实回复，换行分气泡…"
                />
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" className="btn-ghost" disabled={saving} onClick={() => setAdding(false)}>取消</button>
              <button type="submit" className="btn-primary" disabled={saving || !customer.trim() || !staff.trim()}>
                {saving && <Spinner />}保存例子
              </button>
            </div>
          </form>
        )}

        {error && !data ? (
          <p role="alert" className="flex flex-wrap items-center gap-3 text-[13px] text-danger">
            {error}
            <button type="button" className="btn-outline" onClick={() => void load()}>重试</button>
          </p>
        ) : !data ? (
          <div className="flex justify-center py-8 text-muted"><Spinner /></div>
        ) : items.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-line bg-sunken/30 px-4 py-8 text-center">
            <BookMarked className="h-5 w-5 text-faint" aria-hidden />
            <p className="text-[13px] font-medium text-fg">当前版本还没有黄金例子</p>
            <p className="max-w-md text-2xs text-muted">
              在「<a className="text-primary underline-offset-2 hover:underline" href={href("agents", agentPath(agent.id, { version, tab: "learn" }), device)}>学习与提议</a>」中接受黄金对比例子，或手动添加优质对话示范后，都会沉淀在这里。
            </p>
          </div>
        ) : filtered.length === 0 ? (
          <div className="rounded-lg border border-dashed border-line bg-sunken/30 px-4 py-6 text-center text-[13px] text-muted">
            没有匹配「{query.trim()}」的黄金例子
          </div>
        ) : (
          <ul className="space-y-3">
            {filtered.map((item) => {
              const src = SOURCE_LABEL[item.source];
              return (
                <li
                  key={item.id}
                  className="rounded-lg border border-line bg-panel p-4 transition-colors hover:border-input-line"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 font-medium text-[13px] text-fg">
                      {item.situation || item.action || `示范 #${item.index + 1}`}
                    </span>
                    {item.is_contrastive && <span className="pill pill-ok">黄金对比</span>}
                    {src && <span className={cx("pill", src.pill)}>{src.label}</span>}
                    {item.time && <span className="text-2xs tabular-nums text-faint">{formatTime(item.time)}</span>}
                    {!readOnly && (
                      <button
                        type="button"
                        className="icon-btn ml-auto text-faint hover:text-danger"
                        aria-label={`删除例子 ${item.situation || item.id}`}
                        title="删除例子"
                        disabled={deletingId === item.id}
                        onClick={() => void remove(item)}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden />
                      </button>
                    )}
                  </div>

                  {item.context.length > 0 && (
                    <div className="mt-2.5 space-y-1.5 rounded-md bg-sunken/60 px-3 py-2 text-[12.5px]">
                      {item.context.map((msg, i) => (
                        <div key={i} className="flex gap-2">
                          <span className={cx("shrink-0 font-medium", msg.role === "user" ? "text-muted" : "text-faint")}>
                            {msg.role === "user" ? "客户" : "客服"}
                          </span>
                          <span className="min-w-0 whitespace-pre-wrap break-words text-fg">{msg.text}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className={cx("mt-3 grid gap-2.5", item.is_contrastive && "sm:grid-cols-2")}>
                    {item.is_contrastive && (
                      <div className="rounded-md border border-line bg-sunken/30 px-3 py-2.5">
                        <div className="mb-1.5 text-2xs font-medium text-faint">普通 AI 回复</div>
                        <div className="space-y-1 text-[13px] leading-relaxed text-muted">
                          {item.comparison.map((b, i) => (
                            <p key={i} className="whitespace-pre-wrap break-words">{b}</p>
                          ))}
                        </div>
                      </div>
                    )}
                    <div className="rounded-md border border-ok/35 bg-ok-soft/20 px-3 py-2.5">
                      <div className="mb-1.5 text-2xs font-medium text-ok">理想人工回复</div>
                      <div className="space-y-1 text-[13px] leading-relaxed text-fg">
                        {item.staff.map((b, i) => (
                          <p key={i} className="whitespace-pre-wrap break-words">{b}</p>
                        ))}
                      </div>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
