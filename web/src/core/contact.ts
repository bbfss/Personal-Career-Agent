// 单个骑手档案的状态：加载、随 SSE 刷新、切换会话状态（乐观更新，失败回滚）
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errText } from "./api";
import { emit, onEvent, onReconnect } from "./events";
import { handoffContact } from "./store";
import type { Contact, ConvStatus } from "./types";

export function useContact(id: string) {
  const [contact, setContact] = useState<Contact | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const revision = useRef(0);

  const reload = useCallback(async () => {
    const current = ++revision.current;
    try {
      const data = await api.contact(id);
      if (current !== revision.current) return;
      setContact(data);
      setErr(null);
    } catch (e) {
      if (current === revision.current) setErr(errText(e));
    }
  }, [id]);
  useEffect(() => {
    reload();
  }, [reload]);

  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const soon = () => {
      revision.current++;
      clearTimeout(t);
      t = setTimeout(reload, 150);
    };
    const offReconnect = onReconnect(soon);
    const off = onEvent((e) => {
      if (e.type === "message") return;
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
      if (e.type === "agent_turn") {
        setContact((c) => c && ({ ...c, ai_pending: e.active }));
        soon();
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
  }, [id, reload]);

  const prevStatus = contact?.conversation.status;
  /** 切换为 bot / human / resolved；后端同时关闭该骑手所有未处理的转人工请求。失败时回滚并抛出 */
  const setStatus = useCallback(
    async (s: ConvStatus) => {
      const prev = prevStatus;
      revision.current++;
      setContact((c) => (c ? { ...c, conversation: { ...c.conversation, status: s } } : c));
      try {
        const res = await api.setStatus(id, s);
        if (res && typeof res === "object" && "schema" in res) setContact(res);
        emit({ type: "conversation", contact_id: id, status: s });
      } catch (e) {
        if (prev) setContact((c) => (c ? { ...c, conversation: { ...c.conversation, status: prev } } : c));
        throw e;
      }
    },
    [id, prevStatus],
  );

  return { contact, setContact, err, reload, setStatus };
}
