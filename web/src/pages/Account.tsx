// 设置 › 账号：本机端未登录时显示登录卡片（登录组件与认证门共用，见 Gate.tsx）；
// 登录后管理登录方式、信任组设备、待批准请求和无界面服务器接入。
import { LogOut, Monitor, Plus, Server, Smartphone, Wifi } from "lucide-react";
import { useState } from "react";
import { isControlOnly, isMock, revokeMember, setRequireApproval, unlinkIdentity, useAccount, useConn } from "../core";
import type { CloudIdentity } from "../core/cp-types";
import { href, Spinner, Switch, toast } from "../ui";
import { memberLabel } from "../components/ApprovalBanner";
import EnrollWait, { accountError, browserLabel, useEnrollState } from "../components/EnrollWait";
import { EmailOtp, LoginForm, OAuthButtons, PROVIDER, signOut, useProviders } from "../Gate";
import { AccountAvatar, AccountEndpointsList, EnvironmentRow, Page, PendingRows, SettingsRow, SettingsSection, VpsBind } from "./Environments";

/** 本机端可选登录；云端网页由认证门处理，不会走到这里 */
function LoginCard() {
  return (
    <div className="flex min-h-full items-center justify-center py-6">
      <div className="flex w-full max-w-[420px] flex-col gap-4 rounded-xl border border-line/60 bg-panel p-6 shadow-[0_1px_2px_rgb(0_0_0/0.04)]">
        <h2 className="text-lg font-semibold text-fg">登录</h2>
        <LoginForm />
        {!isControlOnly() && (
          <div className="border-t border-line/50 pt-3">
            <a className="text-action" href={href("environments", "lan")}><Wifi className="h-3.5 w-3.5" />离线局域网配对（无需账号）</a>
          </div>
        )}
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
  const canManageAll = st.canApprove && st.member?.targets === "*";
  return (
    <SettingsSection title="账号设备">
      <SettingsRow title="新设备二次验证" description={st.requireApproval ? "开启：新设备需已有设备批准并核对 6 位码" : "关闭：新设备验证后自动加入"}
        control={<>{changing && <Spinner />}<Switch label="新设备二次验证" checked={st.requireApproval}
          disabled={changing || !canManageAll} onChange={() => void toggle()} /></>} />
      {st.endpoints.length > 0 ? (
        <AccountEndpointsList endpoints={st.endpoints} selfKey={st.self} canManageAll={canManageAll} />
      ) : st.members.map((m) => {
        const d = (m.device_id && byDevice.get(m.device_id)) || byKey.get(m.public_key);
        const self = m.public_key === st.self;
        const cleanLabel = (raw?: string | null) => {
          const s = raw?.trim();
          return s && !/^[0-9a-f]{32}$/i.test(s) ? s : null;
        };
        const name =
          cleanLabel(d?.name) ??
          cleanLabel(m.label) ??
          (self ? (isMock() || isControlOnly() ? browserLabel() : host?.name ?? "本机") : cleanLabel(memberLabel(m.public_key)) ?? "未命名设备");
        const plat = (d?.platform ?? m.platform ?? "").toLowerCase();
        const parts = [
          self ? "本机" : d ? (d.online ? "在线" : "离线") : "遥控端",
          m.scopes.includes("operate") ? "可操作" : "只读",
          m.targets === "*" ? "" : `限 ${m.targets.length} 台设备`,
        ].filter(Boolean);
        const icon = plat === "linux" ? <Server /> : !d && /iphone|ipad|android|ios/i.test(name + plat) ? <Smartphone /> : <Monitor />;
        return (
          <EnvironmentRow key={m.public_key} icon={icon} dot={d ? (d.online ? "online" : "offline") : self ? "online" : "offline"} label={name} subtitle={parts.join(" · ")}>
            {!self && st.canApprove && <button className="text-action text-danger" onClick={() => void remove(m.public_key, name)}>踢出</button>}
          </EnvironmentRow>
        );
      })}
      {st.endpoints.length === 0 && st.members.length === 0 && <SettingsRow title={st.phase === "waiting" ? "等待批准后显示" : <Spinner />} />}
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
        <button className="btn-ghost" onClick={() => void signOut().catch((e) => toast(accountError(e), "error"))}><LogOut className="h-4 w-4" />退出登录</button>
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
