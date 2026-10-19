import { describe, test, expect } from 'vitest'
import { openDb, type DB } from '../src/lib/db'
import { SystemsRepo } from '../src/lib/db/systems.repo'
import { ConsumersRepo } from '../src/lib/db/consumers.repo'
import { ModelCatalogRepo } from '../src/lib/db/modelCatalog.repo'
import { GrantRepo } from '../src/lib/db/grants.repo'

/** 建 FK 父行：系统→消费者、模型目录。返回 grants repo 与可用的 consumerId / modelId。 */
function setup(): {
  grants: GrantRepo
  db: DB
  consumerId: number
  modelId: (key: string) => number
} {
  const db = openDb(':memory:')
  const systems = new SystemsRepo(db)
  const consumers = new ConsumersRepo(db)
  const models = new ModelCatalogRepo(db)
  const sysId = systems.insert(
    { system_code: 'S1', name: '系统一', owner_name: '张三', owner_empno: 'E1' },
    't',
  )
  const consumerId = consumers.reserve({ system_id: sysId, consumer_name: 'agent-s1', created_at: 't' })
  models.upsert({ model_key: 'qwen-turbo', display_name: 'Turbo', route_name: 'r-turbo', enabled: 1, sort_order: 1 }, 't')
  models.upsert({ model_key: 'qwen-max', display_name: 'Max', route_name: 'r-max', enabled: 1, sort_order: 2 }, 't')
  return {
    grants: new GrantRepo(db),
    db,
    consumerId,
    modelId: (key: string) => models.getByKey(key)!.id,
  }
}

describe('GrantRepo', () => {
  test('upsertActive 新建: version=1, status active, sync pending, granted_at 落值', () => {
    const { grants, consumerId, modelId } = setup()
    const m = modelId('qwen-turbo')
    const g = grants.upsertActive(consumerId, m, { expires_at: '2026-12-01T00:00:00.000Z', item_id: null, nowIso: '2026-10-01T00:00:00.000Z' })
    expect(g.id).toBe(1)
    expect(g.status).toBe('active')
    expect(g.version).toBe(1)
    expect(g.synced_version).toBe(0)
    expect(g.sync_state).toBe('pending')
    expect(g.expires_at).toBe('2026-12-01T00:00:00.000Z')
    expect(g.granted_at).toBe('2026-10-01T00:00:00.000Z')
    expect(grants.getByConsumerAndModel(consumerId, m)!.id).toBe(g.id)
    expect(grants.getById(g.id)!.model_id).toBe(m)
  })

  test('UNIQUE(consumer_id, model_id): 重复 upsertActive 复用同一行, version+1, 更新期限', () => {
    const { grants, consumerId, modelId } = setup()
    const m = modelId('qwen-turbo')
    const first = grants.upsertActive(consumerId, m, { expires_at: '2026-11-01T00:00:00.000Z', item_id: null, nowIso: 't1' })
    const second = grants.upsertActive(consumerId, m, { expires_at: '2026-12-01T00:00:00.000Z', item_id: null, nowIso: 't2' })
    expect(second.id).toBe(first.id) // 同一行
    expect(second.version).toBe(2)
    expect(second.expires_at).toBe('2026-12-01T00:00:00.000Z')
    expect(second.granted_at).toBe('t1') // 首次授予时刻不被覆盖
    expect(grants.listByConsumer(consumerId)).toHaveLength(1)
  })

  test('revoke 从 active 复用同一行 → revoked, version+1, revoked_at, pending', () => {
    const { grants, consumerId, modelId } = setup()
    const m = modelId('qwen-max')
    grants.upsertActive(consumerId, m, { expires_at: null, item_id: null, nowIso: 't1' })
    const r = grants.revoke(consumerId, m, { item_id: null, nowIso: 't2' })
    expect(r.status).toBe('revoked')
    expect(r.version).toBe(2)
    expect(r.revoked_at).toBe('t2')
    expect(r.sync_state).toBe('pending')
  })

  test('expire 置 expired, version+1, expired_at', () => {
    const { grants, consumerId, modelId } = setup()
    const m = modelId('qwen-max')
    grants.upsertActive(consumerId, m, { expires_at: '2026-10-05T00:00:00.000Z', item_id: null, nowIso: 't1' })
    const e = grants.expire(consumerId, m, '2026-10-06T00:00:00.000Z')
    expect(e.status).toBe('expired')
    expect(e.version).toBe(2)
    expect(e.expired_at).toBe('2026-10-06T00:00:00.000Z')
  })

  test('listActiveExpiring 只返回 active 且 expires_at<=before(含边界), 排除长期/未到期/非 active', () => {
    const { grants, db, consumerId, modelId } = setup()
    const turbo = modelId('qwen-turbo')
    const max = modelId('qwen-max')
    grants.upsertActive(consumerId, turbo, { expires_at: '2026-10-01T00:00:00.000Z', item_id: null, nowIso: 't' })
    // 另一消费者以命中 max 的边界/长期/撤销场景
    const systems = new SystemsRepo(db)
    const consumers = new ConsumersRepo(db)
    const c2 = consumers.reserve({ system_id: systems.insert({ system_code: 'S2', name: '二', owner_name: 'a', owner_empno: 'b' }, 't'), consumer_name: 'agent-s2', created_at: 't' })
    grants.upsertActive(c2, max, { expires_at: '2026-10-10T00:00:00.000Z', item_id: null, nowIso: 't' }) // == before 命中
    grants.upsertActive(consumerId, max, { expires_at: null, item_id: null, nowIso: 't' }) // 长期不命中
    const hit = grants.listActiveExpiring('2026-10-10T00:00:00.000Z')
    expect(hit.map((g) => g.expires_at).sort()).toEqual(['2026-10-01T00:00:00.000Z', '2026-10-10T00:00:00.000Z'])
  })

  test('listPendingSync: version<>synced 或 failed 命中; markSynced 后退出', () => {
    const { grants, consumerId, modelId } = setup()
    const m = modelId('qwen-turbo')
    const g = grants.upsertActive(consumerId, m, { expires_at: null, item_id: null, nowIso: 't' })
    expect(grants.listPendingSync().map((r) => r.id)).toEqual([g.id])
    grants.markSynced(g.id, 't2')
    expect(grants.getById(g.id)!.synced_version).toBe(1)
    expect(grants.listPendingSync()).toHaveLength(0)
    grants.markSyncFailed(g.id, 'net down')
    expect(grants.getById(g.id)!.sync_state).toBe('failed')
    expect(grants.getById(g.id)!.last_sync_error).toBe('net down')
    expect(grants.listPendingSync().map((r) => r.id)).toEqual([g.id])
  })

  test('listAllWithRoute JOIN 模型目录派生 route_name/model_key', () => {
    const { grants, consumerId, modelId } = setup()
    grants.upsertActive(consumerId, modelId('qwen-max'), { expires_at: null, item_id: null, nowIso: 't' })
    grants.upsertActive(consumerId, modelId('qwen-turbo'), { expires_at: null, item_id: null, nowIso: 't' })
    const rows = grants.listAllWithRoute()
    expect(rows.map((r) => r.route_name)).toEqual(['r-max', 'r-turbo']) // ORDER BY route_name ASC
    expect(rows[0].model_key).toBe('qwen-max')
  })
})
