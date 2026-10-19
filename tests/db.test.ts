import { describe, test, expect } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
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
