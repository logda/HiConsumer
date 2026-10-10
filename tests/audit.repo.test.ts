import { describe, test, expect } from 'vitest'
import { openDb } from '../src/lib/db'
import { AuditRepo } from '../src/lib/db/audit.repo'

describe('AuditRepo', () => {
  test('log→listFor 往返, detail 反序列化', () => {
    const a = new AuditRepo(openDb(':memory:'))
    a.log({
      actor: 'admin',
      action: 'approve',
      target_type: 'application',
      target_id: 7,
      detail: { k: 1 },
      created_at: 't',
    })
    expect(a.listFor('application', 7)[0].detail).toEqual({ k: 1 })
  })

  test('detail 缺省时为 null; listFor 按 target 过滤', () => {
    const a = new AuditRepo(openDb(':memory:'))
    a.log({ actor: 'admin', action: 'submit', target_type: 'application', target_id: 1, created_at: 't1' })
    a.log({ actor: 'admin', action: 'approve', target_type: 'application', target_id: 1, detail: { by: 'x' }, created_at: 't2' })
    a.log({ actor: 'admin', action: 'revoke', target_type: 'consumer', target_id: 1, created_at: 't3' })
    const forApp = a.listFor('application', 1)
    expect(forApp).toHaveLength(2)
    expect(forApp[0].detail).toBeNull()
    expect(forApp[1].detail).toEqual({ by: 'x' })
    expect(a.listFor('consumer', 1)).toHaveLength(1)
  })
})
