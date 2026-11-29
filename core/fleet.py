"""Locally verified, single-account fleet log and out-of-band enrollment."""
import hashlib
import hmac
import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from . import p3_types as p
from .p3_types import compute_pin6_tag


def sign_entry(entry_no_sig, priv_key):
    if "sig" in entry_no_sig:
        raise ValueError("Expected unsigned fleet entry")
    sig = priv_key.sign(p.DOMAIN_FLEET_SIGN + p.jcs_bytes(entry_no_sig))
    return {**entry_no_sig, "sig": p.b64e(sig)}


def build_enroll_qr(request_id, n_pub, a_pub, head_seq, head_hash, challenge_nonce):
    digest = p.compute_enroll_digest(n_pub, a_pub, head_seq, head_hash, challenge_nonce)
    payload = dict(v=1, request_id=request_id, n_fp=p.endpoint_fp_hex(n_pub),
                   a_fp=p.endpoint_fp_hex(a_pub), head_seq=head_seq, digest_b64=p.b64e(digest))
    return "pca-enroll:v1:" + p.b64u_encode(p.jcs_bytes(payload)), p.crockford_encode_5bytes(digest[:5])


def verify_enroll_qr(qr_uri, expected_request_id, n_pub, a_pub, head_seq, head_hash, challenge_nonce):
    expected, _ = build_enroll_qr(expected_request_id, n_pub, a_pub, head_seq, head_hash, challenge_nonce)
    return isinstance(qr_uri, str) and qr_uri.isascii() and hmac.compare_digest(expected, qr_uri)


def verify_enroll_code(input_code, n_pub, a_pub, head_seq, head_hash, challenge_nonce):
    code = p.compute_enroll_code(n_pub, a_pub, head_seq, head_hash, challenge_nonce)
    return (isinstance(input_code, str) and input_code.isascii() and
            hmac.compare_digest(code.replace("-", ""), input_code.upper().replace("-", "").replace(" ", "")))


def verify_pin6_response(request_id, n_pub, a_pub, head_seq, head_hash, challenge_nonce,
                         expected_pin, pin_tag_b64, sig_b64, attempt) -> bool:
    try:
        tag = p.b64d(pin_tag_b64)
        msg = p.pin6_sig_message(request_id, challenge_nonce, attempt, tag)
        Ed25519PublicKey.from_public_bytes(n_pub).verify(p.b64d(sig_b64), msg)
        return hmac.compare_digest(tag, compute_pin6_tag(request_id, n_pub, a_pub, head_seq,
                                                         head_hash, challenge_nonce, expected_pin))
    except (InvalidSignature, ValueError, TypeError, AttributeError, OverflowError):
        return False


def compute_vps_join_mac(secret, n_pub, head_hash):
    raw_hash = bytes.fromhex(head_hash) if isinstance(head_hash, str) else head_hash
    if len(secret) != 32 or len(n_pub) != 32 or len(raw_hash) != 32:
        raise ValueError("Expected 32-byte join inputs")
    return hmac.digest(secret, p.DOMAIN_VPS_JOIN + n_pub + raw_hash, "sha256")


def verify_vps_join_mac(mac, secret, n_pub, head_hash):
    return hmac.compare_digest(mac, compute_vps_join_mac(secret, n_pub, head_hash))


def _head(db):
    return db.execute("SELECT seq, hash FROM fleet_entries ORDER BY seq DESC LIMIT 1").fetchone() or (-1, "")


def _member(db, pub):
    row = db.execute("SELECT scopes, targets FROM fleet_members WHERE pub=?", (pub,)).fetchone()
    return (json.loads(row[0]), json.loads(row[1])) if row else ([], [])


class FleetStore:
    def __init__(self, db_path: Path):
        self.path = db_path
        os.close(os.open(db_path, os.O_CREAT | os.O_RDWR, 0o600))
        with closing(sqlite3.connect(self.path)) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS fleet_entries(
                    seq INTEGER PRIMARY KEY, hash TEXT NOT NULL, body_jcs TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS fleet_members(
                    pub TEXT PRIMARY KEY, device_id TEXT UNIQUE, scopes TEXT NOT NULL, targets TEXT NOT NULL,
                    kind TEXT NOT NULL DEFAULT 'device', label TEXT NOT NULL DEFAULT '',
                    platform TEXT NOT NULL DEFAULT '');
                CREATE TABLE IF NOT EXISTS fleet_meta(
                    account_id TEXT PRIMARY KEY, require_approval INTEGER NOT NULL);
            """)
            self._migrate_member_columns(db)

    @staticmethod
    def _migrate_member_columns(db):
        cols = {r[1] for r in db.execute("PRAGMA table_info(fleet_members)").fetchall()}
        migrated = False
        for col, ddl in (
            ("kind", "TEXT NOT NULL DEFAULT 'device'"),
            ("label", "TEXT NOT NULL DEFAULT ''"),
            ("platform", "TEXT NOT NULL DEFAULT ''"),
        ):
            if col not in cols:
                db.execute(f"ALTER TABLE fleet_members ADD COLUMN {col} {ddl}")
                migrated = True
        needs_backfill = migrated or bool(
            db.execute("SELECT 1 FROM fleet_members WHERE label='' OR platform='' LIMIT 1").fetchone()
        )
        if not needs_backfill:
            return
        meta_by_pub = {}
        for (raw_jcs,) in db.execute("SELECT body_jcs FROM fleet_entries ORDER BY seq ASC").fetchall():
            try:
                entry = json.loads(raw_jcs)
            except ValueError:
                continue
            op = entry.get("op")
            subject = entry.get("subject") or {}
            pub = subject.get("public_key")
            if not pub:
                continue
            if op in ("genesis", "add"):
                meta_by_pub[pub] = (
                    str(subject.get("kind") or ("device" if subject.get("device_id") else "client")),
                    str(subject.get("label") or ""),
                    str(subject.get("platform") or ""),
                )
            elif op == "remove":
                meta_by_pub.pop(pub, None)
        for pub, (kind, label, plat) in meta_by_pub.items():
            db.execute(
                "UPDATE fleet_members SET kind=?, label=?, platform=? WHERE pub=?",
                (kind, label, plat, pub),
            )
        db.commit()

    def member_info(self, pub_b64) -> dict | None:
        with closing(sqlite3.connect(self.path)) as db:
            db.row_factory = sqlite3.Row
            r = db.execute("SELECT * FROM fleet_members WHERE pub=?", (pub_b64,)).fetchone()
            if not r:
                return None
            return dict(
                public_key=r["pub"],
                device_id=r["device_id"],
                scopes=json.loads(r["scopes"]),
                targets=json.loads(r["targets"]),
                kind=r["kind"],
                label=r["label"],
                platform=r["platform"],
            )

    def member_labels(self) -> dict[str, str]:
        with closing(sqlite3.connect(self.path)) as db:
            rows = db.execute("SELECT pub, label FROM fleet_members WHERE label != ''").fetchall()
            return {r[0]: r[1] for r in rows}

    def head(self):
        with closing(sqlite3.connect(self.path)) as db:
            return _head(db)

    def metadata(self):
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute("SELECT account_id, require_approval FROM fleet_meta").fetchone()
            return dict(account_id=row[0], require_approval=bool(row[1])) if row else {}

    def check_peer_head(self, peer_seq, peer_hash):
        if type(peer_seq) is not int or peer_seq < -1:
            raise ValueError("Invalid peer sequence")
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("BEGIN")
            seq, _ = _head(db)
            if peer_seq > seq:
                return "ahead"
            row = db.execute("SELECT hash FROM fleet_entries WHERE seq=?", (peer_seq,)).fetchone()
            if peer_hash != (row[0] if row else ""):
                return "fork"
            return "match" if peer_seq == seq else "behind"

    def member_scope_for_device(self, pub_b64, device_id) -> p.DeviceScope | None:
        with closing(sqlite3.connect(self.path)) as db:
            scopes, targets = _member(db, pub_b64)
            if targets == "*" or device_id in targets:
                if "operate" in scopes:
                    return "operate"
                if "read" in scopes:
                    return "read"
            return None

    def device_public_key(self, device_id) -> str | None:
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute("SELECT pub FROM fleet_members WHERE device_id=?", (device_id,)).fetchone()
            return row[0] if row else None

    def verify_and_append(self, entries):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            seq, digest = _head(db)
            for entry in entries:
                body = dict(entry)
                signature = p.b64d(body.pop("sig"))
                signer = body["signer"]
                try:
                    Ed25519PublicKey.from_public_bytes(p.b64d(signer)).verify(
                        signature, p.DOMAIN_FLEET_SIGN + p.jcs_bytes(body))
                except InvalidSignature as exc:
                    raise ValueError("Invalid fleet signature") from exc
                if (type(body["seq"]) is not int or body["seq"] != seq + 1 or
                        body["prev_hash"] != digest or type(body["v"]) is not int or body["v"] != 1):
                    raise ValueError("Invalid fleet chain")
                self._apply(db, body)
                canonical = p.jcs_dumps(entry)
                seq = body["seq"]
                digest = hashlib.sha256(canonical.encode()).hexdigest()
                db.execute("INSERT INTO fleet_entries VALUES(?,?,?)", (seq, digest, canonical))
            return seq, digest

    @staticmethod
    def _apply(db, body):
        op, signer, account = body["op"], body["signer"], body["account_id"]
        if not isinstance(account, str) or not account:
            raise ValueError("Missing account ID")
        if body["seq"] == 0:
            if op != "genesis" or signer != body["subject"]["public_key"]:
                raise ValueError("Invalid genesis")
            db.execute("INSERT INTO fleet_meta VALUES(?,1)", (account,))
            allowed, coverage = ["read", "operate"], "*"
        else:
            if not db.execute("SELECT 1 FROM fleet_meta WHERE account_id=?", (account,)).fetchone():
                raise ValueError("Wrong fleet account")
            allowed, coverage = _member(db, signer)
            if "operate" not in allowed or op == "genesis":
                raise ValueError("Unauthorized fleet operation")
        if op in ("genesis", "add"):
            scopes, targets = body["scopes"], body["targets"]
            if not isinstance(scopes, list) or not scopes or not set(scopes) <= set(allowed):
                raise ValueError("Invalid scope grant")
            if targets != "*" and (not isinstance(targets, list) or not all(isinstance(t, str) for t in targets)):
                raise ValueError("Invalid target list")
            if coverage != "*" and (targets == "*" or not set(targets) <= set(coverage)):
                raise ValueError("Invalid target grant")
            if op == "genesis" and (set(scopes) != set(allowed) or targets != "*"):
                raise ValueError("Invalid genesis permissions")
            subject = body["subject"]
            pub = subject["public_key"]
            raw = p.b64d(pub)
            if len(raw) != 32 or p.b64e(raw) != pub:
                raise ValueError("Invalid subject public key")
            kind = subject["kind"]
            device = subject.get("device_id") if kind == "device" else None
            if kind not in ("device", "client") or (kind == "device" and not isinstance(device, str)):
                raise ValueError("Invalid fleet subject")
            label = str(subject.get("label") or "")
            plat = str(subject.get("platform") or "")
            db.execute("INSERT INTO fleet_members(pub, device_id, scopes, targets, kind, label, platform) VALUES(?,?,?,?,?,?,?)",
                       (pub, device, json.dumps(scopes), json.dumps(targets), kind, label, plat))
        elif op == "remove":
            db.execute("DELETE FROM fleet_members WHERE pub=?", (body["subject"]["public_key"],))
        elif op != "set-policy":
            raise ValueError("Unknown fleet operation")
        if op == "set-policy" or (op == "genesis" and "policy" in body):
            approval = body["policy"]["require_approval"]
            if coverage != "*" or type(approval) is not bool:
                raise ValueError("Invalid policy update")
            db.execute("UPDATE fleet_meta SET require_approval=?", (approval,))
