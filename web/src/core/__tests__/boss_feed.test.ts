import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConn, mergeAck, type BossFeed, type DeviceConn } from "../index";
import { bossFeedSource } from "../../pages/Boss";
import { createHarness, reply } from "./harness";

function initial(ids = [1, 2]): BossFeed {
  const count = { kind: "skill" as const, persona_id: null, open: ids.length, unacked: ids.length, urgent: 0 };
  return {
    generated_at: 200000,
    window_start: 27200,
    counts: [count],
    alerts: [],
    customers: [],
    digests: [{ ...count, open_ids: ids, accepted: 0, rejected: 0, other: 0, titles: ["A"], latest_at: 1, handled_at: null }],
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  return {
    promise: new Promise<T>((r) => {
      resolve = r;
    }),
    resolve,
  };
}
const path = "/api/boss/feed",
  post = "/api/boss/acks";
let h: ReturnType<typeof createHarness>, sources: ReturnType<typeof bossFeedSource>[];
let server: BossFeed;
beforeEach(() => {
  h = createHarness();
  h.start();
  sources = [];
  server = initial();
});
afterEach(() => {
  sources.forEach((s) => s.stop());
  h.stop();
});
const source = (conn: DeviceConn) => {
  const s = bossFeedSource(conn, vi.fn());
  sources.push(s);
  return s;
};
function add(key: string) {
  return h.add(key, {
    caps: ["boss_feed_v1"],
    routes: {
      ["GET " + path]: () => reply(server),
      ["POST " + post]: (init) => {
        const { proposal_ids: ids, acked } = JSON.parse(String(init.body));
        server = mergeAck(server, { ids, acked });
        return reply({ updated_ids: ids, skipped: [] });
      },
    },
  });
}
describe("per-device workbench feed", () => {
  it("debounces work events, ignores only-unread changes and refreshes after reconnect", async () => {
    add("local");
    await h.boot();
    const conn = getConn("local")!,
      s = source(conn);
    await s.reload();
    expect(h.calls.find((c) => c.path === path)?.search).toBe("?hours=48");
    conn.events.emit({ type: "conversation", contact_id: "c1", unread: 3 });
    await vi.advanceTimersByTimeAsync(400);
    expect(h.count(path)).toBe(1);
    conn.events.emit({ type: "boss_alert", persona_id: "p", proposal_id: 1 });
    await vi.advanceTimersByTimeAsync(180);
    conn.events.emit({ type: "conversation", contact_id: "c1", status: "human" });
    await vi.advanceTimersByTimeAsync(299);
    expect(h.count(path)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.count(path)).toBe(2);
    conn.events.setConnState("down");
    conn.events.setConnState("open");
    await vi.advanceTimersByTimeAsync(300);
    expect(h.count(path)).toBe(3);
  });
  it("retains optimism through stale reads and posts only the displayed IDs", async () => {
    const dev = add("local");
    await h.boot();
    const s = source(getConn("local")!);
    await s.reload();
    const old = deferred<Response>();
    dev.routes["GET " + path] = () => old.promise;
    const loading = s.reload();
    server = initial([1, 2, 3]);
    dev.routes["GET " + path] = () => reply(server);
    const write = s.ack("digest", s.data!.digests[0].open_ids, true);
    expect(s.data!.digests[0].unacked).toBe(0);
    await write;
    old.resolve(reply(initial()));
    await loading;
    expect(h.calls.find((c) => c.path === post)?.body).toEqual({ proposal_ids: [1, 2], acked: true });
    expect(s.data!.digests[0].unacked).toBe(1);
  });
  it("reverts rejected changes; uncertain writes remain locked until reconciliation", async () => {
    const dev = add("local");
    await h.boot();
    const s = source(getConn("local")!);
    await s.reload();
    dev.routes["POST " + post] = () => reply({ detail: "只读" }, 403);
    await expect(s.ack("x", [1, 2], true)).rejects.toThrow();
    expect(s.data!.digests[0].unacked).toBe(2);
    dev.routes["POST " + post] = () => reply({ code: "UNCONFIRMED_MUTATION" }, 503);
    dev.routes["GET " + path] = () => reply({ detail: "不可用" }, 500);
    await expect(s.ack("x", [1, 2], true)).rejects.toThrow();
    expect(s.busy("x")).toBe(true);
    await s.ack("x", [1, 2], true);
    expect(h.count(post)).toBe(2);
    dev.routes["GET " + path] = () => reply(server);
    await s.reload();
    expect(s.busy("x")).toBe(false);
    expect(s.data!.digests[0].unacked).toBe(2);
  });
  it("chunks 5001 unique IDs and reloads committed work after a later batch fails", async () => {
    const ids = Array.from({ length: 5001 }, (_, i) => i + 1);
    server = initial(ids);
    const dev = add("local");
    await h.boot();
    const s = source(getConn("local")!);
    await s.reload();
    const write = dev.routes["POST " + post];
    dev.routes["POST " + post] = (init, url) => (h.count(post) === 2 ? reply({}, 409) : write(init, url));
    await expect(s.ack("x", ids, true)).rejects.toThrow();
    expect(h.calls.filter((c) => c.path === post).map((c) => (c.body as { proposal_ids: number[] }).proposal_ids.length)).toEqual(
      [5000, 1],
    );
    expect(s.data!.digests[0].unacked).toBe(1);
    expect(h.count(path)).toBe(2);
  });
  it("keeps a working device available when its peer fails", async () => {
    add("local");
    add("peer").routes["GET " + path] = () => reply({ detail: "不可用" }, 500);
    await h.boot();
    const local = source(getConn("local")!),
      peer = source(getConn("peer")!);
    await Promise.all([local.reload(), peer.reload()]);
    expect(local.data).toEqual(server);
    expect(peer.error).toContain("不可用");
  });
  it.each(["identityKey", "generation"] as const)("discards late reads after a change in %s", async (field) => {
    const dev = add("local");
    await h.boot();
    const conn = Object.create(getConn("local")!) as DeviceConn;
    const s = source(conn),
      wait = deferred<Response>();
    dev.routes["GET " + path] = () => wait.promise;
    const read = s.reload();
    Object.defineProperty(conn, field, { value: field === "identityKey" ? "other" : 900 });
    wait.resolve(reply(server));
    await read;
    expect(s.data).toBeUndefined();
  });
  it("waits for unknown capabilities, then uses independent legacy reads", async () => {
    h.add("local", { routes: { "GET /api/boss/alerts": () => reply({}, 500), "GET /api/proposals": () => reply([]) } });
    await h.boot();
    const conn = Object.create(getConn("local")!) as DeviceConn;
    Object.defineProperty(conn, "info", { value: null, configurable: true });
    const s = source(conn);
    await s.reload();
    expect(h.count("/api/boss/alerts")).toBe(0);
    Object.defineProperty(conn, "info", { value: { capabilities: [] } });
    await s.reload();
    expect(h.count(path)).toBe(0);
    expect(h.count("/api/boss/alerts")).toBe(1);
    expect(h.count("/api/proposals")).toBe(1);
    expect(s.countsReady).toBe(true);
    expect(s.error).not.toBe("");
  });
});

it("blocks writes for a read-only source and one-way legacy operations outside an alert", async () => {
  h.add("local", { routes: { "GET /api/boss/alerts": () => reply([]), "GET /api/proposals": () => reply([]) } });
  await h.boot();
  const conn = Object.create(getConn("local")!) as DeviceConn;
  const s = source(conn);
  await s.reload();
  await s.ack("digest", [1], true);
  await s.ack("alert", [1], false);
  expect(h.calls.filter(c => c.path.startsWith("/api/boss/") && c.method === "POST")).toHaveLength(0);
  Object.defineProperty(conn, "info", { value: { capabilities: ["boss_feed_v1"] } });
  Object.defineProperty(conn, "canOperate", { value: false });
  await s.ack("alert", [1], true);
  expect(h.count(post)).toBe(0);
});

it("revokes unsent chunks immediately when an earlier chunk is unconfirmed and reload fails", async () => {
  const ids = Array.from({ length: 10001 }, (_, i) => i + 1);
  server = initial(ids);
  const dev = add("local");
  await h.boot();
  const s = source(getConn("local")!);
  await s.reload();
  dev.routes["POST " + post] = () => reply({ code: "UNCONFIRMED_MUTATION" }, 503);
  dev.routes["GET " + path] = () => reply({ detail: "不可用" }, 500);
  await expect(s.ack("x", ids, true)).rejects.toThrow();
  expect(h.count(post)).toBe(1);
  // Only the 5000 sent-but-unconfirmed IDs stay optimistically acked; unsent 5001 IDs revert immediately.
  expect(s.data!.digests[0].unacked).toBe(5001);
});

it("schedules a foreground reload when a completed item crosses the 48h window", async () => {
  server = {
    generated_at: 200000,
    window_start: 27200,
    counts: [],
    alerts: [],
    digests: [],
    customers: [{ contact_id: "c1", outcome: "resolved", handled_at: 27260 }],
  };
  add("local");
  await h.boot();
  const s = source(getConn("local")!);
  await s.reload();
  expect(h.count(path)).toBe(1);
  server = { ...server, generated_at: 200061, window_start: 27261, customers: [] };
  await vi.advanceTimersByTimeAsync(60_500);
  expect(h.count(path)).toBe(2);
  expect(s.data!.customers).toEqual([]);
});

it("requests up to 500 legacy alerts on outdated devices", async () => {
  h.add("local", { routes: { "GET /api/boss/alerts": () => reply([]), "GET /api/proposals": () => reply([]) } });
  await h.boot();
  const s = source(getConn("local")!);
  await s.reload();
  expect(h.calls.find((c) => c.path === "/api/boss/alerts")?.search).toBe("?limit=500");
});

it("keeps accurate unacked count across mixed pre-acked and newly-acked batches when tail fails", async () => {
  const ids = Array.from({ length: 10001 }, (_, i) => i + 1);
  // First 5000 already acked on server, remaining 5001 unacked.
  server = {
    ...initial(ids),
    counts: [{ kind: "skill", persona_id: null, open: 10001, unacked: 5001, urgent: 0 }],
    digests: [{ kind: "skill", persona_id: null, open: 10001, unacked: 5001, open_ids: ids, accepted: 0, rejected: 0, other: 0, titles: ["A"], latest_at: 1, handled_at: null }],
  };
  const dev = add("local");
  await h.boot();
  const s = source(getConn("local")!);
  await s.reload();
  dev.routes["POST " + post] = (init) => {
    const call = h.count(post);
    const { proposal_ids } = JSON.parse(String(init.body));
    if (call === 1) return reply({ updated_ids: [], skipped: [] });
    if (call === 2) return reply({ updated_ids: proposal_ids, skipped: [] });
    return reply({ code: "UNCONFIRMED_MUTATION" }, 503);
  };
  dev.routes["GET " + path] = () => reply({ detail: "不可用" }, 500);
  await expect(s.ack("x", ids, true)).rejects.toThrow();
  expect(s.data!.digests[0].unacked).toBe(0);
});

it("retries foreground expiry reload after a transient error", async () => {
  server = {
    generated_at: 200000,
    window_start: 27200,
    counts: [],
    alerts: [],
    digests: [],
    customers: [{ contact_id: "c1", outcome: "resolved", handled_at: 27260 }],
  };
  const dev = add("local");
  await h.boot();
  const s = source(getConn("local")!);
  await s.reload();
  dev.routes["GET " + path] = () => reply({ detail: "暂时不可用" }, 500);
  await vi.advanceTimersByTimeAsync(60_500);
  expect(h.count(path)).toBe(2);
  dev.routes["GET " + path] = () => reply({ ...server, generated_at: 200095, window_start: 27295, customers: [] });
  await vi.advanceTimersByTimeAsync(30_500);
  expect(h.count(path)).toBe(3);
  expect(s.data!.customers).toEqual([]);
});

it("prunes expired legacy localAlerts after crossing the 48h window without looping", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const ackedAt = nowSec - 48 * 3600 + 60;
  const legacyAlert = {
    id: 7, proposal_id: 7, run_id: 1, persona_id: "p", persona_name: "P", persona_version: "v0",
    target: "wiki_fact", target_ref: null, title: "旧告警", rationale: "", data_source_issue: false,
    tool_name: null, sensitive: false, before_text: null, after_text: null, status: "open",
    boss_ack_at: null, source_annotation_ids: [], created_at: ackedAt - 10,
  };
  const peer = h.add("local", {
    routes: {
      "GET /api/boss/alerts": () => reply([legacyAlert]),
      "GET /api/proposals": () => reply([]),
      "POST /api/boss/alerts/7/ack": () => {
        peer.routes["GET /api/boss/alerts"] = () => reply([]);
        return reply({ ...legacyAlert, boss_ack_at: ackedAt });
      },
    },
  });
  await h.boot();
  const ls = source(getConn("local")!);
  await ls.reload();
  await ls.ack("a7", [7], true);
  expect(ls.data!.alerts.map((a) => a.proposal_id)).toEqual([7]);
  const readsBefore = h.count("/api/boss/alerts");
  await vi.advanceTimersByTimeAsync(65_000);
  const readsAfterExpiry = h.count("/api/boss/alerts");
  expect(readsAfterExpiry).toBe(readsBefore + 1);
  expect(ls.data!.alerts).toEqual([]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.count("/api/boss/alerts")).toBe(readsAfterExpiry);
});
