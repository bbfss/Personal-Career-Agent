import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from core import fleet, p3_types as p

VECTORS = Path(__file__).resolve().parents[1] / "protocol/phase3/vectors.json"


@pytest.fixture
def vectors():
    return json.loads(VECTORS.read_text())


def private(identity):
    return Ed25519PrivateKey.from_private_bytes(bytes.fromhex(identity["ed25519_seed_hex"]))


def signed(entry, key, **changes):
    return fleet.sign_entry({**{k: v for k, v in entry.items() if k != "sig"}, **changes}, key)


def test_fleet_vectors(tmp_path, vectors):
    path = tmp_path / "trust.db"
    store = fleet.FleetStore(path)
    key = private(vectors["identities"]["approver"])
    for seq, name in enumerate(("genesis", "add")):
        entry = signed(vectors["fleet"][name + "_entry"], key)
        assert p.jcs_dumps(entry) == vectors["fleet"][name + "_jcs"]
        assert store.verify_and_append([entry]) == (seq, vectors["fleet"][name + "_hash"])
    assert path.stat().st_mode & 0o777 == 0o600
    store = fleet.FleetStore(path)
    assert store.check_peer_head(0, vectors["fleet"]["genesis_hash"]) == "behind"
    assert store.check_peer_head(0, "0" * 64) == "fork"
    assert store.check_peer_head(1, "0" * 64) == "fork"
    assert store.check_peer_head(*store.head()) == "match"
    assert store.check_peer_head(2, "0" * 64) == "ahead"


def test_batch_rollback(tmp_path, vectors):
    store = fleet.FleetStore(tmp_path / "db")
    g, a = (vectors["fleet"][s + "_entry"] for s in ("genesis", "add"))
    with pytest.raises(ValueError, match="signature"):
        store.verify_and_append([g, dict(a, ts=0)])
    assert store.head() == (-1, "")
    assert store.device_public_key(g["subject"]["device_id"]) is None


def test_concurrent_append(tmp_path, vectors):
    store = fleet.FleetStore(tmp_path / "db")

    def append():
        try:
            store.verify_and_append([vectors["fleet"]["genesis_entry"]])
        except ValueError:
            return False
        return True

    with ThreadPoolExecutor(2) as pool:
        assert sorted(f.result() for f in [pool.submit(append), pool.submit(append)]) == [False, True]


@pytest.mark.parametrize("changes", [dict(scopes=["read"]), dict(targets=["other"]), dict(targets="*"),
                                      dict(op="set-policy", policy={"require_approval": False})])
def test_delegation_limits(tmp_path, vectors, changes):
    store = fleet.FleetStore(tmp_path / "db")
    f, ids = vectors["fleet"], vectors["identities"]
    g = f["genesis_entry"]
    child = signed(f["add_entry"], private(ids["approver"]), scopes=["operate"], targets=["local"])
    seq, digest = store.verify_and_append([g, child])
    pub = child["subject"]["public_key"]
    assert store.member_scope_for_device(pub, "local") == "operate"
    assert store.member_scope_for_device(pub, "other") is None
    grant = dict(child, seq=seq + 1, prev_hash=digest, signer=pub)
    with pytest.raises(ValueError):
        store.verify_and_append([signed(grant, private(ids["initiator"]), **changes)])
    assert store.head() == (seq, digest)


def test_policy_and_remove(tmp_path, vectors):
    store = fleet.FleetStore(tmp_path / "db")
    f = vectors["fleet"]
    key = private(vectors["identities"]["approver"])
    a = f["add_entry"]
    _, digest = store.verify_and_append([f["genesis_entry"], a])
    entry = signed(a, key, seq=2, prev_hash=digest, op="set-policy", policy={"require_approval": False})
    _, digest = store.verify_and_append([entry])
    assert store.metadata()["require_approval"] is False
    store.verify_and_append([signed(a, key, seq=3, prev_hash=digest, op="remove")])
    assert store.device_public_key(a["subject"]["device_id"]) is None
    assert store.member_scope_for_device(a["subject"]["public_key"], "local") is None


def test_enrollment(vectors):
    ids, e = vectors["identities"], vectors["enroll"]
    n, a = [private(ids[name]).public_key().public_bytes_raw() for name in ("initiator", "approver")]
    args = (n, a, e["head_seq"], e["head_hash"], bytes.fromhex(e["challenge_nonce_hex"]))
    assert p.b64e(p.compute_enroll_digest(*args)) == e["digest_b64"]
    qr, code = fleet.build_enroll_qr("req-0001", *args)
    assert (qr, code) == (e["qr_uri"], e["code"])
    assert fleet.verify_enroll_qr(qr, "req-0001", *args)
    assert fleet.verify_enroll_code(code.lower().replace("-", " "), *args)
    assert not fleet.verify_enroll_qr(qr, "req-0002", *args)
    payload = json.loads(p.b64u_decode(qr.split(":")[-1]))
    digest = bytearray(p.b64d(payload["digest_b64"]))
    digest[-1] ^= 1
    payload["digest_b64"] = p.b64e(digest)
    assert not fleet.verify_enroll_qr("pca-enroll:v1:" + p.b64u_encode(p.jcs_bytes(payload)), "req-0001", *args)
    assert not fleet.verify_enroll_code(code, *args[:-1], bytes(16))
    assert not fleet.verify_enroll_qr(qr, "req-0001", *args[:-1], bytes(16))
    secret = hashlib.sha256(b"join test").digest()
    mac = fleet.compute_vps_join_mac(secret, n, e["head_hash"])
    assert fleet.verify_vps_join_mac(mac, secret, n, e["head_hash"])
    assert not fleet.verify_vps_join_mac(mac, secret, a, e["head_hash"])


def test_read_grant_cannot_delegate(tmp_path, vectors):
    store = fleet.FleetStore(tmp_path / "db")
    f, ids = vectors["fleet"], vectors["identities"]
    member = signed(f["add_entry"], private(ids["approver"]), scopes=["read"])
    seq, digest = store.verify_and_append([f["genesis_entry"], member])
    pub = member["subject"]["public_key"]
    assert store.member_scope_for_device(pub, "local") == "read"
    remove = signed(member, private(ids["initiator"]), signer=pub, seq=seq + 1, prev_hash=digest, op="remove")
    with pytest.raises(ValueError, match="Unauthorized"):
        store.verify_and_append([remove])


def test_pin6_tag_matches_webcrypto_vector():
    from core.fleet import compute_pin6_tag
    tag = compute_pin6_tag("请求-7", bytes(range(32)), bytes(reversed(range(32))),
                           258, "ab" * 32, bytes(range(16)), "004209")
    assert tag.hex() == "37c58ef447a6c7bef61c2970c51a77580b3adb007681e4d7b3fd25aa61a63265"


def test_fleet_members_persist_and_backfill_legacy_labels(tmp_path, vectors):
    import hashlib
    import json
    import sqlite3

    db_path = tmp_path / "legacy_fleet.sqlite3"
    f = vectors["fleet"]
    genesis = f["genesis_entry"]
    add = f["add_entry"]
    g_jcs = p.jcs_dumps(genesis)
    a_jcs = p.jcs_dumps(add)

    # Create a legacy 4-column fleet_members table without kind/label/platform
    with sqlite3.connect(db_path) as db:
        db.executescript("""
            CREATE TABLE fleet_entries(seq INTEGER PRIMARY KEY, hash TEXT NOT NULL, body_jcs TEXT NOT NULL);
            CREATE TABLE fleet_members(pub TEXT PRIMARY KEY, device_id TEXT UNIQUE, scopes TEXT NOT NULL, targets TEXT NOT NULL);
            CREATE TABLE fleet_meta(account_id TEXT PRIMARY KEY, require_approval INTEGER NOT NULL);
        """)
        db.execute("INSERT INTO fleet_meta VALUES(?,1)", (genesis["account_id"],))
        db.execute("INSERT INTO fleet_entries VALUES(0, ?, ?)", (hashlib.sha256(g_jcs.encode()).hexdigest(), g_jcs))
        db.execute("INSERT INTO fleet_entries VALUES(1, ?, ?)", (hashlib.sha256(a_jcs.encode()).hexdigest(), a_jcs))
        for entry in (genesis, add):
            sub = entry["subject"]
            dev = sub.get("device_id") if sub["kind"] == "device" else None
            db.execute(
                "INSERT INTO fleet_members VALUES(?,?,?,?)",
                (sub["public_key"], dev, json.dumps(entry["scopes"]), json.dumps(entry["targets"])),
            )
        db.commit()

    store = fleet.FleetStore(db_path)
    g_info = store.member_info(genesis["subject"]["public_key"])
    a_info = store.member_info(add["subject"]["public_key"])
    assert g_info["label"] == genesis["subject"]["label"]
    assert g_info["platform"] == genesis["subject"]["platform"]
    assert g_info["kind"] == genesis["subject"]["kind"]
    assert a_info["label"] == add["subject"]["label"]
    assert a_info["platform"] == add["subject"]["platform"]
    assert store.member_labels()[genesis["subject"]["public_key"]] == genesis["subject"]["label"]


def test_connector_peer_fails_fast_when_presence_synced_and_peer_offline(tmp_path):
    import asyncio
    from types import SimpleNamespace
    from core import access, connector

    dev = access.DeviceAccess(tmp_path / "dev")
    flt = fleet.FleetStore(tmp_path / "fleet.sqlite3")
    envelopes = []

    async def run():
        c = connector.Connector(SimpleNamespace(), SimpleNamespace(access=dev, fleet=flt))
        try:
            peer_pub = p.b64e(b"\x01" * 32)
            c.fleet.device_public_key = lambda device: peer_pub if device == "offline-win" else None
            c.fleet.member_scope_for_device = lambda pub, device: "operate" if device == "offline-win" else None
            c.room = object()
            c.presence = {}
            c.presence_synced = True

            async def fake_envelope(*args, **kwargs):
                envelopes.append((args, kwargs))

            c.envelope = fake_envelope
            with pytest.raises(ConnectionError, match="Peer offline"):
                await c.peer("offline-win")
        finally:
            await c.http.aclose()

    asyncio.run(run())
    assert envelopes == []

