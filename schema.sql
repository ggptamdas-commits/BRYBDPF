-- BRYBDPF Database Schema (Cloudflare D1) — generated snapshot.
-- Source of truth: migrations/ (additive only). Do not edit by hand.

CREATE TABLE IF NOT EXISTS donors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  blood_group TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  district TEXT NOT NULL,
  area TEXT NOT NULL,
  thana TEXT NOT NULL DEFAULT '',
  current_address TEXT NOT NULL DEFAULT '',
  age INTEGER NOT NULL,
  gender TEXT NOT NULL,
  last_donation_date TEXT,
  total_donations INTEGER DEFAULT 0,
  is_available INTEGER DEFAULT 1,
  is_active INTEGER DEFAULT 1,
  agreed_future_donation INTEGER DEFAULT 1,
  agreed_data_save INTEGER DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  next_available_date TEXT,
  deleted_at TEXT,
  blood_group_norm TEXT
);

CREATE INDEX IF NOT EXISTS idx_donors_bg ON donors(blood_group);
CREATE INDEX IF NOT EXISTS idx_donors_dist ON donors(district);
CREATE INDEX IF NOT EXISTS idx_donors_avail ON donors(is_available);
CREATE INDEX IF NOT EXISTS idx_donors_query ON donors(blood_group, district, is_available);
CREATE INDEX IF NOT EXISTS idx_donors_bg_active ON donors(blood_group, is_available, is_active);

CREATE TABLE IF NOT EXISTS blood_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  patient_name TEXT NOT NULL,
  blood_group TEXT NOT NULL,
  units INTEGER DEFAULT 1,
  hospital_name TEXT NOT NULL,
  district TEXT NOT NULL,
  thana TEXT,
  location TEXT NOT NULL,
  contact_phone TEXT NOT NULL,
  urgency TEXT DEFAULT 'Urgent',
  needed_by TEXT NOT NULL,
  note TEXT,
  hemoglobin TEXT,
  hemoglobin_unknown INTEGER NOT NULL DEFAULT 0,
  status TEXT DEFAULT 'Pending',
  agreed_future_donation INTEGER DEFAULT 1,
  agreed_data_save INTEGER DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now')),
  requester_name TEXT,
  requester_blood_group TEXT,
  requester_current_address TEXT,
  blood_group_norm TEXT,
  status_norm TEXT
);

CREATE INDEX IF NOT EXISTS idx_req_phone ON blood_requests(contact_phone, created_at);
CREATE INDEX IF NOT EXISTS idx_req_status ON blood_requests(status);

CREATE TABLE IF NOT EXISTS admin_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  role TEXT DEFAULT 'admin',
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS login_rate_limit (
  ip_key TEXT PRIMARY KEY,
  attempt_count INTEGER DEFAULT 0,
  last_attempt TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip TEXT NOT NULL,
  email TEXT,
  attempted_at TEXT DEFAULT (datetime('now')),
  success INTEGER DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_login_ip ON login_attempts(ip, attempted_at);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  admin_email TEXT NOT NULL,
  ip TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER,
  token TEXT UNIQUE NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bot_admin_states (
  admin_uid TEXT PRIMARY KEY,
  state TEXT,
  data TEXT,
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS rate_limits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Telegram admin operations: one active owner per request and an append-only audit trail.
CREATE TABLE IF NOT EXISTS telegram_request_claims (
  request_id INTEGER PRIMARY KEY,
  admin_uid TEXT NOT NULL,
  claimed_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS telegram_alert_deliveries (
  request_id INTEGER NOT NULL,
  admin_uid TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_attempt_at TEXT,
  next_attempt_at TEXT,
  delivered_at TEXT,
  alerted_at TEXT,
  alert_attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (request_id, admin_uid)
);

CREATE INDEX IF NOT EXISTS idx_tg_delivery_status ON telegram_alert_deliveries(status, next_attempt_at);

CREATE TABLE IF NOT EXISTS telegram_admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_uid TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id INTEGER,
  details TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_tg_audit_created ON telegram_admin_audit(created_at);
CREATE INDEX IF NOT EXISTS idx_tg_audit_entity ON telegram_admin_audit(entity_type, entity_id);

CREATE INDEX IF NOT EXISTS idx_rate_limits_key_created ON rate_limits(key, created_at);

CREATE TABLE IF NOT EXISTS captcha_challenges (
  id TEXT PRIMARY KEY,
  answer_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_captcha_expires ON captcha_challenges(expires_at);

-- Phase 2 Telegram reliability (additive; runtime DDL in ensureTelegramTables
-- applies the same columns to existing databases).
CREATE TABLE IF NOT EXISTS telegram_update_receipts (
  update_id INTEGER PRIMARY KEY,
  received_at TEXT DEFAULT (datetime('now')),
  status TEXT NOT NULL DEFAULT 'done',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  processed_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tg_receipt_status ON telegram_update_receipts(status, updated_at);

CREATE TABLE IF NOT EXISTS telegram_alert_claims (
  request_id INTEGER PRIMARY KEY,
  claimed_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS donation_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  donor_id INTEGER NOT NULL,
  donation_date TEXT NOT NULL,
  admin_uid TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(donor_id, donation_date)
);

-- Phase 3 indexes
CREATE INDEX IF NOT EXISTS idx_donors_match ON donors(blood_group_norm, is_active, is_available, district);
CREATE INDEX IF NOT EXISTS idx_req_status_created ON blood_requests(status_norm, created_at);
CREATE INDEX IF NOT EXISTS idx_req_created ON blood_requests(created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON admin_sessions(expires_at);
