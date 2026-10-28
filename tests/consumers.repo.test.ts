import { describe, test, expect } from 'vitest'
import { openDb, type DB } from '../src/lib/db'
import { SystemsRepo } from '../src/lib/db/systems.repo'
import { ConsumersRepo } from '../src/lib/db/consumers.repo'

/** 每个消费者独占一个系统（system_id UNIQUE）。返回 repo、db 与新建系统的 id。 */
function setup(): { repo: ConsumersRepo; db: DB; newSystem: () => number } {
  const db = openDb(':memory:')
  const systems = new SystemsRepo(db)
  let seq = 0
  const newSystem = () =>
    systems.insert(
      { system_code: `S${++seq}`, name: `系统${seq}`, owner_name: '张三', owner_empno: 'E1' },
      't',
    )
  return { repo: new ConsumersRepo(db), db, newSystem }
}

describe('ConsumersRepo', () => {
  test('reserve 预留身份: credential NULL, status reserved, sync pending, desired=0', () => {
    const { repo, newSystem } = setup()
    const sysId = newSystem()
    const id = repo.reserve({ system_id: sysId, consumer_name: 'agent-s1', created_at: 't' })
    const row = repo.getById(id)!
    expect(row.status).toBe('reserved')
    expect(row.origin).toBe('platform')
    expect(row.credential).toBeNull()
    expect(row.credential_mask).toBeNull()
    expect(row.issued_at).toBeNull()
    expect(row.desired_version).toBe(0)
    expect(row.synced_version).toBe(0)
    expect(row.sync_state).toBe('pending')
    expect(repo.getBySystemId(sysId)!.id).toBe(id)
    expect(repo.getByConsumerName('agent-s1')!.id).toBe(id)
  })

  test('system_id UNIQUE: 一个系统只能有一个消费者', () => {
    const { repo, newSystem } = setup()
    const sysId = newSystem()
    repo.reserve({ system_id: sysId, consumer_name: 'agent-a', created_at: 't' })
    expect(() => repo.reserve({ system_id: sysId, consumer_name: 'agent-b', created_at: 't' })).toThrow()
  })

  test('consumer_name UNIQUE: 名称不可重复', () => {
    const { repo, newSystem } = setup()
    repo.reserve({ system_id: newSystem(), consumer_name: 'dup', created_at: 't' })
    expect(() => repo.reserve({ system_id: newSystem(), consumer_name: 'dup', created_at: 't' })).toThrow()
  })

  test('reserve 可显式指定 origin=external + status=active（外部接入形态）', () => {
    const { repo, newSystem } = setup()
    const id = repo.reserve({
      system_id: newSystem(),
      consumer_name: 'ext-agent',
      status: 'active',
      origin: 'external',
      created_at: 't',
    })
    const row = repo.getById(id)!
    expect(row.origin).toBe('external')
    expect(row.status).toBe('active')
    expect(repo.listAll()[0].origin).toBe('external')
  })

  test('activate 首次开通: 写凭证/掩码/issued_at, 置 active, desired+1, pending', () => {
    const { repo, newSystem } = setup()
    const id = repo.reserve({ system_id: newSystem(), consumer_name: 'agent-x', created_at: 't' })
    repo.activate(id, {
      credential: 'sk-plain-0123456789',
      credential_mask: 'sk-****6789',
      issued_at: '2026-10-05T00:00:00.000Z',
    })
    const row = repo.getById(id)!
    expect(row.status).toBe('active')
    expect(row.credential).toBe('sk-plain-0123456789')
    expect(row.credential_mask).toBe('sk-****6789')
    expect(row.issued_at).toBe('2026-10-05T00:00:00.000Z')
    expect(row.desired_version).toBe(1)
    expect(row.sync_state).toBe('pending')
  })

  test('listAll 排除 credential 明文; getCredentialById 取回明文与名称', () => {
    const { repo, newSystem } = setup()
    const id = repo.reserve({ system_id: newSystem(), consumer_name: 'agent-plain', created_at: 't' })
    repo.activate(id, { credential: 'sk-SECRETVALUE', credential_mask: 'sk-****LUE', issued_at: 't2' })
    const list = repo.listAll()
    expect(list).toHaveLength(1)
    expect('credential' in list[0]).toBe(false)
    expect(JSON.stringify(list)).not.toContain('sk-SECRETVALUE')
    expect(list[0].credential_mask).toBe('sk-****LUE')
    expect(repo.getCredentialById(id)).toEqual({ consumerName: 'agent-plain', credential: 'sk-SECRETVALUE' })
    // 未开通: 明文为 null; 不存在: 返回 null
    const reserved = repo.reserve({ system_id: newSystem(), consumer_name: 'agent-r', created_at: 't' })
    expect(repo.getCredentialById(reserved)).toEqual({ consumerName: 'agent-r', credential: null })
    expect(repo.getCredentialById(999999)).toBeNull()
  })

  test('markRevoked/reactivate 各令 desired+1 并置 pending', () => {
    const { repo, newSystem } = setup()
    const id = repo.reserve({ system_id: newSystem(), consumer_name: 'agent-rv', created_at: 't' })
    repo.activate(id, { credential: 'k', credential_mask: 'm', issued_at: 't2' })
    repo.markSynced(id, 't3')
    expect(repo.getById(id)!.sync_state).toBe('synced')
    repo.markRevoked(id)
    let row = repo.getById(id)!
    expect(row.status).toBe('revoked')
    expect(row.desired_version).toBe(2)
    expect(row.sync_state).toBe('pending')
    repo.reactivate(id)
    row = repo.getById(id)!
    expect(row.status).toBe('active')
    expect(row.desired_version).toBe(3)
    expect(row.sync_state).toBe('pending')
  })

  test('markSynced 追平 synced_version; markSyncFailed 记错误且入待同步', () => {
    const { repo, newSystem } = setup()
    const id = repo.reserve({ system_id: newSystem(), consumer_name: 'agent-sync', created_at: 't' })
    repo.activate(id, { credential: 'k', credential_mask: 'm', issued_at: 't2' })
    repo.markSynced(id, 't3')
    let row = repo.getById(id)!
    expect(row.synced_version).toBe(row.desired_version)
    expect(row.last_sync_error).toBeNull()
    expect(row.last_synced_at).toBe('t3')
    expect(repo.listPendingSync()).toHaveLength(0)

    repo.markSyncFailed(id, 'boom')
    row = repo.getById(id)!
    expect(row.sync_state).toBe('failed')
    expect(row.last_sync_error).toBe('boom')
    // 失败行仍进待同步列表（可重试）
    expect(repo.listPendingSync().map((r) => r.id)).toEqual([id])
  })

  test('listPendingSync: desired<>synced 或 failed 命中', () => {
    const { repo, newSystem } = setup()
    const pending = repo.reserve({ system_id: newSystem(), consumer_name: 'p', created_at: 't' })
    repo.activate(pending, { credential: 'k', credential_mask: 'm', issued_at: 't2' }) // desired=1,synced=0
    const synced = repo.reserve({ system_id: newSystem(), consumer_name: 's', created_at: 't' })
    repo.activate(synced, { credential: 'k', credential_mask: 'm', issued_at: 't2' })
    repo.markSynced(synced, 't3')
    const reserved = repo.reserve({ system_id: newSystem(), consumer_name: 'r', created_at: 't' }) // desired=0,synced=0
    const ids = repo.listPendingSync().map((r) => r.id)
    expect(ids).toContain(pending)
    expect(ids).not.toContain(synced)
    expect(ids).not.toContain(reserved)
  })
})
