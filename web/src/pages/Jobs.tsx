// 岗位页：清单与右侧详情
import { useEffect, useMemo, useState } from "react";
import { Briefcase, ChevronRight, Search, X } from "lucide-react";
import { api, type Job } from "../core";
import { cx, Empty, errText, go, href, Markdown, Modal, Spinner, useMedia } from "../ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const ALL_CITIES = "__all__";

const STATUS: Record<string, { label: string; variant: "success" | "warning" | "secondary" }> = {
  open: { label: "在招", variant: "success" },
  paused: { label: "暂停", variant: "warning" },
  closed: { label: "已关闭", variant: "secondary" },
};

export default function Jobs({ routeId }: { routeId?: string }) {
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [city, setCity] = useState("");
  const [status, setStatus] = useState("open");
  const [q, setQ] = useState("");

  const load = () => {
    setErr(null);
    api
      .jobs()
      .then(setJobs)
      .catch((e) => {
        setErr(errText(e));
        setJobs((j) => j ?? []);
      });
  };
  useEffect(load, []);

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
    <div className="flex h-full min-h-0 bg-background">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex flex-wrap items-center gap-3 border-b border-border bg-background px-5 py-3.5 sm:px-6">
          <div className="flex items-center gap-2">
            <h1 className="text-[18px] font-semibold tracking-tight text-foreground sm:text-[20px]">岗位</h1>
            <Button variant="ghost" size="sm" asChild className="md:hidden">
              <a href={href("wiki")}>通用文档</a>
            </Button>
          </div>

          <div role="group" aria-label="岗位状态" className="flex flex-wrap gap-1">
            {[
              ["open", "在招"],
              ["paused", "暂停"],
              ["closed", "已关闭"],
              ["", "全部"],
            ].map(([k, label]) => (
              <Button
                key={k}
                type="button"
                variant={status === k ? "secondary" : "ghost"}
                size="sm"
                aria-pressed={status === k}
                onClick={() => setStatus(k)}
                className={cx(status === k && "bg-primary-soft text-primary-text hover:bg-primary-soft")}
              >
                <span>{label}</span>
                {k && counts[k] ? (
                  <span className="tabular-nums opacity-75">{counts[k]}</span>
                ) : null}
              </Button>
            ))}
          </div>

          <div className="ml-auto flex flex-wrap items-center gap-2.5">
            <div className="w-32">
              <Select value={city || ALL_CITIES} onValueChange={(v) => setCity(v === ALL_CITIES ? "" : v)}>
                <SelectTrigger aria-label="城市">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value={ALL_CITIES}>全部城市</SelectItem>
                    {cities.map((c) => (
                      <SelectItem key={c} value={c}>
                        {c}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
            <label className="relative block w-full sm:w-60">
              <Search className="search-icon" />
              <Input
                className="bg-muted/40 pl-9"
                placeholder="搜索岗位、站点、区县…"
                aria-label="搜索岗位"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </label>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto bg-background px-4 py-3 sm:px-6">
          {jobs === null ? (
            <div className="flex h-44 items-center justify-center text-muted-foreground">
              <Spinner />
            </div>
          ) : err && !jobs.length ? (
            <Empty icon={<Briefcase className="size-7" />} title="岗位加载失败">
              <div className="text-[13px] text-faint">{err}</div>
              <Button variant="outline" size="sm" className="mt-1" onClick={load}>
                重试
              </Button>
            </Empty>
          ) : shown.length === 0 ? (
            <Empty icon={<Briefcase className="size-7" />} title="没有符合条件的岗位" />
          ) : (
            <ul className="divide-y divide-border/70">
              {shown.map((j) => (
                <JobCard key={j.id} job={j} active={j.id === routeId} />
              ))}
            </ul>
          )}
        </div>
      </div>

      {open && <JobDetail job={open} onClose={() => go("jobs")} />}
    </div>
  );
}

function Quota({ job }: { job: Job }) {
  if (job.headcount == null || job.remaining == null) {
    return <Badge variant="warning">名额待确认</Badge>;
  }
  const filled = job.filled ?? job.headcount - job.remaining;
  const pct = job.headcount > 0 ? Math.min(100, (filled / job.headcount) * 100) : 100;
  const full = job.remaining <= 0;
  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between text-[13px]">
        <span className={cx("font-medium", full ? "text-faint" : job.remaining <= 2 ? "text-warning-text" : "text-success-text")}>
          {full ? "已招满" : `剩 ${job.remaining} 个名额`}
        </span>
        <span className="tabular-nums text-faint">
          {filled}/{job.headcount}
        </span>
      </div>
      <div
        className="h-2 overflow-hidden rounded-full bg-secondary"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={job.headcount}
        aria-valuenow={filled}
        aria-label="已招人数"
      >
        <div
          className={cx("h-full rounded-full", full ? "bg-faint" : job.remaining <= 2 ? "bg-warning" : "bg-primary")}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

function JobCard({ job, active }: { job: Job; active: boolean }) {
  const state = STATUS[job.status]?.label ?? job.status;
  const quota = job.remaining == null ? "名额待确认" : job.remaining <= 0 ? "已招满" : `剩 ${job.remaining} 个名额`;
  return (
    <li>
      <a
        href={href("jobs", job.id)}
        aria-current={active ? "page" : undefined}
        className={cx("data-row min-h-[76px] px-4", active && "bg-muted/85")}
      >
        <span className="hidden size-10 shrink-0 items-center justify-center rounded-xl bg-secondary text-muted-foreground sm:flex">
          <Briefcase className="size-[18px]" strokeWidth={1.75} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px] font-semibold text-foreground">{job.title}</p>
          <p className="mt-0.5 truncate text-[13.5px] text-muted-foreground">
            {[job.company, job.city, job.district].filter(Boolean).join(" · ")}
          </p>
        </div>
        <div className="max-w-[44%] shrink-0 text-right">
          <p className="truncate text-[14.5px] font-semibold text-foreground">{job.salary || "薪资面议"}</p>
          <p className="mt-0.5 truncate text-[12.5px] text-muted-foreground">
            {state} · {quota}
          </p>
        </div>
        <ChevronRight className="hidden size-4 shrink-0 text-faint sm:block" />
      </a>
    </li>
  );
}

function JobDetail({ job, onClose }: { job: Job; onClose: () => void }) {
  const desktop = useMedia("(min-width: 1024px)");
  useEffect(() => {
    if (!desktop) return;
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [desktop, onClose]);

  const st = STATUS[job.status] ?? { label: job.status, variant: "secondary" as const };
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
      <dl className="grid grid-cols-[68px_1fr] gap-x-3 gap-y-2.5 text-[14px]">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="min-w-0 break-words text-foreground">{v || "—"}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-5">
        <Quota job={job} />
      </div>
      {(job.requirements?.length ?? 0) > 0 && (
        <div className="mt-5">
          <div className="mb-2 text-[13px] font-medium text-muted-foreground">要求</div>
          <ul className="flex flex-col gap-1.5 text-[14px]">
            {job.requirements.map((r) => (
              <li key={r} className="flex items-start gap-2.5">
                <span className="mt-2 size-1.5 shrink-0 rounded-full bg-faint" />
                <span>{r}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {job.body && (
        <div className="mt-5 border-t border-border pt-4">
          <Markdown text={job.body} className="text-[14px]" />
        </div>
      )}
    </>
  );

  return desktop ? (
    <aside aria-label="岗位详情" className="flex w-[380px] shrink-0 flex-col border-l border-border bg-background xl:w-[420px]">
      <header className="flex items-start gap-2.5 border-b border-border px-5 py-4">
        <h2 className="min-w-0 flex-1 break-words text-[16px] font-semibold text-foreground">{job.title}</h2>
        <Badge variant={st.variant}>{st.label}</Badge>
        <Button variant="ghost" size="icon-sm" className="-mr-1" onClick={onClose} aria-label="关闭详情">
          <X strokeWidth={1.75} />
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">{content}</div>
    </aside>
  ) : (
    <Modal open onClose={onClose} title={job.title} width={480}>
      {content}
    </Modal>
  );
}
