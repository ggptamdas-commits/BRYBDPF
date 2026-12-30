-- 0004_phase6_hardening.sql — audit log + normalized search (additive only).
-- No admin role split (owner decision 2026-12-30). Session-token hashing and
-- versioned PBKDF2 password hashes need no schema change: both fit the
-- existing token / password_hash TEXT columns, and legacy rows are upgraded
-- in place on next successful use.
-- NOTE: ALTER TABLE ADD COLUMN is not idempotent in SQLite; when applying
-- manually via API, skip statements that report "duplicate column". The
-- runtime ensureOptionalFields() also adds these, so deploy order is safe
-- either way.

CREATE TABLE IF NOT EXISTS admin_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER,
  admin_email TEXT,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id INTEGER,
  details TEXT,
  ip TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_log(created_at);

ALTER TABLE donors ADD COLUMN search_norm TEXT;
ALTER TABLE donors ADD COLUMN phone_norm TEXT;
ALTER TABLE blood_requests ADD COLUMN search_norm TEXT;
ALTER TABLE blood_requests ADD COLUMN phone_norm TEXT;

CREATE INDEX IF NOT EXISTS idx_donors_phone_norm ON donors(phone_norm);
CREATE INDEX IF NOT EXISTS idx_requests_phone_norm ON blood_requests(phone_norm);

UPDATE donors
SET phone_norm = CASE WHEN phone LIKE '8801%' AND length(phone) = 13 THEN substr(phone, 3) ELSE phone END
WHERE phone_norm IS NULL;

UPDATE donors
SET search_norm = lower(coalesce(name,'') || ' ' || coalesce(district,'') || ' ' || coalesce(thana,'') || ' ' || coalesce(area,'') || ' ' || coalesce(current_address,'') || ' ' || coalesce(blood_group,'') || ' ' || coalesce(phone,''))
WHERE search_norm IS NULL;

UPDATE blood_requests
SET phone_norm = CASE WHEN contact_phone LIKE '8801%' AND length(contact_phone) = 13 THEN substr(contact_phone, 3) ELSE contact_phone END
WHERE phone_norm IS NULL;

UPDATE blood_requests
SET search_norm = lower(coalesce(patient_name,'') || ' ' || coalesce(requester_name,'') || ' ' || coalesce(hospital_name,'') || ' ' || coalesce(location,'') || ' ' || coalesce(district,'') || ' ' || coalesce(thana,'') || ' ' || coalesce(blood_group,'') || ' ' || coalesce(contact_phone,''))
WHERE search_norm IS NULL;
