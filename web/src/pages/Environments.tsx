// 设置 › 环境与账号：把原「环境」与「账号与访问」融合为一页（`#/environments` 与 `#/account` 均渲染本页）。
// 自上而下：账号与本机角色 → 全网多端连接拓扑（左列全部客户端、右列全部 AI 服务端，支持双向选择高亮）→ 访问与安全（折叠收纳）。
// 布局与交互参照 T3 Code（MIT）的 ConnectionsSettings、EnvironmentRow、EnvironmentsMap：分组卡片 + 设备行 + 连线地图；
// 账号目录里的设备（云端）与离线配对的设备（Phase 2）合并显示；添加环境按电脑 / 服务器 / 手机分别引导。
import {
  ArrowDown, ArrowUp, Camera, Check, ChevronDown, ChevronLeft, Cloud, Copy, Ellipsis, Globe, KeyRound, Laptop, Link2, LogOut, Mail, MessagesSquare, Monitor, Pencil, Plus, RefreshCw, Route, Server,
  Shield, SlidersHorizontal, Smartphone, Terminal, Trash2, UserMinus, Wifi,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  addDevice, addDeviceRoute, ApiError, completePairApproval, connectByDeviceCode, createVpsEnrollToken, DeviceError, forgetDevice,
  formatAccessPassword, formatDeviceCode, isControlOnly, parseDeviceCodePaste, parsePairing, platform, pollPairApproval,
  refreshDirectory, removeDeviceRoute, renameEndpoint, reorderDeviceRoutes, requestPairApproval, retryDevice, revokeLanGuest, revokeMember,
  routesOf, setDesktopRole, setDeviceEnabled, setScope, unlinkIdentity, updateAccountProfile, useAccount, useDesktopHostState, useDevices,
  watchDevices,
  type AccountMember, type ApiClient, type DeviceAccessCodeInfo, type DeviceKey, type DeviceRoute, type DeviceStatus, type DiscoveredPeer,
  type EnvInfo, type NetworkAccess, type RouteKind, type SavedDevice, type SshTunnelInfo,
} from "../core";
import type { CloudDevice, CloudEndpoint, CloudIdentity, EnrollRequest } from "../core/cp-types";
import { cx, DeviceScopeSelect, go, href, Modal, Popover, ReadOnlyBadge, Select, Spinner, Switch, toast, useMedia } from "../ui";
import { ApprovalModal, requestIcon } from "../components/ApprovalBanner";
import EnrollWait, { accountError, browserLabel, QRCode, Step, useEnrollState } from "../components/EnrollWait";
import { EmailOtp, LoginForm, PROVIDER, signOut, startOAuth, useProviders, type LoginStepHeader, type OAuthId } from "../Gate";
import { SettingsRow, SettingsSection, useSettingsRevealDisclosure } from "../components/SettingsModal";

export { SettingsRow, SettingsSection };

export const CONTROL_URL = "https://serviceagent.bbfss.net";

export type StatusDot = "online" | "offline" | "connecting";

const STATUS_DOT_META: Record<StatusDot, { cls: string; label: string }> = {
  online: { cls: "bg-ok", label: "在线" },
  offline: { cls: "bg-danger", label: "离线" },
  connecting: { cls: "bg-warn", label: "连接中" },
};

function DeviceIconBadge({ icon, dot, dimmed, tone }: { icon: ReactNode; dot?: StatusDot; dimmed?: boolean; tone?: "self" }) {
  const meta = dot ? STATUS_DOT_META[dot] : null;
  return (
    <span className={cx("relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg", tone === "self" ? "bg-primary/10" : "bg-sunken/80")}>
      <span className={cx("[&>svg]:h-4 [&>svg]:w-4", tone === "self" ? "text-primary" : "text-muted", dimmed && "opacity-60")}>{icon}</span>
      {meta && (
        <span
          role="img"
          aria-label={meta.label}
          title={meta.label}
          className={cx("absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-panel", meta.cls)}
        />
      )}
    </span>
  );
}

function statusDotOf(enabled: boolean, st?: DeviceStatus): StatusDot {
  if (!enabled) return "offline";
  switch (st?.phase) {
    case "online":
      return "online";
    case "connecting":
      return "connecting";
    default:
      return "offline";
  }
}

export function EnvironmentRow({ icon, dot, label, subtitle, dimmed, children }: {
  icon: ReactNode; dot?: StatusDot; label: ReactNode; subtitle: ReactNode; dimmed?: boolean; children?: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 px-3 py-2.5 sm:px-4">
      {/* 只淡化身份信息，关闭的开关与在线状态点仍清晰可读 */}
      <DeviceIconBadge icon={icon} dot={dot} dimmed={dimmed} />
      <div className={cx("min-w-0", dimmed && "opacity-60")}>
        <div className="truncate text-sm font-medium text-fg">{label}</div>
        <div className="truncate text-2xs text-muted">{subtitle}</div>
      </div>
      <div className="flex shrink-0 items-center gap-1">{children}</div>
    </div>
  );
}

/** 点击设备名直接行内修改；Enter/失焦保存（防中文输入法误提交与重复提交），Esc 取消，留空恢复自动名 */
export function InlineEndpointName({
  endpoint,
  fallbackName,
  canEdit,
}: {
  endpoint?: CloudEndpoint | null;
  fallbackName: string;
  canEdit: boolean;
}) {
  const displayName = endpoint?.name || fallbackName;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(displayName);
  const [busy, setBusy] = useState(false);
  const composingRef = useRef(false);
  const submittedRef = useRef(false);
  const baseRevRef = useRef(0);
  const initialDraftRef = useRef("");
  const inputRef = useRef<HTMLInputElement>(null);

  if (!endpoint || !canEdit) {
    return <span className="truncate">{displayName}</span>;
  }

  const startEdit = () => {
    const initial = endpoint.custom_name ?? displayName;
    setDraft(initial);
    initialDraftRef.current = initial;
    baseRevRef.current = endpoint.name_rev;
    submittedRef.current = false;
    setEditing(true);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  };

  const commit = async () => {
    if (submittedRef.current || busy) return;
    submittedRef.current = true;
    const next = draft.trim();
    if (next === initialDraftRef.current && baseRevRef.current === endpoint.name_rev && (next !== "" || !endpoint.custom_name)) {
      setEditing(false);
      return;
    }
    setBusy(true);
    try {
      const res = await renameEndpoint(endpoint.key_fp, next, baseRevRef.current);
      setEditing(false);
      toast(next ? `已重命名为 ${res.name}` : `已恢复默认名称 ${res.name}`, "ok");
    } catch (e) {
      submittedRef.current = false;
      toast(accountError(e), "error");
      void refreshDirectory().catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        type="text"
        aria-label="修改设备名称"
        className="input h-7 max-w-[240px] px-2 py-0 text-sm font-medium"
        maxLength={40}
        disabled={busy}
        placeholder={endpoint.reported_name || "留空恢复默认名"}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={() => { composingRef.current = false; }}
        onBlur={() => { void commit(); }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            submittedRef.current = true;
            setEditing(false);
            return;
          }
          if (e.key === "Enter" && !composingRef.current && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void commit();
          }
        }}
      />
    );
  }

  return (
    <button
      type="button"
      title="点击修改设备名"
      onClick={startEdit}
      className="inline-flex max-w-full cursor-text items-center truncate rounded px-0.5 text-left text-sm font-medium text-fg underline-offset-4 hover:bg-hover hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
    >
      <span className="truncate">{displayName}</span>
    </button>
  );
}

const ENDPOINT_STATUS_TEXT: Record<CloudEndpoint["status"], string> = {
  online: "在线",
  offline: "离线",
  signed_out: "已退出登录",
};

export const isLanGuestEndpoint = (ep: CloudEndpoint) => ep.role === "lan_guest" || ep.kind === "lan_guest" || ep.temporary === true;
const isMobileName = (s: string) => /iphone|ipad|android|ios/i.test(s);
const scopeText = (scopes: readonly string[]) => (scopes.includes("operate") ? "可操作" : "只读");
const targetsText = (targets: "*" | string[]) => (targets === "*" ? "全部服务端" : `限 ${targets.length} 台服务端`);

/** 踢出任意端：局域网访客经由宿主机撤销临时会话，其余端移出账号信任组 */
async function kickEndpoint(ep: CloudEndpoint) {
  if (isLanGuestEndpoint(ep) && ep.host_device_id && ep.session_id) {
    const disconnectNote = ep.online
      ? "它会立即断开连接，无法继续查看或操作账号设备。"
      : "当前宿主机离线，待宿主机恢复联网后将自动断开该临时访问。";
    if (!window.confirm(`踢出临时局域网设备「${ep.name}」？\n${disconnectNote}`)) return;
    try {
      const res = await revokeLanGuest(ep.host_device_id, ep.session_id);
      toast(res.delivery === "queued" ? `已登记踢出 ${ep.name}，待宿主机恢复联网后自动断开` : `已踢出 ${ep.name}`, "ok");
    } catch (e) {
      toast(accountError(e), "error");
    }
    return;
  }
  const roleHint = ep.role === "server" ? "\n它是 AI 服务端，移出后将自动停止对外回复。" : "";
  const identityLine = `平台：${ep.platform || "unknown"} · 指纹：${ep.key_fp.slice(0, 8)}`;
  if (!window.confirm(`把「${ep.name}」踢出账号？\n${identityLine}\n它将立即断开连接，需重新批准才能再连。${roleHint}`)) return;
  try {
    await revokeMember(ep.public_key);
    toast(`已踢出 ${ep.name}`, "ok");
  } catch (e) {
    toast(accountError(e), "error");
  }
}

async function kickMember(m: AccountMember, name: string) {
  if (!window.confirm(`把「${name}」移出信任组？\n它会立即断开，需重新登录并批准才能再连。`)) return;
  try {
    await revokeMember(m.public_key);
    toast(`已移出 ${name}`, "ok");
  } catch (e) {
    toast(accountError(e), "error");
  }
}

function clientIcon(c: TopoClient) {
  if (c.kind === "lan_guest") return <Wifi />;
  const plat = c.platform.toLowerCase();
  if (isMobileName(c.name + plat)) return <Smartphone />;
  if (plat === "browser") return <Globe />;
  if (plat === "linux") return <Server />;
  if (plat === "mac") return <Laptop />;
  return c.kind === "self" ? <Laptop /> : <Monitor />;
}

/** 客户端一行的状态摘要：地图节点副标题与列表行共用 */
function clientSummary(c: TopoClient, links?: { live: number; total: number }, compact = false) {
  if (c.kind === "self") {
    if (compact) return ["当前客户端", links && links.total ? `${links.live}/${links.total} 在线` : null].filter(Boolean).join(" · ");
    return [
      "当前客户端",
      links && links.total ? `${links.live}/${links.total} 台服务端在线` : null,
      scopeText(c.scopes),
      c.targets === "*" ? null : targetsText(c.targets),
    ].filter(Boolean).join(" · ");
  }
  if (c.kind === "lan_guest") {
    return [`局域网访客 · 经由 ${c.hostName || "局域网主机"}`, c.online ? "在线" : "离线", scopeText(c.scopes)].join(" · ");
  }
  const status = c.endpoint
    ? c.endpoint.status === "online" && c.connections > 1 ? `在线 · ${c.connections} 个连接` : ENDPOINT_STATUS_TEXT[c.endpoint.status]
    : "遥控端";
  return [
    status,
    !c.online && c.lastSeen ? `${ago(c.lastSeen)}在线` : null,
    scopeText(c.scopes),
    c.targets === "*" ? null : targetsText(c.targets),
  ].filter(Boolean).join(" · ");
}

function SelfBadge() {
  return <span className="shrink-0 rounded bg-primary px-1.5 py-px text-[10px] font-medium leading-4 text-primary-fg">本机</span>;
}
function TempBadge() {
  return <span className="shrink-0 rounded bg-warn-soft px-1.5 py-px text-[10px] font-medium leading-4 text-warn">临时</span>;
}

/** 客户端（控制端）一行：在线改名、在线状态 / 连接数、权限、踢出；地图选中详情条与列表视图共用 */
export function ClientRow({ client, canManageAll, links }: { client: TopoClient; canManageAll: boolean; links?: { live: number; total: number } }) {
  const self = client.kind === "self";
  const lan = client.kind === "lan_guest";
  const ep = client.endpoint;
  const canEdit = !lan && (self || canManageAll);
  return (
    <EnvironmentRow
      icon={clientIcon(client)}
      dot={client.online ? "online" : "offline"}
      label={
        <span className="inline-flex max-w-full items-center gap-1.5">
          <InlineEndpointName endpoint={ep} fallbackName={client.name} canEdit={canEdit} />
          {self && <SelfBadge />}
          {lan && <TempBadge />}
        </span>
      }
      subtitle={clientSummary(client, links)}
    >
      {!self && canManageAll && ep && (
        <button className="text-action text-danger" onClick={() => void kickEndpoint(ep)}>踢出</button>
      )}
      {!self && canManageAll && !ep && client.member && (
        <button className="text-action text-danger" onClick={() => void kickMember(client.member!, client.name)}>踢出</button>
      )}
    </EnvironmentRow>
  );
}

export function Page({ title, wide, children }: { title: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className="h-full overflow-y-auto bg-app">
      <div className={cx("mx-auto flex w-full flex-col gap-8 px-4 pb-12 pt-7 sm:px-8 sm:pt-9", wide ? "max-w-[880px]" : "max-w-[760px]")}>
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
const safeHost = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};
export function ago(ts?: number) {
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
const errText = (e: unknown) => (e instanceof ApiError || e instanceof DeviceError ? e.message : accountError(e));

const ROUTE_TEXT: Record<RouteKind, string> = { loopback: "本机", lan: "局域网", tailscale: "Tailscale", ssh: "SSH 隧道", connect: "云中继", direct: "公网直连" };
function RouteKindIcon({ kind, className = "h-3 w-3 shrink-0" }: { kind?: RouteKind; className?: string }) {
  switch (kind) {
    case "loopback": return <Laptop className={className} aria-hidden />;
    case "lan": return <Wifi className={className} aria-hidden />;
    case "tailscale": return <Shield className={className} aria-hidden />;
    case "ssh": return <Terminal className={className} aria-hidden />;
    case "direct": return <Globe className={className} aria-hidden />;
    case "connect": return <Cloud className={className} aria-hidden />;
    default: return null;
  }
}
const HINT_PRIORITY: Record<CloudDevice["route_hints"][number]["kind"], number> = { lan: 0, tailscale: 1, direct: 2 };
function preferredCloudRouteKind(c?: CloudDevice): RouteKind {
  if (c?.active_route?.kind) return c.active_route.kind;
  if (c?.route_hints?.length) {
    const sorted = [...c.route_hints].sort((a, b) => (HINT_PRIORITY[a.kind] ?? 9) - (HINT_PRIORITY[b.kind] ?? 9));
    return sorted[0].kind;
  }
  return "connect";
}
const routeText = (url: string, status?: DeviceStatus) => (status?.routeKind ? ROUTE_TEXT[status.routeKind] : routeLabel(url));
const isTroubled = (status?: DeviceStatus) => status?.phase === "offline" || status?.phase === "unauthorized" || status?.phase === "mismatch";
const viewConversations = (id: DeviceKey) => {
  setScope(id);
  go("inbox", undefined, id);
};
const deviceIcon = (d: SavedDevice) =>
  d.platform === "linux" ? <Server /> : d.platform === "mac" || d.platform === "windows" || isPrivateHost(safeHost(d.url)) ? <Monitor /> : <Server />;
/** 账号目录里的设备还没建立连接时，用目录里的活跃线路或最佳可达路线 */
const ms = (t: number) => (t < 1e12 ? t * 1000 : t);
const cloudStatus = (c?: CloudDevice): DeviceStatus | undefined =>
  c && { phase: c.online ? "online" : "offline", routeKind: preferredCloudRouteKind(c), lastSeen: c.last_seen_at ? ms(c.last_seen_at) : undefined };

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

function CopyButton({ text, label = "复制" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button type="button" className="text-action" onClick={() => {
      void platform().clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }, () => toast("复制失败", "error"));
    }}>{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{copied ? "已复制" : label}</button>
  );
}

// ---------------------------------------------------------------- 账号

const SAFE_AVATAR_URL = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

export function AccountAvatar({ name, avatar, size = 36 }: { name: string; avatar?: string | null; size?: number }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [avatar]);
  const validImg = !!avatar && SAFE_AVATAR_URL.test(avatar) && !failed;
  const words = name.trim().split(/\s+/).filter(Boolean);
  const initials = /^[\x00-\x7f]+$/.test(name) ? words.slice(0, 2).map((w) => w[0]).join("").toUpperCase() : [...name.trim()].slice(0, 1).join("");
  return (
    <span aria-hidden className="flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary font-semibold text-primary-fg"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.4) }}>
      {validImg
        ? <img src={avatar!} alt="" className="h-full w-full object-cover" onError={() => setFailed(true)} />
        : (initials || "?")}
    </span>
  );
}

/** 将上传图片居中裁剪缩放为 160×160 WebP/JPEG data URL，避免超大原图进入数据库 */
async function resizeAvatarFile(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("请选择 PNG、JPG 或 WebP 图片");
  if (file.size > 10 * 1024 * 1024) throw new Error("图片不能超过 10 MB");
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("无法读取该图片"));
      el.src = url;
    });
    const side = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height);
    const sx = Math.max(0, Math.floor(((img.naturalWidth || img.width) - side) / 2));
    const sy = Math.max(0, Math.floor(((img.naturalHeight || img.height) - side) / 2));
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 160;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("浏览器不支持图片裁剪");
    ctx.drawImage(img, sx, sy, side, side, 0, 0, 160, 160);
    let dataUrl = canvas.toDataURL("image/webp", 0.85);
    if (!dataUrl.startsWith("data:image/webp")) dataUrl = canvas.toDataURL("image/jpeg", 0.86);
    if (dataUrl.length > 96_000) dataUrl = canvas.toDataURL("image/jpeg", 0.72);
    return dataUrl;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 待批准的入组请求：每行一个批准按钮，打开扫码优先的审批弹窗 */
export function PendingRows({ requests }: { requests: EnrollRequest[] }) {
  const [open, setOpen] = useState<EnrollRequest | null>(null);
  return (
    <>
      {requests.map((r) => (
        <EnvironmentRow key={r.id} icon={requestIcon(r)} label={r.name} subtitle={<span className="text-warn">待批准 · {r.platform}</span>}>
          <button className="btn-outline" onClick={() => setOpen(r)}>批准</button>
        </EnvironmentRow>
      ))}
      <ApprovalModal request={open} onClose={() => setOpen(null)} />
    </>
  );
}

/** 绑定无界面服务器：输入服务器显示的 8 位设备码（RFC 8628），或生成一条在服务器上粘贴运行的接入命令 */
const LINUX_INSTALL_SCRIPT_URL =
  "https://raw.githubusercontent.com/bbfss/Personal-Career-Agent/main/scripts/install-linux.sh";

function buildLinuxInstallCommand(enrollToken: string, rawJoinCmd?: string): string {
  const cpMatch = rawJoinCmd?.match(/--control-plane\s+(\S+)/);
  const cpFlag = cpMatch ? ` --control-plane ${cpMatch[1]}` : "";
  return `curl -fsSL ${LINUX_INSTALL_SCRIPT_URL} | bash -s -- --join '${enrollToken}'${cpFlag}`;
}

export function VpsBind() {
  const st = useEnrollState();
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState<"operate" | "read">("operate");
  const [installMode, setInstallMode] = useState<"fresh" | "existing">("fresh");
  const [token, setToken] = useState<{ enrollToken: string; joinCmd: string; expires_at: number } | null>(null);
  const countdown = useCountdown(token?.expires_at);
  if (!st.account) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-lg border border-line/70 bg-panel px-3.5 py-3">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-fg">先登录云账号</div>
          <div className="mt-0.5 text-2xs text-muted">Linux 服务器需接入当前账号后才能在客户端 GUI 中管理</div>
        </div>
        <a className="btn-primary shrink-0" href={href("account")}>登录</a>
      </div>
    );
  }
  const blocked = !st.canApprove;
  const generate = async () => {
    setBusy(true);
    try {
      const r = (await createVpsEnrollToken(scope === "operate" ? ["read", "operate"] : ["read"])) as {
        enroll_token: string;
        expires_at: number;
        command?: string;
      };
      const joinCmd = r.command ?? `.venv/bin/python -m core.connector join ${r.enroll_token}`;
      setToken({ enrollToken: r.enroll_token, joinCmd, expires_at: r.expires_at });
    } catch (e) {
      toast(accountError(e), "error");
    } finally {
      setBusy(false);
    }
  };
  const expired = countdown?.left === 0;
  const activeCmd = token
    ? installMode === "fresh"
      ? buildLinuxInstallCommand(token.enrollToken, token.joinCmd)
      : token.joinCmd
    : "";
  return (
    <div className="rounded-lg border border-line/70 bg-panel p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-fg">一键安装并自动登录</div>
          <p className="mt-0.5 text-2xs text-muted">
            {token && !expired
              ? `粘贴到 Linux 终端运行 · ${countdown?.text} 后失效`
              : isControlOnly()
                ? "请在已登录桌面端生成一键接入命令"
                : "在 Linux 终端运行一条命令完成安装、登录与常驻启动，后续全部在客户端 GUI 配置"}
          </p>
        </div>
        {!isControlOnly() && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <div className="seg" role="group" aria-label="服务器权限">
              {(["operate", "read"] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  className={cx("seg-item", scope === s && "seg-on")}
                  aria-pressed={scope === s}
                  onClick={() => setScope(s)}
                >
                  {s === "operate" ? "可操作" : "只读"}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn-primary"
              disabled={blocked || busy}
              onClick={() => void generate()}
            >
              {busy ? <Spinner /> : <Terminal className="h-3.5 w-3.5" aria-hidden />}
              {token && !expired ? "重新生成" : "生成命令"}
            </button>
          </div>
        )}
      </div>
      {token && !expired && (
        <div className="mt-3 space-y-2.5 border-t border-line/50 pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="seg" role="tablist" aria-label="Linux 接入方式">
              <button
                type="button"
                role="tab"
                aria-selected={installMode === "fresh"}
                className={cx("seg-item text-2xs", installMode === "fresh" && "seg-on")}
                onClick={() => setInstallMode("fresh")}
              >
                全新 Linux（安装 + 登录 + 启动）
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={installMode === "existing"}
                className={cx("seg-item text-2xs", installMode === "existing" && "seg-on")}
                onClick={() => setInstallMode("existing")}
              >
                已有目录（仅登录接入）
              </button>
            </div>
            <span className="text-2xs tabular-nums text-muted">{countdown?.text} 后失效</span>
          </div>
          <div className="flex items-center gap-2 rounded-lg border border-line/60 bg-sunken px-3 py-2">
            <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-2xs text-fg">{activeCmd}</code>
            <CopyButton text={activeCmd} />
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 添加环境（同账号 / 附近自动发现 / 设备码连接 + 折叠高级手动直连）

type AddTab = "account" | "nearby" | "code";
type AccountDeviceSubTab = "computer" | "server" | "phone";

const ADD_TABS: { key: AddTab; label: string; icon: ReactNode }[] = [
  { key: "account", label: "同账号添加", icon: <Laptop className="h-3.5 w-3.5" /> },
  { key: "nearby", label: "附近设备", icon: <Wifi className="h-3.5 w-3.5" /> },
  { key: "code", label: "设备码连接", icon: <KeyRound className="h-3.5 w-3.5" /> },
];

const ACCOUNT_SUB_TABS: { key: AccountDeviceSubTab; label: string; icon: ReactNode }[] = [
  { key: "computer", label: "电脑", icon: <Laptop className="h-3.5 w-3.5" /> },
  { key: "server", label: "Linux 服务器", icon: <Server className="h-3.5 w-3.5" /> },
  { key: "phone", label: "手机", icon: <Smartphone className="h-3.5 w-3.5" /> },
];

function Steps({ items }: { items: ReactNode[] }) {
  return (
    <ol className="flex flex-col gap-2.5 text-sm text-fg">
      {items.map((item, i) => <li key={i} className="flex gap-2.5"><Step n={i + 1} /><span className="min-w-0">{item}</span></li>)}
    </ol>
  );
}

function platformIconSmall(plat: string) {
  const p = plat.toLowerCase();
  if (p === "mac") return <Laptop className="h-4 w-4" />;
  if (p === "linux") return <Server className="h-4 w-4" />;
  if (p === "ios" || p === "android") return <Smartphone className="h-4 w-4" />;
  return <Monitor className="h-4 w-4" />;
}

/** 附近设备自动发现面板：打开自动扫描同局域网 UDP 与本机 Tailscale 在线 Peer，支持「弹窗一键批准（免密）」或「输入 6 位密码」双模式直连 */
function NearbyDiscoveryPanel({
  onDone,
  onSwitchCode,
  localId,
  localName,
  localPlatform,
  localClient,
  knownDeviceIds,
}: {
  onDone: () => void;
  onSwitchCode: () => void;
  localId?: string;
  localName?: string;
  localPlatform?: string;
  localClient?: ApiClient;
  knownDeviceIds: Set<string>;
}) {
  const [scanning, setScanning] = useState(false);
  const [peers, setPeers] = useState<DiscoveredPeer[]>([]);
  const [tsRunning, setTsRunning] = useState(false);
  const [scanErr, setScanErr] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [connectMode, setConnectMode] = useState<"approval" | "password">("approval");
  const [password, setPassword] = useState("");
  const [persistent, setPersistent] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [connectErr, setConnectErr] = useState("");
  const [waitingReq, setWaitingReq] = useState<{
    peer: DiscoveredPeer;
    requestId: string;
    pollSecret: string;
    verifyCode: string;
    expiresAt: number;
    info: EnvInfo;
  } | null>(null);
  const controlOnly = isControlOnly();

  const scan = async () => {
    if (!localClient || controlOnly) return;
    setScanning(true);
    setScanErr("");
    try {
      const res = await localClient.discoverNearby();
      setPeers(res.peers ?? []);
      setTsRunning(Boolean(res.tailscale_running));
    } catch (e) {
      const msg = errText(e);
      setScanErr(msg.includes("404") || msg.includes("不存在") ? "当前本机服务版本暂不支持附近自动扫描，更新后即可使用" : msg);
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    if (localClient && !controlOnly) void scan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localClient, controlOnly]);

  // 轮询对方弹窗审批结果：对方一点「允许连接」即刻单次领取令牌完成直连
  useEffect(() => {
    if (!waitingReq) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (cancelled) return;
      try {
        const res = await pollPairApproval(waitingReq.peer.url, waitingReq.requestId, waitingReq.pollSecret);
        if (cancelled) return;
        if (res.status === "approved" && res.token) {
          const d = completePairApproval(
            waitingReq.peer.url,
            waitingReq.info,
            { token: res.token, scopes: res.scopes ?? ["read", "operate"] },
            { kind: waitingReq.peer.kind, extraRoutes: waitingReq.peer.routes },
          );
          setWaitingReq(null);
          toast(`已连接 ${d.name}${res.temporary ? "（24 小时临时权限）" : ""}`, "ok");
          onDone();
          return;
        }
        if (res.status === "denied") {
          setWaitingReq(null);
          setConnectErr("对方已拒绝本次连接请求");
          return;
        }
        if (res.status === "expired") {
          setWaitingReq(null);
          setConnectErr("连接请求已超时，可重新发送或改用 6 位密码连接");
          return;
        }
      } catch (e) {
        if (cancelled) return;
        const st = (e as { status?: number })?.status;
        if (st === 401 || st === 404) {
          setWaitingReq(null);
          setConnectErr("连接请求已失效，请重新发起");
          return;
        }
      }
      if (!cancelled) timer = setTimeout(() => void poll(), 1200);
    };
    timer = setTimeout(() => void poll(), 900);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [waitingReq, onDone]);

  const sendApprovalRequest = async (peer: DiscoveredPeer) => {
    setConnecting(true);
    setConnectErr("");
    try {
      const req = await requestPairApproval(peer.url, {
        localId,
        label: localName ? `${localName}` : "附近设备",
        platform: localPlatform || "unknown",
        persistent,
      });
      setWaitingReq({
        peer,
        requestId: req.request_id,
        pollSecret: req.poll_secret,
        verifyCode: req.verify_code,
        expiresAt: req.expires_at,
        info: req.info,
      });
    } catch (e) {
      const st = (e as { status?: number })?.status;
      if (st === 404) {
        setConnectMode("password");
        setConnectErr("对方版本暂不支持弹窗确认，请输入对方 6 位访问密码");
      } else {
        setConnectErr(errText(e));
      }
    } finally {
      setConnecting(false);
    }
  };

  const connectPeerByPassword = async (peer: DiscoveredPeer) => {
    const clean = password.replace(/[\s-]+/g, "").toUpperCase();
    if (clean.length < 4) return setConnectErr("请输入对方设备上显示的 6 位访问密码");
    setConnecting(true);
    setConnectErr("");
    try {
      const d = await addDevice(peer.url, clean, {
        localId,
        label: localName ? `${localName}（客户端）` : "客户端",
        kind: peer.kind,
        deviceCode: peer.device_code ?? undefined,
        persistent,
        extraRoutes: peer.routes,
      });
      toast(`已连接 ${d.name}${persistent ? "" : "（24 小时临时权限）"}`, "ok");
      onDone();
    } catch (e) {
      const msg = errText(e);
      setConnectErr(msg === "需要有效凭据" ? "访问密码不正确，请核对对方设备" : msg);
    } finally {
      setConnecting(false);
    }
  };

  if (controlOnly || !localClient) {
    return (
      <div className="flex flex-col items-center gap-3 rounded-xl border border-line/70 bg-sunken/35 px-5 py-7 text-center">
        <Wifi className="h-5 w-5 text-muted" aria-hidden />
        <p className="text-[13px] font-medium text-fg">网页端不支持局域网自动扫描</p>
        <p className="text-2xs text-muted">请使用桌面端自动发现附近设备，或直接用「设备码连接」。</p>
        <button type="button" className="btn-outline h-7 px-3 text-xs" onClick={onSwitchCode}>前往设备码连接</button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2 text-2xs text-muted">
        <span className="truncate">
          {scanning
            ? "正在扫描同一 Wi-Fi 与 Tailscale 网络…"
            : `已扫描局域网${tsRunning ? " · Tailscale 在线" : ""}`}
        </span>
        <button type="button" className="btn-ghost h-7 shrink-0 px-2 text-2xs" disabled={scanning} onClick={() => void scan()}>
          {scanning ? <Spinner className="h-3 w-3" /> : <RefreshCw className="h-3 w-3" aria-hidden />}
          重新扫描
        </button>
      </div>

      {scanErr && <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-2xs text-danger">{scanErr}</p>}

      {scanning && peers.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-line/65 bg-sunken/30 py-8 text-2xs text-muted">
          <Spinner />
          <span>搜索附近运行中的 ServiceAgent…</span>
        </div>
      ) : peers.length === 0 ? (
        <div className="flex flex-col items-center gap-2.5 rounded-xl border border-line/65 bg-sunken/30 px-5 py-7 text-center">
          <Wifi className="h-5 w-5 text-faint" aria-hidden />
          <p className="text-[13px] font-medium text-fg">暂未发现附近设备</p>
          <p className="text-2xs text-muted">确认两台设备在同一 Wi-Fi 或同一 Tailscale，或改用「设备码连接」。</p>
          <div className="mt-1 flex items-center gap-2">
            <button type="button" className="btn-outline h-7 px-2.5 text-xs" onClick={() => void scan()}>重新扫描</button>
            <button type="button" className="btn-primary h-7 px-2.5 text-xs" onClick={onSwitchCode}>使用设备码连接</button>
          </div>
        </div>
      ) : (
        <ul className="flex flex-col gap-2">
          {peers.map((peer) => {
            const active = selectedId === peer.device_id;
            const added = knownDeviceIds.has(peer.device_id);
            const waitingThis = waitingReq?.peer.device_id === peer.device_id ? waitingReq : null;
            return (
              <li key={peer.device_id} className="overflow-hidden rounded-xl border border-line/70 bg-panel">
                <div className="flex items-center gap-3 px-3.5 py-2.5">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-sunken text-muted">
                    {platformIconSmall(peer.platform)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[13.5px] font-medium text-fg">{peer.name}</span>
                      {added && <span className="rounded bg-primary-soft px-1.5 py-px text-[10px] font-medium text-primary">已连接</span>}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-2xs text-muted">
                      <span>{peer.kind === "tailscale" ? "Tailscale" : "局域网"}</span>
                      <span className="text-faint">·</span>
                      <span className="tabular-nums">{peer.latency_ms} ms</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className={cx("h-7 shrink-0 px-2.5 text-xs", active ? "btn-ghost" : "btn-outline")}
                    onClick={() => {
                      if (active) {
                        setSelectedId(null);
                        setWaitingReq(null);
                        setConnectErr("");
                      } else {
                        setSelectedId(peer.device_id);
                        setConnectMode("approval");
                        setWaitingReq(null);
                        setPassword("");
                        setPersistent(false);
                        setConnectErr("");
                      }
                    }}
                  >
                    {active ? "收起" : added ? "重连" : "连接"}
                  </button>
                </div>
                {active && (
                  <div className="flex flex-col gap-2.5 border-t border-line/55 bg-sunken/35 px-3.5 py-3">
                    {waitingThis ? (
                      <div className="flex flex-col gap-2.5">
                        <div className="flex items-center justify-between gap-2 rounded-lg border border-primary/25 bg-primary-soft/50 px-3 py-2">
                          <span className="flex items-center gap-2 text-xs font-medium text-fg">
                            <Spinner className="h-3.5 w-3.5 text-primary" />
                            等待对方弹窗点击「允许连接」…
                          </span>
                          <span className="inline-flex items-center gap-1 rounded bg-panel px-2 py-0.5 font-mono text-xs font-semibold tracking-[0.16em] tabular-nums text-fg">
                            <span className="font-sans text-[10px] font-normal tracking-normal text-muted">核对码</span>
                            {waitingThis.verifyCode}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2 text-2xs text-muted">
                          <span>对方屏幕右上角会自动弹出确认卡片，无需抄密码</span>
                          <button type="button" className="btn-ghost h-7 shrink-0 px-2 text-2xs" onClick={() => setWaitingReq(null)}>
                            取消
                          </button>
                        </div>
                      </div>
                    ) : connectMode === "approval" ? (
                      <>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            className="btn-primary h-8 px-3.5 text-xs"
                            disabled={connecting}
                            onClick={() => void sendApprovalRequest(peer)}
                          >
                            {connecting ? <Spinner /> : "请求对方批准"}
                          </button>
                          <button
                            type="button"
                            className="btn-ghost h-8 px-2.5 text-2xs"
                            disabled={connecting}
                            onClick={() => { setConnectMode("password"); setConnectErr(""); }}
                          >
                            对方不在旁？输入 6 位密码
                          </button>
                        </div>
                        <label className="check-row text-2xs text-muted">
                          <input type="checkbox" checked={persistent} onChange={(e) => setPersistent(e.target.checked)} />
                          长期信任此设备（不勾选则 24 小时后自动失效）
                        </label>
                      </>
                    ) : (
                      <form
                        className="flex flex-col gap-2.5"
                        onSubmit={(e) => { e.preventDefault(); void connectPeerByPassword(peer); }}
                      >
                        <div className="flex items-center gap-2">
                          <input
                            className="input h-8 flex-1 font-mono uppercase tracking-[0.14em]"
                            value={password}
                            onChange={(e) => setPassword(formatAccessPassword(e.target.value))}
                            placeholder="输入 6 位访问密码（如 K7M 49P）"
                            autoFocus
                            spellCheck={false}
                            autoCapitalize="characters"
                          />
                          <button type="submit" className="btn-primary h-8 shrink-0 px-3 text-xs" disabled={connecting}>
                            {connecting ? <Spinner /> : "确认连接"}
                          </button>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label className="check-row text-2xs text-muted">
                            <input type="checkbox" checked={persistent} onChange={(e) => setPersistent(e.target.checked)} />
                            长期信任此设备（不勾选则 24 小时后自动失效）
                          </label>
                          <button
                            type="button"
                            className="text-action text-2xs"
                            onClick={() => { setConnectMode("approval"); setConnectErr(""); }}
                          >
                            改用弹窗请求批准
                          </button>
                        </div>
                      </form>
                    )}
                    {connectErr && <p role="alert" className="text-2xs text-danger">{connectErr}</p>}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** UU 远程风格：9 位本机设备码 + 6 位动态访问密码连接（支持一键粘贴自动拆分两格） */
function DeviceCodeConnectPanel({
  onDone,
  localId,
  localName,
  localClient,
}: {
  onDone: () => void;
  localId?: string;
  localName?: string;
  localClient?: ApiClient;
}) {
  const [deviceCode, setDeviceCode] = useState("");
  const [password, setPassword] = useState("");
  const [persistent, setPersistent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const handleSmartPaste = (raw: string): boolean => {
    const parsed = parseDeviceCodePaste(raw);
    if (!parsed) return false;
    setDeviceCode(formatDeviceCode(parsed.deviceCode));
    setPassword(formatAccessPassword(parsed.password));
    setError("");
    return true;
  };

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const { device, temporary } = await connectByDeviceCode(deviceCode, password, {
        localId,
        label: localName ? `${localName}（客户端）` : "客户端",
        persistent,
        localClient,
        controlUrl: CONTROL_URL,
      });
      toast(`已连接 ${device.name}${temporary ? "（24 小时临时权限）" : ""}`, "ok");
      onDone();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="flex flex-col gap-3.5" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <p className="text-2xs text-muted">
        在另一台设备的「设置 › 环境与账号 › 本机设备码」中查看，支持整段复制后直接粘贴自动填充。
      </p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1">
          <span className="text-2xs font-medium text-fg">设备码</span>
          <input
            className="input h-10 font-mono text-[15px] tracking-[0.12em] tabular-nums"
            inputMode="numeric"
            value={deviceCode}
            onChange={(e) => {
              if (!handleSmartPaste(e.target.value)) setDeviceCode(formatDeviceCode(e.target.value));
            }}
            onPaste={(e) => {
              const text = e.clipboardData.getData("text");
              if (handleSmartPaste(text)) e.preventDefault();
            }}
            placeholder="482 910 356"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-2xs font-medium text-fg">访问密码</span>
          <input
            className="input h-10 font-mono text-[15px] uppercase tracking-[0.12em]"
            value={password}
            onChange={(e) => {
              if (!handleSmartPaste(e.target.value)) setPassword(formatAccessPassword(e.target.value));
            }}
            onPaste={(e) => {
              const text = e.clipboardData.getData("text");
              if (handleSmartPaste(text)) e.preventDefault();
            }}
            placeholder="K7M 49P"
            spellCheck={false}
            autoCapitalize="characters"
            autoComplete="off"
          />
        </label>
      </div>
      <label className="check-row text-2xs text-muted">
        <input type="checkbox" checked={persistent} onChange={(e) => setPersistent(e.target.checked)} />
        长期信任此设备（不勾选则 24 小时后自动失效）
      </label>
      {error && <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-2xs leading-relaxed text-danger">{error}</p>}
      <div className="flex justify-end">
        <button type="submit" className="btn-primary h-8 px-4 text-xs" disabled={busy || !deviceCode.trim() || !password.trim()}>
          {busy ? <Spinner /> : "连接设备"}
        </button>
      </div>
    </form>
  );
}

/** 面向开发者的手动直连地址 / SSH 隧道面板（折叠收起在弹窗底部，普通用户无需感知） */
function DirectOrSshPanel({ onDone, localId, localName, localClient }: {
  onDone: () => void; localId?: string; localName?: string; localClient?: ApiClient;
}) {
  const [mode, setMode] = useState<"pair" | "ssh">("pair");
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [sshTarget, setSshTarget] = useState("");
  const [remotePort, setRemotePort] = useState("8787");
  const [sshPort, setSshPort] = useState("22");
  const [sshCode, setSshCode] = useState("");
  const [tunnel, setTunnel] = useState<SshTunnelInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const linkHasCode = /[#&]pair=/.test(address);
  const controlOnly = isControlOnly();

  const submitPair = async () => {
    const parsed = parsePairing(address, code);
    if (!parsed) return setError(address.trim() ? "缺少配对码" : "请填写配对链接或地址");
    setBusy(true);
    setError("");
    try {
      const d = await addDevice(parsed.url, parsed.code, { localId, label: localName ? `${localName}（客户端）` : "客户端" });
      toast(`已添加 ${d.name}`, "ok");
      onDone();
    } catch (e) {
      setError(errText(e) === "需要有效凭据" ? "配对码无效或已过期" : errText(e));
    } finally {
      setBusy(false);
    }
  };

  const submitSsh = async () => {
    if (!localClient) return setError("本机服务未连接");
    if (!sshTarget.trim()) return setError("请填写 SSH 目标（如 user@host）");
    const rPort = Number(remotePort);
    const sPort = Number(sshPort);
    if (!Number.isInteger(rPort) || rPort < 1 || rPort > 65535) return setError("远端端口无效");
    if (!Number.isInteger(sPort) || sPort < 1 || sPort > 65535) return setError("SSH 端口无效");
    setBusy(true);
    setError("");
    try {
      const created = await localClient.createSshTunnel({ target: sshTarget.trim(), remote_port: rPort, ssh_port: sPort });
      setTunnel(created);
      if (sshCode.trim()) {
        const d = await addDevice(created.local_url, sshCode.trim().toUpperCase(), {
          localId,
          kind: "ssh",
          label: localName ? `${localName}（SSH）` : "SSH 客户端",
        });
        toast(`已通过 SSH 连接 ${d.name}`, "ok");
        onDone();
      } else {
        toast(`隧道已建立：${created.local_url}`, "ok");
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const pairTunnel = async () => {
    if (!tunnel) return;
    if (!sshCode.trim()) return setError("请输入目标设备的配对码");
    setBusy(true);
    setError("");
    try {
      const d = await addDevice(tunnel.local_url, sshCode.trim().toUpperCase(), {
        localId,
        kind: "ssh",
        label: localName ? `${localName}（SSH）` : "SSH 客户端",
      });
      toast(`已通过 SSH 连接 ${d.name}`, "ok");
      onDone();
    } catch (e) {
      setError(errText(e) === "需要有效凭据" ? "配对码无效或已过期" : errText(e));
    } finally {
      setBusy(false);
    }
  };

  const manualSshCmd = `ssh -N -L 8788:127.0.0.1:${remotePort || "8787"} ${sshTarget.trim() || "user@host"}`;

  return (
    <div className="flex flex-col gap-3">
      <div className="seg self-start" role="tablist" aria-label="直连方式">
        <button type="button" role="tab" aria-selected={mode === "pair"} className={cx("seg-item", mode === "pair" && "seg-on")} onClick={() => { setMode("pair"); setError(""); }}>
          局域网 / Tailscale / 公网
        </button>
        <button type="button" role="tab" aria-selected={mode === "ssh"} className={cx("seg-item", mode === "ssh" && "seg-on")} onClick={() => { setMode("ssh"); setError(""); }}>
          SSH 端口转发
        </button>
      </div>
      {mode === "pair" ? (
        <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void submitPair(); }}>
          <label className="flex flex-col gap-1">
            <span className="text-2xs font-medium text-fg">配对链接或直连地址</span>
            <input className="input" value={address} onChange={(e) => setAddress(e.target.value)}
              placeholder="https://node.ts.net/#pair=… 或 192.168.1.30:8787" spellCheck={false} autoCapitalize="off" />
          </label>
          {!linkHasCode && (
            <label className="flex flex-col gap-1">
              <span className="text-2xs font-medium text-fg">配对码</span>
              <input className="input font-mono uppercase tracking-wider" value={code} onChange={(e) => setCode(e.target.value)}
                placeholder="XXXXX-XXXXX" spellCheck={false} autoCapitalize="characters" />
            </label>
          )}
          {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
          <div className="flex justify-end">
            <button type="submit" className="btn-primary" disabled={busy}>{busy ? <Spinner /> : "连接"}</button>
          </div>
        </form>
      ) : controlOnly ? (
        <div className="flex flex-col gap-2.5">
          <p className="text-2xs text-muted">在本地终端建立 SSH 端口转发后，通过桌面端连接 <code className="font-mono">http://127.0.0.1:8788</code>：</p>
          <div className="flex items-center gap-2 rounded-lg border border-line/60 bg-sunken px-2.5 py-1.5">
            <code className="min-w-0 flex-1 truncate font-mono text-2xs text-fg">{manualSshCmd}</code>
            <CopyButton text={manualSshCmd} />
          </div>
        </div>
      ) : (
        <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void (tunnel ? pairTunnel() : submitSsh()); }}>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[minmax(0,1fr)_88px_72px]">
            <label className="flex flex-col gap-1">
              <span className="text-2xs font-medium text-fg">SSH 目标</span>
              <input className="input font-mono" value={sshTarget} onChange={(e) => setSshTarget(e.target.value)}
                placeholder="user@host" disabled={!!tunnel} spellCheck={false} autoCapitalize="off" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-2xs font-medium text-fg">远端端口</span>
              <input className="input font-mono" value={remotePort} onChange={(e) => setRemotePort(e.target.value)} disabled={!!tunnel} />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-2xs font-medium text-fg">SSH 端口</span>
              <input className="input font-mono" value={sshPort} onChange={(e) => setSshPort(e.target.value)} disabled={!!tunnel} />
            </label>
          </div>
          {tunnel && (
            <div className="rounded-lg border border-ok/40 bg-ok/5 px-2.5 py-2 text-2xs text-fg">
              隧道已就绪：<code className="font-mono">{tunnel.local_url}</code>
              {tunnel.device_name && <span className="text-muted"> · {tunnel.device_name}</span>}
            </div>
          )}
          <label className="flex flex-col gap-1">
            <span className="text-2xs font-medium text-fg">目标配对码（在远端运行 <code className="font-mono">python -m core.connector pair</code> 获取）</span>
            <input className="input font-mono uppercase tracking-wider" value={sshCode} onChange={(e) => setSshCode(e.target.value)}
              placeholder="XXXXX-XXXXX" spellCheck={false} autoCapitalize="characters" />
          </label>
          {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
          <div className="flex justify-end gap-2">
            {tunnel && <button type="button" className="btn-ghost" onClick={() => { setTunnel(null); setError(""); }}>重设</button>}
            <button type="submit" className="btn-primary" disabled={busy}>{busy ? <Spinner /> : tunnel ? "配对并连接" : "建立隧道"}</button>
          </div>
        </form>
      )}
    </div>
  );
}

function AddEnvironmentModal({
  open,
  initialTab = "account",
  onClose,
  localId,
  localName,
  localPlatform,
  localClient,
  knownDeviceIds,
}: {
  open: boolean;
  initialTab?: AddTab;
  onClose: () => void;
  localId?: string;
  localName?: string;
  localPlatform?: string;
  localClient?: ApiClient;
  knownDeviceIds: Set<string>;
}) {
  const [tab, setTab] = useState<AddTab>(initialTab);
  const [subTab, setSubTab] = useState<AccountDeviceSubTab>("computer");
  const st = useEnrollState();
  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setSubTab("computer");
    }
  }, [open, initialTab]);
  const who = st.account ? `登录同一账号 ${st.account.contact_email ?? st.account.display_name}` : "登录同一个账号";
  return (
    <Modal open={open} onClose={onClose} title="添加环境" width={540}>
      <div className="flex flex-col gap-4">
        <div className="seg self-start" role="tablist" aria-label="添加方式">
          {ADD_TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              className={cx("seg-item gap-1.5", tab === t.key && "seg-on")}
              onClick={() => setTab(t.key)}
            >
              {t.icon}{t.label}
            </button>
          ))}
        </div>
        <div role="tabpanel" className="min-h-[200px]">
          {tab === "account" && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="设备类型">
                {ACCOUNT_SUB_TABS.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    role="tab"
                    aria-selected={subTab === t.key}
                    onClick={() => setSubTab(t.key)}
                    className={cx(
                      "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors",
                      subTab === t.key
                        ? "border-primary/40 bg-primary-soft text-primary"
                        : "border-line/70 bg-panel text-muted hover:bg-hover hover:text-fg",
                    )}
                  >
                    {t.icon}{t.label}
                  </button>
                ))}
              </div>
              {subTab === "computer" && (
                <div className="flex flex-col gap-3.5">
                  <Steps items={["在另一台 Mac 或 Windows 电脑上打开桌面端", who, "自动出现在连接拓扑中，优先局域网 / Tailscale 直连"]} />
                  {!st.account && <a className="btn-primary self-start" href={href("account")} onClick={onClose}>登录账号</a>}
                </div>
              )}
              {subTab === "server" && <VpsBind />}
              {subTab === "phone" && (
                <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
                  <div className="w-fit shrink-0 rounded-xl bg-white p-3"><QRCode value={CONTROL_URL} size={136} label="手机端网址二维码" /></div>
                  <div className="flex min-w-0 flex-1 flex-col gap-3">
                    <Steps items={["用手机相机扫码打开网页版", who, "回到这里批准手机"]} />
                    <div className="flex items-center gap-2 rounded-lg border border-line/60 bg-sunken px-2.5 py-1.5">
                      <code className="min-w-0 flex-1 truncate font-mono text-2xs text-muted">{CONTROL_URL.replace("https://", "")}</code>
                      <CopyButton text={CONTROL_URL} />
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
          {tab === "nearby" && (
            <NearbyDiscoveryPanel
              onDone={onClose}
              onSwitchCode={() => setTab("code")}
              localId={localId}
              localName={localName}
              localPlatform={localPlatform}
              localClient={localClient}
              knownDeviceIds={knownDeviceIds}
            />
          )}
          {tab === "code" && (
            <DeviceCodeConnectPanel onDone={onClose} localId={localId} localName={localName} localClient={localClient} />
          )}
        </div>

        {/* 开发者高级兜底：默认折叠，普通用户不接触 IP / 端口 / SSH */}
        <details className="border-t border-line/55 pt-3">
          <summary className="cursor-pointer select-none text-2xs text-muted transition-colors hover:text-fg">
            高级：手动填写地址或 SSH 端口转发
          </summary>
          <div className="mt-3">
            <DirectOrSshPanel onDone={onClose} localId={localId} localName={localName} localClient={localClient} />
          </div>
        </details>
      </div>
    </Modal>
  );
}

/** UU 远程风格「本机设备码」卡片：展示 9 位固定设备码 + 6 位动态访问密码，一键复制/刷新/开关 */
function DeviceAccessCodeCard() {
  const { connections } = useDevices();
  const servers = connections.filter((c) => c.enabled && !c.isRemoteOnly && c.status.phase === "online" && c.scopes.includes("operate"));
  const [picked, setPicked] = useState<DeviceKey | null>(null);
  const conn = (picked ? servers.find((c) => c.key === picked) : undefined) ?? servers.find((c) => c.isLocal) ?? servers[0];
  const [info, setInfo] = useState<DeviceAccessCodeInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = async (target: typeof conn) => {
    if (!target) return;
    setLoading(true);
    try {
      setInfo(await target.client.accessCode());
    } catch {
      setInfo(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!conn) {
      setInfo(null);
      return;
    }
    void load(conn);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn?.key, conn?.generation]);

  if (!conn || (!loading && !info)) return null;

  const update = async (patch: { enabled?: boolean; refresh_password?: boolean }, okMsg: string) => {
    if (busy) return;
    setBusy(true);
    try {
      setInfo(await conn.client.updateAccessCode(patch));
      toast(okMsg, "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const formattedCode = info ? formatDeviceCode(info.device_code) : "—";
  const formattedPwd = info ? formatAccessPassword(info.password) : "—";
  const copyBothText = info ? `设备码：${formattedCode}\n访问密码：${formattedPwd}` : "";

  return (
    <SettingsSection
      id="setting-device-access-code"
      title={conn.isLocal ? "本机设备码" : `设备码 · ${conn.name}`}
      titleAction={
        servers.length > 1 ? (
          <DeviceScopeSelect page="account" device={conn.key} onChange={setPicked} />
        ) : undefined
      }
      headerAction={
        info ? (
          <div className="flex items-center gap-2">
            <span className="text-2xs text-muted">{info.enabled ? "允许连接" : "已暂停"}</span>
            <Switch
              checked={info.enabled}
              disabled={busy}
              onChange={(v) => void update({ enabled: v }, v ? "已开启设备码连接" : "已关闭设备码连接")}
              label="允许通过设备码连接"
            />
          </div>
        ) : undefined
      }
    >
      {loading && !info ? (
        <div className="flex justify-center py-6 text-muted"><Spinner /></div>
      ) : !info ? null : (
        <>
          <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
            <div className="flex items-center justify-between gap-2 rounded-lg border border-line/65 bg-sunken/50 px-3.5 py-2.5">
              <div className="min-w-0">
                <div className="text-[11px] text-muted">设备码</div>
                <div className="mt-0.5 font-mono text-[18px] font-semibold tracking-[0.12em] tabular-nums text-fg">
                  {formattedCode}
                </div>
              </div>
              <CopyButton text={formattedCode} label="复制" />
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-line/65 bg-sunken/50 px-3.5 py-2.5">
              <div className="min-w-0">
                <div className="text-[11px] text-muted">临时访问密码</div>
                <div className={cx("mt-0.5 font-mono text-[18px] font-semibold tracking-[0.12em] tabular-nums", info.enabled ? "text-fg" : "text-faint")}>
                  {info.enabled ? formattedPwd : "••• •••"}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  title="刷新临时访问密码"
                  aria-label="刷新临时访问密码"
                  disabled={busy || !info.enabled}
                  onClick={() => void update({ refresh_password: true }, "已刷新访问密码")}
                  className="icon-btn h-7 w-7"
                >
                  {busy ? <Spinner className="h-3.5 w-3.5" /> : <RefreshCw className="h-3.5 w-3.5" aria-hidden />}
                </button>
                {info.enabled && <CopyButton text={formattedPwd} label="复制" />}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 bg-sunken/30 px-4 py-2.5 text-2xs text-muted">
            <span className="min-w-0 flex-1">
              在另一台设备点「添加环境 › 设备码连接」输入上方信息即可接入（默认 24 小时临时权限）
            </span>
            {info.enabled && (
              <button
                type="button"
                className="btn-outline h-7 shrink-0 px-2.5 text-2xs"
                onClick={() => {
                  void platform().clipboard.writeText(copyBothText).then(
                    () => toast("已复制设备码与访问密码", "ok"),
                    () => toast("复制失败", "error"),
                  );
                }}
              >
                <Copy className="h-3 w-3" aria-hidden />复制全部
              </button>
            )}
          </div>
        </>
      )}
    </SettingsSection>
  );
}

// ---------------------------------------------------------------- 环境

function DeviceRoutesModal({ device, status, onClose }: {
  device: SavedDevice | null; status?: DeviceStatus; onClose: () => void;
}) {
  const [url, setUrl] = useState("");
  const [code, setCode] = useState("");
  const [kind, setKind] = useState<"auto" | RouteKind>("auto");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (device) {
      setUrl("");
      setCode("");
      setKind("auto");
      setError("");
    }
  }, [device?.id]);
  if (!device) return null;
  const allRoutes = routesOf(device);
  const manualRoutes = allRoutes.filter((r) => !r.learned && r.kind !== "connect");
  const move = (targetUrl: string, delta: -1 | 1) => {
    const idx = manualRoutes.findIndex((r) => r.url === targetUrl);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= manualRoutes.length) return;
    const copy = manualRoutes.map((r) => r.url);
    [copy[idx], copy[nextIdx]] = [copy[nextIdx], copy[idx]];
    reorderDeviceRoutes(device.id, copy);
    toast("已更新线路优先级", "ok");
  };
  const remove = (r: DeviceRoute) => {
    try {
      removeDeviceRoute(device.id, r.url);
      toast("已移除线路", "ok");
    } catch (e) {
      toast(errText(e), "error");
    }
  };
  const add = async () => {
    const parsed = parsePairing(url, code);
    const targetUrl = parsed?.url ?? url.trim();
    const pairCode = parsed?.code ?? code.trim();
    if (!targetUrl) return setError("请填写线路地址");
    setBusy(true);
    setError("");
    try {
      await addDeviceRoute(device.id, targetUrl, {
        ...(kind !== "auto" ? { kind } : {}),
        ...(pairCode ? { code: pairCode } : {}),
      });
      setUrl("");
      setCode("");
      toast("已添加线路", "ok");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={!!device} onClose={onClose} title={`${device.name} · 连接线路`} width={500}>
      <div className="flex flex-col gap-4">
        <div className="overflow-hidden rounded-xl border border-line/60 [&>*+*]:border-t [&>*+*]:border-line/50">
          {allRoutes.map((r) => {
            const active = status?.phase === "online" && (status.activeUrl === r.url || (r.kind === "connect" && status.routeKind === "connect"));
            const manualIdx = manualRoutes.findIndex((m) => m.url === r.url);
            const isManual = manualIdx >= 0;
            return (
              <div key={`${r.kind}:${r.url}`} className="flex items-center justify-between gap-2 px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-sm font-medium text-fg">{ROUTE_TEXT[r.kind]}</span>
                    {active && <span className="rounded bg-ok/15 px-1.5 py-px text-[10px] font-medium text-ok">在用</span>}
                    {r.learned && <span className="rounded bg-sunken px-1.5 py-px text-[10px] text-muted">自动发现</span>}
                  </div>
                  <p className="truncate font-mono text-2xs text-muted">{r.kind === "connect" ? "端到端加密云中继" : r.url}</p>
                </div>
                {isManual && (
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button type="button" className="icon-btn h-7 w-7" aria-label="提高优先级" disabled={manualIdx === 0} onClick={() => move(r.url, -1)}>
                      <ArrowUp className="h-3.5 w-3.5" />
                    </button>
                    <button type="button" className="icon-btn h-7 w-7" aria-label="降低优先级" disabled={manualIdx === manualRoutes.length - 1} onClick={() => move(r.url, 1)}>
                      <ArrowDown className="h-3.5 w-3.5" />
                    </button>
                    <button type="button" className="icon-btn h-7 w-7 text-danger" aria-label="删除线路" onClick={() => remove(r)}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <form className="flex flex-col gap-2.5 border-t border-line/50 pt-3" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-2xs font-medium text-fg">添加新线路</span>
            <Select
              aria-label="线路类型"
              className="h-7 min-w-[108px] py-0 text-2xs"
              value={kind}
              onChange={(v) => setKind(v as "auto" | RouteKind)}
              options={[
                { value: "auto", label: "自动识别" },
                { value: "lan", label: "局域网" },
                { value: "tailscale", label: "Tailscale" },
                { value: "direct", label: "公网直连" },
                { value: "ssh", label: "SSH 转发" },
              ]}
            />
          </div>
          <input className="input" value={url} onChange={(e) => setUrl(e.target.value)}
            placeholder="https://node.ts.net 或 http://192.168.1.30:8787" spellCheck={false} autoCapitalize="off" />
          {!device.token && !/[#&]pair=/.test(url) && (
            <input className="input font-mono uppercase tracking-wider" value={code} onChange={(e) => setCode(e.target.value)}
              placeholder="首次添加直连线路需填配对码（XXXXX-XXXXX）" spellCheck={false} autoCapitalize="characters" />
          )}
          {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-ghost" onClick={onClose}>关闭</button>
            <button type="submit" className="btn-primary" disabled={busy}>{busy ? <Spinner /> : "添加线路"}</button>
          </div>
        </form>
      </div>
    </Modal>
  );
}

function DeviceMenu({ device, cloud, canRemove, onManageRoutes }: {
  device: SavedDevice; cloud?: CloudDevice; canRemove: boolean; onManageRoutes: () => void;
}) {
  const [open, setOpen] = useState(false);
  const cloudOnly = !!cloud && !device.token;
  return (
    <div className="relative">
      <button className="icon-btn h-7 w-7" aria-label={`${device.name} 更多操作`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Ellipsis className="h-4 w-4" />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} className="right-0 top-full z-20 mt-1 w-48">
        {device.enabled && <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setOpen(false); go("models", undefined, device.id); }}>
          <SlidersHorizontal className="h-4 w-4" />管理设置
        </button>}
        <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setOpen(false); onManageRoutes(); }}>
          <Route className="h-4 w-4" />管理线路
        </button>
        {!cloudOnly && <>
          <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setOpen(false); void platform().clipboard.writeText(device.url).then(() => toast("已复制地址", "ok")); }}>
            <Copy className="h-4 w-4" />复制地址
          </button>
          <button className="popover-action text-danger" role="menuitem" tabIndex={-1} onClick={() => {
            setOpen(false);
            if (window.confirm(`从这台客户端移除「${device.name}」？\n会忘记它的凭据，需重新配对才能再连。只想暂停可以关闭开关。`)) forgetDevice(device.id);
          }}>
            <Trash2 className="h-4 w-4" />忘记设备
          </button>
        </>}
        {cloud && canRemove && (
          <button className="popover-action text-danger" role="menuitem" tabIndex={-1} onClick={() => {
            setOpen(false);
            if (window.confirm(`把「${device.name}」移出信任组？\n它会立即断开，所有设备都不再信任它，需重新登录并批准才能再连。`)) {
              void revokeMember(cloud.public_key).then(() => toast(`已移出 ${device.name}`, "ok"), (e) => toast(accountError(e), "error"));
            }
          }}>
            <UserMinus className="h-4 w-4" />移出信任组
          </button>
        )}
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
  const phase = status?.phase ?? "connecting";
  const parts: string[] = [];
  if (phase === "online") {
    const host = safeHost(status?.activeUrl || device.url);
    parts.push(status?.routeKind === "connect" ? "端到端加密" : host || routeText(device.url, status));
    const total = routesOf(device).length;
    if (total > 1) parts.push(`${total} 条线路`);
  } else {
    parts.push(PHASE_TEXT[phase]);
    if ((phase === "offline" || phase === "disabled") && status?.lastSeen) parts.push(`${ago(status.lastSeen)}在线`);
  }
  return parts.join(" · ");
}

// ---------------------------------------------------------------- 拓扑模型（纯函数，地图、列表与单测共用）
// 左列全部客户端（当前客户端置顶 + 其他遥控端 + 局域网访客），右列全部 AI 服务端（含待批准请求）。
// 连线 = 客户端 ↔ 服务端的真实连接关系：当前客户端用实时路线与延迟；其他遥控端按信任组 targets 连向服务端、按双方在线态决定线型；
// 局域网访客只连向它实际归属的宿主服务端（host_device_id）。

export type WireState = "in-use" | "trying" | "down" | "refused" | "off";

export interface TopoServer {
  /** 选择键：local / 设备 ID / req:<请求 ID> */
  id: string;
  /** 与 targets、host_device_id 匹配用的设备 ID */
  deviceId?: string | null;
  name: string;
  /** 账号目录或实时连接给出的在线态，决定其他客户端到它的线型 */
  online: boolean;
  /** 当前客户端到它的实时线路 */
  selfWire: WireState;
  /** 本机 / 云中继 · 540 ms / 局域网 / Tailscale / 公网直连 · 离线 / 待批准 */
  selfLabel: string;
  /** 连接方式标识，用于地图连线中点展示图标与远端客户端默认路线 */
  routeKind?: RouteKind;
  pending?: boolean;
  local?: boolean;
  // 以下仅用于展示
  icon?: ReactNode;
  sub?: string;
  dot?: StatusDot;
  bad?: boolean;
  dim?: boolean;
}

export type TopoClientKind = "self" | "remote" | "lan_guest";
export interface TopoClient {
  id: string;
  kind: TopoClientKind;
  name: string;
  platform: string;
  online: boolean;
  scopes: string[];
  targets: "*" | string[];
  connections: number;
  lastSeen?: number;
  hostDeviceId?: string | null;
  hostName?: string | null;
  endpoint?: CloudEndpoint;
  member?: AccountMember;
}
export interface TopoLink { id: string; from: string; to: string; wire: WireState; label: string; routeKind?: RouteKind }
export interface Topology { clients: TopoClient[]; servers: TopoServer[]; links: TopoLink[] }

export const SELF_CLIENT = "self";

export interface TopologyInput {
  self: { key: string | null; name: string; platform: string; endpoint?: CloudEndpoint };
  endpoints: CloudEndpoint[];
  members: AccountMember[];
  servers: TopoServer[];
}

const cleanLabel = (raw?: string | null) => {
  const s = raw?.trim();
  return s && !/^[0-9a-f]{32}$/i.test(s) ? s : null;
};

export function buildTopology({ self, endpoints, members, servers }: TopologyInput): Topology {
  const memberByKey = new Map(members.map((m) => [m.public_key, m]));
  const selfMember = self.key ? memberByKey.get(self.key) : undefined;
  const me: TopoClient = {
    id: SELF_CLIENT,
    kind: "self",
    name: self.name,
    platform: self.platform,
    online: true,
    scopes: selfMember?.scopes ?? self.endpoint?.scopes ?? ["read", "operate"],
    targets: selfMember?.targets ?? "*",
    connections: 1,
    endpoint: self.endpoint,
    member: selfMember,
  };
  const remotes: TopoClient[] = [];
  const guests: TopoClient[] = [];
  for (const ep of endpoints) {
    if (isLanGuestEndpoint(ep)) {
      guests.push({
        id: `lan:${ep.session_id || ep.key_fp}`, kind: "lan_guest", name: ep.name, platform: ep.platform, online: ep.online, scopes: ep.scopes,
        targets: ep.host_device_id ? [ep.host_device_id] : [], connections: ep.connections,
        lastSeen: ep.last_seen_at ? ms(ep.last_seen_at) : undefined, hostDeviceId: ep.host_device_id ?? null, hostName: ep.host_name ?? null, endpoint: ep,
      });
      continue;
    }
    if (ep.role !== "remote" || (self.key && ep.public_key === self.key)) continue;
    const m = memberByKey.get(ep.public_key);
    remotes.push({
      id: `ep:${ep.key_fp}`, kind: "remote", name: ep.name, platform: ep.platform, online: ep.online, scopes: m?.scopes ?? ep.scopes,
      targets: m?.targets ?? ep.targets ?? "*", connections: ep.connections, lastSeen: ep.last_seen_at ? ms(ep.last_seen_at) : undefined, endpoint: ep, member: m,
    });
  }
  // 旧版目录没有端点列表时，用信任组成员兜底：没有设备 ID 的成员即遥控端（在线态未知，按离线画虚线）
  if (!endpoints.length) {
    for (const m of members) {
      if (m.public_key === self.key || m.kind === "device" || (m.device_id && m.kind !== "client")) continue;
      remotes.push({
        id: `m:${m.public_key}`, kind: "remote", name: cleanLabel(m.label) ?? "未命名遥控端", platform: m.platform ?? "", online: false,
        scopes: m.scopes, targets: m.targets, connections: 0, member: m,
      });
    }
  }
  remotes.sort((a, b) => Number(b.online) - Number(a.online));

  const links: TopoLink[] = servers.map((s) => ({
    id: `${SELF_CLIENT}>${s.id}`,
    from: SELF_CLIENT,
    to: s.id,
    wire: s.selfWire,
    label: s.selfLabel,
    routeKind: s.routeKind,
  }));
  const active = servers.filter((s) => !s.pending);
  for (const c of remotes) {
    for (const s of active) {
      if (c.endpoint?.device_id && c.endpoint.device_id === s.deviceId) continue;
      if (c.targets !== "*" && !(s.deviceId && c.targets.includes(s.deviceId))) continue;
      const live = c.online && s.online;
      const remoteKind: RouteKind = s.routeKind && s.routeKind !== "loopback" ? s.routeKind : "connect";
      const routeName = ROUTE_TEXT[remoteKind];
      links.push({
        id: `${c.id}>${s.id}`,
        from: c.id,
        to: s.id,
        wire: live ? "in-use" : "down",
        routeKind: remoteKind,
        label: live ? routeName : `${routeName} · 离线`,
      });
    }
  }
  for (const g of guests) {
    const host = g.hostDeviceId ? active.find((s) => s.deviceId === g.hostDeviceId) : undefined;
    if (!host) continue;
    const live = g.online && host.online;
    links.push({
      id: `${g.id}>${host.id}`,
      from: g.id,
      to: host.id,
      wire: live ? "in-use" : "down",
      routeKind: "lan",
      label: live ? "局域网" : "局域网 · 离线",
    });
  }
  return { clients: [me, ...remotes, ...guests], servers, links };
}

export type TopoSide = "client" | "server";
export type TopoSelection = { side: TopoSide; id: string } | null;
export interface TopoFocus {
  /** 聚焦的节点：显式选中的节点，否则默认是当前客户端 */
  anchor: { side: TopoSide; id: string };
  /** 是否为用户显式选中（决定是否展示详情操作条） */
  explicit: boolean;
  clients: Set<string>;
  servers: Set<string>;
  links: Set<string>;
}

/** 双向高亮：选客户端 → 高亮它的全部连线与右侧服务端；选服务端 → 高亮连向它的全部客户端；未选 → 聚焦当前客户端 */
export function topologyFocus(t: Topology, sel: TopoSelection): TopoFocus {
  const exists = !!sel && (sel.side === "client" ? t.clients : t.servers).some((n) => n.id === sel.id);
  const anchor = exists ? sel! : { side: "client" as const, id: SELF_CLIENT };
  const links = t.links.filter((l) => (anchor.side === "client" ? l.from : l.to) === anchor.id);
  return {
    anchor,
    explicit: exists,
    links: new Set(links.map((l) => l.id)),
    clients: new Set(anchor.side === "client" ? [anchor.id] : links.map((l) => l.from)),
    servers: new Set(anchor.side === "server" ? [anchor.id] : links.map((l) => l.to)),
  };
}

/** 再次点击已选节点 → 回到默认聚焦 */
export const toggleSelection = (cur: TopoSelection, next: { side: TopoSide; id: string }): TopoSelection =>
  cur && cur.side === next.side && cur.id === next.id ? null : next;

// ---------------------------------------------------------------- 地图（参照 T3 EnvironmentsMap / FleetCanvas）
// 线型表示状态：在用 = 绿色实线，离线 = 虚线，授权失效 = 红色虚线，待批准 = 黄色点线。
// 底层常驻一层退暗的细线保留全局关系；聚焦的连线在上层以状态色加粗淡入，只显示聚焦连线的路线标签，节点多时也不互相遮挡。

const WIRE: Record<WireState, { cls: string; width: number; dash?: string; pill: string }> = {
  "in-use": { cls: "text-ok", width: 2, pill: "border-ok/60 font-medium text-fg" },
  trying: { cls: "text-warn", width: 1.5, dash: "1 4", pill: "border-warn/60 text-warn" },
  down: { cls: "text-muted", width: 1.5, dash: "4 4", pill: "border-dashed border-input-line text-muted" },
  refused: { cls: "text-danger", width: 1.5, dash: "4 4", pill: "border-dashed border-danger/60 text-danger" },
  off: { cls: "text-faint", width: 1.25, dash: "4 4", pill: "border-dashed border-input-line text-faint" },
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
/** 当前客户端到某服务端的路线标签：始终体现连接方式（本机 / 局域网 / Tailscale / 公网直连 / SSH 隧道 / 云中继） */
function selfRouteLabel(route: string, enabled: boolean, st?: DeviceStatus) {
  if (!enabled) return `${route} · 已关闭`;
  switch (st?.phase) {
    case "online": return st.latencyMs !== undefined && st.routeKind !== "loopback" ? `${route} · ${st.latencyMs} ms` : route;
    case "unauthorized": case "mismatch": return `${route} · 授权失效`;
    case "offline": return `${route} · 离线`;
    case "disabled": return `${route} · 已关闭`;
    default: return `${route} · 连接中`;
  }
}

/** 与地图连线同款的当前连接方式标签（列表行、本机行与详情条共用） */
function RoutePill({ wire, label, routeKind, onClick, title }: {
  wire: WireState; label: string; routeKind?: RouteKind; onClick?: () => void; title?: string;
}) {
  const cls = cx(
    "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border bg-panel px-2 py-px text-[11px] leading-4 tabular-nums shadow-[0_1px_2px_rgb(0_0_0/0.04)]",
    WIRE[wire].pill,
    onClick && "cursor-pointer transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
  );
  const inner = (
    <>
      <RouteKindIcon kind={routeKind} />
      <span>{label}</span>
    </>
  );
  if (onClick) {
    return (
      <button type="button" className={cls} onClick={onClick} title={title ?? "查看或管理连接线路"}>
        {inner}
      </button>
    );
  }
  return <span className={cls} title={title}>{inner}</span>;
}

const NODE_W = 224, NODE_H = 56, COL_GAP = 216, ROW_GAP = 14, PAD_X = 20, PAD_Y = 14, HEAD = 30;
const colSpan = (n: number) => Math.max(n, 1) * (NODE_H + ROW_GAP) - ROW_GAP;
const EASE = "duration-200 ease-out motion-reduce:transition-none";

type NodeState = "anchor" | "related" | "dim";

function MapNode({ left, top, icon, dot, name, sub, subCls, badge, self, dashed, state, onClick }: {
  left: number; top: number; icon: ReactNode; dot?: StatusDot; name: string; sub: string; subCls?: string; badge?: ReactNode;
  self?: boolean; dashed?: boolean; state: NodeState; onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={state === "anchor"}
      title={`${name} · ${sub}`}
      onClick={(e) => { e.stopPropagation(); onClick(); }}
      className={cx(
        "absolute flex items-center gap-2.5 rounded-lg border px-2.5 text-left shadow-[0_1px_2px_rgb(0_0_0/0.04)] transition-[opacity,border-color,box-shadow,background-color]",
        EASE,
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
        self ? "bg-primary-soft/70 hover:bg-primary-soft" : "bg-panel hover:bg-hover",
        state === "anchor"
          ? "border-primary ring-[3px] ring-primary/15"
          : state === "related"
            ? self ? "border-primary/60" : "border-fg/25"
            : self ? "border-primary/40" : "border-line",
        state === "dim" && "opacity-40 hover:opacity-100",
        dashed && "border-dashed",
      )}
      style={{ left, top, width: NODE_W, height: NODE_H }}
    >
      <DeviceIconBadge icon={icon} dot={dot} tone={self ? "self" : undefined} />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-sm font-medium text-fg">{name}</span>
          {badge}
        </span>
        <span className={cx("block truncate text-2xs", subCls ?? "text-muted")}>{sub}</span>
      </span>
    </button>
  );
}

function TopologyMap({ topo, focus, onSelect, onAdd, onManageRoutes }: {
  topo: Topology; focus: TopoFocus; onSelect: (sel: TopoSelection) => void; onAdd: () => void; onManageRoutes?: (serverId: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setWidth(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const { clients, servers } = topo;
  const inner = colSpan(Math.max(clients.length, servers.length, 1));
  const content = NODE_W * 2 + COL_GAP;
  const height = PAD_Y * 2 + HEAD + inner;
  const scale = Math.min(1, (width - PAD_X * 2) / content);
  const ox = Math.max(PAD_X, (width - content * scale) / 2);
  const top = (n: number) => PAD_Y + HEAD + (inner - colSpan(n)) / 2;
  const cTop = top(clients.length), sTop = top(servers.length);
  const cIndex = new Map(clients.map((c, i) => [c.id, i]));
  const sIndex = new Map(servers.map((s, i) => [s.id, i]));
  const x1 = NODE_W, x2 = NODE_W + COL_GAP, mx = (x1 + x2) / 2;
  const wires = topo.links.flatMap((l) => {
    const ci = cIndex.get(l.from), si = sIndex.get(l.to);
    if (ci === undefined || si === undefined) return [];
    const y1 = cTop + ci * (NODE_H + ROW_GAP) + NODE_H / 2;
    const y2 = sTop + si * (NODE_H + ROW_GAP) + NODE_H / 2;
    return [{ ...l, y1, y2, d: `M${x1} ${y1}C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`, on: focus.links.has(l.id) }];
  });
  const stateOf = (side: TopoSide, id: string): NodeState =>
    focus.anchor.side === side && focus.anchor.id === id ? "anchor" : (side === "client" ? focus.clients : focus.servers).has(id) ? "related" : "dim";
  const liveSelf = topo.links.filter((l) => l.from === SELF_CLIENT && !l.to.startsWith("req:"));
  const selfLinks = { live: liveSelf.filter((l) => l.wire === "in-use").length, total: liveSelf.length };
  const pendingCount = servers.filter((s) => s.pending).length;
  return (
    <div
      ref={box}
      role="group"
      aria-label="全网多端连接拓扑"
      className="relative select-none overflow-hidden bg-[radial-gradient(rgb(var(--line)/0.9)_1px,transparent_1px)] [background-size:16px_16px]"
      style={{ height: height * scale }}
      onClick={() => onSelect(null)}
      onKeyDown={(e) => { if (e.key === "Escape") onSelect(null); }}
    >
      <div className="absolute left-0 top-0 origin-top-left" style={{ transform: `translate(${ox}px,0) scale(${scale})`, width: content, height }}>
        {/* 列标题 */}
        <p className="absolute flex items-baseline gap-1.5 text-2xs font-medium text-muted" style={{ left: 2, top: PAD_Y }}>
          客户端<span className="tabular-nums text-faint">{clients.length}</span>
        </p>
        <p className="absolute flex items-baseline gap-1.5 text-2xs font-medium text-muted" style={{ left: x2 + 2, top: PAD_Y }}>
          AI 服务端<span className="tabular-nums text-faint">{servers.length - pendingCount}</span>
          {pendingCount > 0 && <span className="text-warn">· {pendingCount} 个待批准</span>}
        </p>
        <svg className="pointer-events-none absolute left-0 top-0 overflow-visible" width={content} height={height} aria-hidden>
          {/* 底层：全部关系的退暗细线 */}
          <g className="text-faint" opacity={0.28}>
            {wires.map((w) => (
              <path key={w.id} d={w.d} fill="none" stroke="currentColor" strokeWidth={1} strokeDasharray={w.wire === "in-use" ? undefined : WIRE[w.wire].dash} />
            ))}
          </g>
          {/* 上层：聚焦的连线以状态色加粗淡入 */}
          {wires.map((w) => (
            <g key={w.id} className={cx(WIRE[w.wire].cls, "transition-opacity", EASE)} style={{ opacity: w.on ? 1 : 0 }}>
              <path d={w.d} fill="none" stroke="currentColor" strokeWidth={WIRE[w.wire].width} strokeDasharray={WIRE[w.wire].dash} strokeLinecap="round" />
              <circle cx={x1} cy={w.y1} r={2.75} fill="currentColor" />
              <circle cx={x2} cy={w.y2} r={2.75} fill="currentColor" />
            </g>
          ))}
        </svg>
        {/* 连线中点展示连接方式胶囊：聚焦连线清晰显示，点击远端服务端连线可直接管理线路；中点接近时沿曲线错开 */}
        {(() => {
          const showAmbient = wires.length <= 6;
          const visible = wires.filter((w) => w.on || showAmbient);
          // 计算三次贝塞尔曲线上参数 t 的坐标（与 SVG path M x1 y1 C mx y1 mx y2 x2 y2 严格一致）
          const bezierAt = (y1: number, y2: number, t: number) => {
            const mt = 1 - t;
            const x = mt * mt * mt * x1 + 3 * mt * mt * t * mx + 3 * mt * t * t * mx + t * t * t * x2;
            const y = mt * mt * mt * y1 + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y2;
            return { x, y };
          };
          const placed: { x: number; y: number }[] = [];
          return visible.map((w) => {
            let t = 0.5;
            let pt = bezierAt(w.y1, w.y2, t);
            if (placed.some((p) => Math.abs(p.x - pt.x) < 76 && Math.abs(p.y - pt.y) < 22)) {
              for (const cand of [0.38, 0.62, 0.3, 0.7]) {
                const next = bezierAt(w.y1, w.y2, cand);
                if (!placed.some((p) => Math.abs(p.x - next.x) < 76 && Math.abs(p.y - next.y) < 22)) {
                  t = cand;
                  pt = next;
                  break;
                }
              }
            }
            placed.push(pt);
            const canOpenRoutes = w.on && w.from === SELF_CLIENT && w.to !== "local" && !w.to.startsWith("req:") && !!onManageRoutes;
            const cls = cx(
              "absolute inline-flex -translate-x-1/2 -translate-y-1/2 items-center gap-1 whitespace-nowrap rounded-full border bg-panel px-2 py-px text-[11px] leading-4 tabular-nums shadow-[0_1px_2px_rgb(0_0_0/0.06)] transition-[opacity,background-color]",
              EASE,
              WIRE[w.wire].pill,
              w.on ? "z-10 opacity-100" : "pointer-events-none opacity-55",
              canOpenRoutes ? "cursor-pointer hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40" : "pointer-events-none",
            );
            const content = (
              <>
                <RouteKindIcon kind={w.routeKind} />
                <span>{w.label}</span>
              </>
            );
            return canOpenRoutes ? (
              <button
                key={w.id}
                type="button"
                title={`连接方式：${w.label}（点击管理线路）`}
                className={cls}
                style={{ left: pt.x, top: pt.y }}
                onClick={(e) => { e.stopPropagation(); onManageRoutes!(w.to); }}
              >
                {content}
              </button>
            ) : (
              <span key={w.id} className={cls} style={{ left: pt.x, top: pt.y }}>
                {content}
              </span>
            );
          });
        })()}
        {clients.map((c, i) => (
          <MapNode
            key={c.id}
            left={0}
            top={cTop + i * (NODE_H + ROW_GAP)}
            icon={clientIcon(c)}
            dot={c.online ? "online" : "offline"}
            name={c.name}
            sub={c.kind === "self" ? clientSummary(c, selfLinks, true) : clientSummary(c)}
            badge={c.kind === "self" ? <SelfBadge /> : c.kind === "lan_guest" ? <TempBadge /> : undefined}
            self={c.kind === "self"}
            dashed={c.kind === "lan_guest"}
            state={stateOf("client", c.id)}
            onClick={() => onSelect(toggleSelection(focus.explicit ? focus.anchor : null, { side: "client", id: c.id }))}
          />
        ))}
        {servers.map((s, i) => (
          <MapNode
            key={s.id}
            left={x2}
            top={sTop + i * (NODE_H + ROW_GAP)}
            icon={s.icon ?? <Server />}
            dot={s.dot}
            name={s.name}
            sub={s.sub ?? ""}
            subCls={s.bad ? "text-danger" : s.pending ? "text-warn" : undefined}
            badge={s.local ? <span className="shrink-0 rounded border border-line px-1 text-[10px] leading-4 text-muted">本机</span> : undefined}
            dashed={s.pending || s.dim}
            state={stateOf("server", s.id)}
            onClick={() => onSelect(toggleSelection(focus.explicit ? focus.anchor : null, { side: "server", id: s.id }))}
          />
        ))}
        {servers.length === 0 && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onAdd(); }}
            className="absolute flex items-center justify-center gap-1.5 rounded-lg border border-dashed border-line bg-panel/70 text-2xs text-muted transition-colors hover:bg-hover hover:text-fg"
            style={{ left: x2, top: sTop, width: NODE_W, height: NODE_H }}
          >
            <Plus className="h-3.5 w-3.5" />添加 AI 服务端
          </button>
        )}
      </div>
    </div>
  );
}

const LEGEND: { key: WireState; label: string }[] = [
  { key: "in-use", label: "在用" },
  { key: "down", label: "离线" },
  { key: "refused", label: "授权失效" },
  { key: "trying", label: "待批准" },
];

function MapFooter({ topo, focus, onReset }: { topo: Topology; focus: TopoFocus; onReset: () => void }) {
  const node = focus.explicit
    ? (focus.anchor.side === "client" ? topo.clients : topo.servers).find((n) => n.id === focus.anchor.id)
    : undefined;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-3 py-2 sm:px-4">
      <ul aria-label="连线说明" className="flex flex-wrap items-center gap-x-3 text-2xs text-muted">
        {LEGEND.map(({ key, label }) => (
          <li key={key} className="flex items-center gap-1.5">
            <svg aria-hidden viewBox="0 0 18 4" className={cx("h-1 w-[18px]", WIRE[key].cls)}>
              <path d="M0 2H18" stroke="currentColor" strokeWidth={WIRE[key].width} strokeDasharray={WIRE[key].dash} />
            </svg>
            {label}
          </li>
        ))}
      </ul>
      <p className="flex min-w-0 items-center gap-1 text-2xs text-muted" aria-live="polite">
        {node ? (
          <>
            <span className="truncate">已选 <span className="font-medium text-fg">{node.name}</span> · {focus.links.size} 条连线</span>
            <button type="button" className="text-action" onClick={onReset}>回到本机视图</button>
          </>
        ) : (
          <span>点击任一客户端或服务端，高亮它的全部连线</span>
        )}
      </p>
    </div>
  );
}

const VIEW_KEY = "environments-view";

// ---------------------------------------------------------------- 账号与本机角色

/** 桌面端本机角色：在这台电脑运行 AI 服务端 / 仅远程遥控 */
function DesktopRoleRow({ hasOtherOnlineServer }: { hasOtherOnlineServer: boolean }) {
  const { state } = useDesktopHostState();
  const [busy, setBusy] = useState(false);
  if (!platform().isDesktop || !platform().setRole) return null;
  const isAgent = state ? state.activeRole === "agent" : true;
  const switching = busy || state?.hostStatus === "switching" || state?.hostStatus === "starting";

  const toggle = async (nextAgent: boolean) => {
    if (switching || nextAgent === isAgent) return;
    if (nextAgent && hasOtherOnlineServer) {
      if (!window.confirm("账号下已有其他在线 AI 服务端。\n开启后本机将独立运行 AI 员工（数据与远端分开），请避免在两台设备上同时登录同一外部渠道账号。确认开启？")) return;
    } else if (!nextAgent) {
      if (!window.confirm("关闭后将停止本机 AI 服务端，本地资料与配置会保留在磁盘上，可随时重新开启。确认切换为仅远程遥控？")) return;
    }
    setBusy(true);
    try {
      await setDesktopRole(nextAgent ? "agent" : "remote");
      toast(nextAgent ? "已开启本机 AI 服务端" : "已切换为仅远程遥控", "ok");
      void refreshDirectory().catch(() => {});
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const desc = switching ? (
    "正在切换本机角色…"
  ) : state?.hostStatus === "error" && state.error ? (
    <span className="text-danger">{state.error}</span>
  ) : isAgent ? (
    "AI 员工正在这台电脑运行，同账号其他设备可远程遥控它"
  ) : (
    "这台电脑只作为客户端，远程遥控同账号其他设备上的 AI 服务端"
  );
  return (
    <SettingsRow
      id="setting-desktop-role"
      title="本机角色"
      description={desc}
      control={
        <>
          {switching && <Spinner className="h-3.5 w-3.5" />}
          <div className="seg" role="radiogroup" aria-label="本机角色">
            {([true, false] as const).map((agent) => (
              <button
                key={String(agent)}
                type="button"
                role="radio"
                aria-checked={isAgent === agent}
                disabled={switching}
                className={cx("seg-item gap-1.5", isAgent === agent && "seg-on")}
                title={agent ? "在这台电脑运行 AI 服务端" : "仅远程遥控"}
                onClick={() => void toggle(agent)}
              >
                {agent ? <Server className="h-3.5 w-3.5" /> : <Monitor className="h-3.5 w-3.5" />}
                {agent ? "运行 AI 服务端" : "仅远程遥控"}
              </button>
            ))}
          </div>
        </>
      }
    />
  );
}

/** 顶部账号区：已登录为紧凑账号栏，未登录直接内联登录表单；桌面端在同一卡片内切换本机角色 */
const ACCOUNT_CARD =
  "scroll-mt-6 overflow-visible rounded-xl border border-line/70 bg-panel shadow-[0_1px_2px_rgb(0_0_0/0.03)] outline-none [&>*+*]:border-t [&>*+*]:border-line/55";

/** 登录云账号弹窗：标题与返回跟随登录步骤，关闭时撤销未完成子步骤 */
function LoginModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [header, setHeader] = useState<LoginStepHeader>({ title: "登录" });
  const handleClose = () => {
    header.onBack?.();
    onClose();
  };
  return (
    <Modal open={open} onClose={handleClose} title={header.title === "登录" ? "登录云账号" : header.title} width={400}>
      {header.onBack && (
        <button
          type="button"
          onClick={header.onBack}
          className="-ml-2 mb-1 inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-sm text-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />返回
        </button>
      )}
      {open && <LoginForm onStepChange={setHeader} />}
    </Modal>
  );
}

/** 顶部账号卡：直接展示已登录账号信息、头像更换与昵称编辑 */
function AccountHeader({ hasOtherOnlineServer, onLan }: {
  hasOtherOnlineServer: boolean; onLan: () => void;
}) {
  const st = useEnrollState();
  const { local } = useDevices();
  const [loginOpen, setLoginOpen] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [savingAvatar, setSavingAvatar] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const signedIn = !!st.account;
  useEffect(() => {
    if (signedIn && loginOpen) {
      setLoginOpen(false);
      toast("已关联云账号", "ok");
    }
  }, [signedIn, loginOpen]);

  const startNameEdit = () => {
    if (!st.account) return;
    setNameDraft(st.account.display_name);
    setEditingName(true);
    requestAnimationFrame(() => {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    });
  };
  const commitName = async () => {
    if (!st.account || savingName) return;
    const next = nameDraft.trim();
    if (!next || next === st.account.display_name) {
      setEditingName(false);
      return;
    }
    setSavingName(true);
    try {
      await updateAccountProfile({ display_name: next });
      setEditingName(false);
      toast("已更新昵称", "ok");
    } catch (e) {
      toast(accountError(e), "error");
    } finally {
      setSavingName(false);
    }
  };
  const pickAvatar = async (file?: File | null) => {
    if (!file || savingAvatar) return;
    setSavingAvatar(true);
    try {
      const dataUrl = await resizeAvatarFile(file);
      await updateAccountProfile({ avatar: dataUrl });
      toast("头像已更新", "ok");
    } catch (e) {
      toast(e instanceof Error ? e.message : accountError(e), "error");
    } finally {
      setSavingAvatar(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };
  const resetAvatar = async () => {
    if (savingAvatar) return;
    setSavingAvatar(true);
    try {
      await updateAccountProfile({ avatar: null });
      toast("已恢复默认头像", "ok");
    } catch (e) {
      toast(accountError(e), "error");
    } finally {
      setSavingAvatar(false);
    }
  };

  let card: ReactNode;
  if (!st.account) {
    // 仅在纯本机开发/局域网免账号访客模式下无云账号，作为安静的本机身份卡呈现而非主登录墙
    const controlOnly = isControlOnly();
    const localTitle = local.name || (controlOnly ? "局域网访客" : "本机工作区");
    card = (
      <section id="setting-account-card" tabIndex={-1} aria-labelledby="account-card-title" className={ACCOUNT_CARD}>
        <div className="flex flex-col gap-3.5 px-4 py-4 sm:flex-row sm:items-center sm:gap-4">
          <div className="flex min-w-0 flex-1 items-center gap-3.5">
            <AccountAvatar name={localTitle} size={44} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <h2 id="account-card-title" className="truncate text-[15px] font-semibold text-fg">{localTitle}</h2>
                <span className="inline-flex items-center gap-1 rounded-full bg-sunken px-2 py-px text-2xs font-medium text-muted ring-1 ring-inset ring-line/70">
                  {controlOnly ? "局域网会话" : "本机直连"}
                </span>
              </div>
              <p className="mt-0.5 truncate text-2xs text-muted">
                {controlOnly ? "当前通过局域网配对访问，不依赖云端账号。" : "当前直接访问本机服务；如需跨设备自动同步可关联云账号。"}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {!controlOnly && (
              <button type="button" className="btn-outline" onClick={onLan}><Wifi className="h-3.5 w-3.5" aria-hidden />局域网配对</button>
            )}
            <button type="button" className="btn-outline" onClick={() => setLoginOpen(true)}><Cloud className="h-3.5 w-3.5" aria-hidden />关联云账号</button>
          </div>
        </div>
        <DesktopRoleRow hasOtherOnlineServer={hasOtherOnlineServer} />
      </section>
    );
  } else {
    const a = st.account;
    const joinedAt = a.created_at
      ? new Date(ms(a.created_at)).toLocaleDateString("zh-CN", { year: "numeric", month: "numeric", day: "numeric" })
      : null;
    card = (
      <section id="setting-account-card" tabIndex={-1} aria-label="账号" className={ACCOUNT_CARD}>
        <div className="flex flex-col gap-3.5 px-4 py-4 sm:flex-row sm:items-center sm:gap-4">
          <div className="flex min-w-0 flex-1 items-center gap-3.5">
            <div className="relative shrink-0">
              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="sr-only"
                aria-label="上传头像图片"
                onChange={(e) => void pickAvatar(e.target.files?.[0])}
              />
              <button
                type="button"
                disabled={savingAvatar}
                aria-label="更换头像"
                title="点击更换头像"
                onClick={() => fileRef.current?.click()}
                className="group relative block rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:ring-offset-2 focus-visible:ring-offset-panel"
              >
                <AccountAvatar name={a.display_name} avatar={a.avatar} size={48} />
                <span
                  aria-hidden
                  className={cx(
                    "absolute inset-0 flex items-center justify-center rounded-full bg-black/50 text-white transition-opacity",
                    savingAvatar ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100",
                  )}
                >
                  {savingAvatar ? <Spinner className="h-4 w-4 text-white" /> : <Camera className="h-4 w-4" />}
                </span>
                <span
                  aria-hidden
                  className="absolute -bottom-0.5 -right-0.5 flex h-[18px] w-[18px] items-center justify-center rounded-full border border-line bg-panel text-muted shadow-sm transition-colors group-hover:border-primary/40 group-hover:text-fg"
                >
                  <Camera className="h-2.5 w-2.5" strokeWidth={2} />
                </span>
              </button>
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                {editingName ? (
                  <form
                    className="flex items-center gap-1.5"
                    onSubmit={(e) => { e.preventDefault(); void commitName(); }}
                  >
                    <input
                      ref={nameInputRef}
                      type="text"
                      aria-label="账号昵称"
                      className="input h-7 w-44 px-2 py-0 text-sm font-medium"
                      maxLength={40}
                      disabled={savingName}
                      value={nameDraft}
                      onChange={(e) => setNameDraft(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); setEditingName(false); } }}
                    />
                    <button type="submit" className="btn-primary h-7 px-2.5 text-xs" disabled={savingName || !nameDraft.trim()}>
                      {savingName ? <Spinner className="h-3 w-3" /> : "保存"}
                    </button>
                    <button type="button" className="btn-ghost h-7 px-2 text-xs" disabled={savingName} onClick={() => setEditingName(false)}>
                      取消
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    title="点击修改昵称"
                    onClick={startNameEdit}
                    className="group inline-flex max-w-full items-center gap-1.5 rounded-md px-1 -ml-1 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    <span className="truncate text-[15px] font-semibold text-fg">{a.display_name}</span>
                    <Pencil className="h-3 w-3 shrink-0 text-faint opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" aria-hidden />
                  </button>
                )}
                <span className="inline-flex items-center gap-1 rounded-full bg-ok-soft px-2 py-px text-2xs font-medium text-ok">
                  <Cloud className="h-3 w-3" aria-hidden />已登录
                </span>
                {st.incoming.length > 0 && (
                  <span className="rounded-full bg-warn-soft px-2 py-px text-2xs font-medium text-warn">{st.incoming.length} 个待批准</span>
                )}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted">
                <span>{a.contact_email ?? "未绑定邮箱"}</span>
                {st.members.length > 0 && <><span aria-hidden>·</span><span>{st.members.length} 台设备</span></>}
                {joinedAt && <><span aria-hidden>·</span><span>加入于 {joinedAt}</span></>}
                {a.avatar && (
                  <>
                    <span aria-hidden>·</span>
                    <button type="button" className="text-action text-2xs" disabled={savingAvatar} onClick={() => void resetAvatar()}>
                      恢复默认头像
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button type="button" className="btn-ghost" onClick={() => void signOut().catch((e) => toast(accountError(e), "error"))}>
              <LogOut className="h-4 w-4" aria-hidden />退出登录
            </button>
          </div>
        </div>
        <DesktopRoleRow hasOtherOnlineServer={hasOtherOnlineServer} />
      </section>
    );
  }
  return (
    <>
      {card}
      <LoginModal open={loginOpen && !signedIn} onClose={() => setLoginOpen(false)} />
    </>
  );
}

// ---------------------------------------------------------------- 访问与安全（独立折叠卡片，父子层级分明）

function DisclosureCard({ targetId, disclosureId, icon, title, summary, badge, defaultOpen, children }: {
  targetId?: string;
  disclosureId?: string;
  icon: ReactNode;
  title: string;
  summary: ReactNode;
  badge?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(!!defaultOpen);
  const revealNonce = useSettingsRevealDisclosure(disclosureId);
  useEffect(() => {
    if (revealNonce > 0) setOpen(true);
  }, [revealNonce]);
  const id = useId();
  return (
    <div
      id={targetId}
      tabIndex={targetId ? -1 : undefined}
      className={cx(
        "scroll-mt-6 overflow-hidden rounded-xl border bg-panel outline-none transition-colors",
        open ? "border-line shadow-[0_1px_3px_rgb(0_0_0/0.05)] dark:shadow-none" : "border-line/75 hover:border-line",
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
        className={cx(
          "flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40",
          open ? "bg-panel" : "hover:bg-hover/55",
        )}
      >
        <span
          className={cx(
            "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors [&>svg]:h-4 [&>svg]:w-4",
            open
              ? "border-primary/25 bg-primary-soft/65 text-primary"
              : "border-line/60 bg-sunken/80 text-muted",
          )}
        >
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-[14px] font-semibold text-fg">{title}</span>
            {badge}
          </span>
          <span className="mt-0.5 block truncate text-2xs text-muted">{summary}</span>
        </span>
        <ChevronDown
          className={cx("h-4 w-4 shrink-0 text-faint transition-transform", EASE, open && "rotate-180 text-fg")}
          aria-hidden
        />
      </button>
      {open && (
        <div id={id} className="border-t border-line/70 bg-sunken/55 p-3 sm:p-4">
          <div className="flex flex-col gap-3">{children}</div>
        </div>
      )}
    </div>
  );
}

/** 登录方式：每类方式独立子卡片，含「其他设备确认登录」开关（默认开启） */
function IdentityRows({ approverCount, pushLoginEnabled }: { approverCount: number; pushLoginEnabled: boolean }) {
  const { identities } = useAccount();
  const p = useProviders();
  const [linkEmail, setLinkEmail] = useState(false);
  const [binding, setBinding] = useState<OAuthId | null>(null);
  const [savingPush, setSavingPush] = useState(false);
  const emailIdentities = identities.filter((i) => i.provider === "email");
  const oauthIdentities = identities.filter((i) => i.provider !== "email");
  const oauthIds = [...new Set<OAuthId>([...p.oauth, ...oauthIdentities.map((i) => i.provider as OAuthId)])];
  const only = identities.length <= 1;
  const unlink = async (i: CloudIdentity) => {
    if (!window.confirm(`解绑${PROVIDER[i.provider].name}「${i.email ?? i.subject_masked}」？之后不能再用它登录此账号。`)) return;
    try {
      await unlinkIdentity(i.id);
      toast("已解绑", "ok");
    } catch (e) {
      toast(accountError(e), "error");
    }
  };
  const bind = async (id: OAuthId) => {
    setBinding(id);
    try {
      await startOAuth(id, "link");
    } catch (e) {
      toast(accountError(e), "error");
    } finally {
      setBinding(null);
    }
  };
  const togglePushLogin = async (next: boolean) => {
    if (savingPush) return;
    setSavingPush(true);
    try {
      await updateAccountProfile({ push_login_enabled: next });
      toast(next ? "已开启其他设备确认登录" : "已关闭其他设备确认登录", "ok");
    } catch (e) {
      toast(accountError(e), "error");
    } finally {
      setSavingPush(false);
    }
  };
  const unlinkBtn = (i: CloudIdentity) => (
    <button
      type="button"
      className="shrink-0 text-2xs text-action disabled:opacity-40"
      disabled={only}
      title={only ? "至少保留一种登录方式" : undefined}
      onClick={() => void unlink(i)}
    >
      解绑
    </button>
  );
  return (
    <>
      {/* 子卡片 1：邮箱登录 */}
      <div className="overflow-hidden rounded-lg border border-line/70 bg-panel">
        <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <Mail className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
            <span className="text-[13px] font-medium text-fg">邮箱登录</span>
            <span className="rounded-full bg-sunken px-1.5 py-px text-[10px] font-medium tabular-nums text-muted">
              {emailIdentities.length}
            </span>
          </div>
          {p.email && !linkEmail && (
            <button type="button" className="btn-outline h-7 min-h-0 px-2.5 text-2xs" onClick={() => setLinkEmail(true)}>
              <Plus className="h-3.5 w-3.5" aria-hidden />绑定新邮箱
            </button>
          )}
        </div>
        {emailIdentities.length > 0 && (
          <ul className="divide-y divide-line/50 border-t border-line/60">
            {emailIdentities.map((i) => (
              <li key={i.id} className="flex items-center gap-3 px-3.5 py-2 text-xs">
                <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg">{i.email ?? i.subject_masked}</span>
                {unlinkBtn(i)}
              </li>
            ))}
          </ul>
        )}
        {linkEmail && (
          <div className="border-t border-line/60 bg-sunken/35 p-3.5">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-fg">绑定新邮箱</span>
              <button type="button" className="text-action text-2xs" onClick={() => setLinkEmail(false)}>取消</button>
            </div>
            <div className="max-w-[360px]">
              <EmailOtp
                intent="link"
                existingEmails={emailIdentities.map((i) => i.email).filter((e): e is string => !!e)}
                onDone={() => { setLinkEmail(false); toast("已绑定邮箱", "ok"); }}
              />
            </div>
          </div>
        )}
      </div>

      {/* 子卡片 2：第三方应用登录 */}
      {oauthIds.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-line/70 bg-panel">
          <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <Globe className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
              <span className="text-[13px] font-medium text-fg">第三方应用登录</span>
              <span className="rounded-full bg-sunken px-1.5 py-px text-[10px] font-medium tabular-nums text-muted">
                {oauthIdentities.length}/{oauthIds.length}
              </span>
            </div>
          </div>
          <ul className="divide-y divide-line/50 border-t border-line/60">
            {oauthIds.flatMap((id) => {
              const { name, icon: Icon } = PROVIDER[id];
              const bound = oauthIdentities.filter((i) => i.provider === id);
              if (bound.length) {
                return bound.map((i) => (
                  <li key={i.id} className="flex items-center gap-2.5 px-3.5 py-2 text-xs">
                    <span className="shrink-0"><Icon /></span>
                    <span className="shrink-0 font-medium text-fg">{name}</span>
                    <span className="min-w-0 flex-1 truncate text-2xs text-muted">{i.email ?? i.subject_masked}</span>
                    {unlinkBtn(i)}
                  </li>
                ));
              }
              if (!p.oauth.includes(id)) return [];
              return [
                <li key={id} className="flex items-center gap-2.5 px-3.5 py-2 text-xs">
                  <span className="shrink-0 opacity-60"><Icon /></span>
                  <span className="shrink-0 font-medium text-fg">{name}</span>
                  <span className="min-w-0 flex-1 text-2xs text-faint">未绑定</span>
                  <button
                    type="button"
                    className="btn-outline h-7 min-h-0 px-2.5 text-2xs"
                    disabled={!!binding}
                    onClick={() => void bind(id)}
                  >
                    {binding === id ? <Spinner className="h-3 w-3" /> : <Link2 className="h-3 w-3" aria-hidden />}绑定
                  </button>
                </li>,
              ];
            })}
          </ul>
        </div>
      )}

      {/* 子卡片 3：其他设备确认登录（默认开启 Toggle） */}
      <div
        id="setting-push-login"
        tabIndex={-1}
        className="flex items-center justify-between gap-3 rounded-lg border border-line/70 bg-panel px-3.5 py-3 scroll-mt-6 outline-none"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <Smartphone className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-fg">其他设备确认登录</div>
            <div className="mt-0.5 text-2xs text-muted">
              {!pushLoginEnabled
                ? "已关闭 · 新设备仅可通过邮箱或第三方应用登录"
                : approverCount > 0
                  ? `已开启 · ${approverCount} 台可确认设备`
                  : "已开启 · 需至少 1 台可操作设备在线"}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {savingPush && <Spinner className="h-3.5 w-3.5" />}
          <Switch
            checked={pushLoginEnabled}
            disabled={savingPush}
            onChange={(v) => void togglePushLogin(v)}
            label="其他设备确认登录"
          />
        </div>
      </div>
    </>
  );
}

function AccessSecurity({ hasLanServer }: { hasLanServer: boolean }) {
  const st = useEnrollState();
  const signedIn = !!st.account;
  const pushLoginEnabled = st.account?.push_login_enabled !== false;
  const approverCount = st.members.filter((m) => m.scopes.includes("operate") && m.targets === "*").length;
  const emailCount = st.identities.filter((i) => i.provider === "email").length;
  const oauthNames = st.identities
    .filter((i) => i.provider !== "email")
    .map((i) => PROVIDER[i.provider]?.name)
    .filter(Boolean);
  const methods = [
    ...(emailCount > 0 ? [emailCount > 1 ? `邮箱 (${emailCount})` : "邮箱"] : []),
    ...oauthNames,
    ...(pushLoginEnabled && approverCount > 0 ? ["其他设备确认"] : []),
  ];
  if (!signedIn && !hasLanServer) return null;
  return (
    <section id="setting-access-security" tabIndex={-1} aria-labelledby="access-security-heading" className="scroll-mt-6 flex flex-col gap-3 outline-none">
      <div className="flex items-center justify-between gap-3">
        <h2 id="access-security-heading" className="text-[13px] font-medium text-muted">访问与安全</h2>
      </div>
      {signedIn && (
        <DisclosureCard
          targetId="setting-login-methods"
          disclosureId="login-methods"
          icon={<KeyRound />}
          title="登录方式"
          summary={methods.length ? `已启用：${methods.join(" · ")}` : "管理邮箱、第三方应用与其他设备确认登录"}
        >
          <IdentityRows approverCount={approverCount} pushLoginEnabled={pushLoginEnabled} />
        </DisclosureCard>
      )}
      {hasLanServer && (
        <DisclosureCard
          targetId="setting-lan-access"
          disclosureId="lan-access"
          icon={<Globe />}
          title="直连与隧道"
          summary="Tailscale HTTPS · 自定义直连地址 · SSH 隧道"
          defaultOpen={!signedIn}
        >
          <LanSharingSection inline />
        </DisclosureCard>
      )}
      {signedIn && (
        <DisclosureCard
          targetId="setting-vps-bind"
          disclosureId="vps-bind"
          icon={<Terminal />}
          title="接入 Linux 服务器（VPS）"
          summary="一键安装并自动登录，后续全部在客户端 GUI 配置"
        >
          <VpsBind />
        </DisclosureCard>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- 环境与账号（融合页）

export default function Environments({ routeId }: { routeId?: string }) {
  const { local, devices, statuses, connections } = useDevices();
  const st = useEnrollState();
  const controlOnly = isControlOnly();
  const localIsServer = !controlOnly && !local.isRemoteOnly;
  const [addInitialTab, setAddInitialTab] = useState<AddTab>(routeId === "lan" ? "nearby" : "account");
  const [adding, setAdding] = useState(routeId === "add" || routeId === "lan");
  const [routesTargetId, setRoutesTargetId] = useState<string | null>(null);
  const openAdd = (initial: AddTab = "account") => {
    setAddInitialTab(initial);
    setAdding(true);
  };
  useEffect(() => {
    if (routeId === "lan") openAdd("nearby");
    else if (routeId === "add") openAdd("account");
  }, [routeId]);
  const leaveRoute = () => { if (routeId === "lan" || routeId === "add") go("environments"); };
  const roomForMap = useMedia("(min-width: 768px)");
  const [picked, setPicked] = useState<"map" | "list" | null>(() => {
    try { return (localStorage.getItem(VIEW_KEY) as "map" | "list" | null) ?? null; } catch { return null; }
  });
  const view = roomForMap ? picked ?? "map" : "list";
  const pick = (v: "map" | "list") => {
    setPicked(v);
    try { localStorage.setItem(VIEW_KEY, v); } catch { /* 存储不可用 */ }
  };
  const [selection, setSelection] = useState<TopoSelection>(null);
  useEffect(() => watchDevices(), []);

  const info = local.info;
  const cloudById = new Map(st.devices.map((d) => [d.device_id, d]));
  const endpointByDevice = new Map(st.endpoints.filter((e) => e.device_id && !isLanGuestEndpoint(e)).map((e) => [e.device_id!, e]));
  const localEndpoint = (info?.device_id && endpointByDevice.get(info.device_id)) || undefined;
  const selfEndpoint = st.self ? st.endpoints.find((e) => e.public_key === st.self && !isLanGuestEndpoint(e)) : undefined;
  const canManageAll = st.canApprove && st.member?.targets === "*";
  const others = devices.filter((d) => d.id !== info?.device_id);
  const statusOf = (d: SavedDevice) => statuses[d.id] ?? cloudStatus(cloudById.get(d.id));
  const anyRemote = others.some((d) => d.enabled);
  const hasOtherOnlineServer = others.some((d) => d.enabled && statusOf(d)?.phase === "online");
  const hasLanServer = connections.some((c) => c.enabled);
  const pending = st.incoming;

  const row = (d: SavedDevice) => {
    const status = statusOf(d);
    const cloud = cloudById.get(d.id);
    const ep = endpointByDevice.get(d.id);
    const cloudOnly = !!cloud && !d.token;
    const wire = wireState(d.enabled, status);
    const label = selfRouteLabel(routeText(d.url, status), d.enabled, status);
    return (
      <EnvironmentRow key={d.id} icon={deviceIcon(d)} dot={statusDotOf(d.enabled, status)}
        label={<InlineEndpointName endpoint={ep} fallbackName={d.name} canEdit={canManageAll || ep?.public_key === st.self} />}
        subtitle={<span className={cx(status?.phase === "unauthorized" || status?.phase === "mismatch" ? "text-danger" : "")}>{deviceSubtitle(d, status)}</span>}
        dimmed={!d.enabled}>
        <RoutePill wire={wire} label={label} routeKind={status?.routeKind ?? preferredCloudRouteKind(cloud)} onClick={() => setRoutesTargetId(d.id)} />
        <DeviceActions id={d.id} enabled={d.enabled} status={status} />
        {!cloudOnly && <Switch checked={d.enabled} onChange={(v) => setDeviceEnabled(d.id, v)} label={`连接 ${d.name}`} />}
        <DeviceMenu device={d} cloud={cloud} canRemove={st.canApprove} onManageRoutes={() => setRoutesTargetId(d.id)} />
      </EnvironmentRow>
    );
  };
  const localStatus = statuses.local;
  const localErr = localStatus?.phase === "unauthorized" || localStatus?.phase === "mismatch";
  const localRow = !localIsServer ? null : (
    <EnvironmentRow icon={<Laptop />} dot={statusDotOf(true, localStatus)}
      label={
        <span className="inline-flex max-w-full items-center gap-1.5">
          <InlineEndpointName endpoint={localEndpoint} fallbackName={local.name} canEdit={!!localEndpoint} />
          <span className="shrink-0 rounded border border-line px-1 text-[10px] leading-4 text-muted">本机</span>
        </span>
      }
      subtitle={localErr
        ? <span className="text-danger">{PHASE_TEXT[localStatus.phase]}</span>
        : info ? `AI 服务端 · ID ${info.device_id.slice(0, 8)}` : localStatus?.phase === "connecting" ? "读取中…" : PHASE_TEXT[localStatus?.phase ?? "offline"]}>
      <RoutePill wire={wireState(true, localStatus)} label={selfRouteLabel("本机", true, localStatus)} routeKind="loopback" />
      {(anyRemote || isTroubled(localStatus)) && <DeviceActions id="local" enabled status={localStatus} />}
    </EnvironmentRow>
  );

  const servers: TopoServer[] = [
    ...(!localIsServer ? [] : [{
      id: "local", deviceId: info?.device_id ?? null, name: localEndpoint?.name ?? local.name, local: true,
      online: localStatus?.phase === "online" || !!localEndpoint?.online,
      selfWire: wireState(true, localStatus), selfLabel: selfRouteLabel("本机", true, localStatus), routeKind: "loopback",
      icon: <Laptop />, dot: statusDotOf(true, localStatus), bad: localErr,
      sub: localStatus?.phase === "online" ? "本机 · AI 服务端" : PHASE_TEXT[localStatus?.phase ?? "connecting"],
    } satisfies TopoServer]),
    ...others.map((d): TopoServer => {
      const s = statusOf(d);
      const ep = endpointByDevice.get(d.id);
      const cloud = cloudById.get(d.id);
      const kind: RouteKind = s?.routeKind ?? preferredCloudRouteKind(cloud);
      const route = selfRouteLabel(routeText(d.url, s), d.enabled, s);
      return {
        id: d.id, deviceId: d.id, name: d.name,
        online: ep?.online ?? cloud?.online ?? s?.phase === "online",
        selfWire: wireState(d.enabled, s), selfLabel: route, routeKind: kind,
        icon: deviceIcon(d), dot: statusDotOf(d.enabled, s), dim: !d.enabled, bad: s?.phase === "unauthorized" || s?.phase === "mismatch",
        sub: route,
      };
    }),
    ...pending.map((r): TopoServer => ({
      id: "req:" + r.id, deviceId: r.device_id ?? null, name: r.name, online: false, selfWire: "trying", selfLabel: "待批准", pending: true,
      icon: requestIcon(r), dot: "connecting", sub: "待批准 · 点击处理",
    })),
  ];
  const selfName = selfEndpoint?.name ?? (controlOnly ? browserLabel() : local.name);
  const topo = buildTopology({
    self: { key: st.self, name: selfName, platform: controlOnly ? "browser" : selfEndpoint?.platform ?? "", endpoint: selfEndpoint },
    endpoints: st.endpoints,
    members: st.members,
    servers,
  });
  const focus = topologyFocus(topo, selection);
  const selfLinks = topo.links.filter((l) => l.from === SELF_CLIENT && !l.to.startsWith("req:"));
  const selfLinkSummary = { live: selfLinks.filter((l) => l.wire === "in-use").length, total: selfLinks.length };
  const clientRow = (c: TopoClient) => (
    <ClientRow key={c.id} client={c} canManageAll={canManageAll} links={c.kind === "self" ? selfLinkSummary : undefined} />
  );
  const serverDetail = (id: string) => {
    if (id === "local") return localRow;
    if (id.startsWith("req:")) return <PendingRows requests={pending.filter((r) => "req:" + r.id === id)} />;
    const d = others.find((x) => x.id === id);
    return d ? row(d) : null;
  };
  const detail = !focus.explicit
    ? null
    : focus.anchor.side === "client"
      ? (() => { const c = topo.clients.find((x) => x.id === focus.anchor.id); return c ? clientRow(c) : null; })()
      : serverDetail(focus.anchor.id);
  const serverCount = servers.filter((s) => !s.pending).length;
  const groupLabel = (text: string, count: number) => (
    <div className="flex items-baseline gap-1.5 bg-sunken/60 px-3 py-1.5 text-2xs font-medium text-muted sm:px-4">
      {text}<span className="tabular-nums text-faint">{count}</span>
    </div>
  );

  return (
    <Page title="环境与账号" wide>
      <AccountHeader hasOtherOnlineServer={hasOtherOnlineServer} onLan={() => openAdd("nearby")} />
      {st.account && <EnrollWait />}
      <SettingsSection id="setting-topology" title="连接拓扑"
        titleAction={roomForMap ? (
          <div className="seg" role="group" aria-label="显示方式">
            {(["map", "list"] as const).map((v) => <button key={v} className={cx("seg-item", view === v && "seg-on")} aria-pressed={view === v} onClick={() => pick(v)}>{v === "map" ? "地图" : "列表"}</button>)}
          </div>
        ) : null}
        headerAction={<button className="text-action" onClick={() => openAdd("account")}><Plus className="h-3.5 w-3.5" />添加环境</button>}>
        {view === "map" ? (
          <>
            <TopologyMap topo={topo} focus={focus} onSelect={setSelection} onAdd={() => openAdd("account")} onManageRoutes={(id) => setRoutesTargetId(id)} />
            <MapFooter topo={topo} focus={focus} onReset={() => setSelection(null)} />
            {detail}
          </>
        ) : (
          <>
            {groupLabel("AI 服务端", serverCount + pending.length)}
            {localRow}
            {others.map(row)}
            <PendingRows requests={pending} />
            {others.length === 0 && pending.length === 0 && (
              <SettingsRow
                title={localIsServer ? "还没有其他设备" : "还没有可连接的 AI 服务端"}
                description={localIsServer ? "添加一台设备后，可以在这里查看和操作它的会话。" : "可在上方开启本机 AI 服务端，或添加其他设备。"}
                control={<button className="btn-outline" onClick={() => openAdd("account")}><Plus className="h-4 w-4" />添加环境</button>}
              />
            )}
            {groupLabel("客户端", topo.clients.length)}
            {topo.clients.map(clientRow)}
          </>
        )}
      </SettingsSection>
      <DeviceAccessCodeCard />
      <AccessSecurity hasLanServer={hasLanServer} />
      <AddEnvironmentModal
        open={adding}
        initialTab={addInitialTab}
        onClose={() => { setAdding(false); leaveRoute(); }}
        localId={info?.device_id}
        localName={info?.name}
        localPlatform={info?.platform}
        localClient={!controlOnly ? local.client : undefined}
        knownDeviceIds={new Set(devices.map((d) => d.id))}
      />
      <DeviceRoutesModal
        device={routesTargetId ? devices.find((d) => d.id === routesTargetId) ?? null : null}
        status={routesTargetId ? statusOf(devices.find((d) => d.id === routesTargetId)!) : undefined}
        onClose={() => setRoutesTargetId(null)}
      />
    </Page>
  );
}

// ---------------------------------------------------------------- 直连与隧道（收纳在「访问与安全」内）

/** 直连与隧道配置区：Tailscale HTTPS、自定义直连地址与活跃 SSH 隧道 */
export function LanSharingSection({ inline = false }: { inline?: boolean } = {}) {
  const { connections } = useDevices();
  const servers = connections.filter((c) => c.enabled);
  const onlineServers = servers.filter((c) => c.status.phase === "online");
  const [picked, setPicked] = useState<DeviceKey | null>(null);
  const conn =
    (picked ? servers.find((c) => c.key === picked) : undefined) ??
    servers.find((c) => c.isLocal) ??
    servers.find((c) => c.status.phase === "online") ??
    servers[0];
  const client = conn?.client;
  const phase = conn?.status.phase;
  const online = phase === "online";
  const readOnly = !!conn && online && !conn.scopes.includes("operate");
  const generation = conn?.generation;
  const [network, setNetwork] = useState<NetworkAccess | null>(null);
  const [sshTunnels, setSshTunnels] = useState<SshTunnelInfo[]>([]);
  const [directInput, setDirectInput] = useState("");
  const [savingDirect, setSavingDirect] = useState(false);
  const [togglingTs, setTogglingTs] = useState(false);
  const loadSsh = () => {
    if (!conn?.isLocal || isControlOnly() || !client) return setSshTunnels([]);
    void client.sshTunnels().then((r) => setSshTunnels(r.tunnels ?? []), () => setSshTunnels([]));
  };
  useEffect(() => {
    if (!online || !client) return;
    setNetwork(null);
    client.network().then(setNetwork, () => setNetwork(null));
    loadSsh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, online, generation]);
  if (!conn || !client) return null;
  const toggleTailscaleServe = async (enabled: boolean) => {
    setTogglingTs(true);
    try {
      setNetwork(await client.setNetwork({ tailscale_serve: enabled }));
      toast(enabled ? "已开启 Tailscale HTTPS" : "已关闭 Tailscale HTTPS", "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setTogglingTs(false);
    }
  };
  const addDirectUrl = async () => {
    const raw = directInput.trim();
    if (!raw || !network) return;
    setSavingDirect(true);
    try {
      const next = [...(network.direct_urls ?? []), raw];
      setNetwork(await client.setNetwork({ direct_urls: next }));
      setDirectInput("");
      toast("已添加直连地址", "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setSavingDirect(false);
    }
  };
  const removeDirectUrl = async (target: string) => {
    if (!network) return;
    setSavingDirect(true);
    try {
      const next = (network.direct_urls ?? []).filter((u) => u !== target);
      setNetwork(await client.setNetwork({ direct_urls: next }));
      toast("已移除直连地址", "ok");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setSavingDirect(false);
    }
  };
  const stopSsh = async (t: SshTunnelInfo) => {
    try {
      await client.deleteSshTunnel(t.id);
      setSshTunnels((prev) => prev.filter((x) => x.id !== t.id));
      toast(`已断开 SSH 隧道 ${t.target}`, "ok");
    } catch (e) {
      toast(errText(e), "error");
    }
  };
  const info = conn.info;
  const headerControls = readOnly || onlineServers.length > 1 ? (
    <div className="flex items-center gap-2">
      {readOnly && <ReadOnlyBadge />}
      {onlineServers.length > 1 && <DeviceScopeSelect page="account" device={conn.key} onChange={setPicked} />}
    </div>
  ) : null;
  const serverBar = (
    <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
      <div className="flex min-w-0 items-center gap-2 text-2xs text-muted">
        <Server className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="truncate font-medium text-fg">{info?.name ?? conn.name}</span>
        {info && <span className="hidden truncate font-mono text-faint sm:inline">{info.device_id}</span>}
      </div>
      {headerControls}
    </div>
  );
  const wrap = (children: ReactNode) =>
    inline ? <div className="flex flex-col gap-3">{children}</div> : (
      <SettingsSection title="直连与隧道" headerAction={headerControls}>
        <div className="flex flex-col gap-3 p-3.5">{children}</div>
      </SettingsSection>
    );
  if (!online) {
    return wrap(
      <>
        {inline && serverBar}
        <div className="flex items-center justify-between gap-3 rounded-lg border border-line/70 bg-panel px-3.5 py-3">
          {phase === "connecting" ? (
            <Spinner />
          ) : (
            <>
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-fg">{conn.name} 未连接</div>
                {phase && <div className="mt-0.5 text-2xs text-muted">{PHASE_TEXT[phase]}</div>}
              </div>
              <button type="button" className="btn-outline shrink-0" onClick={() => void retryDevice(conn.key)}>
                <RefreshCw className="h-3.5 w-3.5" aria-hidden />重试
              </button>
            </>
          )}
        </div>
      </>,
    );
  }
  const ts = network?.tailscale;
  return wrap(
    <>
      {inline && serverBar}
      {ts?.installed && (
        <div
          id="setting-tailscale"
          tabIndex={-1}
          className="flex items-center justify-between gap-3 rounded-lg border border-line/70 bg-panel px-3.5 py-3 scroll-mt-6 outline-none"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <Shield className="h-4 w-4 shrink-0 text-muted" aria-hidden />
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-fg">Tailscale HTTPS</div>
              <div className="mt-0.5 truncate font-mono text-2xs text-muted">
                {ts.serve_active && ts.serve_url
                  ? ts.serve_url
                  : ts.running
                    ? [ts.magic_dns, ...ts.ips].filter(Boolean).join(" · ") || "Tailscale 运行中"
                    : "Tailscale 未运行"}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {togglingTs && <Spinner className="h-3.5 w-3.5" />}
            <Switch
              checked={ts.serve_active}
              disabled={!ts.running || togglingTs || readOnly}
              onChange={(v) => void toggleTailscaleServe(v)}
              label="Tailscale HTTPS"
            />
          </div>
        </div>
      )}
      <div
        id="setting-direct-urls"
        tabIndex={-1}
        className="rounded-lg border border-line/70 bg-panel p-3.5 scroll-mt-6 outline-none"
      >
        <div className="flex items-center gap-2">
          <Link2 className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
          <span className="text-[13px] font-medium text-fg">自定义直连地址</span>
        </div>
        <p className="mt-0.5 text-2xs text-muted">反代域名或公网 HTTPS 地址；优先直连，失败自动回退云中继</p>
        {(network?.direct_urls?.length ?? 0) > 0 && (
          <div className="mt-2.5 flex flex-col gap-1.5">
            {network!.direct_urls!.map((u) => (
              <div key={u} className="flex items-center justify-between gap-2 rounded-lg border border-line/60 bg-sunken px-2.5 py-1.5">
                <code className="min-w-0 flex-1 truncate font-mono text-2xs text-fg">{u}</code>
                <button type="button" className="text-action text-danger text-2xs" disabled={savingDirect || readOnly} onClick={() => void removeDirectUrl(u)}>移除</button>
              </div>
            ))}
          </div>
        )}
        <form className="mt-2.5 flex gap-2" onSubmit={(e) => { e.preventDefault(); void addDirectUrl(); }}>
          <input
            className="input min-w-0 flex-1 font-mono text-2xs"
            aria-label="自定义直连地址"
            placeholder="https://agent.example.com"
            value={directInput}
            disabled={savingDirect || readOnly}
            onChange={(e) => setDirectInput(e.target.value)}
            spellCheck={false}
            autoCapitalize="off"
          />
          <button type="submit" className="btn-outline" disabled={savingDirect || readOnly || !directInput.trim()}>
            {savingDirect ? <Spinner /> : "添加"}
          </button>
        </form>
      </div>
      {sshTunnels.length > 0 && (
        <div
          id="setting-ssh-tunnels"
          tabIndex={-1}
          className="overflow-hidden rounded-lg border border-line/70 bg-panel scroll-mt-6 outline-none"
        >
          <div className="flex items-center gap-2 border-b border-line/60 px-3.5 py-2.5">
            <Terminal className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
            <span className="text-[13px] font-medium text-fg">SSH 隧道</span>
            <span className="rounded-full bg-sunken px-1.5 py-px text-[10px] font-medium tabular-nums text-muted">
              {sshTunnels.length}
            </span>
          </div>
          <div className="divide-y divide-line/50">
            {sshTunnels.map((t) => (
              <EnvironmentRow
                key={t.id}
                icon={<Terminal />}
                dot={t.status === "running" ? "online" : "offline"}
                label={t.label}
                subtitle={`${t.target} → ${t.local_url}`}
              >
                <button type="button" className="text-action text-danger text-2xs" onClick={() => void stopSsh(t)}>断开</button>
              </EnvironmentRow>
            ))}
          </div>
        </div>
      )}
    </>,
  );
}
