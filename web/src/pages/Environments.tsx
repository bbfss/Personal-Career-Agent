// 设置 › 环境 / 共享与访问。布局与交互参照 T3 Code（MIT）的 ConnectionsSettings、EnvironmentRow、
// AuthorizedClientsSettings：分组卡片 + 设备行；「环境」管这台客户端连哪些设备，「共享与访问」管谁能连本机。
// 账号目录里的设备（云端）与离线配对的设备（Phase 2）合并显示；添加环境按电脑 / 服务器 / 手机分别引导。
import {
  Check, ChevronRight, Copy, Ellipsis, Laptop, Link2, MessagesSquare, Monitor, Plus, RefreshCw, Server, SlidersHorizontal, Smartphone, Terminal,
  Trash2, UserMinus, UserRound, Wifi,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  addDevice, ApiError, approveDeviceCode, createVpsEnrollToken, DeviceError, forgetDevice, isControlOnly, pairingLink, parsePairing, platform,
  refreshDirectory, renameEndpoint, retryDevice, revokeLanGuest, revokeMember, setDesktopRole, setDeviceEnabled, setScope, useClient, useDesktopHostState,
  useDeviceConn, useDevices, watchDevices,
  type AuthSession, type DeviceKey, type DeviceStatus, type NetworkAccess, type PairingCode, type RouteKind, type SavedDevice,
} from "../core";
import type { CloudDevice, CloudEndpoint, EnrollRequest } from "../core/cp-types";
import { cx, DeviceScopeSelect, go, href, Modal, Popover, ReadOnlyBadge, Spinner, Switch, toast, useMedia } from "../ui";
import { ApprovalModal, requestIcon } from "../components/ApprovalBanner";
import EnrollWait, { accountError, browserLabel, QRCode, Step, useEnrollState } from "../components/EnrollWait";

export const CONTROL_URL = "https://serviceagent.bbfss.net";

// ---------------------------------------------------------------- 布局原件（对应 T3 settingsLayout / SettingsGroup）

export function SettingsSection({ title, titleAction, headerAction, children }: {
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

export function SettingsRow({ title, description, control, children }: {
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

export type StatusDot = "online" | "offline" | "connecting";

const STATUS_DOT_META: Record<StatusDot, { cls: string; label: string }> = {
  online: { cls: "bg-ok", label: "在线" },
  offline: { cls: "bg-danger", label: "离线" },
  connecting: { cls: "bg-warn", label: "连接中" },
};

function DeviceIconBadge({ icon, dot, dimmed }: { icon: ReactNode; dot?: StatusDot; dimmed?: boolean }) {
  const meta = dot ? STATUS_DOT_META[dot] : null;
  return (
    <span className="relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-sunken/80">
      <span className={cx("text-muted [&>svg]:h-4 [&>svg]:w-4", dimmed && "opacity-60")}>{icon}</span>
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

/** 账号下全部接入设备与遥控端统一列表（支持点击名称改名与任意端一键踢出） */
export function AccountEndpointsList({
  endpoints,
  selfKey,
  canManageAll,
}: {
  endpoints: CloudEndpoint[];
  selfKey: string | null;
  canManageAll: boolean;
}) {
  const kick = async (ep: CloudEndpoint) => {
    if (ep.role === "lan_guest" && ep.host_device_id && ep.session_id) {
      const disconnectNote = ep.online
        ? "它会立即断开连接，无法继续查看或操作账号设备。"
        : "当前宿主机离线，待宿主机恢复联网后将自动断开该临时访问。";
      if (!window.confirm(`踢出临时局域网设备「${ep.name}」？\n${disconnectNote}`)) return;
      try {
        const res = await revokeLanGuest(ep.host_device_id, ep.session_id);
        toast(
          res.delivery === "queued"
            ? `已登记踢出 ${ep.name}，待宿主机恢复联网后自动断开`
            : `已踢出 ${ep.name}`,
          "ok",
        );
      } catch (e) {
        toast(accountError(e), "error");
      }
      return;
    }
    const roleHint = ep.role === "server" ? "\n它是客服服务端，移出后将自动停止对外回复。" : "";
    const identityLine = `平台：${ep.platform || "unknown"} · 指纹：${ep.key_fp.slice(0, 8)}`;
    if (
      !window.confirm(
        `把「${ep.name}」踢出账号？\n${identityLine}\n它将立即断开连接，需重新批准才能再连。${roleHint}`,
      )
    )
      return;
    try {
      await revokeMember(ep.public_key);
      toast(`已踢出 ${ep.name}`, "ok");
    } catch (e) {
      toast(accountError(e), "error");
    }
  };
  if (!endpoints.length) return null;
  return (
    <>
      {endpoints.map((ep) => {
        const isLanGuest = ep.role === "lan_guest" || ep.temporary === true;
        const self = !isLanGuest && ep.public_key === selfKey;
        const canEdit = !isLanGuest && (self || canManageAll);
        const plat = (ep.platform || "").toLowerCase();
        const icon = isLanGuest ? (
          <Wifi />
        ) : plat === "linux" ? (
          <Server />
        ) : /iphone|ipad|android|ios/i.test(ep.name + plat) ? (
          <Smartphone />
        ) : plat === "mac" ? (
          <Laptop />
        ) : (
          <Monitor />
        );
        const roleLabel = isLanGuest
          ? `经由 ${ep.host_name || "局域网主机"}`
          : ep.role === "server"
            ? "客服服务端"
            : "遥控端";
        const statusText =
          ep.status === "online" && ep.connections > 1
            ? `在线 · ${ep.connections} 个连接`
            : ENDPOINT_STATUS_TEXT[ep.status];
        const parts = [
          self ? "本机" : null,
          roleLabel,
          statusText,
          ep.status !== "online" && ep.last_seen_at ? `${ago(ms(ep.last_seen_at))}在线` : null,
          ep.scopes.includes("operate") ? "可操作" : "只读",
        ].filter(Boolean);
        return (
          <EnvironmentRow
            key={ep.key_fp}
            icon={icon}
            dot={ep.online ? "online" : "offline"}
            label={
              <span className="inline-flex max-w-full items-center gap-1.5">
                <InlineEndpointName endpoint={ep} fallbackName={ep.name} canEdit={canEdit} />
                {isLanGuest && (
                  <span className="shrink-0 rounded bg-warn-soft px-1.5 py-px text-[10px] font-medium text-warn">
                    临时
                  </span>
                )}
              </span>
            }
            subtitle={parts.join(" · ")}
          >
            {ep.role === "server" && ep.device_id && (
              <button
                className="icon-btn h-7 w-7"
                aria-label="查看会话"
                title="查看会话"
                onClick={() => viewConversations(self ? "local" : ep.device_id!)}
              >
                <MessagesSquare className="h-4 w-4" />
              </button>
            )}
            {!self && canManageAll && (
              <button className="text-action text-danger" onClick={() => void kick(ep)}>
                踢出
              </button>
            )}
          </EnvironmentRow>
        );
      })}
    </>
  );
}

export function Page({ title, children }: { title: string; children: ReactNode }) {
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

const ROUTE_TEXT: Record<RouteKind, string> = { loopback: "本机", lan: "局域网", tailscale: "Tailscale", ssh: "SSH", connect: "云中继", direct: "直连" };
const routeText = (url: string, status?: DeviceStatus) => (status?.routeKind ? ROUTE_TEXT[status.routeKind] : routeLabel(url));
const isTroubled = (status?: DeviceStatus) => status?.phase === "offline" || status?.phase === "unauthorized" || status?.phase === "mismatch";
const viewConversations = (id: DeviceKey) => {
  setScope(id);
  go("inbox", undefined, id);
};
const deviceIcon = (d: SavedDevice) =>
  d.platform === "linux" ? <Server /> : d.platform === "mac" || d.platform === "windows" || isPrivateHost(safeHost(d.url)) ? <Monitor /> : <Server />;
/** 账号目录里的设备还没建立连接时，用目录的在线状态 */
const ms = (t: number) => (t < 1e12 ? t * 1000 : t);
const cloudStatus = (c?: CloudDevice): DeviceStatus | undefined =>
  c && { phase: c.online ? "online" : "offline", routeKind: "connect", lastSeen: c.last_seen_at ? ms(c.last_seen_at) : undefined };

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

export function AccountAvatar({ name, size = 36 }: { name: string; size?: number }) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const initials = /^[\x00-\x7f]+$/.test(name) ? words.slice(0, 2).map((w) => w[0]).join("").toUpperCase() : [...name.trim()].slice(0, 1).join("");
  return (
    <span aria-hidden className="flex shrink-0 items-center justify-center rounded-full bg-primary font-semibold text-primary-fg"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.4) }}>{initials || "?"}</span>
  );
}

function AccountCard() {
  const st = useEnrollState();
  const card = "flex items-center gap-3 rounded-xl border border-line/60 bg-panel px-4 py-3 shadow-[0_1px_2px_rgb(0_0_0/0.04)]";
  if (!st.account) {
    return (
      <div className={card}>
        <UserRound className="h-5 w-5 shrink-0 text-muted" aria-hidden />
        <p className="min-w-0 flex-1 text-sm font-medium text-fg">登录账号自动连接设备</p>
        <a className="btn-primary" href={href("account")}>登录</a>
      </div>
    );
  }
  return (
    <a href={href("account")} className={cx(card, "transition-colors hover:bg-hover")}>
      <AccountAvatar name={st.account.display_name} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-fg">{st.account.display_name}</p>
        <p className="truncate text-2xs text-muted">{[st.account.contact_email, `${st.members.length} 台设备已加入`].filter(Boolean).join(" · ")}</p>
      </div>
      {st.incoming.length > 0 && <span className="shrink-0 rounded-full bg-warn-soft px-2 py-px text-2xs font-medium text-warn">{st.incoming.length} 个待批准</span>}
      <ChevronRight className="h-4 w-4 shrink-0 text-faint" aria-hidden />
    </a>
  );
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
export function VpsBind() {
  const st = useEnrollState();
  const [userCode, setUserCode] = useState("");
  const [busy, setBusy] = useState<"" | "code" | "token">("");
  const [error, setError] = useState("");
  const [scope, setScope] = useState<"operate" | "read">("operate");
  const [token, setToken] = useState<{ cmd: string; expires_at: number } | null>(null);
  const countdown = useCountdown(token?.expires_at);
  if (!st.account) {
    return <SettingsRow title="先登录账号" description="服务器登录同一账号后才能接入"
      control={<a className="btn-primary" href={href("account")}>登录</a>} />;
  }
  // 批准设备码只需账号会话；生成接入命令需要本端已入组且可操作
  const blocked = !st.canApprove;
  const approve = async () => {
    const c = userCode.toUpperCase().replace(/[^0-9A-Z]/g, "");
    if (c.length !== 8) return setError("设备码为 8 位");
    setBusy("code");
    setError("");
    try {
      await approveDeviceCode(c, "approve");
      setUserCode("");
      toast("已批准服务器登录", "ok");
      void refreshDirectory().catch(() => {});
    } catch (e) {
      setError(accountError(e));
    } finally {
      setBusy("");
    }
  };
  const generate = async () => {
    setBusy("token");
    try {
      const r = (await createVpsEnrollToken(scope === "operate" ? ["read", "operate"] : ["read"])) as {
        enroll_token: string;
        expires_at: number;
        command?: string;
      };
      setToken({ cmd: r.command ?? `python -m core.connector join ${r.enroll_token}`, expires_at: r.expires_at });
    } catch (e) {
      toast(accountError(e), "error");
    } finally {
      setBusy("");
    }
  };
  const expired = countdown?.left === 0;
  return (
    <>
      <SettingsRow title="输入服务器设备码" description="在服务器运行下方命令后，输入屏幕显示的 8 位设备码">
        <div className="mt-2 flex items-center gap-2 rounded-lg border border-line/60 bg-sunken px-2.5 py-1.5">
          <code className="min-w-0 flex-1 truncate font-mono text-2xs text-fg">python -m core.connector login</code>
          <CopyButton text="python -m core.connector login" />
        </div>
        <form className="mt-2.5 flex gap-2" onSubmit={(e) => { e.preventDefault(); void approve(); }}>
          <input className="input min-w-0 flex-1 font-mono uppercase tracking-[0.15em]" aria-label="服务器设备码" placeholder="XXXX-XXXX"
            value={userCode} onChange={(e) => setUserCode(e.target.value.toUpperCase().slice(0, 9))} spellCheck={false} autoCapitalize="characters" autoComplete="off" />
          <button type="submit" className="btn-primary" disabled={busy === "code"}>{busy === "code" ? <Spinner /> : "批准"}</button>
        </form>
        {error && <p role="alert" className="mt-1.5 text-2xs text-danger">{error}</p>}
      </SettingsRow>
      {!isControlOnly() && <SettingsRow title="一键接入命令" description={token && !expired ? `在服务器上粘贴运行 · ${countdown?.text} 后失效` : "生成后在服务器上粘贴运行，15 分钟内有效"}
        control={<>
          <div className="seg" role="group" aria-label="服务器权限">
            {(["operate", "read"] as const).map((s) => (
              <button key={s} type="button" className={cx("seg-item", scope === s && "seg-on")} aria-pressed={scope === s} onClick={() => setScope(s)}>{s === "operate" ? "可操作" : "只读"}</button>
            ))}
          </div>
          <button className="btn-outline" disabled={blocked || busy === "token"} onClick={() => void generate()}>
            {busy === "token" ? <Spinner /> : <Terminal className="h-4 w-4" />}{token ? "重新生成" : "生成"}
          </button>
        </>}>
        {token && !expired && (
          <div className="mt-2.5 flex items-center gap-2 rounded-lg border border-line/60 bg-sunken px-2.5 py-1.5">
            <code className="min-w-0 flex-1 truncate font-mono text-2xs text-fg">{token.cmd}</code>
            <CopyButton text={token.cmd} />
          </div>
        )}
      </SettingsRow>}
    </>
  );
}

// ---------------------------------------------------------------- 添加环境

type AddTab = "computer" | "server" | "phone";
const ADD_TABS: { key: AddTab; label: string; icon: ReactNode }[] = [
  { key: "computer", label: "电脑", icon: <Laptop className="h-3.5 w-3.5" /> },
  { key: "server", label: "服务器 VPS", icon: <Server className="h-3.5 w-3.5" /> },
  { key: "phone", label: "手机", icon: <Smartphone className="h-3.5 w-3.5" /> },
];

function Steps({ items }: { items: ReactNode[] }) {
  return (
    <ol className="flex flex-col gap-2.5 text-sm text-fg">
      {items.map((item, i) => <li key={i} className="flex gap-2.5"><Step n={i + 1} /><span className="min-w-0">{item}</span></li>)}
    </ol>
  );
}

function AddEnvironmentModal({ open, onClose, onLan }: { open: boolean; onClose: () => void; onLan: () => void }) {
  const [tab, setTab] = useState<AddTab>("computer");
  const st = useEnrollState();
  useEffect(() => {
    if (open) setTab("computer");
  }, [open]);
  const who = st.account ? `登录同一账号 ${st.account.contact_email ?? st.account.display_name}` : "登录同一个账号";
  return (
    <Modal open={open} onClose={onClose} title="添加环境" width={480}>
      <div className="flex flex-col gap-4">
        <div className="seg self-start" role="tablist" aria-label="设备类型">
          {ADD_TABS.map((t) => (
            <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} className={cx("seg-item gap-1.5", tab === t.key && "seg-on")} onClick={() => setTab(t.key)}>
              {t.icon}{t.label}
            </button>
          ))}
        </div>
        <div role="tabpanel" className="min-h-[188px]">
          {tab === "computer" && (
            <div className="flex flex-col gap-4">
              <Steps items={["在另一台 Mac 或 Windows 电脑上打开桌面端", who, "按账号设置完成新设备验证"]} />
              {!st.account && <a className="btn-primary self-start" href={href("account")} onClick={onClose}>登录账号</a>}
            </div>
          )}
          {tab === "server" && (
            <div className="overflow-hidden rounded-xl border border-line/60 [&>*+*]:border-t [&>*+*]:border-line/50"><VpsBind /></div>
          )}
          {tab === "phone" && (
            <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
              <div className="w-fit shrink-0 rounded-xl bg-white p-3"><QRCode value={CONTROL_URL} size={144} label="手机端网址二维码" /></div>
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
        <div className="border-t border-line/50 pt-3">
          <button type="button" className="text-action" onClick={onLan}><Wifi className="h-3.5 w-3.5" />离线局域网配对（无需账号）</button>
        </div>
      </div>
    </Modal>
  );
}

/** Phase 2：同一网络内用对方设备生成的配对链接 / 配对码直连，无需账号 */
function LanPairDialog({ open, onClose, localId, localName }: {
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
    <Modal open={open} onClose={onClose} title="离线局域网配对" width={440}>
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

// ---------------------------------------------------------------- 环境

function DeviceMenu({ device, cloud, canRemove }: { device: SavedDevice; cloud?: CloudDevice; canRemove: boolean }) {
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
  const parts = [`通过 ${routeText(device.url, status)}`];
  const phase = status?.phase ?? "connecting";
  parts.push(PHASE_TEXT[phase]);
  if (phase === "online" && status?.latencyMs !== undefined) parts.push(`${status.latencyMs} ms`);
  if ((phase === "offline" || phase === "disabled") && status?.lastSeen) parts.push(`${ago(status.lastSeen)}在线`);
  return parts.join(" · ");
}

// ---------------------------------------------------------------- 地图（参照 T3 EnvironmentsMap / FleetCanvas）
// 左边是这台客户端，右边一列设备；连线即路线，线型表示状态：在用 = 绿色实线，离线 = 虚线，授权失效 = 红色虚线，待批准 = 黄色点线。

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

interface MapRow { id: string; name: string; icon: ReactNode; wire: WireState; dot: StatusDot; pill: string; sub: string; bad?: boolean; dashed?: boolean; dim?: boolean }
const NODE_W = 200, NODE_H = 52, COL_GAP = 168, ROW_GAP = 16, PAD = 24;

function FleetMap({ client, rows, selected, onSelect }: {
  client: string; rows: MapRow[]; selected: string | null; onSelect: (id: string | null) => void;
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
  const count = Math.max(rows.length, 1);
  const height = Math.max(160, count * (NODE_H + ROW_GAP) - ROW_GAP + PAD * 2 + 32);
  const content = NODE_W * 2 + COL_GAP;
  const scale = Math.min(1, (width - PAD * 2) / content);
  const ox = Math.max(PAD, (width - content * scale) / 2);
  const colY = (i: number) => PAD + i * (NODE_H + ROW_GAP);
  const clientY = (count * (NODE_H + ROW_GAP) - ROW_GAP) / 2 + PAD - NODE_H / 2;
  return (
    <div ref={box} className="relative select-none overflow-hidden bg-[radial-gradient(rgb(var(--line))_1px,transparent_1px)] [background-size:16px_16px]" style={{ height }}>
      <div className="absolute left-0 top-0 origin-top-left" style={{ transform: `translate(${ox}px,0) scale(${scale})`, width: content }}>
        <svg className="pointer-events-none absolute left-0 top-0 overflow-visible" width={content} height={height} aria-hidden>
          {rows.map((r, i) => {
            const x1 = NODE_W, y1 = clientY + NODE_H / 2, x2 = NODE_W + COL_GAP, y2 = colY(i) + NODE_H / 2, mx = (x1 + x2) / 2;
            return <path key={r.id} d={`M${x1} ${y1}C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`} fill="none" stroke="currentColor"
              className={WIRE[r.wire].cls} strokeWidth={WIRE[r.wire].width} strokeDasharray={WIRE[r.wire].dash} />;
          })}
        </svg>
        {/* 路线标签：放在连线中段 */}
        {rows.map((r, i) => {
          const y = (clientY + NODE_H / 2 + colY(i) + NODE_H / 2) / 2;
          return <span key={r.id} className={cx("absolute -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-full border bg-panel px-2 py-px text-[11px] leading-4 text-muted", WIRE[r.wire].pill)}
            style={{ left: NODE_W + COL_GAP / 2, top: y }}>{r.pill}</span>;
        })}
        <div className="absolute flex items-center gap-2.5 rounded-lg border border-line bg-panel px-3 shadow-[0_1px_2px_rgb(0_0_0/0.04)]"
          style={{ left: 0, top: clientY, width: NODE_W, height: NODE_H }}>
          <Laptop className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          <div className="min-w-0"><p className="truncate text-sm font-medium">这台客户端</p><p className="truncate text-2xs text-muted">{client}</p></div>
        </div>
        {rows.map((r, i) => (
          <button key={r.id} type="button" onClick={() => onSelect(selected === r.id ? null : r.id)} aria-pressed={selected === r.id}
            className={cx("absolute flex items-center gap-2.5 rounded-lg border bg-panel px-2.5 text-left shadow-[0_1px_2px_rgb(0_0_0/0.04)] transition-colors hover:bg-hover",
              selected === r.id ? "border-primary ring-2 ring-primary/20" : "border-line", r.dashed && "border-dashed")}
            style={{ left: NODE_W + COL_GAP, top: colY(i), width: NODE_W, height: NODE_H }}>
            <DeviceIconBadge icon={r.icon} dot={r.dot} dimmed={r.dim} />
            <span className={cx("min-w-0 flex-1", r.dim && "opacity-60")}>
              <span className="block truncate text-sm font-medium">{r.name}</span>
              <span className={cx("block truncate text-2xs", r.bad ? "text-danger" : r.wire === "trying" && r.pill === "待批准" ? "text-warn" : "text-muted")}>{r.sub}</span>
            </span>
          </button>
        ))}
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

function DesktopRoleCard({ hasOtherOnlineServer }: { hasOtherOnlineServer: boolean }) {
  const { state } = useDesktopHostState();
  const [busy, setBusy] = useState(false);
  if (!platform().isDesktop || !platform().setRole) return null;
  const isAgent = state ? state.activeRole === "agent" : true;
  const switching = busy || state?.hostStatus === "switching" || state?.hostStatus === "starting";

  const toggle = async (nextAgent: boolean) => {
    if (switching) return;
    if (nextAgent && hasOtherOnlineServer) {
      if (
        !window.confirm(
          "账号下已有其他在线客服服务端。\n开启后本机将独立运行客服 Agent（数据与远端分开），请避免在两台设备上同时登录同一外部渠道账号。确认开启？",
        )
      ) {
        return;
      }
    } else if (!nextAgent) {
      if (
        !window.confirm(
          "关闭后将停止本机客服服务端，本地资料与配置会保留在磁盘上，可随时重新开启。确认切换为仅远程遥控？",
        )
      ) {
        return;
      }
    }
    setBusy(true);
    try {
      await setDesktopRole(nextAgent ? "agent" : "remote");
      toast(nextAgent ? "已开启本机客服服务端" : "已切换为仅远程遥控", "ok");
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
    "客服 Agent 正在本机运行"
  ) : (
    "远程遥控同账号其他设备上的客服服务端"
  );

  return (
    <SettingsSection title="本机角色">
      <SettingsRow
        title="在这台电脑运行客服服务端"
        description={desc}
        control={
          <>
            {switching && <Spinner className="h-3.5 w-3.5" />}
            <Switch checked={isAgent} disabled={switching} onChange={(v) => void toggle(v)} label="在这台电脑运行客服服务端" />
          </>
        }
      />
    </SettingsSection>
  );
}

export default function Environments({ routeId }: { routeId?: string }) {
  const { local, devices, statuses } = useDevices();
  const st = useEnrollState();
  const controlOnly = isControlOnly();
  const localIsServer = !controlOnly && !local.isRemoteOnly;
  const [adding, setAdding] = useState(routeId === "add");
  const [lan, setLan] = useState(routeId === "lan");
  useEffect(() => {
    if (routeId === "lan") setLan(true);
    if (routeId === "add") setAdding(true);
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
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => watchDevices(), []);
  const info = local.info;
  const cloudById = new Map(st.devices.map((d) => [d.device_id, d]));
  const endpointByDevice = new Map(st.endpoints.filter((e) => e.device_id).map((e) => [e.device_id!, e]));
  const localEndpoint = (info?.device_id && endpointByDevice.get(info.device_id)) || st.endpoints.find((e) => e.public_key === st.self);
  const canManageAll = st.canApprove && st.member?.targets === "*";
  const others = devices.filter((d) => d.id !== info?.device_id);
  const statusOf = (d: SavedDevice) => statuses[d.id] ?? cloudStatus(cloudById.get(d.id));
  const anyRemote = others.some((d) => d.enabled);
  const hasOtherOnlineServer = others.some((d) => d.enabled && statusOf(d)?.phase === "online");
  const pending = st.incoming;
  const row = (d: SavedDevice) => {
    const status = statusOf(d);
    const cloud = cloudById.get(d.id);
    const ep = endpointByDevice.get(d.id);
    const cloudOnly = !!cloud && !d.token;
    return (
      <EnvironmentRow key={d.id} icon={deviceIcon(d)} dot={statusDotOf(d.enabled, status)}
        label={<InlineEndpointName endpoint={ep} fallbackName={d.name} canEdit={canManageAll || ep?.public_key === st.self} />}
        subtitle={<span className={cx(status?.phase === "unauthorized" || status?.phase === "mismatch" ? "text-danger" : "")}>{deviceSubtitle(d, status)}</span>}
        dimmed={!d.enabled}>
        <DeviceActions id={d.id} enabled={d.enabled} status={status} />
        {!cloudOnly && <Switch checked={d.enabled} onChange={(v) => setDeviceEnabled(d.id, v)} label={`连接 ${d.name}`} />}
        <DeviceMenu device={d} cloud={cloud} canRemove={st.canApprove} />
      </EnvironmentRow>
    );
  };
  const localStatus = statuses.local;
  const localErr = localStatus?.phase === "unauthorized" || localStatus?.phase === "mismatch";
  const localRow = !localIsServer ? null : (
    <EnvironmentRow icon={<Laptop />} dot={statusDotOf(true, localStatus)}
      label={<InlineEndpointName endpoint={localEndpoint} fallbackName={local.name} canEdit={!!localEndpoint} />}
      subtitle={localErr
        ? <span className="text-danger">{PHASE_TEXT[localStatus.phase]}</span>
        : info ? `本机 · 客服服务端 · ID ${info.device_id.slice(0, 8)}` : localStatus?.phase === "connecting" ? "读取中…" : PHASE_TEXT[localStatus?.phase ?? "offline"]}>
      {(anyRemote || isTroubled(localStatus)) && <DeviceActions id="local" enabled status={localStatus} />}
    </EnvironmentRow>
  );
  const mapRows: MapRow[] = [
    ...(!localIsServer ? [] : [{
      id: "local", name: local.name, icon: <Laptop />, wire: wireState(true, localStatus), dot: statusDotOf(true, localStatus), pill: "本机",
      sub: localStatus?.phase === "online" ? "本机" : PHASE_TEXT[localStatus?.phase ?? "connecting"], bad: localErr,
      dashed: localStatus?.phase === "offline",
    }]),
    ...others.map((d): MapRow => {
      const s = statusOf(d);
      return {
        id: d.id, name: d.name, icon: deviceIcon(d), wire: wireState(d.enabled, s), dot: statusDotOf(d.enabled, s), pill: routeText(d.url, s), dim: !d.enabled, dashed: s?.phase === "offline",
        sub: !d.enabled ? PHASE_TEXT.disabled : s?.phase === "online" ? (s.latencyMs !== undefined ? `已连接 · ${s.latencyMs} ms` : "已连接") : PHASE_TEXT[s?.phase ?? "connecting"],
      };
    }),
    ...pending.map((r): MapRow => ({ id: "req:" + r.id, name: r.name, icon: requestIcon(r), wire: "trying", dot: "connecting", pill: "待批准", sub: "待批准 · 点击处理", dashed: true })),
  ];
  const selectedDevice = selected ? others.find((d) => d.id === selected) : undefined;
  const selectedRequest = selected?.startsWith("req:") ? pending.filter((r) => "req:" + r.id === selected) : [];
  return (
    <Page title="环境">
      <DesktopRoleCard hasOtherOnlineServer={hasOtherOnlineServer} />
      <AccountCard />
      {!controlOnly && <EnrollWait />}
      <SettingsSection title="环境"
        titleAction={roomForMap ? (
          <div className="seg" role="group" aria-label="显示方式">
            {(["map", "list"] as const).map((v) => <button key={v} className={cx("seg-item", view === v && "seg-on")} aria-pressed={view === v} onClick={() => pick(v)}>{v === "map" ? "地图" : "列表"}</button>)}
          </div>
        ) : null}
        headerAction={<button className="text-action" onClick={() => setAdding(true)}><Plus className="h-3.5 w-3.5" />添加环境</button>}>
        {view === "map" && mapRows.length > 0 ? (
          <>
            <FleetMap client={controlOnly ? browserLabel() : local.name} rows={mapRows} selected={selected} onSelect={setSelected} />
            {selected && (selectedDevice ? row(selectedDevice) : selected === "local" ? localRow : selectedRequest.length ? <PendingRows requests={selectedRequest} /> : null)}
          </>
        ) : (
          <>
            {localRow}
            {others.map(row)}
            <PendingRows requests={pending} />
            {others.length === 0 && pending.length === 0 && (
              <SettingsRow
                title={localIsServer ? "还没有其他设备" : "还没有可连接的客服服务端"}
                description={localIsServer ? "添加一台设备后，可以在这里查看和操作它的会话。" : "可在上方开启本机客服服务端，或添加其他设备。"}
                control={<button className="btn-outline" onClick={() => setAdding(true)}><Plus className="h-4 w-4" />添加环境</button>}
              />
            )}
          </>
        )}
      </SettingsSection>
      {st.endpoints.length > 0 && (
        <SettingsSection title="账号下所有设备">
          <AccountEndpointsList endpoints={st.endpoints} selfKey={st.self} canManageAll={canManageAll} />
        </SettingsSection>
      )}
      <AddEnvironmentModal open={adding} onClose={() => { setAdding(false); leaveRoute(); }} onLan={() => { setAdding(false); setLan(true); }} />
      <LanPairDialog open={lan} onClose={() => { setLan(false); leaveRoute(); }} localId={info?.device_id} localName={info?.name} />
    </Page>
  );
}

// ---------------------------------------------------------------- 共享与访问

/** 账号访问控制：登录同一账号即可控制账号下全部设备，不需要时随时踢出 */
function FleetSection() {
  const st = useEnrollState();
  const canManageAll = st.canApprove && st.member?.targets === "*";
  if (!st.account) {
    return (
      <SettingsSection title="账号访问">
        <SettingsRow title="登录账号" description="登录同一账号即可控制全部客服服务端，无需逐台配对"
          control={<a className="btn-outline" href={href("account")}>登录</a>} />
      </SettingsSection>
    );
  }
  return (
    <>
      <EnrollWait />
      <SettingsSection title="已接入账号的设备" headerAction={<a className="text-action" href={href("account")}>安全设置<ChevronRight className="h-3.5 w-3.5" /></a>}>
        <AccountEndpointsList endpoints={st.endpoints} selfKey={st.self} canManageAll={canManageAll} />
        {st.endpoints.length === 0 && (
          <SettingsRow title={`${st.members.length} 台设备已加入`} description={st.account.contact_email ?? st.account.display_name} />
        )}
        <PendingRows requests={st.incoming} />
      </SettingsSection>
    </>
  );
}

function PairingPanel({ network, base, readOnly }: { network: NetworkAccess; base: string; readOnly: boolean }) {
  const client = useClient();
  const [scope, setScope] = useState<"operate" | "read">("operate");
  const [pairing, setPairing] = useState<PairingCode | null>(null);
  const [busy, setBusy] = useState(false);
  const countdown = useCountdown(pairing?.expires_at);
  const expired = countdown?.left === 0;
  // 配对链接用对方能访问到的地址：局域网地址优先，其次当前设备地址
  const link = pairing ? pairingLink(network.addresses[0] ?? base, pairing.code) : "";
  const create = async () => {
    setBusy(true);
    try {
      setPairing(await client.createPairing([scope]));
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };
  if (!pairing || expired) {
    return (
      <SettingsRow title="临时配对链接" description={expired ? "配对链接已过期" : "免密码扫码连入局域网，可随时在任意端踢出"}
        control={<>
          <div className="seg" role="group" aria-label="临时访客权限">
            {(["operate", "read"] as const).map((s) => (
              <button key={s} type="button" className={cx("seg-item", scope === s && "seg-on")} aria-pressed={scope === s} onClick={() => setScope(s)}>
                {s === "operate" ? "可操作" : "只读"}
              </button>
            ))}
          </div>
          <button className="btn-outline" onClick={() => void create()} disabled={busy || readOnly}>{busy ? <Spinner /> : <Link2 className="h-4 w-4" />}创建配对链接</button>
        </>} />
    );
  }
  return (
    <div className="flex flex-col gap-4 px-3 py-3 sm:flex-row sm:items-start sm:justify-between sm:px-4">
      <div className="min-w-0 flex-1 space-y-3">
        <div>
          <p className="text-sm font-medium text-fg">临时配对链接</p>
          <p className="text-2xs text-muted">扫码或复制链接到另一台设备 · {countdown?.text} 后失效</p>
        </div>
        <div className="font-mono text-lg tracking-[0.15em] text-fg">{pairing.code}</div>
        <div className="flex items-center gap-2 rounded-lg border border-line/60 bg-sunken px-2.5 py-1.5">
          <code className="min-w-0 flex-1 truncate font-mono text-2xs text-muted">{link}</code>
          <CopyButton text={link} />
        </div>
        <button className="text-action" onClick={() => void create()} disabled={readOnly}><RefreshCw className="h-3.5 w-3.5" />重新生成</button>
      </div>
      <div className="w-fit shrink-0 self-center rounded-xl bg-white p-3 sm:self-start"><QRCode value={link} label="配对二维码" /></div>
    </div>
  );
}

export function Sharing() {
  const st = useEnrollState();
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
    if (!st.account) void loadSessions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, online, generation, !!st.account]);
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
  const hideLocalLan = !!conn?.isLocal && (isControlOnly() || conn.isRemoteOnly);
  if (hideLocalLan) {
    return (
      <Page title="共享与访问">
        <FleetSection />
      </Page>
    );
  }
  if (!conn || !online) {
    return (
      <Page title="共享与访问">
        <FleetSection />
        <SettingsSection title="临时局域网配对" headerAction={header}>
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
      <FleetSection />
      <SettingsSection title="临时局域网配对" headerAction={header}>
        <SettingsRow title={info?.name ?? conn.name} description={info ? `设备 ID ${info.device_id}` : undefined} />
        <SettingsRow title="局域网访问"
          description={pendingRestart ? <span className="text-warn">重启服务后生效</span>
            : network?.listening ? network.addresses.join(" · ") || "已开启" : `允许同一网络的设备连接${self}`}
          control={<Switch checked={!!network?.lan} disabled={!network || readOnly} onChange={(v) => void toggleLan(v)} label="局域网访问" />} />
        {network?.lan && network.listening && (
          <PairingPanel key={conn.key} network={network} base={base} readOnly={readOnly} />
        )}
      </SettingsSection>
      {!st.account && (
        <SettingsSection title="已配对的局域网设备">
          {sessions === null ? <SettingsRow title={<Spinner />} />
            : sessions.length === 0 ? <SettingsRow title={`还没有其他设备连接${self}`} />
            : sessions.map((s) => (
              <EnvironmentRow key={s.id} icon={<Wifi />} dot="online" label={s.client_label}
                subtitle={`${s.scopes.includes("operate") ? "可操作" : "只读"} · ${ago(s.last_used_at * 1000)}使用`}>
                <button className="text-action text-danger" disabled={readOnly} onClick={() => void revoke(s)}>踢出</button>
              </EnvironmentRow>
            ))}
        </SettingsSection>
      )}
    </Page>
  );
}

