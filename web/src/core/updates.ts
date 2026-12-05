// 多设备更新：检查、并行提交、进度追踪与结果恢复；另含网页构建与桌面安装包的版本检查。
// 进度以各设备 GET /api/update 返回的 job 为准，本地只记录「提交过什么」，关页重开后按 request_id 对账。
import { useSyncExternalStore } from "react";
import { ApiError, errCode, errText, isUnconfirmed, requestIds } from "./api";
import {
  getConn, getConnections, getHostConn, LOCAL_DEVICE_ID, normalizeDeviceKey, retryDevice, subscribeDevices,
  type DeviceConn, type DeviceKey, type DevicePlatform,
} from "./devices";
import { getDraft } from "./drafts";
import { isControlOnly, platform } from "./platform";
import { getConvState } from "./store";
import type { DesktopReleaseInfo, UpdateCheckErrorCode, UpdateCommitChange, UpdateJob, UpdatePhase, UpdateSnapshot } from "./types";

const CAPABILITY = "update_v1";
const STORE_KEY = "updates.v1";
const MAX_CHECKS = 4;
const READ_TIMEOUT = 10_000;
/** 后端检查要访问远程仓库，单步上限 60 秒 */
const CHECK_TIMEOUT = 65_000;
/** 提交等待上限：后端提交前会强制检查一次；超时后标为待确认，迟到的结果仍会采用 */
const APPLY_TIMEOUT = 30_000;
/** 本机重启会打断经本机代理的请求：先等远端提交有结果，但不超过这个时间 */
const HOST_WAIT = 10_000;
const POLL_EVERY = 2_000;
const RETRY_EVERY = 3_000;
const LOST_AFTER = 180_000;
/** 设备在线期间一直查不到对应任务时，判定更新没有生效。须长于后端提交前的最长检查时间 */
const UNMATCHED_AFTER = 120_000;
/** 回到前台会同时触发多个事件，合并为一次 */
const FOREGROUND_GAP = 5_000;
const RESTORE_WITHIN = 3_600_000;

const ACTIVE_PHASES = new Set<UpdatePhase>(["preparing", "draining", "switching"]);
const CHECK_ERRORS: Record<UpdateCheckErrorCode, string> = {
  REMOTE_AUTH: "远程仓库认证失败",
  REMOTE_UNREACHABLE: "无法连接远程仓库",
  CHECK_FAILED: "检查更新失败",
};

// ---------------------------------------------------------------- 状态

/** 一次更新在本客户端的状态；preparing 之后的阶段来自后端 job */
type RunState = "queued" | "submitting" | "unconfirmed" | UpdatePhase | "lost" | "reconfirm";
const ACTIVE = new Set<RunState>(["queued", "submitting", "unconfirmed", "preparing", "draining", "switching"]);
const FAILED = new Set<RunState>(["failed", "rolled_back", "rollback_failed", "interrupted", "lost"]);

interface Run {
  readonly key: DeviceKey;
  readonly deviceId: string | null;
  readonly name: string;
  readonly requestId: string;
  readonly from: string;
  readonly target: string;
  readonly fromVersion: string | null;
  readonly targetVersion: string | null;
  /** 提交时的进程标识；从 job 恢复时未知 */
  readonly baseEpoch: string | null;
  readonly startedAt: number;
  viaHost: boolean;
  state: RunState;
  job: UpdateJob | null;
  error: string | null;
  /** 用户已在弹窗里看过这次失败，入口不再提醒 */
  seen: boolean;
  /** 计入本轮完成数；全部结束并看过后移出 */
  round: boolean;
  /** 连续多久没有读到设备状态 */
  silent: number;
  /** 最近一次读取里有对应的任务 */
  matched: boolean;
  /** 设备在线但没有对应任务的累计时间 */
  unmatched: number;
  polledAt: number;
  retriedAt: number;
}
type SavedRun = Pick<Run, "key" | "deviceId" | "name" | "requestId" | "from" | "target" | "fromVersion" | "targetVersion" | "baseEpoch" | "startedAt" | "viaHost">
  // 只有已结束的更新才保存结果；进行中的重开后一律重新对账
  & { result?: Pick<Run, "state" | "job" | "error"> };

interface Slot {
  snapshot: UpdateSnapshot | null;
  error: string | null;
  /** 结果所属的连接代次：断线重连后旧结果作废 */
  generation: number;
  /** 已读取过的连接代次 */
  attempted: number;
  /** 提交结果到达后递增，丢弃在此之前发出的读取 */
  revision: number;
  task: Promise<boolean> | null;
  manual: boolean;
}
/** 已处理过的失败任务：seen 不再提醒，dismissed 不再显示（用户已点重试） */
interface Mark { job: string; dismissed: boolean }

export type WebBuildState = "hidden" | "unknown" | "current" | "available";

const runs = new Map<DeviceKey, Run>();
const slots = new Map<DeviceKey, Slot>();
const inflight = new Set<Promise<void>>();
let marks: Record<string, Mark> = {};
let seenAvailableSig = "";
let web: "unknown" | "current" | "available" = "unknown";
let webTask: Promise<WebBuildState> | null = null;
let checkingAll: Promise<void> | null = null;
let loaded = false;
let stop: (() => void) | null = null;
let ticker: ReturnType<typeof setInterval> | undefined;
let lastTick = 0;
let hostGeneration = -1;

let revision = 0;
let view: UpdatesView | undefined;
const listeners = new Set<() => void>();
function changed() {
  revision++;
  view = undefined;
  listeners.forEach((fn) => fn());
}
export function subscribeUpdates(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const supported = (conn: DeviceConn) => !!conn.info?.capabilities?.includes(CAPABILITY);
const isOnline = (conn: DeviceConn) => conn.enabled && conn.status.phase === "online";
const isRunning = (run: Run | undefined): run is Run => !!run && ACTIVE.has(run.state);
function slotOf(key: DeviceKey): Slot {
  let slot = slots.get(key);
  if (!slot) slots.set(key, slot = { snapshot: null, error: null, generation: -1, attempted: -1, revision: 0, task: null, manual: false });
  return slot;
}

function load() {
  if (loaded) return;
  loaded = true;
  try {
    const saved = JSON.parse(platform().storage.get(STORE_KEY) ?? "{}") as {
      runs?: SavedRun[];
      marks?: Record<string, Mark>;
      seenAvailableSig?: string;
    };
    marks = saved.marks ?? {};
    seenAvailableSig = typeof saved.seenAvailableSig === "string" ? saved.seenAvailableSig : "";
    for (const item of saved.runs ?? []) {
      if (runs.has(item.key) || !(Date.now() - item.startedAt < RESTORE_WITHIN)) continue;
      const { result, ...base } = item;
      runs.set(item.key, Object.assign(createRun(base, "unconfirmed"), result));
    }
  } catch {
    /* 内容损坏时只按各设备的 job 恢复 */
  }
}
function save() {
  // 只保存可能已送达的提交；未看过的结果也保留，重开后仍能看到完整的完成数
  const pending: SavedRun[] = [...runs.values()]
    .filter((run) => run.round && (run.job || (isRunning(run) && run.state !== "queued")))
    .map((run) => {
      const { key, deviceId, name, requestId, from, target, fromVersion, targetVersion, baseEpoch, startedAt, viaHost, state, job, error } = run;
      return { key, deviceId, name, requestId, from, target, fromVersion, targetVersion, baseEpoch, startedAt, viaHost, ...(!isRunning(run) && { result: { state, job, error } }) };
    });
  try {
    if (pending.length || Object.keys(marks).length || seenAvailableSig) {
      platform().storage.set(
        STORE_KEY,
        JSON.stringify({ runs: pending, marks, ...(seenAvailableSig ? { seenAvailableSig } : {}) }),
      );
    } else {
      platform().storage.remove(STORE_KEY);
    }
  } catch {
    /* 存储不可用 */
  }
}

function createRun(base: SavedRun, state: RunState, job: UpdateJob | null = null): Run {
  return { ...base, state, job, error: null, seen: false, round: true, silent: 0, matched: !!job, unmatched: 0, polledAt: 0, retriedAt: 0 };
}
/** 接管设备上已有的任务：其他客户端发起的，或重开页面后从 job 恢复的 */
function trackJob(conn: DeviceConn, job: UpdateJob, snapshot?: UpdateSnapshot): Run {
  const previous = runs.get(conn.key);
  const run = createRun({
    key: conn.key, deviceId: conn.info?.device_id ?? null, name: conn.name, requestId: job.request_id,
    from: job.from_commit, target: job.target_commit, fromVersion: job.from_version, targetVersion: job.target_version,
    baseEpoch: snapshot ? (snapshot.current.commit === job.from_commit ? snapshot.current.epoch : null)
      : previous?.from === job.from_commit ? previous.baseEpoch : null,
    startedAt: Date.now(), viaHost: conn.isProxyRoute,
  }, job.phase, job);
  run.seen = !ACTIVE_PHASES.has(job.phase) && marks[conn.key]?.job === job.id;
  run.round = !run.seen;
  runs.set(conn.key, run);
  return run;
}

// ---------------------------------------------------------------- 读取与对账

/** 超时后同时取消底层请求；底层不响应取消时也按时返回 */
function withTimeout<T>(request: (signal?: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const ctl = typeof AbortController !== "undefined" ? new AbortController() : undefined;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ApiError(0, "设备无响应"));
      ctl?.abort();
    }, ms);
    request(ctl?.signal).then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function createLimiter(max: number) {
  let used = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (used >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else used++;
    try {
      return await task();
    } finally {
      // 有排队时直接移交名额
      const next = waiting.shift();
      if (next) next();
      else used--;
    }
  };
}
let limited = createLimiter(MAX_CHECKS);

/** 读取一台设备；返回是否取得了仍然有效的结果 */
async function read(key: DeviceKey, slot: Slot, manual: boolean): Promise<boolean> {
  const conn = getConn(key);
  if (!conn || !isOnline(conn) || !supported(conn)) return false;
  const { generation } = conn;
  const startedRevision = slot.revision;
  slot.attempted = generation;
  let snapshot: UpdateSnapshot | null = null;
  let error = "";
  try {
    // 只读设备不能触发远程检查；更新进行中只读进度
    snapshot = manual && conn.canOperate && !isRunning(runs.get(key))
      ? await withTimeout((signal) => conn.client.checkUpdate(signal), CHECK_TIMEOUT)
      : await withTimeout((signal) => conn.client.updateSnapshot(signal), READ_TIMEOUT);
    if (!snapshot?.current || !snapshot.apply) throw new ApiError(0, "返回内容无法识别");
  } catch (e) {
    snapshot = null;
    error = isUnconfirmed(e) ? "连接中断" : errText(e);
  }
  if (slots.get(key) !== slot || getConn(key) !== conn || conn.generation !== generation) return false;
  if (slot.revision !== startedRevision) {
    slot.attempted = -1; // 读取期间提交有了结果，结束后由 sync 重新读取
    return false;
  }
  if (snapshot) adoptSnapshot(conn, snapshot);
  else {
    slot.generation = generation;
    slot.error = error;
    changed();
  }
  return !!snapshot;
}

/** 同一设备同时只有一次读取；主动检查排在进行中的自动读取之后 */
function inspect(key: DeviceKey, manual: boolean): Promise<boolean> {
  const slot = slotOf(key);
  if (slot.task && (slot.manual || !manual)) return slot.task;
  const previous = slot.task;
  const task = (async () => {
    if (previous) await previous;
    const once = (check: boolean) => {
      const request = () => read(key, slot, check);
      // 进度轮询不占检查名额，避免被无响应的设备拖住
      return isRunning(runs.get(key)) ? request() : limited(request);
    };
    let ok = await once(manual);
    const deadline = Date.now() + CHECK_TIMEOUT;
    while (ok && slot.snapshot?.checking && Date.now() < deadline) {
      await delay(POLL_EVERY);
      if (slots.get(key) !== slot) return false;
      ok = await once(false);
    }
    return ok;
  })().finally(() => {
    if (slot.task !== task) return;
    slot.task = null;
    slot.manual = false;
    sync();
  });
  slot.task = task;
  slot.manual = manual;
  return task;
}

function adoptSnapshot(conn: DeviceConn, snapshot: UpdateSnapshot) {
  const slot = slotOf(conn.key);
  slot.snapshot = snapshot;
  slot.generation = conn.generation;
  slot.error = null;
  reconcile(conn, snapshot);
  save();
  sync();
}

function reconcile(conn: DeviceConn, snapshot: UpdateSnapshot) {
  const { key } = conn;
  const { job } = snapshot;
  let run = runs.get(key);
  if (run?.deviceId && conn.info && run.deviceId !== conn.info.device_id) {
    // 同一入口换成了另一台设备（如本机地址改变），旧记录与它无关
    runs.delete(key);
    run = undefined;
  }
  if (run) {
    run.silent = 0;
    run.matched = !!job && (run.job ? run.job.id === job.id : run.requestId === job.request_id);
    if (run.matched) run.unmatched = 0;
  }
  if (!job) delete marks[key];
  else if (run?.matched) {
    // 迟到的旧响应不能让阶段倒退
    if (!run.job || job.updated_at >= run.job.updated_at) run.job = job;
  } else if (ACTIVE_PHASES.has(job.phase) || (run?.job && job.started_at > run.job.started_at)) {
    run = trackJob(conn, job, snapshot);
  } else if (!run && isOpenFailure(job, snapshot) && !(marks[key]?.job === job.id && marks[key].dismissed)) {
    run = trackJob(conn, job, snapshot);
  }
  // 提交还没有返回时，只有后端给出对应任务才能下结论
  if (run && !(run.job === null && (run.state === "queued" || run.state === "submitting"))) settle(run, snapshot);
}

/** 回滚失败后只有后端换了任务，或设备已运行另外的版本（人工处理过），才算解决 */
function isHandled(job: UpdateJob, { current, disk_commit }: UpdateSnapshot) {
  return current.commit !== job.from_commit && current.commit !== job.target_commit && current.commit === disk_commit;
}
/** 历史失败是否仍需处理：已运行到目标版本、或目标已换新时不再提示；未确认的 interrupted 始终保留至用户处理 */
function isOpenFailure(job: UpdateJob, snapshot: UpdateSnapshot) {
  if (job.phase === "rollback_failed") return !isHandled(job, snapshot);
  return FAILED.has(job.phase)
    && (job.phase === "interrupted" || snapshot.current.commit !== job.target_commit)
    && snapshot.latest?.commit === job.target_commit;
}

function settle(run: Run, snapshot: UpdateSnapshot) {
  const { current, latest } = snapshot;
  const onTarget = current.commit === run.target;
  // 提交时的进程标识未知时，运行版本已从 from 变为 target 同样说明重启过
  const restarted = run.baseEpoch ? current.epoch !== run.baseEpoch : run.from !== run.target;
  const { job } = run;
  if (!run.matched || !job) {
    if (run.state === "lost") run.state = "unconfirmed";
    // 后端已清除失败记录
    else if (!snapshot.job && job && FAILED.has(job.phase)) runs.delete(run.key);
    return;
  }
  // 已确认成功后，设备再换到别的版本与这次更新无关
  if (run.state === "succeeded") return;
  // 切换阶段仍可能回滚，即使已经跑在新版本上，也要等后端给出最终结果
  run.state = job.phase;
  run.error = job.error;
  run.seen = !ACTIVE_PHASES.has(job.phase) && marks[run.key]?.job === job.id;
  if (job.phase === "succeeded") {
    if (!onTarget) {
      run.state = "failed";
      run.error = "运行版本与目标版本不一致";
    } else if (!restarted) {
      run.state = "failed";
      run.error = "服务未重启到新进程";
    }
  } else if (job.phase === "rollback_failed") {
    if (isHandled(job, snapshot)) runs.delete(run.key);
  } else if (FAILED.has(job.phase) && ((job.phase !== "interrupted" && onTarget) || (run.seen && latest && latest.commit !== run.target))) {
    runs.delete(run.key);
  }
}

// ---------------------------------------------------------------- 提交

const isCurrent = (run: Run) => runs.get(run.key) === run;

/** 开始更新。已在更新的设备会跳过，连续点击不会重复提交；远端同时提交，本机稍后 */
async function begin(keys: readonly DeviceKey[]): Promise<void> {
  const batch: Run[] = [];
  for (const key of keys) {
    const conn = getConn(key);
    const plan = conn && applicable(conn);
    if (!conn || !plan) continue;
    const { current, latest } = plan;
    const run = createRun({
      key, deviceId: conn.info?.device_id ?? null, name: conn.name, requestId: requestIds()(key),
      from: current.commit!, target: latest!.commit, fromVersion: current.version, targetVersion: latest!.version,
      baseEpoch: current.epoch, startedAt: Date.now(), viaHost: conn.isProxyRoute,
    }, "queued");
    runs.set(key, run);
    batch.push(run);
  }
  if (!batch.length) return;
  for (const run of batch) {
    if (run.key === LOCAL_DEVICE_ID) continue;
    const task: Promise<void> = submit(run).finally(() => inflight.delete(task));
    inflight.add(task);
  }
  sync();
  const pending = Promise.allSettled([...inflight]);
  const host = batch.find((run) => run.key === LOCAL_DEVICE_ID);
  if (host) {
    if (inflight.size) await Promise.race([pending, delay(HOST_WAIT)]);
    await submit(host);
  }
  await pending;
}

async function submit(run: Run): Promise<void> {
  if (!isCurrent(run)) return;
  const conn = getConn(run.key);
  if (!conn?.canOperate) {
    run.state = "failed";
    run.error = "设备未连接，没有提交更新";
    return sync();
  }
  run.state = "submitting";
  save();
  changed();
  const response = conn.client.applyUpdate({ request_id: run.requestId, expected_current: run.from, target: run.target })
    .then(({ job }) => accepted(run, conn, job), (e) => rejected(run, conn, e));
  await Promise.race([response, delay(APPLY_TIMEOUT).then(() => {
    if (isCurrent(run) && run.state === "submitting") unconfirmed(run);
  })]);
}

function unconfirmed(run: Run) {
  run.state = "unconfirmed";
  run.error = null;
  run.unmatched = 0;
  save();
  sync();
}

function accepted(run: Run, conn: DeviceConn, job: UpdateJob | null) {
  if (!isCurrent(run) || run.job) return;
  if (!job?.id) return unconfirmed(run);
  slotOf(run.key).revision++;
  run.job = job;
  run.matched = true;
  run.silent = run.unmatched = 0;
  run.seen = false;
  // 同一 request_id 重复到达时后端返回原任务，它可能已经结束：结论以下一次读取为准
  run.state = ACTIVE_PHASES.has(job.phase) ? job.phase : "switching";
  save();
  sync();
  if (!ACTIVE_PHASES.has(job.phase)) void inspect(conn.key, false);
}

function rejected(run: Run, conn: DeviceConn, e: unknown) {
  // 追踪已经从 job 确认了这次提交，或者已换成另一次更新
  if (!isCurrent(run) || run.job) return;
  const data = (e instanceof ApiError && e.data) || {};
  const code = errCode(e);
  // 连接中断、响应不完整或网关错误都无法确定后端是否已受理：不重发，等读到 job 再下结论
  if (!(e instanceof ApiError) || e.status === 0 || e.status >= 500) return unconfirmed(run);
  slotOf(run.key).revision++;
  if (code === "UPDATE_RUNNING") {
    const job = data.job as UpdateJob | null | undefined;
    if (!job || !ACTIVE_PHASES.has(job.phase)) return unconfirmed(run);
    trackJob(conn, job);
    save();
    return sync();
  }
  if (code === "ALREADY_CURRENT") runs.delete(run.key);
  else if (code === "TARGET_MOVED" || code === "CURRENT_CHANGED") run.state = "reconfirm";
  else {
    run.state = "failed";
    run.error = code === "UPDATE_BLOCKED" ? blockedText(data) : errText(e);
  }
  const snapshot = data.snapshot as UpdateSnapshot | undefined;
  if (snapshot?.current && snapshot.apply && getConn(conn.key) === conn && isOnline(conn)) adoptSnapshot(conn, snapshot);
  else {
    save();
    sync();
  }
  if (code === "TARGET_MOVED" || code === "CURRENT_CHANGED" || code === "ALREADY_CURRENT") void inspect(conn.key, false);
}
function blockedText(data: Record<string, unknown>) {
  const blockers = Array.isArray(data.blockers) ? (data.blockers as { message?: string }[]) : [];
  const checkError = (data.snapshot as UpdateSnapshot | undefined)?.check_error;
  return blockers.map((b) => b.message).filter(Boolean).join("；") || (checkError && CHECK_ERRORS[checkError.code]) || "当前不能更新";
}

export const updateDevice = (key: DeviceKey) => begin([normalizeDeviceKey(key)]);
/** 同时更新全部可一键更新的后端设备；各设备互不影响 */
export const updateAll = () => begin(getUpdatesView().groups.action.filter(isApplicableRow).map((row) => row.key));

/** 重试一台设备：只重新检查，确认能更新后由用户再次点「更新」 */
export async function retryUpdate(rawKey: DeviceKey): Promise<void> {
  const key = normalizeDeviceKey(rawKey);
  const run = runs.get(key);
  if (!run || run.state === "rollback_failed" || !FAILED.has(run.state)) return;
  const ok = inspect(key, true);
  changed();
  if (!(await ok) || !isCurrent(run) || !FAILED.has(run.state)) return;
  if (run.job) marks[key] = { job: run.job.id, dismissed: true };
  runs.delete(key);
  save();
  changed();
}

/** 用户看过弹窗：清除普通失败提示；全部结束后收起本轮结果。回滚失败一直保留 */
export function acknowledgeUpdates() {
  const current = getUpdatesView();
  const sig = currentAvailableSignature(current);
  if (sig) seenAvailableSig = sig;
  const busy = [...runs.values()].some(isRunning);
  for (const run of runs.values()) {
    if (FAILED.has(run.state) && run.state !== "rollback_failed") {
      run.seen = true;
      if (run.job) marks[run.key] = { job: run.job.id, dismissed: false };
    }
    if (busy) continue;
    run.round = false;
    if (run.state === "succeeded" || run.state === "reconfirm") runs.delete(run.key);
  }
  save();
  changed();
}

// ---------------------------------------------------------------- 追踪

function tick() {
  const now = Date.now();
  // 休眠或后台节流后的长间隔不计入超时
  const elapsed = Math.min(5_000, now - lastTick);
  lastTick = now;
  const hostReady = isControlOnly() || getHostConn().status.phase === "online";
  let dirty = false;
  for (const run of runs.values()) {
    if (!isRunning(run) || run.state === "queued" || run.state === "submitting") continue;
    const conn = getConn(run.key);
    const online = !!conn && isOnline(conn);
    if (online) run.viaHost = conn.isProxyRoute;
    // 经本机代理的设备在本机恢复之前必然连不上，恢复后才开始计时
    run.silent = run.viaHost && run.key !== LOCAL_DEVICE_ID && !hostReady ? 0 : run.silent + elapsed;
    if (!run.matched && online) run.unmatched += elapsed;
    if (run.silent >= LOST_AFTER) {
      run.state = "lost";
      dirty = true;
    } else if (run.unmatched >= UNMATCHED_AFTER) {
      run.state = "failed";
      run.error = "设备上没有这次更新的记录";
      dirty = true;
    } else if (online) {
      if (now - run.polledAt < POLL_EVERY) continue;
      run.polledAt = now;
      void inspect(run.key, false);
    } else if (conn?.enabled && conn.status.phase === "offline" && now - run.retriedAt >= RETRY_EVERY) {
      // 连接中不能重试，否则会反复打断正在建立的连接
      run.retriedAt = now;
      void retryDevice(run.key);
    }
  }
  if (dirty) {
    save();
    sync();
  }
}

/** 设备或更新状态变化后：读取新上线的设备，并按需启停轮询 */
function sync() {
  if (stop) {
    for (const conn of getConnections()) {
      // 已有读取时沿用；它若属于断线前的连接，结束后会再次进入这里
      if (isOnline(conn) && supported(conn) && slotOf(conn.key).attempted !== conn.generation) void inspect(conn.key, false);
    }
    const host = getHostConn();
    if (isOnline(host) && host.generation !== hostGeneration) {
      hostGeneration = host.generation;
      void checkWebBuild();
      // 本机刚恢复：经它代理的设备立即重连，不等各自的退避时间
      if (runs.has(host.key)) {
        for (const conn of getConnections()) {
          if (!conn.isLocal && conn.enabled && conn.isProxyRoute && conn.status.phase === "offline") void retryDevice(conn.key);
        }
      }
    }
    if ([...runs.values()].some(isRunning)) {
      if (!ticker) {
        lastTick = Date.now();
        ticker = setInterval(tick, 1_000);
      }
    } else {
      clearInterval(ticker);
      ticker = undefined;
    }
  }
  changed();
}

/** 进入工作台后启动：读取各设备状态并恢复未结束的更新；不会自动开始更新 */
export function startUpdates(): () => void {
  if (stop) return stop;
  load();
  let lastForeground = Date.now();
  const offDevices = subscribeDevices(sync);
  const offForeground = platform().onForeground(() => {
    const now = Date.now();
    if (now - lastForeground < FOREGROUND_GAP) return;
    lastForeground = now;
    void checkWebBuild();
    for (const conn of getConnections()) if (isOnline(conn) && supported(conn)) void inspect(conn.key, false);
  });
  const halt = () => {
    if (stop !== halt) return;
    stop = null;
    offDevices();
    offForeground();
    clearInterval(ticker);
    ticker = undefined;
  };
  stop = halt;
  void checkWebBuild();
  sync();
  return halt;
}

/** 用户主动检查：可操作的设备触发远程检查，只读设备只读取已有结果 */
export function checkUpdates(): Promise<void> {
  if (checkingAll) return checkingAll;
  const tasks = getConnections().filter((c) => isOnline(c) && supported(c)).map((c) => inspect(c.key, true));
  checkingAll = Promise.allSettled([checkWebBuild(), ...tasks]).then(() => {
    checkingAll = null;
    changed();
  });
  changed();
  return checkingAll;
}

/** 点击更新入口：没有待处理内容时直接检查，全部最新只提示一句；其余情况打开弹窗。不会开始更新 */
export async function triggerUpdates(open: () => void, upToDate: () => void): Promise<void> {
  const { icon, pending, groups } = getUpdatesView();
  if (icon !== "idle" || pending) {
    open();
    // 只有连不上或检查失败的项：打开的同时重新检查
    if (icon === "idle" && !groups.action.length && !groups.manual.length) void checkUpdates();
    return;
  }
  await checkUpdates();
  if (getUpdatesView().allCurrent) upToDate();
  else open();
}

/**
 * 设备是否因更新而暂时断开：界面据此把离线告警换成更新提示。
 * 也包括自己没有更新、但经正在重启的本机代理的设备。
 */
export function isDeviceUpdating(rawKey: DeviceKey): boolean {
  const key = normalizeDeviceKey(rawKey);
  const run = runs.get(key);
  if (isRunning(run) && run.state !== "queued") return true;
  const conn = getConn(key);
  return !!conn && !conn.isLocal && conn.isProxyRoute && isRunning(runs.get(LOCAL_DEVICE_ID)) && getHostConn().status.phase !== "online";
}

// ---------------------------------------------------------------- 网页构建与桌面安装包

const webSupported = () => {
  const { isDesktop, buildId, fetchBuildInfo } = platform();
  return !isDesktop && !!buildId && !!fetchBuildInfo;
};
/** 比较服务器上的网页构建与当前页面；桌面端不检查。fresh=true 时本次探测失败直接返回 unknown，不沿用旧缓存 */
export function checkWebBuild(fresh = false): Promise<WebBuildState> {
  const { buildId, fetchBuildInfo } = platform();
  if (!webSupported() || !fetchBuildInfo) return Promise.resolve("hidden");
  const probe = () => withTimeout((signal) => fetchBuildInfo(signal), READ_TIMEOUT).catch(() => null);
  if (fresh) {
    return probe().then((info) => {
      if (!info) return "unknown";
      web = info.buildId === buildId ? "current" : "available";
      changed();
      return web;
    });
  }
  return webTask ??= probe()
    .then((info) => {
      webTask = null;
      // 已确认有新版本后，偶发的读取失败不撤回提示
      if (info) web = info.buildId === buildId ? "current" : "available";
      else if (web !== "available") web = "unknown";
      changed();
      return web;
    });
}
/** 是否有未发送的回复草稿：只存在内存里且不登记离开提示，刷新前需单独确认 */
export const hasReplyDrafts = () => (getConvState().convs ?? []).some((c) => !!getDraft(c.device, c.contact_id));
/** 刷新网页；guard 负责在有未保存内容时先询问用户 */
export const reloadWeb = (guard: (action: () => void) => void) => guard(() => platform().reload?.());

type Semver = { core: number[]; pre: string[] };
function parseSemver(raw: string | null | undefined): Semver | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec((raw ?? "").trim());
  return m && { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split(".") : [] };
}
/** 按 semver 比较，任一版本号无法识别时返回 null */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): number | null {
  const x = parseSemver(a), y = parseSemver(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return Math.sign(x.core[i] - y.core[i]);
  // 正式版高于同号预发布版
  if (!x.pre.length || !y.pre.length) return Math.sign(y.pre.length - x.pre.length);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === q) continue;
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return Math.sign(Number(p) - Number(q));
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

export interface DesktopUpdate { state: WebBuildState; current: string; latest: string | null; url: string | null }
function desktopUpdate(): DesktopUpdate {
  const { isDesktop, appVersion = "" } = platform();
  if (!isDesktop) return { state: "hidden", current: "", latest: null, url: null };
  let best: DesktopReleaseInfo | null = null;
  let verified = false;
  for (const conn of getConnections()) {
    const snapshot = freshSnapshot(conn);
    const release = snapshot?.desktop_release;
    // 下载地址来自设备，只接受 GitHub 链接
    if (!release || !/^https:\/\/github\.com\//.test(release.url) || !parseSemver(release.version)) continue;
    if (!snapshot.check_error) verified = true;
    if (!best || compareVersions(release.version, best.version)! > 0) best = release;
  }
  const order = best && compareVersions(best.version, appVersion);
  const state = order === null ? "unknown" : order > 0 ? "available" : verified ? "current" : "unknown";
  return { state, current: appVersion, latest: best?.version ?? null, url: state === "available" ? best!.url : null };
}

// ---------------------------------------------------------------- 视图

export type UpdateGroup = "action" | "manual" | "unchecked" | "current";
export type DeviceUpdateState =
  | Exclude<RunState, "reconfirm"> | "reconnecting"
  | "available" | "reconfirm" | "manual" | "legacy"
  | "offline" | "connecting" | "unauthorized" | "mismatch" | "checking" | "unchecked" | "current";
export interface DeviceUpdateRow {
  key: DeviceKey;
  name: string;
  platform: DevicePlatform | null;
  isLocal: boolean;
  group: UpdateGroup;
  state: DeviceUpdateState;
  /** update / restart 开始更新；retry 重新检查；reconnect 重试连接 */
  action: "update" | "restart" | "retry" | "reconnect" | null;
  /** 正在主动检查，暂时不能操作 */
  busy: boolean;
  readOnly: boolean;
  from: string | null;
  to: string | null;
  behind: number;
  changes: UpdateCommitChange[];
  /** 失败原因、不能一键更新的原因或检查错误 */
  reasons: string[];
  command: string | null;
  notice: string | null;
  /** 回滚失败时用于排查的任务编号 */
  jobId: string | null;
}
export type UpdateIcon = "idle" | "checking" | "available" | "updating" | "failed";
export type UpdateDot = "update" | "failed" | null;
export interface UpdatesView {
  icon: UpdateIcon;
  /** 右上角未查看提醒圆点：有新更新或未查看的更新失败时亮起，查看完弹窗后消失，待更版本变化时再次亮起 */
  unseenDot: UpdateDot;
  groups: Record<UpdateGroup, DeviceUpdateRow[]>;
  web: WebBuildState;
  desktop: DesktopUpdate;
  /** 用户主动检查进行中 */
  checking: boolean;
  /** 还有提交请求没有结果，此时不能关闭页面 */
  submitting: boolean;
  updating: boolean;
  /** 本轮更新：总数、成功、失败、需重新确认、已结束 */
  total: number;
  succeeded: number;
  failed: number;
  reconfirm: number;
  finished: number;
  /** 有新版本可处理的项数（含网页、桌面端与需手动更新的设备，不含只读设备） */
  available: number;
  /** 「全部更新」包含的设备数 */
  applicable: number;
  /** 有需要在弹窗里查看的内容：更新、结果或无法检查的项 */
  pending: boolean;
  /** 每一项都已确认是最新 */
  allCurrent: boolean;
}

function freshSnapshot(conn: DeviceConn): UpdateSnapshot | null {
  const slot = slots.get(conn.key);
  return isOnline(conn) && supported(conn) && slot?.generation === conn.generation && !slot.error ? slot.snapshot : null;
}
const isRestart = ({ current, disk_commit }: UpdateSnapshot) => !!current.commit && !!disk_commit && disk_commit !== current.commit;
// behind 可能是更新前缓存的值，先比较提交
const isBehind = ({ current, latest }: UpdateSnapshot) => !!latest && latest.commit !== current.commit && latest.behind > 0;

const isOneClick = (conn: DeviceConn, snapshot: UpdateSnapshot) =>
  conn.canOperate && snapshot.apply.mode === "systemd" && snapshot.apply.ready &&
  !!snapshot.current.commit && !!snapshot.latest && (isBehind(snapshot) || isRestart(snapshot));

/** 现在就能提交时返回据以提交的快照；正在更新、有未处理的失败或正在检查时不能 */
function applicable(conn: DeviceConn): UpdateSnapshot | null {
  const run = runs.get(conn.key);
  if ((run && run.state !== "succeeded" && run.state !== "reconfirm") || slots.get(conn.key)?.manual) return null;
  const snapshot = freshSnapshot(conn);
  return snapshot && isOneClick(conn, snapshot) ? snapshot : null;
}
const isApplicableRow = (row: DeviceUpdateRow) => !row.busy && (row.action === "update" || row.action === "restart");

interface VersionRef { version: string | null; commit: string | null }
/** 版本号相同时附上提交号，避免显示成「0.3.0 → 0.3.0」 */
function labels(from: VersionRef, to: VersionRef | null) {
  const withCommit = !!to && (!to.version || to.version === from.version);
  const text = ({ version, commit }: VersionRef) => {
    const short = commit?.slice(0, 7) ?? null;
    if (!version) return short;
    return withCommit && short ? `${version} (${short})` : version;
  };
  return { from: text(from), to: to && text(to) };
}

function describe(conn: DeviceConn): DeviceUpdateRow {
  const { key } = conn;
  const slot = slots.get(key);
  const phase = conn.status.phase;
  const base: DeviceUpdateRow = {
    key, name: conn.name, platform: conn.platform, isLocal: conn.isLocal, group: "unchecked", state: "checking", action: null,
    busy: !!slot?.manual, readOnly: phase === "online" && !conn.scopes.includes("operate"),
    from: null, to: null, behind: 0, changes: [], reasons: [], command: null, notice: null, jobId: null,
  };
  if (phase === "offline") return { ...base, state: "offline", action: "reconnect" };
  if (phase !== "online") return { ...base, state: phase === "unauthorized" || phase === "mismatch" ? phase : "connecting" };
  // 旧后端上报的版本号不可信，不显示
  if (!supported(conn)) return { ...base, group: "manual", state: "legacy" };
  if (slot?.error && slot.generation === conn.generation) return { ...base, state: base.busy ? "checking" : "unchecked", reasons: [slot.error] };
  const snapshot = freshSnapshot(conn);
  if (!snapshot) return base;
  const { current, latest, apply, check_error } = snapshot;
  const checkError = check_error ? [CHECK_ERRORS[check_error.code] ?? check_error.message] : [];
  const restart = isRestart(snapshot);
  if (!isBehind(snapshot) && !restart) {
    const version = labels(current, null);
    if (snapshot.checking || base.busy) return { ...base, ...version };
    if (check_error || !latest || !snapshot.checked_at) return { ...base, ...version, state: "unchecked", reasons: checkError };
    return { ...base, ...version, group: "current", state: "current", notice: apply.web_notice };
  }
  const row: DeviceUpdateRow = {
    ...base, ...labels(current, isBehind(snapshot) ? latest : { version: null, commit: snapshot.disk_commit }),
    group: "manual", state: "manual", notice: apply.web_notice,
    ...(isBehind(snapshot) && { behind: latest!.behind, changes: latest!.changes }),
  };
  if (isOneClick(conn, snapshot)) {
    return { ...row, group: "action", state: "available", reasons: checkError, action: restart && snapshot.disk_commit === latest?.commit ? "restart" : "update" };
  }
  if (row.readOnly) return row;
  const reasons = apply.blockers.map((b) => b.message);
  return { ...row, reasons: reasons.length ? reasons : [restart ? "新版本已下载，需要重启服务" : "当前不能一键更新"], command: apply.command };
}

function describeRun(run: Run, conn: DeviceConn | undefined): DeviceUpdateRow {
  const base = conn ? describe(conn) : null;
  if (run.state === "reconfirm" && base) return base.state === "available" ? { ...base, state: "reconfirm" } : base;
  const phase = conn?.status.phase;
  const online = !!conn && isOnline(conn);
  const sending = run.state === "queued" || run.state === "submitting";
  const failed = FAILED.has(run.state);
  // 重试前的检查没有成功时，连同原因一起显示
  const checkError = failed && online ? slots.get(run.key)?.error : null;
  return {
    key: run.key, name: conn?.name ?? run.name, platform: conn?.platform ?? null, isLocal: run.key === LOCAL_DEVICE_ID, group: "action",
    state: isRunning(run) && !sending && !online ? "reconnecting" : run.state,
    action: !failed ? null : phase === "offline" ? "reconnect" : conn?.canOperate && run.state !== "rollback_failed" ? "retry" : null,
    busy: !!base?.busy, readOnly: !!base?.readOnly,
    ...labels({ version: run.fromVersion, commit: run.from }, { version: run.targetVersion, commit: run.target }),
    behind: 0, changes: [], reasons: failed ? [run.error, checkError].filter((text): text is string => !!text) : [], command: null,
    notice: run.state === "succeeded" ? run.job?.web_notice ?? null : null,
    jobId: run.state === "rollback_failed" ? run.job?.id ?? null : null,
  };
}

function buildAvailableSignature(
  groups: UpdatesView["groups"],
  webState: WebBuildState,
  desktop: DesktopUpdate,
): string {
  const parts: string[] = [];
  if (webState === "available") parts.push("web:available");
  if (desktop.state === "available" && desktop.latest) parts.push(`desktop:${desktop.latest}`);
  const rows = [
    ...groups.action.filter((row) => row.action === "update" || row.action === "restart" || row.action === "retry"),
    ...groups.manual.filter((row) => !row.readOnly),
  ]
    .map((row) => `${row.key}:${row.to ?? row.state}`)
    .sort();
  parts.push(...rows);
  return parts.join("|");
}

function currentAvailableSignature(current: UpdatesView): string {
  return buildAvailableSignature(current.groups, current.web, current.desktop);
}

function buildView(): UpdatesView {
  const conns = getConnections().filter((conn) => conn.enabled);
  const rows = conns.map((conn) => {
    const run = runs.get(conn.key);
    return run ? describeRun(run, conn) : describe(conn);
  });
  // 重开页面时本机还在重启，账号下的设备尚未出现在目录里：先按记录显示
  for (const run of runs.values()) if (!getConn(run.key) && isRunning(run)) rows.push(describeRun(run, undefined));
  const groups: UpdatesView["groups"] = { action: [], manual: [], unchecked: [], current: [] };
  rows.forEach((row) => groups[row.group].push(row));

  const shown = [...runs.values()].filter((run) => getConn(run.key)?.enabled || isRunning(run));
  const round = shown.filter((run) => run.round);
  const count = (test: (run: Run) => boolean) => round.filter(test).length;
  const succeeded = count((run) => run.state === "succeeded");
  const failed = count((run) => FAILED.has(run.state));
  const reconfirm = count((run) => run.state === "reconfirm");
  const updating = shown.some(isRunning);
  const alert = shown.some((run) => FAILED.has(run.state) && (!run.seen || run.state === "rollback_failed"));
  const webState: WebBuildState = webSupported() ? web : "hidden";
  const desktop = desktopUpdate();
  const extras = [webState, desktop.state];
  const available = extras.filter((state) => state === "available").length +
    groups.action.filter((row) => row.action === "update" || row.action === "restart" || row.action === "retry").length +
    groups.manual.filter((row) => !row.readOnly).length;
  const blocked = groups.unchecked.filter((row) => row.state !== "checking" && !(row.state === "unchecked" && !row.reasons.length));
  const checking = !!checkingAll;
  const availableSig = buildAvailableSignature(groups, webState, desktop);
  const unseenDot: UpdateDot = alert
    ? "failed"
    : available > 0 && !!availableSig && availableSig !== seenAvailableSig
      ? "update"
      : null;
  return {
    icon: updating ? "updating" : checking ? "checking" : alert ? "failed" : available ? "available" : "idle",
    unseenDot,
    groups, web: webState, desktop, checking, updating,
    submitting: shown.some((run) => run.state === "queued" || run.state === "submitting"),
    total: round.length, succeeded, failed, reconfirm, finished: succeeded + failed + reconfirm,
    available, applicable: groups.action.filter(isApplicableRow).length,
    pending: !!(groups.action.length || groups.manual.length || blocked.length),
    allCurrent: !groups.action.length && !groups.manual.length && !groups.unchecked.length && extras.every((state) => state === "hidden" || state === "current"),
  };
}

export const getUpdatesView = () => view ??= buildView();
export const useUpdates = () => useSyncExternalStore(subscribeUpdates, getUpdatesView);
/** 只关心 isDeviceUpdating 的组件用它订阅变化 */
export const useUpdatesRevision = () => useSyncExternalStore(subscribeUpdates, () => revision);

/** 等同于关闭页面：清空内存状态，保留 platform().storage */
export function resetUpdatesForTest() {
  stop?.();
  runs.clear();
  slots.clear();
  inflight.clear();
  limited = createLimiter(MAX_CHECKS);
  marks = {};
  seenAvailableSig = "";
  web = "unknown";
  webTask = checkingAll = null;
  loaded = false;
  hostGeneration = -1;
  changed();
}
