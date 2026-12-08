// 单个客户档案的状态：加载、随 SSE 刷新、切换会话状态（乐观更新，失败回滚）
import { useCallback, useEffect, useMemo, useState, type SetStateAction } from "react";
import { errText } from "./api";
import { useDeviceConn, type DeviceConn, type DeviceKey } from "./devices";
import { handoffContact } from "./store";
import type { Contact, ConvStatus } from "./types";
import { supports } from "./workspace";

/** 切换会话状态并广播事件；兼容未声明 status_auto_reply_v1 的旧服务端（切到 bot 时补调 agentReply） */
export async function setContactStatus(
  conn: DeviceConn,
  id: string,
  s: ConvStatus,
  opts: {
    triggerReply?: boolean;
    shouldApply?: () => boolean;
    shouldTriggerFallback?: () => boolean;
    onApplied?: (res: Contact) => void;
    onStatusError?: () => void;
  } = {},
): Promise<Contact> {
  const triggerReply = opts.triggerReply ?? true;
  const generation = conn.generation;
  let res: Contact;
  try {
    res = await conn.client.setStatus(id, s, false, triggerReply);
    if (generation !== conn.generation) return res;
    if (opts.shouldApply ? opts.shouldApply() : true) {
      opts.onApplied?.(res);
      conn.events.emit({ type: "conversation", contact_id: id, status: s });
    }
  } catch (e) {
    if (generation === conn.generation) opts.onStatusError?.();
    throw e;
  }
  if (
    s === "bot" &&
    triggerReply &&
    (opts.shouldTriggerFallback ? opts.shouldTriggerFallback() : true) &&
    supports(conn, "status_auto_reply_v1") === false &&
    !res?.ai_pending
  ) {
    await conn.client.agentReply(id);
  }
  return res;
}

export function useContact(id: string, device?: DeviceKey) {
  const conn = useDeviceConn(device);
  type TurnState = Pick<Contact, "ai_pending" | "ai_progress">;
  const scope = useMemo(() => ({ revision: 0, statusSeq: 0, turnSeq: 0, turn: null as TurnState | null }), [conn, id]);
  type State = { scope: typeof scope; contact: Contact | null; err: string | null };
  const [state, setState] = useState<State>({ scope, contact: null, err: null });
  if (state.scope !== scope) setState({ scope, contact: null, err: null });
  const { contact, err } = state;
  const setContact = useCallback((update: SetStateAction<Contact | null>) => {
    setState(s => s.scope === scope
      ? { ...s, contact: typeof update === "function" ? update(s.contact) : update }
      : s);
  }, [scope]);
  const setErr = useCallback((err: string | null) => {
    setState(s => s.scope === scope ? { ...s, err } : s);
  }, [scope]);

  const reload = useCallback(async () => {
    if (!conn) return;
    const generation = conn.generation;
    const current = ++scope.revision;
    const turnSeq = scope.turnSeq;
    try {
      const data = await conn.client.contact(id);
      if (current !== scope.revision || generation !== conn.generation) return;
      conn.workspace.learn(data.schema);
      // A newer stream event wins over an in-flight HTTP snapshot (including the initial load).
      setContact(turnSeq !== scope.turnSeq && scope.turn ? { ...data, ...scope.turn } : data);
      setErr(null);
    } catch (e) {
      if (current === scope.revision && generation === conn.generation) setErr(errText(e));
    }
  }, [id, conn, scope, setContact, setErr]);
  useEffect(() => {
    void reload();
    return () => { scope.revision++; };
  }, [reload, scope]);

  useEffect(() => {
    if (!conn) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const soon = () => {
      scope.revision++;
      clearTimeout(t);
      t = setTimeout(reload, 150);
    };
    const offReconnect = conn.events.onReconnect(soon);
    const off = conn.events.onEvent((e) => {
      if (e.type === "message") return;
      // 字段定义和档案里的值都可能变化
      if (e.type === "client_schema") return soon();
      if (e.type === "agent") {
        if (e.deleted) soon();
        return;
      }
      // 新建或关闭（resolved）转人工都重新拉档案，横幅以服务端的 handoffs 为准
      if (e.type === "handoff") {
        if (handoffContact(e) === id) soon();
        return;
      }
      if (e.contact_id !== id) return;
      if (e.type === "draft") {
        setContact((c) => {
          if (!c) return c;
          if (e.draft === null) {
            if (e.cleared_id && c.active_draft && c.active_draft.id !== e.cleared_id) return c;
            return { ...c, active_draft: null };
          }
          return { ...c, active_draft: e.draft };
        });
        return;
      }
      if (e.type === "agent_turn" || e.type === "agent_progress") {
        const turn = { ai_pending: e.type === "agent_progress" || e.active, ai_progress: e.progress ?? null };
        scope.turn = turn;
        scope.turnSeq++;
        setContact((c) => c && ({ ...c, ...turn }));
        // Phase changes carry the entire safe timeline; no request per step.
        if (e.type === "agent_turn") soon();
        return;
      }
      if (e.type === "conversation") {
        const { status, agent_id } = e;
        if (!status && agent_id === undefined) return; // 仅未读数变化
        setContact((c) => c && ({
          ...c,
          conversation: {
            ...c.conversation,
            ...(status ? { status } : {}),
            ...(agent_id !== undefined ? { agent_id } : {}),
          },
        }));
      }
      soon();
    });
    return () => {
      off();
      offReconnect();
      clearTimeout(t);
    };
  }, [conn, id, reload, scope, setContact]);

  const prevStatus = contact?.conversation.status;
  /** 切换为 bot / draft / human / resolved；后端同时关闭该客户所有未处理的转人工请求，切到 bot 时立即由 AI 开始回复。失败时回滚并抛出 */
  const setStatus = useCallback(
    async (s: ConvStatus, opts?: { triggerReply?: boolean }) => {
      if (!conn) throw new Error("设备未连接");
      const prev = prevStatus;
      const current = ++scope.revision, statusSeq = ++scope.statusSeq;
      setContact((c) => (c ? { ...c, conversation: { ...c.conversation, status: s } } : c));
      await setContactStatus(conn, id, s, {
        triggerReply: opts?.triggerReply,
        shouldApply: () => current === scope.revision,
        shouldTriggerFallback: () => statusSeq === scope.statusSeq,
        onApplied: (res) => {
          if (res && typeof res === "object" && "schema" in res) setContact(res);
        },
        onStatusError: () => {
          if (prev && current === scope.revision) setContact((c) => (c ? { ...c, conversation: { ...c.conversation, status: prev } } : c));
        },
      });
    },
    [conn, id, prevStatus, scope, setContact],
  );

  return { contact, setContact, err, reload, setStatus };
}
