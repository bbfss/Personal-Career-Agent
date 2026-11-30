import type { Agent, AgentModel, AgentSummary, VersionDraft } from "./types";

export const activeVersion = (a: AgentSummary) => a.active_version ?? a.persona_version ?? "";
export const agentVersions = (a: AgentSummary) => a.versions ?? [activeVersion(a)].filter(Boolean);
export const activeModel = (a: Agent) => a.active_model ?? a.model;
export const modelSummary = (m: AgentModel) => [m.model || m.provider || "系统默认", m.lora].filter(Boolean).join(" · ");

export function resolveHistoryAgent<T extends AgentSummary>(agents: readonly T[], pid: string, version?: string) {
  const matches = agents.filter(a => a.persona_id === pid);
  const matchingVersion = matches.filter(a => activeVersion(a) === version);
  const candidates = matchingVersion.length ? matchingVersion : matches;
  const enabled = candidates.filter(a => a.enabled);
  const preferred = enabled.length ? enabled : candidates;
  return preferred.find(a => a.default) ?? preferred[0] ?? agents.find(a => a.id === pid);
}

export function visibleVersions(versions: string[], active: string, viewing: string, max = 5) {
  const newest = [...new Set(versions)].reverse();
  const selected = new Set([viewing, active].filter(v => newest.includes(v)));
  for (const v of newest) if (selected.size < max) selected.add(v);
  return newest.filter(v => selected.has(v));
}

const modelKeys = ["provider", "model", "lora", "temperature", "embedding"] as const;
function majorText(before: string, after: string) {
  if (before && !after) return true;
  const lines = new Map<string, number>();
  let total = 0, changed = 0;
  for (const [text, sign] of [[before, 1], [after, -1]] as const) {
    for (const line of text.split("\n")) {
      total += [...line].length;
      lines.set(line, (lines.get(line) ?? 0) + sign);
    }
  }
  for (const [line, count] of lines) changed += [...line].length * Math.abs(count);
  return changed >= 200 && changed >= total * 0.3;
}
export function majorChanges(base: VersionDraft, draft: VersionDraft) {
  const changes: (keyof VersionDraft)[] = [];
  if (modelKeys.some(k => (base.model[k] ?? null) !== (draft.model[k] ?? null))) changes.push("model");
  for (const k of ["persona", "playbook"] as const) if (majorText(base[k], draft[k])) changes.push(k);
  return changes;
}

export const setupKeys = ["name", "description", "avatar", "enabled", "default", "channels", "skills", "tools"] as const;
export const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
export function changedFields<T extends object, K extends keyof T>(base: T, draft: T, keys: readonly K[]): Partial<Pick<T, K>> {
  const fields: Partial<Pick<T, K>> = {};
  for (const key of keys) if (!sameValue(base[key], draft[key])) fields[key] = draft[key];
  return fields;
}

export function rebaseFields<T extends object>(base: T, draft: T, latest: T, keys: readonly (keyof T)[]) {
  const merged = { ...latest }, conflicts: (keyof T)[] = [];
  for (const key of keys) {
    if (sameValue(draft[key], base[key]) || sameValue(draft[key], latest[key])) continue;
    merged[key] = draft[key];
    if (!sameValue(latest[key], base[key])) conflicts.push(key);
  }
  return { draft: merged, conflicts };
}
// 版本整体是不可拆分的原子单元，绝不逐字段并行拼装不同来源的模型或正文改动。
export function rebaseVersion(
  base: VersionDraft & { version_revision?: string },
  draft: VersionDraft,
  latest: VersionDraft & { version_revision?: string },
) {
  const same = (a: VersionDraft, b: VersionDraft) =>
    a.persona === b.persona && a.playbook === b.playbook && sameValue(a.model, b.model);
  if (same(draft, base)) return { draft: { persona: latest.persona, playbook: latest.playbook, model: latest.model }, conflicts: [] as string[] };
  const remoteChanged = !same(latest, base)
    || (base.version_revision != null && latest.version_revision != null && base.version_revision !== latest.version_revision);
  if (!remoteChanged) return { draft: { persona: draft.persona, playbook: draft.playbook, model: draft.model }, conflicts: [] as string[] };
  if (same(draft, latest)) return { draft: { persona: latest.persona, playbook: latest.playbook, model: latest.model }, conflicts: [] as string[] };
  return { draft: { persona: draft.persona, playbook: draft.playbook, model: draft.model }, conflicts: ["version"] };
}
