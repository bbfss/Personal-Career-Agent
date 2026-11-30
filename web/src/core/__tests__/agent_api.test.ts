import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiClient } from "../api";
import type { Proposal } from "../types";
import { bulkReviewItems, loadProposalReview } from "../../pages/Proposals";
import { createHarness, reply } from "./harness";

describe("agent API contracts", () => {
  let h: ReturnType<typeof createHarness>;
  const agent = { id: "employee", persona_id: "legacy" };
  beforeEach(() => { h = createHarness(); h.start(); h.add("local"); });
  afterEach(() => h.stop());
  const client = (supported: boolean | null, generation = () => 1) =>
    createApiClient({ device: "local", base: () => "http://local", supports: () => supported, generation });
  it.each([true, false])("routes learning calls using the device capability %s", async supported => {
    const c = client(supported), base = supported ? "/api/agents/employee" : "/api/personas/legacy";
    const routes = h.devices.get("local")!.routes;
    const paths = ["POST " + base + "/propose", "GET " + base + "/imports", "GET " + base + "/imports/b", "DELETE " + base + "/imports/b"];
    for (const key of paths) routes[key] = () => reply([]);
    await c.triggerProposals(agent, { version: "v2" });
    await c.imports(agent); await c.importDetail(agent, "b"); await c.deleteImport(agent, "b");
    expect(h.calls.map(r => r.method + " " + r.path)).toEqual(paths);
    expect(h.calls[0].body).toEqual({ version: "v2" });
    // FormData is passed through without a JSON content type.
    const transport = { openEventStream: () => null, fetch: async (path: string, init: RequestInit = {}) => {
      expect(path).toBe(base + "/imports"); expect(init.body).toBeInstanceOf(FormData); return reply({});
    } };
    await createApiClient({ device: "local", base: () => "", supports: () => supported, transport: () => transport }).uploadImports(agent, []);
  });
  it("waits for capabilities and rejects a missing legacy identity before making requests", async () => {
    await expect(client(null).imports(agent)).rejects.toThrow("设备能力");
    await expect(client(false).imports({ ...agent, persona_id: null })).rejects.toThrow("更新");
    expect(h.calls).toHaveLength(0);
  });
  it("sends partial PUT and setup PATCH bodies, creating and activating in one POST", async () => {
    const c = client(true), base = "/api/agents/employee";
    const put = { persona: "", model: { model: "x", provider: null, embedding: null, temperature: 1, lora: null } };
    const post = { playbook: "rule", from_version: "v1", activate: true };
    const patch = { channels: [], skills: [] };
    const routes = h.devices.get("local")!.routes;
    for (const path of ["PUT " + base + "/versions/v1", "POST " + base + "/versions", "PATCH " + base]) routes[path] = () => reply({});
    await c.saveAgentVersion(agent.id, "v1", put); await c.createAgentVersion(agent.id, post);
    await c.patchAgent(agent.id, patch); await c.patchAgent(agent.id, { active_version: "v2" });
    expect(h.calls.map(r => r.body)).toEqual([put, post, patch, { active_version: "v2" }]);
  });
  it("drops responses from a previous connection generation", async () => {
    let gen = 1;
    h.devices.get("local")!.routes["GET /api/agents/employee"] = () => { gen++; return reply({}); };
    await expect(client(true, () => gen).agent(agent.id, "v2")).rejects.toThrow("连接已更改");
  });
  it("queries proposal lists by learning identity for both devices", async () => {
    const routes = h.devices.get("local")!.routes;
    for (const path of ["/api/proposals/runs", "/api/proposals"]) routes["GET " + path] = () => reply([]);
    await loadProposalReview(client(true), agent);
    expect(h.calls).toHaveLength(2);
    for (const r of h.calls) expect(new URLSearchParams(r.search).get("persona_id")).toBe("legacy");
  });
});

it("accepts only the displayed eligible live-version proposals, oldest first", () => {
  const p = { status: "open", persona_version: "live", target: "example", flags: [], payload: {} } as unknown as Proposal;
  const rows = [{ ...p, id: 6 }, { ...p, id: 1 }, { ...p, id: 2, persona_version: "draft" },
    { ...p, id: 3, sensitive: true }, { ...p, id: 4, flags: ["single_source"] }, { ...p, id: 5, status: "rejected" as const }];
  expect(bulkReviewItems(rows, "live").map(p => p.id)).toEqual([1, 6]);
});

it("exposes structured revision conflicts to editors", async () => {
  const transport = { openEventStream: () => null, fetch: async () => reply({
    detail: { code: "REVISION_CONFLICT", message: "版本已更改", revision: "new" },
  }, 409) };
  const c = createApiClient({ device: "local", base: () => "", transport: () => transport });
  await expect(c.saveAgentVersion("a", "v0", { expected_revision: "old", persona: "mine" })).rejects.toMatchObject({
    status: 409, code: "REVISION_CONFLICT", detail: "版本已更改", data: { revision: "new" },
  });
});
