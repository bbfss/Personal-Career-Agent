// 未发送的回复草稿：按「设备 + 会话」保存在内存里，切换会话后回来仍在，发送成功后清除。
// 只存在当前页面生命周期内（不落盘），平台无关，Web / Electron / React Native 共用。
import { useSyncExternalStore } from "react";

const drafts = new Map<string, string>();
const listeners = new Set<() => void>();
const keyOf = (device: string, id: string) => `${device}\u0000${id}`;

function emit() {
  for (const l of listeners) l();
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

export function getDraft(device: string, id: string): string {
  return drafts.get(keyOf(device, id)) ?? "";
}

/** 写入草稿；空白内容视为删除。 */
export function setDraft(device: string, id: string, text: string): void {
  const k = keyOf(device, id);
  const had = drafts.has(k);
  if (text.trim()) {
    if (drafts.get(k) === text) return;
    drafts.set(k, text);
    if (!had) emit(); // 只在「有无草稿」变化时通知，避免每次按键重渲染列表
  } else if (had) {
    drafts.delete(k);
    emit();
  }
}

export function clearDraft(device: string, id: string): void {
  setDraft(device, id, "");
}

/** 会话列表用：该会话是否有未发送草稿。 */
export function useHasDraft(device: string, id: string): boolean {
  return useSyncExternalStore(subscribe, () => drafts.has(keyOf(device, id)), () => false);
}
