import { getConnections, makeRef, subscribeDevices, type DeviceConn, type DeviceKey, type Ref } from "./devices";
import { previewText } from "./format";
import { platform } from "./platform";
import { getConvState, handoffContact, subscribeConvs, totalUnread } from "./store";

const mutedKey = (id: string, device: DeviceKey) => `pca:muted:${device}:${id}`;
export function isMuted(id: string, device: DeviceKey = "local") {
  const storage = platform().storage;
  return (storage.get(mutedKey(id, device)) ?? (device === "local" && storage.get("pca:muted:" + id))) === "1";
}
export function muteConversation(id: string, mute: boolean, device: DeviceKey = "local") {
  const storage = platform().storage;
  if (mute) storage.set(mutedKey(id, device), "1");
  else {
    storage.remove(mutedKey(id, device));
    if (device === "local") storage.remove("pca:muted:" + id);
  }
}
let stopPrevious: (() => void) | undefined;
export function startAttention(open: (target: Ref) => void): () => void {
  stopPrevious?.();
  const p = platform(), subscriptions = new Map<DeviceConn, () => void>();
  let last = -1;
  const badge = () => {
    if (!p.setBadge) return;
    const count = totalUnread(getConvState().convs);
    if (count !== last) p.setBadge(last = count);
  };
  const sync = () => {
    const enabled = getConnections().filter(c => c.enabled);
    for (const [c, off] of subscriptions) if (!enabled.includes(c)) { off(); subscriptions.delete(c); }
    for (const c of enabled) {
      if (!p.notify || subscriptions.has(c)) continue;
      subscriptions.set(c, c.events.onEvent(e => {
        if (p.isForeground()) return;
        let id: string | undefined, suffix = "", body: string;
        if (e.type === "message" && e.message.role === "customer" && e.message.kind !== "event") {
          id = e.message.contact_id;
          body = previewText(e.message) || "发来一条消息";
        } else if (e.type === "handoff" && !e.resolved) {
          id = handoffContact(e);
          body = e.handoff?.reason || "AI 请求人工接手";
          suffix = e.handoff?.kind === "assistance" ? " · 待协助" : " · 待人工";
          if (e.handoff?.urgency === "high") suffix += "（紧急）";
        } else return;
        if (!id || isMuted(id, c.key)) return;
        const name = c.convs.convs?.find(row => row.contact_id === id)?.name || id;
        const targetDevice = c.isLocal && c.info?.device_id ? c.info.device_id : c.key;
        p.notify!({ title: name + suffix + (c.isLocal ? "" : " · " + c.name), body, target: makeRef(targetDevice, id), contactId: id });
      }));
    }
  };
  sync(); badge();
  const offDevices = subscribeDevices(sync), offBadge = subscribeConvs(badge);
  const offOpen = p.onOpenConversation?.(value => open(typeof value === "string" ? makeRef("local", value) : value));
  function stop() {
    offDevices(); offBadge(); offOpen?.();
    subscriptions.forEach(off => off());
    subscriptions.clear();
    if (stopPrevious === stop) stopPrevious = undefined;
  }
  stopPrevious = stop;
  return stop;
}
