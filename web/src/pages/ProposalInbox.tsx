// 跨设备合并的是视图，而不是写入目标。每条提议的操作、证据和员工链接始终使用所属设备。
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { BookOpen, CheckCheck, ChevronRight, ClipboardList, Drama, MessagesSquare, Route, Users } from "lucide-react";
import {
  activeVersion, agentPath, DeviceContext, homePath, kindLabel, proposalKind, proposalKinds, resolveHistoryAgent,
  sourceLabel, useDeviceAgents, type AgentSummary, type DeviceConn, type DeviceKey, type Proposal,
  type ProposalKind, type ReviewFilter,
} from "../core";
import { Avatar, cx, DeviceIcon, href, Spinner } from "../ui";
import { BulkButton, CompanyCard, needsManual, PersonaBulkButton, PROPOSAL_STATUS, ProposalCard, SettledRow, TARGET_LABEL, usePendingList } from "./Proposals";

const noChange = () => {};
const icons = {wiki_fact: BookOpen, skill_sop: ClipboardList, example: MessagesSquare, persona_style: Drama, playbook_rule: Route};
const filterNames = {reviews: "全部提议", ...kindLabel};
type Source = {key: string; conn: DeviceConn; kind: ProposalKind; agents: AgentSummary[] | undefined; data: ReturnType<typeof usePendingList>};
type Row = {key: string; p: Proposal; source: Source};
type Group = {key: string; ids: string[]; rows: Row[]};
type Focus = {device: DeviceKey; personaId: string};
type Change = (row: Row, next: Proposal) => void;

function SourceReader({conn, kind, slot, publish}: {conn: DeviceConn; kind: ProposalKind; slot: string; publish: (source: Source) => void}) {
  const {agents} = useDeviceAgents();
  const {items, open, truncated, error, load, update} = usePendingList(kind === "style" ? undefined : kind === "knowledge" ? "wiki_fact" : "skill_sop");
  useEffect(() => { publish({key:slot, conn, kind, agents, data:{items, open, truncated, error, load, update}}); },
    [slot, conn, kind, agents, items, open, truncated, error, load, update, publish]);
  return null;
}

function groupsOf(sources: Source[], focus?: Focus) {
  const groups = new Map<string,Group>();
  for (const source of sources) {
    if (source.data.error) continue;
    for (const p of source.data.items ?? []) {
      if (proposalKind(p.target) !== source.kind) continue;
      const ids = [...new Set((source.kind !== "style" && p.source_persona_ids?.length ? p.source_persona_ids : [p.persona_id]).filter(Boolean))].sort();
      const key = JSON.stringify(ids);
      const group = groups.get(key) ?? {key, ids, rows:[]};
      group.rows.push({key:JSON.stringify([source.key,p.id]),p,source});
      groups.set(key, group);
    }
  }
  const risk = (r: Row) => Number(r.p.sensitive || needsManual(r.p));
  const pending = (g: Group) => Number(g.rows.some(r => r.p.status === "open"));
  const focused = (g: Group) => Number(!!focus && g.ids.includes(focus.personaId) && g.rows.some(r => r.source.conn.key === focus.device));
  for (const g of groups.values()) g.rows.sort((a,b) => Number(b.p.status === "open")-Number(a.p.status === "open") ||
    risk(b)-risk(a) || b.p.created_at-a.p.created_at || a.key.localeCompare(b.key));
  // 稳定顺序：一个设备的网络速度不应决定人格顺序。
  return [...groups.values()].sort((a,b) => focused(b)-focused(a) || pending(b)-pending(a) ||
    Number(!a.ids.length)-Number(!b.ids.length) || a.ids.length-b.ids.length || a.key.localeCompare(b.key));
}

export function ProposalInbox({kind, focus, connections}: {kind: ReviewFilter; focus?: Focus; connections: DeviceConn[]}) {
  const [registry,setRegistry] = useState<Record<string,Source>>({});
  const publish = useCallback((s: Source) => setRegistry(old => ({...old,[s.key]:s})),[]);
  const [status,setStatus] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  const slots = connections.filter(c => c.status.phase === "online").flatMap(conn =>
    (kind === "reviews" ? proposalKinds : [kind]).map(k => ({conn,kind:k,key:JSON.stringify([conn.identityKey,conn.generation,k])})));
  const sources = slots.flatMap(s => registry[s.key] ? [registry[s.key]] : []);
  const scope = JSON.stringify(slots.map(s => s.key));
  useEffect(() => {
    const live = new Set<string>(JSON.parse(scope));
    setRegistry(old => Object.keys(old).some(k => !live.has(k)) ? Object.fromEntries(Object.entries(old).filter(([key]) => live.has(key))) : old);
  },[scope]);
  const groups = groupsOf(sources,focus);
  const loading = slots.length > sources.length || sources.some(s => !s.data.items && !s.data.error);
  const partial = connections.length !== new Set(slots.map(s => s.conn)).size || sources.some(s => s.data.error);
  const labels = new Map(connections.map(c => [c,sourceLabel(c,connections)]));
  function changed(row: Row,next: Proposal) {
    if (row.source.key !== JSON.stringify([row.source.conn.identityKey,row.source.conn.generation,row.source.kind])) return;
    const active = document.activeElement === document.body ? lastFocus.current : document.activeElement?.closest<HTMLElement>("[data-review-row]");
    if (active && active.dataset.reviewRow === row.key) {
      const rows = Array.from(heading.current?.parentElement?.querySelectorAll<HTMLElement>("[data-review-row]") ?? []);
      const following = rows.slice(rows.indexOf(active)+1);
      requestAnimationFrame(() => {
        if (active.isConnected || !heading.current) return;
        const nextButton = following.find(el => el.isConnected && !el.closest("[hidden]"))?.querySelector<HTMLButtonElement>("summary,button:not(:disabled)");
        const fallback = heading.current.offsetParent ? heading.current : heading.current.parentElement?.querySelector<HTMLAnchorElement>('nav [aria-current="page"]');
        (nextButton ?? fallback)?.focus();
      });
    }
    setStatus(next.title+" · "+PROPOSAL_STATUS[next.status].label);
    row.source.data.update(next);
  }
  return <section className="mx-auto w-full max-w-[880px] space-y-4 px-4 py-5 sm:px-6" onFocusCapture={e => { lastFocus.current = e.target.closest("[data-review-row]"); }}>
    {slots.map(s => <DeviceContext.Provider key={s.key} value={s.conn.key}><SourceReader slot={s.key} conn={s.conn} kind={s.kind} publish={publish} /></DeviceContext.Provider>)}
    <h1 ref={heading} tabIndex={-1} className="hidden text-xl font-semibold tracking-tight md:block">提议待审</h1>
    <nav aria-label="筛选提议" className="flex flex-wrap gap-x-2 border-b border-line">
      {(["reviews",...proposalKinds] as const).map(k => <a key={k} href={href("home",homePath(k))} aria-current={k === kind ? "page" : undefined}
        className={cx("flex min-h-11 items-center border-b-2 px-1.5 text-[13px]", k === kind ? "border-fg font-medium" : "border-transparent text-muted hover:text-fg")}>{filterNames[k]}</a>)}
    </nav>
    <span className="sr-only" role="status">{status}</span>
    {connections.filter(c => c.status.phase !== "online").map(c => <p key={c.key} className="text-2xs text-muted">{labels.get(c)} · 设备未连接</p>)}
    {sources.filter(s => s.data.error || s.data.truncated).map(s => <p key={s.key} role={s.data.error ? "alert" : undefined} className="text-[13px] text-muted">
      {labels.get(s.conn)} · {kindLabel[s.kind]}：{s.data.error ? <>{s.data.error} <button className="btn-ghost" onClick={s.data.load}>重试</button></> : "仅加载最近 500 条待审提议"}
    </p>)}
    {loading && <p className="flex items-center gap-2 text-2xs text-muted"><Spinner />正在读取提议…</p>}
    {!loading && !groups.length && <p className="rounded-lg border border-dashed border-line p-5 text-center text-[13px] text-muted">{partial ? "当前可用来源暂无提议" : "没有待审阅的提议"}</p>}
    <div className="divide-y divide-line">{groups.map((group,i) => <PersonaSection key={group.key} group={group} labels={labels}
      initial={focus ? group.ids.includes(focus.personaId) && group.rows.some(r => r.source.conn.key === focus.device) : i === 0} changed={changed}/>)}</div>
  </section>;
}

function PersonaSection({group,labels,initial,changed}: {group:Group;labels:Map<DeviceConn,string>;initial:boolean;changed:Change}) {
  const [override,setOpen] = useState<boolean>(); const open = override ?? initial;
  const id = useId();
  const [limit,setLimit] = useState(20);
  const pending = group.rows.filter(r => r.p.status === "open"), settled = group.rows.filter(r => r.p.status !== "open");
  const names = group.ids.map(pid => group.rows.flatMap(r => {
    const agent = resolveHistoryAgent(r.source.agents ?? [],pid);
    return agent ? [{agent,conn:r.source.conn}] : [];
  })[0]);
  const name = group.ids.length ? group.ids.map((pid,i) => names[i]?.agent.name || pid).join("、") : "未归属人格";
  const first = names[0];
  return <section className="py-1.5" aria-labelledby={id+"-title"}>
    <h2><button id={id+"-title"} type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}
      className="flex min-h-12 w-full items-center gap-2 rounded-lg px-1.5 text-left text-sm hover:bg-hover">
      <ChevronRight aria-hidden size={15} className={cx("shrink-0 text-faint",open && "rotate-90")}/>
      {group.ids.length > 1 ? <Users size={19} aria-hidden className="shrink-0 text-muted"/> : <Avatar size={24} name={name} device={first?.conn.key} image={first?.agent.avatar}/>}
      <span className="min-w-0 flex-1 break-words">{name}{group.ids.length > 1 && <span className="ml-2 text-2xs font-normal text-muted">共同来源</span>}</span>
      <span className="shrink-0 text-2xs font-normal tabular-nums text-muted">{pending.length} 条待审</span>
    </button></h2>
    <div id={id} hidden={!open} className="ml-3.5 border-l border-line pl-2.5 sm:ml-5 sm:pl-4">
      <ul className="divide-y divide-line">{pending.slice(0,limit).map(row => <ReviewLine key={row.key} row={row} label={labels.get(row.source.conn)!} changed={changed}/>)}</ul>
      {pending.length > limit && <button className="btn-ghost" onClick={() => setLimit(limit+20)}>再显示 20 条</button>}
      {!!settled.length && <History rows={settled} labels={labels} changed={changed}/>}
      <GroupActions group={group} labels={labels} changed={changed}/>
    </div>
  </section>;
}

function ReviewLine({row,label,changed}: {row:Row;label:string;changed:Change}) {
  const {p,source} = row; const conn = source.conn;
  const [open,setOpen] = useState(false), [visited,setVisited] = useState(false);
  const agent = resolveHistoryAgent(source.agents ?? [],p.persona_id);
  const Icon = icons[p.target];
  const props = {reload:source.data.load,onUpdate:(next:Proposal) => changed(row,next),onTextChanged:noChange};
  return <li data-review-row={row.key}>
    <details onToggle={e => {setOpen(e.currentTarget.open); if (e.currentTarget.open) setVisited(true);}}>
      <summary className="group flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md px-1 text-[13px] hover:bg-hover [&::-webkit-details-marker]:hidden">
        <ChevronRight size={13} aria-hidden className={cx("shrink-0 text-faint", open && "rotate-90")}/>
        <span title={TARGET_LABEL[p.target]}><Icon size={15} aria-hidden className="text-muted"/><span className="sr-only">{TARGET_LABEL[p.target]}：</span></span>
        <span className="min-w-0 flex-1 break-words">{p.title}</span>
        {(p.sensitive || needsManual(p)) && <span className="shrink-0 text-2xs text-warn">需确认</span>}
        <span title={"来源："+label} className="inline-flex shrink-0 text-faint"><DeviceIcon platform={conn.platform}/><span className="sr-only">来源：{label}</span></span>
      </summary>
      {visited && <div className="mb-3 ml-2 border-l border-line pl-2.5 sm:ml-4 sm:pl-4"><p className="mb-2 flex flex-wrap items-center gap-2 text-2xs text-muted">
        <span>{TARGET_LABEL[p.target]}</span><span>·</span><span>来源：{label}</span>{agent && <a className="ml-auto text-primary" href={href("agents",agentPath(agent.id,{tab:"learn"}),conn.key)}>打开员工</a>}
      </p><DeviceContext.Provider value={conn.key}><ul>
        {source.kind === "style" ? <ProposalCard p={p} activeVersion={agent ? activeVersion(agent) : ""} {...props}/> : <CompanyCard p={p} {...props}/>}
      </ul></DeviceContext.Provider></div>}
    </details>
  </li>;
}
function History({rows,labels,changed}: {rows:Row[];labels:Map<DeviceConn,string>;changed:Change}) {
  const [limit,setLimit] = useState(20);
  return <details className="my-1 text-[13px]"><summary className="min-h-9 cursor-pointer py-2 text-muted">已处理 · {rows.length}</summary>
    <ul className="ml-2 divide-y divide-line">{rows.slice(0,limit).map(row => <li key={row.key} className="py-1.5">
      <p className="ml-3 text-2xs text-muted">{TARGET_LABEL[row.p.target]} · {labels.get(row.source.conn)}</p>
      <DeviceContext.Provider value={row.source.conn.key}><ul><SettledRow p={row.p} reload={row.source.data.load} onUpdate={p => changed(row,p)} onTextChanged={noChange}/></ul></DeviceContext.Provider>
    </li>)}</ul>
    {rows.length > limit && <button className="btn-ghost" onClick={() => setLimit(limit+20)}>再显示 20 条</button>}
  </details>;
}

function GroupActions({group,labels,changed}: {group:Group;labels:Map<DeviceConn,string>;changed:Change}) {
  // 批准范围既不能放宽到同名员工的另一台设备，也不能混入同一公司的其他人格。
  const slices = useMemo(() => {
    const result = new Map<string,Row[]>();
    for (const r of group.rows) if (r.p.status === "open" && r.source.kind !== "skill") {
      const key = JSON.stringify([r.source.key,r.p.category]);
      const bucket = result.get(key) ?? []; bucket.push(r); result.set(key,bucket);
    }
    return [...result.values()];
  },[group.rows]);
  if (!slices.length) return null;
  return <details className="mb-2 text-2xs"><summary className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 text-muted hover:text-fg">
    <CheckCheck size={14} aria-hidden/>批量审阅</summary>
    <div className="ml-2 space-y-2 border-l border-line pl-3">{slices.map(rows => {
      const {source,p,key} = rows[0], conn = source.conn;
      const items = rows.map(r => r.p), agent = resolveHistoryAgent(source.agents ?? [],p.persona_id);
      const update = (next:Proposal) => {const row = rows.find(r => r.p.id === next.id); if (row) changed(row,next);};
      return <DeviceContext.Provider key={key} value={conn.key}><div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-muted">{labels.get(conn)} · {source.kind === "knowledge" ? "知识库" : p.category === "example" ? "黄金对比例子" : "规则与流程"}</span>
        {source.kind === "knowledge" ? <BulkButton target="wiki_fact" data={{...source.data,items,update}} onApplied={noChange}/>
          : <PersonaBulkButton pending={items} activeVersion={agent ? activeVersion(agent) : ""} truncated={!agent || source.data.truncated || !!source.data.error}
            reload={source.data.load} onUpdate={update} onTextChanged={noChange}/>}
      </div></DeviceContext.Provider>;
    })}</div>
  </details>;
}
