-- Phase 3 Control Plane D1 SQLite Schema (Frozen Wave 0 Contract)
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  contact_email TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_contact_email
  ON accounts (contact_email) WHERE contact_email IS NOT NULL;

CREATE TABLE IF NOT EXISTS identities (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('wechat', 'qq', 'google', 'email')),
  namespace TEXT NOT NULL,
  subject TEXT NOT NULL,
  union_id TEXT,
  email TEXT,
  email_verified_at INTEGER,
  raw_profile_json TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (provider, namespace, subject)
);

CREATE INDEX IF NOT EXISTS idx_identities_account ON identities (account_id);
CREATE INDEX IF NOT EXISTS idx_identities_union ON identities (provider, union_id) WHERE union_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  refresh_hash TEXT NOT NULL UNIQUE,
  client_kind TEXT NOT NULL CHECK (client_kind IN ('web', 'desktop', 'device', 'mobile')),
  client_label TEXT NOT NULL,
  device_id TEXT,
  endpoint_fp TEXT,
  reauth_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions (account_id);

CREATE TABLE IF NOT EXISTS login_transactions (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('wechat', 'qq', 'google')),
  intent TEXT NOT NULL CHECK (intent IN ('login', 'link')),
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  pkce_verifier TEXT,
  oidc_nonce TEXT,
  app_redirect_uri TEXT,
  app_code_challenge TEXT,
  app_state TEXT,
  browser_binding_hash TEXT,
  link_session_id TEXT,
  link_token_hash TEXT,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS email_challenges (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  intent TEXT NOT NULL CHECK (intent IN ('login', 'link')),
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_email_challenges_email_created ON email_challenges (email, created_at DESC);

CREATE TABLE IF NOT EXISTS app_codes (
  code_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  code_challenge TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS device_auth_codes (
  device_code_hash TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  platform TEXT NOT NULL,
  public_key TEXT NOT NULL,
  interval_sec INTEGER NOT NULL DEFAULT 5,
  last_poll_at INTEGER,
  expires_at INTEGER NOT NULL,
  approved_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  endpoint_fp TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('device', 'client')),
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  route_hints_json TEXT NOT NULL DEFAULT '[]',
  key_changed_at INTEGER,
  last_seen_at INTEGER NOT NULL,
  hidden_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_devices_fp ON devices (account_id, endpoint_fp);

CREATE TABLE IF NOT EXISTS fleet_entries (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  body_jcs TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, seq)
);

CREATE TABLE IF NOT EXISTS enroll_requests (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,
  endpoint_fp TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('device', 'client')),
  device_id TEXT,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  head_seq INTEGER NOT NULL,
  head_hash TEXT NOT NULL,
  approver_public_key TEXT,
  challenge_nonce TEXT,
  join_mac TEXT,
  poll_token_hash TEXT,
  claimed_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_enroll_requests_account_status ON enroll_requests (account_id, status, expires_at);

CREATE TABLE IF NOT EXISTS enroll_tokens (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  creator_public_key TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  targets_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS room_tickets (
  ticket_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  endpoint_fp TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('device', 'client')),
  device_id TEXT,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_daily (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  relay_bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, day)
);
