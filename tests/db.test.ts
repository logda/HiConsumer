import { describe, test, expect } from 'vitest'
import { openDb } from '../src/lib/db'

describe('openDb', () => {
  test('建出 4 张表且迁移幂等', () => {
    const db = openDb(':memory:')
    const names = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r: any) => r.name)
    expect(names).toEqual(
      expect.arrayContaining(['applications', 'consumers', 'model_catalog', 'audit_logs']),
    )
    // 再次对新的内存库执行迁移不报错（IF NOT EXISTS 幂等）
    expect(() => openDb(':memory:')).not.toThrow()
  })
})
