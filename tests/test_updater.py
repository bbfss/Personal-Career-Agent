import json
import os
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from core import agent_loop, p3_types, update_runner as runner, updater
from core.server import InboundDebouncer, create_app
from core.store import Store


def git(repo, *args):
    return subprocess.check_output(["git", *args], cwd=repo, text=True, stderr=subprocess.PIPE).strip()


def commit(repo, message):
    git(repo, "add", "-A")
    git(repo, "commit", "-m", message)
    return git(repo, "rev-parse", "HEAD")


@pytest.fixture
def checkout(tmp_path, monkeypatch):
    for name in ("PCA_UPDATE_VERIFY_SIGNATURE", "PCA_UPDATE_ALLOWED_SIGNERS", "PCA_UPDATE_GPG_HOMEDIR"):
        monkeypatch.delenv(name, raising=False)
    for name in ("AUTHOR", "COMMITTER"):
        monkeypatch.setenv(f"GIT_{name}_NAME", "Updater Test")
        monkeypatch.setenv(f"GIT_{name}_EMAIL", "updater@example.test")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    key = tmp_path / "signing_key"
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True)
    pub = Path(str(key) + ".pub").read_text().strip()
    origin = tmp_path / "origin.git"
    author = tmp_path / "author"
    repo = tmp_path / "service"
    git(tmp_path, "init", "--bare", "-b", "main", str(origin))
    git(tmp_path, "clone", str(origin), str(author))
    git(author, "config", "gpg.format", "ssh")
    git(author, "config", "user.signingkey", str(key))
    git(author, "config", "commit.gpgsign", "true")
    (author / "VERSION").write_text("0.3.0\n")
    (author / ".gitignore").write_text("ignored\nweb/dist/\n.venv/\n")
    (author / "requirements.txt").write_text("")
    old = commit(author, "first release")
    git(author, "push", "origin", "main")
    git(tmp_path, "clone", str(origin), str(repo))
    (author / "VERSION").write_text("0.3.1\n")
    target = commit(author, "new release")
    git(author, "push", "origin", "main")
    store = Store(tmp_path / "real.db")
    gate = InboundDebouncer(lambda *_: None)
    u = updater.Updater(repo, tmp_path / "device", store, gate, agent_loop.active_turn_count)
    (u.folder / "allowed_signers").write_text(f"updater@example.test {pub}\n")
    monkeypatch.setattr(updater, "service_info", lambda: ("test.service", 8787))
    u.ready()
    yield SimpleNamespace(origin=origin, author=author, repo=repo, old=old, target=target, u=u, signing_key=key)
    gate.close()


def body(rt, **kw):
    return updater.ApplyBody(**(dict(expected_current=rt.old, target=rt.target, request_id="first") | kw))


def conflict(u, request, code):
    with pytest.raises(updater.Conflict) as err:
        u.apply(request)
    assert err.value.payload["code"] == code
    return err.value.payload["data"]


def test_version_and_release():
    for package in ("desktop", "web"):
        base = updater.ROOT / package
        assert json.loads((base / "package.json").read_text())["version"] == updater.VERSION
        lock = json.loads((base / "package-lock.json").read_text())
        assert lock["version"] == lock["packages"][""]["version"] == updater.VERSION
    tags = "\n".join("aa refs/tags/" + t for t in ("v4.1.2", "v4.11.0", "v99.1.1-rc1", "v99.2.0^{}"))
    for url in ("https://secret:token@github.com/owner/app.git", "git@github.com:owner/app.git"):
        assert updater.release(url, tags) == dict(version="4.11.0", tag="v4.11.0",
                                                 url="https://github.com/owner/app/releases/tag/v4.11.0")


def test_api_permissions_snapshot_and_cache(tmp_path, monkeypatch):
    for name, path in (("WORKSPACE", "ws"), ("DB", "db"), ("DEVICE_DIR", "device"), ("WEB_DIST", "dist")):
        monkeypatch.setenv("PCA_" + name, str(tmp_path / path))
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    for name in ("assets/build.json", "index.html"):
        (dist / name).write_text("{}")
    app = create_app()
    with TestClient(app, client=("127.0.0.1", 12)) as local, TestClient(app, client=("192.0.2.5", 12)) as remote:
        state = app.state.pca
        state.updater.cache["checked_at"] = time.time()
        info = remote.get("/api/env/info").json()
        assert set(info) == set("device_id name public_key version capabilities epoch platform access lan_pairing workspace_name".split())
        assert info["version"] == updater.VERSION and "update_v1" in info["capabilities"]
        for path in ("/index.html", "/nested", "/assets/build.json", "/api/update"):
            assert local.get(path).headers["Cache-Control"] == "no-store"
        preflight = local.options("/api/update", headers={"Origin": "https://foreign.test",
                                                         "Access-Control-Request-Method": "POST"})
        assert preflight.status_code == 200 and preflight.headers["Cache-Control"] == "no-store"
        for level in ("read", "operate"):
            code = local.post("/api/auth/pairings", json={"scopes": [level]}).json()["code"]
            session = remote.post("/api/auth/pair", json={"code": code, "client_label": "test", "scopes": [level]}).json()
            headers = {"Authorization": "Bearer " + session["token"]}
            assert remote.get("/api/update", headers=headers).status_code == 200
            assert remote.post("/api/update/check", headers=headers).status_code == (200 if level == "operate" else 403)
            pub = state.access.public_key
            sid = state.access.session_for_key(pub, "peer", level)
            ctx = p3_types.RemoteTunnelContext("account", p3_types.endpoint_fp_hex(p3_types.b64d(pub)),
                                               pub, sid, level, info["device_id"], 1)
            monkeypatch.setattr(state.fleet, "metadata", lambda: {"account_id": "account"})
            monkeypatch.setattr(state.fleet, "member_scope_for_device", lambda *_: level)

            async def tunnel(scope, receive, send):
                scope.setdefault("extensions", {})["pca.remote"] = ctx
                await app(scope, receive, send)

            peer = TestClient(tunnel, client=("192.0.2.6", 12))
            assert peer.get("/api/update").status_code == 200
            assert peer.post("/api/update/check").status_code == (200 if level == "operate" else 403)
            assert peer.get("/api/update", headers={"X-Target-Device-Id": "other"}).status_code == 421
            peer.close()
        for response, status in (
            (remote.get("/api/update"), 401),
            (local.post("/api/update/check", headers={"Origin": "https://foreign.test"}), 403),
            (local.get("/api/update", headers={"X-Target-Device-Id": "other"}), 421),
            (local.post("/api/update/apply", json={"request_id": "a", "expected_current": "a"*40,
                                                  "target": "b"*40, "command": "touch bad"}), 422),
        ):
            assert response.status_code == status
            assert set(response.json()) == {"detail", "code", "data"}
            assert response.headers["Cache-Control"] == "no-store"


def test_checks_merge_and_back_off(checkout, monkeypatch):
    u = checkout.u
    real = u.discover
    entered, finish = threading.Event(), threading.Event()
    calls = []
    def fetch():
        calls.append(1)
        entered.set()
        assert finish.wait(5)
        return real()
    monkeypatch.setattr(u, "discover", fetch)
    assert u.check()["checking"]
    assert entered.wait(5)
    with ThreadPoolExecutor(4) as pool:
        futures = [pool.submit(u.check, True) for _ in range(4)]
        finish.set()
        snapshots = [f.result() for f in futures]
    assert len(calls) == 1
    snap = snapshots[0]
    latest = snap["latest"]
    assert latest == dict(commit=checkout.target, version="0.3.1", behind=1,
                          changes=[dict(commit=checkout.target, subject="new release")])
    assert snap["current"]["commit"] == checkout.old
    monkeypatch.setattr(u, "discover", lambda: (_ for _ in ()).throw(updater.RemoteError("REMOTE_AUTH")))
    u.cache["checked_at"] -= 1801
    failure = u.check(True)
    assert failure["latest"] == latest and failure["check_error"]["code"] == "REMOTE_AUTH"
    assert not u.check()["checking"]
    assert runner.read(u.cachefile)["retry_at"] > time.time()


def test_blockers_and_git_merge_protection(checkout, tmp_path, monkeypatch):
    r = checkout
    def blocked():
        return runner.blockers(r.repo, target, r.u.folder)
    (r.author / "ignored").write_text("new")
    git(r.author, "add", "-f", "ignored")
    target = commit(r.author, "add ignored path")
    git(r.author, "push", "origin", "main")
    r.u.check(True)
    (r.repo / "untracked").write_text("local")
    assert not blocked()
    (r.repo / "ignored").write_text("mine")
    assert blocked() == ["IGNORED_CONFLICT"]
    with pytest.raises(RuntimeError):
        runner.git(r.repo, "merge", "--ff-only", "--no-overwrite-ignore", target)
    assert (r.repo / "ignored").read_text() == "mine"
    (r.repo / "ignored").unlink()
    (r.repo / "VERSION").write_text("edit")
    assert "LOCAL_CHANGES" in blocked()
    commit(r.repo, "local history")
    git(r.repo, "switch", "-c", "other")
    (r.repo / ".git/index.lock").touch()
    assert {"DIVERGED", "GIT_BUSY", "WRONG_BRANCH"} <= set(blocked())
    monkeypatch.setattr(shutil, "disk_usage", lambda _: SimpleNamespace(free=1))
    assert "LOW_DISK" in blocked()
    assert runner.blockers(tmp_path, target, r.u.folder) == ["NOT_GIT"]


@pytest.mark.parametrize(("value", "enabled"), [
    ("1", True), (" TRUE ", True), ("Yes", True), ("on", True),
    ("", False), ("0", False), ("other", False),
])
def test_signature_verification_setting(monkeypatch, value, enabled):
    monkeypatch.setenv("PCA_UPDATE_VERIFY_SIGNATURE", value)
    assert runner.signature_verification_enabled() is enabled
    assert runner.signature_verification_enabled(not enabled) is not enabled


def test_signature_verification_fail_closed(checkout, tmp_path, monkeypatch):
    r = checkout
    monkeypatch.setenv("PCA_UPDATE_VERIFY_SIGNATURE", "1")
    r.u.check(True)
    assert runner.verify_signature(r.repo, r.target, r.u.folder)
    # Fail closed when trust store is absent.
    signers = r.u.folder / "allowed_signers"
    saved_signers = signers.read_text()
    signers.unlink()
    assert "UNVERIFIED_SIGNATURE" in runner.blockers(r.repo, r.target, r.u.folder)
    data = conflict(r.u, body(r), "UPDATE_BLOCKED")
    assert any(b["code"] == "UNVERIFIED_SIGNATURE" for b in data["blockers"])
    signers.write_text(saved_signers)

    # Unsigned commit must be rejected.
    (r.author / "unsigned.txt").write_text("unsigned\n")
    git(r.author, "add", "unsigned.txt")
    git(r.author, "commit", "--no-gpg-sign", "-m", "unsigned release")
    unsigned_sha = git(r.author, "rev-parse", "HEAD")
    git(r.author, "push", "origin", "main")
    r.u.check(True, force=True)
    assert "UNVERIFIED_SIGNATURE" in runner.blockers(r.repo, unsigned_sha, r.u.folder)
    assert not runner.verify_signature(r.repo, unsigned_sha, r.u.folder)

    # Commit signed by an untrusted SSH key must be rejected.
    rogue_key = tmp_path / "rogue_key"
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(rogue_key)], check=True)
    (r.author / "rogue.txt").write_text("rogue\n")
    git(r.author, "add", "rogue.txt")
    git(r.author, "-c", f"user.signingkey={rogue_key}", "commit", "-S", "-m", "rogue signed")
    rogue_sha = git(r.author, "rev-parse", "HEAD")
    git(r.author, "push", "origin", "main")
    r.u.check(True, force=True)
    assert "UNVERIFIED_SIGNATURE" in runner.blockers(r.repo, rogue_sha, r.u.folder)

    # GPG keyring verification when gpg is available (use short /tmp dir to stay within gpg-agent sun_path limit).
    if shutil.which("gpg"):
        import tempfile
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="pca-gpg-") as gnupg:
            os.chmod(gnupg, 0o700)
            gpg_env = {**os.environ, "GNUPGHOME": gnupg}
            subprocess.run(
                ["gpg", "--batch", "--passphrase", "", "--quick-gen-key", "Updater GPG <updater@example.test>", "default", "default", "never"],
                env=gpg_env, check=True, capture_output=True,
            )
            (r.author / "gpg.txt").write_text("gpg\n")
            git(r.author, "add", "gpg.txt")
            subprocess.run(
                ["git", "-c", "gpg.format=openpgp", "-c", "user.signingkey=updater@example.test",
                 "-c", f"gpg.program={shutil.which('gpg')}", "commit", "-S", "-m", "gpg signed"],
                cwd=r.author, env=gpg_env, check=True, capture_output=True,
            )
            gpg_sha = git(r.author, "rev-parse", "HEAD")
            git(r.author, "push", "origin", "main")
            r.u.check(True, force=True)
            signers.unlink()
            monkeypatch.setenv("PCA_UPDATE_GPG_HOMEDIR", gnupg)
            assert runner.verify_signature(r.repo, gpg_sha, r.u.folder)
            assert not runner.verify_signature(r.repo, rogue_sha, r.u.folder)


def test_conflicts_idempotency_and_downloaded_target(checkout, monkeypatch):
    r = checkout
    u = r.u
    assert set(conflict(u, body(r, expected_current="f"*40), "CURRENT_CHANGED")) == {"current", "snapshot"}
    assert set(conflict(u, body(r, target=r.old), "ALREADY_CURRENT")) == {"snapshot"}
    before = u.check(True)["latest"]["commit"]
    (r.author / "VERSION").write_text("0.3.2")
    r.target = commit(r.author, "release after first check")
    git(r.author, "push", "origin", "main")
    moved = conflict(u, body(r, target=before), "TARGET_MOVED")
    assert set(moved) == {"latest", "snapshot"} and moved["latest"]["commit"] == r.target
    monkeypatch.setattr(updater, "service_info", lambda: None)
    data = conflict(u, body(r), "UPDATE_BLOCKED")
    assert data["blockers"][0]["code"] == "UNMANAGED"
    assert "--no-overwrite-ignore" in data["snapshot"]["apply"]["command"]
    git(r.repo, "merge", "--ff-only", r.target)
    monkeypatch.setattr(updater, "service_info", lambda: ("test.service", 8787))
    hold = threading.Event()
    def worker(job, disk_commit, lockfile):
        with lockfile:
            assert disk_commit == job["target_commit"]
            hold.wait(5)
    monkeypatch.setattr(u, "work", worker)
    try:
        job = u.apply(body(r))
        assert u.apply(body(r)) == job
        assert conflict(u, body(r, request_id="second"), "UPDATE_RUNNING") == {"job": job}
    finally:
        hold.set()
        u.worker.join()
    assert u.snapshot()["job"]["phase"] == "interrupted"


def test_drain_and_replay(checkout):
    u = checkout.u
    store = u.store
    path = u.folder / "drain_state.json"
    fired = []
    gate = InboundDebouncer(lambda cid, ver: fired.append(cid), debounce=.05)
    gate.schedule("timer", 1)
    assert gate.pending_count()
    store.save_draft("d", "rider", "text", {}, None, {})
    assert gate.claim_draft(store, "d", "rider")
    assert store.sending_draft_count() == 1
    with pytest.raises(TimeoutError):
        gate.drain(store, agent_loop.active_turn_count, path, timeout=0)
    gate.schedule("held", 1)
    assert "held" not in fired
    with pytest.raises(Exception, match="排空草稿"):
        gate.claim_draft(store, "another", "rider")
    gate.resume()
    store.finalize_draft_sent("d", "rider")
    assert store.sending_draft_count() == 0
    held = threading.Event()
    gate.start_reply(lambda: held.wait(5))
    with pytest.raises(TimeoutError):
        gate.drain(store, agent_loop.active_turn_count, path, timeout=0)
    store.ensure_conversation("late")
    store.add_message("late", "customer", "waiting")
    gate.schedule("late", store.turn_version("late"))
    held.set()
    gate.drain(store, agent_loop.active_turn_count, path, timeout=2)
    assert set(fired) == {"held", "timer"}
    assert runner.read(path)["pending"] == ["late"]
    for cid in ("late", "human"):
        store.ensure_conversation(cid)
        store.add_message(cid, "customer", "more")
    store.set_status("human", "human")
    recovered = []
    # Add a second post-drain contact to verify cross-process durable SQLite message IDs
    # (new Store starts turn_version at 0!) prevent double-replay after partial completion + rollback.
    store.ensure_conversation("late2")
    store.add_message("late2", "customer", "second")
    fresh_store = Store(store.path)  # fresh Store has turn_version == 0 for both contacts!
    assert fresh_store.turn_version("late") == 0 and store.turn_version("late") > 0
    fresh_gate = InboundDebouncer(lambda cid, v: recovered.append(cid), debounce=0)
    u_fresh = updater.Updater(checkout.repo, u.folder.parent, fresh_store, fresh_gate, agent_loop.active_turn_count)
    u_fresh.ready()
    assert recovered == ["late", "late2"]
    assert path.exists()
    # Acknowledge only "late" on fresh_store (using SQLite message_id), then simulate rollback into Store #3!
    u_fresh.acknowledge_catchup("late", msg_id=fresh_store.latest_customer_message_id("late"))
    assert runner.read(path)["pending"] == ["late2"]
    recovered.clear()
    rollback_store = Store(store.path)
    u_rb = updater.Updater(checkout.repo, u.folder.parent, rollback_store, fresh_gate, agent_loop.active_turn_count)
    u_rb.ready()
    assert recovered == ["late2"]
    u_rb.acknowledge_catchup("late2", msg_id=rollback_store.latest_customer_message_id("late2"))
    assert not path.exists()
    recovered.clear()
    u_rb.ready()
    assert recovered == []
    fresh_gate.close()
    gate.close()


def test_drain_preserves_deferred_and_gates_human_outbound(tmp_path, monkeypatch):
    for name, path in (("WORKSPACE", "ws"), ("DB", "db.sqlite"), ("DEVICE_DIR", "device")):
        monkeypatch.setenv("PCA_" + name, str(tmp_path / path))
    monkeypatch.setenv("PCA_INBOUND_DEBOUNCE", "5.0")
    app = create_app()
    with TestClient(app, client=("127.0.0.1", 12)) as client:
        S = app.state.pca
        cid = client.post("/api/contacts", json={"name": "张三"}).json()["id"]
        S.store.add_message(cid, "customer", "在吗")
        ver = S.store.turn_version(cid)
        # Window 1: during drain, manual agent_reply / post_message / send_draft / post_file return 409
        # and MUST NOT wipe _deferred[cid].
        draft = S.store.save_draft("d1", cid, "待发草稿", {}, None, {})
        S.debouncer._draining = True
        S.debouncer.schedule(cid, ver)
        assert cid in S.debouncer._deferred
        assert client.post(f"/api/contacts/{cid}/agent/reply").status_code == 409
        assert cid in S.debouncer._deferred
        assert client.post(f"/api/contacts/{cid}/messages", json={"text": "人工回复"}).status_code == 409
        assert cid in S.debouncer._deferred
        assert client.post(f"/api/contacts/{cid}/drafts/{draft['id']}/send", json={"text": "发送"}).status_code == 409
        assert cid in S.debouncer._deferred
        assert client.post(f"/api/contacts/{cid}/files", json={"path": "nope.txt"}).status_code == 409
        assert cid in S.debouncer._deferred

        # Complete drain: deferred contact is persisted in drain_state.json.
        drain_path = S.updater.folder / "drain_state.json"
        S.debouncer.drain(S.store, agent_loop.active_turn_count, drain_path, timeout=2)
        assert runner.read(drain_path)["pending"] == [cid]

        # Window 2: after ready() schedules a 5s timer, drain_state.json stays on disk so rollback before timer
        # fires does not drop the pending message; once acknowledged, drain_state.json is removed.
        S.debouncer.resume()
        S.debouncer.cancel(cid)
        S.updater.ready()
        assert drain_path.exists()
        assert S.debouncer.pending(cid)
        S.debouncer.cancel(cid)
        assert drain_path.exists()  # still durable for next boot after rollback!
        S.updater.acknowledge_catchup(cid, msg_id=S.store.latest_customer_message_id(cid))
        assert not drain_path.exists()

        # Window 3: in-flight human outbound post_message & post_file block drain(), AND a new customer
        # inbound arriving during the in-flight send MUST NOT be wiped by cancel_debounce() when send finishes!
        entered = threading.Event()
        release = threading.Event()
        orig_send = S.channels.bound_channels("human")["web"].send_text

        def slow_send(self_ch, contact_id, text):
            entered.set()
            assert release.wait(5)
            return orig_send(contact_id, text)

        from core.channels_adapter import WebChannel
        monkeypatch.setattr(WebChannel, "send_text", slow_send)
        drain_done = threading.Event()

        def do_post():
            resp = client.post(f"/api/contacts/{cid}/messages", json={"text": "正在发送"})
            assert resp.status_code == 200

        t_send = threading.Thread(target=do_post)
        t_send.start()
        assert entered.wait(5)
        t_drain = threading.Thread(target=lambda: (S.debouncer.drain(S.store, agent_loop.active_turn_count, drain_path, timeout=5), drain_done.set()))
        t_drain.start()
        time.sleep(0.2)
        assert not drain_done.is_set()
        release.set()
        t_send.join(5)
        t_drain.join(5)
        assert drain_done.is_set()
        S.debouncer.resume()

        # Regression for Round-2 Finding 1: file send starts before drain; drain begins; new inbound arrives
        # on the SAME contact during file send; when file send finishes, _deferred[cid] MUST survive!
        (S.ws.files_dir / "doc.txt").parent.mkdir(parents=True, exist_ok=True)
        (S.ws.files_dir / "doc.txt").write_text("hello")
        f_entered = threading.Event()
        f_release = threading.Event()
        orig_send_file = WebChannel.send_file

        def slow_send_file(self_ch, contact_id, rel, caption=""):
            f_entered.set()
            assert f_release.wait(5)
            return orig_send_file(self_ch, contact_id, rel, caption)

        monkeypatch.setattr(WebChannel, "send_file", slow_send_file)
        f_drain_done = threading.Event()
        t_file = threading.Thread(target=lambda: client.post(f"/api/contacts/{cid}/files", json={"path": "doc.txt"}))
        t_file.start()
        assert f_entered.wait(5)
        t_fdrain = threading.Thread(target=lambda: (S.debouncer.drain(S.store, agent_loop.active_turn_count, drain_path, timeout=5), f_drain_done.set()))
        t_fdrain.start()
        time.sleep(0.15)
        assert S.debouncer._draining and not f_drain_done.is_set()
        # New customer message arrives while file send is still in flight and drain has started!
        S.store.add_message(cid, "customer", "发文件期间的新消息")
        new_ver = S.store.turn_version(cid)
        new_mid = S.store.latest_customer_message_id(cid)
        S.debouncer.schedule(cid, version=new_ver)
        f_release.set()
        t_file.join(5)
        t_fdrain.join(5)
        assert f_drain_done.is_set()
        persisted = runner.read(drain_path)
        assert persisted["pending"] == [cid]
        assert persisted["message_ids"][cid] == new_mid
        S.debouncer.resume()


@pytest.mark.parametrize("outcome", ["succeeded", "rolled_back", "unstable", "rollback_failed"])
def test_independent_switch_process(checkout, tmp_path, outcome):
    r = checkout
    r.u.check(True)
    folder = r.u.folder
    key = "abc"
    dist = r.repo / "web/dist"
    dist.mkdir(parents=True)
    (dist / "index.html").write_text("old")
    staged = folder / ("web-dist-" + key)
    staged.mkdir()
    (staged / "index.html").write_text("new")
    db = Path(r.u.store.path)
    with sqlite3.connect(db) as conn:
        conn.execute("CREATE TABLE runner_test(value)")
    # Simulate manager commands while using real Git, a loopback HTTP listener
    # and a new isolated Python process executing the copied runner.
    if outcome == "rolled_back":
        (r.repo / ".venv").mkdir()
        (r.repo / ".venv/original").write_text(str(r.repo / ".venv"))
        (folder / ("wheels-" + key)).mkdir()
    ctl = tmp_path / "systemctl"
    ctl.write_text("""#!/usr/bin/env python3
import json, os, pathlib, sqlite3, subprocess, sys
path = pathlib.Path(os.environ['TEST_MANIFEST'])
m = json.loads(path.read_text())
if sys.argv[1] == 'start':
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=m['repo'], text=True).strip()
    outcome = os.environ['OUTCOME']
    if commit == m['target_commit']:
        with sqlite3.connect(m['db']) as conn:
            conn.execute("INSERT INTO runner_test VALUES ('new')")
    if outcome == 'rollback_failed' or (outcome == 'rolled_back' and commit == m['target_commit']):
        sys.exit(1)
    (path.parent / 'running.json').write_text(json.dumps(dict(pid=42, epoch='fresh', commit=commit)))
elif sys.argv[1] == 'show':
    counter = path.parent / 'first-poll'
    if os.environ['OUTCOME'] == 'unstable' and json.loads((path.parent / 'running.json').read_text())['commit'] == m['target_commit']:
        print('0' if counter.exists() else '42')
        counter.touch()
    else:
        print('42')
""")
    ctl.chmod(0o755)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            assert self.path == "/api/env/info"
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"epoch":"fresh"}')
        def log_message(self, *args):
            pass

    http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server = threading.Thread(target=http.serve_forever, daemon=True)
    server.start()
    manifest = folder / "manifest.json"
    runner.save(manifest, dict(id=key, repo=str(r.repo), service="mock.service", port=http.server_port,
                from_commit=r.old, disk_commit=r.old, target_commit=r.target, from_epoch="old",
                db=str(db), stability_seconds=.1, health_timeout=3, verify_signature=False))
    runner.save(r.u.jobfile, dict(id=key, phase="switching"))
    script = folder / "runner.py"
    shutil.copyfile(runner.__file__, script)
    try:
        subprocess.run([sys.executable, "-I", str(script), "switch", str(manifest)], check=True, timeout=30,
                       env={**os.environ, "PATH": str(tmp_path) + os.pathsep + os.environ["PATH"],
                            "TEST_MANIFEST": str(manifest), "OUTCOME": outcome})
    finally:
        http.shutdown()
        server.join()
        http.server_close()
    assert runner.read(r.u.jobfile)["phase"] == ("rolled_back" if outcome == "unstable" else outcome)
    if outcome == "rolled_back":
        assert (r.repo / ".venv/original").read_text() == str(r.repo / ".venv")
    assert git(r.repo, "rev-parse", "HEAD") == (r.target if outcome == "succeeded" else r.old)
    assert (dist / "index.html").read_text() == ("new" if outcome == "succeeded" else "old")
    with sqlite3.connect(db) as conn:
        assert conn.execute("SELECT value FROM runner_test").fetchall() == [("new",)]


def test_prepare_uses_scratch_app_and_database_copy(checkout, monkeypatch):
    r = checkout
    (r.author / "web").mkdir()
    (r.author / "web/package.json").write_text("{}")
    package = r.author / "core"
    package.mkdir()
    (package / "__init__.py").touch()
    (package / "server.py").write_text("""
import os, sqlite3
def create_app():
    assert "PCA_REAL_TEST_SECRET" not in os.environ
    with sqlite3.connect(os.environ["PCA_DB"]) as db:
        assert not db.execute("SELECT name FROM sqlite_master").fetchall()
""")
    (package / "store.py").write_text("""
import sqlite3
def Store(path):
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT COUNT(*) FROM conversations").fetchone() == (1,)
        db.execute("DROP TABLE conversations")
""")
    target = commit(r.author, "preflight target")
    git(r.author, "push", "origin", "main")
    r.u.check(True)
    r.u.store.ensure_conversation("keep")
    monkeypatch.setenv("PCA_REAL_TEST_SECRET", "sentinel")
    m = dict(repo=str(r.repo), id="prep", from_commit=r.old, target_commit=target,
             python=sys.executable, db=r.u.store.path)
    folder = r.u.folder
    runner.prepare(m, folder)
    assert r.u.store.conversation("keep")
    assert not (folder / "wheels-prep").exists()
    assert not (folder / "web-dist-prep").exists()
    assert not (folder / "worktree-prep").exists()
    (r.repo / "web/dist").mkdir(parents=True)
    (r.repo / "web/dist/index.html").write_text("old UI")
    monkeypatch.setattr(shutil, "which", lambda _: None)
    runner.prepare(m, folder)
    assert runner.read(folder / "notice-prep.json") == "此设备网页未更新"
    assert (r.repo / "web/dist/index.html").read_text() == "old UI"
    false = next(path for path in ("/usr/bin/false", "/bin/false") if Path(path).exists())
    monkeypatch.setattr(shutil, "which", lambda _: false)
    with pytest.raises(RuntimeError):
        runner.prepare(m, folder)
    assert str(folder / "worktree-prep") not in git(r.repo, "worktree", "list", "--porcelain")
    assert git(r.repo, "rev-parse", "HEAD") == r.old


@pytest.mark.parametrize("require_sig", [False, True])
def test_handoff_failure_reopens_gate(checkout, monkeypatch, require_sig):
    r = checkout
    (r.u.folder / "gnupg").mkdir(mode=0o700)
    if require_sig:
        monkeypatch.setenv("PCA_UPDATE_VERIFY_SIGNATURE", "1")
    else:
        monkeypatch.setattr(runner, "trust_config", lambda *a, **kw: pytest.fail("unexpected trust lookup"))
    r.u.check(True)
    before = runner.run
    seen_preflight = []
    seen_migrate = []
    seen_updater = []

    def run(args, *pos, **kw):
        if args[0] != "systemd-run":
            return before(args, *pos, **kw)
        if "--wait" in args:
            assert "MemoryMax=1G" in args and "Nice=10" in args
            assert "ProtectSystem=strict" in args
            assert "PrivateDevices=yes" in args and "PrivateTmp=yes" in args
            assert "NoNewPrivileges=yes" in args and "CapabilityBoundingSet=" in args
            assert any(a.startswith("ReadWritePaths=") for a in args)
            if os.getuid() == 0:
                assert "ProtectHome=yes" in args
                assert any(a.startswith("User=") and a != "User=0" for a in args)
            if "--unit=pca-preflight-test.service" in args:
                seen_preflight.append(list(args))
                pm = runner.read(Path(args[-1]))
                assert "db_copy" not in pm  # networked build step must NEVER receive customer DB copy!
            elif "--unit=pca-preflight-db-test.service" in args:
                seen_migrate.append(list(args))
                assert "PrivateNetwork=yes" in args  # DB migration check must have ZERO network!
            else:
                raise AssertionError(f"Unexpected preflight unit: {args}")
            return ""
        seen_updater.append(list(args))
        assert "--unit=pca-updater-test.service" in args
        assert "TimeoutStopSec=180" in args
        assert any(a.startswith("ExecStopPost=") and " recover " in a for a in args)
        m = runner.read(Path(args[-1]))
        assert m["verify_signature"] is require_sig
        assert m["allowed_signers"] == (str(r.u.folder / "allowed_signers") if require_sig else None)
        assert m["gpg_homedir"] == (str(r.u.folder / "gnupg") if require_sig else None)
        assert runner.read(r.u.folder / "drain_state.json")["drained_at"] > 0
        r.u.gate.schedule("requeue", 1)
        raise RuntimeError("handoff failed")

    monkeypatch.setattr(runner, "run", run)
    assert r.u.apply(body(r))["phase"] == "preparing"
    r.u.worker.join(5)
    assert seen_preflight and seen_migrate and seen_updater
    assert r.u.job()["phase"] == "failed"
    assert r.u.gate.pending("requeue")
    assert not (r.u.folder / "drain_state.json").exists()
    assert git(r.repo, "rev-parse", "HEAD") == r.old


def test_inaccessible_paths_blocks_non_home_customer_dirs(tmp_path):
    # Even outside /root and /home, workspace/data/device/.git must be explicitly hidden.
    base = Path("/tmp/pca-nonhome-test-" + str(os.getpid()))
    try:
        repo = base / "repo"
        (repo / ".git").mkdir(parents=True)
        ws = base / "customer_ws"
        ws.mkdir()
        device = base / "device"
        device.mkdir()
        db_dir = base / "db_dir"
        db_dir.mkdir()
        db = db_dir / "console.db"
        db.touch()
        stage = base / "stage"
        stage.mkdir()
        args = updater._inaccessible_paths(
            stage, [], repo, device, str(db), ws, protect_home=True,
        )
        blocked = {a.split("=", 1)[1] for a in args if a.startswith("InaccessiblePaths=")}
        assert f"-{ws.resolve()}" in blocked
        assert f"-{(repo / '.git').resolve()}" in blocked
        assert f"-{device.resolve()}" in blocked
        assert f"-{db_dir.resolve()}" in blocked
    finally:
        shutil.rmtree(base, ignore_errors=True)


@pytest.mark.parametrize(("require_sig", "signed"), [(False, False), (True, True), (True, False)])
def test_signature_policy_survives_clean_switch_env(checkout, tmp_path, monkeypatch, require_sig, signed):
    r = checkout
    folder = r.u.folder
    signers = None
    if require_sig:
        monkeypatch.setenv("PCA_UPDATE_VERIFY_SIGNATURE", "1")
        signers = str(tmp_path / "external_allowed_signers")
        (folder / "allowed_signers").rename(signers)
        monkeypatch.setenv("PCA_UPDATE_ALLOWED_SIGNERS", signers)
    else:
        assert (folder / "allowed_signers").is_file()
        (folder / "gnupg").mkdir(mode=0o700)
    target = r.target
    if not signed:
        git(r.author, "commit", "--allow-empty", "--no-gpg-sign", "-m", "unsigned update")
        target = git(r.author, "rev-parse", "HEAD")
        git(r.author, "push", "origin", "main")
    apply = r.u.check(True)["apply"]
    rejected = require_sig and not signed
    assert apply["ready"] is (not rejected)
    assert [b["code"] for b in apply["blockers"]] == (["UNVERIFIED_SIGNATURE"] if rejected else [])
    key = "envsig"
    ctl = tmp_path / "systemctl"
    ctl.write_text("""#!/usr/bin/env python3
import json, os, pathlib, subprocess, sys
path = pathlib.Path(os.environ['TEST_MANIFEST'])
m = json.loads(path.read_text())
if sys.argv[1] == 'start':
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=m['repo'], text=True).strip()
    (path.parent / 'running.json').write_text(json.dumps(dict(pid=88, epoch='env-fresh', commit=commit)))
elif sys.argv[1] == 'show':
    print('88')
""")
    ctl.chmod(0o755)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"epoch":"env-fresh"}')
        def log_message(self, *args):
            pass

    http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server = threading.Thread(target=http.serve_forever, daemon=True)
    server.start()
    manifest = folder / "manifest.json"
    runner.save(manifest, dict(
        id=key, repo=str(r.repo), service="mock.service", port=http.server_port,
        from_commit=r.old, disk_commit=r.old, target_commit=target, from_epoch="old",
        db=str(r.u.store.path), stability_seconds=.1, health_timeout=3,
        verify_signature=require_sig, allowed_signers=signers, gpg_homedir=None,
    ))
    runner.save(r.u.jobfile, dict(id=key, phase="switching"))
    script = folder / "runner.py"
    shutil.copyfile(runner.__file__, script)
    # Strip PCA_UPDATE_* from child env just like a systemd transient unit!
    clean_child_env = {k: v for k, v in os.environ.items() if not k.startswith("PCA_UPDATE_")}
    clean_child_env["PATH"] = str(tmp_path) + os.pathsep + clean_child_env["PATH"]
    clean_child_env["TEST_MANIFEST"] = str(manifest)
    try:
        subprocess.run([sys.executable, "-I", str(script), "switch", str(manifest)],
                       check=True, timeout=30, env=clean_child_env)
    finally:
        http.shutdown()
        server.join()
        http.server_close()
    job = runner.read(r.u.jobfile)
    assert job["phase"] == ("failed" if rejected else "succeeded")
    if rejected:
        assert "UNVERIFIED_SIGNATURE" in job["error"]
    assert git(r.repo, "rev-parse", "HEAD") == (r.old if rejected else target)


@pytest.mark.parametrize("bad_value", ["__MISSING__", None, 0, "", "true"])
def test_switch_rejects_missing_or_non_bool_verify_signature(checkout, tmp_path, bad_value):
    r = checkout
    git(r.author, "commit", "--allow-empty", "--no-gpg-sign", "-m", "unsigned target")
    target = git(r.author, "rev-parse", "HEAD")
    git(r.author, "push", "origin", "main")
    r.u.check(True, force=True)
    folder = r.u.folder
    key = "badmanifest"
    ctl = tmp_path / "systemctl"
    ctl.write_text("""#!/usr/bin/env python3
import json, os, pathlib, subprocess, sys
path = pathlib.Path(os.environ['TEST_MANIFEST'])
m = json.loads(path.read_text())
if sys.argv[1] == 'start':
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=m['repo'], text=True).strip()
    (path.parent / 'running.json').write_text(json.dumps(dict(pid=89, epoch='bad-manifest-fresh', commit=commit)))
elif sys.argv[1] == 'show':
    print('89')
""")
    ctl.chmod(0o755)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"epoch":"bad-manifest-fresh"}')
        def log_message(self, *args):
            pass

    http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server = threading.Thread(target=http.serve_forever, daemon=True)
    server.start()
    manifest = folder / "manifest.json"
    data = dict(
        id=key, repo=str(r.repo), service="mock.service", port=http.server_port,
        from_commit=r.old, disk_commit=r.old, target_commit=target, from_epoch="old",
        db=str(r.u.store.path), stability_seconds=.1, health_timeout=3,
        allowed_signers=str(folder / "allowed_signers"), gpg_homedir=None,
    )
    if bad_value != "__MISSING__":
        data["verify_signature"] = bad_value
    runner.save(manifest, data)
    runner.save(r.u.jobfile, dict(id=key, phase="switching"))
    script = folder / "runner.py"
    shutil.copyfile(runner.__file__, script)
    clean_child_env = {k: v for k, v in os.environ.items() if not k.startswith("PCA_UPDATE_")}
    clean_child_env["PATH"] = str(tmp_path) + os.pathsep + clean_child_env["PATH"]
    clean_child_env["TEST_MANIFEST"] = str(manifest)
    try:
        subprocess.run([sys.executable, "-I", str(script), "switch", str(manifest)],
                       check=True, timeout=30, env=clean_child_env)
    finally:
        http.shutdown()
        server.join()
        http.server_close()
    job = runner.read(r.u.jobfile)
    assert job["phase"] == "failed"
    assert "verify_signature must be a boolean" in job["error"]
    assert git(r.repo, "rev-parse", "HEAD") == r.old


@pytest.mark.parametrize("action", ["switch", "recover"])
def test_rollback_refuses_start_when_disk_head_mismatches_from_commit(checkout, tmp_path, action):
    r = checkout
    r.u.check(True)
    # Fast-forward disk checkout to target while running service is still on r.old.
    git(r.repo, "merge", "--ff-only", r.target)
    assert git(r.repo, "rev-parse", "HEAD") == r.target
    # Revoke trust so strict switch rejects target before mutating; recover has no recovery file.
    (r.u.folder / "allowed_signers").unlink()
    folder = r.u.folder
    key = "disktarget-" + action
    log_file = tmp_path / "ctl.log"
    ctl = tmp_path / "systemctl"
    ctl.write_text("""#!/usr/bin/env python3
import os, sys
with open(os.environ['CTL_LOG'], 'a') as f:
    f.write(sys.argv[1] + '\\n')
""")
    ctl.chmod(0o755)
    manifest = folder / "manifest.json"
    runner.save(manifest, dict(
        id=key, repo=str(r.repo), service="mock.service", port=1,
        from_commit=r.old, disk_commit=r.target, target_commit=r.target, from_epoch="old",
        db=str(r.u.store.path), stability_seconds=.1, health_timeout=1,
        verify_signature=True, allowed_signers=None, gpg_homedir=None,
    ))
    runner.save(r.u.jobfile, dict(id=key, phase="switching"))
    script = folder / "runner.py"
    shutil.copyfile(runner.__file__, script)
    clean_child_env = {k: v for k, v in os.environ.items() if not k.startswith("PCA_UPDATE_")}
    clean_child_env["PATH"] = str(tmp_path) + os.pathsep + clean_child_env["PATH"]
    clean_child_env["CTL_LOG"] = str(log_file)
    subprocess.run([sys.executable, "-I", str(script), action, str(manifest)],
                   check=True, timeout=30, env=clean_child_env)
    job = runner.read(r.u.jobfile)
    assert job["phase"] == "rollback_failed"
    assert "from_commit" in job["error"]
    if action == "switch":
        assert "UNVERIFIED_SIGNATURE" in job["error"]
    actions = log_file.read_text().splitlines()
    assert "stop" in actions
    assert "start" not in actions


def test_apply_generated_manifest_switches_unsigned_target_in_clean_env(checkout, tmp_path, monkeypatch):
    r = checkout
    assert (r.u.folder / "allowed_signers").is_file()
    (r.u.folder / "gnupg").mkdir(mode=0o700)
    git(r.author, "commit", "--allow-empty", "--no-gpg-sign", "-m", "unsigned e2e target")
    unsigned_sha = git(r.author, "rev-parse", "HEAD")
    git(r.author, "push", "origin", "main")
    snap = r.u.check(True, force=True)
    assert snap["latest"]["commit"] == unsigned_sha
    assert snap["apply"]["ready"] is True
    assert snap["apply"]["blockers"] == []

    ctl = tmp_path / "systemctl"
    ctl.write_text("""#!/usr/bin/env python3
import json, os, pathlib, subprocess, sys
path = pathlib.Path(os.environ['TEST_MANIFEST'])
m = json.loads(path.read_text())
if sys.argv[1] == 'start':
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=m['repo'], text=True).strip()
    (path.parent / 'running.json').write_text(json.dumps(dict(pid=91, epoch='e2e-fresh', commit=commit)))
elif sys.argv[1] == 'show':
    print('91')
""")
    ctl.chmod(0o755)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"epoch":"e2e-fresh"}')
        def log_message(self, *args):
            pass

    http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server = threading.Thread(target=http.serve_forever, daemon=True)
    server.start()
    monkeypatch.setattr(updater, "service_info", lambda: ("mock.service", http.server_port))
    before = runner.run
    handoff = {}

    def fake_run(args, *pos, **kw):
        if args[0] != "systemd-run":
            return before(args, *pos, **kw)
        if "--wait" not in args:
            handoff["script"] = Path(args[-3])
            handoff["manifest"] = Path(args[-1])
        return ""

    monkeypatch.setattr(runner, "run", fake_run)
    try:
        assert r.u.apply(body(r, target=unsigned_sha))["phase"] == "preparing"
        r.u.worker.join(10)
        assert not r.u.worker.is_alive()
        assert "manifest" in handoff and handoff["manifest"].is_file()
        m = runner.read(handoff["manifest"])
        assert m["verify_signature"] is False
        assert m["allowed_signers"] is None
        assert m["gpg_homedir"] is None
        assert m["target_commit"] == unsigned_sha
        clean_child_env = {k: v for k, v in os.environ.items() if not k.startswith("PCA_UPDATE_")}
        clean_child_env["PATH"] = str(tmp_path) + os.pathsep + clean_child_env["PATH"]
        clean_child_env["TEST_MANIFEST"] = str(handoff["manifest"])
        subprocess.run([sys.executable, "-I", str(handoff["script"]), "switch", str(handoff["manifest"])],
                       check=True, timeout=60, env=clean_child_env)
    finally:
        http.shutdown()
        server.join()
        http.server_close()

    job = runner.read(r.u.jobfile)
    assert job["phase"] == "succeeded"
    assert git(r.repo, "rev-parse", "HEAD") == unsigned_sha


def test_pre_stop_crash_recovery_restarts_service_and_requires_new_epoch(checkout, tmp_path):
    r = checkout
    r.u.check(True)
    folder = r.u.folder
    key = "prestop"
    log_file = tmp_path / "ctl.log"
    ctl = tmp_path / "systemctl"
    ctl.write_text("""#!/usr/bin/env python3
import json, os, pathlib, subprocess, sys
path = pathlib.Path(os.environ['TEST_MANIFEST'])
m = json.loads(path.read_text())
with open(os.environ['CTL_LOG'], 'a') as f:
    f.write(sys.argv[1] + '\\n')
if sys.argv[1] == 'start':
    epoch = os.environ['SERVED_EPOCH']
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=m['repo'], text=True).strip()
    (path.parent / 'running.json').write_text(json.dumps(dict(pid=99, epoch=epoch, commit=commit)))
elif sys.argv[1] == 'reset-failed':
    sys.exit(1)
elif sys.argv[1] == 'show':
    print('99')
""")
    ctl.chmod(0o755)
    served_epoch = ["old"]

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps({"epoch": served_epoch[0]}).encode())
        def log_message(self, *args):
            pass

    http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server = threading.Thread(target=http.serve_forever, daemon=True)
    server.start()
    manifest = folder / "manifest.json"
    runner.save(manifest, dict(
        id=key, repo=str(r.repo), service="mock.service", port=http.server_port,
        from_commit=r.old, disk_commit=r.old, target_commit=r.target, from_epoch="old",
        db=str(r.u.store.path), stability_seconds=.1, health_timeout=1.0,
    ))
    script = folder / "runner.py"
    shutil.copyfile(runner.__file__, script)
    base_env = {**os.environ, "PATH": str(tmp_path) + os.pathsep + os.environ["PATH"],
                "TEST_MANIFEST": str(manifest), "CTL_LOG": str(log_file)}
    try:
        # Case 1: Old process was NOT restarted (same epoch 'old') -> recover MUST fail closed as rollback_failed!
        runner.save(r.u.jobfile, dict(id=key, phase="switching"))
        subprocess.run([sys.executable, "-I", str(script), "recover", str(manifest)],
                       check=True, timeout=30, env={**base_env, "SERVED_EPOCH": "old"})
        assert runner.read(r.u.jobfile)["phase"] == "rollback_failed"
        actions = log_file.read_text().splitlines()
        assert "stop" in actions and "start" in actions

        # Case 2: Old process restarted cleanly with fresh epoch -> recover marks failed and old service is non-draining!
        log_file.write_text("")
        served_epoch[0] = "restarted-fresh"
        runner.save(r.u.jobfile, dict(id=key, phase="switching"))
        subprocess.run([sys.executable, "-I", str(script), "recover", str(manifest)],
                       check=True, timeout=30, env={**base_env, "SERVED_EPOCH": "restarted-fresh"})
        assert runner.read(r.u.jobfile)["phase"] == "failed"
        actions = log_file.read_text().splitlines()
        assert actions.index("stop") < actions.index("start")
    finally:
        http.shutdown()
        server.join()
        http.server_close()


def test_switch_crash_recovery_rolls_back_git_and_backups(checkout, tmp_path):
    r = checkout
    r.u.check(True)
    folder = r.u.folder
    key = "crash1"
    dist = r.repo / "web/dist"
    dist.mkdir(parents=True)
    (dist / "index.html").write_text("old-ui")
    venv = r.repo / ".venv"
    venv.mkdir()
    (venv / "marker").write_text("old-venv")
    # Simulate crash mid-switch AFTER git merge & .venv/dist renames, leaving job in switching!
    git(r.repo, "merge", "--ff-only", r.target)
    venv_bak = venv.with_name(".venv.bak-" + key)
    venv.rename(venv_bak)
    venv.mkdir()
    (venv / "marker").write_text("partial-new-venv")
    dist_bak = dist.with_name("dist.bak-" + key)
    dist.rename(dist_bak)
    dist.mkdir()
    (dist / "index.html").write_text("partial-new-ui")
    # Also include a backup entry recorded BEFORE rename happened (backup does not exist) — must NOT delete untouched dir!
    untouched = r.repo / "untouched-dir"
    untouched.mkdir()
    (untouched / "keep.txt").write_text("safe")
    runner.save(folder / ("recovery-" + key + ".json"), dict(
        id=key, mutating=True,
        backups=[
            [str(venv_bak), str(venv)],
            [str(dist_bak), str(dist)],
            [str(r.repo / "untouched.bak"), str(untouched)],
        ],
    ))

    ctl = tmp_path / "systemctl"
    ctl.write_text("""#!/usr/bin/env python3
import json, os, pathlib, subprocess, sys
path = pathlib.Path(os.environ['TEST_MANIFEST'])
m = json.loads(path.read_text())
if sys.argv[1] == 'start':
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=m['repo'], text=True).strip()
    (path.parent / 'running.json').write_text(json.dumps(dict(pid=77, epoch='recovered-epoch', commit=commit)))
elif sys.argv[1] == 'reset-failed':
    # Real systemd 255 exits 1 when resetting a unit that is cleanly stopped (not failed).
    sys.exit(1)
elif sys.argv[1] == 'show':
    print('77')
""")
    ctl.chmod(0o755)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"epoch":"recovered-epoch"}')
        def log_message(self, *args):
            pass

    http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server = threading.Thread(target=http.serve_forever, daemon=True)
    server.start()
    manifest = folder / "manifest.json"
    runner.save(manifest, dict(id=key, repo=str(r.repo), service="mock.service", port=http.server_port,
                from_commit=r.old, disk_commit=r.old, target_commit=r.target, from_epoch="old",
                db=str(r.u.store.path), stability_seconds=.1, health_timeout=3))
    runner.save(r.u.jobfile, dict(id=key, phase="switching"))
    script = folder / "runner.py"
    shutil.copyfile(runner.__file__, script)
    try:
        subprocess.run([sys.executable, "-I", str(script), "recover", str(manifest)], check=True, timeout=30,
                       env={**os.environ, "PATH": str(tmp_path) + os.pathsep + os.environ["PATH"],
                            "TEST_MANIFEST": str(manifest)})
        # Second recover call after job is already terminal must be a strict no-op.
        job_after = runner.read(r.u.jobfile)
        subprocess.run([sys.executable, "-I", str(script), "recover", str(manifest)], check=True, timeout=30,
                       env={**os.environ, "PATH": str(tmp_path) + os.pathsep + os.environ["PATH"],
                            "TEST_MANIFEST": str(manifest)})
    finally:
        http.shutdown()
        server.join()
        http.server_close()

    assert job_after["phase"] == "rolled_back"
    assert runner.read(r.u.jobfile) == job_after
    assert git(r.repo, "rev-parse", "HEAD") == r.old
    assert (dist / "index.html").read_text() == "old-ui"
    assert (venv / "marker").read_text() == "old-venv"
    assert (untouched / "keep.txt").read_text() == "safe"
    assert not (folder / ("recovery-" + key + ".json")).exists()


def test_collect_prepare_rejects_symlinks(tmp_path):
    # Case 1: symlink file inside web-dist
    stage = tmp_path / "stage1"
    out = stage / "work/out/web-dist"
    out.mkdir(parents=True)
    secret = tmp_path / "secret.txt"
    secret.write_text("topsecret")
    (out / "index.html").symlink_to(secret)
    with pytest.raises(RuntimeError, match="non-regular|symlink"):
        runner.collect_prepare(stage, tmp_path / "folder1", "k1")

    # Case 2: work/out ITSELF replaced with a symlink pointing outside the sandbox!
    stage2 = tmp_path / "stage2"
    (stage2 / "work").mkdir(parents=True)
    outside = tmp_path / "outside"
    (outside / "web-dist").mkdir(parents=True)
    (outside / "web-dist/index.html").write_text("exfiltrated")
    (stage2 / "work/out").symlink_to(outside)
    with pytest.raises(RuntimeError, match="symlink|non-directory"):
        runner.collect_prepare(stage2, tmp_path / "folder2", "k2")
    assert not (tmp_path / "folder2/web-dist-k2").exists()


def test_systemd_admission(monkeypatch):
    pid = os.getpid()
    props = f"MainPID={pid}\nRestart=always\nExecStart={{ argv[]=/usr/bin/python -m uvicorn core.server:app --port 3210 ; }}"
    monkeypatch.setattr(Path, "read_text", lambda _: "0::/system.slice/device.service\n")
    monkeypatch.setattr(shutil, "which", lambda _: "/usr/bin/systemd-run")
    monkeypatch.setattr(os, "geteuid", lambda: 0, raising=False)
    monkeypatch.setattr(runner, "run", lambda _: props)
    assert updater.service_info() == ("device.service", 3210)
    env_props = f"MainPID={pid}\nRestart=always\nExecStart={{ argv[]=/bin/bash scripts/dev.sh ; }}\nEnvironment=FOO=1 PORT=9090 BAR=2"
    monkeypatch.setattr(runner, "run", lambda _: env_props)
    assert updater.service_info() == ("device.service", 9090)
    for bad in (props.replace("always", "on-failure"), props.replace(str(pid), "0", 1)):
        monkeypatch.setattr(runner, "run", lambda _, value=bad: value)
        assert updater.service_info() is None
    monkeypatch.setattr(os, "geteuid", lambda: 1000)
    def no_permission(args):
        if args[0] == "pkcheck":
            raise RuntimeError("denied")
        return props
    monkeypatch.setattr(runner, "run", no_permission)
    assert updater.service_info() is None


@pytest.mark.skipif(os.name != "posix", reason="Linux deployment preflight")
def test_preflight_stages_offline_wheels(checkout):
    r = checkout
    wheel = "probe_pkg-1.0-py3-none-any.whl"
    with zipfile.ZipFile(r.author / wheel, "w") as z:
        z.writestr("probe_pkg.py", "verified = True\n")
        dist = "probe_pkg-1.0.dist-info/"
        z.writestr(dist + "METADATA", "Metadata-Version: 2.1\nName: probe-pkg\nVersion: 1.0\n")
        z.writestr(dist + "WHEEL", "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n")
        z.writestr(dist + "RECORD", "")
    (r.author / "requirements.txt").write_text("./" + wheel + "\n")
    core = r.author / "core"
    core.mkdir()
    (core / "server.py").write_text("import probe_pkg\ndef create_app(): assert probe_pkg.verified\n")
    target = commit(r.author, "local wheel")
    git(r.author, "push", "origin", "main")
    r.u.check(True)
    runner.prepare(dict(repo=str(r.repo), id="offline", from_commit=r.old, target_commit=target,
                        python=sys.executable, db=":memory:"), r.u.folder)
    assert (r.u.folder / "wheels-offline" / wheel).is_file()
    assert not (r.repo / ".venv").exists()


def test_cache_invalidation_intermediate_disk_and_rollback_clear(checkout):
    r = checkout
    r.u.check(True)
    # Simulate stale cache from a previous commit after restart.
    stale_cache = runner.read(r.u.cachefile)
    stale_cache["base_commit"] = "0" * 40
    runner.save(r.u.cachefile, stale_cache)
    restarted = updater.Updater(r.repo, r.u.folder.parent, r.u.store, r.u.gate, lambda _: 0)
    assert restarted.cache["latest"] is None
    assert restarted.cache["checked_at"] is None

    # Intermediate disk commit between running commit and origin/main must surface an explicit blocker.
    (r.author / "extra.txt").write_text("more\n")
    third = commit(r.author, "third")
    git(r.author, "push", "origin", "main")
    git(r.repo, "merge", "--ff-only", r.target)  # disk is at r.target, running is r.old, origin/main is third
    snap = r.u.check(True, force=True)
    assert snap["latest"]["commit"] == third
    assert snap["disk_commit"] == r.target
    assert snap["apply"]["ready"] is False
    assert any("磁盘代码与运行版本不一致" in b["message"] for b in snap["apply"]["blockers"])

    # rollback_failed stays sticky on from/target commit, and clears once cleanly booted onto a third commit.
    runner.save(r.u.jobfile, dict(
        id="rb1", request_id="req-rb1", from_commit=r.old, from_version="0.3.0",
        target_commit=r.target, target_version="0.3.1", phase="rollback_failed",
        error="boom", error_code="ROLLBACK_FAILED", web_notice=None,
        started_at=1.0, updated_at=2.0, finished_at=2.0,
    ))
    same_commit = updater.Updater(r.repo, r.u.folder.parent, r.u.store, r.u.gate, lambda _: 0)
    same_commit.ready()
    assert runner.read(r.u.jobfile)["phase"] == "rollback_failed"

    git(r.repo, "merge", "--ff-only", third)
    recovered = updater.Updater(r.repo, r.u.folder.parent, r.u.store, r.u.gate, lambda _: 0)
    recovered.ready()
    assert not r.u.jobfile.exists()


@pytest.mark.parametrize("current_update", [True, False])
def test_rollback_restores_only_this_updates_persona_merge(tmp_path, monkeypatch, current_update):
    from core.agent_registry import Staff
    ws = tmp_path / "custom-workspace"
    directory = ws / "agents/employee"
    directory.mkdir(parents=True)
    (directory / "agent.yaml").write_text("persona_id: original\n")
    version = ws / "personas/original/versions/v0"
    version.mkdir(parents=True)
    (version / "model.yaml").write_text("model: original-model\n")
    db = tmp_path / "custom.db"
    store = Store(db)
    store.create_import_batch("history", "original", "", staff_name="", file_names=[])
    started = time.time()
    Staff(ws, store)
    store._db.close()
    if not current_update:
        started = time.time() + 1
    manifest = dict(repo=str(tmp_path), workspace=str(ws), db=str(db), service="svc", from_commit="old")
    rec = dict(mutating=True, update_started_at=started)
    monkeypatch.setattr(runner, "git", lambda *args: "old")
    monkeypatch.setattr(runner.subprocess, "run", lambda *args, **kw: None)
    def ctl(args):
        if args[1] == "start":
            assert (version / "model.yaml").exists() == current_update
            assert ("persona_id" in (directory / "agent.yaml").read_text()) == current_update
            assert (ws / ".migrations/persona-aliases.json").exists() != current_update
            with sqlite3.connect(db) as conn:
                pid, = conn.execute("SELECT persona_id FROM import_batches").fetchone()
                assert pid == ("original" if current_update else "employee")
    monkeypatch.setattr(runner, "run", ctl)
    monkeypatch.setattr(runner, "health", lambda *args, **kw: None)
    assert runner._rollback(manifest, tmp_path, rec, "health failed")[0] == "rolled_back"
    if current_update:
        store = Store(db)
        assert Staff(ws, store).version_model("employee", "v0")["model"] == "original-model"
        assert store.list_import_batches("employee")


def test_first_rollout_allows_old_runner_and_supports_new_runner_rollback(tmp_path):
    from core.agent_registry import Staff, prepare_release_persona_merge
    # 1) Old runner (missing update_started_at) still upgrades smoothly and creates pre-migration snapshot.
    old_ws = tmp_path / "old-workspace"
    old_src = old_ws / "personas/old/versions/v0"
    old_src.mkdir(parents=True)
    (old_src / "persona.md").write_text("original")
    device = tmp_path / "device"
    updates = device / "update"
    updates.mkdir(parents=True)
    runner.save(updates / "job.json", dict(id="update", phase="switching"))
    rec = updates / "recovery-update.json"
    runner.save(rec, dict(mutating=True))
    assert prepare_release_persona_merge(old_ws, device) is None
    assert (old_ws / "agents/old/versions/v0/persona.md").read_text() == "original"
    assert (old_ws / ".migrations/pre-persona-merge/personas/old/versions/v0/persona.md").read_text() == "original"

    # 2) New runner (with update_started_at) returns started timestamp so DB backup & rollback engage.
    ws = tmp_path / "workspace"
    src = ws / "personas/old/versions/v0"
    src.mkdir(parents=True)
    (src / "persona.md").write_text("original")
    db = tmp_path / "console.db"
    with sqlite3.connect(db) as conn:
        conn.execute("CREATE TABLE legacy(value)")
    started = time.time()
    runner.save(rec, dict(mutating=True, update_started_at=started))
    store = Store(db, persona_merge_started_at=prepare_release_persona_merge(ws, device))
    Staff(ws, store)
    with sqlite3.connect(str(db) + ".pre-persona-merge.bak") as backup:
        assert backup.execute("SELECT name FROM sqlite_master ORDER BY name").fetchall() == [("legacy",)]
