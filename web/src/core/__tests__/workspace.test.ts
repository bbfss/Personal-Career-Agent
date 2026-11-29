import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  adaptLegacySchema, adaptLegacyWiki, ApiError, companyName, createApiClient, errCode, errText, fieldKind, fieldOrder, getConn, getHostConn,
  isUnconfirmed, legacyWikiCategories, mergeCategories, moveField, optionChanges, optionsProblem, parseFieldText, placeField, requestIds,
  retryDevice, schemaView, setPlatform, platform, supports, utf8Bytes, validateField, valueProblem, WIKI_MAX_BYTES, workspaceTitle, workspaceView,
  type FieldOrderItem, type FieldSpec,
} from "../index";
import { UnconfirmedMutation } from "../tunnel/mux";
import { ALL_CAPS, createHarness, field, reply, schemaOf, workspaceOf } from "./harness";
import source from "../workspace.ts?raw";

let h: ReturnType<typeof createHarness>;
beforeEach(() => { h = createHarness(); h.start(); });
afterEach(() => h.stop());
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const modern = (key: string, name: string, fields: FieldSpec[] = [field("name")]) => h.add(key, {
  caps: ALL_CAPS,
  routes: {
    "GET /api/workspace": () => reply(workspaceOf(name)),
    "GET /api/client-schema": () => reply(schemaOf("s-" + key, fields)),
  },
});

describe("capability negotiation", () => {
  it("loads workspace and schema from a capable server", async () => {
    modern("local", "甲公司");
    await h.boot();
    const host = getHostConn();
    expect(workspaceView(host)).toMatchObject({ status: "ready", legacy: false, modules: [], info: { name: "甲公司", preset: "general" } });
    expect(schemaView(host)).toMatchObject({ status: "ready", legacy: false, payload: { revision: "s-local" } });
    expect(workspaceTitle(host)).toBe("甲公司");
  });
  it("falls back for an old server without calling new endpoints, and shows the device name", async () => {
    h.add("local", { workspaceName: "旧版默认名" });
    await h.boot();
    const host = getHostConn();
    expect(supports(host, "workspace_v1")).toBe(false);
    expect(workspaceView(host)).toMatchObject({ status: "ready", legacy: true, modules: ["jobs", "interview"], info: { preset: "rider", name: "" } });
    expect(companyName(host)).toBe("");
    expect(workspaceTitle(host)).toBe("HOST-UUID");
    expect(h.count("/api/workspace") + h.count("/api/client-schema")).toBe(0);
    // 字段沿用接口自带的定义
    expect(schemaView(host).payload).toBeNull();
    host.workspace.learn([field("id", { editable: false }), field("stage", { type: "enum", options: ["甲", "乙"] }), field("age", { type: "int" })]);
    expect(schemaView(host)).toMatchObject({ legacy: true, status: "ready" });
    expect(schemaView(host).fields.map((f) => [f.name, f.placement, f.in_table])).toEqual([["id", "more", false], ["stage", "key", true], ["age", "more", true]]);
  });
  it("ignores embedded schemas when the server has the schema endpoint", async () => {
    modern("local", "甲公司");
    await h.boot();
    getHostConn().workspace.learn([field("other")]);
    expect(schemaView(getHostConn()).fields.map((f) => f.name)).toEqual(["name"]);
  });
  it.each([404, 500])("reports HTTP %i of declared capabilities instead of degrading, and recovers on retry", async (status) => {
    const device = modern("local", "甲公司");
    device.routes["GET /api/workspace"] = () => reply({ detail: "读取失败" }, status);
    device.routes["GET /api/client-schema"] = () => reply({ detail: "读取失败" }, status);
    await h.boot();
    const view = workspaceView(getHostConn());
    expect(view).toMatchObject({ status: "error", error: "读取失败", info: null, legacy: false });
    expect(view.modules).toEqual([]);
    expect(schemaView(getHostConn())).toMatchObject({ status: "error", payload: null, legacy: false });
    device.routes["GET /api/workspace"] = () => reply(workspaceOf("甲公司"));
    await getHostConn().workspace.loadWorkspace();
    expect(workspaceView(getHostConn())).toMatchObject({ status: "ready", error: null, info: { name: "甲公司" } });
  });
  it("never guesses a preset for a device that has not connected", async () => {
    h.add("local");
    h.add("b", { down: true });
    await h.boot();
    const b = getConn("b")!;
    expect(b.status.phase).toBe("offline");
    expect(supports(b, "workspace_v1")).toBeNull();
    expect(workspaceView(b)).toMatchObject({ status: "offline", info: null, modules: [], legacy: false });
    expect(workspaceView(undefined)).toMatchObject({ status: "offline", info: null });
  });
  it("drops fallback data after an upgrade even when the new request fails", async () => {
    const device = h.add("local");
    await h.boot();
    expect(workspaceView(getHostConn()).legacy).toBe(true);
    device.caps = ALL_CAPS;
    device.routes["GET /api/workspace"] = () => reply({ detail: "启动中" }, 503);
    device.routes["GET /api/client-schema"] = () => reply(schemaOf("s", [field("name")]));
    await retryDevice("local");
    await tick();
    expect(workspaceView(getHostConn())).toMatchObject({ status: "error", info: null, legacy: false, modules: [] });
  });
});

describe("live refresh", () => {
  it("reloads on workspace, client_schema and plugin events, but skips revisions already applied", async () => {
    const device = modern("local", "甲公司");
    await h.boot();
    const host = getHostConn();
    const before = () => [h.count("/api/workspace"), h.count("/api/client-schema")];
    const [w, s] = before();
    host.events.emit({ type: "workspace", revision: "r-甲公司" });
    host.events.emit({ type: "client_schema", revision: "s-local" });
    await tick(1000);
    expect(before()).toEqual([w, s]);

    device.routes["GET /api/workspace"] = () => reply(workspaceOf("乙公司", { modules: ["jobs"] }));
    host.events.emit({ type: "workspace", revision: "r-乙公司" });
    host.events.emit({ type: "client_schema", revision: "s-2" });
    await tick(1000);
    expect(before()).toEqual([w + 1, s + 1]);
    expect(workspaceTitle(host)).toBe("乙公司");

    device.routes["GET /api/workspace"] = () => reply(workspaceOf("乙公司", { modules: [] }));
    host.events.emit({ type: "plugin", id: "riders" });
    await tick(1000);
    expect(before()).toEqual([w + 2, s + 1]);
    expect(workspaceView(host).modules).toEqual([]);
  });
  it("reloads everything after a reconnect or resync", async () => {
    modern("local", "甲公司");
    await h.boot();
    const before = h.count("/api/workspace");
    getHostConn().events.setConnState("down");
    getHostConn().events.setConnState("open");
    await tick();
    expect(h.count("/api/workspace")).toBe(before + 1);
    expect(h.count("/api/client-schema")).toBe(before + 1);
  });
  it("does not let an older read overwrite a saved result", async () => {
    const device = modern("local", "甲公司");
    await h.boot();
    const host = getHostConn();
    let deliver!: (r: Response) => void;
    device.routes["GET /api/workspace"] = () => new Promise((resolve) => { deliver = resolve; });
    const pending = host.workspace.loadWorkspace();
    await tick();
    host.workspace.applyWorkspace(workspaceOf("新名称"));
    deliver(reply(workspaceOf("旧名称")));
    await pending;
    expect(workspaceTitle(host)).toBe("新名称");
  });
});

describe("isolation", () => {
  it("keeps devices apart", async () => {
    modern("local", "甲公司", [field("a")]);
    modern("b", "乙公司", [field("b")]);
    await h.boot();
    expect([workspaceTitle(getHostConn()), workspaceTitle(getConn("b"))]).toEqual(["甲公司", "乙公司"]);
    expect(schemaView(getConn("b")).fields.map((f) => f.name)).toEqual(["b"]);
  });
  it("discards responses from an earlier connection and clears data when the identity changes", async () => {
    const device = modern("local", "甲公司");
    await h.boot();
    const host = getHostConn();
    let deliver!: (r: Response) => void;
    device.routes["GET /api/workspace"] = () => new Promise((resolve) => { deliver = resolve; });
    const pending = host.workspace.loadWorkspace();
    await tick();
    const late = deliver;
    // 地址换成了另一台设备：确认切换后旧公司的资料不再可见
    device.id = "host-other";
    device.routes["GET /api/workspace"] = () => reply({ detail: "未就绪" }, 503);
    await retryDevice("local");
    expect(host.status.phase).toBe("mismatch");
    const identity = host.identityKey;
    await retryDevice("local");
    await tick();
    expect(host.identityKey).not.toBe(identity);
    late(reply(workspaceOf("甲公司")));
    await pending;
    expect(workspaceView(host).info).toBeNull();
    expect(workspaceTitle(host)).toBe("HOST-OTHER");
  });
  it("never persists company names or field definitions", async () => {
    modern("local", "绝密公司", [field("secret_field", { label: "绝密字段" })]);
    modern("b", "绝密公司");
    const written: string[] = [];
    const current = platform();
    setPlatform({ ...current, storage: { ...current.storage, set: (k, v) => { written.push(k + v); current.storage.set(k, v); } } });
    await h.boot();
    getHostConn().workspace.applyWorkspace(workspaceOf("绝密公司2"));
    getHostConn().workspace.applySchema(schemaOf("x", [field("secret_field", { label: "绝密字段" })]));
    await tick(5000);
    expect(workspaceTitle(getHostConn())).toBe("绝密公司2");
    expect(written.join()).not.toMatch(/绝密|secret_field/);
    expect([...h.kv.values()].join()).not.toMatch(/绝密|secret_field/);
    expect(source).not.toMatch(/localStorage|sessionStorage|indexedDB|caches\.|platform\(\)|\.storage\b/);
  });
});

describe("management API contract", () => {
  const client = (caps: string[] = ALL_CAPS) => createApiClient({ device: "local", base: () => "http://local", supports: (c) => caps.includes(c) });
  const last = () => h.calls[h.calls.length - 1];
  it("surfaces the structured error envelope and still accepts plain detail", async () => {
    const device = h.add("local");
    device.routes["PATCH /api/workspace"] = () => reply({ detail: "内容已更新", code: "REVISION_CONFLICT", data: { revision: "r2" } }, 409);
    const error = await client().patchWorkspace({ revision: "r1", name: "x" }).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, detail: "内容已更新", code: "REVISION_CONFLICT", data: { revision: "r2" } });
    expect(errCode(error)).toBe("REVISION_CONFLICT");
    device.routes["PATCH /api/workspace"] = () => reply({ detail: "不支持" }, 422);
    const legacy = await client().patchWorkspace({ revision: "r1" }).catch((e) => e);
    expect(legacy).toMatchObject({ status: 422, detail: "不支持", code: undefined, data: undefined });
  });
  it("sends DELETE parameters in the query and never a body", async () => {
    const device = h.add("local");
    device.routes["DELETE /api/client-schema/fields/f_a"] = () => reply(schemaOf("s2", []));
    device.routes["DELETE /api/wiki/doc"] = () => reply({ ok: true, path: "docs/甲.md" });
    await client().deleteField("f_a", "r 1", "预算 & 说明");
    expect(Object.fromEntries(new URLSearchParams(last().search))).toEqual({ rev: "r 1", confirm_name: "预算 & 说明" });
    expect(last().body).toBeUndefined();
    await client().deleteField("f_a", "r1");
    expect(last().search).toBe("?rev=r1");
    await client().deleteWikiDoc("docs/甲.md", "w1");
    expect(Object.fromEntries(new URLSearchParams(last().search))).toEqual({ path: "docs/甲.md", rev: "w1" });
    expect(last().body).toBeUndefined();
  });
  it("uses the frozen paths and methods", async () => {
    const device = h.add("local");
    const expected: [string, () => Promise<unknown>][] = [
      ["GET /api/workspace", () => client().workspace()],
      ["GET /api/client-schema", () => client().clientSchema()],
      ["GET /api/client-schema/fields/f_a/usage", () => client().fieldUsage("f_a")],
      ["POST /api/client-schema/fields", () => client().createField({ revision: "r", field: { label: "x", type: "string", editable: true } })],
      ["PATCH /api/client-schema/fields/f_a", () => client().patchField("f_a", { revision: "r", changes: { hidden: true }, replacements: { 甲: null } })],
      ["PUT /api/client-schema/order", () => client().reorderFields({ revision: "r", items: [{ name: "a", placement: "key" }] })],
      ["GET /api/wiki/categories", () => client().wikiCategories()],
      ["PUT /api/wiki/categories", () => client().updateWikiCategories({ revision: "r", items: [{ name: "甲" }], moves: { a: "" } })],
      ["POST /api/wiki/doc", () => client().createWikiDoc({ title: "甲", body: "" })],
      ["PUT /api/wiki/doc", () => client().updateWikiDoc({ path: "a.md", revision: "r" })],
    ];
    for (const [route, call] of expected) {
      device.routes[route] = () => reply({});
      await call();
      expect(`${last().method} ${last().path}`).toBe(route);
    }
    device.routes["GET /api/wiki/search"] = () => reply({ ok: true, result: [] });
    await client().wikiSearch("退货", 5);
    expect(last().search).toBe("?q=%E9%80%80%E8%B4%A7&top_k=5");
  });
  it("only sends contact fields to servers that understand them", async () => {
    const device = h.add("local");
    device.routes["POST /api/contacts"] = () => reply({ id: "c1" });
    await client([]).createContact({ name: "甲" });
    expect(last().body).toEqual({ name: "甲" });
    await expect(client([]).createContact({ name: "甲", fields: { budget: 1 } })).rejects.toThrow("需更新此设备");
    expect(h.count("/api/contacts")).toBe(1);
    await client().createContact({ name: "甲", fields: { budget: 1 } });
    expect(last().body).toEqual({ name: "甲", fields: { budget: 1 } });
  });
  it("reports unconfirmed writes without retrying them", async () => {
    const fetch = vi.fn(async () => { throw new UnconfirmedMutation(); });
    const api = createApiClient({ device: "b", base: () => "", transport: () => ({ fetch }) as never });
    const error = await api.patchWorkspace({ revision: "r", name: "x" }).catch((e) => e);
    expect(isUnconfirmed(error)).toBe(true);
    expect(errText(error)).toContain("结果待确认");
    await tick(60000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("reuses a request id for identical content only", () => {
    const id = requestIds();
    const first = id({ title: "甲" });
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(id({ title: "甲" })).toBe(first);
    expect(id({ title: "乙" })).not.toBe(first);
  });
});

describe("field helpers", () => {
  it("validates all seven types and reports legacy mismatches", () => {
    const check = (extra: Partial<FieldSpec>, v: unknown) => valueProblem(field("x", extra), v);
    const good: [Partial<FieldSpec>, unknown][] = [
      [{ type: "string" }, "甲"], [{ type: "string" }, 138], [{ type: "int" }, 3], [{ type: "number" }, 1.5], [{ type: "bool" }, false],
      [{ type: "date" }, "2028-02-29"], [{ type: "enum", options: ["甲"] }, "甲"], [{ type: "list" }, ["随意"]], [{ type: "list", options: ["甲"] }, ["甲"]],
    ];
    for (const [extra, v] of good) expect(check(extra, v)).toBeNull();
    const bad: [Partial<FieldSpec>, unknown][] = [
      [{ type: "string" }, { a: 1 }], [{ type: "int" }, 1.5], [{ type: "int" }, "三"], [{ type: "number" }, "面议"], [{ type: "bool" }, "是"],
      [{ type: "date" }, "2027-02-29"], [{ type: "date" }, "下周"], [{ type: "enum", options: ["甲"] }, "乙"], [{ type: "list" }, "甲"], [{ type: "list", options: ["甲"] }, ["甲", "乙"]],
    ];
    for (const [extra, v] of bad) expect(check(extra, v)).toBeTruthy();
    for (const empty of [null, undefined, "", []]) {
      expect(check({ type: "number" }, empty)).toBeNull();
      expect(validateField(field("x", { label: "预算", required: true }), empty)).toBe("请填写预算");
    }
  });
  it("parses typed text and keeps unparsable input for the error message", () => {
    expect(parseFieldText({ type: "number" }, " 1.50 ")).toBe(1.5);
    expect(parseFieldText({ type: "int" }, "abc")).toBe("abc");
    expect(parseFieldText({ type: "string" }, " 12 ")).toBe("12");
    expect(parseFieldText({ type: "number" }, "  ")).toBeNull();
    expect([fieldKind({ type: "list" }), fieldKind({ type: "list", options: ["甲"] }), fieldKind({ type: "int" })]).toEqual(["tags", "multi", "int"]);
  });
  it("orders fields without id and hidden ones, and moves across groups", () => {
    const items = fieldOrder([field("id"), field("a"), field("b", { placement: "key" }), field("c", { hidden: true }), field("d", { placement: "key" })]);
    const names = (list: FieldOrderItem[]) => list.map((i) => `${i.placement}:${i.name}`);
    expect(names(items)).toEqual(["key:b", "key:d", "more:a"]);
    expect(names(moveField(items, "d", -1))).toEqual(["key:d", "key:b", "more:a"]);
    expect(names(moveField(items, "d", 1))).toEqual(["key:b", "more:d", "more:a"]);
    expect(names(moveField(items, "a", -1))).toEqual(["key:b", "key:d", "key:a"]);
    expect(moveField(items, "b", -1)).toEqual(items);
    expect(moveField(items, "a", 1)).toEqual(items);
    expect(names(placeField(items, "a", "key", "d"))).toEqual(["key:b", "key:a", "key:d"]);
    expect(names(placeField(items, "b", "more", null))).toEqual(["key:d", "more:a", "more:b"]);
    expect(names(placeField(items, "a", "key", null))).toEqual(["key:b", "key:d", "key:a"]);
    expect(placeField(items, "b", "key", "b")).toEqual(items);
  });
  it("separates renamed, removed and reused options", () => {
    const before = ["甲", "乙", "丙"];
    const rows = [{ value: "甲二", original: "甲" }, { value: "丙", original: "丙" }, { value: "丁" }];
    expect(optionChanges(before, rows)).toEqual({ renamed: { 甲: "甲二" }, removed: ["乙"] });
    expect(optionsProblem(before, rows)).toBeNull();
    expect(optionsProblem(before, [{ value: " " }])).toContain("不能为空");
    expect(optionsProblem(before, [{ value: "丁" }, { value: "丁 " }])).toContain("不能重复");
    expect(optionsProblem(before, [{ value: "乙", original: "甲" }])).toContain("分两次保存");
  });
  it("adapts old schemas and read-only wikis", () => {
    const [stage] = adaptLegacySchema([field("stage", { type: "enum", options: ["甲"] })]);
    expect(stage).toMatchObject({ system: true, placement: "key", option_tones: { 甲: "blue" } });
    const entry = adaptLegacyWiki({ path: "general/a.md", title: "甲", category: "general" });
    expect(entry).toMatchObject({ readonly: true, agent_access: true, revision: "", updated: "" });
    expect(adaptLegacyWiki({ path: "b.md", meta: { title: "乙", updated: "2026-01-01" } })).toMatchObject({ title: "乙", category: "", updated: "2026-01-01" });
    expect(legacyWikiCategories([entry, { ...entry, category: "" }, { ...entry, category: "自定义" }]).map((c) => c.name)).toEqual(["通用文档", "自定义"]);
  });
  it("measures the wiki limit in UTF-8 bytes", () => {
    expect(WIKI_MAX_BYTES).toBe(204800);
    expect(utf8Bytes("中a")).toBe(4);
  });
  it("replays category edits on top of the latest list", () => {
    const base = [{ id: "a", name: "甲" }, { id: "b", name: "乙" }, { id: "c", name: "丙" }];
    const mine = [{ id: "c", name: "丙" }, { id: "a", name: "甲改" }, { name: "新增" }]; // 删除 b、改名 a、调整顺序、新增
    const latest = [{ id: "a", name: "甲" }, { id: "b", name: "乙" }, { id: "c", name: "丙远端" }, { id: "d", name: "丁" }];
    expect(mergeCategories(base, mine, latest)).toEqual([
      { id: "c", name: "丙远端" }, { id: "a", name: "甲改" }, { name: "新增" }, { id: "d", name: "丁" },
    ]);
    expect(mergeCategories(base, mine, [{ id: "c", name: "丙" }])).toEqual([{ id: "c", name: "丙" }, { name: "新增" }]);
  });
});
