// 提醒：应用不在前台时，新的骑手消息或转人工发系统通知；未读总数同步到应用角标。
// 只在宿主提供 platform.notify / setBadge 时生效（Electron 桌面端、以后的 RN），浏览器里什么也不做。
import { onEvent } from "./events";
import { previewText } from "./format";
import { platform } from "./platform";
import { getConvState, handoffContact, subscribeConvs, totalUnread } from "./store";

let started = false;
const mutedKey = (contactId: string) => `pca:muted:${contactId}`;
export const isMuted = (contactId: string) => platform().storage.get(mutedKey(contactId)) === "1";
export function muteConversation(contactId: string, mute: boolean) {
  if (mute) platform().storage.set(mutedKey(contactId), "1");
  else platform().storage.remove(mutedKey(contactId));
}

/** @param open 用户点击通知或宿主请求打开会话时调用 */
export function startAttention(open: (contactId: string) => void) {
  if (started) return;
  started = true;
  const p = platform();
  const nameOf = (id: string) => getConvState().convs?.find((c) => c.contact_id === id)?.name || id;

  if (p.setBadge) {
    let last = -1;
    const sync = () => {
      const n = totalUnread(getConvState().convs);
      if (n !== last) p.setBadge!((last = n));
    };
    subscribeConvs(sync);
    sync();
  }

  if (p.notify) {
    onEvent((e) => {
      if (p.isForeground()) return;
      if (e.type === "message") {
        const m = e.message;
        if (m.role !== "customer" || m.kind === "event" || isMuted(m.contact_id)) return;
        p.notify!({ title: nameOf(m.contact_id), body: previewText(m) || "发来一条消息", contactId: m.contact_id });
      } else if (e.type === "handoff" && !e.resolved) {
        const id = handoffContact(e);
        if (!id || isMuted(id)) return;
        const urgent = e.handoff?.urgency === "high";
        p.notify!({ title: `${nameOf(id)} · 待人工${urgent ? "（紧急）" : ""}`, body: e.handoff?.reason || "AI 请求人工接手", contactId: id });
      }
    });
  }

  p.onOpenConversation?.(open);
}
