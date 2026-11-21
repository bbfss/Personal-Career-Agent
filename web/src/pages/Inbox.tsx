// 会话页：会话列表 + 聊天区 + 骑手档案
import { memo, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowDownUp,
  ArrowRightToLine,
  Briefcase,
  CornerUpLeft,
  Globe2,
  Inbox as InboxIcon,
  ListFilter,
  Lock,
  MessageCircle,
  MessagesSquare,
  MessageSquarePlus,
  Plus,
  Search,
  Send,
} from "lucide-react";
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
  Modal,
  relTime,
  Spinner,
  Tip,
  toast,
  useDebounced,
  useMedia,
  useMinuteTick,
} from "../ui";
import ContactPane from "./Chat";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";

const TABS: { key: Tab; label: string }[] = [
  { key: "bot", label: "AI 接待" },
  { key: "human", label: "待人工" },
  { key: "resolved", label: "已解决" },
  { key: "all", label: "全部" },
];
const CHANNEL_ICONS = { web: Globe2, wechat: MessagesSquare, feishu: Send, qq: MessageCircle, wecom: Briefcase };

export default function Inbox({ routeId, agents }: { routeId?: string; agents?: AgentSummary[] }) {
  const convs = useConvStore((s) => s.convs);
  const matchedIds = useConvStore((s) => s.matchedIds);
  const loadErr = useConvStore((s) => s.error);
  const tab = useConvStore((s) => s.tab);
  const [q, setQ] = useState(() => getQuery());
  const dq = useDebounced(q.trim(), 250);
  const [agentId, setAgentId] = useState("");
  const [newOpen, setNewOpen] = useState(false);
  const [simOpen, setSimOpen] = useState(false);
  const [oldest, setOldest] = useState(false);
  const [listHidden, setListHidden] = useState(false);
  const md = useMedia("(min-width: 768px)");

  useEffect(() => {
    if (dq !== getQuery()) setQuery(dq);
  }, [dq]);

  const counts = useMemo(() => countConvs(convs), [convs]);
  const defaultId = agents?.find((a) => a.default)?.id;
  const shown = useMemo(() => {
    const items = (convs ?? []).filter(
      (c) =>
        (!matchedIds || matchedIds.has(c.contact_id)) &&
        (tab === "all" || (tab === "human" ? c.open_handoff : c.status === tab)) &&
        (!agentId || (c.agent_id ?? defaultId) === agentId),
    );
    return oldest ? [...items].reverse() : items;
  }, [convs, matchedIds, tab, agentId, defaultId, oldest]);

  useEffect(() => {
    if (agentId && agents && !agents.some((a) => a.id === agentId)) setAgentId("");
  }, [agents, agentId]);

  const selected = convs?.find((c) => c.contact_id === routeId);
  const showList = !routeId || (md && !listHidden);
  const showChat = md || !!routeId;
  const tabLabel = TABS.find((t) => t.key === tab)?.label ?? "全部";

  return (
    <div className="flex h-full min-h-0">
      {showList && (
        <section
          aria-label="会话列表"
          className="flex min-h-0 w-full shrink-0 flex-col border-r border-border bg-background md:w-[308px] xl:w-[344px]"
        >
          {/* Chatwoot 列表顶栏：标题 + 状态胶囊 + 浅灰圆角工具按钮 */}
          <div className="flex h-14 shrink-0 items-center gap-2 px-4">
            <h1 className="truncate text-[18px] font-semibold tracking-tight text-foreground">会话</h1>
            <Badge variant="secondary" className="font-medium">
              {tabLabel}
            </Badge>
            <div className="flex-1" />

            <DropdownMenu>
              <Tip label="筛选会话" side="bottom">
                <DropdownMenuTrigger asChild>
                  <Button
                    variant={agentId ? "default" : "ghost"}
                    size="icon-sm"
                    aria-label="筛选会话"
                    className={cx(!agentId && "bg-muted/60 text-muted-foreground hover:bg-secondary hover:text-foreground")}
                  >
                    <ListFilter strokeWidth={1.75} />
                  </Button>
                </DropdownMenuTrigger>
              </Tip>
              <DropdownMenuContent align="end" className="w-52">
                <DropdownMenuLabel>负责的 AI 员工</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={agentId || "__all__"} onValueChange={(v) => setAgentId(v === "__all__" ? "" : v)}>
                  <DropdownMenuRadioItem value="__all__">全部员工</DropdownMenuRadioItem>
                  {agents?.map((agent) => (
                    <DropdownMenuRadioItem key={agent.id} value={agent.id}>
                      {agent.name}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuItem onSelect={() => setTab("resolved")}>
                    <span>已解决</span>
                    <span className="ml-auto text-[12px] tabular-nums text-muted-foreground">{counts.resolved}</span>
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>

            <Tip label={oldest ? "最早优先（点击切回最新）" : "最新优先（点击按最早排）"} side="bottom">
              <Button
                variant={oldest ? "default" : "ghost"}
                size="icon-sm"
                aria-label={oldest ? "按最新消息排序" : "按最早消息排序"}
                aria-pressed={oldest}
                onClick={() => setOldest(!oldest)}
                className={cx(!oldest && "bg-muted/60 text-muted-foreground hover:bg-secondary hover:text-foreground")}
              >
                <ArrowDownUp strokeWidth={1.75} />
              </Button>
            </Tip>

            <DropdownMenu>
              <Tip label="新建或模拟消息" side="bottom">
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="会话操作"
                    className="bg-muted/60 text-muted-foreground hover:bg-secondary hover:text-foreground"
                  >
                    <Plus strokeWidth={1.75} />
                  </Button>
                </DropdownMenuTrigger>
              </Tip>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuGroup>
                  <DropdownMenuItem onSelect={() => setNewOpen(true)}>
                    <Plus />
                    新建骑手
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => setSimOpen(true)}>
                    <MessageSquarePlus />
                    模拟骑手消息
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>

            {md && routeId && (
              <Tip label="收起会话列表" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="收起会话列表"
                  onClick={() => setListHidden(true)}
                  className="bg-muted/60 text-muted-foreground hover:bg-secondary hover:text-foreground"
                >
                  <ArrowRightToLine strokeWidth={1.75} className="rotate-180" />
                </Button>
              </Tip>
            )}
          </div>

          {/* 列表内搜索框 */}
          <div className="px-4 pb-2.5">
            <label className="relative block">
              <Search className="search-icon" />
              <Input
                type="search"
                name="conversation-search"
                className="h-9 bg-muted/45 pl-9"
                placeholder="搜索姓名、手机号、消息…"
                aria-label="搜索会话"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </label>
          </div>

          {/* Chatwoot 风格下划线标签页（Mine / Unassigned / All） */}
          <Tabs
            value={tab === "resolved" ? "all" : tab}
            onValueChange={(v) => setTab(v as Tab)}
            className="shrink-0"
          >
            <TabsList variant="line" aria-label="会话状态">
              {[TABS[0], TABS[1], TABS[3]].map((t) => {
                const active = tab === t.key;
                const urgent = t.key === "human" && counts.human > 0;
                return (
                  <TabsTrigger key={t.key} value={t.key} className="gap-1.5 pb-0.5 text-[14px]">
                    <span>{t.label}</span>
                    <span
                      className={cx(
                        "inline-flex h-5 min-w-5 items-center justify-center rounded-md px-1.5 text-[12px] font-medium tabular-nums",
                        active
                          ? "bg-primary-soft text-primary-text"
                          : urgent
                            ? "bg-destructive-soft text-destructive-text"
                            : "bg-secondary text-muted-foreground",
                      )}
                    >
                      {counts[t.key]}
                    </span>
                  </TabsTrigger>
                );
              })}
            </TabsList>
          </Tabs>

          {/* 列表滚动区 */}
          <div className="min-h-0 flex-1 overflow-y-auto">
            {convs === null ? (
              <ListSkeleton />
            ) : loadErr && !convs.length ? (
              <Empty icon={<InboxIcon className="size-7" />} title="会话加载失败">
                <div className="text-[13px] text-faint">{loadErr}</div>
                <Button variant="outline" size="sm" className="mt-1" onClick={loadConvs}>
                  重试
                </Button>
              </Empty>
            ) : shown.length === 0 ? (
              <Empty icon={<InboxIcon className="size-7" />} title={dq || agentId ? "没有匹配的会话" : "暂无会话"} />
            ) : (
              <ConvList items={shown} selected={routeId} />
            )}
          </div>
        </section>
      )}

      {showChat && (
        <div className="flex min-h-0 min-w-0 flex-1">
          {routeId ? (
            <ContactPane
              key={routeId}
              id={routeId}
              fallbackName={selected?.name}
              agents={agents ?? []}
              onBack={() => go("inbox")}
              onShowList={md && listHidden ? () => setListHidden(false) : undefined}
            />
          ) : (
            <div className="flex-1 bg-background">
              <Empty icon={<InboxIcon className="size-8" />} title="选择一个会话" />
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
    <div className="flex flex-col divide-y divide-border/70" aria-busy>
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="flex items-start gap-3 px-4 py-4">
          <Skeleton className="mt-2 size-10 rounded-full" />
          <div className="flex flex-1 flex-col gap-2">
            <Skeleton className="h-3 w-20" />
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-3.5 w-full" />
          </div>
        </div>
      ))}
    </div>
  );
}

const ConvList = memo(function ConvList({
  items,
  selected,
}: {
  items: ConversationItem[];
  selected?: string;
}) {
  useMinuteTick();
  return (
    <ul className="divide-y divide-border/70">
      {items.map((c) => (
        <ConvRow key={c.contact_id} c={c} active={c.contact_id === selected} />
      ))}
    </ul>
  );
});

const ConvRow = memo(function ConvRow({
  c,
  active,
}: {
  c: ConversationItem;
  active: boolean;
}) {
  const ReplyIcon = c.last_kind === "note" ? Lock : c.last_role === "agent" || c.last_role === "human" ? CornerUpLeft : null;
  const ChannelIcon = CHANNEL_ICONS[c.channel as keyof typeof CHANNEL_ICONS] ?? Globe2;
  return (
    <li>
      <a
        href={href("inbox", c.contact_id)}
        aria-current={active ? "true" : undefined}
        className={cx(
          "conversation-row group flex w-full items-start gap-3 px-4 py-3.5 text-left transition-colors",
          active ? "bg-muted/85" : "hover:bg-muted/45",
        )}
      >
        <span className="mt-1.5 shrink-0">
          <Avatar name={c.name} size={40} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          {/* 渠道小字 + 待人工提示 */}
          <span className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
            <ChannelIcon className="size-3.5 shrink-0 text-faint" strokeWidth={1.75} aria-hidden />
            <span className="truncate">{channelLabel(c.channel)}</span>
            {c.open_handoff && (
              <span
                className="ml-auto inline-flex shrink-0 items-center gap-0.5 rounded bg-destructive-soft px-1.5 py-0.5 text-[11px] font-medium leading-none text-destructive-text"
                aria-label="待人工处理"
              >
                <AlertCircle className="size-3" />
                待人工
              </span>
            )}
          </span>
          {/* 姓名 + 时间 */}
          <span className="flex items-baseline gap-2">
            <span className="truncate text-[15px] font-semibold leading-snug text-foreground">{c.name}</span>
            <span className="ml-auto shrink-0 text-[12px] tabular-nums text-faint">{relTime(c.updated_at)}</span>
          </span>
          {/* 预览 + 未读数 */}
          <span className="flex items-center gap-2">
            <span
              className={cx(
                "flex min-w-0 flex-1 items-center gap-1.5 text-[13.5px] leading-snug",
                c.unread ? "font-medium text-foreground" : "text-muted-foreground",
              )}
            >
              {ReplyIcon && <ReplyIcon aria-hidden className="size-3.5 shrink-0 text-faint" strokeWidth={1.75} />}
              <span className="truncate">
                {c.last_kind === "location" ? c.last_text.split("\n")[0] || "地点" : c.last_text || "\u00a0"}
              </span>
            </span>
            {c.unread > 0 && (
              <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-primary px-1.5 text-[11px] font-semibold tabular-nums text-primary-foreground">
                {c.unread > 99 ? "99+" : c.unread}
              </span>
            )}
          </span>
          {/* 标签色块（Chatwoot 风格） */}
          {!!c.tags?.length && (
            <span className="mt-1 flex flex-wrap gap-1.5">
              {[...new Set(c.tags)].map((tag) => (
                <span
                  key={tag}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-background px-1.5 py-0.5 text-[12px] leading-4 text-muted-foreground"
                >
                  <span className="size-2 shrink-0 rounded-[2px] bg-primary" />
                  <span className="truncate">{tag}</span>
                </span>
              ))}
            </span>
          )}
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
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="称呼" required>
          <Input autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </Field>
        <Field label="手机号">
          <Input inputMode="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="渠道">
            <Select value={f.channel} onValueChange={(channel) => setF({ ...f, channel })}>
              <SelectTrigger aria-label="渠道">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="web">网页</SelectItem>
                  <SelectItem value="wechat">微信</SelectItem>
                  <SelectItem value="feishu">飞书</SelectItem>
                  <SelectItem value="qq">QQ</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>
          <Field label="城市">
            <Input value={f.city} onChange={(e) => setF({ ...f, city: e.target.value })} />
          </Field>
        </div>
        {err && (
          <p className="text-[13px] text-destructive-text" role="alert">
            {err}
          </p>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" disabled={busy}>
            {busy && <Spinner className="size-3.5" />}
            创建
          </Button>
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
      const { contact_id } = await api.inbound(
        target ? { contact_id: target, text: text.trim() } : { name: name.trim(), text: text.trim() },
      );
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
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="发送人">
          <Select value={target || "__new__"} onValueChange={(v) => setTarget(v === "__new__" ? "" : v)}>
            <SelectTrigger aria-label="发送人">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="__new__">新骑手</SelectItem>
                {convs.map((c) => (
                  <SelectItem key={c.contact_id} value={c.contact_id}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
        {!target && (
          <Field label="称呼" required>
            <Input required value={name} onChange={(e) => setName(e.target.value)} placeholder="新骑手" />
          </Field>
        )}
        <Field label="消息" required>
          <Textarea
            className="min-h-24 resize-none"
            autoFocus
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
        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            关闭
          </Button>
          <Button type="submit" disabled={busy || !text.trim() || (!target && !name.trim())}>
            {busy && <Spinner className="size-3.5" />}
            发送
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function Field({ label, required, children }: { label: string; required?: boolean; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-[13.5px] font-medium text-muted-foreground">
        {label}
        {required && <span className="text-destructive-text"> *</span>}
      </span>
      {children}
    </label>
  );
}
