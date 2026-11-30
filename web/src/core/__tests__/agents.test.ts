import { describe, expect, it } from "vitest";
import { activeModel, activeVersion, agentVersions, majorChanges, modelSummary, rebaseVersion, resolveHistoryAgent, visibleVersions, type Agent, type VersionDraft } from "../index";

const model = { provider: "local", model: "chat", lora: null, temperature: 0.5, embedding: null };
const base: VersionDraft = { model, persona: "人设", playbook: "规则" };
const agent: Agent = { ...base, id: "a", name: "甲", avatar: "", enabled: false, default: false, description: "",
  persona_id: "p", persona_version: "v1", persona_name: null, tools: [], skills: null, channels: [], conversations: 0 };
describe("agent versions", () => {
  it("uses the live version and model, including legacy devices", () => {
    expect(activeVersion(agent)).toBe("v1");
    expect(agentVersions(agent)).toEqual(["v1"]);
    expect(activeModel(agent)).toEqual(model);
    const next = { ...agent, active_version: "v2", versions: ["v1", "v2"], active_model: { ...model, model: "new" } };
    expect([activeVersion(next), activeModel(next).model, agentVersions(next)]).toEqual(["v2", "new", ["v1", "v2"]]);
  });
  it("prioritizes viewed and active versions, filling remaining slots newest first", () => {
    expect(visibleVersions(["a", "b", "b", "c", "d", "e", "f"], "a", "b", 4)).toEqual(["f", "e", "b", "a"]);
    expect(visibleVersions(["a", "b", "c"], "a", "a", 2)).toEqual(["c", "a"]);
  });
  it("classifies changes to any model component field", () => {
    for (const [k, v] of [["model", "new"], ["provider", "new"], ["embedding", "new"], ["lora", "new"], ["temperature", 1]] as const) {
      expect(majorChanges(base, { ...base, model: { ...model, [k]: v } })).toEqual(["model"]);
    }
  });
  it("counts unmatched lines with multiplicity and both thresholds inclusively", () => {
    const changes = (before: string, after: string) => majorChanges({ ...base, persona: before }, { ...base, persona: after });
    expect(changes("非空", "")).toEqual(["persona"]);
    expect(changes("", "字".repeat(199))).toEqual([]);
    expect(changes("", "字".repeat(200))).toEqual(["persona"]);
    const common = "同".repeat(350);
    expect(changes(common, common + "\n" + "变".repeat(300))).toEqual(["persona"]); // 300/1000
    expect(changes(common + "同", common + "同\n" + "变".repeat(300))).toEqual([]);
    expect(changes("字".repeat(200), ["字".repeat(200), "字".repeat(200)].join("\n"))).toEqual(["persona"]);
  });
  it("treats versions as atomic units and never splices parallel component edits", () => {
    // Clean local adopts remote cleanly
    const remotePlaybook = { ...base, playbook: "规则二" };
    expect(rebaseVersion(base, base, remotePlaybook)).toEqual({ draft: remotePlaybook, conflicts: [] });
    // Remote unchanged keeps local draft cleanly
    const localPersona = { ...base, persona: "本地" };
    expect(rebaseVersion(base, localPersona, base)).toEqual({ draft: localPersona, conflicts: [] });
    // Identical edits converge without conflict
    expect(rebaseVersion(base, localPersona, localPersona)).toEqual({ draft: localPersona, conflicts: [] });
    // Different components edited concurrently MUST NOT be combined in parallel
    expect(rebaseVersion(base, localPersona, remotePlaybook)).toEqual({ draft: localPersona, conflicts: ["version"] });
    // Provider + model edited concurrently MUST NOT splice provider B with model A
    const modelBase: VersionDraft = { ...base, model: { ...model, provider: "svc-a", model: null } };
    const localModel = { ...modelBase, model: { ...modelBase.model, model: "model-a-only" } };
    const remoteProvider = { ...modelBase, model: { ...modelBase.model, provider: "svc-b", model: null } };
    expect(rebaseVersion(modelBase, localModel, remoteProvider)).toEqual({ draft: localModel, conflicts: ["version"] });
  });
  it("resolves historical employee references on the target device", () => {
    const rows = [agent, { ...agent, id: "default", default: true }, { ...agent, id: "enabled", enabled: true }, { ...agent, id: "version", active_version: "v4" }];
    expect(resolveHistoryAgent(rows, "p", "v4")?.id).toBe("version");
    expect(resolveHistoryAgent(rows, "p")?.id).toBe("enabled");
    expect(resolveHistoryAgent(rows.slice(0, 2), "p")?.id).toBe("default");
    expect(resolveHistoryAgent([agent], "p")?.id).toBe("a");
    expect(resolveHistoryAgent(rows, "a")?.id).toBe("a");
    expect(resolveHistoryAgent(rows, "unknown")).toBeUndefined();
  });
  it("summarizes the selected model without a service lookup", () => {
    expect(modelSummary(model)).toBe("chat");
    expect(modelSummary({ ...model, model: null, lora: "adapter" })).toBe("local · adapter");
    expect(modelSummary({ ...model, model: null, provider: null })).toBe("系统默认");
  });
});
