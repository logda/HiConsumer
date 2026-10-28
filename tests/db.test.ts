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
  test('全新库建出 7 张表并写入 user_version=REQUIRED', () => {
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

describe('openDb v1→v2 加列迁移', () => {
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

  test('v1 库自动升 v2：加 origin 列、存量行保留且默认 platform', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'v1.sqlite')
    try {
      makeV1Db(file)
      const db = openDb(file)
      expect(db.pragma('user_version', { simple: true })).toBe(2)
      expect(columnNames(db, 'business_systems')).toContain('origin')
      expect(columnNames(db, 'consumers')).toContain('origin')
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

  test('已迁移库幂等重开：版本仍为 2、不报重复列', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'v1.sqlite')
    try {
      makeV1Db(file)
      openDb(file).close()
      const db2 = openDb(file)
      expect(db2.pragma('user_version', { simple: true })).toBe(2)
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
      expect(db.pragma('user_version', { simple: true })).toBe(2)
      expect(columnNames(db, 'consumers')).toContain('origin')
      expect(db.prepare(`SELECT origin FROM business_systems`).get()).toEqual({ origin: 'platform' })
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('全新库：user_version=2 且两表含 origin 列', () => {
    const db = openDb(':memory:')
    expect(db.pragma('user_version', { simple: true })).toBe(2)
    expect(REQUIRED_SCHEMA_VERSION).toBe(2)
    expect(columnNames(db, 'business_systems')).toContain('origin')
    expect(columnNames(db, 'consumers')).toContain('origin')
    db.close()
  })

  test('fail-fast 保持：user_version=3 未知版本 → 抛版本不兼容', () => {
    const dir = mkdtempSync(join(tmpdir(), 'higress-db-'))
    const file = join(dir, 'future.sqlite')
    try {
      makeV1Db(file)
      const raw = new Database(file)
      raw.pragma('user_version = 3')
      raw.close()
      expect(() => openDb(file)).toThrow(/版本不兼容/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
