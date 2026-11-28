-- Forward migration for existing databases created on base 0001_init.sql
-- Adds desktop Bearer OAuth link-binding columns and gated fresh-VPS join/claim columns.
ALTER TABLE login_transactions ADD COLUMN link_session_id TEXT;
ALTER TABLE login_transactions ADD COLUMN link_token_hash TEXT;
ALTER TABLE enroll_requests ADD COLUMN join_mac TEXT;
ALTER TABLE enroll_requests ADD COLUMN poll_token_hash TEXT;
ALTER TABLE enroll_requests ADD COLUMN claimed_at INTEGER;
