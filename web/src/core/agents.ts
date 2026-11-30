import type { Agent, AgentModel, AgentSummary, VersionDraft } from "./types";

export const activeVersion = (a: AgentSummary) => a.active_version ?? a.persona_version ?? "";
export const agentVersions = (a: AgentSummary) => a.versions ?? [activeVersion(a)].filter(Boolean);
export const activeModel = (a: Agent) => a.active_model ?? a.model;
export const modelSummary = (m: AgentModel) => [m.model || m.provider || "系统默认", m.lora].filter(Boolean).join(" · ");

export function resolvePersonaAgent<T extends AgentSummary>(agents: readonly T[], pid: string, version?: string) {
  const aliases = agents.filter(a => a.legacy_persona_ids?.includes(pid));
  if (aliases.length) return aliases.length === 1 ? aliases[0] : undefined;
  return resolveHistoryAgent(agents, pid, version);
}

// History rows from a migrated DB already hold employee IDs, including IDs that
// happen to match a different employee's old alias.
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
  if (modelKeys.some(k => k !== "temperature" && (base.model[k] ?? null) !== (draft.model[k] ?? null))) changes.push("model");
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
export function rebaseVersion(base: VersionDraft, draft: VersionDraft, latest: VersionDraft) {
  const text = rebaseFields(base, draft, latest, ["persona", "playbook"]);
  const model = rebaseFields(base.model, draft.model, latest.model, modelKeys);
  return { draft: { ...text.draft, model: model.draft }, conflicts: [...text.conflicts, ...model.conflicts.map(k => "model." + k)] };
}
