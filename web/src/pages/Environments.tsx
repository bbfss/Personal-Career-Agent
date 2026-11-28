// 设置 › 环境 / 共享与访问。布局与交互参照 T3 Code（MIT）的 ConnectionsSettings、EnvironmentRow、
// AuthorizedClientsSettings：分组卡片 + 设备行；「环境」管这台客户端连哪些设备，「共享与访问」管谁能连本机。
import { Check, Copy, Ellipsis, Laptop, Link2, MessagesSquare, Monitor, Plus, RefreshCw, Server, SlidersHorizontal, Trash2 } from "lucide-react";
import qrcode from "qrcode-generator";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  addDevice, ApiError, DeviceError, forgetDevice, pairingLink, parsePairing, platform, retryDevice, setDeviceEnabled, setDeviceFilter,
  useClient, useDeviceConn, useDevices, watchDevices,
  type AuthSession, type DeviceConn, type DeviceKey, type DeviceStatus, type NetworkAccess, type PairingCode, type RouteKind, type SavedDevice,
} from "../core";
import { cx, DeviceScopeSelect, go, Modal, Popover, ReadOnlyBadge, Spinner, Switch, toast, useMedia } from "../ui";

// ---------------------------------------------------------------- 布局原件（对应 T3 settingsLayout / SettingsGroup）

function SettingsSection({ title, titleAction, headerAction, children }: {
  title: string; titleAction?: ReactNode; headerAction?: ReactNode; children: ReactNode;
}) {
  return (
    <section className="space-y-2.5">
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="text-base font-semibold text-fg">{title}</h2>
          {titleAction}
        </div>
        {headerAction}
      </div>
      <div className="overflow-visible rounded-xl border border-line/60 bg-panel shadow-[0_1px_2px_rgb(0_0_0/0.04)] [&>*+*]:border-t [&>*+*]:border-line/50">
        {children}
      </div>
    </section>
  );
}

function SettingsRow({ title, description, control, children }: {
  title: ReactNode; description?: ReactNode; control?: ReactNode; children?: ReactNode;
}) {
  return (
    <div className="px-3 py-3 sm:px-4">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-fg">{title}</p>
          {description && <div className="mt-0.5 text-2xs text-muted">{description}</div>}
        </div>
        {control && <div className="flex shrink-0 items-center gap-2">{control}</div>}
      </div>
      {children}
    </div>
  );
}

function EnvironmentRow({ icon, label, subtitle, dimmed, children }: {
  icon: ReactNode; label: string; subtitle: ReactNode; dimmed?: boolean; children?: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 px-3 py-2.5 sm:px-4">
      {/* 只淡化身份信息，关闭的开关仍清晰可读 */}
      <span className={cx("text-muted [&>svg]:h-4 [&>svg]:w-4", dimmed && "opacity-60")}>{icon}</span>
      <div className={cx("min-w-0", dimmed && "opacity-60")}>
        <p className="truncate text-sm font-medium text-fg">{label}</p>
        <div className="truncate text-2xs text-muted">{subtitle}</div>
      </div>
      <div className="flex shrink-0 items-center gap-1">{children}</div>
    </div>
  );
}

function Page({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="h-full overflow-y-auto bg-app">
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-8 px-4 pb-12 pt-7 sm:px-8 sm:pt-9">
        <h1 className="sr-only">{title}</h1>
        {children}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- 共用

const isPrivateHost = (host: string) =>
  /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(host) || host.endsWith(".local");
function routeLabel(url: string) {
  try {
    const host = new URL(url).hostname;
    return isPrivateHost(host) ? "局域网" : host;
  } catch {
    return url;
  }
}
function ago(ts?: number) {
  if (!ts) return "";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}
const PHASE_TEXT: Record<DeviceStatus["phase"], string> = {
  connecting: "连接中", online: "已连接", offline: "离线", unauthorized: "授权已失效", mismatch: "地址指向了另一台设备", disabled: "已关闭",
};
const errText = (e: unknown) => (e instanceof ApiError || e instanceof DeviceError ? e.message : "操作失败");

const ROUTE_TEXT: Record<RouteKind, string> = { loopback: "本机", lan: "局域网", tailscale: "Tailscale", ssh: "SSH", connect: "中转", direct: "直连" };
const routeText = (url: string, status?: DeviceStatus) => (status?.routeKind ? ROUTE_TEXT[status.routeKind] : routeLabel(url));
const isTroubled = (status?: DeviceStatus) => status?.phase === "offline" || status?.phase === "unauthorized" || status?.phase === "mismatch";
const viewConversations = (id: DeviceKey) => {
  setDeviceFilter(id);
  go("inbox");
};

/** T3 qr-code.tsx 的做法：按行合并深色模块，输出单条 SVG path */
const QRCode = memo(function QRCode({ value, size = 168 }: { value: string; size?: number }) {
  const { d, n } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(value);
    qr.make();
    const count = qr.getModuleCount();
    const cmds: string[] = [];
    for (let y = 0; y < count; y++) {
      let start = -1;
      for (let x = 0; x <= count; x++) {
        const dark = x < count && qr.isDark(y, x);
        if (dark && start < 0) start = x;
        else if (!dark && start >= 0) {
          cmds.push(`M${start} ${y}h${x - start}v1H${start}z`);
          start = -1;
        }
      }
    }
    return { d: cmds.join(""), n: count };
  }, [value]);
  return (
    <svg role="img" aria-label="配对二维码" viewBox={`0 0 ${n} ${n}`} width={size} height={size} shapeRendering="crispEdges">
      <rect width={n} height={n} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
});

// ---------------------------------------------------------------- 环境

function DeviceMenu({ device }: { device: SavedDevice }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <button className="icon-btn h-7 w-7" aria-label={`${device.name} 更多操作`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Ellipsis className="h-4 w-4" />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} className="right-0 top-full z-20 mt-1 w-48">
        {device.enabled && <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setOpen(false); go("models", undefined, device.id); }}>
          <SlidersHorizontal className="h-4 w-4" />管理设置
        </button>}
        <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setOpen(false); void platform().clipboard.writeText(device.url).then(() => toast("已复制地址", "ok")); }}>
          <Copy className="h-4 w-4" />复制地址
        </button>
        <button className="popover-action text-danger" role="menuitem" tabIndex={-1} onClick={() => {
          setOpen(false);
          if (window.confirm(`从这台客户端移除「${device.name}」？\n会忘记它的凭据，需重新配对才能再连。只想暂停可以关闭开关。`)) forgetDevice(device.id);
        }}>
          <Trash2 className="h-4 w-4" />忘记设备
        </button>
      </Popover>
    </div>
  );
}

/** 设备行的直接操作：查看会话，离线或异常时重试 */
function DeviceActions({ id, enabled, status }: { id: DeviceKey; enabled: boolean; status?: DeviceStatus }) {
  if (!enabled) return null;
  const actionLabel = id === "local" && status?.phase === "mismatch" ? "确认切换" : "重试";
  return <>
    {isTroubled(status) && <button className="text-action" onClick={() => void retryDevice(id)}><RefreshCw className="h-3.5 w-3.5" />{actionLabel}</button>}
    <button className="icon-btn h-7 w-7" aria-label="查看会话" title="查看会话" onClick={() => viewConversations(id)}><MessagesSquare className="h-4 w-4" /></button>
  </>;
}

function deviceSubtitle(device: SavedDevice, status?: DeviceStatus) {
  const parts = [`通过 ${routeText(device.url, status)}`];
  const phase = status?.phase ?? "connecting";
  parts.push(PHASE_TEXT[phase]);
  if (phase === "online" && status?.latencyMs !== undefined) parts.push(`${status.latencyMs} ms`);
  if ((phase === "offline" || phase === "disabled") && status?.lastSeen) parts.push(`${ago(status.lastSeen)}在线`);
  return parts.join(" · ");
}

function AddEnvironmentDialog({ open, onClose, localId, localName }: {
  open: boolean; onClose: () => void; localId?: string; localName?: string;
}) {
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const linkHasCode = /[#&]pair=/.test(address);
  useEffect(() => {
    if (open) {
      setAddress("");
      setCode("");
      setError("");
    }
  }, [open]);
  const submit = async () => {
    const parsed = parsePairing(address, code);
    if (!parsed) return setError(address.trim() ? "缺少配对码" : "请填写配对链接或地址");
    setBusy(true);
    setError("");
    try {
      const d = await addDevice(parsed.url, parsed.code, { localId, label: localName ? `${localName}（客户端）` : "客户端" });
      toast(`已添加 ${d.name}`, "ok");
      onClose();
    } catch (e) {
      setError(errText(e) === "需要有效凭据" ? "配对码无效或已过期" : errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="添加环境" width={440}>
      <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <label className="flex flex-col gap-1.5">
          <span className="text-2xs font-medium text-fg">配对链接或地址</span>
          <input className="input" autoFocus value={address} onChange={(e) => setAddress(e.target.value)}
            placeholder="http://192.168.1.30:8787/#pair=…" spellCheck={false} autoCapitalize="off" />
        </label>
        {!linkHasCode && (
          <label className="flex flex-col gap-1.5">
            <span className="text-2xs font-medium text-fg">配对码</span>
            <input className="input font-mono uppercase tracking-wider" value={code} onChange={(e) => setCode(e.target.value)}
              placeholder="XXXXX-XXXXX" spellCheck={false} autoCapitalize="characters" />
          </label>
        )}
        <p className="text-2xs text-muted">在对方设备的「设置 › 共享与访问」创建配对链接。</p>
        {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>取消</button>
          <button type="submit" className="btn-primary" disabled={busy}>{busy ? <Spinner /> : "添加"}</button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- 地图（参照 T3 EnvironmentsMap / FleetCanvas）
// 左边是这台客户端，右边一列设备；连线即路线，线型表示状态：在用 = 绿色实线，离线 = 虚线，授权失效 = 红色虚线。

type WireState = "in-use" | "trying" | "down" | "refused" | "off";
const WIRE: Record<WireState, { cls: string; width: number; dash?: string; pill: string }> = {
  "in-use": { cls: "text-ok", width: 1.75, pill: "border-ok/70 font-medium text-fg" },
  trying: { cls: "text-warn", width: 1, dash: "1 4", pill: "border-warn/60" },
  down: { cls: "text-muted/60", width: 1, dash: "4 4", pill: "border-dashed" },
  refused: { cls: "text-danger/80", width: 1, dash: "4 4", pill: "border-dashed border-danger/60 text-danger" },
  off: { cls: "text-muted/40", width: 1, dash: "4 4", pill: "border-dashed" },
};
function wireState(enabled: boolean, st?: DeviceStatus): WireState {
  if (!enabled) return "off";
  switch (st?.phase) {
    case "online": return "in-use";
    case "unauthorized": case "mismatch": return "refused";
    case "offline": return "down";
    default: return "trying";
  }
}

const NODE_W = 200, NODE_H = 52, COL_GAP = 168, ROW_GAP = 16, PAD = 24;

function FleetMap({ local, devices, statuses, selected, onSelect }: {
  local: DeviceConn; devices: SavedDevice[]; statuses: Record<string, DeviceStatus>;
  selected: string | null; onSelect: (id: string | null) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // 本机也是一台设备，放在右列第一位：客户端 → 本机的线是 loopback
  const rows = [{ id: "local", name: local.name, local: true as const }, ...devices.map((d) => ({ id: d.id, name: d.name, local: false as const, d }))];
  const height = Math.max(160, rows.length * (NODE_H + ROW_GAP) - ROW_GAP + PAD * 2 + 32);
  const content = NODE_W * 2 + COL_GAP;
  const scale = Math.min(1, (width - PAD * 2) / content);
  const ox = Math.max(PAD, (width - content * scale) / 2);
  const colY = (i: number) => PAD + i * (NODE_H + ROW_GAP);
  const clientY = (rows.length * (NODE_H + ROW_GAP) - ROW_GAP) / 2 + PAD - NODE_H / 2;
  return (
    <div ref={box} className="relative select-none overflow-hidden bg-[radial-gradient(rgb(var(--line))_1px,transparent_1px)] [background-size:16px_16px]" style={{ height }}>
      <div className="absolute left-0 top-0 origin-top-left" style={{ transform: `translate(${ox}px,0) scale(${scale})`, width: content }}>
        <svg className="pointer-events-none absolute left-0 top-0 overflow-visible" width={content} height={height} aria-hidden>
          {rows.map((r, i) => {
            const st: WireState = wireState(r.local ? true : r.d.enabled, statuses[r.id]);
            const x1 = NODE_W, y1 = clientY + NODE_H / 2, x2 = NODE_W + COL_GAP, y2 = colY(i) + NODE_H / 2, mx = (x1 + x2) / 2;
            return <path key={r.id} d={`M${x1} ${y1}C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`} fill="none" stroke="currentColor"
              className={WIRE[st].cls} strokeWidth={WIRE[st].width} strokeDasharray={WIRE[st].dash} />;
          })}
        </svg>
        {/* 路线标签：放在连线中段 */}
        {rows.map((r, i) => {
          const st: WireState = wireState(r.local ? true : r.d.enabled, statuses[r.id]);
          const label = r.local ? "本机" : routeText(r.d.url, statuses[r.id]);
          const y = (clientY + NODE_H / 2 + colY(i) + NODE_H / 2) / 2;
          return <span key={r.id} className={cx("absolute -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-full border bg-panel px-2 py-px text-[11px] leading-4 text-muted", WIRE[st].pill)}
            style={{ left: NODE_W + COL_GAP / 2, top: y }}>{label}</span>;
        })}
        <div className="absolute flex items-center gap-2.5 rounded-lg border border-line bg-panel px-3 shadow-[0_1px_2px_rgb(0_0_0/0.04)]"
          style={{ left: 0, top: clientY, width: NODE_W, height: NODE_H }}>
          <Laptop className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          <div className="min-w-0"><p className="truncate text-sm font-medium">这台客户端</p><p className="truncate text-2xs text-muted">{local.name}</p></div>
        </div>
        {rows.map((r, i) => {
          const st = statuses[r.id];
          const dim = !r.local && !r.d.enabled;
          const localBad = r.local && (st?.phase === "unauthorized" || st?.phase === "mismatch");
          return (
            <button key={r.id} type="button" onClick={() => onSelect(selected === r.id ? null : r.id)} aria-pressed={selected === r.id}
              className={cx("absolute flex items-center gap-2.5 rounded-lg border bg-panel px-3 text-left shadow-[0_1px_2px_rgb(0_0_0/0.04)] transition-colors hover:bg-hover",
                selected === r.id ? "border-primary ring-2 ring-primary/20" : "border-line",
                st?.phase === "offline" && "border-dashed")}
              style={{ left: NODE_W + COL_GAP, top: colY(i), width: NODE_W, height: NODE_H }}>
              <span className={cx("text-muted", dim && "opacity-60")}>{r.local ? <Laptop className="h-4 w-4" /> : isPrivateHost(safeHost(r.d.url)) ? <Monitor className="h-4 w-4" /> : <Server className="h-4 w-4" />}</span>
              <span className={cx("min-w-0 flex-1", dim && "opacity-60")}>
                <span className="block truncate text-sm font-medium">{r.name}</span>
                <span className={cx("block truncate text-2xs", localBad ? "text-danger" : "text-muted")}>
                  {r.local ? (st?.phase === "online" ? "本机" : PHASE_TEXT[st?.phase ?? "connecting"]) : st?.phase === "online" ? `已连接 · ${st.latencyMs} ms` : PHASE_TEXT[r.d.enabled ? st?.phase ?? "connecting" : "disabled"]}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      <ul aria-label="连线说明" className="absolute bottom-2.5 left-3 flex items-center gap-x-3 text-2xs text-muted">
        {(["in-use", "down", "refused"] as const).map((k) => (
          <li key={k} className="flex items-center gap-1.5">
            <svg aria-hidden viewBox="0 0 18 4" className={cx("h-1 w-[18px]", WIRE[k].cls)}><path d="M0 2H18" stroke="currentColor" strokeWidth={WIRE[k].width + 0.25} strokeDasharray={WIRE[k].dash} /></svg>
            {k === "in-use" ? "在用" : k === "down" ? "离线" : "授权失效"}
          </li>
        ))}
      </ul>
    </div>
  );
}

const VIEW_KEY = "environments-view";

export default function Environments() {
  const { local, devices, statuses } = useDevices();
  const [adding, setAdding] = useState(false);
  const roomForMap = useMedia("(min-width: 768px)");
  const [picked, setPicked] = useState<"map" | "list" | null>(() => {
    try { return (localStorage.getItem(VIEW_KEY) as "map" | "list" | null) ?? null; } catch { return null; }
  });
  const view = roomForMap ? picked ?? "map" : "list";
  const pick = (v: "map" | "list") => {
    setPicked(v);
    try { localStorage.setItem(VIEW_KEY, v); } catch { /* 存储不可用 */ }
  };
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => watchDevices(), []);
  const info = local.info;
  const others = devices.filter((d) => d.id !== info?.device_id);
  const anyRemote = others.some((d) => d.enabled);
  const row = (d: SavedDevice) => {
    const status = statuses[d.id];
    return (
      <EnvironmentRow key={d.id} icon={isPrivateHost(safeHost(d.url)) ? <Monitor /> : <Server />} label={d.name}
        subtitle={<span className={cx(status?.phase === "unauthorized" || status?.phase === "mismatch" ? "text-danger" : "")}>{deviceSubtitle(d, status)}</span>}
        dimmed={!d.enabled}>
        <DeviceActions id={d.id} enabled={d.enabled} status={status} />
        <Switch checked={d.enabled} onChange={(v) => setDeviceEnabled(d.id, v)} label={`连接 ${d.name}`} />
        <DeviceMenu device={d} />
      </EnvironmentRow>
    );
  };
  const localStatus = statuses.local;
  const localErr = localStatus?.phase === "unauthorized" || localStatus?.phase === "mismatch";
  const localRow = (
    <EnvironmentRow icon={<Laptop />} label={local.name}
      subtitle={localErr
        ? <span className="text-danger">{PHASE_TEXT[localStatus.phase]}</span>
        : info ? `本机 · ID ${info.device_id.slice(0, 8)}` : localStatus?.phase === "connecting" ? "读取中…" : PHASE_TEXT[localStatus?.phase ?? "offline"]}>
      {(anyRemote || isTroubled(localStatus)) && <DeviceActions id="local" enabled status={localStatus} />}
    </EnvironmentRow>
  );
  const picked1 = selected ? others.find((d) => d.id === selected) : undefined;
  return (
    <Page title="环境">
      <SettingsSection title="环境"
        titleAction={roomForMap ? (
          <div className="seg" role="group" aria-label="显示方式">
            {(["map", "list"] as const).map((v) => <button key={v} className={cx("seg-item", view === v && "seg-on")} aria-pressed={view === v} onClick={() => pick(v)}>{v === "map" ? "地图" : "列表"}</button>)}
          </div>
        ) : null}
        headerAction={<button className="text-action" onClick={() => setAdding(true)}><Plus className="h-3.5 w-3.5" />添加环境</button>}>
        {view === "map" ? (
          <>
            <FleetMap local={local} devices={others} statuses={statuses} selected={selected} onSelect={setSelected} />
            {selected && (picked1 ? row(picked1) : selected === "local" ? localRow : null)}
          </>
        ) : (
          <>
            {localRow}
            {others.map(row)}
            {others.length === 0 && (
              <SettingsRow title="还没有其他设备" description="添加一台设备后，可以在这里查看和操作它的会话。"
                control={<button className="btn-outline" onClick={() => setAdding(true)}><Plus className="h-4 w-4" />添加环境</button>} />
            )}
          </>
        )}
      </SettingsSection>
      <AddEnvironmentDialog open={adding} onClose={() => setAdding(false)} localId={info?.device_id} localName={info?.name} />
    </Page>
  );
}
const safeHost = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};

// ---------------------------------------------------------------- 共享与访问

function useCountdown(until?: number) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (!until) return;
    const t = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, [until]);
  if (!until) return null;
  const left = Math.max(0, Math.round(until - now));
  return { left, text: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` };
}

function PairingPanel({ network, base, self, readOnly }: { network: NetworkAccess | null; base: string; self: string; readOnly: boolean }) {
  const client = useClient();
  const [pairing, setPairing] = useState<PairingCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const countdown = useCountdown(pairing?.expires_at);
  const expired = countdown?.left === 0;
  // 配对链接用对方能访问到的地址：局域网地址优先，其次当前设备地址
  const link = pairing ? pairingLink(network?.addresses[0] ?? base, pairing.code) : "";
  const create = async () => {
    setBusy(true);
    try {
      setPairing(await client.createPairing());
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };
  if (!pairing || expired) {
    return (
      <SettingsRow title="配对链接" description={expired ? "配对链接已过期" : "生成一次性链接，10 分钟内有效，只能用一次"}
        control={<button className="btn-outline" onClick={() => void create()} disabled={busy || readOnly}>{busy ? <Spinner /> : <Link2 className="h-4 w-4" />}创建配对链接</button>} />
    );
  }
  return (
    <div className="flex flex-col gap-4 px-3 py-3 sm:flex-row sm:items-start sm:justify-between sm:px-4">
      <div className="min-w-0 flex-1 space-y-3">
        <div>
          <p className="text-sm font-medium text-fg">配对链接</p>
          <p className="text-2xs text-muted">扫码或复制链接到另一台设备 · {countdown?.text} 后失效</p>
        </div>
        <div className="font-mono text-lg tracking-[0.15em] text-fg">{pairing.code}</div>
        <div className="flex items-center gap-2 rounded-lg border border-line/60 bg-sunken px-2.5 py-1.5">
          <code className="min-w-0 flex-1 truncate font-mono text-2xs text-muted">{link}</code>
          <button className="text-action" onClick={() => {
            void platform().clipboard.writeText(link).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); });
          }}>{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{copied ? "已复制" : "复制"}</button>
        </div>
        {network && !network.listening && <p className="text-2xs text-warn">局域网访问未开启，其他设备暂时连不上{self}。</p>}
        <button className="text-action" onClick={() => void create()} disabled={readOnly}><RefreshCw className="h-3.5 w-3.5" />重新生成</button>
      </div>
      <div className="w-fit shrink-0 self-center rounded-xl bg-white p-3 sm:self-start"><QRCode value={link} /></div>
    </div>
  );
}

export function Sharing() {
  const conn = useDeviceConn();
  const client = useClient();
  const phase = conn?.status.phase;
  const online = phase === "online";
  const readOnly = !!conn && online && !conn.scopes.includes("operate");
  const generation = conn?.generation;
  const [network, setNetwork] = useState<NetworkAccess | null>(null);
  const [sessions, setSessions] = useState<AuthSession[] | null>(null);
  const loadSessions = () => client.authSessions().then(setSessions, () => setSessions([]));
  useEffect(() => {
    if (!online) return;
    setNetwork(null);
    setSessions(null);
    client.network().then(setNetwork, () => setNetwork(null));
    void loadSessions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, online, generation]);
  const toggleLan = async (lan: boolean) => {
    try {
      setNetwork(await client.setNetwork(lan));
    } catch (e) {
      toast(errText(e), "error");
    }
  };
  const revoke = async (s: AuthSession) => {
    if (!window.confirm(`撤销「${s.client_label}」的访问？它将立即断开，需重新配对。`)) return;
    try {
      await client.revokeSession(s.id);
      void loadSessions();
    } catch (e) {
      toast(errText(e), "error");
    }
  };
  const self = !conn || conn.isLocal ? "本机" : conn.name;
  const header = (
    <div className="flex items-center gap-2">
      {readOnly && <ReadOnlyBadge />}
      <DeviceScopeSelect page="sharing" />
    </div>
  );
  if (!conn || !online) {
    return (
      <Page title="共享与访问">
        <SettingsSection title="共享与访问" headerAction={header}>
          {phase === "connecting"
            ? <SettingsRow title={<Spinner />} />
            : <SettingsRow title={conn ? `${conn.name} 未连接` : "未找到该设备"} description={phase ? PHASE_TEXT[phase] : undefined}
              control={conn?.enabled && <button className="btn-outline" onClick={() => void retryDevice(conn.key)}><RefreshCw className="h-4 w-4" />重试</button>} />}
        </SettingsSection>
      </Page>
    );
  }
  const info = conn.info;
  const base = client.base() || (typeof location !== "undefined" ? location.origin : "");
  const pendingRestart = network && network.lan !== network.listening;
  return (
    <Page title="共享与访问">
      <SettingsSection title="共享与访问" headerAction={header}>
        <SettingsRow title={info?.name ?? conn.name} description={info ? `设备 ID ${info.device_id}` : undefined} />
        <SettingsRow title="局域网访问"
          description={pendingRestart ? <span className="text-warn">重启服务后生效</span>
            : network?.listening ? network.addresses.join(" · ") || "已开启" : `允许同一网络的设备连接${self}`}
          control={<Switch checked={!!network?.lan} disabled={!network || readOnly} onChange={(v) => void toggleLan(v)} label="局域网访问" />} />
        <PairingPanel network={network} base={base} self={self} readOnly={readOnly} />
      </SettingsSection>
      <SettingsSection title="已授权的客户端">
        {sessions === null ? <SettingsRow title={<Spinner />} />
          : sessions.length === 0 ? <SettingsRow title={`还没有其他设备连接${self}`} />
          : sessions.map((s) => (
            <EnvironmentRow key={s.id} icon={<Monitor />} label={s.client_label}
              subtitle={`${s.scopes.includes("operate") ? "可操作" : "只读"} · ${ago(s.last_used_at * 1000)}使用`}>
              <button className="text-action text-danger" disabled={readOnly} onClick={() => void revoke(s)}>撤销</button>
            </EnvironmentRow>
          ))}
      </SettingsSection>
    </Page>
  );
}
