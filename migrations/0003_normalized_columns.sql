-- 0003_normalized_columns.sql — normalized blood group / status (additive).
-- Old columns stay untouched; code dual-writes both and reads with
-- COALESCE(norm, legacy) fallback during transition.
-- NOTE: ALTER TABLE ADD COLUMN is not idempotent in SQLite; wrangler
-- migrations tracking (d1_migrations) prevents re-running. When applying
-- manually via API, skip statements that report "duplicate column".

ALTER TABLE donors ADD COLUMN blood_group_norm TEXT;
ALTER TABLE blood_requests ADD COLUMN blood_group_norm TEXT;
ALTER TABLE blood_requests ADD COLUMN status_norm TEXT;

UPDATE donors
SET blood_group_norm = REPLACE(UPPER(TRIM(blood_group)), ' ', '')
WHERE blood_group_norm IS NULL;

UPDATE blood_requests
SET blood_group_norm = REPLACE(UPPER(TRIM(blood_group)), ' ', ''),
    status_norm = LOWER(TRIM(status))
WHERE blood_group_norm IS NULL OR status_norm IS NULL;

CREATE INDEX IF NOT EXISTS idx_donors_match ON donors(blood_group_norm, is_active, is_available, district);
CREATE INDEX IF NOT EXISTS idx_req_status_created ON blood_requests(status_norm, created_at);
