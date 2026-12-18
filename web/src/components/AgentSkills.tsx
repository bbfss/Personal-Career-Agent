import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Search } from "lucide-react";
import { agentPath, useClient, useDeviceConn, useDeviceKey, type Agent, type Skill, type SkillSummary } from "../core";
import { useSkills } from "../management";
import { cx, errText, href, Markdown, Spinner } from "../ui";

function SkillSopRow({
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
    <li className="py-1">
      <div className="flex items-start gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="-mx-2 flex min-h-11 min-w-0 flex-1 items-start gap-2 rounded-lg px-2 py-2.5 text-left hover:bg-hover"
        >
          <ChevronRight
            aria-hidden
            className={cx("mt-0.5 h-4 w-4 shrink-0 text-faint transition-transform duration-150 motion-reduce:transition-none", open && "rotate-90")}
          />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-fg">{summary.name}</span>
              {!summary.enabled && <span className="quiet-badge">已停用</span>}
            </span>
            {summary.description && <span className="mt-0.5 block text-[13px] text-muted">{summary.description}</span>}
          </span>
        </button>
        <a className="text-action mt-2.5" href={href("skills", summary.id, device)}>编辑</a>
      </div>
      {open && (
        <div className="pb-4 pl-6 pt-1">
          {summary.tools.length > 0 && (
            <p className="mb-3 text-2xs text-muted">
              使用工具 <span className="font-mono" translate="no">{summary.tools.join("、")}</span>
            </p>
          )}
          {loading && !detail ? (
            <div className="flex items-center gap-2 py-3 text-2xs text-muted"><Spinner className="h-3.5 w-3.5" />加载中</div>
          ) : error ? (
            <p role="alert" className="text-2xs text-danger">{error}</p>
          ) : detail?.body?.trim() ? (
            <div className="max-w-none text-[14px] leading-[22px] text-fg">
              <Markdown text={detail.body} />
            </div>
          ) : (
            <p className="text-[13px] text-muted">还没有步骤正文。</p>
          )}
        </div>
      )}
    </li>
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

  const setupHref = href("agents", agentPath(agent.id, { version, tab: "setup" }), device);
  const rows = (list: SkillSummary[], open: boolean) => (
    <ul className="divide-y divide-line">
      {list.map((s) => (
        <SkillSopRow
          key={s.id}
          summary={s}
          detail={details[s.id]}
          loading={!!loadingIds[s.id]}
          error={errors[s.id]}
          device={device}
          defaultOpen={open}
        />
      ))}
    </ul>
  );

  return (
    <div className="page-content flex flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-b border-line pb-4">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
          <h2 className="text-[16px] font-semibold">技能 SOP</h2>
          <span className="text-[13px] tabular-nums text-muted">
            {followAll ? `使用全部已启用技能，共 ${activeSkills.length} 个` : `已指定 ${activeSkills.length} 个`}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <a className="text-action" href={setupHref}>选择技能</a>
          <a className="text-action" href={href("skills", undefined, device)}>管理技能</a>
        </div>
      </header>

      {skills.length > 2 && (
        <label className="relative block sm:max-w-xs">
          <Search className="search-icon" />
          <input
            type="search"
            className="input pl-8"
            aria-label="搜索技能 SOP"
            placeholder="搜索名称或步骤"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      )}

      {!activeSkills.length ? (
        <div className="flex flex-wrap items-center gap-3 py-6">
          <p className="text-[13px] text-muted">{agent.name}还没有可用的技能。</p>
          <a className="btn-outline" href={href("skills", "new", device)}>新建技能</a>
        </div>
      ) : !filteredActive.length ? (
        <p className="py-6 text-[13px] text-muted">没有匹配「{query.trim()}」的技能。</p>
      ) : (
        rows(filteredActive, filteredActive.length <= 4)
      )}

      {otherSkills.length > 0 && (
        <div>
          <button
            type="button"
            className="text-action"
            aria-expanded={showOther}
            onClick={() => setShowOther((v) => !v)}
          >
            <ChevronRight aria-hidden className={cx("h-3.5 w-3.5 transition-transform motion-reduce:transition-none", showOther && "rotate-90")} />
            其他技能 <span className="tabular-nums">{otherSkills.length}</span>
          </button>
          {showOther && <div className="mt-2 text-muted">{rows(filteredOther, false)}</div>}
        </div>
      )}
    </div>
  );
}
