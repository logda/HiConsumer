-- 系统 / 消费者 / 模型授权 重构后的 SQLite schema
-- 所有时间字段以 UTC ISO8601 存储。启用外键，测试夹具须按引用顺序建数据。
-- 关系：业务系统 1:1 消费者 1:N 当前模型权限 N:1 模型目录；申请单 N:1 系统，申请单 1:N 明细。

-- 业务系统主数据：稳定的用量归属主体。状态 pending(待确认)/active(启用)/disabled(停用)。
CREATE TABLE IF NOT EXISTS business_systems (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  system_code     TEXT NOT NULL UNIQUE,          -- 归一化(去空格+大写)后唯一；名称可改，编码不随名称变
  name            TEXT NOT NULL,
  owner_name      TEXT NOT NULL,
  owner_empno     TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','disabled')),
  origin          TEXT NOT NULL DEFAULT 'platform' CHECK (origin IN ('platform','external')), -- 来源：platform 平台创建 / external 外部接入只读
  disabled_reason TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

-- 模型目录：稳定 model_key，规范化 route_name 唯一，enabled 表示是否接受新申请。
CREATE TABLE IF NOT EXISTS model_catalog (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  model_key    TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  route_name   TEXT UNIQUE,                       -- 关联的 Higress AI 路由短名，唯一且可空；未绑定路由不得接受新增/续期
  enabled      INTEGER NOT NULL DEFAULT 1,        -- 是否接受新申请；停用不自动回收已有权限
  sort_order   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- 消费者：系统的唯一稳定网关身份。首次申请时预留(status='reserved', credential NULL)，首次批准才开通。
-- 删除旧的 application_id 与消费者级有效期；到期只由 consumer_model_grants.expires_at 表达。
CREATE TABLE IF NOT EXISTS consumers (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  system_id       INTEGER NOT NULL UNIQUE REFERENCES business_systems(id),
  consumer_name   TEXT NOT NULL UNIQUE,           -- 系统级不可变标识，创建一次后固定
  credential_mask TEXT,                           -- 开通前为 NULL
  credential      TEXT,                           -- 明文，仅管理员按需揭示；开通前为 NULL
  status          TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','active','revoked')),
  origin          TEXT NOT NULL DEFAULT 'platform' CHECK (origin IN ('platform','external')), -- 来源：platform 平台创建 / external 外部接入只读（凭证在外部，永不产生同步待办）
  issued_at       TEXT,
  -- 网关开通同步态（消费者实体本身的增删/启停）
  desired_version INTEGER NOT NULL DEFAULT 0,     -- 期望态变更即自增
  synced_version  INTEGER NOT NULL DEFAULT 0,     -- 已成功应用到网关的版本
  sync_state      TEXT NOT NULL DEFAULT 'pending' CHECK (sync_state IN ('pending','synced','failed')),
  last_sync_error TEXT,
  last_synced_at  TEXT,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_consumers_sync ON consumers(sync_state, desired_version);

-- 申请单：归属单一系统，一单一种操作。models/有效期移到 application_items。
CREATE TABLE IF NOT EXISTS applications (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  system_id       INTEGER NOT NULL REFERENCES business_systems(id),
  request_type    TEXT NOT NULL CHECK (request_type IN ('add','renew','revoke')),
  applicant_name  TEXT NOT NULL,
  applicant_empno TEXT NOT NULL,
  scenario        TEXT NOT NULL,
  remark          TEXT NOT NULL DEFAULT '',
  initiated_by    TEXT NOT NULL DEFAULT 'applicant' CHECK (initiated_by IN ('applicant','admin')),
  system_snapshot TEXT NOT NULL,                  -- JSON：提交时的系统编码/名称/负责人快照
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  created_at      TEXT NOT NULL,
  decided_at      TEXT,
  decided_by      TEXT,
  reject_reason   TEXT,
  revoke_reason   TEXT                            -- 管理员紧急撤销理由
);
CREATE INDEX IF NOT EXISTS idx_applications_status ON applications(status);
CREATE INDEX IF NOT EXISTS idx_applications_system ON applications(system_id);

-- 申请明细：一单多模型，各模型可有不同到期日；记录审批前后快照与执行后的权限版本。
CREATE TABLE IF NOT EXISTS application_items (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  application_id       INTEGER NOT NULL REFERENCES applications(id),
  model_id             INTEGER NOT NULL REFERENCES model_catalog(id),
  requested_expires_at TEXT,                       -- NULL=长期
  before_snapshot      TEXT,                        -- JSON：审批时该 (consumer,model) 权限的前态
  after_snapshot       TEXT,                        -- JSON：审批后的权限后态
  grant_version        INTEGER,                     -- 执行后写回 consumer_model_grants 的版本
  UNIQUE(application_id, model_id)
);

-- 当前模型权限：每个 (consumer, model) 只有一行，回答系统现在是否可用某模型及何时到期。
-- status active/revoked/expired；到期只用 expires_at(NULL=长期)。route_name 由 model_catalog 派生，不冗余存。
CREATE TABLE IF NOT EXISTS consumer_model_grants (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  consumer_id     INTEGER NOT NULL REFERENCES consumers(id),
  model_id        INTEGER NOT NULL REFERENCES model_catalog(id),
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked','expired')),
  expires_at      TEXT,                             -- NULL=长期
  version         INTEGER NOT NULL DEFAULT 1,       -- 期望态版本，每次状态/期限变更自增
  synced_version  INTEGER NOT NULL DEFAULT 0,       -- 已成功应用到网关的版本
  sync_state      TEXT NOT NULL DEFAULT 'pending' CHECK (sync_state IN ('pending','synced','failed')),
  last_sync_error TEXT,
  last_synced_at  TEXT,
  last_item_id    INTEGER REFERENCES application_items(id),
  granted_at      TEXT,
  revoked_at      TEXT,
  expired_at      TEXT,
  UNIQUE(consumer_id, model_id)
);
CREATE INDEX IF NOT EXISTS idx_grants_sync ON consumer_model_grants(sync_state, version);
CREATE INDEX IF NOT EXISTS idx_grants_status_expiry ON consumer_model_grants(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_grants_consumer ON consumer_model_grants(consumer_id);

CREATE TABLE IF NOT EXISTS audit_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id   INTEGER,
  detail      TEXT,                                 -- JSON，禁止记录明文 Key
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_logs(target_type, target_id);
