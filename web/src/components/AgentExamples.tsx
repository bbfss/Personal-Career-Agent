import { useCallback, useEffect, useMemo, useState } from "react";
import { Search } from "lucide-react";
import {
  useClient,
  useDeviceConn,
  type Agent,
  type AgentExamplesResponse,
} from "../core";
import { errText, Spinner } from "../ui";

const SOURCE_LABEL: Record<string, string> = {
  proposals: "旧版学习",
  history_import: "历史导入",
  manual: "旧版手动",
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
    <div className="page-content">
      <section aria-labelledby="examples-heading">
        <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3 border-b border-line pb-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
              <h2 id="examples-heading" className="text-[16px] font-semibold">口吻素材</h2>
              <span className="text-[13px] text-muted">
                <span className="font-mono">{version}</span>
                {data && data.total > 0 && <span className="tabular-nums">，{data.total} 条</span>}
              </span>
            </div>
            <p className="mt-1 text-[13px] text-muted">历史真人回复，只读，用于统计表达风格。</p>
          </div>
          {items.length > 0 && (
            <label className="relative flex w-full items-center sm:w-56">
              <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-faint" aria-hidden />
              <input
                type="search"
                className="input h-8 w-full pl-8 text-[13px]"
                placeholder="搜索情境或对话"
                aria-label="搜索口吻素材"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
          )}
        </header>

        {error && !data ? (
          <p role="alert" className="flex flex-wrap items-center gap-3 py-6 text-[13px] text-danger">
            {error}
            <button type="button" className="btn-outline" onClick={() => void load()}>重试</button>
          </p>
        ) : !data ? (
          <div className="flex justify-center py-10 text-muted"><Spinner /></div>
        ) : items.length === 0 ? (
          <p className="py-10 text-[13px] text-muted">{version} 还没有口吻素材。</p>
        ) : filtered.length === 0 ? (
          <p className="py-10 text-[13px] text-muted">没有匹配「{query.trim()}」的素材。</p>
        ) : (
          <ol className="divide-y divide-line">
            {filtered.map((item) => (
              <li key={item.id} className="py-5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <h3 className="min-w-0 text-[14px] font-medium text-fg">
                    {item.situation || item.action || `素材 ${item.index + 1}`}
                  </h3>
                  <span className="shrink-0 text-2xs tabular-nums text-faint">
                    {[SOURCE_LABEL[item.source], formatTime(item.time)].filter(Boolean).join("，")}
                  </span>
                </div>

                {item.context.length > 0 && (
                  <dl className="mt-3 grid grid-cols-[3rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[13px] leading-[22px]">
                    {item.context.map((msg, i) => (
                      <div key={i} className="contents">
                        <dt className="text-faint">{msg.role === "user" ? "客户" : "员工"}</dt>
                        <dd className="whitespace-pre-wrap break-words text-muted">{msg.text}</dd>
                      </div>
                    ))}
                  </dl>
                )}

                <dl className="mt-2 grid grid-cols-[3rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-[14px] leading-[22px]">
                  {item.is_contrastive && (
                    <div className="contents">
                      <dt className="text-[13px] text-faint">AI</dt>
                      <dd className="space-y-1 break-words text-muted">
                        {item.comparison.map((b, i) => <p key={i} className="whitespace-pre-wrap">{b}</p>)}
                      </dd>
                    </div>
                  )}
                  <div className="contents">
                    <dt className="text-[13px] font-medium text-fg">真人</dt>
                    <dd className="space-y-1 break-words text-fg">
                      {item.staff.map((b, i) => <p key={i} className="whitespace-pre-wrap">{b}</p>)}
                    </dd>
                  </div>
                </dl>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
