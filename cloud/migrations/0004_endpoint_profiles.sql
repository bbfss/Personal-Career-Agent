-- Stage 2: Account-wide endpoint display profiles (separate from immutable Fleet Log)
CREATE TABLE IF NOT EXISTS endpoint_profiles (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  key_fp TEXT NOT NULL,
  reported_name TEXT,
  custom_name TEXT,
  platform TEXT NOT NULL DEFAULT 'unknown',
  name_rev INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, key_fp)
);
