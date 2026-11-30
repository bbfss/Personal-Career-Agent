import { describe, expect, it } from "vitest";
import { activeModel, activeVersion, agentVersions, majorChanges, modelSummary, rebaseVersion, resolveHistoryAgent, resolvePersonaAgent, visibleVersions, type Agent, type VersionDraft } from "../index";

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
  it("classifies changes to individual model fields", () => {
    for (const k of ["model", "provider", "embedding", "lora"]) expect(majorChanges(base, { ...base, model: { ...model, [k]: "new" } })).toEqual(["model"]);
    expect(majorChanges(base, { ...base, model: { ...model, temperature: 1 } })).toEqual([]);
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
  it("merges unchanged fields and identical edits, preserving conflicting local values", () => {
    const local = { ...base, persona: "本地", model: { ...model, lora: "x", model: "new" } };
    const remote = { ...base, playbook: "规则二", model: { ...model, embedding: "embed", model: "new" } };
    expect(rebaseVersion(base, local, remote)).toEqual({ draft: { ...local, playbook: "规则二", model: { ...local.model, embedding: "embed" } }, conflicts: [] });
    const conflict = rebaseVersion(base, local, { ...remote, persona: "远端" });
    expect(conflict.conflicts).toEqual(["persona"]);
    expect(conflict.draft.persona).toBe("本地");
    expect(rebaseVersion(base, local, { ...remote, model: { ...remote.model, lora: "y" } }).conflicts).toEqual(["model.lora"]);
  });
  it("resolves legacy references on the target device", () => {
    const rows = [agent, { ...agent, id: "default", default: true }, { ...agent, id: "enabled", enabled: true }, { ...agent, id: "version", active_version: "v4" }];
    expect(resolvePersonaAgent(rows, "p", "v4")?.id).toBe("version");
    expect(resolvePersonaAgent(rows, "p")?.id).toBe("enabled");
    expect(resolvePersonaAgent(rows.slice(0, 2), "p")?.id).toBe("default");
    expect(resolvePersonaAgent([agent], "p")?.id).toBe("a");
    expect(resolvePersonaAgent(rows, "a")?.id).toBe("a");
    expect(resolvePersonaAgent(rows, "unknown")).toBeUndefined();
  });
  it("summarizes the selected model without a service lookup", () => {
    expect(modelSummary(model)).toBe("chat");
    expect(modelSummary({ ...model, model: null, lora: "adapter" })).toBe("local · adapter");
    expect(modelSummary({ ...model, model: null, provider: null })).toBe("系统默认");
  });
});

it("prioritizes migrated aliases and requires a choice for a shared alias", () => {
  const collision = { ...agent, id: "old", persona_id: "old" };
  const owner = { ...agent, legacy_persona_ids: ["old"] };
  expect(resolvePersonaAgent([collision, owner], "old")).toBe(owner);
  expect(resolveHistoryAgent([collision, owner], "old")).toBe(collision);
  expect(resolvePersonaAgent([collision, owner, { ...owner, id: "b" }], "old")).toBeUndefined();
});
