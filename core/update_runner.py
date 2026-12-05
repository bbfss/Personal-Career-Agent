"""Standalone updater. Copied outside the checkout before the service is stopped."""
import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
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


def _subproc_kwargs() -> dict:
    kwargs: dict = {"stdin": subprocess.DEVNULL}
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return kwargs


def run(args, cwd=None, env=None, timeout=60):
    result = subprocess.run(args, cwd=cwd, env=env, capture_output=True,
                            timeout=timeout, check=False, **_subproc_kwargs())
    if result.returncode:
        # Commands (especially git and package managers) can print credentialed URLs.
        raise RuntimeError(f"{Path(args[0]).name} {args[1]} failed ({result.returncode})")
    return os.fsdecode(result.stdout).rstrip("\n")


def git(repo, *args):
    return run(["git", "-c", "core.hooksPath=/dev/null", *args], repo,
               env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0"})


def signature_verification_enabled(require_signature=None) -> bool:
    if require_signature is not None:
        return bool(require_signature)
    return os.environ.get("PCA_UPDATE_VERIFY_SIGNATURE", "").strip().lower() in {"1", "true", "yes", "on"}


def trust_config(folder=None, *, allowed_signers=None, gpg_homedir=None):
    base = Path(folder) if folder else None
    signers_raw = allowed_signers or os.environ.get("PCA_UPDATE_ALLOWED_SIGNERS")
    signers = Path(signers_raw) if signers_raw else (base / "allowed_signers" if base else None)
    gnupg_raw = gpg_homedir or os.environ.get("PCA_UPDATE_GPG_HOMEDIR")
    gnupg = Path(gnupg_raw) if gnupg_raw else (base / "gnupg" if base else None)
    return signers, gnupg


def verify_signature(repo, target, folder=None, *, allowed_signers=None, gpg_homedir=None):
    """Fail-closed commit signature verification against trusted local signers/keyring."""
    if not target or not re.fullmatch(r"[0-9a-f]{40}", str(target)):
        return False
    signers, gnupg = trust_config(folder, allowed_signers=allowed_signers, gpg_homedir=gpg_homedir)
    clean_env = {
        **os.environ,
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_OPTIONAL_LOCKS": "0",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_CONFIG_NOSYSTEM": "1",
        "LC_ALL": "C",
    }
    if signers and signers.is_file() and signers.stat().st_size > 0:
        ssh_keygen = shutil.which("ssh-keygen")
        if ssh_keygen:
            res = subprocess.run(
                [
                    "git", "-c", "core.hooksPath=/dev/null",
                    "-c", "gpg.format=ssh",
                    "-c", f"gpg.ssh.program={ssh_keygen}",
                    "-c", f"gpg.ssh.allowedSignersFile={signers}",
                    "verify-commit", "--raw", target,
                ],
                cwd=repo, env=clean_env, capture_output=True, timeout=30, check=False, **_subproc_kwargs(),
            )
            if res.returncode == 0 and b'Good "git" signature' in res.stderr:
                return True
    if gnupg and gnupg.is_dir():
        gpg_bin = shutil.which("gpg")
        if gpg_bin:
            res = subprocess.run(
                [
                    "git", "-c", "core.hooksPath=/dev/null",
                    "-c", "gpg.format=openpgp",
                    "-c", f"gpg.program={gpg_bin}",
                    "-c", "gpg.minTrustLevel=fully",
                    "verify-commit", "--raw", target,
                ],
                cwd=repo, env={**clean_env, "GNUPGHOME": str(gnupg)},
                capture_output=True, timeout=30, check=False, **_subproc_kwargs(),
            )
            if (
                res.returncode == 0
                and b"[GNUPG:] GOODSIG " in res.stderr
                and b"[GNUPG:] VALIDSIG " in res.stderr
                and (b"[GNUPG:] TRUST_FULLY" in res.stderr or b"[GNUPG:] TRUST_ULTIMATE" in res.stderr)
            ):
                return True
    return False


def blockers(repo, target, folder=None, current=None, *, require_signature=None, allowed_signers=None, gpg_homedir=None):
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
    changed = target and target != (current if current is not None else head)
    if changed and signature_verification_enabled(require_signature) and not verify_signature(
        repo, target, folder, allowed_signers=allowed_signers, gpg_homedir=gpg_homedir
    ):
        found.append("UNVERIFIED_SIGNATURE")
    if shutil.disk_usage(repo).free < 512 * 1024**2:
        found.append("LOW_DISK")
    return found


def _export_archive(repo, target, dest):
    dest.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=dest.parent, suffix=".tar", delete=False) as tmp:
        tar_path = Path(tmp.name)
    try:
        with tar_path.open("wb") as out:
            res = subprocess.run(
                ["git", "-c", "core.hooksPath=/dev/null", "archive", "--format=tar", target],
                cwd=repo, stdout=out, stderr=subprocess.PIPE,
                env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0"},
                timeout=120, check=False, **_subproc_kwargs(),
            )
        if res.returncode:
            raise RuntimeError(f"git archive failed ({res.returncode})")
        with tarfile.open(tar_path, "r:") as archive:
            if hasattr(tarfile, "data_filter"):
                archive.extractall(dest, filter="data")
            else:
                root = dest.resolve()
                for member in archive.getmembers():
                    if not (member.isreg() or member.isdir()):
                        raise RuntimeError("Unsupported archive member")
                    resolved = (dest / member.name).resolve()
                    if root != resolved and root not in resolved.parents:
                        raise RuntimeError("Archive path escapes staging directory")
                archive.extractall(dest)
    finally:
        tar_path.unlink(missing_ok=True)


def _chown_tree(root, uid, gid):
    os.chown(root, uid, gid, follow_symlinks=False)
    for base, dirs, files in os.walk(root, followlinks=False):
        for name in dirs:
            os.chown(os.path.join(base, name), uid, gid, follow_symlinks=False)
        for name in files:
            os.chown(os.path.join(base, name), uid, gid, follow_symlinks=False)


def _chmod_world_readable(root):
    os.chmod(root, 0o755)
    for base, dirs, files in os.walk(root, followlinks=False):
        for name in dirs:
            p = os.path.join(base, name)
            if not os.path.islink(p):
                os.chmod(p, 0o755)
        for name in files:
            p = os.path.join(base, name)
            if not os.path.islink(p):
                mode = stat.S_IMODE(os.lstat(p).st_mode)
                os.chmod(p, 0o755 if (mode & 0o111) else 0o644)


def _open_dir_nofollow(path_or_name, dir_fd=None):
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path_or_name, flags, dir_fd=dir_fd)
    except FileNotFoundError:
        raise
    except OSError as exc:
        raise RuntimeError(f"Refusing symlink or non-directory in staged output ({exc.errno})") from None
    st = os.fstat(fd)
    if not stat.S_ISDIR(st.st_mode):
        os.close(fd)
        raise RuntimeError("Refusing non-directory in staged output")
    return fd


def _open_reg_nofollow(name, dir_fd):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(name, flags, dir_fd=dir_fd)
    except FileNotFoundError:
        raise
    except OSError as exc:
        raise RuntimeError(f"Refusing symlink or unreadable file in staged output ({exc.errno})") from None
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        os.close(fd)
        raise RuntimeError("Refusing non-regular file in staged output")
    return fd


def _copy_tree_nofollow(src_fd, dst):
    dst.mkdir(parents=True, exist_ok=True)
    for name in sorted(os.listdir(src_fd)):
        st = os.lstat(name, dir_fd=src_fd)
        if stat.S_ISLNK(st.st_mode):
            raise RuntimeError("Refusing symlink in staged output")
        if stat.S_ISDIR(st.st_mode):
            child_fd = _open_dir_nofollow(name, dir_fd=src_fd)
            try:
                _copy_tree_nofollow(child_fd, dst / name)
            finally:
                os.close(child_fd)
        elif stat.S_ISREG(st.st_mode):
            file_fd = _open_reg_nofollow(name, dir_fd=src_fd)
            with os.fdopen(file_fd, "rb") as src_f, (dst / name).open("wb") as dst_f:
                shutil.copyfileobj(src_f, dst_f)
        else:
            raise RuntimeError("Refusing non-regular file in staged output")


def stage_prepare(m, folder, *, stage_root=None, owner_uid=None, owner_gid=None,
                  host_site_dirs=None, sandbox_python=None):
    """Trusted build staging: exports candidate archive (NO customer DB copy!) for build + import smoke test."""
    repo = Path(m["repo"])
    key = m["id"]
    root = Path(stage_root) if stage_root else (Path(folder) / ("stage-" + key))
    if root.exists():
        shutil.rmtree(root)
    root.mkdir(mode=0o755, parents=True, exist_ok=True)
    os.chmod(root, 0o755)
    work = root / "work"
    src = work / "src"
    home = work / "home"
    out = work / "out"
    for d in (work, home, out):
        d.mkdir(parents=True, exist_ok=True)
    _export_archive(repo, m["target_commit"], src)
    changed = git(repo, "diff", "--name-only", "-z", m["from_commit"], m["target_commit"]).split("\0")
    requirements_changed = "requirements.txt" in changed
    build_web = bool(
        (repo / "web/dist/index.html").is_file()
        and any(f == "VERSION" or f.startswith(("web/", "docs/screenshots/")) for f in changed)
    )
    site_binds = []
    site_dirs = []
    for idx, host_dir in enumerate(host_site_dirs or ()):
        host_path = Path(host_dir)
        if host_path.is_dir():
            mountpoint = root / f"site-{idx}"
            mountpoint.mkdir(mode=0o755, exist_ok=True)
            os.chmod(mountpoint, 0o755)
            site_binds.append((str(host_path), str(mountpoint)))
            site_dirs.append(str(mountpoint))
    prep_manifest = root / "prepare-manifest.json"
    stage_script = root / "runner.py"
    shutil.copyfile(Path(__file__), stage_script)
    os.chmod(stage_script, 0o644)
    save(prep_manifest, dict(
        id=key,
        target_commit=m["target_commit"],
        src=str(src),
        home=str(home),
        out=str(out),
        requirements_changed=requirements_changed,
        build_web=build_web,
        python=str(sandbox_python or m["python"]),
        site_dirs=site_dirs,
        npm=shutil.which("npm"),
    ))
    os.chmod(prep_manifest, 0o644)
    if owner_uid is not None and owner_gid is not None:
        _chown_tree(work, owner_uid, owner_gid)
        os.chmod(work, 0o700)
    return root, stage_script, prep_manifest, work, site_binds


def stage_migrate(m, folder, *, stage_root=None, owner_uid=None, owner_gid=None,
                  host_site_dirs=None, wheels_dir=None, sandbox_python=None):
    """Trusted offline migration staging: read-only candidate archive + isolated DB copy for PrivateNetwork=yes check."""
    repo = Path(m["repo"])
    key = m["id"]
    root = Path(stage_root) if stage_root else (Path(folder) / ("stage-db-" + key))
    if root.exists():
        shutil.rmtree(root)
    root.mkdir(mode=0o755, parents=True, exist_ok=True)
    os.chmod(root, 0o755)
    src = root / "src"
    _export_archive(repo, m["target_commit"], src)
    _chmod_world_readable(src)
    work = root / "work"
    home = work / "home"
    for d in (work, home):
        d.mkdir(parents=True, exist_ok=True)
    copy_path = work / "migration.db"
    try:
        src_conn = sqlite3.connect(Path(m["db"]).as_uri() + "?mode=ro", uri=True)
    except sqlite3.OperationalError:
        src_conn = sqlite3.connect(m["db"])
    with src_conn, sqlite3.connect(copy_path) as dst_conn:
        src_conn.backup(dst_conn)
    binds = []
    site_dirs = []
    wheels_mount = None
    if wheels_dir and Path(wheels_dir).is_dir():
        mp = root / "wheels"
        mp.mkdir(mode=0o755, exist_ok=True)
        for whl in sorted(Path(wheels_dir).glob("*.whl")):
            if whl.is_file() and not whl.is_symlink():
                dst_whl = mp / whl.name
                shutil.copyfile(whl, dst_whl)
                os.chmod(dst_whl, 0o644)
        os.chmod(mp, 0o755)
        wheels_mount = str(mp)
    else:
        for idx, host_dir in enumerate(host_site_dirs or ()):
            host_path = Path(host_dir)
            if host_path.is_dir():
                mountpoint = root / f"site-{idx}"
                mountpoint.mkdir(mode=0o755, exist_ok=True)
                os.chmod(mountpoint, 0o755)
                binds.append((str(host_path), str(mountpoint)))
                site_dirs.append(str(mountpoint))
    migrate_manifest = root / "migrate-manifest.json"
    stage_script = root / "runner.py"
    shutil.copyfile(Path(__file__), stage_script)
    os.chmod(stage_script, 0o644)
    save(migrate_manifest, dict(
        id=key,
        src=str(src),
        home=str(home),
        db_copy=str(copy_path),
        python=str(sandbox_python or m["python"]),
        site_dirs=site_dirs,
        wheels_dir=wheels_mount,
    ))
    os.chmod(migrate_manifest, 0o644)
    if owner_uid is not None and owner_gid is not None:
        _chown_tree(work, owner_uid, owner_gid)
        os.chmod(work, 0o700)
    return root, stage_script, migrate_manifest, work, binds


def run_prepare(pm):
    """Sandboxed build + app import smoke step: never receives customer DB copy or production paths."""
    src = Path(pm["src"])
    home = Path(pm["home"])
    out = Path(pm["out"])
    out.mkdir(parents=True, exist_ok=True)
    tmp_dir = home / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    python = pm["python"]
    site_dirs = list(pm.get("site_dirs") or [])
    path_parts = [os.defpath, str(Path(python).parent)]
    npm = pm.get("npm")
    if npm:
        path_parts.insert(0, str(Path(npm).parent))
    env = dict(
        PATH=os.pathsep.join(path_parts),
        HOME=str(home),
        TMPDIR=str(tmp_dir),
        PCA_WORKSPACE=str(home / "workspace"),
        PCA_DEVICE_DIR=str(home / "device"),
        PCA_DB=str(home / "scratch.db"),
        PCA_BUILD_COMMIT=str(pm.get("target_commit") or ""),
        GIT_TERMINAL_PROMPT="0",
        PIP_DISABLE_PIP_VERSION_CHECK="1",
    )
    if pm.get("requirements_changed"):
        venv_dir = home / "venv"
        run([python, "-m", "venv", str(venv_dir)], env=env)
        python = str(venv_dir / "bin/python")
        site_dirs = []
        wheels = out / "wheels"
        wheels.mkdir(parents=True, exist_ok=True)
        run([python, "-m", "pip", "wheel", "-w", str(wheels), "-r", "requirements.txt"],
            src, env, timeout=600)
        install(python, src, wheels, env)
    if pm.get("build_web"):
        if npm:
            run([npm, "ci"], src / "web", env, timeout=600)
            run([npm, "run", "build"], src / "web", env, timeout=600)
            if not (src / "web/dist/index.html").is_file():
                raise RuntimeError("Missing built index.html")
            shutil.move(str(src / "web/dist"), str(out / "web-dist"))
        else:
            save(out / "notice.json", "此设备网页未更新")
    import_paths = json.dumps([str(src), *site_dirs])
    run(
        [python, "-I", "-c",
         "import json, sys; sys.path[:0] = json.loads(sys.argv[1]); from core.server import create_app; create_app()",
         import_paths],
        src, env,
    )


def run_migrate(pm):
    """Offline (PrivateNetwork=yes) candidate DB migration smoke step."""
    src = Path(pm["src"])
    home = Path(pm["home"])
    tmp_dir = home / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    python = pm["python"]
    site_dirs = list(pm.get("site_dirs") or [])
    env = dict(
        PATH=os.defpath + os.pathsep + str(Path(python).parent),
        HOME=str(home),
        TMPDIR=str(tmp_dir),
        PCA_WORKSPACE=str(home / "workspace"),
        PCA_DEVICE_DIR=str(home / "device"),
        GIT_TERMINAL_PROMPT="0",
        PIP_DISABLE_PIP_VERSION_CHECK="1",
    )
    if pm.get("wheels_dir"):
        venv_dir = home / "venv"
        run([python, "-m", "venv", str(venv_dir)], env=env)
        python = str(venv_dir / "bin/python")
        site_dirs = []
        install(python, src, Path(pm["wheels_dir"]), env)
    import_paths = json.dumps([str(src), *site_dirs])
    run(
        [python, "-I", "-c",
         "import json, sys; sys.path[:0] = json.loads(sys.argv[1]); from core.store import Store; Store(sys.argv[2])",
         import_paths, pm["db_copy"]],
        src, env,
    )


def collect_prepare(stage_root, folder, key):
    """Trusted collector: strictly walks stage_root/work/out with O_NOFOLLOW to prevent symlink escape."""
    folder = Path(folder)
    wheels_dst = folder / ("wheels-" + key)
    web_dst = folder / ("web-dist-" + key)
    shutil.rmtree(wheels_dst, ignore_errors=True)
    shutil.rmtree(web_dst, ignore_errors=True)
    root_fd = _open_dir_nofollow(str(stage_root))
    try:
        try:
            work_fd = _open_dir_nofollow("work", dir_fd=root_fd)
        except FileNotFoundError:
            return
        try:
            try:
                out_fd = _open_dir_nofollow("out", dir_fd=work_fd)
            except FileNotFoundError:
                return
            try:
                try:
                    wheels_fd = _open_dir_nofollow("wheels", dir_fd=out_fd)
                except FileNotFoundError:
                    wheels_fd = None
                if wheels_fd is not None:
                    try:
                        wheels_dst.mkdir(parents=True, exist_ok=True)
                        for name in sorted(os.listdir(wheels_fd)):
                            if not name.endswith(".whl"):
                                raise RuntimeError("Invalid staged wheel artifact")
                            file_fd = _open_reg_nofollow(name, dir_fd=wheels_fd)
                            with os.fdopen(file_fd, "rb") as src_f, (wheels_dst / name).open("wb") as dst_f:
                                shutil.copyfileobj(src_f, dst_f)
                    finally:
                        os.close(wheels_fd)

                try:
                    web_fd = _open_dir_nofollow("web-dist", dir_fd=out_fd)
                except FileNotFoundError:
                    web_fd = None
                if web_fd is not None:
                    try:
                        _copy_tree_nofollow(web_fd, web_dst)
                    finally:
                        os.close(web_fd)
                    if not (web_dst / "index.html").is_file():
                        raise RuntimeError("Missing built index.html")

                try:
                    notice_fd = _open_reg_nofollow("notice.json", dir_fd=out_fd)
                except FileNotFoundError:
                    notice_fd = None
                if notice_fd is not None:
                    with os.fdopen(notice_fd, "rb") as nf:
                        raw = nf.read(65537)
                    if len(raw) > 65536:
                        raise RuntimeError("Invalid staged notice file")
                    notice = json.loads(raw.decode("utf-8"))
                    if isinstance(notice, str):
                        save(folder / ("notice-" + key + ".json"), notice)
            finally:
                os.close(out_fd)
        finally:
            os.close(work_fd)
    finally:
        os.close(root_fd)


def prepare(m, folder):
    if "src" in m and "out" in m:
        run_prepare(m)
        return
    stage_root, _, prep_manifest, _, _ = stage_prepare(m, folder)
    try:
        run_prepare(read(prep_manifest))
        collect_prepare(stage_root, folder, m["id"])
    finally:
        shutil.rmtree(stage_root, ignore_errors=True)
    if m.get("db") and m["db"] != ":memory:":
        wheels_dir = Path(folder) / ("wheels-" + m["id"])
        m_root, _, m_manifest, _, _ = stage_migrate(
            m, folder, wheels_dir=wheels_dir if wheels_dir.is_dir() else None
        )
        try:
            run_migrate(read(m_manifest))
        finally:
            shutil.rmtree(m_root, ignore_errors=True)


def install(python, tree, wheels, env=None):
    # pip wheel resolved the full dependency graph in preflight. Passing only
    # these artifacts also prevents direct-URL requirements from going online.
    artifacts = [str(p) for p in sorted(wheels.glob("*.whl"))]
    if artifacts:
        run([str(python), "-m", "pip", "install", "--no-index", "--no-deps", *artifacts],
            tree, env, timeout=600)


def health(m, folder, commit, *, require_new_epoch=True):
    deadline = time.monotonic() + m.get("health_timeout", 90)
    stable = None
    identity = None
    opener = build_opener(ProxyHandler({}))
    while time.monotonic() < deadline:
        try:
            pid = int(run(["systemctl", "show", "-p", "MainPID", "--value", m["service"]], timeout=3))
            running = read(folder / "running.json", {})
            epoch_ok = (not require_new_epoch) or (running["epoch"] != m["from_epoch"])
            if pid and running.get("pid") == pid and running["commit"] == commit and epoch_ok:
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


def _recovery_path(folder, key):
    return Path(folder) / ("recovery-" + key + ".json")


def _restore_persona_merge(m, started):
    workspace = Path(m.get("workspace") or Path(m["repo"]) / "workspace")
    migrations = workspace / ".migrations"
    snapshot = migrations / "pre-persona-merge"
    meta = read(snapshot / "meta.json")
    if started is None or not meta or meta["created_at"] < started:
        return
    # Service is stopped. Retain the snapshot until all replacements succeed so
    # recovery can repeat the entire restore after an interrupted switch.
    with tempfile.TemporaryDirectory(dir=migrations) as tmp:
        stage = Path(tmp)
        for name in ("personas", "agents"):
            if (snapshot / name).is_dir():
                shutil.copytree(snapshot / name, stage / name, symlinks=True)
        for name in ("persona-merge.json", "persona-aliases.json"):
            (migrations / name).unlink(missing_ok=True)
        for name in ("personas", "agents"):
            live = workspace / name
            if live.exists():
                live.rename(stage / ("old-" + name))
            if (stage / name).exists():
                (stage / name).rename(live)
        if m.get("db") and m["db"] != ":memory:":
            db = Path(m["db"])
            backup = db.with_name(db.name + ".pre-persona-merge.bak")
            if backup.is_file() and backup.stat().st_mtime >= started:
                with tempfile.TemporaryDirectory(dir=db.parent) as db_tmp:
                    restored = Path(db_tmp) / "restored.db"
                    shutil.copy2(backup, restored)
                    for suffix in ("-wal", "-shm", "-journal"):
                        Path(str(db) + suffix).unlink(missing_ok=True)
                    restored.replace(db)
        snapshot.rename(stage / "restored-snapshot")


def _rollback(m, folder, rec, cause):
    repo = Path(m["repo"])
    service = m["service"]
    mutating = bool(rec and rec.get("mutating"))
    backups = list((rec or {}).get("backups") or [])

    def ctl(action):
        run(["systemctl", action, service])

    try:
        ctl("stop")
        if mutating:
            git(repo, "reset", "--keep", m["from_commit"])
            for backup_raw, orig_raw in reversed(backups):
                backup = Path(backup_raw) if backup_raw else None
                original = Path(orig_raw)
                if backup is not None:
                    if backup.exists():
                        if original.exists():
                            shutil.rmtree(original)
                        backup.rename(original)
                else:
                    if original.exists():
                        shutil.rmtree(original)
        if git(repo, "rev-parse", "HEAD") != m["from_commit"]:
            raise RuntimeError("Checkout HEAD does not match from_commit; refusing to start unverified code")
        if mutating:
            _restore_persona_merge(m, rec.get("update_started_at"))
        subprocess.run(["systemctl", "reset-failed", service], capture_output=True, timeout=60, check=False, **_subproc_kwargs())
        ctl("start")
        health(m, folder, m["from_commit"], require_new_epoch=True)
        return ("rolled_back" if mutating else "failed"), cause
    except Exception as rollback_err:
        return "rollback_failed", redact(f"{cause}; {rollback_err}")


def _cleanup_staging(folder, key, *, keep_recovery=False):
    for prefix in ("web-dist-", "wheels-"):
        shutil.rmtree(Path(folder) / (prefix + key), ignore_errors=True)
    if not keep_recovery:
        _recovery_path(folder, key).unlink(missing_ok=True)


def switch(m, folder):
    repo = Path(m["repo"])
    jobfile = folder / "job.json"
    job = read(jobfile)
    if not job or job["id"] != m["id"] or job["phase"] != "switching":
        raise RuntimeError("Update job no longer owns the handoff")
    service = m["service"]
    rec_path = _recovery_path(folder, job["id"])
    signers = m.get("allowed_signers")
    gnupg = m.get("gpg_homedir")

    def ctl(action):
        run(["systemctl", action, service])

    rec = {"id": job["id"], "mutating": False, "backups": []}
    phase = "failed"
    error = None
    try:
        require_sig = m.get("verify_signature")
        if not isinstance(require_sig, bool):
            raise RuntimeError("Invalid update manifest: verify_signature must be a boolean")
        target = m["target_commit"]
        if require_sig and not verify_signature(repo, target, folder, allowed_signers=signers, gpg_homedir=gnupg):
            raise RuntimeError("Checkout changed: UNVERIFIED_SIGNATURE")
        ctl("stop")
        head = git(repo, "rev-parse", "HEAD")
        blocked = blockers(repo, target, folder, current=m["from_commit"], require_signature=require_sig,
                           allowed_signers=signers, gpg_homedir=gnupg)
        if head not in (m["disk_commit"], target) or blocked:
            raise RuntimeError("Checkout changed: " + ", ".join(blocked))
        rec["update_started_at"] = time.time()
        rec["mutating"] = True
        save(rec_path, rec)
        if head != target:
            git(repo, "merge", "--ff-only", "--no-overwrite-ignore", target)
        wheels = folder / ("wheels-" + job["id"])
        venv = repo / ".venv"
        if wheels.exists():
            backup = venv.with_name(".venv.bak-" + job["id"])
            if venv.exists():
                rec["backups"].append([str(backup), str(venv)])
                save(rec_path, rec)
                venv.rename(backup)
            else:
                rec["backups"].append([None, str(venv)])
                save(rec_path, rec)
            run([sys.executable, "-m", "venv", str(venv)])
            install(venv / "bin/python", repo, wheels)
        staged = folder / ("web-dist-" + job["id"])
        dist = repo / "web/dist"
        if staged.exists():
            backup = dist.with_name("dist.bak-" + job["id"])
            if dist.exists():
                rec["backups"].append([str(backup), str(dist)])
                save(rec_path, rec)
                dist.rename(backup)
            else:
                rec["backups"].append([None, str(dist)])
                save(rec_path, rec)
            shutil.move(str(staged), str(dist))
        ctl("start")
        health(m, folder, target, require_new_epoch=True)
        phase = "succeeded"
    except Exception as exc:
        error = redact(str(exc))
        phase, error = _rollback(m, folder, rec, error)
    job.update(phase=phase, error=error, error_code=phase.upper() if error else None,
               updated_at=time.time(), finished_at=time.time())
    save(jobfile, job)
    if phase == "succeeded":
        for backup_raw, _ in rec["backups"]:
            if backup_raw:
                shutil.rmtree(Path(backup_raw), ignore_errors=True)
    _cleanup_staging(folder, job["id"], keep_recovery=(phase == "rollback_failed"))


def recover(m, folder):
    """Independent crash-recovery entry point invoked by systemd ExecStopPost."""
    jobfile = folder / "job.json"
    job = read(jobfile)
    if not job or job.get("id") != m["id"] or job.get("phase") != "switching":
        return
    rec = read(_recovery_path(folder, job["id"]))
    phase, error = _rollback(m, folder, rec, "更新切换进程意外退出")
    job.update(phase=phase, error=error, error_code=phase.upper() if error else None,
               updated_at=time.time(), finished_at=time.time())
    save(jobfile, job)
    _cleanup_staging(folder, job["id"], keep_recovery=(phase == "rollback_failed"))


if __name__ == "__main__":
    action, manifest = sys.argv[1:]
    path = Path(manifest)
    if action in ("switch", "recover"):
        import fcntl
        with (path.parent / "apply.lock").open("a") as lockfile:
            fcntl.flock(lockfile, fcntl.LOCK_EX)
            fn = switch if action == "switch" else recover
            fn(read(path), path.parent)
    elif action == "prepare":
        prepare(read(path), path.parent)
    elif action == "migrate":
        run_migrate(read(path))
    else:
        raise SystemExit("Unknown update action")
