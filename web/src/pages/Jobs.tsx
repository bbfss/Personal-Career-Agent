// 岗位页：卡片网格，按城市和状态筛选，点开看详情
import { useEffect, useMemo, useState } from "react";
import { Briefcase, ChevronRight, Search, X } from "lucide-react";
import { useClient, useDeviceKey, type DeviceKey, type Job } from "../core";
import { cx, DeviceScopeSelect, Empty, errText, go, href, Markdown, Modal, Spinner, useMedia } from "../ui";

const STATUS: Record<string, { label: string; tone: string }> = {
  open: { label: "在招", tone: "bg-ok-soft text-ok" },
  paused: { label: "暂停", tone: "bg-warn-soft text-warn" },
  closed: { label: "已关闭", tone: "bg-hover text-faint" },
};

export default function Jobs({ routeId }: { routeId?: string }) {
  const device = useDeviceKey();
  const client = useClient();
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [city, setCity] = useState("");
  const [status, setStatus] = useState("open");
  const [q, setQ] = useState("");

  const [reload, setReload] = useState(0);
  const load = () => setReload((n) => n + 1);
  useEffect(() => { setJobs(null); setCity(""); }, [client]);
  useEffect(() => {
    let alive = true;
    setErr(null);
    client
      .jobs()
      .then((j) => alive && setJobs(j))
      .catch((e) => {
        if (!alive) return;
        setErr(errText(e));
        setJobs((j) => j ?? []);
      });
    return () => { alive = false; };
  }, [client, reload]);

  const cities = useMemo(() => [...new Set((jobs ?? []).map((j) => j.city).filter(Boolean))].sort(), [jobs]);
  const shown = useMemo(() => {
    const kw = q.trim();
    return (jobs ?? []).filter(
      (j) =>
        (!city || j.city === city) &&
        (!status || j.status === status) &&
        (!kw || [j.title, j.company, j.address, j.district, ...(j.tags ?? [])].join(" ").includes(kw)),
    );
  }, [jobs, city, status, q]);
  const counts = useMemo(() => {
    const n: Record<string, number> = {};
    for (const j of jobs ?? []) if (!city || j.city === city) n[j.status] = (n[j.status] ?? 0) + 1;
    return n;
  }, [jobs, city]);
  const open = jobs?.find((j) => j.id === routeId);

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex flex-wrap items-center gap-2 border-b border-line bg-panel px-4 py-3 sm:px-6">
          <h1 className="mr-2 text-[16px] font-semibold">岗位</h1>
          <DeviceScopeSelect page="jobs" />
          <a href={href("wiki", undefined, device)} className="btn-ghost md:hidden">通用文档</a>
          <div role="group" aria-label="岗位状态" className="flex flex-wrap gap-0.5">
            {[["open", "在招"], ["paused", "暂停"], ["closed", "已关闭"], ["", "全部"]].map(([k, label]) => (
              <button
                key={k}
                aria-pressed={status === k}
                onClick={() => setStatus(k)}
                className={cx(
                  "filter-button", status === k && "filter-active",
                )}
              >
                {label}
                {k && counts[k] ? <span className="ml-1 text-faint">{counts[k]}</span> : null}
              </button>
            ))}
          </div>
          <select className="input h-8 w-auto" value={city} onChange={(e) => setCity(e.target.value)} aria-label="城市">
            <option value="">全部城市</option>
            {cities.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
          <label className="relative ml-auto block w-full sm:w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
            <input className="input pl-8" placeholder="搜索岗位、站点、区县" aria-label="搜索岗位" value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto bg-panel px-4 sm:px-6">
          {jobs === null ? (
            <div className="flex h-40 items-center justify-center text-muted">
              <Spinner />
            </div>
          ) : err && !jobs.length ? (
            <Empty icon={<Briefcase className="h-6 w-6" />} title="岗位加载失败">
              <div className="text-2xs text-faint">{err}</div>
              <button className="btn-outline mt-1" onClick={load}>
                重试
              </button>
            </Empty>
          ) : shown.length === 0 ? (
            <Empty icon={<Briefcase className="h-6 w-6" />} title="没有符合条件的岗位" />
          ) : (
            <ul className="divide-y divide-line">
              {shown.map((j) => (
                <JobCard key={j.id} job={j} active={j.id === routeId} device={device} />
              ))}
            </ul>
          )}
        </div>
      </div>

      {open && <JobDetail job={open} device={device} onClose={() => go("jobs", undefined, device)} />}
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

function JobCard({ job, active, device }: { job: Job; active: boolean; device: DeviceKey }) {
  const state = STATUS[job.status]?.label ?? job.status;
  const quota = job.remaining == null ? "名额待确认" : job.remaining <= 0 ? "已招满" : `剩 ${job.remaining} 个名额`;
  return <li>
    <a href={href("jobs", job.id, device)} aria-current={active ? "page" : undefined}
      className={cx("data-row min-h-[74px] px-3", active && "bg-select")}>
      <Briefcase className="hidden h-4 w-4 shrink-0 text-faint sm:block" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{job.title}</p>
        <p className="mt-0.5 truncate text-[13px] text-muted">{[job.company, job.city, job.district].filter(Boolean).join(" · ")}</p>
      </div>
      <div className="max-w-[44%] shrink-0 text-right text-[13px]">
        <p className="truncate font-medium">{job.salary || "薪资面议"}</p>
        <p className="mt-0.5 truncate text-2xs text-muted">{state} · {quota}</p>
      </div>
      <ChevronRight className="hidden h-4 w-4 shrink-0 text-faint sm:block" />
    </a>
  </li>;
}

function JobDetail({ job, device, onClose }: { job: Job; device: DeviceKey; onClose: () => void }) {
  const desktop = useMedia("(min-width: 1024px)");
  useEffect(() => {
    if (!desktop) return;
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [desktop, onClose]);
  const st = STATUS[job.status] ?? { label: job.status, tone: "bg-hover text-muted" };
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
          <Markdown text={job.body} className="text-[14px]" device={device} />
        </div>
      )}
    </>
  );
  return desktop
    ? <aside aria-label="岗位详情" className="flex w-[360px] shrink-0 flex-col border-l border-line bg-panel xl:w-[410px]">
        <header className="flex items-start gap-2 border-b border-line px-5 py-4">
          <h2 className="min-w-0 flex-1 break-words text-[15px] font-semibold">{job.title}</h2>
          <span className={cx("rounded px-1.5 text-2xs font-medium leading-5", st.tone)}>{st.label}</span>
          <button className="icon-btn -mr-1" onClick={onClose} aria-label="关闭详情"><X className="h-4 w-4" /></button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{content}</div>
      </aside>
    : <Modal open onClose={onClose} title={job.title} width={460}>{content}</Modal>;
}
