"""测试附近设备自动发现（LAN UDP + Tailscale Peer）与 UU 远程风格 9 位设备码 + 6 位动态访问密码。"""

from __future__ import annotations

import hashlib
import json
import socket
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from core import access


def test_access_code_lifecycle_temp_vs_persistent_and_rate_limit(tmp_path: Path):
    acc = access.DeviceAccess(tmp_path)
    info = acc.access_code_info()
    assert info["enabled"] is True
    assert len(info["device_code"]) == 9 and info["device_code"].isdigit() and info["device_code"][0] != "0"
    assert len(info["password"]) == 6
    expected_hash = hashlib.sha256(
        f"pca-dc-v1:{info['device_code']}:{info['password']}".encode("utf-8")
    ).hexdigest()
    assert info["password_hash"] == expected_hash

    # 默认走临时会话（24h）
    temp_res = acc.exchange(
        access.Exchange(code=f"{info['password'][:3]} {info['password'][3:]}".lower(), client_label="临时 Mac"),
        source_key="10.0.0.5",
    )
    assert temp_res["temporary"] is True
    assert temp_res["expires_at"] is not None
    assert "operate" in temp_res["scopes"]

    # 勾选长期信任且允许持久时签发长期会话
    perm_res = acc.exchange(
        access.Exchange(
            code=info["password"],
            device_code=f"{info['device_code'][:3]} {info['device_code'][3:6]} {info['device_code'][6:]}",
            client_label="长期信任电脑",
            persistent=True,
        ),
        source_key="10.0.0.5",
    )
    assert perm_res["temporary"] is False
    assert perm_res["expires_at"] is None

    # 显式传入错误设备码时拒绝
    with pytest.raises(HTTPException) as exc:
        acc.exchange(
            access.Exchange(code=info["password"], device_code="999999999", client_label="错码"),
            source_key="10.0.0.9",
        )
    assert exc.value.status_code == 401

    # 同一 IP 连续 5 次输错触发 429 限流
    for _ in range(4):
        with pytest.raises(HTTPException) as e:
            acc.exchange(access.Exchange(code="BAD000", client_label="暴力试探"), source_key="10.0.0.9")
        assert e.value.status_code == 401
    with pytest.raises(HTTPException) as locked:
        acc.exchange(access.Exchange(code=info["password"], client_label="锁定期正确码"), source_key="10.0.0.9")
    assert locked.value.status_code == 429

    # 刷新密码后立即清除锁定且旧密码失效
    rotated = acc.update_access_code(access.AccessCodeUpdate(refresh_password=True))
    assert rotated["device_code"] == info["device_code"]
    assert rotated["password"] != info["password"]
    ok_after_rot = acc.exchange(
        access.Exchange(code=rotated["password"], client_label="刷新后重连"),
        source_key="10.0.0.9",
    )
    assert ok_after_rot["token"]

    # 关闭设备码连接后立即拒绝
    acc.update_access_code(access.AccessCodeUpdate(enabled=False))
    with pytest.raises(HTTPException) as disabled:
        acc.exchange(access.Exchange(code=rotated["password"], client_label="已关闭"), source_key="10.0.0.10")
    assert disabled.value.status_code == 401


def test_lan_discovery_udp_roundtrip(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("PCA_BIND_HOST", "0.0.0.0")
    monkeypatch.delenv("PCA_DISABLE_LAN_DISCOVERY", raising=False)
    acc = access.DeviceAccess(tmp_path)
    acc.name = "测试 MacBook"
    state = SimpleNamespace(access=acc, remote_only=False)

    # 挑一个空闲 UDP 端口做真实环回测试，避免与其他进程冲突
    probe_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    probe_sock.bind(("127.0.0.1", 0))
    test_port = probe_sock.getsockname()[1]
    probe_sock.close()

    responder = access.LanDiscoveryResponder(state, port=8787, discovery_port=test_port)
    assert responder.start() is True
    try:
        # 模拟发现客户端直接向本机 UDP 端口发探测包并检查协议响应
        client = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        client.settimeout(1.0)
        try:
            client.sendto(json.dumps({"t": "pca-discover-req", "nonce": "abc123"}).encode(), ("127.0.0.1", test_port))
            data, _ = client.recvfrom(4096)
            msg = json.loads(data.decode("utf-8"))
            assert msg["t"] == "pca-discover-res"
            assert msg["nonce"] == "abc123"
            assert msg["device_id"] == acc.device_id
            assert msg["name"] == "测试 MacBook"
            assert msg["device_code"] == acc.access_code_info()["device_code"]
            assert "password" not in msg  # 严禁在局域网广播明文密码
        finally:
            client.close()
    finally:
        responder.stop()


def test_list_tailscale_peers_parses_online_nodes(monkeypatch: pytest.MonkeyPatch):
    sample = {
        "BackendState": "Running",
        "Self": {"DNSName": "self.tail.ts.net.", "TailscaleIPs": ["100.64.0.1"]},
        "Peer": {
            "k1": {
                "Online": True,
                "HostName": "vps-prod",
                "DNSName": "vps-prod.tail.ts.net.",
                "TailscaleIPs": ["100.64.0.2", "fd7a:115c::2"],
                "OS": "linux",
            },
            "k2": {
                "Online": False,
                "HostName": "offline-pc",
                "DNSName": "offline-pc.tail.ts.net.",
                "TailscaleIPs": ["100.64.0.3"],
                "OS": "windows",
            },
        },
    }
    monkeypatch.setattr(access, "_tailscale_executable", lambda: "/usr/bin/tailscale")
    monkeypatch.setattr(
        subprocess,
        "run",
        lambda *a, **kw: subprocess.CompletedProcess(a[0], 0, stdout=json.dumps(sample), stderr=""),
    )
    running, peers = access.list_tailscale_peers()
    assert running is True
    assert len(peers) == 1
    assert peers[0]["dns_name"] == "vps-prod.tail.ts.net"
    assert peers[0]["ips"] == ["100.64.0.2"]
    assert peers[0]["os"] == "linux"


def test_nearby_pair_request_popup_approval_and_single_claim(tmp_path: Path):
    acc = access.DeviceAccess(tmp_path)

    # 1. 附近设备发起免密弹窗请求
    created = acc.create_pair_request(
        access.PairRequestCreate(client_label="黄十七的MacBook", platform="mac", persistent=False),
        source_ip="192.168.1.42",
    )
    req_id = created["request_id"]
    poll_secret = created["poll_secret"]
    assert len(created["verify_code"]) == 4 and created["verify_code"].isdigit()

    # 宿主机列表可见（且绝不暴露 poll_secret / poll_hash）
    pending = acc.list_pair_requests()
    assert len(pending) == 1
    assert pending[0]["id"] == req_id
    assert pending[0]["client_label"] == "黄十七的MacBook"
    assert pending[0]["source_ip"] == "192.168.1.42"
    assert pending[0]["verify_code"] == created["verify_code"]
    assert "poll_secret" not in pending[0] and "poll_hash" not in pending[0]

    # 错误 poll_secret 被 401 拒绝
    with pytest.raises(HTTPException) as bad_poll:
        acc.poll_pair_request(req_id, "wrong-secret-00000000000000000")
    assert bad_poll.value.status_code == 401

    # 审批前轮询返回 pending
    assert acc.poll_pair_request(req_id, poll_secret)["status"] == "pending"

    # 2. 宿主机一键批准（默认 24 小时临时权限）
    decided = acc.decide_pair_request(req_id, access.PairRequestDecision(action="approve", scopes=["read", "operate"]))
    assert decided["status"] == "approved"
    assert decided["temporary"] is True
    assert acc.list_pair_requests() == []

    # 3. 请求端单次领取会话令牌成功，且二次领取无法重复拿回 token
    claimed = acc.poll_pair_request(req_id, poll_secret)
    assert claimed["status"] == "approved"
    assert claimed["token"]
    assert claimed["temporary"] is True
    sid, level = acc.authenticate(claimed["token"])
    assert sid == claimed["session_id"] and level == "operate"

    second_poll = acc.poll_pair_request(req_id, poll_secret)
    assert second_poll["status"] == "expired"
    assert "token" not in second_poll

    # 4. 宿主机拒绝流程
    req2 = acc.create_pair_request(
        access.PairRequestCreate(client_label="陌生设备", platform="windows"),
        source_ip="192.168.1.88",
    )
    acc.decide_pair_request(req2["request_id"], access.PairRequestDecision(action="deny"))
    assert acc.poll_pair_request(req2["request_id"], req2["poll_secret"])["status"] == "denied"

    # 5. 关闭设备码连接后禁止外部发起弹窗请求（防骚扰）
    acc.update_access_code(access.AccessCodeUpdate(enabled=False))
    with pytest.raises(HTTPException) as disabled:
        acc.create_pair_request(access.PairRequestCreate(client_label="被拒设备"), source_ip="192.168.1.99")
    assert disabled.value.status_code == 403
