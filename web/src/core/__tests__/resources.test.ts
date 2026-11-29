import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bannerDevice, carryCategory, createResourceStore, effectiveResourceScope, emptyState, followDevice, getConn, getConnections, getConvState, groupByCategory,
  isAggregateList, keepSelected, landingDevice, mergeSources, moduleGate, parseHash, pinWriteTarget, resolveListSelection, resolvePinnedTarget,
  resourceScopeConns, resourceSources, retryDevice, routeWriteScope, setDeviceEnabled, setScope, sourceLabel, supports,
  type DeviceConn, type Page, type ResourceSpec, type SkillSummary, type WikiEntry,
} from "../index";
import { DeviceBanner } from "../../App";
import appSource from "../../App.tsx?raw";
import { ALL_CAPS, createHarness, reply, workspaceOf, type FakeDevice } from "./harness";

let syncStoreCalls = 0;
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useSyncExternalStore: (sub: () => () => void, get: () => unknown) => {
      syncStoreCalls++;
      return actual.useSyncExternalStore(sub, get, get);
    },
  };
});

let h: ReturnType<typeof createHarness>;
beforeEach(() => { h = createHarness(); h.start(); });
afterEach(() => h.stop());

const doc = (path: string, title: string, category = ""): WikiEntry => ({ path, title, category, updated: "", agent_access: true, revision: "r", readonly: false });
const skill = (name: string): SkillSummary => ({ id: "greet", name, description: "", enabled: true, tools: [] });
const device = (key: string, name: string, extra: Partial<FakeDevice> = {}, modules: string[] = []) => h.add(key, {
  caps: ALL_CAPS, ...extra,
  routes: {
    "GET /api/workspace": () => reply(workspaceOf(name, { modules })),
    "GET /api/client-schema": () => reply({ revision: "s", fields: [], effective_fields: [] }),
    "GET /api/wiki": () => reply([doc("faq.md", `${key} 的常见问题`)]),
    "GET /api/skills": () => reply([skill(`${key} 的问候`)]),
    "GET /api/personas": () => reply([{ id: "warm", name: `${key} 的人格`, description: "", versions: ["v0"], users: [] }]),
    ...extra.routes,
  },
});
const WIKI: ResourceSpec<WikiEntry[]> = { load: (c) => c.client.wiki(), stale: (e) => e.type === "wiki" };
const SKILLS: ResourceSpec<SkillSummary[]> = { load: (c) => c.client.skills(), stale: (e) => e.type === "skill" };
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const conn = (key: string) => getConn(key)!;
/** 等同于页面挂载后的加载结果 */
async function mount<T>(spec: ResourceSpec<T>, conns: readonly DeviceConn[] = getConnections()) {
  const store = createResourceStore(spec);
  store.sync(conns);
  await settle(300);
  return { store, sources: () => resourceSources(conns, store.getSnapshot()) };
}
/** 用户遇到的情形：本机与一台远端离线，只有 vps 在线 */
async function bootTwoOffline(vps: Partial<FakeDevice> = {}, modules: string[] = []) {
  device("local", "", { down: true });
  device("laptop", "", { down: true });
  device("vps", "", vps, modules);
  await h.boot();
  await settle(100);
}

describe("merged resources", () => {
  it("keeps same-named documents, skills and personas apart and labels where they come from", async () => {
    device("local", "甲");
    device("b", "乙");
    await h.boot();
    const wiki = mergeSources((await mount(WIKI)).sources(), (l) => l, (d) => d.path);
    expect(wiki.map((d) => [d.refKey, d.device, d.title, sourceLabel(d.conn, getConnections())])).toEqual([
      ["local:faq.md", "local", "local 的常见问题", "甲"], ["b:faq.md", "b", "b 的常见问题", "乙"],
    ]);
    const skills = mergeSources((await mount(SKILLS)).sources(), (l) => l, (s) => s.id);
    expect(skills.map((s) => [s.refKey, s.name])).toEqual([["local:greet", "local 的问候"], ["b:greet", "b 的问候"]]);
    const personas = mergeSources((await mount({ load: (c) => c.client.personas(), stale: () => false })).sources(), (l) => l, (p) => p.id);
    expect(personas.map((p) => [p.refKey, p.name])).toEqual([["local:warm", "local 的人格"], ["b:warm", "b 的人格"]]);

    // 读写只到条目所属的设备
    h.devices.get("b")!.routes["PUT /api/skills/greet"] = () => reply({ ...skill("新名称"), body: "" });
    h.calls.length = 0;
    await skills[1].conn.client.putSkill(skills[1].id, { name: "新名称" });
    expect(h.calls.map((c) => [c.device, c.method, c.path])).toEqual([["b", "PUT", "/api/skills/greet"]]);
  });
  it("falls back to device names when workspaces share a name", async () => {
    device("local", "甲");
    device("b", "甲");
    device("c", "丙");
    await h.boot();
    expect(getConnections().map((c) => sourceLabel(c, getConnections()))).toEqual(["HOST-UUID", "B", "丙"]);
  });
  it("shows the online device's content while two others are offline", async () => {
    await bootTwoOffline();
    expect(getConnections().map((c) => [c.key, c.status.phase])).toEqual([["local", "offline"], ["laptop", "offline"], ["vps", "online"]]);
    const { sources } = await mount(WIKI);
    expect(mergeSources(sources(), (l) => l, (d) => d.path).map((d) => d.refKey)).toEqual(["vps:faq.md"]);
    expect(sources().map((s) => [s.conn.key, s.loading, s.error])).toEqual([["local", false, null], ["laptop", false, null], ["vps", false, null]]);
    expect(emptyState(sources())).not.toBe("offline");
  });
  it("treats an empty online device as empty, and only reports offline when nothing is reachable", async () => {
    await bootTwoOffline({ routes: { "GET /api/wiki": () => reply([]) } });
    expect(emptyState((await mount(WIKI)).sources())).toBe("empty");
    expect(emptyState((await mount(WIKI, [conn("local"), conn("laptop")])).sources())).toBe("offline");
    expect(emptyState([])).toBe("offline");
  });
  it("does not let a slow or failing device hold back the others", async () => {
    device("local", "甲", { routes: { "GET /api/wiki": () => new Promise<Response>(() => {}) } });
    device("b", "乙", { routes: { "GET /api/wiki": () => reply({ detail: "读取失败" }, 500) } });
    device("c", "丙");
    await h.boot();
    const { store, sources } = await mount(WIKI);
    expect(mergeSources(sources(), (l) => l, (d) => d.path).map((d) => d.refKey)).toEqual(["c:faq.md"]);
    expect(sources().map((s) => [s.loading, s.error])).toEqual([[true, null], [false, "读取失败"], [false, null]]);
    h.devices.get("b")!.routes["GET /api/wiki"] = () => reply([doc("b.md", "乙")]);
    h.calls.length = 0;
    await store.reload(conn("b"));
    expect(sources()[1]).toMatchObject({ error: null, data: [{ path: "b.md" }] });
    expect(h.calls.map((c) => c.device)).toEqual(["b"]);
  });
  it("searches every online device and labels each hit", async () => {
    const hit = (score: number) => ({ path: "faq.md", title: "退款", snippet: "", score, meta: {} });
    const search = (score: number) => ({ routes: { "GET /api/wiki/search": (_: RequestInit, url: URL) => reply({ ok: true, result: url.searchParams.get("q") === "退款" ? [hit(score)] : [] }) } });
    device("local", "甲", { down: true });
    device("b", "乙", search(1));
    device("c", "丙", search(2));
    await h.boot();
    const { sources } = await mount({ load: async (c) => (await c.client.wikiSearch("退款")).result, stale: () => false });
    expect(mergeSources(sources(), (l) => l, (x) => x.path).sort((a, b) => b.score - a.score).map((x) => x.refKey)).toEqual(["c:faq.md", "b:faq.md"]);
  });
});

describe("live updates", () => {
  it("reloads only the device that changed, then stops listening once removed", async () => {
    device("local", "甲");
    device("b", "乙");
    await h.boot();
    const { store } = await mount(WIKI);
    const reads = () => [h.count("/api/wiki", "local"), h.count("/api/wiki", "b")];
    let [local, b] = reads();
    conn("b").events.emit({ type: "wiki", path: "faq.md" });
    conn("b").events.emit({ type: "wiki", categories: true });
    conn("b").events.emit({ type: "skill", skill_id: "greet" });
    await settle(300);
    expect(reads()).toEqual([local, b + 1]);

    conn("local").events.setConnState("down");
    conn("local").events.setConnState("open");
    await settle(300);
    expect(reads()).toEqual([local + 1, b + 1]);

    [local, b] = reads();
    conn("b").events.emit({ type: "wiki", path: "faq.md" }); // 已排队的刷新也要取消
    store.sync([]);
    conn("local").events.emit({ type: "wiki", path: "faq.md" });
    conn("local").events.setConnState("down");
    conn("local").events.setConnState("open");
    await settle(1000);
    expect(reads()).toEqual([local, b]);
    expect(store.getSnapshot().size).toBe(0);
  });
  it("reads a device when it comes online and keeps its last content after it drops", async () => {
    await bootTwoOffline();
    const conns = getConnections();
    const { store, sources } = await mount(WIKI, conns);
    h.devices.get("laptop")!.down = false;
    await retryDevice("laptop");
    store.sync(conns);
    await settle(300);
    expect(mergeSources(sources(), (l) => l, (d) => d.path).map((d) => d.refKey)).toEqual(["laptop:faq.md", "vps:faq.md"]);
    h.devices.get("laptop")!.down = true;
    await retryDevice("laptop");
    store.sync(conns);
    await settle();
    expect(sources()[1]).toMatchObject({ error: null, loading: false, data: [{ path: "faq.md" }] });
  });
  it("ignores answers from an earlier connection, an older request, or before a local write", async () => {
    const pending: ((r: Response) => void)[] = [];
    device("local", "甲", { routes: { "GET /api/wiki": () => new Promise<Response>((done) => { pending.push(done); }) } });
    await h.boot();
    const conns = getConnections();
    const { store, sources } = await mount(WIKI, conns);
    const titles = () => sources()[0].data?.map((d) => d.title);
    void store.reload();
    await settle();
    pending.pop()!(reply([doc("a", "新")]));
    await settle();
    pending.splice(0).forEach((done) => done(reply([doc("a", "旧请求")])));
    await settle();
    expect(titles()).toEqual(["新"]);

    void store.reload();
    await settle();
    await retryDevice("local");
    pending.splice(0).forEach((done) => done(reply([doc("a", "旧连接")])));
    await settle();
    expect(titles()).toEqual(["新"]);

    void store.reload();
    await settle();
    store.update(conn("local"), () => [doc("a", "刚保存")]);
    pending.splice(0).forEach((done) => done(reply([doc("a", "保存前")])));
    await settle();
    expect(titles()).toEqual(["刚保存"]);
  });
  it("drops cached content when the host becomes another device", async () => {
    const host = device("local", "甲");
    await h.boot();
    const conns = getConnections();
    const { sources } = await mount(WIKI, conns);
    expect(sources()[0].data).toHaveLength(1);
    host.id = "host-other";
    await retryDevice("local");
    await retryDevice("local");
    expect(sources()[0].data).toBeNull();
  });
});

describe("write target", () => {
  const writable = (c: DeviceConn) => c.canOperate && supports(c, "wiki_write_v1") === true;
  it("locks a single scope, and picks the only writable device across all", async () => {
    await bootTwoOffline();
    expect(pinWriteTarget(getConnections(), "laptop", "vps")).toBeNull();
    const pinned = pinWriteTarget(getConnections(), "all", "laptop")!;
    expect(pinned.device).toBe("vps");
    expect(resolvePinnedTarget(getConnections(), pinned)).toMatchObject({ device: "vps", canWrite: true, showTarget: true, showPicker: false });
  });
  it("offers a picker for several devices, skips ones that cannot store documents, and never drifts", async () => {
    device("local", "甲", { caps: ALL_CAPS.filter((c) => c !== "wiki_write_v1") });
    device("b", "乙");
    device("c", "丙");
    await h.boot();
    expect(pinWriteTarget(getConnections(), "local", "local", writable)).toBeNull();
    const pinned = pinWriteTarget(getConnections(), "all", "c", writable)!;
    expect(pinned.device).toBe("c");
    expect(resolvePinnedTarget(getConnections(), pinned, writable)).toMatchObject({ showPicker: true, canWrite: true });
    expect(resolvePinnedTarget(getConnections(), pinned, writable).usable.map((c) => c.key)).toEqual(["b", "c"]);

    h.devices.get("c")!.down = true;
    await retryDevice("c");
    expect(resolvePinnedTarget(getConnections(), pinned, writable)).toMatchObject({ device: "c", canWrite: false, showPicker: true });
    // 目标被移除时也不改到别的设备
    setDeviceEnabled("c", false);
    expect(resolvePinnedTarget(getConnections(), pinned, writable)).toMatchObject({ device: "c", canWrite: false, showPicker: true });
  });
  it("keeps the target when the automatic scope changes, and refuses a host that changed identity", async () => {
    const host = device("local", "甲");
    device("b", "甲");
    await h.boot();
    expect(getConvState().scope).toBe("all");
    const pinned = pinWriteTarget(getConnections(), getConvState().scope, "b")!;
    conn("b").workspace.applyWorkspace(workspaceOf("乙"));
    expect(getConvState().scope).toBe("local");
    expect(resolvePinnedTarget(getConnections(), pinned)).toMatchObject({ device: "b", canWrite: true });

    const onHost = pinWriteTarget(getConnections(), "all", "local")!;
    host.id = "host-other";
    await retryDevice("local");
    await retryDevice("local");
    await settle();
    expect(conn("local").canOperate).toBe(true);
    expect(resolvePinnedTarget(getConnections(), onHost)).toMatchObject({ device: "local", canWrite: false, showPicker: true });
  });
  it("waits for the device named in the address before choosing another", async () => {
    let answer!: (r: Response) => void;
    device("local", "甲");
    device("b", "乙", { routes: { "GET /api/env/info": () => new Promise<Response>((done) => { answer = done; }) } });
    await h.boot();
    expect(conn("b").status.phase).toBe("connecting");
    expect(pinWriteTarget(getConnections(), "all", "b")).toBeNull();
    answer(reply({ device_id: "b", name: "B", public_key: "", version: "1", epoch: "e", capabilities: ALL_CAPS }));
    await settle();
    expect(pinWriteTarget(getConnections(), "all", "b")?.device).toBe("b");
  });
  it("pins a new-item deep link to the route device instead of the previous single scope", async () => {
    let answer!: (r: Response) => void;
    device("local", "甲");
    device("b", "乙", { routes: { "GET /api/env/info": () => new Promise<Response>((done) => { answer = done; }) } });
    await h.boot();
    expect(getConvState().scope).toBe("local");
    // 范围仍是本机 A 时直接打开 #/d/b/skills/new：等待 B 就绪，绝不先锁到 A
    const deepScope = routeWriteScope(getConvState().scope, "b");
    expect(deepScope).toBe("b");
    expect(pinWriteTarget(getConnections(), deepScope, "b")).toBeNull();
    answer(reply({ device_id: "b", name: "B", public_key: "", version: "1", epoch: "e", capabilities: ALL_CAPS }));
    await settle();
    const pinned = pinWriteTarget(getConnections(), deepScope, "b");
    expect(pinned).toMatchObject({ scope: "b", device: "b" });
    expect(resolvePinnedTarget(getConnections(), pinned!)).toMatchObject({ device: "b", canWrite: true, showTarget: false });
    // B 离线时同样拒绝，不回退到 A
    h.devices.get("b")!.down = true;
    await retryDevice("b");
    expect(pinWriteTarget(getConnections(), deepScope, "b")).toBeNull();
    // 「全部」范围保持跨设备并默认选中路由设备
    expect(routeWriteScope("all", "b")).toBe("all");
  });
  it("does not cross-write to another company's online device when opening a read-only new-item deep link under an offline cached single scope", async () => {
    device("local", "乙");
    device("b", "甲");
    device("c", "甲");
    await h.boot();
    await settle(100);
    // local（乙）加载过数据后离线；b（甲）只读，c（甲）可写
    h.devices.get("local")!.down = true;
    await retryDevice("local");
    Object.defineProperty(conn("b"), "canOperate", { value: false, configurable: true });
    Object.defineProperty(conn("c"), "canOperate", { value: true, configurable: true });
    const state = getConvState();
    expect(state).toMatchObject({ scope: "local", scopeManual: false });
    expect(effectiveResourceScope(getConnections(), state.scope, state.scopeManual)).toBe("all");
    // 新建深链接必须按全局 scope（而非资料页回退的 "all"）初始化：b 只读时绝不锁到 c
    const deepScope = routeWriteScope(state.scope, "b");
    expect(deepScope).toBe("b");
    expect(pinWriteTarget(getConnections(), deepScope, "b")).toBeNull();
    // 只有全局范围为「全部」时才允许跨设备选择
    setScope("all");
    expect(pinWriteTarget(getConnections(), routeWriteScope(getConvState().scope, "b"), "b")?.device).toBe("c");
  });
});

describe("module gate", () => {
  it("opens when any device has the module, even if another is offline", async () => {
    await bootTwoOffline({}, ["jobs"]);
    expect(moduleGate(getConnections(), "jobs")).toBe("ready");
    expect(moduleGate([conn("local"), conn("vps")], "jobs")).toBe("ready");
    expect(moduleGate([conn("local"), conn("laptop")], "jobs")).toBe("offline");
    expect(moduleGate([], "jobs")).toBe("offline");
  });
  it("tells disabled, failed and unreachable apart", async () => {
    await bootTwoOffline();
    expect(moduleGate(getConnections(), "jobs")).toBe("disabled");
    h.devices.get("vps")!.routes["GET /api/workspace"] = () => reply({ detail: "读取失败" }, 500);
    await conn("vps").workspace.loadWorkspace();
    expect(moduleGate(getConnections(), "jobs")).toBe("error");
  });
});

describe("landing and banner", () => {
  const route = (hash: string) => parseHash(hash);
  it("lands on an online device and waits while the first connections are pending", async () => {
    await bootTwoOffline();
    const all = getConnections();
    expect(landingDevice(all, "laptop", true)?.key).toBe("vps");
    expect(landingDevice(all, "vps", true)?.key).toBe("vps");
    const offline = [conn("local"), conn("laptop")];
    expect(landingDevice(offline, "laptop", true)?.key).toBe("laptop");
    expect(landingDevice([], "laptop", true)).toBeUndefined();
    const connecting = { key: "x", status: { phase: "connecting" } } as DeviceConn;
    expect(landingDevice([...offline, connecting], "laptop", true)).toBeUndefined();
    expect(landingDevice([...offline, connecting], "laptop", false)?.key).toBe("laptop");
    expect(landingDevice([connecting, conn("vps")], "x", true)?.key).toBe("vps");
  });
  it("does not lock the scope to an offline device named by a list address", async () => {
    await bootTwoOffline();
    for (const page of ["wiki", "jobs", "skills", "personas"] as Page[]) {
      const list = route(`#/d/laptop/${page}`);
      expect(isAggregateList(list)).toBe(true);
      followDevice(list.device, !isAggregateList(list));
      expect(getConvState()).toMatchObject({ scope: "vps", device: "vps" });
    }
    // 具体条目仍按所属设备打开
    const item = route("#/d/laptop/wiki/faq.md");
    followDevice(item.device, !isAggregateList(item));
    expect(getConvState().scope).toBe("laptop");
  });
  it("keeps the all scope when an item is opened", async () => {
    await bootTwoOffline();
    setScope("all");
    const item = route("#/d/vps/skills/greet");
    followDevice(item.device, !isAggregateList(item));
    expect(getConvState()).toMatchObject({ scope: "all", device: "vps" });
  });
  it("uses the offline banner only for a page that belongs to that one device", async () => {
    await bootTwoOffline();
    const all = getConnections(), vps = [conn("vps")];
    for (const page of ["home", "inbox", "contacts", "agents", "wiki", "jobs", "skills", "personas"]) {
      expect(bannerDevice(route(`#/d/laptop/${page}`), all)).toBeNull();
      // 范围只有在线设备时，地址里残留的离线设备不再触发告警
      expect(bannerDevice(route(`#/d/laptop/${page}`), vps)).not.toBe("laptop");
    }
    expect(bannerDevice(route("#/d/vps/wiki"), [conn("laptop")])).toBe("laptop");
    expect(bannerDevice(route("#/d/laptop/wiki/faq.md"), all)).toBe("laptop");
    expect(bannerDevice(route("#/d/laptop/models"), all)).toBe("laptop");
    expect(bannerDevice(route("#/environments"), all)).toBeNull();
  });
  it("prefers online devices on resource lists even when an offline device still has cached data, while honoring manual scope", async () => {
    device("local", "丙", { down: true });
    device("b", "乙");
    device("a", "甲");
    await h.boot();
    await settle(100);
    // B 加载过会话与工作区后离线，只剩 A 在线
    expect(conn("b").workspace.state.workspace.data).not.toBeNull();
    h.devices.get("b")!.down = true;
    await retryDevice("b");
    await settle(100);
    // 自动范围下访问 B 的知识库列表：全局默认范围保留给会话防混公司，资料页自动改用在线 A，且不弹 B 的红条
    const list = route("#/d/b/wiki");
    followDevice(list.device, !isAggregateList(list));
    const auto = getConvState();
    expect(auto).toMatchObject({ scope: "b", scopeManual: false });
    expect(effectiveResourceScope(getConnections(), auto.scope, auto.scopeManual)).toBe("a");
    const autoConns = resourceScopeConns(getConnections(), auto.scope, auto.scopeManual);
    expect(autoConns.map((c) => c.key)).toEqual(["a"]);
    expect(bannerDevice(list, autoConns)).toBe("a");
    expect(renderToStaticMarkup(createElement(DeviceBanner, { route: list }))).toBe("");
    const { sources } = await mount(WIKI, autoConns);
    expect(mergeSources(sources(), (l) => l, (d) => d.path).map((d) => d.refKey)).toEqual(["a:faq.md"]);

    // 用户手动切到离线 B 时保留手动范围并提示离线
    setScope("b");
    const manual = getConvState();
    expect(manual).toMatchObject({ scope: "b", scopeManual: true });
    expect(effectiveResourceScope(getConnections(), manual.scope, manual.scopeManual)).toBe("b");
    const manualConns = resourceScopeConns(getConnections(), manual.scope, manual.scopeManual);
    expect(manualConns.map((c) => c.key)).toEqual(["b"]);
    expect(bannerDevice(list, manualConns)).toBe("b");
    expect(renderToStaticMarkup(createElement(DeviceBanner, { route: list }))).toContain("离线");
  });
  it("merges same-named online workspaces on auto fallback without mixing offline other-company cache or different online companies", async () => {
    device("local", "乙");
    device("a", "甲");
    device("d", "甲");
    await h.boot();
    await settle(100);
    // 先加载 local（乙）的文档，再让 local 离线
    const { store, sources } = await mount(WIKI, [conn("local")]);
    expect(mergeSources(sources(), (l) => l, (d) => d.path).map((d) => d.refKey)).toEqual(["local:faq.md"]);
    h.devices.get("local")!.down = true;
    await retryDevice("local");
    await settle(100);
    // 自动回退只纳入同属甲公司的在线设备 a、d，绝不把离线缓存的乙公司 local 混入列表
    expect(effectiveResourceScope(getConnections(), "local", false)).toBe("all");
    const fallbackConns = resourceScopeConns(getConnections(), "local", false);
    expect(fallbackConns.map((c) => c.key)).toEqual(["a", "d"]);
    store.sync(fallbackConns);
    await settle(300);
    expect(mergeSources(resourceSources(fallbackConns, store.getSnapshot()), (l) => l, (d) => d.path).map((d) => d.refKey)).toEqual(["a:faq.md", "d:faq.md"]);
    // 用户手动选择「全部」时保留全部已启用设备
    expect(resourceScopeConns(getConnections(), "all", true).map((c) => c.key)).toEqual(["local", "a", "d"]);
    // 在线设备属于不同公司时不混并
    conn("d").workspace.applyWorkspace(workspaceOf("丙"));
    expect(effectiveResourceScope(getConnections(), "local", false)).toBe("a");
    expect(resourceScopeConns(getConnections(), "local", false).map((c) => c.key)).toEqual(["a"]);
  });
  it("calls all hooks unconditionally in DeviceBanner when enabling a second device", async () => {
    device("local", "甲");
    device("b", "乙");
    await h.boot();
    setDeviceEnabled("b", false);
    expect(getConnections().filter((c) => c.enabled)).toHaveLength(1);
    syncStoreCalls = 0;
    expect(() => renderToStaticMarkup(createElement(DeviceBanner, { route: route("#/wiki") }))).not.toThrow();
    const callsWithOne = syncStoreCalls;
    setDeviceEnabled("b", true);
    await settle(100);
    expect(getConnections().filter((c) => c.enabled)).toHaveLength(2);
    syncStoreCalls = 0;
    expect(() => renderToStaticMarkup(createElement(DeviceBanner, { route: route("#/wiki") }))).not.toThrow();
    const callsWithTwo = syncStoreCalls;
    expect(callsWithOne).toBeGreaterThan(0);
    expect(callsWithTwo).toBe(callsWithOne);
    const match = appSource.match(/export function DeviceBanner\([\s\S]*?\n\}/);
    expect(match).not.toBeNull();
    const beforeReturn = match![0].split(/\n  if \(/)[0];
    const afterReturn = match![0].slice(beforeReturn.length);
    // 所有 Hook 调用都在首次条件分支前且不位于短路/三元表达式右侧
    for (const line of beforeReturn.split("\n")) {
      if (/\buse[A-Z]\w*\(/.test(line)) expect(line).not.toMatch(/(&&|\|\||\?).*\buse[A-Z]\w*\(/);
    }
    expect(afterReturn).not.toMatch(/\buse[A-Z]\w*\(/);
  });
});

describe("lists", () => {
  it("merges categories by name across devices and leaves unsorted documents last", () => {
    const docs = [
      { device: "a", category: "1", id: "a1" }, { device: "a", category: "", id: "a2" }, { device: "b", category: "1", id: "b1" },
      { device: "b", category: "9", id: "b2" }, { device: "b", category: "lost", id: "b3" },
    ];
    const categories: Record<string, { id: string; name: string }[]> = {
      a: [{ id: "1", name: "售后" }, { id: "2", name: "空分类" }], b: [{ id: "1", name: "价格" }, { id: "9", name: "售后" }],
    };
    expect(groupByCategory(docs, (d) => categories[d]).map((g) => [g.name, g.docs.map((d) => d.id)])).toEqual([
      ["售后", ["a1", "b2"]], ["价格", ["b1"]], ["lost", ["b3"]], ["", ["a2"]],
    ]);
    // 同一编号在两台设备是不同分类：换设备时按名称对应
    expect(carryCategory("1", categories.a, categories.b)).toBe("9");
    expect(carryCategory("2", categories.a, categories.b)).toBe("");
    expect(carryCategory("", categories.a, categories.b)).toBe("");
  });
  it("keeps the default selection when another device's items arrive first in the list", () => {
    const b = { refKey: "b:1" }, a = { refKey: "a:1" };
    expect(keepSelected(undefined, [b], b)).toBe(b);
    expect(keepSelected("b:1", [a, b], a)).toBe(b);
    expect(keepSelected("b:1", [a], a)).toBe(a);
    expect(keepSelected("b:1", [], undefined)).toBeUndefined();
  });
  it("locks the edited item and device when a reconnecting device changes the list, then releases after save or leave", () => {
    const a1 = { device: "a", id: "s1", refKey: "a:s1" };
    const b1 = { device: "b", id: "s9", refKey: "b:s9" };
    const initial = resolveListSelection(undefined, false, [a1], a1, (r) => r.id);
    expect(initial).toEqual(a1);
    // 编辑期间 B 重连导致列表切到 B 或暂时为空：保持锁定 A:s1，不卸载编辑器
    expect(resolveListSelection(initial, true, [b1], b1, (r) => r.id)).toEqual(a1);
    expect(resolveListSelection(initial, true, [] as (typeof a1)[], undefined, (r) => r.id)).toEqual(a1);
    // 保存或确认退出解除锁定后，正常切到新列表默认项
    expect(resolveListSelection(initial, false, [b1], b1, (r) => r.id)).toEqual(b1);
  });
});

describe("resource pages", () => {
  const pages = import.meta.glob("../../pages/{Wiki,Jobs,Skills,Personas}.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  it("stay merged across devices and bind details to the owning device", () => {
    expect(Object.keys(pages)).toHaveLength(4);
    for (const [path, text] of Object.entries(pages)) {
      expect(text, path).not.toContain("DeviceScopeSelect");
      for (const part of ["useDeviceResources(", "useScopedConns(", "<DeviceContext.Provider value=", "<SourceBadge ", ".refKey}"]) expect(text, path).toContain(part);
    }
    for (const [path, text] of Object.entries(pages)) {
      if (!path.includes("Jobs")) {
        for (const part of ["useWriteTarget(", "routeWriteScope(useConvStore((s) => s.scope), routeDevice)", "resolveListSelection(", "useLeaveGuard(", "useResourceScope(", "key={routeDevice}"]) {
          expect(text, path).toContain(part);
        }
      }
    }
  });
});
