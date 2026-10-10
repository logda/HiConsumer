import { describe, test, expect } from 'vitest'
import { openDb } from '../src/lib/db'
import { ConsumersRepo, type NewConsumer } from '../src/lib/db/consumers.repo'

let appSeq = 1000

function seed(repo: ConsumersRepo, over: Partial<NewConsumer> & { consumer_name: string }): number {
  return repo.insert({
    application_id: appSeq++,
    credential_mask: 'sk-****abcd',
    validity_type: 'short',
    status: 'active',
    issued_at: '2026-10-01T00:00:00.000Z',
    expires_at: '2026-10-05T00:00:00.000Z',
    higress_synced: 1,
    ...over,
  })
}

describe('ConsumersRepo', () => {
  test('listActiveShortExpired 命中过期短期, 排除长期(null)与未过期', () => {
    const repo = new ConsumersRepo(openDb(':memory:'))
    seed(repo, { consumer_name: 'a-expired' })
    seed(repo, { consumer_name: 'b-future', expires_at: '2026-12-01T00:00:00.000Z' })
    seed(repo, { consumer_name: 'c-long', validity_type: 'long', expires_at: null })
    const hit = repo.listActiveShortExpired('2026-10-10T00:00:00.000Z').map((r) => r.consumer_name)
    expect(hit).toEqual(['a-expired'])
  })

  test('listActiveShortExpired 边界: expires_at == now 命中(<=), 晚 1ms 不命中（M12b）', () => {
    const repo = new ConsumersRepo(openDb(':memory:'))
    seed(repo, { consumer_name: 'edge', expires_at: '2026-10-10T00:00:00.000Z' })
    seed(repo, { consumer_name: 'after', expires_at: '2026-10-10T00:00:00.001Z' })
    const hit = repo.listActiveShortExpired('2026-10-10T00:00:00.000Z').map((r) => r.consumer_name)
    expect(hit).toEqual(['edge'])
  })

  test('updateExpiresAt 续期后不再被扫描命中', () => {
    const repo = new ConsumersRepo(openDb(':memory:'))
    const id = seed(repo, { consumer_name: 'd' })
    repo.updateExpiresAt(id, '2026-12-01T00:00:00.000Z')
    expect(repo.listActiveShortExpired('2026-10-10T00:00:00.000Z')).toHaveLength(0)
  })

  test('setStatus + getByConsumerName + getByApplicationId', () => {
    const repo = new ConsumersRepo(openDb(':memory:'))
    const id = seed(repo, { consumer_name: 'agent-x-1', application_id: 42 })
    repo.setStatus(id, 'revoked', '2026-10-11T00:00:00.000Z')
    expect(repo.getByConsumerName('agent-x-1')!.status).toBe('revoked')
    expect(repo.getByApplicationId(42)!.revoked_at).toBe('2026-10-11T00:00:00.000Z')
    expect(repo.getByConsumerName('不存在')).toBeUndefined()
  })
})
