import Database from 'better-sqlite3'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type DB = Database.Database

/**
 * 当前 schema 版本。写入 PRAGMA user_version；openDb 据此判定兼容性。
 * v1→v2 为仅加列的兼容迁移（business_systems/consumers 各加 origin）；
 * v2→v3 为仅加表的兼容迁移（daily_usage_rollups/usage_rollup_runs/usage_rollup_state）；
 * v3→v4 为仅加表的兼容迁移（usage_rollup_jobs 任务历史）；
 * v4→v5 为仅改数据的兼容迁移（daily_usage_rollups 存量小数取整，对齐采集器落库取整口径）；
 * v5→v6 为仅加表的兼容迁移（system_owners 多负责人，存量单负责人自动迁入），
 * v6→v7 重建 model_catalog（去掉 route_name 列级 UNIQUE，改为仅约束启用模型的部分唯一索引）
 * 并加 system_requests / app_settings 两表；全部数据与主键保留，
 * 均自动升级、数据保留；更早的旧库（user_version=0 且已含旧结构）与未来版本（>7）
 * 启动时明确报版本不兼容，不自动清空或破坏性升级；开发环境应改用新的 SQLite 文件，旧文件保留备份。
 */
export const REQUIRED_SCHEMA_VERSION = 7

/**
 * 定位 schema.sql（bundler 安全）：不使用 `import.meta.url` —— Next 的 webpack 打包会注入
 * 独立的 URL 类，令 `fileURLToPath(new URL(...))` 的 instanceof 校验失败（ERR_INVALID_ARG_TYPE）。
 * 改为按候选路径探测：dev/test/build 下 cwd=项目根；standalone 生产由镜像将 schema.sql
 * 复制到 server 同级目录。惰性调用，模块导入期不触发。
 */
function resolveSchemaPath(): string {
  const candidates = [join(process.cwd(), 'src/lib/db/schema.sql'), join(process.cwd(), 'schema.sql')]
  for (const p of candidates) if (existsSync(p)) return p
  throw new Error(`schema.sql 未找到，已尝试: ${candidates.join(', ')}`)
}

/**
 * 打开 SQLite 连接。启用外键（引用完整性由 DB 强制，测试夹具须按真实引用顺序建数据）。
 * ':memory:' 跳过 WAL（内存库不支持）。
 *
 * 版本守卫：
 *  - 全新库（无任何表）→ 执行 schema.sql 建表并写入 user_version = REQUIRED_SCHEMA_VERSION。
 *  - user_version=1 → 白名单式加列迁移至 v2（幂等，仅 ALTER TABLE ADD COLUMN）。
 *  - 其余版本不匹配（含 v0 旧库、未来版本）→ 抛出版本不兼容错误，绝不破坏性升级或清空。
 *  - 已建表且版本匹配 → 直接复用（幂等重开）。
 */
export function openDb(path: string): DB {
  const db = new Database(path)
  db.pragma('foreign_keys = ON')
  if (path !== ':memory:') db.pragma('journal_mode = WAL')

  const currentVersion = (db.pragma('user_version', { simple: true }) as number) ?? 0
  const hasTables =
    db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='business_systems'`)
      .get() != null

  if (!hasTables) {
    if (currentVersion !== 0) {
      // 有版本号却没有任何表：异常情况，避免静默重建掩盖数据丢失。
      throw new Error(
        `数据库状态异常：user_version=${currentVersion} 但未发现任何表。请使用新的数据库文件。`,
      )
    }
    db.exec(readFileSync(resolveSchemaPath(), 'utf8'))
    db.pragma(`user_version = ${REQUIRED_SCHEMA_VERSION}`)
    return db
  }

  if (currentVersion === REQUIRED_SCHEMA_VERSION) return db
  if (
    currentVersion === 1 ||
    currentVersion === 2 ||
    currentVersion === 3 ||
    currentVersion === 4 ||
    currentVersion === 5 ||
    currentVersion === 6
  ) {
    migrate(db, currentVersion)
    return db
  }
  throw new Error(
    `数据库 schema 版本不兼容：当前 user_version=${currentVersion}，需要 ${REQUIRED_SCHEMA_VERSION}。` +
      `不做破坏性自动升级；请切换到新的 SQLite 文件并保留旧文件备份。`,
  )
}

/** 列存在性检查（PRAGMA table_info），供加列迁移幂等重跑。 */
function columnExists(db: DB, table: string, column: string): boolean {
  return (db.pragma(`table_info(${table})`) as { name: string }[]).some((c) => c.name === column)
}

/**
 * 白名单式加列迁移：只允许从已知旧版本逐级补齐新增列，绝不改列/删列/重建表。
 * 每列先查存在性再 ALTER，半迁移状态（部分列已加、版本号未写）重开可幂等补齐。
 */
function migrate(db: DB, from: number): void {
  // 逐级补齐，绝不改列/删列/重建表；每级幂等，半迁移状态重开可续补。
  if (from === 1) {
    // v1→v2：业务系统与消费者各加来源标记（platform 平台创建 / external 外部接入只读）
    for (const table of ['business_systems', 'consumers']) {
      if (!columnExists(db, table, 'origin')) {
        db.exec(
          `ALTER TABLE ${table} ADD COLUMN origin TEXT NOT NULL DEFAULT 'platform'
           CHECK (origin IN ('platform','external'))`,
        )
      }
    }
    db.pragma('user_version = 2')
    from = 2
  }
  if (from === 2) {
    // v2→v3：仅新增用量日汇总三表/索引。schema.sql 全为 CREATE ... IF NOT EXISTS，
    // 对已存在表是幂等 no-op，只补齐缺失的 v3 表，绝不触碰或重建既有表与数据。
    db.exec(readFileSync(resolveSchemaPath(), 'utf8'))
    db.pragma('user_version = 3')
    from = 3
  }
  if (from === 3) {
    // v3→v4：仅新增 usage_rollup_jobs 表/索引（任务级执行历史）。同款幂等加表，
    // 绝不触碰或重建既有表与数据。
    db.exec(readFileSync(resolveSchemaPath(), 'utf8'))
    db.pragma('user_version = 4')
    from = 4
  }
  if (from === 4) {
    // v4→v5：仅改数据不改结构——存量日汇总小数取整（round 幂等，可重入）。
    // 背景：increase() 外推产出小数，v5 起采集器落库前取整；本迁移把历史行对齐同一口径，
    // 每行偏差 ≤0.5，早于上游 retention 的历史无法重采，取整即最优整数估计。
    db.exec(
      `UPDATE daily_usage_rollups
       SET input_tokens = round(input_tokens),
           output_tokens = round(output_tokens),
           request_count = round(request_count),
           service_duration_ms = round(service_duration_ms),
           first_token_duration_ms = round(first_token_duration_ms)`,
    )
    db.pragma('user_version = 5')
    from = 5
  }
  if (from === 5) {
    // v5→v6：仅加表（system_owners 多负责人）+ 存量数据迁移。schema.sql 为
    // CREATE ... IF NOT EXISTS，对已存在表是幂等 no-op；存量单负责人从
    // business_systems.owner_empno 迁入（INSERT OR IGNORE 幂等，UNIQUE 防重；空工号除外）。
    // business_systems 旧列保留不删（历史快照仍依赖），v6 起新代码写入路径不再使用。
    db.exec(readFileSync(resolveSchemaPath(), 'utf8'))
    db.exec(
      `INSERT OR IGNORE INTO system_owners (system_id, owner_empno, created_at)
       SELECT id, owner_empno, created_at FROM business_systems WHERE owner_empno <> ''`,
    )
    db.pragma(`user_version = 6`)
    from = 6
  }
  if (from === 6) {
    // v6→v7：SQLite 不支持 DROP CONSTRAINT，route_name 的列级 UNIQUE 只能靠重建 model_catalog 去掉。
    // 按 SQLite 官方「表重建」流程：关外键 → 事务内建新表、整表拷贝（含 id）、删旧表、改名 →
    // 外键检查 → 恢复外键；数据与主键原样保留，子表对 model_catalog(id) 的引用不受影响。
    // schema.sql 对已存在表是幂等 no-op，只补齐部分唯一索引与 system_requests / app_settings。
    db.pragma('foreign_keys = OFF')
    try {
      db.transaction(() => {
        db.exec(
          `CREATE TABLE model_catalog_v7 (
             id           INTEGER PRIMARY KEY AUTOINCREMENT,
             model_key    TEXT NOT NULL UNIQUE,
             display_name TEXT NOT NULL,
             route_name   TEXT,
             enabled      INTEGER NOT NULL DEFAULT 1,
             sort_order   INTEGER NOT NULL DEFAULT 0,
             created_at   TEXT NOT NULL,
             updated_at   TEXT NOT NULL
           )`,
        )
        db.exec(
          `INSERT INTO model_catalog_v7 (id, model_key, display_name, route_name, enabled, sort_order, created_at, updated_at)
           SELECT id, model_key, display_name, route_name, enabled, sort_order, created_at, updated_at
           FROM model_catalog ORDER BY id ASC`,
        )
        db.exec(`DROP TABLE model_catalog`)
        db.exec(`ALTER TABLE model_catalog_v7 RENAME TO model_catalog`)
        const violations = db.pragma('foreign_key_check') as unknown[]
        if (violations.length > 0) {
          throw new Error(`model_catalog 重建后外键检查失败：${violations.length} 处违规`)
        }
      })()
    } finally {
      db.pragma('foreign_keys = ON')
    }
    db.exec(readFileSync(resolveSchemaPath(), 'utf8'))
    db.pragma(`user_version = ${REQUIRED_SCHEMA_VERSION}`)
    return
  }
  throw new Error(
    `数据库 schema 版本不兼容：当前 user_version=${from}，需要 ${REQUIRED_SCHEMA_VERSION}。` +
      `不做破坏性自动升级；请切换到新的 SQLite 文件并保留旧文件备份。`,
  )
}
