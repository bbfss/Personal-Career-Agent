import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, ExternalLink, Search, Sparkles } from "lucide-react";
import { agentPath, useClient, useDeviceConn, useDeviceKey, type Agent, type Skill, type SkillSummary } from "../core";
import { useSkills } from "../management";
import { cx, errText, href, Markdown, Spinner } from "../ui";

function SkillSopCard({
  summary,
  detail,
  loading,
  error,
  device,
  defaultOpen,
}: {
  summary: SkillSummary;
  detail?: Skill;
  loading: boolean;
  error?: string;
  device: string;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <article className="overflow-hidden rounded-xl border border-line bg-panel">
      <div className="flex flex-wrap items-center gap-2.5 px-4 py-3">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <ChevronRight
            aria-hidden
            className={cx("h-4 w-4 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")}
          />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-2">
              <span className="truncate font-medium text-fg">{summary.name}</span>
              <span className="font-mono text-2xs text-faint" translate="no">{summary.id}</span>
              <span className={cx("pill", summary.enabled ? "pill-ok" : "pill-gray")}>
                {summary.enabled ? "已启用" : "已停用"}
              </span>
            </span>
            {summary.description && (
              <span className="mt-0.5 block truncate text-2xs text-muted">{summary.description}</span>
            )}
          </span>
        </button>
        <a
          className="btn-ghost h-7 shrink-0 px-2 text-2xs"
          href={href("skills", summary.id, device)}
        >
          编辑 SOP
          <ExternalLink className="h-3 w-3" aria-hidden />
        </a>
      </div>
      {open && (
        <div className="border-t border-line bg-sunken/40 px-4 py-3.5">
          {summary.tools.length > 0 && (
            <div className="mb-3 flex flex-wrap items-center gap-1.5 text-2xs text-muted">
              <span className="text-faint">关联工具：</span>
              {summary.tools.map((t) => (
                <span key={t} className="quiet-badge font-mono" translate="no">{t}</span>
              ))}
            </div>
          )}
          {loading && !detail ? (
            <div className="flex items-center gap-2 py-4 text-2xs text-muted">
              <Spinner className="h-3.5 w-3.5" />
              正在加载技能 SOP 内容…
            </div>
          ) : error ? (
            <p role="alert" className="text-2xs text-danger">{error}</p>
          ) : detail?.body?.trim() ? (
            <div className="prose-sm max-w-none text-[13px] leading-6 text-fg">
              <Markdown text={detail.body} />
            </div>
          ) : (
            <p className="text-2xs text-faint">暂无 SOP 正文，可点击右上角「编辑 SOP」补充步骤说明。</p>
          )}
        </div>
      )}
    </article>
  );
}

export default function AgentSkills({ agent, version }: { agent: Agent; version: string }) {
  const client = useClient();
  const conn = useDeviceConn();
  const device = useDeviceKey();
  const { skills, error, reload } = useSkills();
  const [query, setQuery] = useState("");
  const [details, setDetails] = useState<Record<string, Skill>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loadingIds, setLoadingIds] = useState<Record<string, boolean>>({});
  const [showOther, setShowOther] = useState(false);
  const startedRef = useRef(new Set<string>());
  const connRef = useRef(conn);
  if (connRef.current !== conn) {
    connRef.current = conn;
    startedRef.current = new Set();
  }

  const followAll = agent.skills === null || agent.skills === undefined;
  const assignedIds = useMemo(() => new Set(agent.skills ?? []), [agent.skills]);

  const { activeSkills, otherSkills } = useMemo(() => {
    const list = skills ?? [];
    const active: SkillSummary[] = [];
    const other: SkillSummary[] = [];
    for (const s of list) {
      const assigned = followAll ? s.enabled : assignedIds.has(s.id);
      if (assigned) active.push(s);
      else other.push(s);
    }
    return { activeSkills: active, otherSkills: other };
  }, [skills, followAll, assignedIds]);

  const visibleIds = useMemo(() => {
    const ids = activeSkills.map((s) => s.id);
    if (showOther) ids.push(...otherSkills.map((s) => s.id));
    return ids;
  }, [activeSkills, otherSkills, showOther]);
  const visibleKey = visibleIds.join("\0");

  useEffect(() => {
    const missing = visibleIds.filter((id) => !startedRef.current.has(id));
    if (!missing.length) return;
    const gen = conn?.generation;
    for (const id of missing) startedRef.current.add(id);
    setLoadingIds((prev) => {
      const next = { ...prev };
      for (const id of missing) next[id] = true;
      return next;
    });
    void Promise.all(
      missing.map(async (id) => {
        try {
          const doc = await client.skill(id);
          if (connRef.current !== conn || gen !== conn?.generation) return;
          setDetails((prev) => ({ ...prev, [id]: doc }));
        } catch (e) {
          if (connRef.current !== conn || gen !== conn?.generation) return;
          setErrors((prev) => ({ ...prev, [id]: errText(e) }));
        } finally {
          if (connRef.current === conn && gen === conn?.generation) {
            setLoadingIds((prev) => {
              const next = { ...prev };
              delete next[id];
              return next;
            });
          }
        }
      }),
    );
  }, [visibleKey, client, conn]); // eslint-disable-line react-hooks/exhaustive-deps

  const kw = query.trim().toLowerCase();
  const match = (s: SkillSummary) => {
    if (!kw) return true;
    const body = details[s.id]?.body ?? "";
    return [s.name, s.id, s.description, ...s.tools, body].join(" ").toLowerCase().includes(kw);
  };
  const filteredActive = activeSkills.filter(match);
  const filteredOther = otherSkills.filter(match);

  if (error) {
    return (
      <div className="page-content">
        <p role="alert" className="text-danger">
          {error} <button type="button" className="btn-outline ml-2" onClick={() => void reload()}>重试</button>
        </p>
      </div>
    );
  }
  if (!skills) {
    return <div className="page-content flex justify-center py-10 text-muted"><Spinner /></div>;
  }

  return (
    <div className="page-content flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-sunken/50 px-4 py-3 text-[13px]">
        <div className="min-w-0">
          <div className="flex items-center gap-2 font-medium text-fg">
            <Sparkles className="h-4 w-4 text-primary" aria-hidden />
            <span>
              {followAll
                ? `使用工作区全部已启用技能 SOP（当前 ${activeSkills.length} 个）`
                : `已指定 ${activeSkills.length} 个技能 SOP`}
            </span>
          </div>
          <p className="mt-0.5 text-2xs text-muted">
            技能 SOP 归属当前工作区（多个员工可共用），在此可直接展开查阅完整步骤内容。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <a className="btn-outline" href={href("agents", agentPath(agent.id, { version, tab: "setup" }), device)}>
            配置可用技能
          </a>
          <a className="btn-ghost" href={href("skills", undefined, device)}>
            管理全部技能
          </a>
        </div>
      </div>

      {skills.length > 2 && (
        <label className="relative block max-w-xs">
          <Search className="search-icon" />
          <input
            type="search"
            className="input pl-8"
            aria-label="搜索技能 SOP"
            placeholder="搜索技能名称或 SOP 正文…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      )}

      {!activeSkills.length ? (
        <div className="rounded-xl border border-dashed border-line px-6 py-10 text-center">
          <p className="font-medium text-fg">当前没有为「{agent.name}」启用的技能 SOP</p>
          <p className="mt-1 text-2xs text-muted">可前往「技能」新建 SOP，或在「渠道与能力」勾选要分配给该员工的技能。</p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <a className="btn-outline" href={href("skills", "new", device)}>新建技能 SOP</a>
            <a className="btn-ghost" href={href("agents", agentPath(agent.id, { version, tab: "setup" }), device)}>前往配置</a>
          </div>
        </div>
      ) : !filteredActive.length ? (
        <p className="text-muted">没有匹配「{query.trim()}」的生效技能 SOP。</p>
      ) : (
        <div className="flex flex-col gap-3">
          {filteredActive.map((s) => (
            <SkillSopCard
              key={s.id}
              summary={s}
              detail={details[s.id]}
              loading={!!loadingIds[s.id]}
              error={errors[s.id]}
              device={device}
              defaultOpen={filteredActive.length <= 4}
            />
          ))}
        </div>
      )}

      {otherSkills.length > 0 && (
        <div className="pt-2">
          <button
            type="button"
            className="text-action inline-flex items-center gap-1 text-2xs text-muted"
            aria-expanded={showOther}
            onClick={() => setShowOther((v) => !v)}
          >
            <ChevronRight aria-hidden className={cx("h-3.5 w-3.5 transition-transform", showOther && "rotate-90")} />
            未分配或已停用的其他工作区技能（{otherSkills.length}）
          </button>
          {showOther && (
            <div className="mt-3 flex flex-col gap-3 opacity-85">
              {filteredOther.map((s) => (
                <SkillSopCard
                  key={s.id}
                  summary={s}
                  detail={details[s.id]}
                  loading={!!loadingIds[s.id]}
                  error={errors[s.id]}
                  device={device}
                  defaultOpen={false}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
