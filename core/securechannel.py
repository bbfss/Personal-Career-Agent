"""Fleet-authenticated SIGMA-I handshake and ordered duplex records."""
import hashlib
import hmac
import json
import os
import struct
import threading
import time

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from . import p3_types as p


def _hash(data):
    return hashlib.sha256(data).digest()


def _expand(prk, info, length):
    # All protocol outputs fit in the first RFC 5869 expansion block.
    return hmac.digest(prk, info + b"\x01", "sha256")[:length]


def _handshake_keys(ephemeral, peer, c1, r_eph, nonce):
    z = ephemeral.exchange(X25519PublicKey.from_public_bytes(peer))  # rejects null shared keys
    h1 = _hash(p.DOMAIN_HS_C1 + p.jcs_bytes(c1) + r_eph + nonce)
    prk = hmac.digest(h1, z, "sha256")
    return (z, h1, _expand(prk, p.HKDF_INFO_HS_K_S2C, 32), _expand(prk, p.HKDF_INFO_HS_IV_S2C, 12),
            _expand(prk, p.HKDF_INFO_HS_K_C2S, 32), _expand(prk, p.HKDF_INFO_HS_IV_C2S, 12))


def _application_keys(z, h2, plain):
    transcript = _hash(p.DOMAIN_HS_DONE + h2 + plain)
    prk = hmac.digest(transcript, z, "sha256")
    return (transcript, _expand(prk, p.HKDF_INFO_APP_K_C2S, 32), _expand(prk, p.HKDF_INFO_APP_P_C2S, 4),
            _expand(prk, p.HKDF_INFO_APP_K_S2C, 32), _expand(prk, p.HKDF_INFO_APP_P_S2C, 4))


def _raw32(text):
    raw = p.b64d(text)
    if len(raw) != 32:
        raise ValueError("Expected a 32-byte field")
    return raw


def _verify(pub, signature, message):
    raw = _raw32(pub)
    Ed25519PublicKey.from_public_bytes(raw).verify(p.b64d(signature), message + raw)


def _seal(key, prefix, transcript, direction, seq, plain):
    size = len(plain) + 16
    header = struct.pack(p.RECORD_HEADER_FMT, 1, direction, seq, size)
    aad = p.record_aad(1, direction, transcript, seq, size)
    return header + AESGCM(key).encrypt(p.record_nonce(prefix, seq), plain, aad)


class RecordChannel:
    def __init__(self, transcript, k_c2s, p_c2s, k_s2c, p_s2c, *, send_direction):
        self.transcript = transcript
        self._keys = (k_c2s, k_s2c)
        self._prefixes = (p_c2s, p_s2c)
        self._send = send_direction
        self._seq = [0, 0]
        self._started = time.monotonic()
        self._lock = threading.RLock()

    @property
    def closed(self):
        return self._keys is None

    def close(self):
        with self._lock:
            self._keys = self._prefixes = None

    def _next(self, direction):
        seq = self._seq[direction]
        if self.closed or seq >= p.RECORD_MAX_FRAMES or time.monotonic() - self._started >= p.RECORD_MAX_AGE_SEC:
            self.close()
            raise ValueError("Record channel closed or expired")
        return seq

    def encrypt(self, plaintext):
        with self._lock:
            direction = self._send
            seq = self._next(direction)
            frame = _seal(self._keys[direction], self._prefixes[direction], self.transcript, direction, seq, plaintext)
            self._seq[direction] += 1
            return frame

    def decrypt(self, frame):
        with self._lock:
            direction = 1 - self._send
            seq = self._next(direction)
            try:
                ver, wire_dir, wire_seq, size = struct.unpack_from(p.RECORD_HEADER_FMT, frame)
                ct = frame[p.RECORD_HEADER_SIZE:]
                if (ver, wire_dir, wire_seq, size) != (1, direction, seq, len(ct)):
                    raise ValueError("Unexpected record header")
                aad = p.record_aad(ver, direction, self.transcript, seq, size)
                plain = AESGCM(self._keys[direction]).decrypt(p.record_nonce(self._prefixes[direction], seq), ct, aad)
            except Exception:
                self.close()
                raise
            self._seq[direction] += 1
            return plain


class _Handshake:
    def __init__(self, fleet, account_id, target_device_id, priv_key, *, ephemeral_key=None, nonce=None,
                 fetch_entries=None):
        if fleet.metadata().get("account_id") != account_id:
            raise ValueError("Fleet account mismatch")
        self.fleet = fleet
        self.account_id = account_id
        self.device_id = target_device_id
        self._identity = priv_key
        self._pub = priv_key.public_key().public_bytes_raw()
        self._ephemeral = ephemeral_key or X25519PrivateKey.generate()
        self._nonce = os.urandom(32) if nonce is None else nonce
        if len(self._nonce) != 32:
            raise ValueError("Expected a 32-byte nonce")
        self._fetch_entries = fetch_entries
        self._state = "new"

    def _consume(self, state):
        if self._state != state:
            raise ValueError("Unexpected handshake state")
        self._state = "done"

    def _head(self):
        seq, digest = self.fleet.head()
        return dict(seq=seq, hash=digest)

    def _check_head(self, head):
        relation = self.fleet.check_peer_head(head["seq"], head["hash"])
        if relation == "ahead" and self._fetch_entries is not None:
            self.fleet.verify_and_append(self._fetch_entries(self.fleet.head()[0]))
            relation = self.fleet.check_peer_head(head["seq"], head["hash"])
        if relation in ("ahead", "fork"):
            raise ValueError("Unverified peer fleet head")


class InitiatorHandshake(_Handshake):
    def start(self):
        self._consume("new")
        self._c1 = dict(t="c1", v=1, suite=p.SUITE_ID, account_id=self.account_id,
                        target_device_id=self.device_id, i_eph=p.b64e(self._ephemeral.public_key().public_bytes_raw()),
                        n_i=p.b64e(self._nonce))
        self._state = "s1"
        return self._c1.copy()

    def receive_s1(self, s1, *, client_kind="device"):
        self._consume("s1")
        eph, self._ephemeral = self._ephemeral, None
        if s1["t"] != "s1" or client_kind not in ("device", "client"):
            raise ValueError("Invalid S1 or client kind")
        peer = _raw32(s1["r_eph"])
        z, h1, ks, ivs, kc, ivc = _handshake_keys(eph, peer, self._c1, peer, _raw32(s1["n_r"]))
        s_plain = AESGCM(ks).decrypt(ivs, p.b64d(s1["enc"]), p.DOMAIN_HS_S1 + h1)
        s = json.loads(s_plain)
        _verify(s["r_pub"], s["sig_r"], p.DOMAIN_SIGMA_RESP + h1)
        self._check_head(s["fleet_head"])
        if s["device_id"] != self.device_id or s["r_pub"] != self.fleet.device_public_key(self.device_id):
            raise ValueError("Responder identity conflict")
        h2 = _hash(p.DOMAIN_HS_S1 + h1 + s_plain)
        sig = self._identity.sign(p.DOMAIN_SIGMA_INIT + h2 + self._pub)
        plain = p.jcs_bytes(dict(i_pub=p.b64e(self._pub), client_kind=client_kind,
                                 fleet_head=self._head(), sig_i=p.b64e(sig)))
        enc = AESGCM(kc).encrypt(ivc, plain, p.DOMAIN_HS_C2 + h2)
        return dict(t="c2", enc=p.b64e(enc)), RecordChannel(*_application_keys(z, h2, plain), send_direction=0)


class ResponderHandshake(_Handshake):
    def receive_c1(self, c1):
        self._consume("new")
        eph, self._ephemeral = self._ephemeral, None
        if (type(c1["v"]) is not int or c1["v"] != 1 or c1["t"] != "c1" or c1["suite"] != p.SUITE_ID or
                c1["account_id"] != self.account_id or c1["target_device_id"] != self.device_id):
            raise ValueError("Invalid C1")
        _raw32(c1["n_i"])
        public = eph.public_key().public_bytes_raw()
        z, h1, ks, ivs, kc, ivc = _handshake_keys(eph, _raw32(c1["i_eph"]), c1, public, self._nonce)
        sig = self._identity.sign(p.DOMAIN_SIGMA_RESP + h1 + self._pub)
        plain = p.jcs_bytes(dict(r_pub=p.b64e(self._pub), device_id=self.device_id,
                                 fleet_head=self._head(), sig_r=p.b64e(sig)))
        enc = AESGCM(ks).encrypt(ivs, plain, p.DOMAIN_HS_S1 + h1)
        self._pending = z, _hash(p.DOMAIN_HS_S1 + h1 + plain), kc, ivc
        self._state = "c2"
        return dict(t="s1", r_eph=p.b64e(public), n_r=p.b64e(self._nonce), enc=p.b64e(enc))

    def receive_c2(self, c2):
        self._consume("c2")
        z, h2, kc, ivc = self._pending
        del self._pending
        if c2["t"] != "c2":
            raise ValueError("Expected C2")
        plain = AESGCM(kc).decrypt(ivc, p.b64d(c2["enc"]), p.DOMAIN_HS_C2 + h2)
        c = json.loads(plain)
        _verify(c["i_pub"], c["sig_i"], p.DOMAIN_SIGMA_INIT + h2)
        self._check_head(c["fleet_head"])
        scope = self.fleet.member_scope_for_device(c["i_pub"], self.device_id)
        if scope is None or c["client_kind"] not in ("device", "client"):
            raise ValueError("Unauthorized initiator")
        self.peer_public_key, self.peer_scope, self.peer_kind = c["i_pub"], scope, c["client_kind"]
        return RecordChannel(*_application_keys(z, h2, plain), send_direction=1)
