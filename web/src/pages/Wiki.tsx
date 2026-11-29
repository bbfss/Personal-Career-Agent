// 知识库页：左侧文档树 + 右侧 Markdown 阅读，顶部检索
import { useEffect, useMemo, useState } from "react";
import { BookOpen, ChevronLeft, ChevronRight, Folder, Search, X } from "lucide-react";
import { useClient, useDeviceKey, type DeviceKey, type WikiDoc, type WikiEntry, type WikiHit } from "../core";
import { cx, DeviceScopeSelect, Empty, errText, go, href, Markdown, Spinner, useDebounced, useMedia } from "../ui";
import { CompanyQueue, QueueEntry, useCompanyProposals } from "./Proposals";

const CAT_LABEL: Record<string, string> = { jobs: "岗位", general: "通用文档" };
export const catLabel = (c: string) => CAT_LABEL[c] ?? (c || "其他");

// 上次阅读的文档，按设备区分；存储不可用时退回空状态
const lastKey = (device: DeviceKey) => `wiki:last:${device}`;
function readLast(device: DeviceKey): string | null {
  try { return localStorage.getItem(lastKey(device)); } catch { return null; }
}
function writeLast(device: DeviceKey, path: string) {
  try { localStorage.setItem(lastKey(device), path); } catch { /* 忽略 */ }
}

type Tree = { name: string; path: string; dirs: Map<string, Tree>; docs: WikiEntry[] };
function buildTree(list: WikiEntry[]): Tree[] {
  const roots = new Map<string, Tree>();
  for (const e of list) {
    const cat = e.category || "other";
    if (!roots.has(cat)) roots.set(cat, { name: catLabel(cat), path: cat, dirs: new Map(), docs: [] });
    let node = roots.get(cat)!;
    const parts = e.path.split("/").slice(0, -1);
    // 第一层目录通常就是分类本身，跳过
    const rest = parts[0] === cat ? parts.slice(1) : parts;
    let acc = cat;
    for (const p of rest) {
      acc += `/${p}`;
      if (!node.dirs.has(p)) node.dirs.set(p, { name: p, path: acc, dirs: new Map(), docs: [] });
      node = node.dirs.get(p)!;
    }
    node.docs.push(e);
  }
  const order = ["general", "jobs"];
  return [...roots.values()].sort((a, b) => (order.indexOf(a.path) + 1 || 99) - (order.indexOf(b.path) + 1 || 99));
}

export default function Wiki({ routeId }: { routeId?: string }) {
  const device = useDeviceKey();
  const client = useClient();
  const [list, setList] = useState<WikiEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const dq = useDebounced(q.trim(), 300);
  const [hits, setHits] = useState<WikiHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const md = useMedia("(min-width: 768px)");

  const [reload, setReload] = useState(0);
  const load = () => setReload((n) => n + 1);
  useEffect(() => setList(null), [client]);
  useEffect(() => {
    let alive = true;
    setErr(null);
    client
      .wiki()
      .then((l) => alive && setList(l))
      .catch((e) => {
        if (!alive) return;
        setErr(errText(e));
        setList((l) => l ?? []);
      });
    return () => { alive = false; };
  }, [client, reload]);

  useEffect(() => {
    if (!dq) return setHits(null);
    let alive = true;
    setSearching(true);
    client
      .wikiSearch(dq)
      .then((r) => alive && setHits(r.ok ? r.result ?? [] : []))
      .catch(() => alive && setHits([]))
      .finally(() => alive && setSearching(false));
    return () => {
      alive = false;
    };
  }, [client, dq]);

  const tree = useMemo(() => buildTree((list ?? []).filter((item) => item.category !== "jobs")), [list]);
  const queue = useCompanyProposals("wiki_fact");
  const pending = routeId === "pending";
  // 只有一个分组时平铺，不显示分组名
  const flat = tree.length === 1;
  // 电脑进入时恢复上次阅读的文档（文档仍存在才恢复）；手机先看目录
  const lastDoc = useMemo(() => {
    const p = readLast(device);
    return p && list?.some((item) => item.path === p) ? p : undefined;
  }, [device, list]);
  const currentDoc = pending ? undefined : routeId ?? (md ? lastDoc : undefined);
  useEffect(() => { if (routeId && !pending) writeLast(device, routeId); }, [device, routeId, pending]);
  const currentTitle = list?.find((item) => item.path === currentDoc)?.title;
  const showTree = md || !routeId;

  return (
    <div className="flex h-full min-h-0">
      {showTree && (
        <aside aria-label="文档目录" className="flex min-h-0 w-full shrink-0 flex-col border-r border-line bg-panel md:w-72">
          <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-line pl-4 pr-2.5">
            <h1 className="mr-auto text-[15px] font-semibold">通用文档</h1>
            <DeviceScopeSelect page="wiki" />
            <a className="btn-ghost" href={href("jobs", undefined, device)}>岗位</a>
          </div>
          <div className="px-3 pb-2 pt-3">
            <label className="relative block">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
              <input className="input h-8 border-transparent bg-hover pl-8 pr-7 focus:bg-panel" type="search" name="wiki-search" placeholder="检索知识库" aria-label="检索知识库" value={q} onChange={(e) => setQ(e.target.value)} />
              {q && (
                <button className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-faint hover:text-fg" onClick={() => setQ("")} aria-label="清除检索">
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </label>
            <QueueEntry target="wiki_fact" open={queue.open} active={pending} />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
            {dq ? (
              searching && !hits ? (
                <div className="flex justify-center p-6 text-muted">
                  <Spinner />
                </div>
              ) : !hits?.length ? (
                <div className="p-4 text-center text-2xs text-faint">没有结果</div>
              ) : (
                <ul className="space-y-0.5">
                  {hits.map((h) => (
                    <li key={h.path}>
                      <a
                        href={href("wiki", h.path, device)}
                        aria-current={currentDoc === h.path ? "page" : undefined}
                        className={cx("block w-full rounded-lg px-3 py-2.5 text-left transition-colors", currentDoc === h.path ? "bg-select" : "hover:bg-hover")}
                      >
                        <div className="line-clamp-2 text-[13px] font-medium leading-5">{h.title}</div>
                        <div className="mt-1 line-clamp-2 text-[12px] leading-4 text-muted">{h.snippet}</div>
                      </a>
                    </li>
                  ))}
                </ul>
              )
            ) : list === null ? (
              <div className="flex justify-center p-6 text-muted">
                <Spinner />
              </div>
            ) : err && !list.length ? (
              <div className="p-4 text-center text-2xs text-danger">
                {err}
                <button className="btn-outline mt-2 w-full" onClick={load}>
                  重试
                </button>
              </div>
            ) : (
              tree.length === 0 ? (
                <Empty icon={<BookOpen className="h-6 w-6" />} title="还没有文档" />
              ) : (
                tree.map((t) => <TreeNode key={t.path} node={t} depth={0} active={currentDoc} device={device} defaultOpen flat={flat} />)
              )
            )}
          </div>
        </aside>
      )}
      {(md || routeId) && (
        <div className="min-h-0 min-w-0 flex-1 bg-panel">
          {pending ? <CompanyQueue target="wiki_fact" data={queue} onApplied={load} onBack={!md ? () => go("wiki", undefined, device) : undefined} />
            : currentDoc ? <DocView key={`${device}:${currentDoc}`} path={currentDoc} title={currentTitle} device={device} onBack={!md ? () => go("wiki", undefined, device) : undefined} /> : <Empty icon={<BookOpen className="h-8 w-8" />} title="选择一篇文档" />}
        </div>
      )}
    </div>
  );
}

function TreeNode({ node, depth, active, device, defaultOpen, flat }: { node: Tree; depth: number; active?: string; device: DeviceKey; defaultOpen?: boolean; flat?: boolean }) {
  const containsActive = !!active && (active.startsWith(`${node.path}/`) || node.docs.some((d) => d.path === active));
  const [open, setOpen] = useState(defaultOpen || containsActive);
  useEffect(() => {
    if (containsActive) setOpen(true);
  }, [containsActive]);
  const total = useMemo(() => {
    const count = (n: Tree): number => n.docs.length + [...n.dirs.values()].reduce((a, d) => a + count(d), 0);
    return count(node);
  }, [node]);
  const pad = 8 + depth * 14;
  return (
    <div>
      {!flat && <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={cx(
          "flex w-full items-center gap-1 rounded-md py-1.5 pr-2 text-left transition-colors hover:bg-hover [@media(pointer:coarse)]:min-h-11",
          depth === 0 ? "mt-2 text-[12px] font-medium text-faint" : "text-[13px] text-muted",
        )}
        style={{ paddingLeft: pad }}
      >
        <ChevronRight className={cx("h-3.5 w-3.5 shrink-0 transition-transform", open && "rotate-90")} />
        {depth > 0 && <Folder className="h-3.5 w-3.5 shrink-0" />}
        <span className="truncate">{node.name}</span>
        <span className="ml-auto text-[12px] font-normal tabular-nums text-faint">{total}</span>
      </button>}
      {(open || flat) && (
        <div>
          {[...node.dirs.values()].map((d) => (
            <TreeNode key={d.path} node={d} depth={flat ? depth : depth + 1} active={active} device={device} />
          ))}
          {node.docs.map((d) => (
            <a
              key={d.path}
              href={href("wiki", d.path, device)}
              aria-current={active === d.path ? "page" : undefined}
              className={cx(
                "block w-full rounded-lg py-2.5 pr-3 text-left text-[13px] leading-5 text-fg transition-colors [@media(pointer:coarse)]:min-h-11",
                active === d.path ? "bg-select font-medium" : "hover:bg-hover",
              )}
              style={{ paddingLeft: flat ? 12 : pad + 18 }}
              title={d.path}
            >
              <span className="line-clamp-2">{d.title}</span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

function DocView({ path, title, device, onBack }: { path: string; title?: string; device: DeviceKey; onBack?: () => void }) {
  const client = useClient();
  const [doc, setDoc] = useState<WikiDoc | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setDoc(null);
    setErr(null);
    client
      .wikiDoc(path)
      .then((d) => alive && setDoc(d))
      .catch((e) => alive && setErr(errText(e)));
    return () => {
      alive = false;
    };
  }, [client, path]);
  const metaPairs = Object.entries(doc?.meta ?? {}).filter(
    ([k, v]) => k !== "title" && k !== "updated" && k !== "id" && v !== null && v !== "" && !(Array.isArray(v) && !v.length) && typeof v !== "object",
  );
  const listPairs = Object.entries(doc?.meta ?? {}).filter(([, v]) => Array.isArray(v) && v.length);
  const heading = typeof doc?.meta.title === "string" ? doc.meta.title : title;
  const updated = typeof doc?.meta.updated === "string" && doc.meta.updated ? doc.meta.updated : null;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <nav aria-label="位置" className="flex h-[52px] shrink-0 items-center gap-1 border-b border-line px-2 text-[13px] md:px-6">
        {onBack
          ? <button className="btn-ghost h-9 shrink-0 px-1.5 text-muted" onClick={onBack}>
              <ChevronLeft className="h-4 w-4" aria-hidden />目录
            </button>
          : <span className="shrink-0 text-faint">通用文档</span>}
        <span aria-hidden className="shrink-0 text-faint">/</span>
        <span aria-current="page" className="min-w-0 truncate font-medium">{heading ?? path}</span>
      </nav>
      <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl px-5 pb-10 pt-7 sm:px-8">
        {err ? (
          <p className="text-[13px] text-danger">{err}</p>
        ) : !doc ? (
          <div className="flex justify-center py-12 text-muted">
            <Spinner />
          </div>
        ) : (
          <>
            {heading && <h1 className="text-[22px] font-semibold leading-8">{heading}</h1>}
            {updated && <p className="mt-1 text-[12px] text-faint">更新于 {updated}</p>}
            {(metaPairs.length > 0 || listPairs.length > 0) && (
              <details className="mt-2 text-muted">
                <summary className="cursor-pointer text-[12px] text-faint hover:text-muted">文档属性</summary>
                <div className="mt-2 flex flex-wrap gap-1.5">
                {metaPairs.map(([k, v]) => (
                  <span key={k} className="rounded-md border border-line px-2 py-0.5 text-2xs">
                    <span className="text-faint">{k}</span> <span className="text-fg">{String(v)}</span>
                  </span>
                ))}
                {listPairs.map(([k, v]) => (
                  <span key={k} className="rounded-md border border-line px-2 py-0.5 text-2xs">
                    <span className="text-faint">{k}</span> <span className="text-fg">{(v as unknown[]).join("、")}</span>
                  </span>
                ))}
                </div>
              </details>
            )}
            <Markdown text={doc.meta.title && doc.body.trimStart().startsWith(`# ${doc.meta.title}\n`) ? doc.body.trimStart().split("\n").slice(1).join("\n").trimStart() : doc.body} className="mt-5 text-[14px]" device={device} />
          </>
        )}
      </div>
      </div>
    </div>
  );
}
