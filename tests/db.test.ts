import { describe, test, expect } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb, REQUIRED_SCHEMA_VERSION } from '../src/lib/db'

const EXPECTED_TABLES = [
  'business_systems',
  'model_catalog',
  'consumers',
  'applications',
  'application_items',
  'consumer_model_grants',
  'audit_logs',
  'daily_usage_rollups',
  'usage_rollup_runs',
  'usage_rollup_state',
  'usage_rollup_jobs',
  'system_owners',
  'system_requests',
  'app_settings',
]

function tableNames(db: Database.Database): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r: any) => r.name)
}

function columnNames(db: Database.Database, table: string): string[] {
  return (db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name)
}

describe('openDb', () => {
  test('全新库建出全部表（含用量汇总、负责人、系统申请、设置表）并写入 user_version=REQUIRED', () => {
    const db = openDb(':memory:')
    expect(tableNames(db)).toEqual(expect.arrayContaining(EXPECTED_TABLES))
    expect(db.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
    db.close()
  })

  test('启用外键: 消费者引用不存在系统被拒绝', () => {
    const db = openDb(':memory:')
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
    expect(() =>
      db
        .prepare(`INSERT INTO consumers (system_id, consumer_name, created_at) VALUES (999,'x','t')`)
        .run(),
    ).toThrow()
    db.close()
  })

  test('合法库幂等重开: 版本保持, 数据不丢', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'ok.sqlite')
    try {
      const db = openDb(file)
      db.prepare(
        `INSERT INTO business_systems (system_code,name,owner_name,owner_empno,status,created_at,updated_at)
         VALUES ('S1','系统一','张三','E1','pending','t','t')`,
      ).run()
      db.close()

      const db2 = openDb(file)
      expect(db2.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
      expect(db2.prepare(`SELECT COUNT(*) AS n FROM business_systems`).get()).toEqual({ n: 1 })
      db2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('版本守卫: 已建表但 user_version 不匹配 → 抛不兼容错误, 不清空数据', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'old.sqlite')
    try {
      // 构造重构前的旧库：有 business_systems 表但 user_version=0（默认）
      const raw = new Database(file)
      raw.exec(`CREATE TABLE business_systems (id INTEGER PRIMARY KEY, system_code TEXT)`)
      raw.prepare(`INSERT INTO business_systems (system_code) VALUES ('LEGACY')`).run()
      raw.close()

      expect(() => openDb(file)).toThrow(/版本不兼容/)

      // 未被破坏性清空：旧数据仍在
      const check = new Database(file)
      expect(check.prepare(`SELECT COUNT(*) AS n FROM business_systems`).get()).toEqual({ n: 1 })
      check.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('异常守卫: 有 user_version 却无任何表 → 抛状态异常', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'weird.sqlite')
    try {
      const raw = new Database(file)
      raw.pragma(`user_version = ${REQUIRED_SCHEMA_VERSION}`)
      raw.close()
      expect(() => openDb(file)).toThrow(/状态异常/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('openDb v1→v2→v3→v4 迁移', () => {
  /** 用 v1 schema 快照建旧库（user_version=1）并埋入存量数据，返回库文件路径。 */
  function makeV1Db(file: string, opts?: { preAddSystemsOrigin?: boolean }): void {
    const raw = new Database(file)
    raw.exec(readFileSync(join(process.cwd(), 'tests/fixtures/schema-v1.sql'), 'utf8'))
    raw.pragma('user_version = 1')
    raw
      .prepare(
        `INSERT INTO business_systems (system_code,name,owner_name,owner_empno,status,created_at,updated_at)
         VALUES ('S1','系统一','张三','E1','active','t','t')`,
      )
      .run()
    raw
      .prepare(`INSERT INTO consumers (system_id,consumer_name,created_at) VALUES (1,'agent-s1','t')`)
      .run()
    if (opts?.preAddSystemsOrigin) {
      // 模拟半迁移状态：business_systems.origin 已加、consumers.origin 未加、版本号仍为 1
      raw.exec(
        `ALTER TABLE business_systems ADD COLUMN origin TEXT NOT NULL DEFAULT 'platform'
         CHECK (origin IN ('platform','external'))`,
      )
    }
    raw.close()
  }

  test('v1 库自动升 v7：加 origin 列、建用量汇总表（含 jobs）、存量行保留且默认 platform', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'v1.sqlite')
    try {
      makeV1Db(file)
      const db = openDb(file)
      expect(db.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
      expect(columnNames(db, 'business_systems')).toContain('origin')
      expect(columnNames(db, 'consumers')).toContain('origin')
      expect(tableNames(db)).toEqual(
        expect.arrayContaining(['daily_usage_rollups', 'usage_rollup_runs', 'usage_rollup_state', 'usage_rollup_jobs']),
      )
      expect(db.prepare(`SELECT system_code, origin FROM business_systems`).get()).toEqual({
        system_code: 'S1',
        origin: 'platform',
      })
      expect(db.prepare(`SELECT consumer_name, origin FROM consumers`).get()).toEqual({
        consumer_name: 'agent-s1',
        origin: 'platform',
      })
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('已迁移库幂等重开：版本仍为 REQUIRED、不报重复列', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'v1.sqlite')
    try {
      makeV1Db(file)
      openDb(file).close()
      const db2 = openDb(file)
      expect(db2.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
      expect(db2.prepare(`SELECT COUNT(*) AS n FROM business_systems`).get()).toEqual({ n: 1 })
      db2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('半迁移状态（仅 business_systems 已加列）重开：幂等补齐 consumers.origin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'half.sqlite')
    try {
      makeV1Db(file, { preAddSystemsOrigin: true })
      const db = openDb(file)
      expect(db.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
      expect(columnNames(db, 'consumers')).toContain('origin')
      expect(db.prepare(`SELECT origin FROM business_systems`).get()).toEqual({ origin: 'platform' })
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('全新库：user_version=REQUIRED 且两表含 origin 列', () => {
    const db = openDb(':memory:')
    expect(db.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
    expect(REQUIRED_SCHEMA_VERSION).toBe(7)
    expect(columnNames(db, 'business_systems')).toContain('origin')
    expect(columnNames(db, 'consumers')).toContain('origin')
    db.close()
  })

  test('fail-fast 保持：user_version=8 未知版本 → 抛版本不兼容', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'future.sqlite')
    try {
      makeV1Db(file)
      const raw = new Database(file)
      raw.pragma('user_version = 8')
      raw.close()
      expect(() => openDb(file)).toThrow(/版本不兼容/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('openDb v2→v3 加表迁移', () => {
  /** 构造真实 v2 库：含 origin 列、user_version=2、无用量汇总表，并埋入存量数据。 */
  function makeV2Db(file: string): void {
    const raw = new Database(file)
    raw.exec(readFileSync(join(process.cwd(), 'tests/fixtures/schema-v1.sql'), 'utf8'))
    for (const table of ['business_systems', 'consumers']) {
      raw.exec(
        `ALTER TABLE ${table} ADD COLUMN origin TEXT NOT NULL DEFAULT 'platform'
         CHECK (origin IN ('platform','external'))`,
      )
    }
    raw.pragma('user_version = 2')
    raw
      .prepare(
        `INSERT INTO business_systems (system_code,name,owner_name,owner_empno,status,origin,created_at,updated_at)
         VALUES ('S1','系统一','张三','E1','active','platform','t','t')`,
      )
      .run()
    raw.close()
  }

  test('v2 库升级前无汇总表，升级后补齐且存量数据保留', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'v2.sqlite')
    try {
      makeV2Db(file)
      // 升级前：确无 v3 三表
      const before = new Database(file)
      expect(tableNames(before)).not.toContain('daily_usage_rollups')
      before.close()

      const db = openDb(file)
      expect(db.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
      expect(tableNames(db)).toEqual(
        expect.arrayContaining(['daily_usage_rollups', 'usage_rollup_runs', 'usage_rollup_state', 'usage_rollup_jobs']),
      )
      // 非破坏性：存量业务数据保留
      expect(db.prepare(`SELECT COUNT(*) AS n FROM business_systems`).get()).toEqual({ n: 1 })
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('v2→v5 幂等重开：版本仍为 5、不报重复表', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'v2.sqlite')
    try {
      makeV2Db(file)
      openDb(file).close()
      const db2 = openDb(file)
      expect(db2.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
      expect(db2.prepare(`SELECT COUNT(*) AS n FROM business_systems`).get()).toEqual({ n: 1 })
      db2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('openDb v3→v4 加表迁移', () => {
  /** 构造真实 v3 库：schema-v3 fixture（无 jobs 表）+ user_version=3 + 存量数据。 */
  function makeV3Db(file: string): void {
    const raw = new Database(file)
    raw.exec(readFileSync(join(process.cwd(), 'tests/fixtures/schema-v3.sql'), 'utf8'))
    raw.pragma('user_version = 3')
    raw
      .prepare(
        `INSERT INTO business_systems (system_code,name,owner_name,owner_empno,status,origin,created_at,updated_at)
         VALUES ('S1','系统一','张三','E1','active','platform','t','t')`,
      )
      .run()
    raw.close()
  }

  test('v3 库升级前无 jobs 表，升级后补齐（含索引）且存量数据保留、版本=REQUIRED', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'v3.sqlite')
    try {
      makeV3Db(file)
      // 升级前：确无 jobs 表
      const before = new Database(file)
      expect(tableNames(before)).not.toContain('usage_rollup_jobs')
      before.close()

      const db = openDb(file)
      expect(db.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
      expect(tableNames(db)).toContain('usage_rollup_jobs')
      // 索引同步补齐（看板按 started_at DESC 查询依赖）
      expect(
        db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_rollup_jobs_started'`).get(),
      ).toEqual({ name: 'idx_rollup_jobs_started' })
      // 非破坏性：存量业务数据保留
      expect(db.prepare(`SELECT COUNT(*) AS n FROM business_systems`).get()).toEqual({ n: 1 })
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('v3→v5 幂等重开：版本仍为 5、不报重复表', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'v3.sqlite')
    try {
      makeV3Db(file)
      openDb(file).close()
      const db2 = openDb(file)
      expect(db2.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
      expect(db2.prepare(`SELECT COUNT(*) AS n FROM business_systems`).get()).toEqual({ n: 1 })
      db2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('openDb v4→v5 存量取整迁移', () => {
  /** 构造真实 v4 库：现行 schema（结构与 v5 相同）+ user_version=4 + 小数历史行。 */
  function makeV4Db(file: string): void {
    const db = openDb(file) // 全新库 → v5，结构同 v4
    db.pragma('user_version = 4') // 降版本号模拟 v4 库
    db
      .prepare(
        `INSERT INTO daily_usage_rollups
           (usage_date,consumer_name,model,input_tokens,output_tokens,request_count,service_duration_ms,first_token_duration_ms,collected_at)
         VALUES
           ('2026-10-27','c1','m1',2600.86,1234.5,10.4,2000.75,500.25,'t'),
           ('2026-10-27','c2','m1',0.4,0.49,0.5,0.51,0.5,'t')`,
      )
      .run()
    db.close()
  }

  test('v4 库小数行升级后取整（round 半进位）、版本=REQUIRED，行数与主键不变', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'v4.sqlite')
    try {
      makeV4Db(file)
      const db = openDb(file)
      expect(db.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
      // SQLite round() 为四舍五入（2.5→3）：0.5→1，0.49→0，10.4→10
      expect(
        db
          .prepare(
            `SELECT input_tokens,output_tokens,request_count,service_duration_ms,first_token_duration_ms
             FROM daily_usage_rollups WHERE consumer_name='c1'`,
          )
          .get(),
      ).toEqual({ input_tokens: 2601, output_tokens: 1235, request_count: 10, service_duration_ms: 2001, first_token_duration_ms: 500 })
      expect(
        db
          .prepare(
            `SELECT input_tokens,output_tokens,request_count,service_duration_ms,first_token_duration_ms
             FROM daily_usage_rollups WHERE consumer_name='c2'`,
          )
          .get(),
      ).toEqual({ input_tokens: 0, output_tokens: 0, request_count: 1, service_duration_ms: 1, first_token_duration_ms: 1 })
      expect(db.prepare(`SELECT COUNT(*) AS n FROM daily_usage_rollups`).get()).toEqual({ n: 2 })
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('v4→v5 幂等重开：版本仍为 5、取整值不变', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'v4.sqlite')
    try {
      makeV4Db(file)
      openDb(file).close()
      const db2 = openDb(file)
      expect(db2.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
      expect(
        db2.prepare(`SELECT input_tokens FROM daily_usage_rollups WHERE consumer_name='c1'`).get(),
      ).toEqual({ input_tokens: 2601 })
      db2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('openDb v5→v6 system_owners 迁移', () => {
  /** 构造真实 v5 库：v5 fixture（无 system_owners 表）+ user_version=5 + 存量负责人（含空工号）。 */
  function makeV5Db(file: string): void {
    const raw = new Database(file)
    raw.exec(readFileSync(join(process.cwd(), 'tests/fixtures/schema-v5.sql'), 'utf8'))
    raw.pragma('user_version = 5')
    raw
      .prepare(
        `INSERT INTO business_systems (system_code,name,owner_name,owner_empno,status,origin,created_at,updated_at)
         VALUES ('S1','系统一','张三','E1','active','platform','t','t')`,
      )
      .run()
    raw
      .prepare(
        `INSERT INTO business_systems (system_code,name,owner_name,owner_empno,status,origin,created_at,updated_at)
         VALUES ('S2','系统二','李四','E2','active','platform','t','t')`,
      )
      .run()
    raw
      .prepare(
        `INSERT INTO business_systems (system_code,name,owner_name,owner_empno,status,origin,created_at,updated_at)
         VALUES ('S3','系统三','王五','','active','platform','t','t')`,
      )
      .run()
    raw.close()
  }

  test('v5 库自动升 v7：system_owners 建表 + 存量 owner 迁入（空工号除外）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'v5.sqlite')
    try {
      makeV5Db(file)
      const db = openDb(file)
      expect(db.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
      expect(tableNames(db)).toContain('system_owners')
      expect(db.prepare(`SELECT system_id, owner_empno FROM system_owners ORDER BY id`).all()).toEqual([
        { system_id: 1, owner_empno: 'E1' },
        { system_id: 2, owner_empno: 'E2' },
      ])
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('v5→v7 幂等重开：版本仍为 REQUIRED、owner 不重复', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'v5.sqlite')
    try {
      makeV5Db(file)
      openDb(file).close()
      const db2 = openDb(file)
      expect(db2.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
      expect(db2.prepare(`SELECT COUNT(*) AS n FROM system_owners`).get()).toEqual({ n: 2 })
      db2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('v1 旧库一次 openDb 直达 v7（逐级链路贯通，负责人随迁）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'v1.sqlite')
    try {
      const raw = new Database(file)
      raw.exec(readFileSync(join(process.cwd(), 'tests/fixtures/schema-v1.sql'), 'utf8'))
      raw.pragma('user_version = 1')
      raw
        .prepare(
          `INSERT INTO business_systems (system_code,name,owner_name,owner_empno,status,created_at,updated_at)
           VALUES ('S1','系统一','张三','E1','active','t','t')`,
        )
        .run()
      raw.close()

      const db = openDb(file)
      expect(db.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
      expect(tableNames(db)).toContain('system_owners')
      expect(db.prepare(`SELECT owner_empno FROM system_owners WHERE system_id=1`).get()).toEqual({
        owner_empno: 'E1',
      })
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('全新库含 system_owners 表且版本=REQUIRED', () => {
    const db = openDb(':memory:')
    expect(REQUIRED_SCHEMA_VERSION).toBe(7)
    expect(tableNames(db)).toContain('system_owners')
    db.close()
  })
})

describe('openDb v6→v7 model_catalog 重建迁移', () => {
  /** 构造真实 v6 库：v6 fixture（model_catalog.route_name 仍为列级 UNIQUE）+ 两条模型（一启用一禁用）+ 引用模型的子表行。 */
  function makeV6Db(file: string): void {
    const raw = new Database(file)
    raw.exec(readFileSync(join(process.cwd(), 'tests/fixtures/schema-v6.sql'), 'utf8'))
    raw.pragma('user_version = 6')
    raw
      .prepare(
        `INSERT INTO business_systems (system_code,name,owner_name,owner_empno,status,origin,created_at,updated_at)
         VALUES ('S1','系统一','','E1','active','platform','t','t')`,
      )
      .run()
    raw
      .prepare(
        `INSERT INTO model_catalog (model_key,display_name,route_name,enabled,sort_order,created_at,updated_at)
         VALUES ('bad-key','写错的模型','r-shared',0,1,'t','t'), ('good-key','正常的模型','r-good',1,2,'t','t')`,
      )
      .run()
    raw.prepare(`INSERT INTO consumers (system_id,consumer_name,created_at) VALUES (1,'agent-s1','t')`).run()
    // 子表引用 model_catalog(id)：验证重建后外键与引用完好
    raw
      .prepare(
        `INSERT INTO consumer_model_grants (consumer_id,model_id,status,expires_at)
         VALUES (1,1,'active',NULL)`,
      )
      .run()
  }

  test('v6 库升 v7：模型行与 id 保留、子表外键完好、route_name 改为仅约束启用模型', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'v6.sqlite')
    try {
      makeV6Db(file)
      // 升级前：列级 UNIQUE 下，新模型绑定被禁用模型占用的路由会失败（即用户反馈的报错）
      const before = new Database(file)
      expect(() =>
        before
          .prepare(
            `INSERT INTO model_catalog (model_key,display_name,route_name,enabled,sort_order,created_at,updated_at)
             VALUES ('fixed-key','修正后的模型','r-shared',1,3,'t','t')`,
          )
          .run(),
      ).toThrow(/UNIQUE/)
      before.close()

      const db = openDb(file)
      expect(db.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
      expect(tableNames(db)).toEqual(expect.arrayContaining(['system_requests', 'app_settings']))
      expect(
        db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_model_catalog_route_enabled'`).get(),
      ).toEqual({ name: 'idx_model_catalog_route_enabled' })
      // 数据与 id 原样保留
      expect(db.prepare(`SELECT id, model_key, route_name, enabled FROM model_catalog ORDER BY id`).all()).toEqual([
        { id: 1, model_key: 'bad-key', route_name: 'r-shared', enabled: 0 },
        { id: 2, model_key: 'good-key', route_name: 'r-good', enabled: 1 },
      ])
      // 子表引用完好
      expect(db.prepare(`SELECT g.model_id, m.model_key FROM consumer_model_grants g JOIN model_catalog m ON m.id=g.model_id`).get()).toEqual({
        model_id: 1,
        model_key: 'bad-key',
      })
      expect(db.pragma('foreign_key_check')).toEqual([])

      // 禁用模型不再占路由：新模型可绑定同一路由
      db.prepare(
        `INSERT INTO model_catalog (model_key,display_name,route_name,enabled,sort_order,created_at,updated_at)
         VALUES ('fixed-key','修正后的模型','r-shared',1,3,'t','t')`,
      ).run()
      // 启用模型之间仍互斥：再绑 r-good 被拒
      expect(() =>
        db
          .prepare(
            `INSERT INTO model_catalog (model_key,display_name,route_name,enabled,sort_order,created_at,updated_at)
             VALUES ('another','另一个','r-good',1,4,'t','t')`,
          )
          .run(),
      ).toThrow(/UNIQUE/)
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('v6→v7 幂等重开：版本仍为 REQUIRED、模型行不变', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'v6.sqlite')
    try {
      makeV6Db(file)
      openDb(file).close()
      const db2 = openDb(file)
      expect(db2.pragma('user_version', { simple: true })).toBe(REQUIRED_SCHEMA_VERSION)
      expect(db2.prepare(`SELECT COUNT(*) AS n FROM model_catalog`).get()).toEqual({ n: 2 })
      db2.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
