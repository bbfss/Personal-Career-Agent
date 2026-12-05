import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acknowledgeUpdates, checkUpdates, checkWebBuild, compareVersions, getConn, getUpdatesView, hasReplyDrafts, isDeviceUpdating, mergeDirectory, parseHash, reloadWeb,
  resetUpdatesForTest, retryUpdate, startDevices, startUpdates, triggerUpdates, updateAll, updateDevice,
  type DeviceUpdateRow, type Platform, type UpdateApplyRequest, type UpdateJob, type UpdatePhase, type UpdateSnapshot,
} from "../index";
import type { CloudDevice } from "../cp-types";
import { setDraft } from "../drafts";
import { DeviceBanner } from "../../App";
import { UpdateButton } from "../../components/Updates";
import updatesUi from "../../components/Updates.tsx?raw";
import mainSource from "../../main.tsx?raw";
import { guardLeave, useLeaveGuard } from "../../ui";
import { createHarness, reply, type FakeDevice } from "./harness";

// 服务端渲染不执行 effect；需要时同步执行，用来登记真实的离开提示
const effects: { run: boolean; cleanup: (() => void)[] } = { run: false, cleanup: [] };
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useSyncExternalStore: (sub: () => () => void, get: () => unknown) => actual.useSyncExternalStore(sub, get, get),
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      if (!effects.run) return actual.useEffect(fn, deps);
      const off = fn();
      if (off) effects.cleanup.push(off);
    },
  };
});

const OLD = "a".repeat(40), NEW = "b".repeat(40), NEXT = "c".repeat(40);
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const never = () => new Promise<Response>(() => {});
const conflict = (code: string, data: object) => reply({ detail: code, code, data }, 409);

let h: ReturnType<typeof createHarness>;
let foreground: () => void;
beforeEach(() => { h = createHarness(); });
afterEach(() => {
  resetUpdatesForTest();
  h.stop();
});
const start = (extra: Partial<Platform> = {}) => h.start({ onForeground: (cb) => { foreground = cb; return () => {}; }, ...extra });

/** 一台支持 update_v1 的假后端，默认落后一个版本且可一键更新 */
function backend(key: string, extra: Partial<UpdateSnapshot> = {}, scopes = ["read", "operate"]) {
  const state: UpdateSnapshot = {
    current: { version: "0.3.0", commit: OLD, dirty: false, epoch: `${key}-1` }, disk_commit: OLD,
    latest: { version: "0.4.0", commit: NEW, behind: 2, changes: [{ commit: NEW, subject: "改动" }] },
    desktop_release: null, checked_at: 1, checking: false, check_error: null,
    apply: { mode: "systemd", ready: true, blockers: [], command: null, service_name: "pca.service", web_notice: null },
    job: null, ...extra,
  };
  const applies: UpdateApplyRequest[] = [];
  let clock = 100;
  const makeJob = (body: UpdateApplyRequest): UpdateJob => ({
    id: `${key}-job-${applies.length}`, request_id: body.request_id, from_commit: body.expected_current, from_version: state.current.version,
    target_commit: body.target, target_version: "0.4.0", phase: "preparing", error: null, error_code: null, web_notice: null,
    started_at: ++clock, updated_at: clock, finished_at: null,
  });
  const accept = (body: UpdateApplyRequest) => reply({ job: state.job = makeJob(body) }, 202);
  const self = {
    key, state, applies, makeJob, accept,
    onApply: accept as (body: UpdateApplyRequest) => Response | Promise<Response>,
    device: h.add(key, { caps: ["update_v1"] }),
    phase(phase: UpdatePhase, error: string | null = null) {
      state.job = { ...state.job!, phase, error, updated_at: ++clock };
    },
    /** 以新的进程标识运行指定提交 */
    runs(commit: string) {
      state.current = { ...state.current, commit, version: commit === OLD ? "0.3.0" : "0.4.0", epoch: `${key}-${++clock}` };
      state.disk_commit = commit;
    },
    down() {
      self.device.down = true;
      h.drop(key);
    },
    up() { self.device.down = false; },
    succeed() {
      self.runs(NEW);
      self.phase("succeeded");
    },
  };
  Object.assign(self.device.routes, {
    "GET /api/auth/session": () => reply({ session_id: key, scopes }),
    "GET /api/update": () => reply(state),
    "POST /api/update/check": () => reply(state),
    "POST /api/update/apply": (init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as UpdateApplyRequest;
      applies.push(body);
      return self.onApply(body);
    },
  } satisfies FakeDevice["routes"]);
  return self;
}
async function boot() {
  await h.boot();
  startUpdates();
  await settle();
}
/** 只在账号目录里、没有直连地址的设备：经本机 /api/peers 连接 */
async function bootProxied(...ids: string[]) {
  startDevices();
  await settle();
  startUpdates();
  mergeDirectory(ids.map((device_id): CloudDevice => ({
    device_id, public_key: device_id, endpoint_fp: device_id, kind: "device", name: device_id, platform: "linux", capabilities: [], route_hints: [], online: true, last_seen_at: 0,
  })));
  await settle();
}
const rows = () => Object.values(getUpdatesView().groups).flat();
const row = (key: string): DeviceUpdateRow => rows().find((r) => r.key === key)!;
const states = () => Object.fromEntries(rows().map((r) => [r.key, r.state]));
const polls = (key: string) => h.count("/api/update", key);

describe("checking", () => {
  it("reads each supported device once on start, again on reconnect and when the app returns to the foreground", async () => {
    start();
    const local = backend("local"), b = backend("b");
    await boot();
    expect([polls("local"), polls("b")]).toEqual([1, 1]);
    expect(h.count("/api/update/check")).toBe(0);
    expect(getUpdatesView()).toMatchObject({ icon: "available", available: 2, applicable: 2 });
    b.down();
    expect(row("b")).toMatchObject({ state: "offline", group: "unchecked", action: "reconnect" });
    b.up();
    await settle(2000);
    expect(polls("b")).toBe(2);
    foreground();
    foreground();
    await settle();
    // 距启动不足 5 秒的重复事件合并
    expect(polls("local")).toBe(1);
    await settle(5000);
    foreground();
    foreground();
    await settle();
    expect([polls("local"), polls("b")]).toEqual([2, 3]);
    expect(local.applies).toEqual([]);
  });
  it("keeps at most four checks in flight and lets one silent device time out on its own", async () => {
    start();
    backend("local");
    let open = 0, peak = 0;
    const gates: (() => void)[] = [];
    for (const key of ["b", "c", "d", "e", "f", "g"]) {
      const device = backend(key);
      device.device.routes["POST /api/update/check"] = async () => {
        peak = Math.max(peak, ++open);
        await new Promise<void>((resolve) => gates.push(resolve));
        open--;
        return reply(device.state);
      };
    }
    await boot();
    const done = checkUpdates();
    expect(getUpdatesView().icon).toBe("checking");
    for (let i = 0; i < 8; i++) {
      await settle();
      gates.splice(0).forEach((release) => release());
    }
    await done;
    expect(peak).toBe(4);

    h.devices.get("b")!.routes["POST /api/update/check"] = never;
    const second = checkUpdates();
    await settle();
    gates.splice(0).forEach((release) => release());
    await settle();
    gates.splice(0).forEach((release) => release());
    await settle(65_000);
    await second;
    expect(row("b")).toMatchObject({ state: "unchecked", group: "unchecked", reasons: ["设备无响应"] });
    expect(row("g").state).toBe("available");
  });
  it("checks remotely only with operate permission and never offers an update to read-only devices", async () => {
    start();
    backend("local");
    const b = backend("b", {}, ["read"]);
    await boot();
    await checkUpdates();
    expect([h.count("/api/update/check", "local"), h.count("/api/update/check", "b")]).toEqual([1, 0]);
    expect(polls("b")).toBe(2);
    expect(row("b")).toMatchObject({ group: "manual", readOnly: true, action: null, command: null });
    expect(getUpdatesView()).toMatchObject({ available: 1, applicable: 1 });
    await updateAll();
    await updateDevice("b");
    expect(b.applies).toEqual([]);
  });
  it("hides the unreliable version of older backends and never mistakes a connecting device for one", async () => {
    start();
    backend("local", { latest: null });
    const old = h.add("b", { routes: { "GET /api/env/info": () => reply({ device_id: "b", name: "B", public_key: "", version: "0.1.0", epoch: "e", capabilities: [] }) } });
    h.add("c", { caps: ["update_v1"], routes: { "GET /api/env/info": never } });
    await boot();
    expect(row("b")).toMatchObject({ state: "legacy", group: "manual", from: null, to: null });
    expect(JSON.stringify(getUpdatesView())).not.toContain("0.1.0");
    expect(polls("b")).toBe(0);
    expect(row("c")).toMatchObject({ state: "connecting", group: "unchecked" });
    old.down = true;
    h.drop("b");
    expect(row("b").state).toBe("offline");
  });
  it("never shows a stale up-to-date result for offline or failing devices", async () => {
    start();
    const latest = { version: "0.3.0", commit: OLD, behind: 0, changes: [] };
    backend("local", { latest });
    const b = backend("b", { latest });
    await boot();
    expect(row("b").state).toBe("current");
    expect(getUpdatesView()).toMatchObject({ icon: "idle", allCurrent: true });
    b.down();
    expect(row("b").state).toBe("offline");
    expect(getUpdatesView().allCurrent).toBe(false);
    b.state.check_error = { code: "REMOTE_AUTH", message: "x" };
    b.up();
    await settle(2000);
    expect(row("b")).toMatchObject({ state: "unchecked", reasons: ["远程仓库认证失败"] });
  });
  it("follows a background check and ignores a cached count once the commit matches", async () => {
    start();
    backend("local", { latest: { version: "0.3.0", commit: OLD, behind: 5, changes: [] } });
    const b = backend("b", { latest: null, checked_at: null, checking: true });
    await boot();
    expect(row("local").state).toBe("current");
    expect(row("b").state).toBe("checking");
    Object.assign(b.state, { checking: false, checked_at: 2, latest: { version: "0.3.0", commit: NEW, behind: 1, changes: [] } });
    await settle(2000);
    expect(row("b")).toMatchObject({ state: "available", action: "update", from: "0.3.0 (aaaaaaa)", to: "0.3.0 (bbbbbbb)" });
  });
  it("separates restart, blocked and manual devices with their reasons and command", async () => {
    start();
    backend("local", { disk_commit: NEW });
    const apply = { mode: "manual" as const, ready: false, blockers: [{ code: "UNMANAGED" as const, message: "需要手动重启服务" }], command: "git merge", service_name: null, web_notice: null };
    const b = backend("b", { apply });
    await boot();
    expect(row("local").action).toBe("restart");
    expect(row("b")).toMatchObject({ group: "manual", action: null, reasons: ["需要手动重启服务"], command: "git merge" });
    await updateAll();
    expect(b.applies).toEqual([]);
  });
  it("checks straight from an idle entry, says so when everything is current, and otherwise opens the dialog without updating", async () => {
    start();
    const local = backend("local", { latest: { version: "0.3.0", commit: OLD, behind: 0, changes: [] } });
    await boot();
    const open = vi.fn(), upToDate = vi.fn();
    await triggerUpdates(open, upToDate);
    expect([h.count("/api/update/check"), upToDate.mock.calls.length, open.mock.calls.length]).toEqual([1, 1, 0]);
    local.state.latest = { version: "0.4.0", commit: NEW, behind: 1, changes: [] };
    await triggerUpdates(open, upToDate);
    expect([upToDate.mock.calls.length, open.mock.calls.length]).toEqual([1, 1]);
    await triggerUpdates(open, upToDate);
    expect([h.count("/api/update/check"), open.mock.calls.length]).toEqual([2, 2]);
    expect(local.applies).toEqual([]);
  });
});

describe("parallel updates", () => {
  it("updates three devices at once; one refusal does not stop the others", async () => {
    start();
    const all = [backend("local"), backend("b"), backend("c")];
    const [local, b, c] = all;
    b.onApply = () => conflict("UPDATE_BLOCKED", { blockers: [{ code: "LOW_DISK", message: "磁盘空间不足" }] });
    await boot();
    await updateAll();
    expect(all.map((d) => d.applies.length)).toEqual([1, 1, 1]);
    expect(new Set(all.map((d) => d.applies[0].request_id)).size).toBe(3);
    expect(c.applies[0]).toMatchObject({ expected_current: OLD, target: NEW });
    expect(row("b")).toMatchObject({ state: "failed", reasons: ["磁盘空间不足"], action: "retry" });
    local.succeed();
    c.succeed();
    await settle(3000);
    expect(states()).toEqual({ local: "succeeded", b: "failed", c: "succeeded" });
    expect(getUpdatesView()).toMatchObject({ icon: "failed", updating: false, total: 3, succeeded: 2, failed: 1, finished: 3 });
  });
  it("keeps going when one device rolls back and another stops responding", async () => {
    start();
    const local = backend("local"), b = backend("b"), c = backend("c");
    await boot();
    await updateAll();
    b.phase("rolled_back", "健康检查失败");
    c.device.routes["GET /api/update"] = never;
    local.succeed();
    await settle(4000);
    expect(states()).toMatchObject({ local: "succeeded", b: "rolled_back", c: "preparing" });
    expect(getUpdatesView()).toMatchObject({ icon: "updating", succeeded: 1, failed: 1, total: 3, submitting: false });
    await settle(180_000);
    expect(row("c").state).toBe("lost");
    c.device.routes["GET /api/update"] = () => reply(c.state);
    c.succeed();
    c.down();
    c.up();
    await settle(2000);
    expect(row("c").state).toBe("succeeded");
  });
  it("submits the local backend after remote results, but waits no longer than ten seconds", async () => {
    start();
    const local = backend("local"), b = backend("b"), c = backend("c");
    b.onApply = never;
    await boot();
    const done = updateAll();
    await settle();
    expect([b.applies.length, c.applies.length, local.applies.length]).toEqual([1, 1, 0]);
    expect(states()).toMatchObject({ local: "queued", b: "submitting", c: "preparing" });
    await settle(9_900);
    expect(local.applies).toHaveLength(0);
    await settle(200);
    expect(local.applies).toHaveLength(1);
    expect(getUpdatesView().submitting).toBe(true);
    await settle(20_000);
    await done;
    expect(row("b").state).toBe("unconfirmed");
    expect(getUpdatesView()).toMatchObject({ submitting: false, updating: true });
  });
  it("submits the local backend right away once every remote answered", async () => {
    start();
    const local = backend("local");
    let answer = () => {};
    const b = backend("b");
    b.onApply = (body) => new Promise((resolve) => { answer = () => resolve(b.accept(body)); });
    await boot();
    void updateDevice("b");
    // 分开点击也要等远端先有结果
    void updateDevice("local");
    await settle(1000);
    expect(local.applies).toHaveLength(0);
    answer();
    await settle();
    expect(local.applies).toHaveLength(1);
  });
  it("waits for proxied devices while the local backend restarts and starts their timeout afterwards", async () => {
    start();
    const local = backend("local"), b = backend("b"), c = backend("c");
    await bootProxied("b", "c");
    expect(getConn("b")).toMatchObject({ isProxyRoute: true, status: { phase: "online" } });
    expect(getConn("local")!.isProxyRoute).toBe(false);
    await updateAll();
    expect([b.applies.length, c.applies.length, local.applies.length]).toEqual([1, 1, 1]);
    local.phase("switching");
    await settle(2000);
    local.down();
    h.drop("b");
    h.drop("c");
    await settle(170_000);
    expect(states()).toEqual({ local: "reconnecting", b: "reconnecting", c: "reconnecting" });
    expect(isDeviceUpdating("b")).toBe(true);
    // 远端在此期间各自完成；本机恢复后读到真实结果
    b.succeed();
    c.runs(OLD);
    c.phase("rolled_back", "健康检查失败");
    local.succeed();
    local.up();
    await settle(8000);
    expect(states()).toEqual({ local: "succeeded", b: "succeeded", c: "rolled_back" });
  });
  it("does not time out proxied devices before the local backend is back", async () => {
    start();
    const local = backend("local"), b = backend("b");
    await bootProxied("b");
    await updateAll();
    local.phase("switching");
    local.down();
    h.drop("b");
    b.device.down = true;
    await settle(200_000);
    expect(states()).toEqual({ local: "lost", b: "reconnecting" });
    local.succeed();
    local.up();
    await settle(35_000);
    expect(states()).toEqual({ local: "succeeded", b: "reconnecting" });
    await settle(140_000);
    expect(row("b").state).toBe("reconnecting");
    await settle(40_000);
    expect(row("b")).toMatchObject({ state: "lost", action: "reconnect" });
  });
  it("retries a lost connection only while offline, every three seconds", async () => {
    start();
    backend("local");
    const b = backend("b");
    await boot();
    await updateDevice("b");
    const conn = getConn("b")!;
    const phases: string[] = [];
    const times: number[] = [];
    const connect = conn as unknown as { connect(): Promise<void> };
    const original = connect.connect.bind(conn);
    connect.connect = () => {
      phases.push(conn.status.phase);
      times.push(Date.now());
      return original();
    };
    b.down();
    await settle(30_000);
    expect(phases.length).toBeGreaterThan(8);
    expect(new Set(phases)).toEqual(new Set(["offline"]));
    // 连接请求一直没有结果时保持「连接中」，不能被打断
    b.up();
    b.device.routes["GET /api/env/info"] = never;
    await settle(3000);
    expect(conn.status.phase).toBe("connecting");
    const before = phases.length;
    await settle(4000);
    expect(phases.length).toBe(before);
  });
  it("marks success only when matched job succeeded on the target commit with a new process epoch", async () => {
    start();
    const local = backend("local"), b = backend("b"), c = backend("c"), d = backend("d"), e = backend("e");
    await boot();
    await updateAll();
    // 已跑在新版本上，但仍在稳定期，可能回滚
    local.runs(NEW);
    local.phase("switching");
    // 任务声称成功但未切到目标提交
    b.phase("succeeded");
    // 任务声称成功且切到目标提交，但 epoch 未变化（未重启到新进程）
    c.state.current = { ...c.state.current, commit: NEW, version: "0.4.0" };
    c.state.disk_commit = NEW;
    c.phase("succeeded");
    // 已跑在新版本且 epoch 变化，但设备丢失了对应任务记录
    d.runs(NEW);
    d.state.job = null;
    // 只有在匹配任务为 succeeded、提交为目标、且 epoch 已变化时才判成功
    e.succeed();
    await settle(3000);
    expect(states()).toEqual({ local: "switching", b: "failed", c: "failed", d: "preparing", e: "succeeded" });
    expect(row("c").reasons).toEqual(["服务未重启到新进程"]);
    // 即使已经跑在目标提交且 epoch 变化，interrupted 也不得显示成功
    local.phase("interrupted", "更新进程已退出");
    await settle(3000);
    expect(row("local").state).toBe("interrupted");
    // 之后手动换到别的版本，不改变这次的结果
    e.runs(NEXT);
    await checkUpdates();
    expect(row("e").state).toBe("succeeded");
  });
});

describe("recovery and conflicts", () => {
  it("restores real progress after the page is closed and reopened", async () => {
    start();
    const local = backend("local"), b = backend("b"), c = backend("c");
    await boot();
    await updateAll();
    expect(getUpdatesView().submitting).toBe(false);
    b.succeed();
    await settle(3000);
    resetUpdatesForTest();
    c.phase("draining");
    startUpdates();
    await settle();
    expect(states()).toEqual({ local: "preparing", b: "succeeded", c: "draining" });
    expect(getUpdatesView()).toMatchObject({ icon: "updating", total: 3, succeeded: 1 });
    local.succeed();
    c.phase("failed", "构建失败");
    await settle(3000);
    expect(getUpdatesView()).toMatchObject({ succeeded: 2, failed: 1, updating: false });
    expect([local, b, c].map((d) => d.applies.length)).toEqual([1, 1, 1]);
  });
  it("keeps a finished result after reopening even when the device is offline by then", async () => {
    start();
    const local = backend("local"), b = backend("b");
    await boot();
    await updateAll();
    local.succeed();
    b.succeed();
    await settle(3000);
    resetUpdatesForTest();
    b.down();
    startUpdates();
    await settle(200_000);
    expect(states()).toEqual({ local: "succeeded", b: "succeeded" });
    expect(getUpdatesView()).toMatchObject({ icon: "idle", total: 2, succeeded: 2 });
    acknowledgeUpdates();
    expect(row("b").state).toBe("offline");
  });
  it("stops waiting when the device lost the job record", async () => {
    start();
    const local = backend("local");
    await boot();
    await updateAll();
    local.state.job = null;
    await settle(110_000);
    expect(row("local").state).toBe("preparing");
    await settle(15_000);
    for (let i = 0; i < 2; i++) {
      expect(row("local")).toMatchObject({ state: "failed", action: "retry", reasons: ["设备上没有这次更新的记录"] });
      foreground();
      await settle(3000);
    }
  });
  it("recovers from the job alone when nothing was stored, without reviving old successes", async () => {
    start();
    const local = backend("local"), b = backend("b");
    local.state.job = local.makeJob({ request_id: "elsewhere", expected_current: OLD, target: NEW });
    b.state.job = { ...b.makeJob({ request_id: "old", expected_current: OLD, target: NEW }), phase: "succeeded" };
    b.runs(NEW);
    await boot();
    expect(states()).toEqual({ local: "preparing", b: "current" });
    await updateDevice("local");
    expect(local.applies).toEqual([]);
    local.succeed();
    await settle(3000);
    expect(row("local").state).toBe("succeeded");
  });
  it("submits once for repeated clicks and takes over a job started by another client", async () => {
    start();
    const local = backend("local"), b = backend("b");
    b.onApply = () => conflict("UPDATE_RUNNING", { job: b.state.job = { ...b.makeJob({ request_id: "other", expected_current: OLD, target: NEW }), phase: "draining" } });
    await boot();
    void updateAll();
    void updateAll();
    void updateDevice("b");
    await settle();
    expect([local.applies.length, b.applies.length]).toEqual([1, 1]);
    expect(row("b").state).toBe("draining");
    b.succeed();
    await settle(3000);
    expect(row("b").state).toBe("succeeded");
    expect(b.applies).toHaveLength(1);
  });
  it("never resends an unconfirmed submission and settles it from the job", async () => {
    start();
    backend("local");
    const b = backend("b"), c = backend("c"), d = backend("d");
    b.onApply = (body) => {
      b.accept(body);
      return new Response("{}", { status: 502, headers: { "X-PCA-Unconfirmed-Mutation": "1" } });
    };
    c.onApply = () => { throw new Error("connection reset"); };
    d.onApply = () => reply({ detail: "Peer unavailable" }, 503);
    await boot();
    for (const device of [b, c, d]) device.device.routes["GET /api/update"] = never;
    await Promise.all(["b", "c", "d"].map(updateDevice));
    expect(states()).toMatchObject({ b: "unconfirmed", c: "unconfirmed", d: "unconfirmed" });
    expect(row("b").action).toBeNull();
    await updateAll();
    for (const device of [b, c, d]) device.device.routes["GET /api/update"] = () => reply(device.state);
    await settle(15_000);
    expect(states()).toMatchObject({ b: "preparing", c: "unconfirmed", d: "unconfirmed" });
    await settle(125_000);
    expect(row("c")).toMatchObject({ state: "failed", action: "retry", reasons: ["设备上没有这次更新的记录"] });
    expect([b, c, d].map((x) => x.applies.length)).toEqual([1, 1, 1]);
  });
  it("accepts a late answer after the submission timed out", async () => {
    start();
    backend("local");
    const b = backend("b");
    let answer = () => {};
    b.onApply = (body) => new Promise((resolve) => { answer = () => resolve(b.accept(body)); });
    await boot();
    void updateDevice("b");
    await settle(30_000);
    expect(row("b").state).toBe("unconfirmed");
    answer();
    await settle();
    expect(row("b").state).toBe("preparing");
  });
  it.each(["TARGET_MOVED", "CURRENT_CHANGED"])("refreshes and asks again on %s", async (code) => {
    start();
    backend("local");
    const b = backend("b");
    b.onApply = () => {
      b.state.latest = { version: "0.5.0", commit: NEXT, behind: 3, changes: [] };
      return conflict(code, { snapshot: b.state });
    };
    await boot();
    const before = polls("b");
    await updateDevice("b");
    await settle();
    expect(polls("b")).toBe(before + 1);
    expect(row("b")).toMatchObject({ state: "reconfirm", action: "update", to: "0.5.0" });
    expect(b.applies).toHaveLength(1);
    b.onApply = b.accept;
    await updateDevice("b");
    expect(b.applies[1]).toMatchObject({ target: NEXT });
    expect(b.applies[1].request_id).not.toBe(b.applies[0].request_id);
  });
  it("drops a device that turned out to be current", async () => {
    start();
    backend("local");
    const b = backend("b");
    b.onApply = () => {
      b.runs(NEW);
      return conflict("ALREADY_CURRENT", { snapshot: b.state });
    };
    await boot();
    await updateDevice("b");
    await settle();
    expect(row("b").state).toBe("current");
    expect(getUpdatesView().total).toBe(0);
  });
  it("retries one device with a fresh check and a second confirmation, leaving the others alone", async () => {
    start();
    const local = backend("local"), b = backend("b");
    await boot();
    await updateAll();
    local.succeed();
    b.phase("rolled_back", "健康检查失败");
    await settle(3000);
    expect(row("b")).toMatchObject({ state: "rolled_back", action: "retry", reasons: ["健康检查失败"] });
    // 失败的设备不进入「全部更新」
    expect(getUpdatesView().applicable).toBe(0);
    await updateAll();
    const checks = h.count("/api/update/check", "local");
    await retryUpdate("b");
    expect(h.count("/api/update/check", "b")).toBe(1);
    expect(h.count("/api/update/check", "local")).toBe(checks);
    expect(b.applies).toHaveLength(1);
    expect(states()).toEqual({ local: "succeeded", b: "available" });
    await updateDevice("b");
    expect([local.applies.length, b.applies.length]).toEqual([1, 2]);
    expect(b.applies[1].request_id).not.toBe(b.applies[0].request_id);
    b.succeed();
    await settle(3000);
    expect(getUpdatesView()).toMatchObject({ total: 2, succeeded: 2, failed: 0 });
  });
  it("keeps the failure when the check before a retry fails", async () => {
    start();
    backend("local");
    const b = backend("b");
    b.onApply = () => reply({ detail: "拒绝" }, 403);
    await boot();
    await updateDevice("b");
    b.device.routes["POST /api/update/check"] = () => reply({ detail: "检查出错" }, 500);
    await retryUpdate("b");
    expect(row("b")).toMatchObject({ state: "failed", reasons: ["拒绝", "检查出错"], action: "retry" });
  });
});

describe("reminders", () => {
  it("clears ordinary failures once viewed, also after reopening", async () => {
    start();
    const local = backend("local");
    await boot();
    await updateAll();
    local.phase("failed", "构建失败");
    await settle(3000);
    expect(getUpdatesView().icon).toBe("failed");
    acknowledgeUpdates();
    expect(getUpdatesView()).toMatchObject({ icon: "available", available: 1, total: 0 });
    resetUpdatesForTest();
    startUpdates();
    await settle();
    expect(getUpdatesView().icon).toBe("available");
    expect(row("local")).toMatchObject({ state: "failed", action: "retry" });
    // 有了更新的版本后，旧失败不再挡住更新
    local.state.latest = { version: "0.5.0", commit: NEXT, behind: 3, changes: [] };
    await checkUpdates();
    expect(row("local")).toMatchObject({ state: "available", to: "0.5.0" });
  });
  it("keeps the round's totals when a failure is viewed before the others finish", async () => {
    start();
    const local = backend("local"), b = backend("b");
    await boot();
    await updateAll();
    b.phase("failed", "构建失败");
    await settle(3000);
    acknowledgeUpdates();
    expect(getUpdatesView()).toMatchObject({ total: 2, failed: 1, updating: true });
    local.succeed();
    await settle(3000);
    expect(getUpdatesView()).toMatchObject({ total: 2, failed: 1, succeeded: 1, finished: 2, icon: "available" });
  });
  it("keeps a failed rollback until it has been handled, with the job id and no retry", async () => {
    start();
    const local = backend("local");
    await boot();
    await updateAll();
    local.phase("rollback_failed", "需要处理");
    await settle(3000);
    const jobId = local.state.job!.id;
    for (let i = 0; i < 2; i++) {
      expect(row("local")).toMatchObject({ state: "rollback_failed", action: null, jobId });
      acknowledgeUpdates();
      expect(getUpdatesView().icon).toBe("failed");
      resetUpdatesForTest();
      startUpdates();
      await settle();
    }
    await retryUpdate("local");
    await updateAll();
    expect(local.applies).toHaveLength(1);
    // 仅仅重启过，或停在失败的目标版本上，都不算处理完
    local.runs(NEW);
    await checkUpdates();
    expect(getUpdatesView().icon).toBe("failed");
    local.runs(NEXT);
    local.state.latest = { version: "0.4.0", commit: NEXT, behind: 0, changes: [] };
    await checkUpdates();
    expect(row("local").state).toBe("current");
    expect(getUpdatesView().icon).toBe("idle");
  });
  it("clears a failed rollback when the backend clears its record", async () => {
    start();
    const local = backend("local");
    await boot();
    await updateAll();
    local.phase("rollback_failed");
    await settle(3000);
    local.state.job = null;
    await checkUpdates();
    expect(row("local")).toMatchObject({ state: "available", action: "update" });
  });
  it("replaces the offline banner while a device restarts for an update", async () => {
    start();
    const local = backend("local");
    await boot();
    const banner = () => renderToStaticMarkup(createElement(DeviceBanner, { route: parseHash("#/inbox") }));
    const button = () => renderToStaticMarkup(createElement(UpdateButton, { collapsed: false, onOpen: () => {} }));
    expect(button()).toContain('aria-label="1 项可更新"');
    expect(button()).toContain('data-update-dot="update"');
    // 只要还有设备未更新，查看过更新弹窗后右上角红点仍持续亮起
    acknowledgeUpdates();
    expect(button()).toContain('data-update-dot="update"');
    local.down();
    expect(isDeviceUpdating("local")).toBe(false);
    expect(banner()).toContain("无法连接后端");
    local.up();
    await settle(2000);
    await updateAll();
    expect(button()).toContain('aria-label="正在更新，已结束 0/1"');
    expect(banner()).toBe("");
    local.down();
    expect(banner()).toContain("正在更新，等待重新连接");
    expect(banner()).not.toContain("danger");
    await settle(185_000);
    expect(row("local")).toMatchObject({ state: "lost", action: "reconnect" });
    expect(isDeviceUpdating("local")).toBe(false);
    expect(banner()).toContain("无法连接后端");
    expect(button()).toContain('aria-label="更新失败，查看详情"');
  });
});

describe("web build and desktop app", () => {
  const CURRENT = { latest: { version: "0.3.0", commit: OLD, behind: 0, changes: [] } };
  const info = (buildId: string) => ({ buildId, version: "0.3.0", commit: null, dirty: false });

  it("detects a new web build and reloads only after unsaved changes are cleared", async () => {
    const reload = vi.fn();
    const fetchBuildInfo = vi.fn(async () => info("one") as ReturnType<typeof info> | null);
    start({ buildId: "one", fetchBuildInfo, reload });
    backend("local", CURRENT);
    await boot();
    expect(getUpdatesView()).toMatchObject({ web: "current", icon: "idle", allCurrent: true });
    fetchBuildInfo.mockResolvedValue(null);
    await checkUpdates();
    expect(getUpdatesView()).toMatchObject({ web: "unknown", allCurrent: false });
    fetchBuildInfo.mockResolvedValue(info("two"));
    await checkUpdates();
    expect(getUpdatesView()).toMatchObject({ web: "available", icon: "available", available: 1, applicable: 0 });
    fetchBuildInfo.mockResolvedValue(null);
    await checkUpdates();
    expect(getUpdatesView().web).toBe("available");
    // vite:preloadError 使用 fresh 探测：断网或 401 时必须返回 unknown，不得沿用缓存的 available 触发刷新循环
    expect(await checkWebBuild(true)).toBe("unknown");
    expect(mainSource).toContain("checkWebBuild(true)");

    vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
    effects.run = true;
    renderToStaticMarkup(createElement(() => { useLeaveGuard(true, () => {}); return null; }));
    effects.run = false;
    reloadWeb(guardLeave);
    expect(reload).not.toHaveBeenCalled();
    effects.cleanup.splice(0).forEach((off) => off());
    reloadWeb(guardLeave);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(updatesUi).toContain("reloadWeb(guardLeave)");
  });
  it("knows about unsent replies, which the leave guard does not cover", async () => {
    start();
    backend("local", CURRENT);
    await boot();
    expect(hasReplyDrafts()).toBe(false);
    setDraft("local", "c1", "还没发出的回复");
    expect(hasReplyDrafts()).toBe(true);
    setDraft("local", "c1", "");
    expect(updatesUi).toMatch(/if \(hasReplyDrafts\(\)\) setConfirm\(true\)/);
    expect(mainSource).toMatch(/hasUnsaved\(\) \|\| hasReplyDrafts\(\)\) return;\s+try \{\s+if \(sessionStorage\.getItem\(RELOADED_KEY\) === buildId\) return;/);
  });
  it("skips the web build on desktop and compares the installer with the latest release", async () => {
    const fetchBuildInfo = vi.fn(async () => info("two"));
    start({ isDesktop: true, appVersion: "0.9.0", buildId: "one", fetchBuildInfo });
    const release = (version: string, url = "https://github.com/o/r/releases/tag/v" + version) => ({ version, tag: "v" + version, url });
    const local = backend("local", { ...CURRENT, desktop_release: release("0.10.0") });
    await boot();
    expect(fetchBuildInfo).not.toHaveBeenCalled();
    expect(getUpdatesView()).toMatchObject({
      web: "hidden", icon: "available", available: 1, applicable: 0,
      desktop: { state: "available", current: "0.9.0", latest: "0.10.0", url: "https://github.com/o/r/releases/tag/v0.10.0" },
    });
    local.state.desktop_release = release("0.9.0");
    await checkUpdates();
    expect(getUpdatesView()).toMatchObject({ desktop: { state: "current", url: null }, allCurrent: true, unseenDot: null });
    for (const bad of [null, release("latest"), release("0.10.0", "https://example.com/app.dmg"), release("0.10.0", "https://github.com.evil.test/x")]) {
      local.state.desktop_release = bad;
      await checkUpdates();
      expect(getUpdatesView()).toMatchObject({ desktop: { state: "unknown", url: null }, allCurrent: false });
    }
    local.state.desktop_release = release("0.10.0");
    await checkUpdates();
    local.down();
    expect(getUpdatesView().desktop.state).toBe("unknown");
  });
  it("compares versions by semver", () => {
    for (const [a, b, order] of [
      ["0.10.0", "0.9.9", 1], ["v1.0.0", "1.0.0", 0], ["1.0.0-beta.2", "1.0.0-beta.10", -1], ["1.0.0", "1.0.0-rc.1", 1],
      ["1.0.0-alpha", "1.0.0-alpha.1", -1], ["1.0.0-1", "1.0.0-a", -1], ["1.0.0+build", "1.0.0", 0], ["", "1.0.0", null], ["1.0", "1.0.0", null],
    ] as const) expect(compareVersions(a, b), `${a} / ${b}`).toBe(order);
  });
});
