"""Phase 3 frozen protocol constants, shared types, JCS serializer, and framing helpers."""

from __future__ import annotations

import base64
import hashlib
import json
import math
import struct
from dataclasses import dataclass
from typing import Any, Literal

PROTOCOL_VERSION = 1
SUITE_ID = "PCA3-SIGMA-AES256GCM-V1"

# Domain separation prefixes (frozen — must match web/src/core/cp-types.ts byte-for-byte)
DOMAIN_FLEET_SIGN = b"pca-fleet-v1:"
DOMAIN_ENROLL = b"pca-enroll-v1"
DOMAIN_ENROLL_PIN6_SALT = b"pca-pin6-salt-v1:"
DOMAIN_ENROLL_PIN6_SIG = b"pca-enroll-pin6-sig-v1:"
DOMAIN_CHALLENGE = b"pca-challenge-v1:"
DOMAIN_REJECT_PIN = b"pca-reject-pin-v1:"
DOMAIN_DENY = b"pca-deny-v1:"
DOMAIN_VPS_JOIN = b"pca-vps-join-v1"
DOMAIN_REGISTER = b"pca-register-v1:"
DOMAIN_DEVICE_POLL = b"pca-device-poll-v1:"
DOMAIN_ENDPOINT_REPORT = b"pca-endpoint-report-v1:"
DOMAIN_ENDPOINT_RENAME = b"pca-endpoint-rename-v1:"
DOMAIN_REMOVAL_PROOF = b"pca-removal-proof-v1:"
DOMAIN_SESSION_REVOKE = b"pca-session-revoke-v1:"
DOMAIN_LAN_GUEST_SYNC = b"pca-lan-guest-sync-v1:"
DOMAIN_LAN_GUEST_REVOKE = b"pca-lan-guest-revoke-v1:"
DOMAIN_HS_C1 = b"pca-hs-v1:c1:"
DOMAIN_HS_S1 = b"pca-hs-v1:s1:"
DOMAIN_HS_C2 = b"pca-hs-v1:c2:"
DOMAIN_HS_DONE = b"pca-hs-v1:done:"
DOMAIN_SIGMA_RESP = b"pca-sigma-v1:resp:"
DOMAIN_SIGMA_INIT = b"pca-sigma-v1:init:"

HKDF_INFO_HS_K_S2C = b"pca-hs-v1:k_s2c"
HKDF_INFO_HS_IV_S2C = b"pca-hs-v1:iv_s2c"
HKDF_INFO_HS_K_C2S = b"pca-hs-v1:k_c2s"
HKDF_INFO_HS_IV_C2S = b"pca-hs-v1:iv_c2s"
HKDF_INFO_APP_K_C2S = b"pca-app-v1:k_c2s"
HKDF_INFO_APP_P_C2S = b"pca-app-v1:p_c2s"
HKDF_INFO_APP_K_S2C = b"pca-app-v1:k_s2c"
HKDF_INFO_APP_P_S2C = b"pca-app-v1:p_s2c"

# Record layer & mux limits
RECORD_DIR_C2S = 0
RECORD_DIR_S2C = 1
RECORD_MAX_FRAMES = 1 << 20
RECORD_MAX_AGE_SEC = 3600
RECORD_HEADER_FMT = ">BBQI"  # version:u8, dir:u8, seq:u64be, ct_len:u32be
RECORD_HEADER_SIZE = struct.calcsize(RECORD_HEADER_FMT)  # 14 bytes

MUX_HEADER_FMT = ">BII"  # type:u8, stream_id:u32be, payload_len:u32be
MUX_HEADER_SIZE = struct.calcsize(MUX_HEADER_FMT)  # 9 bytes
MUX_MAX_DATA_CHUNK = 16384
MUX_INIT_STREAM_WINDOW = 65536
MUX_INIT_CONN_WINDOW = 1048576
MUX_MAX_STREAMS = 16

MUX_OPEN = 1
MUX_DATA = 2
MUX_END = 3
MUX_HEADERS = 4
MUX_WINDOW = 5
MUX_CANCEL = 6
MUX_RESET = 7
MUX_PING = 8
MUX_PONG = 9

# AccountRoom binary relay envelope: [u8 kind][16B to_fp][16B from_fp][payload]
ROOM_BIN_HANDSHAKE = 1
ROOM_BIN_RECORD = 2
ROOM_ENVELOPE_HEADER_SIZE = 33
ROOM_MAX_FRAME_BYTES = 1048576

CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

ProviderId = Literal["wechat", "qq", "google", "email"]
EndpointKind = Literal["device", "client"]
FleetOp = Literal["genesis", "add", "remove", "set-policy"]
DeviceScope = Literal["read", "operate"]


def b64e(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def b64d(text: str) -> bytes:
    return base64.b64decode(text.encode("ascii"), validate=True)


def b64u_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def b64u_decode(text: str) -> bytes:
    pad = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode((text + pad).encode("ascii"))


def endpoint_fp_bytes(public_key_raw: bytes) -> bytes:
    if len(public_key_raw) != 32:
        raise ValueError("Ed25519 public key must be 32 bytes")
    return hashlib.sha256(public_key_raw).digest()[:16]


def endpoint_fp_hex(public_key_raw: bytes) -> str:
    return endpoint_fp_bytes(public_key_raw).hex()


def jcs_dumps(obj: Any) -> str:
    """RFC 8785 subset JCS canonical JSON serializer (ASCII protocol keys, deterministic)."""
    if obj is None:
        return "null"
    if isinstance(obj, bool):
        return "true" if obj else "false"
    if isinstance(obj, int):
        return str(obj)
    if isinstance(obj, float):
        if not math.isfinite(obj):
            raise ValueError("Non-finite float not allowed in JCS")
        if obj.is_integer():
            return str(int(obj))
        return json.dumps(obj, allow_nan=False)
    if isinstance(obj, str):
        return json.dumps(obj, ensure_ascii=False)
    if isinstance(obj, (list, tuple)):
        return "[" + ",".join(jcs_dumps(v) for v in obj) + "]"
    if isinstance(obj, dict):
        parts = []
        for k in sorted(obj.keys(), key=lambda s: s.encode("utf-16-be")):
            if not isinstance(k, str):
                raise TypeError("JCS object keys must be strings")
            parts.append(f"{json.dumps(k, ensure_ascii=False)}:{jcs_dumps(obj[k])}")
        return "{" + ",".join(parts) + "}"
    raise TypeError(f"Unsupported type for JCS: {type(obj).__name__}")


def jcs_bytes(obj: Any) -> bytes:
    return jcs_dumps(obj).encode("utf-8")


def crockford_encode_5bytes(data: bytes) -> str:
    """Encode exactly 5 bytes (40 bits) into 8 Crockford Base32 chars formatted XXXX-XXXX."""
    if len(data) != 5:
        raise ValueError("Expected exactly 5 bytes (40 bits)")
    val = int.from_bytes(data, "big")
    chars = []
    for shift in range(35, -1, -5):
        chars.append(CROCKFORD_ALPHABET[(val >> shift) & 0x1F])
    s = "".join(chars)
    return f"{s[:4]}-{s[4:]}"


def compute_enroll_digest(
    n_pub_raw: bytes,
    a_pub_raw: bytes,
    head_seq: int,
    head_hash_hex: str,
    challenge_nonce_raw: bytes,
) -> bytes:
    """Compute the 32-byte commit-then-challenge enrollment digest."""
    if len(n_pub_raw) != 32 or len(a_pub_raw) != 32:
        raise ValueError("Public keys must be 32 bytes")
    if len(challenge_nonce_raw) != 16:
        raise ValueError("challenge_nonce must be 16 bytes")
    head_hash_raw = bytes.fromhex(head_hash_hex) if head_hash_hex else (b"\x00" * 32)
    if len(head_hash_raw) != 32:
        raise ValueError("head_hash must be 32 bytes hex or empty")
    return hashlib.sha256(
        DOMAIN_ENROLL
        + n_pub_raw
        + a_pub_raw
        + struct.pack(">Q", head_seq)
        + head_hash_raw
        + challenge_nonce_raw
    ).digest()


def compute_enroll_code(
    n_pub_raw: bytes,
    a_pub_raw: bytes,
    head_seq: int,
    head_hash_hex: str,
    challenge_nonce_raw: bytes,
) -> str:
    digest = compute_enroll_digest(n_pub_raw, a_pub_raw, head_seq, head_hash_hex, challenge_nonce_raw)
    return crockford_encode_5bytes(digest[:5])


def encode_mux_frame(frame_type: int, stream_id: int, payload: bytes = b"") -> bytes:
    return struct.pack(MUX_HEADER_FMT, frame_type, stream_id, len(payload)) + payload


def decode_mux_frame(raw: bytes) -> tuple[int, int, bytes]:
    if len(raw) < MUX_HEADER_SIZE:
        raise ValueError("Truncated mux frame header")
    ftype, stream_id, plen = struct.unpack(MUX_HEADER_FMT, raw[:MUX_HEADER_SIZE])
    if len(raw) != MUX_HEADER_SIZE + plen:
        raise ValueError(f"Mux payload length mismatch: expected {plen}, got {len(raw) - MUX_HEADER_SIZE}")
    return ftype, stream_id, raw[MUX_HEADER_SIZE:]


def record_aad(version: int, direction: int, transcript: bytes, seq: int, ct_len: int) -> bytes:
    if len(transcript) != 32:
        raise ValueError("Transcript must be 32 bytes")
    return struct.pack(">BB", version, direction) + transcript + struct.pack(">QI", seq, ct_len)


def record_nonce(prefix: bytes, seq: int) -> bytes:
    if len(prefix) != 4:
        raise ValueError("Nonce prefix must be 4 bytes")
    return prefix + struct.pack(">Q", seq)


@dataclass(frozen=True, slots=True)
class RemoteTunnelContext:
    """In-memory ASGI scope['extensions']['pca.remote'] marker (unforgeable via HTTP headers)."""
    account_id: str
    client_fp: str
    client_public_key: str
    session_id: str
    level: Literal["read", "operate"]
    target_device_id: str
    generation: int



def pin6_sig_message(request_id: str, challenge_nonce: bytes, attempt: int, pin_tag: bytes) -> bytes:
    if len(challenge_nonce) != 16 or len(pin_tag) != 32 or type(attempt) is not int or not (1 <= attempt <= 3):
        raise ValueError("Invalid PIN signature inputs")
    return (
        DOMAIN_ENROLL_PIN6_SIG
        + request_id.encode("utf-8")
        + b":"
        + challenge_nonce
        + b":"
        + str(attempt).encode("ascii")
        + b":"
        + pin_tag
    )


def compute_pin6_tag(request_id: str, n_pub: bytes, a_pub: bytes, head_seq: int,
                     head_hash: str, challenge_nonce: bytes, pin: str) -> bytes:
    digest = bytes.fromhex(head_hash) if head_hash else bytes(32)
    if (len(n_pub), len(a_pub), len(digest), len(challenge_nonce)) != (32, 32, 32, 16):
        raise ValueError("Invalid PIN challenge")
    if not isinstance(pin, str) or len(pin) != 6 or not pin.isascii() or not pin.isdigit():
        raise ValueError("Expected six decimal digits")
    salt = hashlib.sha256(DOMAIN_ENROLL_PIN6_SALT + request_id.encode() + b":" + n_pub + b":" +
                          a_pub + head_seq.to_bytes(8, "big") + digest + challenge_nonce).digest()
    return hashlib.pbkdf2_hmac("sha256", pin.encode("ascii"), salt, 100000, dklen=32)
