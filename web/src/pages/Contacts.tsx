// 骑手档案页：全部骑手表格 + 右侧档案；设置页
import { useEffect, useMemo, useState } from "react";
import { Search, Users } from "lucide-react";
import { apiBase, envApiBase, onConn, probeHealth, saveApiBase, storedApiBase, useContact, type ConnState } from "../core";
import { useConvStore, useHealth } from "../core";
import { setTheme, useTheme, type Theme } from "../theme";
import { Avatar, ChannelTag, cx, Empty, errText, go, href, Modal, relTime, Spinner, StageBadge, useMedia } from "../ui";
import Profile from "./Profile";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

const STATUS_LABEL = { bot: "AI 接待", human: "待人工", resolved: "已解决" } as const;
const ALL_STAGES = "__all__";

export default function Contacts({ routeId }: { routeId?: string }) {
  const convs = useConvStore((s) => s.convs);
  const [q, setQ] = useState("");
  const [stage, setStage] = useState("");
  const lg = useMedia("(min-width: 1024px)");

  const stages = useMemo(() => [...new Set((convs ?? []).map((c) => c.stage).filter(Boolean))], [convs]);
  const shown = useMemo(() => {
    const kw = q.trim();
    return (convs ?? []).filter((c) => (!stage || c.stage === stage) && (!kw || `${c.name} ${c.contact_id}`.includes(kw)));
  }, [convs, q, stage]);

  return (
    <div className="flex h-full min-h-0 bg-background">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex flex-wrap items-center gap-3 border-b border-border bg-background px-5 py-3.5 sm:px-6">
          <div className="flex items-center gap-2">
            <h1 className="text-[18px] font-semibold tracking-tight text-foreground sm:text-[20px]">骑手档案</h1>
            <Badge variant="secondary" className="tabular-nums">
              {convs?.length ?? 0} 人
            </Badge>
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-2.5">
            <div className="w-36">
              <Select value={stage || ALL_STAGES} onValueChange={(v) => setStage(v === ALL_STAGES ? "" : v)}>
                <SelectTrigger aria-label="招聘阶段">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value={ALL_STAGES}>全部阶段</SelectItem>
                    {stages.map((s) => (
                      <SelectItem key={s} value={s}>
                        {s}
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
                placeholder="搜索姓名、编号…"
                aria-label="搜索骑手"
                name="rider-search"
                type="search"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </label>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto bg-background">
          {convs === null ? (
            <div className="flex h-44 items-center justify-center text-muted-foreground">
              <Spinner />
            </div>
          ) : shown.length === 0 ? (
            <Empty icon={<Users className="size-7" />} title="没有骑手" />
          ) : (
            <table className="w-full text-[14px]">
              <thead className="sticky top-0 z-10 bg-background text-left text-[12.5px] text-muted-foreground">
                <tr className="border-b border-border">
                  <th className="px-5 py-3 font-medium sm:px-6">姓名</th>
                  <th className="px-3 py-3 font-medium">阶段</th>
                  <th className="hidden px-3 py-3 font-medium md:table-cell">接待</th>
                  <th className="hidden px-3 py-3 font-medium sm:table-cell">渠道</th>
                  <th className="px-5 py-3 text-right font-medium sm:px-6">最近</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((c) => (
                  <tr
                    key={c.contact_id}
                    className={cx(
                      "relative border-b border-border/70 transition-colors",
                      routeId === c.contact_id ? "bg-muted/85" : "hover:bg-muted/45",
                    )}
                  >
                    <td className="px-5 py-3.5 sm:px-6">
                      <a
                        href={href("contacts", c.contact_id)}
                        aria-current={routeId === c.contact_id ? "page" : undefined}
                        className="inline-flex max-w-full items-center gap-3 rounded font-medium text-foreground after:absolute after:inset-0 hover:text-primary-text"
                      >
                        <Avatar name={c.name} size={34} />
                        <span className="truncate">{c.name}</span>
                      </a>
                    </td>
                    <td className="px-3 py-3.5">
                      <StageBadge stage={c.stage} />
                    </td>
                    <td
                      className={cx(
                        "hidden px-3 py-3.5 text-[13px] md:table-cell",
                        c.status === "human" ? "font-medium text-destructive-text" : "text-muted-foreground",
                      )}
                    >
                      {STATUS_LABEL[c.status]}
                    </td>
                    <td className="hidden px-3 py-3.5 sm:table-cell">
                      <ChannelTag channel={c.channel} />
                    </td>
                    <td className="px-5 py-3.5 text-right text-[13px] tabular-nums text-faint sm:px-6">
                      {relTime(c.updated_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {routeId &&
        (lg ? (
          <aside aria-label="骑手档案详情" className="flex min-h-0 w-[352px] shrink-0 flex-col border-l border-border bg-background">
            <ContactDetail key={routeId} id={routeId} onClose={() => go("contacts")} />
          </aside>
        ) : (
          <Modal open title="骑手档案" onClose={() => go("contacts")} width={440}>
            <div className="-m-5 flex h-[68dvh] min-h-0 flex-col">
              <ContactDetail key={routeId} id={routeId} />
            </div>
          </Modal>
        ))}
    </div>
  );
}

function ContactDetail({ id, onClose }: { id: string; onClose?: () => void }) {
  const { contact, setContact, err, reload } = useContact(id);
  if (err) {
    return (
      <div className="flex items-center gap-2 p-5 text-[13.5px] text-destructive-text">
        <span>{err}</span>
        <Button variant="outline" size="sm" onClick={reload}>
          重试
        </Button>
      </div>
    );
  }
  return <Profile contact={contact} onChange={setContact} onClose={onClose} />;
}

// ---------------------------------------------------------------- 设置

function ServerAddress() {
  const [v, setV] = useState(storedApiBase);
  const [state, setState] = useState<{ busy?: boolean; ok?: string; err?: string }>({});
  const effective = apiBase() || "同源";
  const test = async () => {
    setState({ busy: true });
    try {
      const h = await probeHealth(v || envApiBase());
      setState({ ok: `已连接 · LLM ${h.llm ? "已配置" : "未配置"} · 高德 ${h.amap ? "已配置" : "未配置"}` });
    } catch (e) {
      setState({ err: errText(e) });
    }
  };
  const dirty = v.trim().replace(/\/+$/, "") !== storedApiBase();
  const save = () => {
    saveApiBase(v);
    location.reload();
  };
  return (
    <section>
      <h2>服务器地址</h2>
      <div className="flex flex-col gap-3">
        <label className="block">
          <span className="sr-only">服务器地址</span>
          <Input
            className="h-10 font-mono"
            inputMode="url"
            type="url"
            name="api-base"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder={envApiBase() || "留空表示与页面同源"}
            value={v}
            onChange={(e) => {
              setV(e.target.value);
              setState({});
            }}
            onKeyDown={(e) => e.key === "Enter" && void test()}
          />
        </label>
        <div className="text-[13px] text-muted-foreground">
          当前：<span className="font-mono text-foreground">{effective}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2.5 pt-1">
          <Button variant="secondary" onClick={test} disabled={state.busy}>
            {state.busy && <Spinner className="size-3.5" />}
            测试连接
          </Button>
          <Button variant="default" onClick={save} disabled={!dirty}>
            保存并重新加载
          </Button>
          {state.ok && (
            <span className="text-[13px] text-success-text" role="status">
              {state.ok}
            </span>
          )}
          {state.err && (
            <span className="text-[13px] text-destructive-text" role="alert">
              {state.err}
            </span>
          )}
        </div>
      </div>
    </section>
  );
}

export function Settings() {
  const theme = useTheme();
  const { health, reachable } = useHealth();
  const [conn, setConn] = useState<ConnState>("connecting");
  useEffect(() => onConn(setConn), []);
  const rows: [string, boolean | null, string][] = [
    ["后端", reachable, reachable ? "已连接" : reachable === false ? "无法连接" : "检测中"],
    ["实时推送", conn === "open", conn === "open" ? "已连接" : conn === "down" ? "已断开，重连中" : "连接中"],
    ["LLM", health?.llm ?? null, health ? (health.llm ? "已配置" : "未配置") : "—"],
    ["高德地图", health?.amap ?? null, health ? (health.amap ? "已配置" : "未配置") : "—"],
  ];
  const themes: { k: Theme; label: string }[] = [
    { k: "light", label: "浅色" },
    { k: "dark", label: "深色" },
    { k: "system", label: "跟随系统" },
  ];
  return (
    <div className="h-full overflow-y-auto bg-background">
      <div className="page-content settings-form">
        <header className="page-heading mb-0">
          <h1>通用</h1>
        </header>
        <ServerAddress />
        <section>
          <h2>外观主题</h2>
          <Tabs value={theme} onValueChange={(v) => setTheme(v as Theme)} className="w-full max-w-xs">
            <TabsList aria-label="选择主题">
              {themes.map(({ k, label }) => (
                <TabsTrigger key={k} value={k}>
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </section>
        <section>
          <h2>健康状态</h2>
          <dl className="divide-y divide-border">
            {rows.map(([name, on, text]) => (
              <div key={name} className="flex items-center justify-between gap-3 py-3 text-[14px]">
                <dt className="text-foreground">{name}</dt>
                <dd className="flex items-center gap-2 text-muted-foreground">
                  <span
                    className={cx(
                      "size-2 rounded-full",
                      on ? "bg-success" : name === "后端" && on === false ? "bg-destructive" : "bg-faint",
                    )}
                  />
                  {text}
                </dd>
              </div>
            ))}
            {health?.workspace && (
              <div className="flex justify-between gap-3 py-3 text-[14px]">
                <dt className="shrink-0 text-foreground">工作区</dt>
                <dd className="break-all text-right font-mono text-[13px] text-muted-foreground">{health.workspace}</dd>
              </div>
            )}
          </dl>
        </section>
      </div>
    </div>
  );
}
