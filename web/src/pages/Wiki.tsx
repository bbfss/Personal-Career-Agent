// 知识库页：左侧文档树 + 右侧 Markdown 阅读，顶部检索
import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, BookOpen, ChevronRight, FileText, Folder, Search, X } from "lucide-react";
import { api, type WikiDoc, type WikiEntry, type WikiHit } from "../core";
import { cx, Empty, errText, go, href, Markdown, Spinner, useDebounced, useMedia } from "../ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const CAT_LABEL: Record<string, string> = { jobs: "岗位", general: "通用文档" };
export const catLabel = (c: string) => CAT_LABEL[c] ?? (c || "其他");

type Tree = { name: string; path: string; dirs: Map<string, Tree>; docs: WikiEntry[] };
function buildTree(list: WikiEntry[]): Tree[] {
  const roots = new Map<string, Tree>();
  for (const e of list) {
    const cat = e.category || "other";
    if (!roots.has(cat)) roots.set(cat, { name: catLabel(cat), path: cat, dirs: new Map(), docs: [] });
    let node = roots.get(cat)!;
    const parts = e.path.split("/").slice(0, -1);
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
  const [list, setList] = useState<WikiEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const dq = useDebounced(q.trim(), 300);
  const [hits, setHits] = useState<WikiHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const md = useMedia("(min-width: 768px)");

  const load = () => {
    setErr(null);
    api
      .wiki()
      .then(setList)
      .catch((e) => {
        setErr(errText(e));
        setList((l) => l ?? []);
      });
  };
  useEffect(load, []);

  useEffect(() => {
    if (!dq) return setHits(null);
    let alive = true;
    setSearching(true);
    api
      .wikiSearch(dq)
      .then((r) => alive && setHits(r.ok ? r.result ?? [] : []))
      .catch(() => alive && setHits([]))
      .finally(() => alive && setSearching(false));
    return () => {
      alive = false;
    };
  }, [dq]);

  const tree = useMemo(() => buildTree((list ?? []).filter((item) => item.category !== "jobs")), [list]);
  const defaultDoc = list?.find((item) => item.category === "general")?.path;
  const currentDoc = routeId ?? (md ? defaultDoc : undefined);
  const showTree = md || !routeId;

  return (
    <div className="flex h-full min-h-0 bg-background">
      {showTree && (
        <aside aria-label="文档目录" className="flex min-h-0 w-full shrink-0 flex-col border-r border-border bg-background md:w-[296px]">
          <div className="flex flex-col gap-3 px-4 pb-3.5 pt-4">
            <div className="flex items-center justify-between">
              <h1 className="text-[18px] font-semibold tracking-tight text-foreground">通用文档</h1>
              <Button variant="ghost" size="sm" asChild>
                <a href={href("jobs")}>岗位</a>
              </Button>
            </div>
            <label className="relative block">
              <Search className="search-icon" />
              <Input
                className="bg-muted/40 pl-9 pr-8"
                type="search"
                name="wiki-search"
                placeholder="检索知识库…"
                aria-label="检索知识库"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
              {q && (
                <button
                  type="button"
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-faint hover:text-foreground"
                  onClick={() => setQ("")}
                  aria-label="清除检索"
                >
                  <X className="size-3.5" />
                </button>
              )}
            </label>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-4">
            {dq ? (
              searching && !hits ? (
                <div className="flex justify-center p-6 text-muted-foreground">
                  <Spinner />
                </div>
              ) : !hits?.length ? (
                <div className="p-4 text-center text-[13px] text-faint">没有结果</div>
              ) : (
                <ul className="flex flex-col gap-1">
                  {hits.map((h) => (
                    <li key={h.path}>
                      <a
                        href={href("wiki", h.path)}
                        aria-current={currentDoc === h.path ? "page" : undefined}
                        className={cx(
                          "block w-full rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-muted/60",
                          currentDoc === h.path && "bg-sidebar-accent",
                        )}
                      >
                        <div className="truncate text-[14px] font-medium text-foreground">{h.title}</div>
                        <div className="mt-0.5 line-clamp-2 text-[12.5px] text-muted-foreground">{h.snippet}</div>
                      </a>
                    </li>
                  ))}
                </ul>
              )
            ) : list === null ? (
              <div className="flex justify-center p-6 text-muted-foreground">
                <Spinner />
              </div>
            ) : err && !list.length ? (
              <div className="flex flex-col items-center gap-2 p-4 text-center text-[13px] text-destructive-text">
                <span>{err}</span>
                <Button variant="outline" size="sm" onClick={load}>
                  重试
                </Button>
              </div>
            ) : (
              tree.map((t) => (
                <TreeNode key={t.path} node={t} depth={0} active={currentDoc} defaultOpen flat={tree.length === 1 && t.path === "general"} />
              ))
            )}
          </div>
        </aside>
      )}
      {(md || routeId) && (
        <div className="min-h-0 min-w-0 flex-1 bg-background">
          {currentDoc ? (
            <DocView key={currentDoc} path={currentDoc} onBack={!md ? () => go("wiki") : undefined} />
          ) : (
            <Empty icon={<BookOpen className="size-8" />} title="选择一篇文档" />
          )}
        </div>
      )}
    </div>
  );
}

function TreeNode({
  node,
  depth,
  active,
  defaultOpen,
  flat,
}: {
  node: Tree;
  depth: number;
  active?: string;
  defaultOpen?: boolean;
  flat?: boolean;
}) {
  const containsActive = !!active && (active.startsWith(`${node.path}/`) || node.docs.some((d) => d.path === active));
  const [open, setOpen] = useState(defaultOpen || containsActive);
  useEffect(() => {
    if (containsActive) setOpen(true);
  }, [containsActive]);
  const total = useMemo(() => {
    const count = (n: Tree): number => n.docs.length + [...n.dirs.values()].reduce((a, d) => a + count(d), 0);
    return count(node);
  }, [node]);
  const pad = 10 + depth * 14;
  return (
    <div className="flex flex-col gap-0.5">
      {!flat && (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className={cx(
            "flex min-h-9 w-full items-center gap-1.5 rounded-lg py-1.5 pr-2.5 text-left transition-colors hover:bg-muted/60",
            depth === 0 ? "mt-2 text-[12.5px] font-semibold text-faint" : "text-[14px] text-muted-foreground",
          )}
          style={{ paddingLeft: pad }}
        >
          <ChevronRight className={cx("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
          {depth > 0 && <Folder className="size-4 shrink-0" strokeWidth={1.75} />}
          <span className="truncate">{node.name}</span>
          <span className="ml-auto text-[12px] font-normal tabular-nums text-faint">{total}</span>
        </button>
      )}
      {(open || flat) && (
        <div className="flex flex-col gap-0.5">
          {[...node.dirs.values()].map((d) => (
            <TreeNode key={d.path} node={d} depth={flat ? depth : depth + 1} active={active} />
          ))}
          {node.docs.map((d) => (
            <a
              key={d.path}
              href={href("wiki", d.path)}
              aria-current={active === d.path ? "page" : undefined}
              className={cx(
                "flex min-h-9 w-full items-center gap-2 rounded-lg py-2 pr-3 text-left text-[14px] transition-colors",
                active === d.path
                  ? "bg-sidebar-accent font-medium text-primary-text"
                  : "text-foreground hover:bg-muted/60",
              )}
              style={{ paddingLeft: flat ? pad : pad + 18 }}
              title={d.path}
            >
              <FileText
                className={cx("size-4 shrink-0", active === d.path ? "text-primary-text" : "text-muted-foreground")}
                strokeWidth={1.75}
              />
              <span className="truncate">{d.title}</span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

function DocView({ path, onBack }: { path: string; onBack?: () => void }) {
  const [doc, setDoc] = useState<WikiDoc | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setDoc(null);
    setErr(null);
    api
      .wikiDoc(path)
      .then((d) => alive && setDoc(d))
      .catch((e) => alive && setErr(errText(e)));
    return () => {
      alive = false;
    };
  }, [path]);

  const metaPairs = Object.entries(doc?.meta ?? {}).filter(
    ([k, v]) => k !== "title" && v !== null && v !== "" && !(Array.isArray(v) && !v.length) && typeof v !== "object",
  );
  const listPairs = Object.entries(doc?.meta ?? {}).filter(([, v]) => Array.isArray(v) && v.length);

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-3xl px-5 py-7 sm:px-8">
        {onBack && (
          <Button variant="ghost" size="sm" className="-ml-2 mb-3" onClick={onBack}>
            <ArrowLeft strokeWidth={1.75} />
            目录
          </Button>
        )}

        {err ? (
          <p className="text-[14px] text-destructive-text">{err}</p>
        ) : !doc ? (
          <div className="flex justify-center py-12 text-muted-foreground">
            <Spinner />
          </div>
        ) : (
          <>
            {typeof doc.meta.title === "string" && (
              <h1 className="mb-4 text-[22px] font-semibold tracking-tight text-foreground">{doc.meta.title}</h1>
            )}
            {(metaPairs.length > 0 || listPairs.length > 0) && (
              <details className="mb-5 text-muted-foreground">
                <summary className="cursor-pointer text-[13.5px]">文档属性</summary>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  {metaPairs.map(([k, v]) => (
                    <Badge key={k} variant="outline" className="gap-1.5 font-normal">
                      <span className="text-faint">{k}</span>
                      <span className="text-foreground">{String(v)}</span>
                    </Badge>
                  ))}
                  {listPairs.map(([k, v]) => (
                    <Badge key={k} variant="outline" className="gap-1.5 font-normal">
                      <span className="text-faint">{k}</span>
                      <span className="text-foreground">{(v as unknown[]).join("、")}</span>
                    </Badge>
                  ))}
                </div>
              </details>
            )}
            <Markdown
              text={
                doc.meta.title && doc.body.trimStart().startsWith(`# ${doc.meta.title}\n`)
                  ? doc.body.trimStart().split("\n").slice(1).join("\n").trimStart()
                  : doc.body
              }
              className="text-[14.5px]"
            />
          </>
        )}
      </div>
    </div>
  );
}
