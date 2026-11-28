ALTER TABLE enroll_requests ADD COLUMN location_json TEXT;
ALTER TABLE enroll_requests ADD COLUMN response_proof_json TEXT;
ALTER TABLE enroll_requests ADD COLUMN verify_attempts INTEGER NOT NULL DEFAULT 0;
