"""Discovery, admission and handoff for the device's own checkout."""
import os
import re
import shlex
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field

from . import update_runner as runner
from .agent_loop import last_started_version

ROOT = Path(__file__).resolve().parents[1]
try:
    VERSION = (ROOT / "VERSION").read_text().strip() or "0.0.0"
except (OSError, UnicodeError):
    VERSION = "0.0.0"

ACTIVE = {"preparing", "draining", "switching"}
MESSAGES = {
    "NOT_GIT": "当前安装不在 Git 仓库中", "WRONG_BRANCH": "当前分支不是 main",
    "LOCAL_CHANGES": "已跟踪文件有本地修改", "DIVERGED": "目标无法快进合并",
    "GIT_BUSY": "Git 正在执行其他操作", "IGNORED_CONFLICT": "更新会覆盖本地文件",
    "UNMANAGED": "需要手动重启服务", "LOW_DISK": "可用磁盘空间不足 512 MiB",
}


class ApplyBody(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    request_id: str = Field(min_length=1, max_length=256)
    expected_current: str = Field(pattern="^[0-9a-f]{40}$")
    target: str = Field(pattern="^[0-9a-f]{40}$")


class Conflict(Exception):
    def __init__(self, code, **data):
        self.payload = dict(detail=code, code=code, data=data)


def local_git(repo, *args):
    try:
        return runner.git(repo, *args)
    except (OSError, RuntimeError, subprocess.TimeoutExpired):
        return None


def service_info():
    try:
        cgroups = Path("/proc/self/cgroup").read_text()
        match = re.search(r"/([\w@.:-]+\.service)$", cgroups, re.M)
        if not match or not shutil.which("systemd-run"):
            return None
        name = match[1]
        props = dict(line.split("=", 1) for line in runner.run([
            "systemctl", "show", name, "-p", "Restart", "-p", "MainPID", "-p", "ExecStart"
        ]).splitlines())
        if props["Restart"] != "always" or int(props["MainPID"]) != os.getpid():
            return None
        if os.geteuid():
            for unit, verb in ((name, "restart"), (name, "start"), (name, "stop"),
                               ("pca-preflight-" + name, "start"), ("pca-updater-" + name, "start")):
                runner.run(["pkcheck", "--action-id", "org.freedesktop.systemd1.manage-units",
                            "--process", str(os.getpid()), "--detail", "unit", unit, "--detail", "verb", verb])
        port = re.search(r"(?:^|\s)--port(?:\s+|=)(\d+)", props["ExecStart"])
        return name, int(port[1]) if port else 8787
    except (OSError, KeyError, ValueError, RuntimeError, subprocess.TimeoutExpired):
        return None


def release(origin, tags):
    versions = [tuple(map(int, m.groups())) for m in
                re.finditer(r"^\S+\s+refs/tags/v(\d+)\.(\d+)\.(\d+)$", tags, re.M)]
    if not versions:
        return None
    if "://" in origin:
        url = urlsplit(origin)
        host, path = url.hostname, url.path.strip("/")
    else:
        match = re.fullmatch(r"(?:[^/@:]+@)?([\w.-]+):([\w./-]+)", origin)
        if not match:
            return None
        host, path = match.groups()
    path = path.removesuffix(".git")
    if not host or not re.fullmatch(r"[\w.-]+/[\w.-]+", path):
        return None
    version = ".".join(map(str, max(versions)))
    tag = "v" + version
    return dict(version=version, tag=tag, url=f"https://{host}/{path}/releases/tag/{tag}")


class RemoteError(Exception):
    pass


def remote(repo, *args):
    result = subprocess.run(["git", "-c", "core.hooksPath=/dev/null", *args], cwd=repo,
                            env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C"},
                            capture_output=True, timeout=60)
    if result.returncode:
        auth = re.search(rb"authentication|permission denied|username|repository not found|403", result.stderr, re.I)
        raise RemoteError("REMOTE_AUTH" if auth else "REMOTE_UNREACHABLE")
    return os.fsdecode(result.stdout)


class Updater:
    def __init__(self, repo, device, store, gate, turns):
        self.repo = repo
        self.folder = device / "update"
        self.folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.store, self.gate, self.turns = store, gate, turns
        self.lock = threading.Condition(threading.RLock())
        top = local_git(repo, "rev-parse", "--show-toplevel")
        self.is_checkout = bool(top and Path(top).resolve() == repo.resolve())
        self.current = dict(version=VERSION, commit=self.disk_commit(), epoch=store.epoch,
                            dirty=self.is_checkout and bool(local_git(repo, "status", "--porcelain", "-uno")))
        self.started = time.time()
        self.cachefile = self.folder / "cache.json"
        cached = runner.read(self.cachefile, {})
        if not isinstance(cached, dict) or cached.get("base_commit") != self.current["commit"]:
            cached = dict(base_commit=self.current["commit"], latest=None, desktop_release=None,
                          checked_at=None, check_error=None)
        self.cache = dict(base_commit=self.current["commit"], latest=cached.get("latest"),
                          desktop_release=cached.get("desktop_release"), checked_at=cached.get("checked_at"),
                          check_error=cached.get("check_error"), failures=cached.get("failures", 0),
                          failed_at=cached.get("failed_at", 0), retry_at=cached.get("retry_at", 0))
        self.checking = False
        self.worker = None
        self.jobfile = self.folder / "job.json"

    def disk_commit(self):
        if self.is_checkout:
            return local_git(self.repo, "rev-parse", "--verify", "HEAD")
        return None

    def ready(self):
        drain = self.folder / "drain_state.json"
        state = runner.read(drain)
        if state:
            ids = set(state.get("pending", [])) | set(self.store.customer_contacts_since(state["drained_at"]))
            for cid in ids:
                version = self.store.turn_version(cid)
                started = last_started_version(self.store, cid)
                if started is None or started < version:
                    self.gate.schedule(cid, version)
            drain.unlink()
        runner.save(self.folder / "running.json", dict(commit=self.current["commit"], version=VERSION,
                    epoch=self.store.epoch, pid=os.getpid(), started_at=self.started))
        job = self.job()
        if (job and job.get("phase") == "rollback_failed" and self.current["commit"]
                and self.current["commit"] == self.disk_commit()
                and self.current["commit"] not in (job.get("from_commit"), job.get("target_commit"))):
            self.jobfile.unlink(missing_ok=True)

    def job(self):
        job = runner.read(self.jobfile)
        if not job or job["phase"] not in ACTIVE or (self.worker and self.worker.is_alive()):
            return job
        if os.name == "posix":
            import fcntl
            with (self.folder / "apply.lock").open("a") as lockfile:
                try:
                    fcntl.flock(lockfile, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return runner.read(self.jobfile)
                return self.reconcile()
        return self.reconcile()

    def reconcile(self):
        job = runner.read(self.jobfile)
        if not job or job["phase"] not in ACTIVE:
            return job
        manifest = runner.read(self.folder / ("manifest-" + job["id"] + ".json"), {})
        service = manifest.get("service")
        if service and shutil.which("systemctl"):
            state = subprocess.run(["systemctl", "show", "pca-updater-" + service,
                                    "-p", "ActiveState", "--value"], capture_output=True, timeout=5)
            if state.stdout.strip() in (b"active", b"activating", b"deactivating"):
                return runner.read(self.jobfile)
        job = runner.read(self.jobfile)
        if job["phase"] not in ACTIVE:
            return job
        # Only the independent runner can attest the full PID/epoch/stability check.
        job.update(phase="interrupted", error="更新进程已退出", error_code="INTERRUPTED",
                   updated_at=time.time(), finished_at=time.time())
        runner.save(self.jobfile, job)
        return job

    def discover(self):
        if not self.is_checkout:
            raise RuntimeError("Not a git checkout")
        remote(self.repo, "fetch", "--no-tags", "origin", "main")
        target = runner.git(self.repo, "rev-parse", "--verify", "FETCH_HEAD^{commit}")
        tags = remote(self.repo, "ls-remote", "--tags", "origin")
        current = self.current["commit"]
        behind, changes = 0, []
        if current:
            span = f"{current}..{target}"
            behind = int(runner.git(self.repo, "rev-list", "--count", span))
            for line in runner.git(self.repo, "log", "-20", "--format=%H %s", span).splitlines():
                sha, _, subject = line.partition(" ")
                changes.append(dict(commit=sha, subject=runner.redact(subject)))
        latest = dict(commit=target, version=local_git(self.repo, "show", target + ":VERSION") or "0.0.0",
                      behind=behind, changes=changes)
        return latest, release(runner.git(self.repo, "remote", "get-url", "origin"), tags)

    def _refresh(self):
        try:
            latest, desktop = self.discover()
            result = dict(base_commit=self.current["commit"], latest=latest, desktop_release=desktop,
                          checked_at=time.time(), check_error=None, failures=0, retry_at=0)
        except Exception as exc:
            code = (str(exc) if isinstance(exc, RemoteError) else
                    "REMOTE_UNREACHABLE" if isinstance(exc, subprocess.TimeoutExpired) else "CHECK_FAILED")
            failures = self.cache.get("failures", 0) + 1
            result = dict(check_error=dict(code=code, message="检查更新失败"), failures=failures, failed_at=time.time(),
                          retry_at=time.time() + min(300, 5 * 2**min(failures - 1, 6)))
        with self.lock:
            try:
                self.cache.update(result)
                runner.save(self.cachefile, self.cache)
            finally:
                self.checking = False
                self.lock.notify_all()

    def check(self, manual=False, force=False):
        with self.lock:
            now = time.time()
            stale = now - (self.cache.get("checked_at") or 0) >= (30 if manual else 1800)
            retry_at = self.cache.get("retry_at", 0)
            if manual and self.cache.get("check_error"):
                retry_at = self.cache.get("failed_at", 0) + 5
            due = (stale or self.cache.get("check_error")) and now >= retry_at
            if (force or due) and not self.checking:
                self.checking = True
                threading.Thread(target=self._refresh, daemon=True).start()
            if manual:
                self.lock.wait_for(lambda: not self.checking)
            return self.snapshot()

    def snapshot(self):
        with self.lock:
            latest = self.cache["latest"]
            target = latest["commit"] if latest else None
            service = service_info()
            codes = runner.blockers(self.repo, target) if self.is_checkout else ["NOT_GIT"]
            if not service:
                codes.append("UNMANAGED")
            job = self.job()
            disk = self.disk_commit()
            blockers = [dict(code=c, message=MESSAGES[c]) for c in codes]
            if target and disk and disk not in (self.current["commit"], target) and "DIVERGED" not in codes:
                blockers.append(dict(code="LOCAL_CHANGES", message="磁盘代码与运行版本不一致，请先重启服务"))
            command = None
            if not service and target:
                if disk == target and disk != self.current["commit"]:
                    command = None
                elif os.name == "nt":
                    quoted = subprocess.list2cmdline([str(self.repo)])
                    command = (f"cd /d {quoted} && git -c core.hooksPath=/dev/null fetch --no-tags origin main && "
                               f"git -c core.hooksPath=/dev/null merge --ff-only --no-overwrite-ignore {target}")
                else:
                    command = (f"cd {shlex.quote(str(self.repo))} && git -c core.hooksPath=/dev/null fetch --no-tags origin main && "
                               f"git -c core.hooksPath=/dev/null merge --ff-only --no-overwrite-ignore {target}  # 完成后重启服务")
            ready = bool(target and disk in (self.current["commit"], target) and target != self.current["commit"]
                         and not blockers and not self.cache["check_error"] and (job or {}).get("phase") not in ACTIVE)
            apply = dict(mode="systemd" if service else "manual", ready=ready,
                         blockers=blockers,
                         command=command, service_name=service[0] if service else None,
                         web_notice=(job or {}).get("web_notice"))
            return dict(current=self.current, disk_commit=disk, checking=self.checking, apply=apply, job=job,
                        **{k: self.cache[k] for k in ("latest", "checked_at", "desktop_release", "check_error")})

    def existing(self, body):
        job = self.job()
        if job and job["request_id"] == body.request_id:
            return job
        if job and job["phase"] in ACTIVE:
            raise Conflict("UPDATE_RUNNING", job=job)
        return None

    def apply(self, body):
        with self.lock:
            existing = self.existing(body)
            if existing:
                return existing
            if body.expected_current != self.current["commit"]:
                raise Conflict("CURRENT_CHANGED", current=self.current, snapshot=self.snapshot())
            if body.target == self.current["commit"]:
                raise Conflict("ALREADY_CURRENT", snapshot=self.snapshot())
            snap = self.check(manual=True, force=True)
            existing = self.existing(body)
            if existing:
                return existing
            latest = snap["latest"]
            if snap["check_error"]:
                raise Conflict("UPDATE_BLOCKED", blockers=snap["apply"]["blockers"], snapshot=snap)
            if not latest or body.target != latest["commit"]:
                raise Conflict("TARGET_MOVED", latest=latest, snapshot=snap)
            if snap["disk_commit"] not in (body.expected_current, body.target):
                raise Conflict("CURRENT_CHANGED", current=self.current, snapshot=snap)
            if not snap["apply"]["ready"]:
                raise Conflict("UPDATE_BLOCKED", blockers=snap["apply"]["blockers"], snapshot=snap)
            import fcntl
            lockfile = (self.folder / "apply.lock").open("a")
            try:
                fcntl.flock(lockfile, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                lockfile.close()
                raise Conflict("UPDATE_RUNNING", job=runner.read(self.jobfile))
            now = time.time()
            job = dict(id=uuid.uuid4().hex, request_id=body.request_id, from_commit=body.expected_current,
                       from_version=VERSION, target_commit=body.target, target_version=latest["version"],
                       phase="preparing", started_at=now, updated_at=now, finished_at=None,
                       web_notice=None, error=None, error_code=None)
            try:
                previous = runner.read(self.jobfile)
                if previous and previous["request_id"] == body.request_id:
                    lockfile.close()
                    return previous
                if previous and previous["phase"] in ACTIVE:
                    raise Conflict("UPDATE_RUNNING", job=previous)
                runner.save(self.jobfile, job)
                self.worker = threading.Thread(target=self.work, args=(job.copy(), snap["disk_commit"], lockfile),
                                               daemon=True)
                self.worker.start()
            except BaseException:
                lockfile.close()
                raise
            return job

    def work(self, job, disk_commit, lockfile):
        key = job["id"]
        folder = self.folder
        manifest = folder / ("manifest-" + key + ".json")
        script = folder / ("runner-" + key + ".py")
        drain = folder / "drain_state.json"
        gated = False
        handed = False
        try:
            service = service_info()
            if not service:
                raise RuntimeError("服务管理配置已改变")
            name, port = service
            db = self.store.path
            runner.save(manifest, dict(**job, repo=str(self.repo), from_epoch=self.store.epoch,
                        disk_commit=disk_commit, service=name, port=port, python=sys.executable,
                        db=str(Path(db).resolve()) if db != ":memory:" else db))
            shutil.copyfile(Path(runner.__file__), script)
            base = ["systemd-run", "--collect", "--no-ask-password", f"--uid={os.getuid()}",
                    f"--gid={os.getgid()}"]
            command = [sys._base_executable, "-I", str(script)]
            runner.run(base + ["--unit=pca-preflight-" + name, "--wait", "-p", "MemoryMax=1G", "-p", "Nice=10", "-p", "RuntimeMaxSec=1200",
                               *command, "prepare", str(manifest)], timeout=1230)
            job.update(phase="draining", updated_at=time.time(), web_notice=runner.read(folder / ("notice-" + key + ".json")))
            runner.save(self.jobfile, job)
            gated = True
            self.gate.drain(self.store, self.turns, drain)
            job.update(phase="switching", updated_at=time.time())
            runner.save(self.jobfile, job)
            systemctl = shutil.which("systemctl") or "/bin/systemctl"
            runner.run(base + ["--unit=pca-updater-" + name, "-p", "Type=exec",
                               "-p", f"ExecStopPost={systemctl} start {name}",
                               *command, "switch", str(manifest)])
            handed = True
        except Exception as exc:
            if gated:
                self.gate.resume()
                drain.unlink(missing_ok=True)
            job.update(phase="failed", error=runner.redact(str(exc)), error_code="UPDATE_FAILED",
                       updated_at=time.time(), finished_at=time.time())
            runner.save(self.jobfile, job)
        finally:
            lockfile.close()
            if not handed:
                for prefix in ("wheels-", "web-dist-"):
                    shutil.rmtree(folder / (prefix + key), ignore_errors=True)
                tree = folder / ("worktree-" + key)
                if tree.exists():
                    local_git(self.repo, "worktree", "remove", "--force", str(tree))
