// 骑手档案页：全部骑手表格 + 右侧档案；设置页
import { useMemo, useState } from "react";
import { ChevronRight, Search, Users } from "lucide-react";
import {
  DeviceContext, envApiBase, localBase, makeRef, probeHealth, refKey, saveApiBase, storedApiBase,
  useConnections, useContact, useDeviceAgents, useDeviceConn, useDeviceHealth, useDeviceKey, useMergedConvs,
  type AgentSummary, type DeviceKey,
} from "../core";
import { isMacOS, PALETTES, resolveTokens, setAppearance, setFontSmoothing, setPalette, toHex, useThemeState, type Appearance, type RoleSpec } from "../theme";
import { Avatar, ChannelTag, cx, DeviceBadge, Empty, errText, go, href, Modal, relTime, Spinner, StageBadge, Switch, useMedia } from "../ui";
import Profile from "./Profile";
import { ProgressMark } from "./Progress";

const STATUS_LABEL = { bot: "AI 接待", draft: "人机交互", human: "待人工", resolved: "已解决" } as const;

export default function Contacts({ routeId }: { routeId?: string; agents?: AgentSummary[] }) {
  const convs = useMergedConvs().convs;
  const routeDevice = useDeviceKey();
  const enabled = useConnections().filter((c) => c.enabled);
  const multi = enabled.length > 1 || routeDevice !== "local";
  const [q, setQ] = useState("");
  const [stage, setStage] = useState("");
  const [device, setDevice] = useState<DeviceKey | "all">("all");
  const docked = useMedia("(min-width: 768px)");

  const stages = useMemo(() => [...new Set((convs ?? []).map((c) => c.stage).filter(Boolean))], [convs]);
  const shown = useMemo(() => {
    const kw = q.trim();
    return (convs ?? []).filter((c) => (device === "all" || c.device === device) && (!stage || c.stage === stage) && (!kw || `${c.name} ${c.contact_id}`.includes(kw)));
  }, [convs, q, stage, device]);
  const detailKey = routeId ? refKey(makeRef(routeDevice, routeId)) : "";

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex flex-wrap items-center gap-2 border-b border-line bg-panel px-4 py-3 sm:px-6">
          <h1 className="mr-2 text-[16px] font-semibold">骑手档案</h1>
          <span className="text-2xs text-muted">{convs?.length ?? 0} 人</span>
          {multi && <select className="input ml-auto h-8 w-auto" value={device} onChange={(e) => setDevice(e.target.value)} aria-label="设备">
            <option value="all">全部设备</option>
            {enabled.map((c) => <option key={c.key} value={c.key}>{c.name}</option>)}
          </select>}
          <select className={cx("input h-8 w-auto", !multi && "ml-auto")} value={stage} onChange={(e) => setStage(e.target.value)} aria-label="招聘阶段">
            <option value="">全部阶段</option>
            {stages.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          <label className="relative block w-full sm:w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
            <input className="input pl-8" placeholder="搜索姓名、编号" aria-label="搜索骑手" name="rider-search" type="search" value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto bg-panel">
          {convs === null ? (
            <div className="flex h-40 items-center justify-center text-muted">
              <Spinner />
            </div>
          ) : shown.length === 0 ? (
            <Empty icon={<Users className="h-6 w-6" />} title="没有骑手" />
          ) : (
            <table className="w-full text-[13px]">
              <thead className="sticky top-0 z-10 bg-panel text-left text-2xs text-faint">
                <tr className="border-b border-line">
                  <th className="px-4 py-2 font-medium sm:px-6">姓名</th>
                  <th className="px-2 py-2 font-medium">阶段</th>
                  <th className="hidden px-2 py-2 font-medium md:table-cell">接待</th>
                  <th className="hidden px-2 py-2 font-medium sm:table-cell">渠道</th>
                  <th className="px-4 py-2 text-right font-medium sm:px-6">最近</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((c) => {
                  const selected = routeId === c.contact_id && routeDevice === c.device;
                  return <tr
                    key={c.refKey}
                    className={cx(
                      "relative border-b border-line/60 transition-colors",
                      selected ? "bg-select" : "hover:bg-hover",
                    )}
                  >
                    <td className="px-4 py-2.5 sm:px-6">
                      <a href={href("contacts", c.contact_id, c.device)} aria-current={selected ? "page" : undefined}
                        className="inline-flex max-w-full items-center gap-2.5 rounded font-medium after:absolute after:inset-0 hover:underline">
                        <Avatar name={c.name} size={28} />
                        <span className="min-w-0">
                          <span className="block truncate">{c.name}</span>
                          {multi && <DeviceBadge name={c.deviceName} platform={c.devicePlatform} offline={!c.deviceOnline} className="font-normal" />}
                        </span>
                      </a>
                    </td>
                    <td className="px-2 py-2.5">
                      <StageBadge stage={c.stage} />
                    </td>
                    <td className={cx("hidden px-2 py-2.5 text-2xs md:table-cell", c.status === "human" ? "text-danger" : c.status === "draft" ? "text-primary" : "text-muted")}>
                      {STATUS_LABEL[c.status]}
                    </td>
                    <td className="hidden px-2 py-2.5 sm:table-cell">
                      <ChannelTag channel={c.channel} />
                    </td>
                    <td className="px-4 py-2.5 text-right text-2xs text-faint sm:px-6">{relTime(c.updated_at)}</td>
                  </tr>;
                })}
              </tbody>
            </table>
          )}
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
