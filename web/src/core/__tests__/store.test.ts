import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  countConvs, createTargetState, defaultScope, filterValues, followDevice, getConn, getConnections, getConvState, getHostConn, intersectFields, matchesFilters,
  resetScope, resolveWriteTarget, retryDevice, rowFieldCompatible, scopeFields, scopeTitle, setContactStatus, setDeviceEnabled, setScope, stageField, stageOrder, toggleFilter, totalUnread, UNFILLED,
  type Contact, type FieldSpec, type ScopeCandidate,
} from "../index";
import { ALL_CAPS, createHarness, field, reply, schemaOf, workspaceOf } from "./harness";

let h: ReturnType<typeof createHarness>;
beforeEach(() => { h = createHarness(); h.start(); });
afterEach(() => h.stop());
const device = (key: string, name: string, fields: FieldSpec[] = []) => h.add(key, {
  caps: ALL_CAPS,
  routes: { "GET /api/workspace": () => reply(workspaceOf(name)), "GET /api/client-schema": () => reply(schemaOf("s", fields)) },
});

describe("default scope", () => {
  const c = (key: string, name: string, extra: Partial<ScopeCandidate> = {}): ScopeCandidate => ({ key, name, online: true, loaded: true, ...extra });
  it("defaults to all devices whenever multiple active devices exist", () => {
    expect(defaultScope([c("local", "甲"), c("b", "甲")], "local")).toBe("all");
    expect(defaultScope([c("local", "甲"), c("b", "乙")], "local")).toBe("all");
    expect(defaultScope([c("local", "甲"), c("b", "")], "b")).toBe("all");
    expect(defaultScope([c("local", ""), c("b", "")], "local")).toBe("all");
    expect(defaultScope([c("local", "甲"), c("b", "乙"), c("d", "丙")], "d")).toBe("all");
    expect(defaultScope([c("local", "", { online: false, loaded: false }), c("b", "乙"), c("d", "丙")], "local")).toBe("all");
  });
  it("falls back to single active device or current/first when none active", () => {
    expect(defaultScope([c("local", "甲"), c("b", "乙", { online: false, loaded: false })], "local")).toBe("local");
    expect(defaultScope([c("local", "", { online: false, loaded: false }), c("b", "乙")], "local")).toBe("b");
    expect(defaultScope([c("local", "", { online: false, loaded: false })], "local")).toBe("local");
    expect(defaultScope([], "local")).toBe("all");
  });
  it("includes loaded offline devices in active multi-device default", () => {
    expect(defaultScope([c("local", "甲", { online: false }), c("b", "乙")], "local")).toBe("all");
    expect(defaultScope([c("local", "", { online: false, loaded: false }), c("b", "乙"), c("d", "乙")], "local")).toBe("all");
  });
});

describe("global scope", () => {
  it("defaults to all devices and still allows filtering to a single device", async () => {
    device("local", "甲");
    device("b", "甲");
    await h.boot();
    expect(getConvState().scope).toBe("all");
    expect(getConvState().scoped).toHaveLength(2);
    expect(scopeTitle(getConnections())).toBe("甲");

    getConn("b")!.workspace.applyWorkspace(workspaceOf("乙"));
    const merged = getConvState();
    expect(merged).toMatchObject({ scope: "all", device: "local" });
    expect(merged.scoped).toHaveLength(2);
    expect(scopeTitle(getConnections())).toBe("全部工作区");

    setScope("local");
    const filtered = getConvState();
    expect(filtered).toMatchObject({ scope: "local", device: "local" });
    expect(filtered.scoped?.map((x) => x.device)).toEqual(["local"]);
    expect(scopeTitle(getConnections())).toBe("甲");
    // 角标和系统提醒仍覆盖全部设备
    expect(totalUnread(filtered.convs)).toBe(2);
    expect(countConvs(filtered.scoped).all).toBe(1);

    setScope("all");
    expect(getConvState().scoped).toHaveLength(2);
    expect(scopeTitle(getConnections())).toBe("全部工作区");
  });
  it("defaults to all devices even when workspaces are unnamed or legacy", async () => {
    device("local", "");
    h.add("b");
    await h.boot();
    expect(getConvState().scope).toBe("all");
  });
  it("follows links to another device when filtered to a single device, and keeps all scope", async () => {
    device("local", "甲");
    device("b", "乙");
    await h.boot();
    expect(getConvState().scope).toBe("all");
    followDevice("b", true);
    expect(getConvState()).toMatchObject({ scope: "all", device: "b" });
    setScope("local");
    followDevice("b", true);
    expect(getConvState()).toMatchObject({ scope: "b", device: "b" });
    followDevice("local", false);
    expect(getConvState().scope).toBe("local");
    setScope("all");
    followDevice("b", true);
    expect(getConvState()).toMatchObject({ scope: "all", device: "b" });
  });
  it("falls back when the chosen device is removed, and resets back to all on request", async () => {
    device("local", "甲");
    device("b", "乙");
    await h.boot();
    setScope("b");
    setDeviceEnabled("b", false);
    expect(getConvState()).toMatchObject({ scope: "local", device: "local" });
    setDeviceEnabled("b", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(getConvState().scope).toBe("b");
    resetScope();
    expect(getConvState().scope).toBe("all");
  });
  it("resets scope and drops old rows when the host identity changes", async () => {
    const host = device("local", "甲");
    device("b", "乙");
    await h.boot();
    setScope("b");
    host.id = "host-other";
    host.routes["GET /api/conversations"] = () => reply([]);
    await retryDevice("local");
    await retryDevice("local");
    await vi.advanceTimersByTimeAsync(0);
    expect(getHostConn().info?.device_id).toBe("host-other");
    expect(getConvState().scope).toBe("all");
    expect(getConvState().scoped?.map((x) => x.device)).toEqual(["b"]);
  });
});

describe("schema migrations", () => {
  it("reloads only the affected device's rows so renamed stages show up", async () => {
    const host = device("local", "甲");
    device("b", "乙");
    await h.boot();
    const row = (stage: string) => [{ contact_id: "c1", name: "客户", unread: 0, updated_at: 1, status: "bot", stage }];
    host.routes["GET /api/conversations"] = () => reply(row("洽谈中"));
    const before = [h.count("/api/conversations", "local"), h.count("/api/conversations", "b")];
    getHostConn().events.emit({ type: "client_schema", revision: "s-2" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(getConvState().scoped?.[0].stage).toBe("洽谈中");
    expect([h.count("/api/conversations", "local"), h.count("/api/conversations", "b")]).toEqual([before[0] + 1, before[1]]);
  });
});

describe("fields shared by a scope", () => {
  const stage = (options: string[]) => field("stage", { type: "enum", options, in_table: true });
  it("keeps only fields that match by name and type on every device", () => {
    const a = [field("name"), field("budget", { type: "number", in_table: true }), field("city", { in_table: true }), field("old", { hidden: true })];
    const b = [field("name"), field("budget", { type: "int", in_table: true }), field("city"), field("old"), field("extra")];
    expect(intersectFields([a, b]).map((f) => [f.name, !!f.in_table])).toEqual([["name", false], ["city", false]]);
    expect(intersectFields([a]).map((f) => f.name)).toEqual(["name", "budget", "city"]);
    expect(intersectFields([])).toEqual([]);
  });
  it("hides stages when options differ, and combines options of other choices", () => {
    expect(stageField(intersectFields([[stage(["新", "成交"])], [stage(["新", "成交"])]]))?.options).toEqual(["新", "成交"]);
    expect(stageField(intersectFields([[stage(["新", "成交"])], [stage(["成交", "新"])]]))).toBeUndefined();
    expect(stageField([field("stage", { type: "enum", options: ["新"], hidden: true })])).toBeUndefined();
    const level = (options: string[], tone: "ok" | "warn") => field("level", { type: "enum", options, option_tones: { [options[0]]: tone } });
    expect(intersectFields([[level(["甲", "乙"], "ok")], [level(["甲", "丙"], "warn")]])[0])
      .toMatchObject({ options: ["甲", "乙", "丙"], option_tones: { 甲: "ok" } });
  });
  it("waits until all devices in all-scope load schema and verifies per-row field compatibility", async () => {
    device("local", "甲", [stage(["新"]), field("a"), field("budget", { type: "enum", options: ["高"] })]);
    const b = device("b", "甲", [stage(["旧"]), field("a"), field("budget", { type: "number" })]);
    b.routes["GET /api/client-schema"] = () => reply({ detail: "读取失败" }, 500);
    await h.boot();
    // 设备 b 尚未拿到 schema 时，不在「全部」范围套用设备 local 的列定义
    expect(scopeFields(getConnections())).toEqual([]);
    expect(rowFieldCompatible(getConnections(), "local", field("a"))).toBe(true);
    expect(rowFieldCompatible(getConnections(), "b", field("a"))).toBe(false);
    b.routes["GET /api/client-schema"] = () => reply(schemaOf("s", [stage(["旧"]), field("a"), field("budget", { type: "number" })]));
    await getConn("b")!.workspace.loadSchema();
    expect(scopeFields(getConnections()).map((f) => f.name)).toEqual(["a"]);
    expect(rowFieldCompatible(getConnections(), "b", field("budget", { type: "enum" }))).toBe(false);
    expect(rowFieldCompatible(getConnections(), "b", field("budget", { type: "number" }))).toBe(true);
  });
  it("locks customer creation to the active single company and never falls back to another company", async () => {
    device("local", "A公司", [field("a")]);
    const b = device("b", "B公司", [field("a")]);
    b.routes["GET /api/client-schema"] = () => reply(schemaOf("sb", [field("a")]));
    await h.boot();
    const aConn = getConn("local")!;
    const bConn = getConn("b")!;
    // 模拟 A 为只读、B 为可写
    Object.defineProperty(aConn, "canOperate", { value: false, configurable: true });
    Object.defineProperty(bConn, "canOperate", { value: true, configurable: true });
    const scopedA = createTargetState(getConnections(), "local", "b");
    expect(scopedA.locked).toBe(true);
    expect(scopedA.canCreate).toBe(false);
    expect(scopedA.defaultDevice).toBe("local");
    expect(scopedA.usable).toEqual([]);
    // 「全部」范围且仅 B 可写时，必须显式展示写入目标
    const scopedAll = createTargetState(getConnections(), "all", "local");
    expect(scopedAll.locked).toBe(false);
    expect(scopedAll.canCreate).toBe(true);
    expect(scopedAll.showTarget).toBe(true);
    expect(scopedAll.defaultDevice).toBe("b");
    // 弹窗已选定 A 后若 A 在填写期间离线/只读，不得自动漂移到 B，必须保持锁定在 A 并禁用提交直到显式切换
    const pinnedOffline = resolveWriteTarget(getConnections(), "all", "local", "b");
    expect(pinnedOffline.device).toBe("local");
    expect(pinnedOffline.canWrite).toBe(false);
    expect(pinnedOffline.showPicker).toBe(true);
    const switchedToB = resolveWriteTarget(getConnections(), "all", "b", "local");
    expect(switchedToB.device).toBe("b");
    expect(switchedToB.canWrite).toBe(true);
  });
  it("lists configured stages first and keeps leftover values", () => {
    expect(stageOrder(stage(["新", "成交"]), ["旧阶段", "成交", "", "旧阶段"])).toEqual(["新", "成交", "旧阶段"]);
  });
});

describe("customer filters", () => {
  const people: Record<string, unknown>[] = [
    { stage: "新", tags: ["急", "大客户"], vip: true }, { stage: "成交", tags: [], vip: false }, { tags: ["急"], vip: null },
  ];
  const match = (filters: Record<string, string[]>) => people.flatMap((p, i) => matchesFilters(filters, (k) => filterValues(p[k])) ? [i] : []);
  it("uses OR within a field, AND across fields, and supports unfilled", () => {
    expect(match({})).toEqual([0, 1, 2]);
    expect(match({ stage: ["新", "成交"] })).toEqual([0, 1]);
    expect(match({ stage: ["新", UNFILLED] })).toEqual([0, 2]);
    expect(match({ tags: ["急"], vip: ["true"] })).toEqual([0]);
    expect(match({ tags: [UNFILLED] })).toEqual([1]);
    expect(match({ vip: ["false", UNFILLED] })).toEqual([1, 2]);
  });
  it("removes a condition once its last value is cleared", () => {
    const one = toggleFilter({}, "stage", "新");
    expect(toggleFilter(one, "stage", UNFILLED)).toEqual({ stage: ["新", UNFILLED] });
    expect(toggleFilter(one, "stage", "新")).toEqual({});
  });
  it("filters two thousand customers quickly", () => {
    const rows = Array.from({ length: 2000 }, (_, i) => ({ stage: i % 2 ? "新" : "成交", tags: [`t${i % 7}`], vip: i % 3 === 0 }) as Record<string, unknown>);
    const started = performance.now();
    const hits = rows.filter((r) => matchesFilters({ stage: ["新"], tags: ["t1", "t2"], vip: ["true"] }, (k) => filterValues(r[k])));
    expect(hits.length).toBeGreaterThan(0);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

it("cancels superseded conversation loads and exits the initial loading state at the deadline", async () => {
  const signals: AbortSignal[] = [];
  h.add("local", { routes: { "GET /api/conversations": init => new Promise((_, reject) => {
    const signal = init.signal!;
    signals.push(signal);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }) } });
  await h.boot();
  const store = getHostConn().convs;
  expect(store.convs).toBeNull();
  const first = signals[signals.length - 1];
  const pending = store.load();
  expect(first.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(15000);
  await pending;
  expect(store.error).toContain("超时");
  expect(store.convs).toEqual([]);
  for (const clear of [store.reset, store.destroy]) {
    const next = store.load();
    clear();
    expect(signals[signals.length - 1].aborted).toBe(true);
    await next;
    expect(store.error).toBeNull();
  }
});

describe("setContactStatus auto-reply compatibility", () => {
  const contact = (status: "bot" | "human" | "resolved", aiPending = false): Contact => ({
    id: "c1",
    meta: { id: "c1", name: "客户" },
    body: "",
    schema: [],
    conversation: { contact_id: "c1", channel: "web", status, unread: 0, updated_at: 1 },
    handoffs: [],
    ai_pending: aiPending,
  });

  it("relies on modern backends without double-triggering agentReply and forwards trigger_reply:false", async () => {
    const host = device("local", "甲");
    host.routes["POST /api/contacts/c1/status"] = () => reply(contact("bot"));
    host.routes["POST /api/contacts/c1/agent/reply"] = () => reply({ started: true });
    await h.boot();
    h.calls.length = 0;

    await setContactStatus(getHostConn(), "c1", "bot");
    await setContactStatus(getHostConn(), "c1", "bot", { triggerReply: false });

    expect(h.calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ["POST", "/api/contacts/c1/status", { status: "bot", awaiting_handoff: false }],
      ["POST", "/api/contacts/c1/status", { status: "bot", awaiting_handoff: false, trigger_reply: false }],
    ]);
  });

  it("falls back to agentReply on older backends without status_auto_reply_v1 even if SSE arrives first", async () => {
    const legacy = h.add("local", {
      caps: ALL_CAPS.filter((c) => c !== "status_auto_reply_v1"),
      routes: {
        "POST /api/contacts/c1/status": () => reply(contact("bot", false)),
        "POST /api/contacts/c1/agent/reply": () => reply({ started: true }),
      },
    });
    await h.boot();
    h.calls.length = 0;

    // 模拟 SSE 先于 HTTP 响应到达导致 shouldApply 为 false，但仍是同一条状态切换（shouldTriggerFallback 为 true）
    const applied = vi.fn();
    await setContactStatus(getHostConn(), "c1", "bot", {
      shouldApply: () => false,
      shouldTriggerFallback: () => true,
      onApplied: applied,
    });
    expect(applied).not.toHaveBeenCalled();
    expect(h.calls.map((c) => [c.method, c.path])).toEqual([
      ["POST", "/api/contacts/c1/status"],
      ["POST", "/api/contacts/c1/agent/reply"],
    ]);

    // triggerReply=false、已处于 ai_pending 或切换到 human 时不补调 agentReply
    h.calls.length = 0;
    await setContactStatus(getHostConn(), "c1", "bot", { triggerReply: false });
    legacy.routes["POST /api/contacts/c1/status"] = () => reply(contact("bot", true));
    await setContactStatus(getHostConn(), "c1", "bot");
    legacy.routes["POST /api/contacts/c1/status"] = () => reply(contact("human", false));
    await setContactStatus(getHostConn(), "c1", "human");
    expect(h.calls.filter((c) => c.path.endsWith("/agent/reply"))).toEqual([]);

    // fallback agentReply 报错时不触发状态回滚回调 onStatusError
    legacy.routes["POST /api/contacts/c1/status"] = () => reply(contact("bot", false));
    legacy.routes["POST /api/contacts/c1/agent/reply"] = () => reply({ detail: "排空中" }, 409);
    const onStatusError = vi.fn();
    await expect(setContactStatus(getHostConn(), "c1", "bot", { onStatusError })).rejects.toThrow();
    expect(onStatusError).not.toHaveBeenCalled();
  });
});
