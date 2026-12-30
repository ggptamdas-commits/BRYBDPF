-- 0002_indexes.sql — missing + composite indexes (additive only).
-- Normalized-column indexes live in 0003, after the columns exist.

CREATE INDEX IF NOT EXISTS idx_donors_bg_active ON donors(blood_group, is_available, is_active);
CREATE INDEX IF NOT EXISTS idx_tg_delivery_status ON telegram_alert_deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_tg_audit_entity ON telegram_admin_audit(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_req_created ON blood_requests(created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON admin_sessions(expires_at);
