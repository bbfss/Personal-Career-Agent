// 会话页：会话列表 + 聊天区 + 骑手档案
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { ArrowDownUp, Inbox as InboxIcon, ListFilter, Lock, MessageSquarePlus, PanelLeftClose, Plus, Search } from "lucide-react";
import { api, emit, type AgentSummary, type Contact, type ConversationItem } from "../core";
import { countConvs, getQuery, loadConvs, setQuery, setTab, useConvStore, type Tab } from "../core";
import {
  Avatar,
  channelLabel,
  cx,
  Empty,
  errText,
  go,
  href,
  Popover,
  Modal,
  relTime,
  Spinner,
  toast,
  useDebounced,
  useMedia,
  useMinuteTick,
} from "../ui";
import ContactPane from "./Chat";

const TABS: { key: Tab; label: string }[] = [
  { key: "bot", label: "AI 接待" },
  { key: "human", label: "待人工" },
  { key: "resolved", label: "已解决" },
  { key: "all", label: "全部" },
];

const PROFILE_DOCK_KEY = "inbox-profile-dock";

export default function Inbox({ routeId, agents, desktopFilters }: { routeId?: string; agents?: AgentSummary[]; desktopFilters: boolean }) {
  const convs = useConvStore((s) => s.convs);
  const matchedIds = useConvStore((s) => s.matchedIds);
  const loadErr = useConvStore((s) => s.error);
  const tab = useConvStore((s) => s.tab);
  const [q, setQ] = useState(() => getQuery());
  const dq = useDebounced(q.trim(), 250);
  const [agentId, setAgentId] = useState("");
  const [actions, setActions] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [simOpen, setSimOpen] = useState(false);
  const [oldest, setOldest] = useState(false);
  const [listHidden, setListHidden] = useState(false);
  const [listPreview, setListPreview] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [dockPreference, setDockPreference] = useState<boolean | undefined>(() => {
    try {
      const saved = localStorage.getItem(PROFILE_DOCK_KEY);
      if (saved !== null) return saved === "open";
    } catch { /* 存储不可用 */ }
  });
  const md = useMedia("(min-width: 768px)");
  const lg = useMedia("(min-width: 1024px)");
  const wide = useMedia("(min-width: 1280px)");
  const compactDock = md && !lg;
  const profileOpen = md ? (dockPreference ?? wide) && !(compactDock && listPreview) : sheetOpen;
  const setProfileOpen = (open: boolean) => {
    if (!md) {
      setSheetOpen(open);
      return;
    }
    setListPreview(false);
    setDockPreference(open);
    try { localStorage.setItem(PROFILE_DOCK_KEY, open ? "open" : "closed"); }
    catch { /* 存储不可用 */ }
  };
  const selectConversation = useCallback(() => {
    setListPreview(false);
    setSheetOpen(false);
  }, []);

  useEffect(() => {
    if (dq !== getQuery()) setQuery(dq);
  }, [dq]);

  const counts = useMemo(() => countConvs(convs), [convs]);
  const defaultId = agents?.find((a) => a.default)?.id;
  const shown = useMemo(() => {
    const items = (convs ?? []).filter((c) => (!matchedIds || matchedIds.has(c.contact_id)) &&
      (tab === "all" || (tab === "human" ? c.open_handoff : c.status === tab)) &&
      (!agentId || (c.agent_id ?? defaultId) === agentId));
    return oldest ? items.reverse() : items;
  }, [convs, matchedIds, tab, agentId, defaultId, oldest]);
  useEffect(() => {
    if (agentId && agents && !agents.some((a) => a.id === agentId)) setAgentId("");
  }, [agents, agentId]);
  const selected = convs?.find((c) => c.contact_id === routeId);

  const listBesideChat = compactDock && profileOpen ? false : !listHidden || (compactDock && listPreview);
  const showList = !routeId || (md && listBesideChat);
  const showChat = md || !!routeId;

  return (
    <div className="flex h-full min-h-0">
      {showList && (
        <section
          aria-label="会话列表"
          className="flex min-h-0 w-full shrink-0 flex-col border-r border-line bg-panel md:w-[272px] xl:w-[304px]"
        >
          <div className="editor-bar border-b-0">
            <h1 className="min-w-0 flex-1 truncate">{tab === "all" ? "会话" : TABS.find((t) => t.key === tab)?.label}</h1>
            <button className={cx("icon-btn", oldest && "bg-primary-soft text-primary")} aria-label={oldest ? "按最新消息排序" : "按最早消息排序"} title={oldest ? "最新优先" : "最早优先"}
              aria-pressed={oldest} onClick={() => setOldest(!oldest)}><ArrowDownUp className="h-4 w-4" /></button>
            {md && routeId && <button className="icon-btn" aria-label="收起会话列表" title="收起会话列表" onClick={() => {
              setListHidden(true);
              setListPreview(false);
            }}><PanelLeftClose className="h-4 w-4" /></button>}
            <div className="relative">
              <button className="icon-btn" onClick={() => setActions((open) => !open)} aria-haspopup="menu" aria-label="会话操作" aria-expanded={actions} title="会话操作">
                <Plus className="h-[18px] w-[18px]" />
              </button>
              <Popover open={actions} onClose={() => setActions(false)} className="right-0 top-full w-44">
                <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setActions(false); setNewOpen(true); }}><Plus className="h-4 w-4" />新建骑手</button>
                <button className="popover-action" role="menuitem" tabIndex={-1} onClick={() => { setActions(false); setSimOpen(true); }}><MessageSquarePlus className="h-4 w-4" />模拟骑手消息</button>
              </Popover>
            </div>
          </div>
          <div className="flex items-center gap-2 px-4 pb-3">
            <label className="relative min-w-0 flex-1">
              <Search className="search-icon" />
              <input type="search" name="conversation-search" className="input pl-8" placeholder="搜索姓名、手机号、消息…" aria-label="搜索会话" value={q} onChange={(e) => setQ(e.target.value)} />
            </label>
            {agents && agents.length > 0 && <label className={cx("filter-select", agentId && "text-primary")} title="按 AI 员工筛选">
              <ListFilter className="h-4 w-4" aria-hidden />
              <select aria-label="按 AI 员工筛选" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
                <option value="">全部员工</option>
                {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
              </select>
            </label>}
          </div>
          {(!desktopFilters || !md) && (
            <div role="group" aria-label="会话状态" className="flex justify-between gap-0.5 border-b border-line px-3 pb-2">
              {[TABS[3], ...TABS.slice(0, 3)].map((t) => (
                <button key={t.key} aria-pressed={tab === t.key} onClick={() => setTab(t.key)}
                  className={cx("filter-button min-w-0 flex-1 whitespace-nowrap px-1", tab === t.key && "filter-active")}>
                  {t.label}{t.key === "human" && counts.human > 0 && <span className="ml-1 text-danger">{counts.human}</span>}
                </button>
              ))}
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto">
            {convs === null ? (
              <ListSkeleton />
            ) : loadErr && !convs.length ? (
              <Empty icon={<InboxIcon className="h-6 w-6" />} title="会话加载失败">
                <div className="text-2xs text-faint">{loadErr}</div>
                <button className="btn-outline mt-1" onClick={loadConvs}>
                  重试
                </button>
              </Empty>
            ) : shown.length === 0 ? (
              <Empty icon={<InboxIcon className="h-6 w-6" />} title={dq || agentId ? "没有匹配的会话" : "暂无会话"} />
            ) : (
              <ConvList items={shown} selected={routeId} onSelect={selectConversation} />
            )}
          </div>
        </section>
      )}

      {showChat && (
        <div className="flex min-h-0 min-w-0 flex-1">
          {routeId ? (
            <ContactPane key={routeId} id={routeId} fallbackName={selected?.name} agents={agents ?? []}
              docked={md} profileOpen={profileOpen} setProfileOpen={setProfileOpen}
              onBack={() => { selectConversation(); go("inbox"); }}
              onShowList={md && !showList ? () => {
                setListHidden(false);
                if (compactDock && profileOpen) setListPreview(true);
              } : undefined} />
          ) : (
            <div className="flex-1">
              <Empty icon={<InboxIcon className="h-8 w-8" />} title="选择一个会话" />
            </div>
          )}
        </div>
      )}

      <NewContactModal open={newOpen} onClose={() => setNewOpen(false)} />
      <SimulateModal open={simOpen} onClose={() => setSimOpen(false)} convs={convs ?? []} current={routeId} />
    </div>
  );
}

function ListSkeleton() {
  return (
    <div className="space-y-1 p-2" aria-busy>
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="flex animate-pulse gap-3 rounded-lg p-2">
          <div className="h-9 w-9 rounded-full bg-hover" />
          <div className="flex-1 space-y-2 py-1">
            <div className="h-3 w-1/3 rounded bg-hover" />
            <div className="h-3 w-3/4 rounded bg-hover" />
          </div>
        </div>
      ))}
    </div>
  );
}

const ConvList = memo(function ConvList({
  items,
  selected,
  onSelect,
}: {
  items: ConversationItem[];
  selected?: string;
  onSelect: () => void;
}) {
  useMinuteTick();
  return (
    <ul className="space-y-1 p-2.5">
      {items.map((c) => (
        <ConvRow key={c.contact_id} c={c} active={c.contact_id === selected} onSelect={onSelect} />
      ))}
    </ul>
  );
});

const ConvRow = memo(function ConvRow({
  c,
  active,
  onSelect,
}: {
  c: ConversationItem;
  active: boolean;
  onSelect: () => void;
}) {
  const note = c.last_kind === "note";
  const who = c.last_role === "agent" ? "AI：" : c.last_role === "human" ? "我：" : "";
  const channel = channelLabel(c.channel);
  const tags = [...new Set(c.tags)];
  return (
    <li>
      <a
        href={href("inbox", c.contact_id)}
        onClick={(event) => {
          if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) onSelect();
        }}
        aria-current={active ? "true" : undefined}
        title={[channel, ...tags].join(" · ")}
        className={cx(
          "conversation-row group flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left transition-colors",
          active ? "bg-primary-soft" : "hover:bg-hover",
        )}
      >
        <span className="relative">
          <Avatar name={c.name} size={32} />
          {c.open_handoff && (
            <span
              className="absolute -right-0.5 -top-0.5 h-3 w-3 rounded-full border-2 border-panel bg-danger"
              aria-label="待人工处理"
            />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="sr-only">{channel}</span>
          <span className="flex items-center gap-1.5">
            <span className={cx("truncate text-[13.5px]", c.unread ? "font-semibold" : "font-medium")}>{c.name}</span>
            <span className="ml-auto shrink-0 text-2xs text-faint">{relTime(c.updated_at)}</span>
          </span>
          <span className="mt-0.5 flex items-center gap-2">
            <span className={cx("min-w-0 flex-1 truncate text-[12.5px]", c.unread ? "text-fg" : "text-muted")}>
              {note ? <><Lock aria-hidden className="mr-1 inline h-3 w-3" /><span className="sr-only">内部备注：</span></>
                : who && <span className="text-faint">{who}</span>}
              {c.last_kind === "location" ? c.last_text.split("\n")[0] || "地点" : c.last_text || " "}
            </span>
            {!!tags.length && <span className="flex max-w-[45%] shrink-0 gap-1 overflow-hidden text-2xs leading-none">
              {tags.map((tag) => <span key={tag} className="shrink-0 whitespace-nowrap rounded border border-line bg-panel px-1 py-0.5 text-muted">{tag}</span>)}
            </span>}
            {c.unread > 0 && (
              <span className="flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[10.5px] font-semibold text-primary-fg">
                {c.unread > 99 ? "99+" : c.unread}
              </span>
            )}
          </span>
        </span>
      </a>
    </li>
  );
});

export function NewContactModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [f, setF] = useState({ name: "", phone: "", channel: "web", city: "" });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setF({ name: "", phone: "", channel: "web", city: "" });
      setErr(null);
    }
  }, [open]);
  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!f.name.trim()) return setErr("请填写称呼");
    setBusy(true);
    try {
      const c: Contact = await api.createContact({
        name: f.name.trim(),
        phone: f.phone.trim() || undefined,
        channel: f.channel,
        city: f.city.trim() || undefined,
      });
      emit({ type: "contact", contact_id: c.id });
      onClose();
      go("inbox", c.id);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="新建骑手">
      <form onSubmit={submit} className="space-y-3">
        <Field label="称呼" required>
          <input className="input" data-autofocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </Field>
        <Field label="手机号">
          <input className="input" inputMode="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="渠道">
            <select className="input" value={f.channel} onChange={(e) => setF({ ...f, channel: e.target.value })}>
              <option value="web">网页</option>
              <option value="wechat">微信</option>
              <option value="feishu">飞书</option>
              <option value="qq">QQ</option>
            </select>
          </Field>
          <Field label="城市">
            <input className="input" value={f.city} onChange={(e) => setF({ ...f, city: e.target.value })} />
          </Field>
        </div>
        {err && <p className="text-2xs text-danger" role="alert">{err}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn-ghost" onClick={onClose}>
            取消
          </button>
          <button className="btn-primary" disabled={busy}>
            {busy && <Spinner className="h-3.5 w-3.5" />}
            创建
          </button>
        </div>
      </form>
    </Modal>
  );
}

function SimulateModal({
  open,
  onClose,
  convs,
  current,
}: {
  open: boolean;
  onClose: () => void;
  convs: ConversationItem[];
  current?: string;
}) {
  const [target, setTarget] = useState<string>("");
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setTarget(current ?? "");
      setText("");
      setName("");
    }
  }, [open, current]);
  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (busy || !text.trim()) return;
    setBusy(true);
    try {
      const { contact_id } = await api.inbound(target ? { contact_id: target, text: text.trim() } : { name: name.trim(), text: text.trim() });
      toast("已发送", "ok");
      setText("");
      onClose();
      go("inbox", contact_id);
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="模拟骑手消息">
      <form onSubmit={submit} className="space-y-3">
        <Field label="发送人">
          <select className="input" value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="">新骑手</option>
            {convs.map((c) => (
              <option key={c.contact_id} value={c.contact_id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        {!target && (
          <Field label="称呼" required>
            <input required className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="新骑手" />
          </Field>
        )}
        <Field label="消息" required>
          <textarea
            className="input h-24 resize-none py-2"
            data-autofocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                (e.currentTarget.form as HTMLFormElement).requestSubmit();
              }
            }}
          />
        </Field>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            关闭
          </button>
          <button className="btn-primary" disabled={busy || !text.trim() || (!target && !name.trim())}>
            {busy && <Spinner className="h-3.5 w-3.5" />}
            发送
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function Field({ label, required, children }: { label: string; required?: boolean; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[13px] font-medium text-muted">
        {label}
        {required && <span className="text-danger"> *</span>}
      </span>
      {children}
    </label>
  );
}
