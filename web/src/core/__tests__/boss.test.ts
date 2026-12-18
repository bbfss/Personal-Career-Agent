import { describe, expect, it } from "vitest";
import {
  customerOutcome,
  legacyFeed,
  mergeAck,
  nextWindowExpiryMs,
  onlyReview,
  proposalFeed,
  proposalKind,
  proposalTasks,
  stableOrder,
  taskCounts,
  visibleTasks,
  type BossFeed,
  type Proposal,
  type Task,
} from "../index";

const now = 200000,
  start = now - 48 * 3600;
const proposal = (id: number, changes: Partial<Proposal> = {}) =>
  ({
    id,
    target: "wiki_fact",
    status: "open",
    created_at: 1,
    title: "标题" + id,
    boss_ack_at: null,
    payload: {},
    ...changes,
  }) as Proposal;
const alert = {
  proposal_id: 1,
  boss_ack_at: null,
  handled_at: null,
  status: "open",
  target: "wiki_fact",
} as BossFeed["alerts"][number];
const feed = (items: Proposal[]) => proposalFeed(items, [alert], now);
const task = (key: string, group: Task["group"], done = false, time = 1): Task => ({ key, group, done, time });
const keys = (tasks: Task[]) => tasks.map((t) => t.key);

describe("workbench tasks", () => {
  it("classifies by target, including examples and data-source alerts", () => {
    expect((["wiki_fact", "skill_sop", "playbook_rule", "persona_style", "example"] as const).map(proposalKind)).toEqual([
      "knowledge",
      "skill",
      "style",
      "style",
      "style",
    ]);
  });
  it("counts customers separately and excludes notified proposals from digest membership", () => {
    const f = feed([proposal(1, { sensitive: true, flags: ["conflict"] }), proposal(2)]);
    expect(f.counts[0]).toMatchObject({ open: 2, urgent: 1, unacked: 2 });
    expect(f.digests[0].open_ids).toEqual([2]);
    expect(taskCounts(3, proposalTasks(f, "a"))).toEqual({ todo: 3, assistant: 2 });
    const read = mergeAck(f, { ids: [1, 2], acked: true });
    expect(read.counts[0]).toMatchObject({ open: 2, unacked: 0 });
    expect(taskCounts(3, proposalTasks(read, "a"))).toEqual({ todo: 3, assistant: 0 });
    expect(mergeAck(read, { ids: [2], acked: false }).digests[0].unacked).toBe(1);
  });
  it("keeps old open work and includes completed work exactly on the server window boundary", () => {
    const items = [
      proposal(2),
      proposal(3, { status: "accepted", decided_at: start }),
      proposal(4, { status: "rejected", decided_at: start - 1 }),
    ];
    const done = feed(items.slice(1));
    expect(done.digests[0]).toMatchObject({ accepted: 1, rejected: 0, other: 0, open: 0 });
    expect(proposalTasks(done, "a")[1].done).toBe(true);
    expect(proposalTasks(feed(items), "a")[1].done).toBe(false);
    const old = feed([proposal(5, { boss_ack_at: start - 1 })]);
    expect(old.digests).toEqual([]);
    expect(old.counts[0].open).toBe(1);
  });
  it("filters legacy learning from older devices", () => {
    const f = feed([
      proposal(2, { target: "example", persona_id: "p" }),
      proposal(3, { target: "persona_style", persona_id: "p" }),
    ]);
    expect(f.counts).toEqual([]);
    expect(f.digests).toEqual([]);
  });
  it("drops learning counts an older device's server feed still reports", () => {
    const base = feed([proposal(4, { target: "wiki_fact" })]);
    const style = { kind: "style" as const, persona_id: "p", open: 3, unacked: 3, urgent: 1 };
    const old = {
      ...base,
      counts: [...base.counts, style],
      digests: [...base.digests, { ...base.digests[0], kind: "style" as const, persona_id: "p" }],
      alerts: [...base.alerts, { ...alert, proposal_id: 9, target: "persona_style" as const }],
    };
    const f = onlyReview(old);
    expect(f.counts.map((c) => c.kind)).toEqual(["knowledge"]);
    expect(f.digests.every((d) => d.kind !== "style")).toBe(true);
    expect(f.alerts.map((a) => a.target)).toEqual(["wiki_fact"]);
    expect(proposalTasks(f, "a")).toHaveLength(proposalTasks(base, "a").length);
  });
  it("uses live conversation state before an outcome, including a newly pending draft", () => {
    expect(customerOutcome(undefined, "approved")).toBeUndefined();
    expect(customerOutcome({ status: "human", open_handoff: false }, "ai")).toBeUndefined();
    expect(customerOutcome({ status: "draft", open_handoff: false, has_draft: true }, "approved")).toBeUndefined();
    expect(customerOutcome({ status: "draft", open_handoff: false }, "approved")).toBe("approved");
    expect(customerOutcome({ status: "bot", open_handoff: false }, undefined, true)).toBe("ai");
    expect(customerOutcome({ status: "resolved", open_handoff: false }, undefined, true)).toBe("resolved");
    expect(customerOutcome({ status: "bot", open_handoff: false })).toBeUndefined();
  });
  it("keeps completed and reopened cards in place, inserts new cards first in their class and resets on scope change", () => {
    const a = task("a", "alert"),
      c = task("c", "customer"),
      d = task("d", "digest"),
      fresh = task("new", "customer");
    const order = keys(stableOrder([], [d, c, a]));
    expect(order).toEqual(["a", "c", "d"]);
    const tasks = [{ ...a, done: true }, c, d, fresh];
    expect(keys(stableOrder(order, tasks))).toEqual(["a", "new", "c", "d"]);
    expect(keys(stableOrder(order, [d, c, a]))).toEqual(order);
    expect(keys(stableOrder([], tasks))).toEqual(["c", "new", "d", "a"]);
  });
  it("folds only previously finished cards beyond five", () => {
    const tasks = Array.from({ length: 8 }, (_, i) => task(String(i), "alert", true));
    expect(keys(visibleTasks(tasks, new Set(["7"]), false).visible)).toEqual(["0", "1", "2", "3", "4", "7"]);
    expect(visibleTasks(tasks, new Set(["7"]), true)).toEqual({ visible: tasks, more: 2 });
  });
  it.each([499, 500])("marks a legacy response of %i at the actual read limit", (n) => {
    const f = legacyFeed(
      [],
      Array.from({ length: n }, (_, i) => proposal(i)),
      now,
    );
    expect(f.truncated).toBe(n === 500);
    expect(f.digests[0].open_ids).toHaveLength(n);
  });
  it("synthesizes unacked boss_notified proposals missed by a truncated legacy alerts response", () => {
    const missing = proposal(101, { boss_notified: true, boss_ack_at: null, title: "第101条告警" });
    const f = legacyFeed([], [missing, proposal(102)], now);
    expect(f.alerts.map((a) => a.proposal_id)).toEqual([101]);
    expect(f.digests[0].open_ids).toEqual([102]);
    expect(taskCounts(0, proposalTasks(f, "a"))).toEqual({ todo: 0, assistant: 2 });
  });
  it("uses handled_at as completed digest time and computes next foreground window expiry", () => {
    const handledAt = start + 60;
    const f = proposalFeed(
      [proposal(2, { created_at: 100, status: "accepted", decided_at: handledAt })],
      [],
      now,
    );
    const [digestTask] = proposalTasks(f, "a");
    expect(digestTask.done).toBe(true);
    expect(digestTask.time).toBe(handledAt);
    expect(nextWindowExpiryMs(f)).toBe(60_250);
    expect(nextWindowExpiryMs(proposalFeed([proposal(3)], [], now))).toBeNull();
  });
});
