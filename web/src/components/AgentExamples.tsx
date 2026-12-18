import { useCallback, useEffect, useMemo, useState } from "react";
import { BookMarked, Search } from "lucide-react";
import {
  useClient,
  useDeviceConn,
  type Agent,
  type AgentExamplesResponse,
} from "../core";
import { cx, errText, Spinner } from "../ui";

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
  const [data, setData] = useState<AgentExamplesResponse>();
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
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

  return (
    <div className="page-content settings-form">
      <section aria-labelledby="examples-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="examples-heading">口吻素材</h2>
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
                  aria-label="搜索口吻素材"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
            )}
          </div>
        </div>
        <p className="text-[13px] text-muted">
          历史真人回复仅用于统计表达风格。
        </p>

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
            <p className="text-[13px] font-medium text-fg">当前版本还没有口吻素材</p>
          </div>
        ) : filtered.length === 0 ? (
          <div className="rounded-lg border border-dashed border-line bg-sunken/30 px-4 py-6 text-center text-[13px] text-muted">
            没有匹配「{query.trim()}」的口吻素材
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
