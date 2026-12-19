// 右上角多设备实时动态浮层：展示哪台设备新增/更新/删除了哪篇 Wiki，以及哪台设备创建了什么 AI 员工；
// 同时在多台可写设备直连客户端时兜底桥接幂等 Wiki 同步，不依赖单点中心端。
import { AlertTriangle, BookOpen, Bot, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { supports, useConnections, type DeviceConn, type DeviceKey, type ServerEvent } from "../core";
import { cx, href } from "../ui";
import { useEnrollState } from "./EnrollWait";

export interface ActivityNotice {
  id: string;
  kind: "wiki" | "agent";
  tone: "info" | "warn" | "danger";
  title: string;
  detail: string;
  link?: string;
  leaving?: boolean;
}

const MAX_VISIBLE = 3;
const AUTO_HIDE_MS = 8000;
const LEAVE_MS = 140;
const DEDUPE_TTL_MS = 30_000;

const WIKI_VERB: Record<"create" | "update" | "delete", string> = {
  create: "添加了文档",
  update: "更新了文档",
  delete: "删除了文档",
};
const TABLE_VERB: Record<"create" | "update" | "delete", string> = {
  create: "创建了数据表",
  update: "更新了数据表",
  delete: "删除了数据表",
};

function canSyncWiki(conn: DeviceConn): boolean {
  return (
    !conn.isRemoteOnly
    && conn.enabled
    && conn.canOperate
    && conn.status.phase === "online"
    && supports(conn, "wiki_sync_v1") === true
  );
}

/** 将一条可展示的 wiki / agent 服务端事件转为右上角卡片，非目标事件返回 null */
export function buildActivityNotice(conn: DeviceConn, e: ServerEvent): { key: string; notice: ActivityNotice } | null {
  if (e.type === "wiki" && e.action && (e.action === "create" || e.action === "update" || e.action === "delete")) {
    if (e.table_row) return null;
    const isTable = Boolean(e.table_id);
    const deviceLabel = (e.origin_name || e.actor || conn.name || "设备").trim();
    const docTitle = (e.title || e.table_id || e.path || (isTable ? "未命名数据表" : "未命名文档")).replace(/\.md$/i, "");
    const key = e.op_id ? `wiki:op:${e.op_id}` : `wiki:${e.action}:${e.table_id ?? e.path ?? docTitle}:${deviceLabel}`;
    const isDelete = e.action === "delete" || Boolean(e.deleted);
    const conflict = Boolean(e.conflict);
    const title = `${deviceLabel} ${(isTable ? TABLE_VERB : WIKI_VERB)[e.action]}`;
    const detail = conflict ? `「${docTitle}」· 检测到冲突，已保留副本` : `「${docTitle}」`;
    const target = isTable ? `table:${e.table_id}` : e.path;
    return {
      key,
      notice: {
        id: key,
        kind: "wiki",
        tone: conflict ? "warn" : isDelete ? "danger" : "info",
        title,
        detail,
        link: !isDelete && target ? href("wiki", target, conn.key as DeviceKey) : undefined,
      },
    };
  }
  if (e.type === "agent" && e.action === "create") {
    const deviceLabel = (e.actor || conn.name || "设备").trim();
    const agentName = (e.name || e.agent_id).trim();
    const key = `agent:create:${e.device_id || conn.identityKey}:${e.agent_id}`;
    return {
      key,
      notice: {
        id: key,
        kind: "agent",
        tone: "info",
        title: `${deviceLabel} 创建了 AI 员工`,
        detail: `「${agentName}」`,
        link: href("agents", e.agent_id, conn.key as DeviceKey),
      },
    };
  }
  return null;
}

export default function ActivityPopup() {
  const conns = useConnections();
  const enroll = useEnrollState();
  const [items, setItems] = useState<ActivityNotice[]>([]);
  const seenRef = useRef<Map<string, number>>(new Map());
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const hoveredRef = useRef<Set<string>>(new Set());
  const bridgedRef = useRef<Set<string>>(new Set());
  const connsRef = useRef<DeviceConn[]>(conns);
  connsRef.current = conns;

  const dismiss = useCallback((id: string) => {
    const existing = timersRef.current.get(id);
    if (existing) {
      clearTimeout(existing);
      timersRef.current.delete(id);
    }
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, leaving: true } : it)));
    setTimeout(() => {
      setItems((prev) => prev.filter((it) => it.id !== id));
    }, LEAVE_MS);
  }, []);

  const scheduleHide = useCallback((id: string) => {
    const prev = timersRef.current.get(id);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      if (!hoveredRef.current.has(id)) dismiss(id);
    }, AUTO_HIDE_MS);
    timersRef.current.set(id, t);
  }, [dismiss]);

  const pushNotice = useCallback((key: string, notice: ActivityNotice) => {
    const now = Date.now();
    for (const [k, ts] of seenRef.current) {
      if (now - ts > DEDUPE_TTL_MS) seenRef.current.delete(k);
    }
    if (seenRef.current.has(key)) return;
    seenRef.current.set(key, now);
    setItems((prev) => [notice, ...prev.filter((it) => it.id !== notice.id)].slice(0, MAX_VISIBLE));
    scheduleHide(notice.id);
  }, [scheduleHide]);

  // 纯局域网 / 直连多设备兜底：从源设备拉取缺失 Ops 幂等推送给其余在线可写设备
  const bridgeWikiFrom = useCallback(async (source: DeviceConn, opId?: string) => {
    const peers = connsRef.current.filter((c) => c.key !== source.key && canSyncWiki(c));
    if (!peers.length || !canSyncWiki(source)) return;
    const bridgeKey = opId ? `op:${opId}` : `pair:${source.identityKey}:${peers.map((p) => p.identityKey).sort().join(",")}`;
    if (bridgedRef.current.has(bridgeKey)) return;
    bridgedRef.current.add(bridgeKey);
    try {
      const srcPayload = await source.client.wikiSyncOps();
      const ops = srcPayload?.ops ?? [];
      if (!ops.length) return;
      await Promise.allSettled(peers.map((peer) => peer.client.wikiSyncApply(ops)));
    } catch {
      /* 某端离线或旧版本时静默忽略 */
    } finally {
      if (!opId) {
        setTimeout(() => bridgedRef.current.delete(bridgeKey), 15_000);
      }
    }
  }, []);

  // 多台可写设备同时在线时，自动做一次轻量双向追平（保证无云端登录的纯局域网多机也能同步）
  const onlineWikiKeys = conns.filter(canSyncWiki).map((c) => c.identityKey).sort().join("|");
  useEffect(() => {
    const ready = connsRef.current.filter(canSyncWiki);
    if (ready.length < 2) return;
    for (const c of ready) {
      void bridgeWikiFrom(c);
    }
  }, [onlineWikiKeys, bridgeWikiFrom]);

  // 订阅全部活跃连接的 wiki 与 agent 事件
  const connSig = conns.map((c) => `${c.key}:${c.generation}:${c.isRemoteOnly ? 1 : 0}`).join("|");
  useEffect(() => {
    const unsubs: (() => void)[] = [];
    for (const conn of connsRef.current) {
      if (conn.isRemoteOnly || !conn.enabled) continue;
      unsubs.push(
        conn.events.onEvent((e) => {
          const built = buildActivityNotice(conn, e);
          if (built) pushNotice(built.key, built.notice);
          if (e.type === "wiki" && e.action && !e.remote && canSyncWiki(conn)) {
            void bridgeWikiFrom(conn, e.op_id);
          }
        }),
      );
    }
    return () => {
      for (const off of unsubs) off();
    };
  }, [connSig, pushNotice, bridgeWikiFrom]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    };
  }, []);

  if (!items.length) return null;

  // 若右上角同时有新设备审批卡，自动下移避让不重叠
  const offsetClass = enroll.incoming.length > 0 ? "mt-[156px]" : "";

  return createPortal(
    <div
      role="region"
      aria-label="多设备动态通知"
      aria-live="polite"
      className={cx("corner-activity flex w-[min(340px,calc(100vw-24px))] flex-col gap-2", offsetClass)}
    >
      {items.map((item) => {
        const Icon =
          item.kind === "agent"
            ? Bot
            : item.tone === "warn"
              ? AlertTriangle
              : item.tone === "danger"
                ? Trash2
                : BookOpen;
        const iconTone =
          item.tone === "warn"
            ? "text-warn"
            : item.tone === "danger"
              ? "text-danger"
              : "text-primary";
        return (
          <div
            key={item.id}
            role="status"
            onMouseEnter={() => {
              hoveredRef.current.add(item.id);
              const t = timersRef.current.get(item.id);
              if (t) clearTimeout(t);
            }}
            onMouseLeave={() => {
              hoveredRef.current.delete(item.id);
              scheduleHide(item.id);
            }}
            className={cx(
              "glass-pop flex items-start gap-2.5 rounded-xl px-3 py-2.5",
              item.leaving ? "corner-pop-out" : "corner-pop-in",
            )}
          >
            <Icon className={cx("mt-0.5 h-4 w-4 shrink-0", iconTone)} aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="truncate text-[13px] font-medium">{item.title}</p>
              <p className="mt-0.5 truncate text-2xs text-muted">{item.detail}</p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {item.link && (
                <a
                  href={item.link}
                  onClick={() => dismiss(item.id)}
                  className="btn-ghost h-6 px-2 text-2xs text-primary"
                >
                  查看
                </a>
              )}
              <button
                type="button"
                aria-label="关闭通知"
                className="icon-btn h-6 w-6"
                onClick={() => dismiss(item.id)}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        );
      })}
    </div>,
    document.body,
  );
}
