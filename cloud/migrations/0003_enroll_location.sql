ALTER TABLE enroll_requests ADD COLUMN location_json TEXT;
ALTER TABLE enroll_requests ADD COLUMN response_proof_json TEXT;
ALTER TABLE enroll_requests ADD COLUMN verify_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE enroll_requests ADD COLUMN auto_eligible INTEGER NOT NULL DEFAULT 0;
ALTER TABLE enroll_requests ADD COLUMN supports_pin6 INTEGER NOT NULL DEFAULT 0;
ALTER TABLE enroll_requests ADD COLUMN challenge_mode TEXT;
ALTER TABLE room_tickets ADD COLUMN key_fp TEXT;
