"""Standalone updater. Copied outside the checkout before the service is stopped."""
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.request import ProxyHandler, build_opener


def redact(text):
    return re.sub(r"(://)[^/\s@]+@", r"\1", text)


def save(path, value):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        temp = Path(out.name)
        try:
            out.write(json.dumps(value, ensure_ascii=False).encode())
            out.flush()
            os.fsync(out.fileno())
        except BaseException:
            temp.unlink(missing_ok=True)
            raise
    try:
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def read(path, default=None):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return default


def run(args, cwd=None, env=None, timeout=60):
    result = subprocess.run(args, cwd=cwd, env=env, capture_output=True,
                            timeout=timeout, check=False)
    if result.returncode:
        # Commands (especially git and package managers) can print credentialed URLs.
        raise RuntimeError(f"{Path(args[0]).name} {args[1]} failed ({result.returncode})")
    return os.fsdecode(result.stdout).rstrip("\n")


def git(repo, *args):
    return run(["git", "-c", "core.hooksPath=/dev/null", *args], repo,
               env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0"})


def blockers(repo, target):
    try:
        head = git(repo, "rev-parse", "--verify", "HEAD")
    except (OSError, RuntimeError):
        return ["NOT_GIT"]
    found = []
    if git(repo, "rev-parse", "--abbrev-ref", "HEAD") != "main":
        found.append("WRONG_BRANCH")
    if git(repo, "status", "--porcelain", "--untracked-files=no"):
        found.append("LOCAL_CHANGES")
    gitdir = Path(git(repo, "rev-parse", "--absolute-git-dir"))
    if any((gitdir / name).exists() for name in
           ("index.lock", "MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "rebase-apply",
            "rebase-merge", "REVERT_HEAD", "sequencer", "BISECT_START")):
        found.append("GIT_BUSY")
    if target and head != target:
        try:
            git(repo, "merge-base", "--is-ancestor", head, target)
        except RuntimeError:
            found.append("DIVERGED")
        else:
            added = git(repo, "diff", "--no-renames", "--diff-filter=A", "--name-only", "-z",
                        head, target).split("\0")
            for name in filter(None, added):
                path = repo / name
                # ls-files without exclusion rules includes ignored files.
                # Also inspect an untracked file blocking a new parent directory.
                candidate = path
                for parent in reversed(path.parents):
                    if repo in parent.parents and (parent.is_symlink() or parent.is_file()):
                        candidate = parent
                        break
                if os.path.lexists(candidate) and git(repo, "ls-files", "--others", "-z", "--", str(candidate)):
                    found.append("IGNORED_CONFLICT")
                    break
    if shutil.disk_usage(repo).free < 512 * 1024**2:
        found.append("LOW_DISK")
    return found


def prepare(m, folder):
    repo = Path(m["repo"])
    key = m["id"]
    tree = folder / ("worktree-" + key)
    wheels = folder / ("wheels-" + key)
    staged = folder / ("web-dist-" + key)
    git(repo, "worktree", "add", "--detach", str(tree), m["target_commit"])
    try:
        with tempfile.TemporaryDirectory(dir=folder) as home:
            env = dict(PATH=os.defpath + os.pathsep + str(Path(sys.executable).parent), HOME=home,
                       PCA_WORKSPACE=home + "/workspace", PCA_DEVICE_DIR=home + "/device",
                       PCA_DB=home + "/scratch.db", GIT_TERMINAL_PROMPT="0", PIP_DISABLE_PIP_VERSION_CHECK="1")
            changed = git(repo, "diff", "--name-only", "-z", m["from_commit"], m["target_commit"]).split("\0")
            python = m["python"]
            if "requirements.txt" in changed:
                run([sys.executable, "-m", "venv", home + "/venv"], env=env)
                python = home + "/venv/bin/python"
                wheels.mkdir()
                run([python, "-m", "pip", "wheel", "-w", str(wheels), "-r", "requirements.txt"],
                    tree, env, timeout=600)
                install(python, tree, wheels, env)
            if (repo / "web/dist/index.html").is_file() and any(
                f == "VERSION" or f.startswith(("web/", "docs/screenshots/")) for f in changed
            ):
                npm = shutil.which("npm")
                if npm:
                    env["PATH"] = str(Path(npm).parent) + os.pathsep + env["PATH"]
                    run([npm, "ci"], tree / "web", env, timeout=600)
                    run([npm, "run", "build"], tree / "web", env, timeout=600)
                    if not (tree / "web/dist/index.html").is_file():
                        raise RuntimeError("Missing built index.html")
                    shutil.move(tree / "web/dist", staged)
                else:
                    save(folder / ("notice-" + key + ".json"), "此设备网页未更新")
            run([python, "-c", "from core.server import create_app; create_app()"], tree, env)
            if m["db"] != ":memory:":
                copy = Path(home) / "migration.db"
                try:
                    src = sqlite3.connect(Path(m["db"]).as_uri() + "?mode=ro", uri=True)
                except sqlite3.OperationalError:
                    src = sqlite3.connect(m["db"])
                with src, sqlite3.connect(copy) as dst:
                    src.backup(dst)
                run([python, "-c", "from core.store import Store; import sys; Store(sys.argv[1])", str(copy)], tree, env)
    finally:
        try:
            if tree.exists():
                git(repo, "worktree", "remove", "--force", str(tree))
        except Exception:
            pass


def install(python, tree, wheels, env=None):
    # pip wheel resolved the full dependency graph in preflight. Passing only
    # these artifacts also prevents direct-URL requirements from going online.
    artifacts = [str(p) for p in sorted(wheels.glob("*.whl"))]
    if artifacts:
        run([str(python), "-m", "pip", "install", "--no-index", "--no-deps", *artifacts],
            tree, env, timeout=600)


def health(m, folder, commit):
    deadline = time.monotonic() + m.get("health_timeout", 90)
    stable = None
    identity = None
    opener = build_opener(ProxyHandler({}))
    while time.monotonic() < deadline:
        try:
            pid = int(run(["systemctl", "show", "-p", "MainPID", "--value", m["service"]], timeout=3))
            running = read(folder / "running.json", {})
            if pid and running.get("pid") == pid and running["commit"] == commit and running["epoch"] != m["from_epoch"]:
                with opener.open(f"http://127.0.0.1:{m['port']}/api/env/info", timeout=2) as response:
                    if json.load(response)["epoch"] == running["epoch"]:
                        current = (pid, running["epoch"])
                        if identity is None:
                            stable, identity = time.monotonic(), current
                        if current != identity:
                            break
                        if time.monotonic() - stable >= m.get("stability_seconds", 15):
                            return
                        time.sleep(.25)
                        continue
        except (RuntimeError, OSError, KeyError, ValueError, subprocess.TimeoutExpired):
            pass
        if identity is not None:
            break
        time.sleep(.25)
    raise RuntimeError("Service health check failed")


def switch(m, folder):
    repo = Path(m["repo"])
    jobfile = folder / "job.json"
    job = read(jobfile)
    if job["id"] != m["id"] or job["phase"] != "switching":
        raise RuntimeError("Update job no longer owns the handoff")
    service = m["service"]

    def ctl(action):
        run(["systemctl", action, service])
    backups = []
    phase = "failed"
    error = None
    mutating = False
    try:
        ctl("stop")
        head = git(repo, "rev-parse", "HEAD")
        target = m["target_commit"]
        blocked = blockers(repo, target)
        if head not in (m["disk_commit"], target) or blocked:
            raise RuntimeError("Checkout changed: " + ", ".join(blocked))
        if head != target:
            git(repo, "merge", "--ff-only", "--no-overwrite-ignore", target)
        mutating = True
        wheels = folder / ("wheels-" + job["id"])
        venv = repo / ".venv"
        if wheels.exists():
            backup = venv.with_name(".venv.bak-" + job["id"])
            if venv.exists():
                venv.rename(backup)
                backups.append((backup, venv))
            else:
                backups.append((None, venv))
            run([sys.executable, "-m", "venv", str(venv)])
            install(venv / "bin/python", repo, wheels)
        staged = folder / ("web-dist-" + job["id"])
        dist = repo / "web/dist"
        if staged.exists():
            backup = dist.with_name("dist.bak-" + job["id"])
            dist.rename(backup)
            backups.append((backup, dist))
            shutil.move(staged, dist)
        ctl("start")
        health(m, folder, target)
        phase = "succeeded"
    except Exception as exc:
        error = redact(str(exc))
        try:
            if mutating:
                ctl("stop")
                git(repo, "reset", "--keep", m["from_commit"])
                for backup, original in reversed(backups):
                    if original.exists():
                        shutil.rmtree(original)
                    if backup:
                        backup.rename(original)
            ctl("reset-failed")
            ctl("start")
            if mutating:
                health(m, folder, m["from_commit"])
                phase = "rolled_back"
        except Exception as rollback:
            phase, error = "rollback_failed", redact(f"{error}; {rollback}")
    job.update(phase=phase, error=error, error_code=phase.upper() if error else None,
               updated_at=time.time(), finished_at=time.time())
    save(jobfile, job)
    if phase == "succeeded":
        for backup, _ in backups:
            if backup:
                shutil.rmtree(backup)
    for prefix in ("web-dist-", "wheels-"):
        shutil.rmtree(folder / (prefix + job["id"]), ignore_errors=True)


if __name__ == "__main__":
    action, manifest = sys.argv[1:]
    path = Path(manifest)
    if action == "switch":
        import fcntl
        with (path.parent / "apply.lock").open("a") as lockfile:
            fcntl.flock(lockfile, fcntl.LOCK_EX)
            switch(read(path), path.parent)
    elif action == "prepare":
        prepare(read(path), path.parent)
    else:
        raise SystemExit("Unknown update action")
