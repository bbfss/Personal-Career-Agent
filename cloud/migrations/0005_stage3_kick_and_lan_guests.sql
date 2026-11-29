ALTER TABLE sessions ADD COLUMN key_bound_at INTEGER;

CREATE TABLE IF NOT EXISTS lan_guests (
  account_id TEXT NOT NULL,
  host_device_id TEXT NOT NULL,
  host_key_fp TEXT NOT NULL,
  session_id TEXT NOT NULL,
  label TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  expires_at INTEGER,
  last_seen_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, host_device_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_lan_guests_account ON lan_guests(account_id, revoked_at);
