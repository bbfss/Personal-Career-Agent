// 设置 › 账号：未登录时是统一登录卡片（微信 / QQ / Google 快捷登录 + 任意邮箱验证码）；
// 登录后管理登录方式、信任组设备、待批准请求和无界面服务器接入。
import { LogOut, Mail, Monitor, Plus, Server, Smartphone, Wifi } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import {
  isControlOnly, isMock, loadProviders, logout, revokeMember, setRequireApproval, sendEmailOtp, startOAuthLogin, unlinkIdentity, useAccount, useConn, verifyEmailOtp,
} from "../core";
import type { CloudIdentity, ProviderId } from "../core/cp-types";
import { cx, href, Spinner, Switch, toast } from "../ui";
import { memberLabel } from "../components/ApprovalBanner";
import EnrollWait, { accountError, browserLabel, useEnrollState } from "../components/EnrollWait";
import { AccountAvatar, EnvironmentRow, Page, PendingRows, SettingsRow, SettingsSection, VpsBind } from "./Environments";

// ---------------------------------------------------------------- 登录方式

type OAuthId = Exclude<ProviderId, "email">;
const OAUTH_ORDER: OAuthId[] = ["wechat", "qq", "google"];

function WeChatMark() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="h-[18px] w-[18px]">
      <path fill="#07C160" d="M9 3C4.6 3 1 6 1 9.7c0 2.1 1.1 4 2.9 5.2l-.7 2.6 3-1.5c.9.3 1.9.4 2.8.4h.4a5.6 5.6 0 0 1-.2-1.5c0-3.6 3.4-6.4 7.6-6.4h.5C16.6 5.4 13.2 3 9 3z" />
      <path fill="#07C160" d="M23 14.8c0-3.1-3-5.6-6.6-5.6s-6.6 2.5-6.6 5.6 3 5.6 6.6 5.6c.8 0 1.5-.1 2.2-.3l2.4 1.3-.6-2.1c1.6-1 2.6-2.6 2.6-4.5z" />
      <circle cx="6.2" cy="8.2" r="1" fill="#fff" /><circle cx="11.6" cy="8.2" r="1" fill="#fff" />
      <circle cx="14.2" cy="13.6" r=".85" fill="#fff" /><circle cx="18.6" cy="13.6" r=".85" fill="#fff" />
    </svg>
  );
}
function QQMark() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="h-[18px] w-[18px]">
      <path fill="#12B7F5" d="M12 2C8.7 2 6.4 4.6 6.4 8.1c0 .5 0 1 .1 1.4-.9 1.2-2.3 3.4-2.3 5.4 0 1.2.4 1.6.8 1.6.4 0 .9-.6 1.3-1.3.3 1 .9 1.9 1.7 2.6-1 .4-1.8 1-1.8 1.7 0 1 1.9 1.5 4 1.5 1.2 0 2.3-.2 3-.5h1.6c.7.3 1.8.5 3 .5 2.1 0 4-.5 4-1.5 0-.7-.8-1.3-1.8-1.7.8-.7 1.4-1.6 1.7-2.6.4.7.9 1.3 1.3 1.3.4 0 .8-.4.8-1.6 0-2-1.4-4.2-2.3-5.4.1-.4.1-.9.1-1.4C17.6 4.6 15.3 2 12 2z" />
    </svg>
  );
}
function GoogleMark() {
  return (
    <svg viewBox="0 0 48 48" aria-hidden className="h-[18px] w-[18px]">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}
const PROVIDER: Record<ProviderId, { name: string; icon: () => ReactNode }> = {
  wechat: { name: "微信", icon: WeChatMark },
  qq: { name: "QQ", icon: QQMark },
  google: { name: "Google", icon: GoogleMark },
  email: { name: "邮箱", icon: () => <Mail className="h-[18px] w-[18px] text-muted" aria-hidden /> },
};

/** OAuth 回调带回的错误（auth_error=…），由 main.tsx 暂存一次 */
const AUTH_ERROR_KEY = "pca.auth_error";
function takeAuthError() {
  try {
    const v = sessionStorage.getItem(AUTH_ERROR_KEY);
    sessionStorage.removeItem(AUTH_ERROR_KEY);
    return v ? accountError(Error(v)) : "";
  } catch {
    return "";
  }
}

function useProviders() {
  const { providers } = useAccount();
  const [state, setState] = useState<"loading" | "ready" | "error">(providers.length ? "ready" : "loading");
  const load = () => {
    setState((s) => (s === "ready" ? s : "loading"));
    loadProviders().then(() => setState("ready"), () => setState("error"));
  };
  useEffect(load, []);
  const enabled = providers.filter((p) => p.enabled).map((p) => p.id);
  return { state, reload: load, oauth: OAUTH_ORDER.filter((id) => enabled.includes(id)), email: enabled.includes("email") };
}

const OTP_LEN = 8;
function EmailOtp({ intent, onDone }: { intent: "login" | "link"; onDone?: () => void }) {
  const [email, setEmail] = useState("");
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!cooldown) return;
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);
  const send = async () => {
    const addr = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) return setError("请输入有效的邮箱地址");
    setBusy(true);
    setError("");
    try {
      const r = await sendEmailOtp(addr, intent);
      setChallenge(r.challenge_id);
      setCode("");
      setCooldown(r.cooldown ?? 60);
    } catch (e) {
      setError(accountError(e));
    } finally {
      setBusy(false);
    }
  };
  const verify = async (value = code) => {
    if (!challenge) return;
    if (!new RegExp(`^\\d{${OTP_LEN}}$`).test(value)) return setError(`请输入 ${OTP_LEN} 位数字验证码`);
    setBusy(true);
    setError("");
    try {
      await verifyEmailOtp(email.trim(), challenge, value);
      onDone?.();
    } catch (e) {
      setError(accountError(e));
    } finally {
      setBusy(false);
    }
  };
  if (!challenge) {
    return (
      <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <label className="sr-only" htmlFor={`otp-email-${intent}`}>邮箱</label>
        <input id={`otp-email-${intent}`} className="input h-10" type="email" inputMode="email" autoComplete="email" placeholder="任意邮箱，如 name@qq.com"
          value={email} onChange={(e) => setEmail(e.target.value)} />
        {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
        <button type="submit" className="btn-primary h-10" disabled={busy || !email.trim()}>{busy ? <Spinner /> : "发送验证码"}</button>
      </form>
    );
  }
  return (
    <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); void verify(); }}>
      <p className="text-2xs text-muted">
        验证码已发送至 <span className="font-medium text-fg">{email.trim()}</span>
        <button type="button" className="ml-1 text-primary hover:underline" onClick={() => { setChallenge(null); setError(""); }}>更换</button>
      </p>
      <label className="sr-only" htmlFor={`otp-code-${intent}`}>{OTP_LEN} 位验证码</label>
      <input id={`otp-code-${intent}`} className="input h-10 text-center font-mono text-lg tracking-[0.3em]" autoFocus inputMode="numeric" autoComplete="one-time-code"
        maxLength={OTP_LEN} placeholder={"0".repeat(OTP_LEN)} value={code}
        onChange={(e) => {
          const v = e.target.value.replace(/\D/g, "").slice(0, OTP_LEN);
          setCode(v);
          if (v.length === OTP_LEN && !busy) void verify(v);
        }} />
      {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
      <button type="submit" className="btn-primary h-10" disabled={busy || code.length !== OTP_LEN}>{busy ? <Spinner /> : intent === "link" ? "绑定" : "登录"}</button>
      <button type="button" className="text-action self-center" disabled={busy || cooldown > 0} onClick={() => void send()}>
        {cooldown > 0 ? `重新发送（${cooldown}s）` : "重新发送"}
      </button>
    </form>
  );
}

function OAuthButtons({ ids, intent }: { ids: OAuthId[]; intent: "login" | "link" }) {
  const [busy, setBusy] = useState<OAuthId | null>(null);
  const go = async (id: OAuthId) => {
    setBusy(id);
    try {
      await startOAuthLogin(id, intent);
    } catch (e) {
      toast(accountError(e), "error");
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className={cx("grid gap-1.5", ids.length >= 3 ? "grid-cols-3" : ids.length === 2 ? "grid-cols-2" : "grid-cols-1")}>
      {ids.map((id) => {
        const Icon = PROVIDER[id].icon;
        return (
          <button key={id} type="button" className="btn-outline h-10 min-w-0 justify-center gap-1.5 px-1.5" disabled={!!busy} onClick={() => void go(id)}>
            {busy === id ? <Spinner /> : <Icon />}<span className="truncate">{PROVIDER[id].name}{intent === "login" ? " 登录" : ""}</span>
          </button>
        );
      })}
    </div>
  );
}

function LoginCard() {
  const p = useProviders();
  const [error] = useState(takeAuthError);
  const none = p.state === "ready" && !p.oauth.length && !p.email;
  return (
    <div className="flex min-h-full items-center justify-center py-6">
      <div className="w-full max-w-[420px] rounded-xl border border-line/60 bg-panel p-6 shadow-[0_1px_2px_rgb(0_0_0/0.04)]">
        <h2 className="text-lg font-semibold text-fg">登录</h2>
        <p className="mt-0.5 text-2xs text-muted">同一账号下的设备自动互相连接</p>
        <div className="mt-5 flex flex-col gap-4">
          {p.state === "loading" && !p.oauth.length && !p.email && <div className="flex justify-center py-6 text-muted"><Spinner /></div>}
          {(p.state === "error" || none) && (
            <div className="flex items-center justify-between gap-3 rounded-lg bg-sunken px-3 py-2.5">
              <p className="text-2xs text-muted">{none ? "登录服务暂未开放" : "无法连接登录服务"}</p>
              <button className="text-action" onClick={p.reload}>重试</button>
            </div>
          )}
          {p.oauth.length > 0 && <OAuthButtons ids={p.oauth} intent="login" />}
          {p.oauth.length > 0 && p.email && (
            <div className="flex items-center gap-3 text-2xs text-faint"><span className="h-px flex-1 bg-line" />或用邮箱登录<span className="h-px flex-1 bg-line" /></div>
          )}
          {p.email && <EmailOtp intent="login" />}
          {isMock() && p.email && <p className="text-center text-2xs text-faint">演示验证码 12345678</p>}
          {error && <p role="alert" className="text-2xs text-danger">{error}</p>}
        </div>
        <div className="mt-5 border-t border-line/50 pt-3">
          <a className="text-action" href={href("environments", "lan")}><Wifi className="h-3.5 w-3.5" />离线局域网配对（无需账号）</a>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- 已登录

const fmtDate = (t: number) => new Date(t < 1e12 ? t * 1000 : t).toLocaleDateString("zh-CN");

function Identities() {
  const { identities } = useAccount();
  const p = useProviders();
  const [linkEmail, setLinkEmail] = useState(false);
  const linked = new Set(identities.map((i) => i.provider));
  const more = p.oauth.filter((id) => !linked.has(id));
  const only = identities.length <= 1;
  const unlink = async (i: CloudIdentity) => {
    if (!window.confirm(`解绑${PROVIDER[i.provider].name}「${i.email ?? i.subject_masked}」？之后不能再用它登录这个账号。`)) return;
    try {
      await unlinkIdentity(i.id);
      toast("已解绑", "ok");
    } catch (e) {
      toast(accountError(e), "error");
    }
  };
  return (
    <SettingsSection title="登录方式">
      {identities.map((i) => {
        const Icon = PROVIDER[i.provider].icon;
        return (
          <EnvironmentRow key={i.id} icon={<Icon />} label={PROVIDER[i.provider].name}
            subtitle={`${i.email ?? i.subject_masked} · ${fmtDate(i.created_at)} 绑定`}>
            <button className="text-action" disabled={only} title={only ? "至少保留一种登录方式" : undefined} onClick={() => void unlink(i)}>解绑</button>
          </EnvironmentRow>
        );
      })}
      {(more.length > 0 || p.email) && (
        <SettingsRow title="绑定更多" control={p.email && !linkEmail ? (
          <button className="btn-outline" onClick={() => setLinkEmail(true)}><Plus className="h-4 w-4" />邮箱</button>
        ) : undefined}>
          {more.length > 0 && <div className="mt-2.5"><OAuthButtons ids={more} intent="link" /></div>}
          {linkEmail && (
            <div className="mt-2.5 max-w-[360px]">
              <EmailOtp intent="link" onDone={() => { setLinkEmail(false); toast("已绑定邮箱", "ok"); }} />
            </div>
          )}
        </SettingsRow>
      )}
    </SettingsSection>
  );
}

function Members() {
  const st = useEnrollState();
  const [changing, setChanging] = useState(false);
  const toggle = async () => {
    setChanging(true);
    try { await setRequireApproval(!st.requireApproval); }
    catch (e) { toast(accountError(e), "error"); }
    finally { setChanging(false); }
  };
  const host = useConn("local");
  const byDevice = new Map(st.devices.map((d) => [d.device_id, d]));
  const byKey = new Map(st.devices.map((d) => [d.public_key, d]));
  const remove = async (pub: string, name: string) => {
    if (!window.confirm(`把「${name}」移出信任组？\n它会立即断开，需重新登录并批准才能再连。`)) return;
    try {
      await revokeMember(pub);
      toast(`已移出 ${name}`, "ok");
    } catch (e) {
      toast(accountError(e), "error");
    }
  };
  return (
    <SettingsSection title="信任组设备">
      <SettingsRow title="新设备二次验证" description={st.requireApproval ? "开启：新设备需已有设备批准并核对 6 位码" : "关闭：新设备验证后自动加入"}
        control={<>{changing && <Spinner />}<Switch label="新设备二次验证" checked={st.requireApproval}
          disabled={changing || !st.canApprove || st.member?.targets !== "*"} onChange={() => void toggle()} /></>} />
      {st.members.map((m) => {
        const d = (m.device_id && byDevice.get(m.device_id)) || byKey.get(m.public_key);
        const self = m.public_key === st.self;
        const name = d?.name ?? (self ? (isMock() || isControlOnly() ? browserLabel() : host?.name ?? "本机") : memberLabel(m.public_key) ?? `客户端 ${m.public_key.slice(0, 6)}`);
        const parts = [
          self ? "本机" : d ? (d.online ? "在线" : "离线") : "客户端",
          m.scopes.includes("operate") ? "可操作" : "只读",
          m.targets === "*" ? "" : `限 ${m.targets.length} 台设备`,
        ].filter(Boolean);
        const icon = d?.platform === "linux" ? <Server /> : !d && /iphone|android|ios/i.test(name) ? <Smartphone /> : <Monitor />;
        return (
          <EnvironmentRow key={m.public_key} icon={icon} label={name} subtitle={parts.join(" · ")}>
            {!self && st.canApprove && <button className="text-action text-danger" onClick={() => void remove(m.public_key, name)}>移除</button>}
          </EnvironmentRow>
        );
      })}
      {st.members.length === 0 && <SettingsRow title={st.phase === "waiting" ? "等待批准后显示" : <Spinner />} />}
      <PendingRows requests={st.incoming} />
    </SettingsSection>
  );
}

export default function Account() {
  const st = useEnrollState();
  if (!st.account) {
    return (
      <div className="h-full overflow-y-auto bg-app px-4">
        <h1 className="sr-only">账号</h1>
        <LoginCard />
      </div>
    );
  }
  const a = st.account;
  return (
    <Page title="账号">
      <div className="flex items-center gap-3 rounded-xl border border-line/60 bg-panel px-4 py-4 shadow-[0_1px_2px_rgb(0_0_0/0.04)]">
        <AccountAvatar name={a.display_name} size={44} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-fg">{a.display_name}</p>
          <p className="truncate text-2xs text-muted">{a.contact_email ?? "未设置邮箱"}</p>
        </div>
        <button className="btn-ghost" onClick={() => void logout().catch((e) => toast(accountError(e), "error"))}><LogOut className="h-4 w-4" />退出登录</button>
      </div>
      <EnrollWait />
      <Identities />
      <Members />
      <SettingsSection title="绑定无界面服务器（VPS）">
        <VpsBind />
      </SettingsSection>
    </Page>
  );
}
