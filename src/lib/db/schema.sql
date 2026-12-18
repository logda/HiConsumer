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

-- 模型目录：稳定 model_key，enabled 表示是否接受新申请。
-- route_name 关联的 Higress AI 路由短名，可空；未绑定路由不得接受新增/续期。
-- 路由唯一性只约束启用中的模型（见下方部分唯一索引）：禁用的模型保留路由绑定以派生存量权限，
-- 但不再占用路由，便于「禁用写错的条目 → 新建条目绑定同一路由」。
CREATE TABLE IF NOT EXISTS model_catalog (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  model_key    TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  route_name   TEXT,
  enabled      INTEGER NOT NULL DEFAULT 1,        -- 是否接受新申请；停用不自动回收已有权限
  sort_order   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_model_catalog_route_enabled
  ON model_catalog(route_name) WHERE route_name IS NOT NULL AND enabled = 1;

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

-- 用量日汇总事实表（v3）：T+1 物化 Higress/Prometheus 用量，看板只读本表，历史永久保留。
-- 稀疏存储：仅写入当日有用量的 (consumer_name, model) 组合。不存平均值，平均在查询时以累计时延÷请求数计算。
-- 不对 consumer_name/model 建外键，以容纳未建档消费者与上游未知模型；业务系统归属在查询时经 consumer→system 映射解析。
CREATE TABLE IF NOT EXISTS daily_usage_rollups (
  usage_date              TEXT NOT NULL,           -- TIMEZONE 下的自然日 YYYY-MM-DD
  consumer_name           TEXT NOT NULL,
  model                   TEXT NOT NULL,
  input_tokens            REAL NOT NULL,
  output_tokens           REAL NOT NULL,
  request_count           REAL NOT NULL,
  service_duration_ms     REAL NOT NULL,           -- 累计服务耗时(ms)
  first_token_duration_ms REAL NOT NULL,           -- 累计首 token 耗时(ms)
  collected_at            TEXT NOT NULL,
  PRIMARY KEY (usage_date, consumer_name, model)
);
CREATE INDEX IF NOT EXISTS idx_usage_rollups_consumer_date ON daily_usage_rollups(consumer_name, usage_date);
CREATE INDEX IF NOT EXISTS idx_usage_rollups_model_date ON daily_usage_rollups(model, usage_date);

-- 采集运行台账（v3）：每个自然日一行，区分「成功(含合法零数据日)」「失败可重试」「上游已过期」与「尚未采集」。
CREATE TABLE IF NOT EXISTS usage_rollup_runs (
  usage_date    TEXT PRIMARY KEY,
  status        TEXT NOT NULL CHECK (status IN ('running','success','failed','source_unavailable')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  row_count     INTEGER,
  started_at    TEXT,
  completed_at  TEXT,
  last_error    TEXT,
  source_mode   TEXT,
  updated_at    TEXT NOT NULL
);

-- 采集全局状态（v3）：单行(id=1)，记录 bootstrap 进度、来源保留期、当前任务与最新可用日期边界。
CREATE TABLE IF NOT EXISTS usage_rollup_state (
  id                       INTEGER PRIMARY KEY CHECK (id = 1),
  bootstrap_status         TEXT NOT NULL CHECK (bootstrap_status IN ('pending','running','blocked','complete')),
  configured_backfill_days TEXT NOT NULL,
  source_retention_days    INTEGER,
  source_retention_mode    TEXT CHECK (source_retention_mode IN ('detected','configured')),
  actual_backfill_days     INTEGER,
  available_from           TEXT,
  data_through             TEXT,
  current_job_type         TEXT CHECK (current_job_type IN ('bootstrap','scheduled','retry','reconcile','manual')),
  job_from                 TEXT,
  job_to                   TEXT,
  job_total_days           INTEGER,
  job_completed_days       INTEGER,
  last_success_at          TEXT,
  last_error               TEXT,
  validation_detail        TEXT,                    -- JSON 校验摘要，禁止记录凭据/完整 PromQL
  updated_at               TEXT NOT NULL
);

-- 任务级执行历史（v4）：每次采集任务（bootstrap/scheduled/retry/manual）一行，
-- 开始插 running、结束 finalize；孤儿 running 行由调度器启动时自愈。
-- detail 为当次异常日快照 JSON（failedDates/unavailableDates 各 ≤10 + 总数），不被后续重建改写。
CREATE TABLE IF NOT EXISTS usage_rollup_jobs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  job_type    TEXT NOT NULL CHECK (job_type IN ('bootstrap','scheduled','retry','manual')),
  actor       TEXT NOT NULL,              -- manual=管理员用户名（守卫 sub）；自动任务='system'
  from_date   TEXT NOT NULL,              -- YYYY-MM-DD（tz 自然日）
  to_date     TEXT NOT NULL,
  total_days  INTEGER NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('running','success','partial','failed')),
  succeeded   INTEGER NOT NULL DEFAULT 0,
  failed      INTEGER NOT NULL DEFAULT 0,
  unavailable INTEGER NOT NULL DEFAULT 0,
  error       TEXT,                       -- 终态错误文案（异常/部分失败摘要）
  detail      TEXT,                       -- JSON 快照：{failedDates[≤10], failedTotal, unavailableDates[≤10], unavailableTotal}
  started_at  TEXT NOT NULL,              -- UTC ISO
  finished_at TEXT,                       -- UTC ISO；running 时为 NULL
  updated_at  TEXT NOT NULL
);

-- 看板按开始时间倒序分页查询
CREATE INDEX IF NOT EXISTS idx_rollup_jobs_started ON usage_rollup_jobs(started_at DESC);

-- 系统负责人多对多（v6）：全链路只用工号（姓名退场）；工号 trim 后入库，(system_id, owner_empno) 唯一。
-- 存量单负责人由 v5→v6 迁移从 business_systems.owner_empno 自动迁入（空工号除外）。
CREATE TABLE IF NOT EXISTS system_owners (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  system_id   INTEGER NOT NULL REFERENCES business_systems(id),
  owner_empno TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  UNIQUE(system_id, owner_empno)
);
CREATE INDEX IF NOT EXISTS idx_system_owners_empno ON system_owners(owner_empno);

-- 新建系统申请（v7）：用户在「我的系统」提交建档申请，管理员审批；通过即建档（system_id 回填）。
-- 不预建 business_systems 行，避免未审批的编码占用命名空间。
CREATE TABLE IF NOT EXISTS system_requests (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  system_code     TEXT NOT NULL,                 -- 归一化(去空格+大写)后的编码
  name            TEXT NOT NULL,
  owner_empnos    TEXT NOT NULL,                 -- JSON string[]，去重后的负责人工号
  applicant_empno TEXT NOT NULL,                 -- 提交人（网关身份注入）
  reason          TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_at      TEXT NOT NULL,
  decided_at      TEXT,
  decided_by      TEXT,
  reject_reason   TEXT,
  system_id       INTEGER REFERENCES business_systems(id) -- 审批通过后建档结果；驳回/待审批为 NULL
);
CREATE INDEX IF NOT EXISTS idx_system_requests_status ON system_requests(status);
CREATE INDEX IF NOT EXISTS idx_system_requests_applicant ON system_requests(applicant_empno);

-- 平台设置（v7）：键值对。当前仅 higress_gateway_url —— 用户端 CURL 示例使用的 Higress 网关地址。
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
