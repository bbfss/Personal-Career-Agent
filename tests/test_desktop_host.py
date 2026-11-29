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
