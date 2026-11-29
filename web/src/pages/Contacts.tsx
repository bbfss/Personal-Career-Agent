// 骑手档案页：全部骑手表格 + 右侧档案；设置页
import { useMemo, useState } from "react";
import { ChevronRight, Plus, Search, Users } from "lucide-react";
import {
  DeviceContext, envApiBase, localBase, makeRef, probeHealth, refKey, saveApiBase, storedApiBase,
  useAllAgents, useConnections, useContact, useDeviceAgents, useDeviceConn, useDeviceHealth, useDeviceKey, useMergedConvs,
  type AgentSummary, type DeviceKey, type ScopedAgent,
} from "../core";
import { isMacOS, PALETTES, resolveTokens, setAppearance, setFontSmoothing, setPalette, toHex, useThemeState, type Appearance, type RoleSpec } from "../theme";
import { Avatar, ChannelTag, cx, DeviceBadge, Empty, errText, go, href, Modal, relTime, Spinner, Switch, useMedia } from "../ui";
import { NewContactModal } from "./Inbox";
import Profile, { convStatus, Pill, resolveAgent, stageTone, type Tone } from "./Profile";
import { ProgressMark } from "./Progress";

// 仅用于排序阶段标签；数据里出现的其他阶段排在后面
const STAGE_ORDER = ["新线索", "沟通中", "已推荐岗位", "待面试", "已入职", "不合适", "流失"];
const stageRank = (s: string) => (STAGE_ORDER.indexOf(s) + 1) || 99;
const TONE_TEXT: Record<Tone, string> = { danger: "text-danger", warn: "text-warn", blue: "text-muted", ok: "text-muted", gray: "text-muted" };
// 表格列随列表宽度出现（右侧档案停靠时列表变窄）；类名须写全，Tailwind 才能扫描到
const COL_AGENT = "hidden [@container(min-width:720px)]:table-cell";
const COL_CHANNEL = "hidden [@container(min-width:880px)]:table-cell";

export default function Contacts({ routeId }: { routeId?: string; agents?: AgentSummary[] }) {
  const convs = useMergedConvs().convs;
  const allAgents = useAllAgents();
  const routeDevice = useDeviceKey();
  const connections = useConnections();
  const enabled = connections.filter((c) => c.enabled);
  const canCreate = enabled.some((c) => c.canOperate);
  const multi = enabled.length > 1 || routeDevice !== "local";
  const [q, setQ] = useState("");
  const [stage, setStage] = useState("");
  const [device, setDevice] = useState<DeviceKey | "all">("all");
  const [creating, setCreating] = useState(false);
  const docked = useMedia("(min-width: 768px)");

  const agentsByDevice = useMemo(() => {
    const m = new Map<DeviceKey, ScopedAgent[]>();
    for (const a of allAgents) m.set(a.device, [...(m.get(a.device) ?? []), a]);
    return m;
  }, [allAgents]);
  const showAgent = allAgents.length > 0;
  // 设备与关键词先过滤，阶段标签的数量基于这一层
  const scoped = useMemo(() => {
    const kw = q.trim();
    return (convs ?? []).filter((c) => (device === "all" || c.device === device) && (!kw || `${c.name} ${c.contact_id}`.includes(kw)));
  }, [convs, q, device]);
  const stages = useMemo(() => {
    const n = new Map<string, number>();
    for (const c of scoped) if (c.stage) n.set(c.stage, (n.get(c.stage) ?? 0) + 1);
    if (stage && !n.has(stage)) n.set(stage, 0);
    return [...n].sort((a, b) => stageRank(a[0]) - stageRank(b[0]));
  }, [scoped, stage]);
  const shown = useMemo(() => (stage ? scoped.filter((c) => c.stage === stage) : scoped), [scoped, stage]);
  const detailKey = routeId ? refKey(makeRef(routeDevice, routeId)) : "";

  const rows = shown.map((c) => ({
    c,
    selected: routeId === c.contact_id && routeDevice === c.device,
    link: href("contacts", c.contact_id, c.device),
    status: convStatus(c.status, c.open_handoff),
    owner: resolveAgent(agentsByDevice.get(c.device), c.agent_id),
  }));

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel">
        <header className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-2 border-b border-line px-4 py-2.5 sm:min-h-[52px] sm:flex-nowrap sm:px-5 sm:py-0">
          <h1 className="text-[15px] font-semibold">骑手档案</h1>
          <span className="text-[13px] tabular-nums text-faint">{convs?.length ?? 0} 人</span>
          <span className="flex-1" />
          {multi && <select className="input h-8 w-auto" value={device} onChange={(e) => setDevice(e.target.value)} aria-label="设备">
            <option value="all">全部设备</option>
            {enabled.map((c) => <option key={c.key} value={c.key}>{c.name}</option>)}
          </select>}
          <label className="relative order-last block w-full sm:order-none sm:w-64">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
            <input className="input h-8 border-transparent bg-hover pl-8 focus:bg-panel" placeholder="搜索姓名、编号" aria-label="搜索骑手" name="rider-search" type="search" value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
          {canCreate && <button className="btn-outline h-8 shrink-0" onClick={() => setCreating(true)}>
            <Plus className="h-4 w-4" aria-hidden />新建
          </button>}
        </header>
        {stages.length > 0 && <div role="group" aria-label="招聘阶段"
          className="flex shrink-0 gap-0.5 overflow-x-auto border-b border-line px-3 py-2 sm:px-4">
          {[["", "全部", scoped.length] as const, ...stages.map(([s, n]) => [s, s, n] as const)].map(([key, label, n]) => (
            <button key={key || "all"} type="button" aria-pressed={stage === key} onClick={() => setStage(key)}
              className="inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg aria-pressed:bg-select aria-pressed:font-medium aria-pressed:text-fg [@media(pointer:coarse)]:min-h-11">
              {label}
              {n > 0 && <span className="text-[12px] font-normal tabular-nums text-faint">{n}</span>}
            </button>
          ))}
        </div>}
        <div className="min-h-0 flex-1 overflow-y-auto [container-type:inline-size]">
          {convs === null ? (
            <div className="flex h-40 items-center justify-center text-muted">
              <Spinner />
            </div>
          ) : shown.length === 0 ? (
            <Empty icon={<Users className="h-6 w-6" />} title="没有骑手" />
          ) : (<>
            <table className="hidden w-full text-[13px] [@container(min-width:560px)]:table">
              <thead className="sticky top-0 z-10 bg-panel text-left text-[12px] text-faint">
                <tr className="h-9 border-b border-line">
                  <th className="pl-5 pr-2 font-normal">姓名</th>
                  <th className="px-2 font-normal">阶段</th>
                  <th className="px-2 font-normal">接待</th>
                  {showAgent && <th className={cx("px-2 font-normal", COL_AGENT)}>负责员工</th>}
                  <th className={cx("px-2 font-normal", COL_CHANNEL)}>渠道</th>
                  <th className="pl-2 pr-5 text-right font-normal">最近</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ c, selected, link, status, owner }) => <tr
                  key={c.refKey}
                  className={cx("relative h-[52px] border-b border-line transition-colors", selected ? "bg-select" : "hover:bg-hover")}
                >
                  <td className="max-w-0 pl-5 pr-2">
                    <a href={link} aria-current={selected ? "page" : undefined}
                      className="inline-flex max-w-full items-center gap-2.5 rounded font-medium outline-none after:absolute after:inset-0 focus-visible:after:rounded-sm focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-primary/60">
                      <Avatar name={c.name} size={30} />
                      <span className="min-w-0">
                        <span className="block truncate">{c.name}</span>
                        {multi && <DeviceBadge name={c.deviceName} platform={c.devicePlatform} offline={!c.deviceOnline} className="font-normal" />}
                      </span>
                    </a>
                  </td>
                  <td className="px-2">{c.stage && <Pill tone={stageTone(c.stage)}>{c.stage}</Pill>}</td>
                  <td className="px-2"><Pill tone={status.tone}>{status.label}</Pill></td>
                  {showAgent && <td className={cx("max-w-0 px-2", COL_AGENT)}>
                    {owner ? <span className="flex min-w-0 items-center gap-1.5">
                      <Avatar name={owner.name} image={owner.avatar} size={20} device={c.device} />
                      <span className="truncate">{owner.name}</span>
                    </span> : <span className="text-faint">未分配</span>}
                  </td>}
                  <td className={cx("px-2", COL_CHANNEL)}><ChannelTag channel={c.channel} /></td>
                  <td className="whitespace-nowrap pl-2 pr-5 text-right text-[12px] tabular-nums text-faint">{relTime(c.updated_at)}</td>
                </tr>)}
              </tbody>
            </table>
            <ul className="[@container(min-width:560px)]:hidden">
              {rows.map(({ c, selected, link, status }) => <li key={c.refKey}>
                <a href={link} aria-current={selected ? "page" : undefined}
                  className={cx("flex min-h-16 items-center gap-3 px-4 transition-colors", selected ? "bg-select" : "active:bg-hover")}>
                  <Avatar name={c.name} size={40} />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5 border-b border-line py-3">
                    <span className="flex items-baseline gap-2">
                      <span className="min-w-0 flex-1 truncate text-[15px] font-medium">{c.name}</span>
                      <span className="shrink-0 text-[12px] tabular-nums text-faint">{relTime(c.updated_at)}</span>
                    </span>
                    <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted">
                      {c.stage && <span className="shrink-0">{c.stage}</span>}
                      {c.stage && <span aria-hidden className="text-faint">·</span>}
                      <span className={cx("shrink-0", TONE_TEXT[status.tone])}>{status.label}</span>
                      {multi && <DeviceBadge name={c.deviceName} platform={c.devicePlatform} offline={!c.deviceOnline} className="ml-auto min-w-0" />}
                    </span>
                  </span>
                </a>
              </li>)}
            </ul>
          </>)}
        </div>
      </div>
      {routeId && <DeviceContext.Provider value={routeDevice}>
        {docked
          ? <aside aria-label="骑手档案详情" className="flex min-h-0 w-[min(360px,50%)] shrink-0 flex-col border-l border-line bg-panel">
              <ContactDetail key={detailKey} id={routeId} device={routeDevice} onClose={() => go("contacts")} />
            </aside>
          : <Modal open fullScreen title="骑手档案" onClose={() => go("contacts")}>
              <ContactDetail key={detailKey} id={routeId} device={routeDevice} />
            </Modal>}
      </DeviceContext.Provider>}
      {canCreate && <NewContactModal open={creating} onClose={() => setCreating(false)} />}
    </div>
  );
}

function ContactDetail({ id, device, onClose }: { id: string; device: DeviceKey; onClose?: () => void }) {
  const { contact, setContact, err, reload } = useContact(id, device);
  const { agents } = useDeviceAgents(device);
  if (err) return <div className="p-4 text-2xs text-danger">{err} <button className="btn-outline" onClick={reload}>重试</button></div>;
  return <Profile contact={contact} onChange={setContact} agents={agents} onClose={onClose} />;
}

// ---------------------------------------------------------------- 设置

function ServerAddress() {
  const [v, setV] = useState(storedApiBase);
  const [state, setState] = useState<{ busy?: boolean; ok?: string; err?: string }>({});
  const effective = localBase() || "同源";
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
      <div>
        <label className="block">
          <span className="sr-only">服务器地址</span>
          <input
            className="input font-mono"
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
            onKeyDown={(e) => e.key === "Enter" && test()}
          />
        </label>
        <div className="mt-2 text-2xs text-muted">
          当前：<span className="font-mono">{effective}</span>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button className="btn-outline" onClick={test} disabled={state.busy}>
            {state.busy && <Spinner className="h-3.5 w-3.5" />}
            测试连接
          </button>
          <button className="btn-primary" onClick={save} disabled={!dirty}>
            保存并重新加载
          </button>
          {state.ok && <span className="text-2xs text-ok" role="status">{state.ok}</span>}
          {state.err && (
            <span className="text-2xs text-danger" role="alert">
              {state.err}
            </span>
          )}
        </div>
      </div>
    </section>
  );
}

const MODES: { k: Appearance; label: string }[] = [
  { k: "light", label: "浅色" }, { k: "dark", label: "深色" }, { k: "system", label: "跟随系统" },
];

function AppearanceSettings() {
  const { appearance, palette, fontSmoothing } = useThemeState();
  const systemDark = useMedia("(prefers-color-scheme: dark)");
  const dark = appearance === "dark" || (appearance === "system" && systemDark);
  return (
    <section>
      <h2>外观</h2>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span id="appearance-mode" className="text-[13px]">模式</span>
        <div role="radiogroup" aria-labelledby="appearance-mode" className="seg">
          {MODES.map(({ k, label }) => <button key={k} type="button" role="radio" aria-checked={appearance === k}
            className={cx("seg-item h-7 px-3 text-[13px]", appearance === k && "seg-on")} onClick={() => setAppearance(k)}>{label}</button>)}
        </div>
      </div>
      {isMacOS() && (
        <div className="flex items-center justify-between gap-3">
          <span className="text-[13px]">字体平滑</span>
          <Switch checked={fontSmoothing} onChange={setFontSmoothing} label="字体平滑" />
        </div>
      )}
      <fieldset className="flex flex-col gap-3">
        <legend className="mb-3 text-[13px]">配色</legend>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {PALETTES.map((p) => {
            const t = resolveTokens(p, dark);
            const c = (k: keyof RoleSpec) => toHex(t[k]);
            const on = palette === p.id;
            return <label key={p.id} className={cx("palette-option", on && "palette-option-on")}>
              <input type="radio" name="palette" value={p.id} checked={on} onChange={() => setPalette(p.id)} className="sr-only" />
              <span aria-hidden className="palette-preview" style={{ background: c("panel"), borderColor: c("line") }}>
                <span className="w-[32%] border-r" style={{ background: c("sidebar"), borderColor: c("sidebar-border") }}>
                  <span className="mx-1.5 mt-2 block h-2 rounded-sm" style={{ background: c("sidebar-active"), boxShadow: `0 0 0 0.5px ${c("sidebar-border")}` }} />
                  <span className="mx-1.5 mt-1.5 block h-1 w-2/3 rounded-sm" style={{ background: c("sidebar-muted"), opacity: .45 }} />
                </span>
                <span className="flex flex-1 flex-col gap-1.5 p-2">
                  <span className="h-1.5 w-3/4 rounded-sm" style={{ background: c("fg"), opacity: .82 }} />
                  <span className="h-2.5 w-4/5 rounded" style={{ background: c("bubble") }} />
                  <span className="mt-auto h-2.5 w-7 self-end rounded-[3px]" style={{ background: c("primary") }} />
                </span>
              </span>
              <span className="text-[13px]">{p.name}</span>
            </label>;
          })}
        </div>
      </fieldset>
    </section>
  );
}

export function Settings() {
  const { health, reachable } = useDeviceHealth("local");
  const conn = useDeviceConn("local")?.connState ?? "connecting";
  const enabled = useConnections().filter((c) => c.enabled);
  const online = enabled.filter((c) => c.status.phase === "online").length;
  const rows: [string, boolean | null, string][] = [
    ["后端", reachable, reachable ? "已连接" : reachable === false ? "无法连接" : "检测中"],
    ["实时推送", conn === "open", conn === "open" ? "已连接" : conn === "down" ? "已断开，重连中" : "连接中"],
    ["LLM", health?.llm ?? null, health ? (health.llm ? "已配置" : "未配置") : "—"],
    ["高德地图", health?.amap ?? null, health ? (health.amap ? "已配置" : "未配置") : "—"],
  ];
  return (
    <div className="h-full overflow-y-auto bg-panel">
      <div className="page-content settings-form">
        <header className="page-heading mb-0"><h1>通用</h1></header>
        <ServerAddress />
        <AppearanceSettings />
        <section className="md:hidden">
          <h2>开发进度</h2>
          <a href={href("progress")} className="row-link -mt-1 text-[13px]">
            <ProgressMark />
            <span className="flex-1">更新记录与开发预告</span>
            <ChevronRight aria-hidden className="h-4 w-4 text-faint" />
          </a>
        </section>
        <section>
          <h2>健康状态</h2>
          <dl className="divide-y divide-line">
            {rows.map(([name, on, text]) => <div key={name} className="flex items-center justify-between gap-3 py-2.5 text-[13px]">
              <dt>{name}</dt>
              <dd className="flex items-center gap-2 text-muted">
                <span className={cx("h-1.5 w-1.5 rounded-full", on ? "bg-ok" : name === "后端" && on === false ? "bg-danger" : "bg-faint")} />
                {text}
              </dd>
            </div>)}
            {health?.workspace && <div className="flex justify-between gap-3 py-2.5 text-[13px]">
              <dt className="shrink-0">工作区</dt>
              <dd className="break-all text-right font-mono text-2xs text-muted">{health.workspace}</dd>
            </div>}
          </dl>
          {enabled.length > 1 && <a href={href("environments")} className="row-link mt-1 text-[13px]">
            <span className="flex-1">已连接 <span className="tabular-nums">{online}/{enabled.length}</span> 台环境</span>
            <ChevronRight aria-hidden className="h-4 w-4 text-faint" />
          </a>}
        </section>
      </div>
    </div>
  );
}
