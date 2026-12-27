"""Case-scoped, authenticated audit records."""
import hashlib
import hmac
import json
import os
import secrets

SCHEMA = """
CREATE TABLE IF NOT EXISTS custody_seals (
    event_id INTEGER PRIMARY KEY REFERENCES events(id),
    previous TEXT NOT NULL,
    seal TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'Audit events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'Audit events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS seals_no_update BEFORE UPDATE ON custody_seals
BEGIN SELECT RAISE(ABORT, 'Custody seals are append-only'); END;
CREATE TRIGGER IF NOT EXISTS seals_no_delete BEFORE DELETE ON custody_seals
BEGIN SELECT RAISE(ABORT, 'Custody seals are append-only'); END;
CREATE TRIGGER IF NOT EXISTS evidence_identity_no_update
BEFORE UPDATE OF id, case_id, filename, created, data ON evidence
BEGIN SELECT RAISE(ABORT, 'Evidence intake records are immutable'); END;
CREATE TRIGGER IF NOT EXISTS evidence_no_delete BEFORE DELETE ON evidence
BEGIN SELECT RAISE(ABORT, 'Evidence intake records are immutable'); END;
"""

GENESIS = "0" * 64


def load_key(root, connection):
    path = root / "custody.key"
    if not path.exists():
        if connection.execute("SELECT 1 FROM custody_seals LIMIT 1").fetchone():
            raise RuntimeError("Restore custody.key from backup before opening this evidence store.")
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            pass
        else:
            with os.fdopen(fd, "wb") as output:
                output.write(secrets.token_bytes(32))
    key = path.read_bytes()
    if len(key) != 32:
        raise RuntimeError("Invalid custody key.")
    return key


def digest_file(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def sign(key, event, previous):
    canonical = json.dumps([1, previous, dict(event)], sort_keys=True, separators=(",", ":"))
    return hmac.new(key, canonical.encode("ascii"), hashlib.sha256).hexdigest()


def append(connection, key, event_id):
    event = connection.execute("SELECT * FROM events WHERE id=?", (event_id,)).fetchone()
    recent = connection.execute("""
        SELECT seal FROM custody_seals JOIN events ON events.id=custody_seals.event_id
        WHERE events.case_id=? ORDER BY event_id DESC LIMIT 1
    """, (event["case_id"],)).fetchone()
    previous = recent["seal"] if recent else GENESIS
    connection.execute("INSERT INTO custody_seals VALUES(?,?,?)",
                       (event_id, previous, sign(key, event, previous)))


def verify(connection, key, case_id):
    rows = connection.execute("""
        SELECT events.*, custody_seals.previous, custody_seals.seal
        FROM events LEFT JOIN custody_seals ON events.id=custody_seals.event_id
        WHERE case_id=? ORDER BY id
    """, (case_id,)).fetchall()
    previous = GENESIS
    unsealed = 0
    valid = True
    entries = []
    for row in rows:
        event = dict(row)
        link, seal = event.pop("previous"), event.pop("seal")
        if seal is None:
            unsealed += 1
            valid &= not entries
            continue
        valid &= link == previous and hmac.compare_digest(seal, sign(key, event, previous))
        entries.append({"event": event, "previous": link, "seal": seal})
        previous = seal
        if event["action"] == "Evidence ingested":
            payload = json.loads(event["data"])
            intake = connection.execute("SELECT * FROM evidence WHERE id=?", (event["evidence_id"],)).fetchone()
            expected = payload.get("intake metadata SHA-256")
            valid &= bool(intake and intake["case_id"] == case_id and intake["filename"] == payload["filename"]
                          and expected == hashlib.sha256(intake["data"].encode()).hexdigest())
    status = "invalid" if not valid else "verified" if entries else "unsealed"
    return {"status": status, "legacy event count": unsealed,
            "sealed event count": len(entries), "head": previous, "entries": entries}
