// 入组：本端在账号信任组中的状态（成员 / 等待批准）、自动提交入组申请，以及新设备上显示的二维码 + 8 位确认码。
import { BellRing, RefreshCw } from "lucide-react";
import qrcode from "qrcode-generator";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  getEnrollConfirmation, isControlOnly, isMock, logout, refreshDirectory, submitEnrollRequest, useAccount, useConn,
} from "../core";
import { loadIdentity } from "../core/tunnel/crypto";
import { cx, href, Spinner, toast } from "../ui";

/** T3 qr-code.tsx 的做法：按行合并深色模块，输出单条 SVG path */
export const QRCode = memo(function QRCode({ value, size = 168, label = "二维码" }: { value: string; size?: number; label?: string }) {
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
    <svg role="img" aria-label={label} viewBox={`0 0 ${n} ${n}`} width={size} height={size} shapeRendering="crispEdges">
      <rect width={n} height={n} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
});

// ---------------------------------------------------------------- 错误文案

const ERRORS: Record<string, string> = {
  EMAIL_EXISTS_USE_EXISTING_LOGIN: "该邮箱已属于另一个账号。请用原来的方式登录，再到「登录方式」里绑定。",
  IDENTITY_IN_USE: "这个登录方式已绑定其他账号",
  LAST_IDENTITY: "至少保留一种登录方式",
  REAUTH_REQUIRED: "需要重新验证身份，请退出后重新登录再操作",
  INVALID_CODE: "验证码错误或已过期",
  INVALID_EMAIL: "邮箱格式不正确",
  RATE_LIMIT: "操作太频繁，请稍后再试",
  PROVIDER_DISABLED: "该登录方式暂不可用",
  INVALID_STATE: "登录已超时，请重新发起",
  INVALID_PROVIDER_RESPONSE: "第三方登录失败，请重试",
  REQUEST_UNAVAILABLE: "请求已失效，请让新设备重新登录",
  INVALID_ENROLL_TOKEN: "接入命令已失效，请重新生成",
  UNAUTHORIZED: "登录已失效，请重新登录",
  "Enrollment confirmation mismatch": "确认码不一致，请核对新设备屏幕上的码",
  "Enrollment expired or stale": "请求已过期，请让新设备重新登录",
  "Enrollment head or approver mismatch": "信任组已变化或本机无批准权限，请刷新后重试",
  "Unauthorized grant": "不能授予超出本机的权限",
  "Unauthorized removal": "本机没有移除设备的权限",
  "Fleet fork": "信任链校验失败，已停止连接",
};
export function accountError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e ?? "");
  const key = Object.keys(ERRORS).find((k) => raw.includes(k));
  if (key) return ERRORS[key];
  const status = (e as { status?: number })?.status;
  if (status === 0 || /fetch|network/i.test(raw)) return "无法连接账号服务";
  return raw && raw.length < 60 ? raw : "操作失败";
}

// ---------------------------------------------------------------- 状态

/** 桌面端由本机后端代表加入信任组；网页控制端与演示模式用浏览器自己的身份 */
const viaHost = () => !isMock() && !isControlOnly();

export function browserLabel() {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android"
    : /Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "设备";
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "浏览器";
  return `${os} · ${browser}`;
}

/** 本端在信任组里的公钥 */
export function useSelfKey(): string | null {
  const { account } = useAccount();
  const hostPub = useConn("local")?.info?.public_key || null;
  const host = viaHost();
  const [browser, setBrowser] = useState<{ account: string; pub: string } | null>(null);
  useEffect(() => {
    if (!account || host) return;
    let live = true;
    loadIdentity(account.id).then((id) => live && setBrowser({ account: account.id, pub: id.pub }), () => {});
    return () => { live = false; };
  }, [account?.id, host]);
  if (!account) return null;
  return host ? hostPub : browser?.account === account.id ? browser.pub : null;
}

export type EnrollPhase = "signed-out" | "loading" | "member" | "waiting" | "bootstrapping";
export function useEnrollState() {
  const s = useAccount();
  const self = useSelfKey();
  const member = self ? s.members.find((m) => m.public_key === self) : undefined;
  const own = self ? s.requests.find((r) => r.public_key === self && r.status === "pending") : undefined;
  const phase: EnrollPhase = !s.account ? "signed-out" : !self ? "loading" : member ? "member" : s.fleetHead.seq < 0 ? "bootstrapping" : "waiting";
  const canApprove = !!member?.scopes.includes("operate");
  const now = Date.now() / 1000;
  const incoming = canApprove ? s.requests.filter((r) => r.status === "pending" && r.public_key !== self && r.expires_at > now) : [];
  return { ...s, self, member, own, phase, canApprove, incoming };
}

// 每个账号 + 身份 + 链头只自动提交一次；过期后由用户点「重新发起」
const submitted = new Set<string>();
const retryListeners = new Set<() => void>();
export function retryEnroll() {
  submitted.clear();
  retryListeners.forEach((f) => f());
}

/** 在 App 中挂载一次：自动提交入组申请、等待期间轮询、入组成功提示 */
export function useEnrollDriver() {
  const st = useEnrollState();
  const host = useConn("local");
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    const f = () => setNonce((n) => n + 1);
    retryListeners.add(f);
    return () => void retryListeners.delete(f);
  }, []);
  const accountId = st.account?.id;
  useEffect(() => {
    if (!accountId || !st.self) return;
    // 信任组为空：网页端自建 genesis；桌面端由本机后端自行初始化
    const needs = (st.phase === "waiting" && !st.own) || (st.phase === "bootstrapping" && !viaHost());
    const key = `${accountId}:${st.self}:${st.fleetHead.seq}`;
    if (!needs || submitted.has(key)) return;
    submitted.add(key);
    const name = viaHost() ? host?.name || "桌面端" : browserLabel();
    void submitEnrollRequest(name, viaHost() ? host?.platform ?? "desktop" : "web").catch((e) => toast(accountError(e), "error"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, st.self, st.phase, st.own?.id, st.fleetHead.seq, nonce]);
  useEffect(() => {
    if (st.phase !== "waiting") return;
    const t = setInterval(() => void refreshDirectory().catch(() => {}), 4000);
    return () => clearInterval(t);
  }, [st.phase]);
  const prev = useRef(st.phase);
  useEffect(() => {
    if (prev.current === "waiting" && st.phase === "member") toast("已加入信任组", "ok");
    prev.current = st.phase;
  }, [st.phase]);
}

// ---------------------------------------------------------------- 等待批准卡片

export default function EnrollWait({ page }: { page?: boolean }) {
  const st = useEnrollState();
  const own = st.own;
  const challenged = !!(own?.approver_public_key && own.challenge_nonce);
  const [confirm, setConfirm] = useState<{ id: string; qrUri: string; code: string } | null>(null);
  useEffect(() => {
    if (!own || !challenged) return setConfirm(null);
    let live = true;
    getEnrollConfirmation(own.id).then(
      (r) => live && setConfirm({ id: own.id, qrUri: r.qrUri, code: r.code }),
      () => live && setConfirm(null),
    );
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [own?.id, own?.challenge_nonce, own?.approver_public_key, st.fleetHead.hash, challenged]);
  if (st.phase !== "waiting") return null;
  const notified = st.devices.filter((d) => d.kind === "device" && st.members.some((m) => m.public_key === d.public_key && m.scopes.includes("operate")));
  const shown = confirm && confirm.id === own?.id ? confirm : null;
  const card = (
    <section aria-labelledby="enroll-wait-title"
      className={cx("w-full overflow-hidden rounded-xl border border-line/60 bg-panel shadow-[0_1px_2px_rgb(0_0_0/0.04)]", page && "max-w-[420px]")}>
      <div className="px-5 pt-5">
        <h2 id="enroll-wait-title" className="text-base font-semibold text-fg">等待批准</h2>
        <p className="mt-0.5 truncate text-2xs text-muted">{st.account?.contact_email ?? st.account?.display_name}</p>
      </div>
      {shown ? (
        <div className="flex flex-col items-center gap-3 px-5 pb-5 pt-4">
          <div className="rounded-xl bg-white p-3"><QRCode value={shown.qrUri} size={208} label="入组二维码" /></div>
          <div className="font-mono text-2xl font-semibold tracking-[0.2em] text-fg" aria-label={`确认码 ${shown.code.split("").join(" ")}`}>{shown.code}</div>
          <p className="text-center text-2xs text-muted">在已登录的设备上扫码；没有摄像头时，输入上面的确认码</p>
        </div>
      ) : own ? (
        <ol className="flex flex-col gap-2.5 px-5 pb-5 pt-4 text-sm text-fg">
          <li className="flex gap-2.5"><Step n={1} />在已登录的设备上打开「批准新设备」提示</li>
          <li className="flex gap-2.5"><Step n={2} />用它扫描这里出现的二维码</li>
          <li className="flex items-center gap-2 pl-7 text-2xs text-muted"><Spinner className="h-3 w-3" />等待对方响应</li>
        </ol>
      ) : (
        <div className="flex items-center justify-between gap-3 px-5 pb-5 pt-4">
          <p className="text-sm text-muted">请求已过期</p>
          <button className="btn-outline" onClick={retryEnroll}><RefreshCw className="h-4 w-4" />重新发起</button>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-line/50 px-5 py-2.5 text-2xs text-muted">
        <span className="flex min-w-0 items-center gap-1.5">
          <BellRing className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="truncate">{notified.length ? `已通知 ${notified.map((d) => d.name).join("、")}` : "已通知账号下的设备"}</span>
        </span>
        <span className="flex items-center gap-1">
          <a className="text-action" href={href("environments", "lan")}>离线局域网配对</a>
          {page && <button className="text-action" onClick={() => void logout().catch(() => {})}>退出登录</button>}
        </span>
      </div>
    </section>
  );
  return page ? <div className="flex h-full items-center justify-center overflow-y-auto bg-app p-4">{card}</div> : card;
}

export function Step({ n }: { n: number }) {
  return <span aria-hidden className="mt-px flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full bg-hover text-[11px] font-medium text-muted">{n}</span>;
}
