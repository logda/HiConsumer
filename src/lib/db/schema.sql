-- Higress 消费者自助管理系统 — SQLite schema
-- 所有时间字段以 UTC ISO8601 存储

CREATE TABLE IF NOT EXISTS applications (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  apply_code      TEXT NOT NULL UNIQUE,
  applicant_name  TEXT NOT NULL,
  applicant_empno TEXT NOT NULL,
  business_system TEXT NOT NULL,
  scenario        TEXT NOT NULL,
  models          TEXT NOT NULL,                 -- JSON array of model_key
  remark          TEXT NOT NULL DEFAULT '',
  validity_type   TEXT NOT NULL CHECK (validity_type IN ('long','short')),
  valid_from      TEXT,
  valid_to        TEXT,                          -- long: NULL
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  created_at      TEXT NOT NULL,
  decided_at      TEXT,
  decided_by      TEXT,
  reject_reason   TEXT
);
CREATE INDEX IF NOT EXISTS idx_applications_status ON applications(status);

CREATE TABLE IF NOT EXISTS consumers (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  application_id  INTEGER NOT NULL UNIQUE,
  consumer_name   TEXT NOT NULL UNIQUE,
  credential_mask TEXT NOT NULL,                 -- 仅后4位掩码，绝不存明文
  validity_type   TEXT NOT NULL CHECK (validity_type IN ('long','short')),
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','revoked')),
  issued_at       TEXT NOT NULL,
  expires_at      TEXT,                          -- long: NULL → Reaper 跳过
  revoked_at      TEXT,
  higress_synced  INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (application_id) REFERENCES applications(id)
);
CREATE INDEX IF NOT EXISTS idx_consumers_expiry ON consumers(status, validity_type, expires_at);

CREATE TABLE IF NOT EXISTS model_catalog (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  model_key    TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id   INTEGER,
  detail      TEXT,                              -- JSON
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_logs(target_type, target_id);
