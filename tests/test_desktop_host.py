"""测试桌面端统一 Python Host（agent/remote 双模式、跨进程锁、X-PCA-Local 令牌与 stdin 优雅停服）。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from core.host import LockBusyError, ProcessLock, create_remote_app
from core.server import create_app


def test_process_lock_exclusive_and_release(tmp_path):
    lock_path = tmp_path / ".host.lock"
    l1 = ProcessLock(lock_path, meta={"mode": "agent"})
    l2 = ProcessLock(lock_path, meta={"mode": "remote"})
    l1.acquire()
    try:
        with pytest.raises(LockBusyError):
            l2.acquire()
    finally:
        l1.release()
    l2.acquire()
    l2.release()


def test_remote_app_shares_single_identity_and_rejects_inbound_and_enforces_local_token(tmp_path, monkeypatch):
    device_dir = tmp_path / "device"
    ws_dir = tmp_path / "ws"
    monkeypatch.setenv("PCA_DEVICE_DIR", str(device_dir))
    monkeypatch.setenv("PCA_WORKSPACE", str(ws_dir))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "agent.db"))
    monkeypatch.delenv("PCA_LOCAL_TOKEN", raising=False)

    # 1. Start remote mode first -> does NOT touch workspace or agent.db
    remote_app = create_remote_app()
    with TestClient(remote_app, client=("127.0.0.1", 50000)) as c_remote:
        info_r = c_remote.get("/api/env/info").json()
        assert "remote_only" in info_r["capabilities"]
        assert info_r["lan_pairing"] is False
        assert info_r["workspace_name"] is None
        assert not ws_dir.exists()
        assert not (tmp_path / "agent.db").exists()
        assert c_remote.get("/api/health").json()["mode"] == "remote"

        # Remote host rejects inbound tunnels
        class FakeChannel:
            closed = False

            def close(self):
                self.closed = True

        ch = FakeChannel()
        with pytest.raises(ValueError, match="Remote-only"):
            remote_app.state.pca.connector.incoming(None, ch, None)
        assert ch.closed is True

    # 2. Switch to agent mode on same PCA_DEVICE_DIR -> exact same device_id & public_key!
    agent_app = create_app()
    with TestClient(agent_app, client=("127.0.0.1", 50001)) as c_agent:
        info_a = c_agent.get("/api/env/info").json()
        assert info_a["device_id"] == info_r["device_id"]
        assert info_a["public_key"] == info_r["public_key"]
        assert "remote_only" not in info_a["capabilities"]
        assert info_a["lan_pairing"] is True

    # 3. PCA_LOCAL_TOKEN gates open_loopback on managed desktop runs
    monkeypatch.setenv("PCA_LOCAL_TOKEN", "secret-launch-token-123")
    remote_app_tok = create_remote_app()
    with TestClient(remote_app_tok, client=("127.0.0.1", 50002)) as c_tok:
        assert c_tok.get("/api/health").status_code == 401
        assert c_tok.get("/api/health", headers={"X-PCA-Local": "wrong"}).status_code == 401
        assert c_tok.get("/api/health", headers={"X-PCA-Local": "secret-launch-token-123"}).status_code == 200
        assert c_tok.get("/api/env/info", headers={"X-PCA-Local": "secret-launch-token-123"}).json()["access"] == "open"


@pytest.mark.parametrize("trigger", ["stop_cmd", "stdin_eof"])
def test_host_subprocess_ready_and_stdin_graceful_shutdown(tmp_path, trigger):
    env = {
        **os.environ,
        "PYTHONPATH": str(Path(__file__).resolve().parent.parent),
        "PCA_DEVICE_DIR": str(tmp_path / "device"),
        "PCA_LOCAL_TOKEN": "tok-subproc",
    }
    proc = subprocess.Popen(
        [sys.executable, "-m", "core.host", "--mode", "remote", "--host", "127.0.0.1", "--port", "0", "--watch-stdin"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    try:
        assert proc.stdout is not None and proc.stdin is not None
        deadline = time.monotonic() + 15
        ready = None
        while time.monotonic() < deadline:
            line = proc.stdout.readline()
            if not line:
                break
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if msg.get("event") == "ready":
                ready = msg
                break
        assert ready is not None, f"Host failed to emit ready: stderr={proc.stderr.read() if proc.stderr else ''}"
        assert ready["mode"] == "remote"
        assert isinstance(ready["port"], int) and ready["port"] > 0
        assert ready["device_id"]

        if trigger == "stop_cmd":
            proc.stdin.write(json.dumps({"cmd": "stop"}) + "\n")
            proc.stdin.flush()
        else:
            proc.stdin.close()

        rc = proc.wait(timeout=10)
        assert rc == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def test_prepare_graceful_stop_writes_updater_drain_state_and_stops_receiving(tmp_path):
    from types import SimpleNamespace
    from core.host import prepare_graceful_stop

    upd_folder = tmp_path / "update"
    upd_folder.mkdir()
    calls: list[str] = []

    class FakeChannels:
        def stop_receiving(self):
            calls.append("stop_receiving")

    class FakeDebouncer:
        def drain(self, store, turns, path, timeout=15.0):
            calls.append(f"drain:{path}")
            Path(path).write_text(json.dumps({"drained_at": 1, "pending": ["c-1"]}), encoding="utf-8")

    fake_app = SimpleNamespace(
        state=SimpleNamespace(
            pca=SimpleNamespace(
                remote_only=False,
                channels=FakeChannels(),
                debouncer=FakeDebouncer(),
                store=object(),
                updater=SimpleNamespace(folder=upd_folder),
            )
        )
    )
    prepare_graceful_stop(fake_app, drain_timeout=5.0)
    assert calls[0] == "stop_receiving"
    drain_file = upd_folder / "drain_state.json"
    assert calls[1] == f"drain:{drain_file}"
    assert json.loads(drain_file.read_text(encoding="utf-8"))["pending"] == ["c-1"]


def test_connector_ensure_genesis_initializes_fleet_when_switching_from_remote_to_agent(tmp_path):
    import asyncio
    from types import SimpleNamespace
    from core.access import DeviceAccess
    from core.connector import Connector, LOG, ManagedFleet

    device_dir = tmp_path / "device"
    access = DeviceAccess(device_dir)
    fleet = ManagedFleet(device_dir / "fleet.sqlite3")
    posted: list[tuple[str, str, dict]] = []
    synced = [0]

    async def scenario():
        async def fake_api(method, path, body=None):
            posted.append((method, path, body))
            return {"ok": True}

        async def fake_sync():
            synced[0] += 1

        # 1) Remote-only host skips genesis
        remote_state = SimpleNamespace(access=access, fleet=fleet, remote_only=True, store=None)
        remote_conn = Connector(SimpleNamespace(), remote_state)
        remote_conn.cloud.update(account_id="acc-1", access_token="tok-1")
        remote_conn.api = fake_api
        remote_conn.sync = fake_sync
        try:
            await remote_conn._ensure_genesis()
        finally:
            await remote_conn.close()
        assert posted == []

        # 2) Same signed-in device restarted in agent mode runs genesis automatically
        agent_state = SimpleNamespace(access=access, fleet=fleet, remote_only=False, store=None)
        agent_conn = Connector(SimpleNamespace(), agent_state)
        agent_conn.cloud.update(account_id="acc-1", access_token="tok-1")
        agent_conn.api = fake_api
        agent_conn.sync = fake_sync
        try:
            await agent_conn._ensure_genesis()
        finally:
            await agent_conn.close()

    asyncio.run(scenario())
    assert len(posted) == 1
    assert posted[0][0] == "POST" and posted[0][1] == LOG
    assert posted[0][2]["op"] == "genesis"
    assert synced[0] == 1


def test_host_subprocess_agent_mode_watch_stdin_ready_and_stop(tmp_path):
    """agent 模式在 --watch-stdin 管道保持打开时能正常完成 lifespan（含 Updater）并优雅停服。"""
    import urllib.request

    env = {
        **os.environ,
        "PYTHONPATH": str(Path(__file__).resolve().parent.parent),
        "PCA_DEVICE_DIR": str(tmp_path / "device"),
        "PCA_WORKSPACE": str(tmp_path / "workspace"),
        "PCA_DB": str(tmp_path / "console.db"),
        "PCA_LOCAL_TOKEN": "tok-agent-subproc",
    }
    proc = subprocess.Popen(
        [sys.executable, "-m", "core.host", "--mode", "agent", "--host", "127.0.0.1", "--port", "0", "--watch-stdin"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    try:
        assert proc.stdout is not None and proc.stdin is not None
        deadline = time.monotonic() + 20
        ready = None
        while time.monotonic() < deadline:
            line = proc.stdout.readline()
            if not line:
                break
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if msg.get("event") == "ready":
                ready = msg
                break
        assert ready is not None, f"Agent host failed to emit ready: stderr={proc.stderr.read() if proc.stderr else ''}"
        assert ready["mode"] == "agent"
        assert isinstance(ready["port"], int) and ready["port"] > 0

        req = urllib.request.Request(
            f"http://127.0.0.1:{ready['port']}/api/health",
            headers={"X-PCA-Local": "tok-agent-subproc"},
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        assert Path(payload["workspace"]).resolve() == (tmp_path / "workspace").resolve()

        proc.stdin.write(json.dumps({"cmd": "stop"}) + "\n")
        proc.stdin.flush()
        rc = proc.wait(timeout=10)
        assert rc == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def test_watch_stdin_detaches_fd0_so_child_subprocesses_do_not_inherit_control_pipe():
    """_watch_stdin_control 必须将控制管道从 fd 0 剥离，避免未指定 stdin 的子进程继承并死锁在父进程管道上。"""
    repo_root = str(Path(__file__).resolve().parent.parent)
    driver = (
        "import json, subprocess, sys, threading\n"
        "from core.host import _watch_stdin_control\n"
        "stopped = threading.Event()\n"
        "reasons = []\n"
        "def on_stop(r):\n"
        "    reasons.append(r)\n"
        "    stopped.set()\n"
        "_watch_stdin_control(on_stop)\n"
        "child = subprocess.run([sys.executable, '-c', 'import sys; print(repr(sys.stdin.read()))'], capture_output=True, text=True, timeout=5)\n"
        "print(json.dumps({'child_rc': child.returncode, 'child_out': child.stdout.strip()}), flush=True)\n"
        "assert stopped.wait(timeout=5), 'stop signal never arrived'\n"
        "print(json.dumps({'reasons': reasons}), flush=True)\n"
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", driver],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env={**os.environ, "PYTHONPATH": repo_root},
    )
    try:
        assert proc.stdin is not None and proc.stdout is not None
        first = json.loads(proc.stdout.readline())
        assert first["child_rc"] == 0
        # 子进程读 stdin 立即收到 devnull EOF，而不是阻塞等待父进程 stdin 管道
        assert first["child_out"] == "''"
        proc.stdin.write(json.dumps({"cmd": "stop"}) + "\n")
        proc.stdin.flush()
        second = json.loads(proc.stdout.readline())
        assert second["reasons"] == ["stdin_stop"]
        assert proc.wait(timeout=5) == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def test_updater_skips_git_for_non_checkout_dir(tmp_path, monkeypatch):
    """非 Git 仓库目录（如桌面打包 backend 目录）初始化 Updater 时不调用 git。"""
    from types import SimpleNamespace
    from core import updater

    called: list[tuple] = []

    def fail_git(*args, **kwargs):
        called.append(args)
        raise AssertionError("non-git directory should not invoke git")

    monkeypatch.setattr(updater, "local_git", fail_git)
    non_git_repo = tmp_path / "staged-backend"
    non_git_repo.mkdir()
    u = updater.Updater(non_git_repo, tmp_path / "device", SimpleNamespace(epoch=1), None, lambda _: 0)
    assert u.is_checkout is False
    assert u.current["commit"] is None
    assert u.current["dirty"] is False
    assert called == []
