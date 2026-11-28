import json
import struct
from pathlib import Path

import pytest
from cryptography.exceptions import InvalidSignature, InvalidTag
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from core import fleet, p3_types as p, securechannel as sc

V = json.loads((Path(__file__).resolve().parents[1] / "protocol/phase3/vectors.json").read_text())
H, F, IDS = V["handshake"], V["fleet"], V["identities"]


def endpoints(tmp_path, *, init_store=None, resp_store=None):
    store = fleet.FleetStore(tmp_path / "fleet")
    store.verify_and_append([F["genesis_entry"], F["add_entry"]])
    result = []
    for role, side, cls, local in [("initiator", "i", sc.InitiatorHandshake, init_store or store),
                                   ("approver", "r", sc.ResponderHandshake, resp_store or store)]:
        key = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(IDS[role]["ed25519_seed_hex"]))
        eph = X25519PrivateKey.from_private_bytes(bytes.fromhex(H[side + "_eph_seed_hex"]))
        nonce = bytes.fromhex(H["n_" + side + "_hex"])
        result.append(cls(local, IDS["account_id"], IDS["approver"]["device_id"], key, ephemeral_key=eph, nonce=nonce))
    return result


def test_handshake_vectors(tmp_path):
    i, r = endpoints(tmp_path)
    c1 = i.start()
    assert c1 == H["c1"] and p.jcs_dumps(c1) == H["c1_jcs"]
    eph = X25519PrivateKey.from_private_bytes(bytes.fromhex(H["r_eph_seed_hex"]))
    vals = sc._handshake_keys(eph, p.b64d(c1["i_eph"]), c1, eph.public_key().public_bytes_raw(),
                              bytes.fromhex(H["n_r_hex"]))
    assert [x.hex() for x in vals] == [H[k + "_hex"] for k in ("z", "h1", "k_hs_s2c", "iv_hs_s2c",
                                                               "k_hs_c2s", "iv_hs_c2s")]
    z, h1, ks, ivs, kc, ivc = vals
    s1 = r.receive_c1(c1)
    assert s1 == H["s1"]
    s_plain = AESGCM(ks).decrypt(ivs, p.b64d(s1["enc"]), p.DOMAIN_HS_S1 + h1)
    assert s_plain.decode() == H["s1_plain_jcs"]
    h2 = r._pending[1]
    assert h2.hex() == H["h2_hex"]
    c2, client = i.receive_s1(s1)
    assert c2 == H["c2"]
    c_plain = AESGCM(kc).decrypt(ivc, p.b64d(c2["enc"]), p.DOMAIN_HS_C2 + h2)
    assert c_plain.decode() == H["c2_plain_jcs"]
    app = sc._application_keys(z, h2, c_plain)
    assert [x.hex() for x in app] == [H[k + "_hex"] for k in ("transcript", "k_c2s", "p_c2s", "k_s2c", "p_s2c")]
    server = r.receive_c2(c2)
    assert r.peer_scope == "operate" and r.peer_public_key == IDS["initiator"]["ed25519_pub_b64"]
    for rec in V["records"]:
        direction, seq = rec["direction"], rec["seq"]
        key, prefix = app[1:3] if direction == 0 else app[3:]
        plain = p.b64d(rec["plaintext_b64"])
        assert p.b64e(p.record_nonce(prefix, seq)) == rec["nonce_b64"]
        assert p.b64e(p.record_aad(1, direction, app[0], seq, len(plain) + 16)) == rec["aad_b64"]
        wire = sc._seal(key, prefix, app[0], direction, seq, plain)
        assert p.b64e(wire[14:]) == rec["ciphertext_b64"]
        assert p.b64e(wire) == rec["wire_b64"]
        if seq < p.RECORD_MAX_FRAMES:
            sender, receiver = (client, server) if direction == 0 else (server, client)
            assert sender.encrypt(plain) == wire
            assert receiver.decrypt(wire) == plain


@pytest.mark.parametrize("fault", ["replay", "gap", "direction", "ciphertext", "aad", "age", "limit"])
def test_close_on_record_fault(tmp_path, fault):
    i, r = endpoints(tmp_path)
    c2, client = i.receive_s1(r.receive_c1(i.start()))
    server = r.receive_c2(c2)
    frame = bytearray(client.encrypt(b"message"))
    if fault == "replay":
        server.decrypt(frame)
    elif fault == "gap":
        frame = client.encrypt(b"second")
    elif fault == "direction":
        frame[1] ^= 1
    elif fault == "ciphertext":
        frame[-1] ^= 1
    elif fault == "aad":
        server.transcript = bytes(32)
    elif fault == "age":
        server._started -= p.RECORD_MAX_AGE_SEC
    else:
        server._seq[0] = p.RECORD_MAX_FRAMES
    with pytest.raises((ValueError, InvalidTag)):
        server.decrypt(frame)
    assert server.closed and server._keys is None
    with pytest.raises(ValueError):
        server.encrypt(b"reply")


@pytest.mark.parametrize("mutation", [dict(i_eph=p.b64e(bytes(32))), dict(target_device_id="unknown")])
def test_invalid_c1(tmp_path, mutation):
    i, r = endpoints(tmp_path)
    c1 = i.start()
    with pytest.raises(ValueError):
        r.receive_c1(dict(c1, **mutation))
    with pytest.raises(ValueError):
        r.receive_c1(c1)


@pytest.mark.parametrize("side", ["s1", "c2"])
def test_bad_identity_signature(tmp_path, side):
    i, r = endpoints(tmp_path)
    c1 = i.start()
    s1 = r.receive_c1(c1)
    c2, _ = i.receive_s1(s1) if side == "c2" else (None, None)
    plain = json.loads(H[side + "_plain_jcs"])
    direction, field, aad = (("s2c", "sig_r", p.DOMAIN_HS_S1 + bytes.fromhex(H["h1_hex"])) if side == "s1"
                             else ("c2s", "sig_i", p.DOMAIN_HS_C2 + bytes.fromhex(H["h2_hex"])))
    plain[field] = p.b64e(bytes(64))
    cipher = AESGCM(bytes.fromhex(H["k_hs_" + direction + "_hex"]))
    enc = cipher.encrypt(bytes.fromhex(H["iv_hs_" + direction + "_hex"]), p.jcs_bytes(plain), aad)
    msg = dict(s1 if side == "s1" else c2, enc=p.b64e(enc))
    with pytest.raises(InvalidSignature):
        (i.receive_s1 if side == "s1" else r.receive_c2)(msg)


@pytest.mark.parametrize("fault", ["fork", "revoked", "pin"])
def test_fleet_identity_checks(tmp_path, fault):
    i, r = endpoints(tmp_path)
    if fault == "fork":
        other = fleet.FleetStore(tmp_path / "other")
        entry = dict(F["add_entry"], ts=1)
        del entry["sig"]
        other.verify_and_append([F["genesis_entry"], fleet.sign_entry(entry, r._identity)])
        r.fleet = other
    elif fault == "pin":
        r._identity = i._identity
        r._pub = i._pub
    s1 = r.receive_c1(i.start())
    if fault != "revoked":
        with pytest.raises(ValueError):
            i.receive_s1(s1)
        return
    c2, _ = i.receive_s1(s1)
    entry = dict(F["add_entry"], seq=2, prev_hash=F["add_hash"], op="remove")
    del entry["sig"]
    r.fleet.verify_and_append([fleet.sign_entry(entry, r._identity)])
    with pytest.raises(ValueError, match="Unauthorized"):
        r.receive_c2(c2)


@pytest.mark.parametrize("can_fetch", [True, False])
def test_ahead_requires_verified_suffix(tmp_path, can_fetch):
    behind = fleet.FleetStore(tmp_path / "behind")
    behind.verify_and_append([F["genesis_entry"]])
    i, r = endpoints(tmp_path, init_store=behind)
    if can_fetch:
        def fetch(since):
            assert since == 0
            return [F["add_entry"]]
        i._fetch_entries = fetch
    s1 = r.receive_c1(i.start())
    if can_fetch:
        c2, client = i.receive_s1(s1)
        assert r.receive_c2(c2).decrypt(client.encrypt(b"ok")) == b"ok"
        assert behind.head() == (1, F["add_hash"])
    else:
        with pytest.raises(ValueError, match="fleet head"):
            i.receive_s1(s1)


@pytest.mark.parametrize("limit", ["age", "frames"])
def test_sender_expires(tmp_path, limit):
    i, r = endpoints(tmp_path)
    _, client = i.receive_s1(r.receive_c1(i.start()))
    if limit == "age":
        client._started -= p.RECORD_MAX_AGE_SEC
    else:
        client._seq[0] = p.RECORD_MAX_FRAMES - 1
        client.encrypt(b"final")
    with pytest.raises(ValueError):
        client.encrypt(b"expired")
    assert client.closed
