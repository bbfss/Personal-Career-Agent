// 岗位页：卡片网格，按城市和状态筛选，点开看详情
import { useEffect, useMemo, useState } from "react";
import { Briefcase, Check, ChevronRight, Search, Send, X } from "lucide-react";
import {
  DeviceContext, mergeSources, useClient, useDeviceConn, useDeviceKey, useDeviceResources, useScopedConns, workspaceView,
  type Contact, type Job, type ResourceSpec, type Sourced,
} from "../core";
import { cx, Empty, errText, go, href, Markdown, Modal, Select, SourceBadge, SourceEmpty, SourceErrors, Spinner, toast, useMedia } from "../ui";
import { Pill, type Tone } from "./Profile";

const STATUS: Record<string, { label: string; tone: Tone }> = {
  open: { label: "在招", tone: "ok" },
  paused: { label: "暂停", tone: "warn" },
  closed: { label: "已关闭", tone: "gray" },
};

// 岗位文档存放在知识库的 jobs/ 目录
const JOBS: ResourceSpec<Job[]> = {
  load: (conn) => conn.client.jobs(),
  stale: (e) => e.type === "wiki" && (!e.path || e.path.startsWith("jobs/")),
};

export default function Jobs({ routeId }: { routeId?: string }) {
  const routeDevice = useDeviceKey();
  const scoped = useScopedConns();
  // 只读取启用了岗位模块的设备
  const conns = useMemo(() => scoped.filter((c) => workspaceView(c).modules.includes("jobs")), [scoped]);
  const { sources, reload } = useDeviceResources(conns, JOBS);
  const [cityChoice, setCity] = useState("");
  const [status, setStatus] = useState("open");
  const [q, setQ] = useState("");

  const jobs = useMemo(() => mergeSources(sources, (list) => list, (j) => j.id), [sources]);
  const cities = useMemo(() => [...new Set(jobs.map((j) => j.city).filter(Boolean))].sort(), [jobs]);
  const city = cities.includes(cityChoice) ? cityChoice : "";
  const shown = useMemo(() => {
    const kw = q.trim();
    return jobs.filter(
      (j) =>
        (!city || j.city === city) &&
        (!status || j.status === status) &&
        (!kw || [j.title, j.company, j.address, j.district, ...(j.tags ?? [])].join(" ").includes(kw)),
    );
  }, [jobs, city, status, q]);
  const counts = useMemo(() => {
    const n: Record<string, number> = {};
    for (const j of jobs) if (!city || j.city === city) n[j.status] = (n[j.status] ?? 0) + 1;
    return n;
  }, [jobs, city]);
  const open = jobs.find((j) => j.device === routeDevice && j.id === routeId);
  // 与 JobDetail 同一断点：≥1024px 详情停靠在右侧，列表顶栏不再贴窗口右上角
  const detailDocked = useMedia("(min-width: 1024px)");

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel">
        <header className={cx("app-drag flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-2.5 sm:min-h-[52px] sm:px-5", !(open && detailDocked) && "titlebar-end")}>
          <h1 className="mr-1 text-[15px] font-semibold">岗位</h1>
          <div role="group" aria-label="岗位状态" className="flex flex-wrap gap-0.5">
            {[["open", "在招"], ["paused", "暂停"], ["closed", "已关闭"], ["", "全部"]].map(([k, label]) => (
              <button
                key={k}
                aria-pressed={status === k}
                onClick={() => setStatus(k)}
                className="inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg aria-pressed:bg-select aria-pressed:font-medium aria-pressed:text-fg [@media(pointer:coarse)]:min-h-11"
              >
                {label}
                {k && counts[k] ? <span className="text-[12px] font-normal tabular-nums text-faint">{counts[k]}</span> : null}
              </button>
            ))}
          </div>
          <Select
            variant="compact"
            aria-label="城市"
            menuClassName="min-w-32"
            value={city}
            onChange={setCity}
            options={[
              { value: "", label: "全部城市" },
              ...cities.map((c) => ({ value: c, label: c })),
            ]}
          />
          <label className="relative ml-auto block w-full sm:w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
            <input className="input h-8 border-transparent bg-hover pl-8 focus:bg-panel" placeholder="搜索岗位、站点、区县" aria-label="搜索岗位" value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <SourceErrors sources={sources} onRetry={(conn) => void reload(conn)} />
          {!jobs.length ? (
            <SourceEmpty sources={sources} icon={<Briefcase className="h-6 w-6" />} title="还没有岗位" />
          ) : shown.length === 0 ? (
            <Empty icon={<Briefcase className="h-6 w-6" />} title="没有符合条件的岗位" />
          ) : (
            <ul>
              {shown.map((j) => (
                <JobCard key={j.refKey} job={j} active={j === open} />
              ))}
            </ul>
          )}
        </div>
      </div>

      {open && <DeviceContext.Provider value={open.device}>
        <JobDetail key={open.refKey} job={open} onClose={() => go("jobs", undefined, open.device)} />
      </DeviceContext.Provider>}
    </div>
  );
}

function Quota({ job }: { job: Job }) {
  if (job.headcount == null || job.remaining == null)
    return <div className="text-2xs font-medium text-warn">名额待确认</div>;
  const filled = job.filled ?? job.headcount - job.remaining;
  const pct = job.headcount > 0 ? Math.min(100, (filled / job.headcount) * 100) : 100;
  const full = job.remaining <= 0;
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between text-2xs">
        <span className={cx("font-medium", full ? "text-faint" : job.remaining <= 2 ? "text-warn" : "text-ok")}>
          {full ? "已招满" : `剩 ${job.remaining} 个名额`}
        </span>
        <span className="text-faint">
          {filled}/{job.headcount}
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-hover" role="progressbar" aria-valuemin={0} aria-valuemax={job.headcount} aria-valuenow={filled} aria-label="已招人数">
        <div
          className={cx("h-full rounded-full", full ? "bg-faint" : job.remaining <= 2 ? "bg-warn" : "bg-primary")}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

function JobCard({ job, active }: { job: Sourced<Job>; active: boolean }) {
  const st = STATUS[job.status] ?? { label: job.status, tone: "gray" as Tone };
  const quota = job.remaining == null ? "名额待确认" : job.remaining <= 0 ? "已招满" : `剩 ${job.remaining} 个名额`;
  return <li>
    <a href={href("jobs", job.id, job.device)} aria-current={active ? "page" : undefined}
      className={cx("flex min-h-[64px] items-center gap-3 border-b border-line px-4 py-2.5 transition-colors sm:px-5", active ? "bg-select" : "hover:bg-hover")}>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[14px] font-medium">{job.title}</p>
        <p className="mt-0.5 truncate text-[12px] text-muted">{[job.company, job.city, job.district].filter(Boolean).join(" · ")}</p>
        <SourceBadge conn={job.conn} className="mt-0.5 max-w-full" />
      </div>
      <div className="flex max-w-[44%] shrink-0 flex-col items-end gap-1 text-right">
        <p className="max-w-full truncate text-[13px] font-medium">{job.salary || "薪资面议"}</p>
        <p className="flex max-w-full items-center gap-1.5 text-[12px] text-faint">
          <Pill tone={st.tone}>{st.label}</Pill>
          <span className="truncate">{quota}</span>
        </p>
      </div>
      <ChevronRight className="hidden h-4 w-4 shrink-0 text-faint sm:block" />
    </a>
  </li>;
}

function JobDetail({ job, onClose }: { job: Sourced<Job>; onClose: () => void }) {
  const desktop = useMedia("(min-width: 1024px)");
  useEffect(() => {
    if (!desktop) return;
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [desktop, onClose]);
  const st = STATUS[job.status] ?? { label: job.status, tone: "gray" as Tone };
  const rows: [string, string][] = [
    ["编号", job.id],
    ["合作方", job.company],
    ["地点", [job.city, job.district, job.address].filter(Boolean).join(" ")],
    ["薪资", job.salary],
    ["名额", job.headcount == null ? "待确认" : `${job.filled ?? 0} / ${job.headcount}`],
    ["更新", job.updated],
    ...(job.tags?.length ? [["标签", job.tags.join("、")] as [string, string]] : []),
  ];
  const content = (
    <>
      <SourceBadge conn={job.conn} className="mb-3 max-w-full" />
      <dl className="grid grid-cols-[64px_1fr] gap-x-3 gap-y-2 text-[13px]">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted">{k}</dt>
            <dd className="min-w-0 break-words">{v || "—"}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-4">
        <Quota job={job} />
      </div>
      {(job.requirements?.length ?? 0) > 0 && (
        <div className="mt-4">
          <div className="label mb-1.5">要求</div>
          <ul className="space-y-1 text-[13px]">
            {job.requirements.map((r) => (
              <li key={r} className="flex gap-2">
                <span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-faint" />
                {r}
              </li>
            ))}
          </ul>
        </div>
      )}
      {job.body && (
        <div className="mt-5 border-t border-line pt-4">
          <Markdown text={job.body} className="text-[14px]" device={job.device} />
        </div>
      )}
    </>
  );
  return desktop
    ? <aside aria-label="岗位详情" className="flex w-[360px] shrink-0 flex-col border-l border-line bg-panel xl:w-[410px]">
        <header className="app-drag titlebar-end flex items-start gap-2 border-b border-line px-5 py-4">
          <h2 className="min-w-0 flex-1 break-words text-[15px] font-semibold">{job.title}</h2>
          <span className="mt-0.5"><Pill tone={st.tone}>{st.label}</Pill></span>
          <button className="icon-btn -mr-1" onClick={onClose} aria-label="关闭详情"><X className="h-4 w-4" /></button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{content}</div>
      </aside>
    : <Modal open onClose={onClose} title={job.title} width={460}>{content}</Modal>;
}

// ---------------------------------------------------------------- 客户详情里的推荐岗位

type JobHit = {
  id?: string;
  title?: string;
  company?: string;
  district?: string;
  address?: string;
  salary?: string;
  remaining?: number | null;
  quota?: string | null;
  distance_km?: number | null;
};

function pickJobs(r: unknown): { jobs: JobHit[]; note?: string } {
  if (Array.isArray(r)) return { jobs: r as JobHit[] };
  if (r && typeof r === "object") {
    const o = r as Record<string, unknown>;
    const list = (o.jobs ?? o.results ?? o.items ?? []) as JobHit[];
    const note = [o.note, ...(Array.isArray(o.notes) ? o.notes : [])].filter(Boolean).join("；");
    return { jobs: Array.isArray(list) ? list : [], note: note || undefined };
  }
  return { jobs: [] };
}

function summary(j: JobHit) {
  const lines = [`【岗位推荐】${j.title ?? ""}${j.company ? `｜${j.company}` : ""}`];
  if (j.salary) lines.push(`薪资：${j.salary}`);
  if (j.address) lines.push(`地点：${j.address}${j.distance_km != null ? `（离您约 ${j.distance_km} 公里）` : ""}`);
  lines.push(j.remaining != null ? `剩余名额：${j.remaining} 个` : "名额：待和站点确认");
  lines.push("感兴趣的话回复我，帮您约面试～");
  return lines.join("\n");
}

export function RecommendedJobs({ contact, readOnly, onCount }: { contact: Contact; readOnly?: boolean; onCount?: (count: number) => void }) {
  const conn = useDeviceConn();
  const client = useClient();
  const address = String(contact.meta.address ?? "").trim();
  const city = String(contact.meta.city ?? "").trim();
  const [state, setState] = useState<{ loading: boolean; jobs: JobHit[]; note?: string; err?: string }>({
    loading: true,
    jobs: [],
  });
  const [sending, setSending] = useState<string | null>(null);
  const [sent, setSent] = useState<Set<string>>(new Set());

  useEffect(() => {
    let alive = true;
    const generation = conn?.generation;
    const current = () => alive && (!conn || conn.generation === generation);
    setState((s) => ({ ...s, loading: true, err: undefined }));
    const args: Record<string, unknown> = { limit: 3 };
    if (address) args.near = address;
    if (city) args.city = city;
    client.callTool("check_job_available", args, contact.id)
      .then((r) => {
        if (!current()) return;
        if (!r.ok) setState({ loading: false, jobs: [], err: r.error || "查询失败" });
        else {
          const picked = pickJobs(r.result);
          setState({ loading: false, ...picked });
          onCount?.(Math.min(picked.jobs.length, 3));
        }
      })
      .catch((e) => current() && setState({ loading: false, jobs: [], err: errText(e) }));
    return () => {
      alive = false;
    };
  }, [address, city, contact.id, client, conn, conn?.generation]); // eslint-disable-line react-hooks/exhaustive-deps -- onCount 只回报结果，不触发重查

  const send = async (j: JobHit, key: string) => {
    setSending(key);
    try {
      const r = await client.callTool("send_message", { text: summary(j) }, contact.id);
      if (!r.ok) throw new Error(r.error || "发送失败");
      setSent((s) => new Set(s).add(key));
      toast("已发送给客户", "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setSending(null);
    }
  };

  return (
    <section className="px-4 pb-3" aria-label="推荐岗位">
      {state.loading ? (
        <div className="space-y-2">
          {[0, 1].map((i) => (
            <div key={i} className="h-16 animate-pulse rounded-lg bg-hover" />
          ))}
        </div>
      ) : state.err ? (
        <p className="text-2xs text-danger">{state.err}</p>
      ) : state.jobs.length === 0 ? (
        <p className="text-2xs text-faint">没有在招岗位</p>
      ) : (
        <ul className="space-y-2">
          {state.jobs.slice(0, 3).map((j, i) => {
            const key = j.id ?? String(i);
            return (
              <li key={key} className="rounded-lg border border-line p-2.5">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium">{j.title}</div>
                    <div className="truncate text-2xs text-muted">
                      {[j.company, j.salary].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                  {j.distance_km != null && <span className="shrink-0 text-2xs font-medium text-muted">{j.distance_km} km</span>}
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <span
                    className={cx(
                      "rounded px-1.5 text-2xs font-medium leading-5",
                      j.remaining == null ? "bg-warn-soft text-warn" : "bg-ok-soft text-ok",
                    )}
                  >
                    {j.remaining == null ? "名额待确认" : `剩 ${j.remaining} 个名额`}
                  </span>
                  {!readOnly && <button
                    className="btn-ghost ml-auto h-7 px-2 text-2xs text-primary hover:text-primary"
                    onClick={() => send(j, key)}
                    disabled={sending !== null}
                  >
                    {sending === key ? <Spinner className="h-3 w-3" /> : sent.has(key) ? <Check className="h-3 w-3" /> : <Send className="h-3 w-3" />}
                    {sent.has(key) ? "已发送" : "发送给客户"}
                  </button>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {state.note && <p className="mt-2 text-2xs text-faint">{state.note}</p>}
    </section>
  );
}
