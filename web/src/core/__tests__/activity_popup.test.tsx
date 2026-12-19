// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../events";
import type { DeviceConn, WikiSyncOp } from "../index";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mockConns: DeviceConn[] = [];
const enroll = { phase: "member", incoming: [] as unknown[] };

vi.mock("../index", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useConnections: () => mockConns,
}));
vi.mock("../../components/EnrollWait", () => ({
  useEnrollState: () => enroll,
}));

const { default: ActivityPopup } = await import("../../components/ActivityPopup");

function makeConn(key: string, name: string, ops: WikiSyncOp[] = []) {
  const events = createEventBus();
  const wikiSyncOps = vi.fn(async () => ({ device_id: key, device_name: name, ops }));
  const wikiSyncApply = vi.fn(async () => ({ applied: ops.length, skipped: 0, conflicts: 0, rejected: 0, items: [] }));
  const conn = {
    key,
    identityKey: key,
    isLocal: key === "local",
    generation: 1,
    name,
    enabled: true,
    canOperate: true,
    isRemoteOnly: false,
    status: { phase: "online" },
    info: { capabilities: ["wiki_write_v1", "wiki_sync_v1"] },
    events,
    client: { wikiSyncOps, wikiSyncApply },
  } as unknown as DeviceConn;
  return { conn, events, wikiSyncOps, wikiSyncApply };
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  enroll.incoming = [];
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("ActivityPopup multi-device wiki & agent notices", () => {
  it("deduplicates synced wiki ops across devices and shows wiki create/delete + agent create popups", async () => {
    const sampleOp: WikiSyncOp = {
      op_id: "op-sync-1",
      origin_device: "mac",
      origin_name: "MacBook",
      origin_seq: 1,
      action: "create",
      path: "safety.md",
      title: "配送安全",
      content: "# 配送安全\n安全第一",
      content_sha: "abc123",
      parent_op_id: "",
      created_at: 1000,
    };
    const devA = makeConn("local", "MacBook", [sampleOp]);
    const devB = makeConn("vps-1", "VPS", []);
    mockConns = [devA.conn, devB.conn];

    await act(async () => root.render(<ActivityPopup />));

    // 两台设备先后发出同一个 op_id 的 wiki 新增事件 → 右上角只弹 1 条，并自动桥接推送到对端
    await act(async () => {
      devA.events.emit({
        type: "wiki",
        action: "create",
        path: "safety.md",
        title: "配送安全",
        actor: "MacBook",
        origin_name: "MacBook",
        op_id: "op-sync-1",
      });
      devB.events.emit({
        type: "wiki",
        action: "create",
        path: "safety.md",
        title: "配送安全",
        actor: "MacBook",
        origin_name: "MacBook",
        op_id: "op-sync-1",
        remote: true,
      });
    });

    const cards1 = [...document.querySelectorAll('[role="status"]')];
    expect(cards1).toHaveLength(1);
    expect(cards1[0].textContent).toContain("MacBook 添加了文档");
    expect(cards1[0].textContent).toContain("「配送安全」");
    expect(devB.wikiSyncApply).toHaveBeenCalledWith([sampleOp]);

    // VPS 删除文档 + VPS 创建 AI 员工
    await act(async () => {
      devB.events.emit({
        type: "wiki",
        action: "delete",
        deleted: true,
        path: "old.md",
        title: "旧版FAQ",
        origin_name: "VPS",
        op_id: "op-del-2",
      });
      devB.events.emit({
        type: "agent",
        action: "create",
        agent_id: "after-sales",
        name: "售后专员",
        actor: "VPS",
        device_id: "vps-1",
      });
    });

    const cards2 = [...document.querySelectorAll('[role="status"]')];
    expect(cards2).toHaveLength(3);
    const fullText = cards2.map((c) => c.textContent).join(" | ");
    expect(fullText).toContain("VPS 创建了 AI 员工");
    expect(fullText).toContain("「售后专员」");
    expect(fullText).toContain("VPS 删除了文档");
    expect(fullText).toContain("「旧版FAQ」");

    // 点击关闭按钮能收起单条通知
    const closeBtn = cards2[0].querySelector<HTMLButtonElement>('button[aria-label="关闭通知"]')!;
    await act(async () => {
      closeBtn.click();
      vi.advanceTimersByTime(200);
    });
    expect(document.querySelectorAll('[role="status"]')).toHaveLength(2);
  });

  it("shows conflict warning detail when wiki sync reports conflict", async () => {
    const dev = makeConn("local", "MacBook");
    mockConns = [dev.conn];
    await act(async () => root.render(<ActivityPopup />));
    await act(async () => {
      dev.events.emit({
        type: "wiki",
        action: "update",
        path: "price.conflict-VPS-abc123.md",
        title: "价目表（冲突副本 · VPS）",
        origin_name: "VPS",
        op_id: "op-conf-1",
        remote: true,
        conflict: true,
      });
    });
    const card = document.querySelector('[role="status"]')!;
    expect(card.textContent).toContain("VPS 更新了文档");
    expect(card.textContent).toContain("检测到冲突，已保留副本");
  });
});
