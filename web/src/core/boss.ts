import type {
  BossAlert,
  BossCount,
  BossDigest,
  BossFeed,
  ConversationItem,
  Proposal,
  ProposalKind,
  ProposalTarget,
} from "./types";

export const proposalKinds: readonly ProposalKind[] = ["knowledge", "skill"];
export const kindLabel = { knowledge: "知识库", skill: "技能", style: "学习记录" };
export const proposalKind = (target: ProposalTarget): ProposalKind =>
  target === "wiki_fact" ? "knowledge" : target === "skill_sop" ? "skill" : "style";

export function proposalFeed(items: Proposal[], alerts: BossFeed["alerts"], now: number, hours = 48): BossFeed {
  const window_start = now - hours * 3600;
  const counts = new Map<string, BossCount>(),
    digests = new Map<string, BossDigest>();
  alerts = alerts.filter(a => proposalKind(a.target) !== "style");
  const notified = new Set(alerts.map((a) => a.proposal_id));
  for (const p of [...items].sort((a, b) => b.created_at - a.created_at || b.id - a.id)) {
    const kind = proposalKind(p.target);
    if (kind === "style") continue;
    const persona_id = null;
    const key = JSON.stringify([kind, persona_id]);
    const open = p.status === "open",
      unacked = open && p.boss_ack_at == null;
    const handled = open ? p.boss_ack_at : (p.reverted_at ?? p.decided_at);
    if (open) {
      const c = counts.get(key) ?? { kind, persona_id, open: 0, unacked: 0, urgent: 0 };
      c.open++;
      if (unacked) c.unacked++;
      if (
        p.sensitive ||
        p.payload?.data_source_issue ||
        ["conflict", "commitment"].some((f) => p.flags?.includes(f) || p.payload?.action === f)
      )
        c.urgent++;
      counts.set(key, c);
    }
    if (p.boss_notified || notified.has(p.id) || (!open && (handled == null || handled < window_start))) continue;
    const d: BossDigest = digests.get(key) ?? {
      kind,
      persona_id,
      open: 0,
      unacked: 0,
      accepted: 0,
      rejected: 0,
      other: 0,
      titles: [],
      open_ids: [],
      latest_at: 0,
      handled_at: null,
    };
    if (open) {
      d.open++;
      d.open_ids.push(p.id);
      if (unacked) d.unacked++;
      if (d.titles.length < 3) d.titles.push(p.title);
    } else if (p.status === "accepted") d.accepted++;
    else if (p.status === "rejected") d.rejected++;
    else d.other++;
    d.latest_at = Math.max(d.latest_at, p.created_at, handled ?? 0);
    if (handled != null) d.handled_at = Math.max(d.handled_at ?? 0, handled);
    digests.set(key, d);
  }
  return {
    generated_at: now,
    window_start,
    counts: [...counts.values()],
    customers: [],
    alerts: alerts.filter((a) => (a.handled_at === null ? a.status === "open" : a.handled_at >= window_start)),
    digests: [...digests.values()].filter((d) => d.unacked || (d.handled_at != null && d.handled_at >= window_start)),
  };
}

/** 旧版设备的工作台仍会带回已停用的学习待审，只保留知识库和技能。 */
export function onlyReview(feed: BossFeed): BossFeed {
  const keep = (kind: ProposalKind) => proposalKinds.includes(kind);
  return {
    ...feed,
    counts: feed.counts.filter((c) => keep(c.kind)),
    digests: feed.digests.filter((d) => keep(d.kind)),
    alerts: feed.alerts.filter((a) => keep(proposalKind(a.target))),
  };
}

export function legacyFeed(alerts: BossAlert[], items: Proposal[], now: number) {
  const combined: BossFeed["alerts"] = alerts.map((a) => ({ ...a, handled_at: a.boss_ack_at }));
  const seen = new Set(combined.map((a) => a.proposal_id));
  for (const p of items) {
    if (p.status !== "open" || !p.boss_notified || p.boss_ack_at != null || seen.has(p.id)) continue;
    seen.add(p.id);
    combined.push({
      id: p.id,
      proposal_id: p.id,
      run_id: p.run_id,
      persona_id: p.persona_id,
      persona_name: p.persona_id,
      persona_version: p.persona_version,
      scope: p.scope,
      target: p.target,
      target_ref: p.target_ref,
      title: p.title,
      rationale: p.rationale,
      data_source_issue: !!p.payload?.data_source_issue,
      tool_name: typeof p.payload?.tool_name === "string" ? p.payload.tool_name : null,
      sensitive: p.sensitive,
      flags: p.flags,
      payload: p.payload,
      before_text: p.before_text,
      after_text: p.after_text,
      status: p.status,
      boss_ack_at: p.boss_ack_at,
      handled_at: null,
      source_annotation_ids: p.source_annotation_ids,
      created_at: p.created_at,
    });
  }
  return {
    ...proposalFeed(items, combined, now),
    truncated: items.length >= 500,
    alertsTruncated: alerts.length >= 500,
  };
}

export function nextWindowExpiryMs(feed: BossFeed): number | null {
  let earliest = Infinity;
  for (const a of feed.alerts) if (a.handled_at != null && a.handled_at < earliest) earliest = a.handled_at;
  for (const d of feed.digests) if (!d.unacked && d.handled_at != null && d.handled_at < earliest) earliest = d.handled_at;
  for (const c of feed.customers) if (c.handled_at < earliest) earliest = c.handled_at;
  if (!Number.isFinite(earliest)) return null;
  const remainingSec = earliest - feed.window_start;
  return Math.min(2_147_483_647, Math.max(1000, Math.ceil(remainingSec * 1000) + 250));
}

export interface FeedAck {
  ids: number[];
  acked: boolean;
}
export function mergeAck(feed: BossFeed, { ids, acked }: FeedAck): BossFeed {
  const selected = new Set(ids);
  const counts = feed.counts.map((c) => ({ ...c }));
  const adjust = (kind: ProposalKind, persona: string | null, delta: number) => {
    const c = counts.find((c) => c.kind === kind && (kind !== "style" || c.persona_id === persona));
    if (c) c.unacked = Math.max(0, Math.min(c.open, c.unacked + delta));
  };
  const alerts = feed.alerts.map((a) => {
    if (!selected.has(a.proposal_id) || a.status !== "open" || (a.boss_ack_at != null) === acked) return a;
    adjust(proposalKind(a.target), a.persona_id, acked ? -1 : 1);
    const time = acked ? feed.generated_at : null;
    return { ...a, boss_ack_at: time, handled_at: time };
  });
  const digests = feed.digests.map((d) => {
    const n = d.open_ids.filter((id) => selected.has(id)).length;
    if (!n) return d;
    const unacked = acked ? Math.min(d.unacked, d.open - n) : Math.max(d.unacked, n);
    adjust(d.kind, d.persona_id, unacked - d.unacked);
    return { ...d, unacked, handled_at: unacked ? null : feed.generated_at };
  });
  return { ...feed, counts, alerts, digests };
}

export const customerKind = (c: Pick<ConversationItem, "status" | "open_handoff" | "has_draft">) =>
  c.open_handoff ? "take" : c.has_draft ? "approve" : c.status === "human" ? "human" : c.status === "resolved" ? "settled" : null;

type LiveCustomer = Pick<ConversationItem, "status" | "open_handoff" | "has_draft">;
export function customerOutcome(
  live: LiveCustomer | undefined,
  reported?: BossFeed["customers"][number]["outcome"],
  previouslyOpen = false,
) {
  if (!live) return undefined;
  const kind = customerKind(live);
  if (kind && kind !== "settled") return undefined;
  if (reported || !previouslyOpen) return reported;
  return kind === "settled" ? "resolved" : "ai";
}

export type Task = { key: string; group: "alert" | "customer" | "digest"; done: boolean; time: number };
export function proposalTasks(feed: BossFeed, identity: string) {
  return [
    ...feed.alerts.filter(a => proposalKind(a.target) !== "style").map((alert) => ({
      group: "alert" as const,
      alert,
      done: alert.handled_at !== null || alert.status !== "open",
      key: JSON.stringify([identity, "alert", alert.proposal_id]),
      time: alert.handled_at ?? alert.created_at,
    })),
    ...feed.digests.filter(d => d.kind !== "style").map((digest) => ({
      group: "digest" as const,
      digest,
      done: !digest.unacked,
      key: JSON.stringify([identity, digest.kind, digest.persona_id]),
      time: !digest.unacked && digest.handled_at != null ? digest.handled_at : digest.latest_at,
    })),
  ];
}
export function taskCounts(waitingCustomers: number, proposals: Task[]) {
  return { todo: waitingCustomers, assistant: proposals.filter((t) => !t.done && t.group !== "customer").length };
}
const rank = { alert: 0, customer: 1, digest: 2 };
export function stableOrder<T extends Task>(previousKeys: string[], tasks: T[]): T[] {
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const kept = previousKeys.flatMap((k) => {
    const t = byKey.get(k);
    if (!t) return [];
    byKey.delete(k);
    return [t];
  });
  const fresh = [...byKey.values()].sort(
    (a, b) => Number(a.done) - Number(b.done) || (a.done ? b.time - a.time : rank[a.group] - rank[b.group]),
  );
  if (!kept.length) return fresh;
  for (const task of fresh.reverse()) {
    const at = kept.findIndex((t) => (task.done ? t.done && t.time <= task.time : !t.done && rank[t.group] >= rank[task.group]));
    let end = kept.length;
    if (!task.done && at < 0) {
      while (end > 0 && kept[end - 1].done) end--;
    }
    kept.splice(at >= 0 ? at : end, 0, task);
  }
  return kept;
}
export function visibleTasks<T extends Task>(tasks: T[], seenOpen: Set<string>, expanded: boolean) {
  let done = 0;
  const visible = tasks.filter((t) => !t.done || seenOpen.has(t.key) || ++done <= 5 || expanded);
  return { visible, more: Math.max(0, done - 5) };
}
