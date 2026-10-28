import { describe, test, expect } from 'vitest'
import { openDb, type DB } from '../src/lib/db'
import { SystemsRepo } from '../src/lib/db/systems.repo'
import { ConsumersRepo } from '../src/lib/db/consumers.repo'
import { GrantRepo } from '../src/lib/db/grants.repo'
import { ModelCatalogRepo } from '../src/lib/db/modelCatalog.repo'
import { AuditRepo } from '../src/lib/db/audit.repo'
import { ConsistencyChecker } from '../src/lib/services/consistencyChecker'

const NOW = '2026-10-10T00:00:00.000Z'

interface ConsoleStub {
  allow: Map<string, string[]>
  added: [string, string][]
  removed: [string, string][]
  getRouteAllowList: (r: string) => Promise<string[]>
  addToRouteAllow: (r: string, n: string) => Promise<void>
  removeFromRouteAllow: (r: string, n: string) => Promise<void>
}

function mkConsole(allow: Record<string, string[]>, opts: { failRoutes?: string[]; failAdd?: boolean } = {}): ConsoleStub {
  const map = new Map(Object.entries(allow).map(([k, v]) => [k, [...v]]))
  const stub: ConsoleStub = {
    allow: map,
    added: [],
    removed: [],
    getRouteAllowList: async (r: string) => {
      if (opts.failRoutes?.includes(r)) throw new Error(`console 500 on ${r}`)
      return [...(map.get(r) ?? [])]
    },
    addToRouteAllow: async (r: string, n: string) => {
      if (opts.failAdd) throw new Error('put failed')
      stub.added.push([r, n])
      const list = map.get(r) ?? []
      if (!list.includes(n)) map.set(r, [...list, n])
    },
    removeFromRouteAllow: async (r: string, n: string) => {
      stub.removed.push([r, n])
      map.set(r, (map.get(r) ?? []).filter((x) => x !== n))
    },
  }
  return stub
}

interface Ctx {
  checker: ConsistencyChecker
  db: DB
  systems: SystemsRepo
  consumers: ConsumersRepo
  grants: GrantRepo
  models: ModelCatalogRepo
  audit: AuditRepo
  stub: ConsoleStub
  turbo: number
  max: number
}

function mk(allow: Record<string, string[]> = {}, opts: { failRoutes?: string[]; failAdd?: boolean } = {}): Ctx {
  const db = openDb(':memory:')
  const systems = new SystemsRepo(db)
  const consumers = new ConsumersRepo(db)
  const grants = new GrantRepo(db)
  const models = new ModelCatalogRepo(db)
  const audit = new AuditRepo(db)
  models.upsert({ model_key: 'qwen-turbo', display_name: 'T', route_name: 'r-turbo', enabled: 1, sort_order: 1 }, NOW)
  models.upsert({ model_key: 'qwen-max', display_name: 'M', route_name: 'r-max', enabled: 1, sort_order: 2 }, NOW)
  const stub = mkConsole(allow, opts)
  const checker = new ConsistencyChecker({ grants, consumers, systems, modelCatalog: models, console: stub, audit, clock: () => NOW })
  return { checker, db, systems, consumers, grants, models, audit, stub, turbo: models.getByKey('qwen-turbo')!.id, max: models.getByKey('qwen-max')!.id }
}

/** active 系统 + active 已同步消费者，返回 ids。 */
function seedConsumer(c: Ctx, code: string, name: string, status: 'active' | 'revoked' = 'active') {
  const systemId = c.systems.insert({ system_code: code, name: code, owner_name: 'o', owner_empno: 'e', status: 'active' }, NOW)
  const consumerId = c.consumers.reserve({ system_id: systemId, consumer_name: name, created_at: NOW })
  c.consumers.activate(consumerId, { credential: 'sk-1', credential_mask: 'm', issued_at: NOW })
  c.consumers.markSynced(consumerId, NOW)
  if (status === 'revoked') c.consumers.markRevoked(consumerId)
  return { systemId, consumerId }
}

function seedSyncedGrant(c: Ctx, consumerId: number, modelId: number, expiresAt: string | null = null) {
  const g = c.grants.upsertActive(consumerId, modelId, { expires_at: expiresAt, item_id: null, nowIso: NOW })
  c.grants.markSynced(g.id, NOW)
  return g.id
}

describe('ConsistencyChecker.check', () => {
  test('本地 present 但网关缺失 → 自动补写(missing_in_higress, repaired)', async () => {
    const c = mk({ 'r-turbo': [] })
    const { consumerId } = seedConsumer(c, 'ORDER', 'agent-order')
    seedSyncedGrant(c, consumerId, c.turbo)
    const r = await c.checker.check()
    expect(c.stub.added).toEqual([['r-turbo', 'agent-order']])
    expect(r.repaired).toBe(1)
    expect(r.drifts.some((d) => d.type === 'missing_in_higress' && d.action === 'repaired')).toBe(true)
  })

  test('网关含已知消费者但本地已撤销 → 移除(stale_in_higress, repaired)', async () => {
    const c = mk({ 'r-turbo': ['agent-order'] })
    const { consumerId } = seedConsumer(c, 'ORDER', 'agent-order')
    seedSyncedGrant(c, consumerId, c.turbo)
    c.grants.revoke(consumerId, c.turbo, { item_id: null, nowIso: NOW })
    c.grants.markSynced(c.grants.getByConsumerAndModel(consumerId, c.turbo)!.id, NOW)
    const r = await c.checker.check()
    expect(c.stub.removed).toEqual([['r-turbo', 'agent-order']])
    expect(r.drifts.some((d) => d.type === 'stale_in_higress' && d.action === 'repaired')).toBe(true)
  })

  test('系统停用 → 该消费者从名单移除(stale)', async () => {
    const c = mk({ 'r-turbo': ['agent-order'] })
    const { consumerId, systemId } = seedConsumer(c, 'ORDER', 'agent-order')
    seedSyncedGrant(c, consumerId, c.turbo)
    c.systems.setStatus(systemId, 'disabled', NOW, 'x') // 权限行仍 active，但系统停用 → absent
    await c.checker.check()
    expect(c.stub.removed).toEqual([['r-turbo', 'agent-order']])
  })

  test('未知身份(不在本地消费者表) → 仅告警, 绝不删除', async () => {
    const c = mk({ 'r-turbo': ['agent-mystery', 'ops-manual'] })
    const r = await c.checker.check()
    expect(c.stub.removed).toEqual([])
    const orphans = r.drifts.filter((d) => d.type === 'orphan_in_higress')
    expect(orphans.map((d) => d.consumerName).sort()).toEqual(['agent-mystery', 'ops-manual'])
    expect(orphans.every((d) => d.action === 'alerted')).toBe(true)
  })

  test('零授权路由也参与巡检: 残留已知消费者被清除', async () => {
    const c = mk({ 'r-max': ['agent-old'] })
    // agent-old 是已知消费者，但在 r-max 上无任何 active 权限
    seedConsumer(c, 'OLD', 'agent-old')
    const r = await c.checker.check()
    expect(r.checkedRoutes).toBe(2) // r-turbo + r-max 两条受管路由都被扫
    expect(c.stub.removed).toEqual([['r-max', 'agent-old']])
  })

  test('defer(消费者未开通同步) → 既不补写也不移除', async () => {
    const c = mk({ 'r-turbo': ['agent-order'] })
    const systemId = c.systems.insert({ system_code: 'ORDER', name: 'O', owner_name: 'o', owner_empno: 'e', status: 'active' }, NOW)
    const cid = c.consumers.reserve({ system_id: systemId, consumer_name: 'agent-order', created_at: NOW })
    c.consumers.activate(cid, { credential: 'sk-1', credential_mask: 'm', issued_at: NOW })
    // 未 markSynced → 消费者 sync_state=pending → 其 active 权限 defer
    c.grants.upsertActive(cid, c.turbo, { expires_at: null, item_id: null, nowIso: NOW })
    const r = await c.checker.check()
    expect(c.stub.added).toEqual([])
    expect(c.stub.removed).toEqual([])
    expect(r.drifts).toEqual([])
  })

  test('单路由读失败 → 记入 routeErrors, 其它路由照常巡检, 不抛', async () => {
    const c = mk({ 'r-turbo': [], 'r-max': [] }, { failRoutes: ['r-turbo'] })
    const { consumerId } = seedConsumer(c, 'ORDER', 'agent-order')
    seedSyncedGrant(c, consumerId, c.max) // r-max 上的权限应被补写
    const r = await c.checker.check()
    expect(r.checkedRoutes).toBe(1) // r-turbo 读失败未计入
    expect(c.stub.added).toEqual([['r-max', 'agent-order']])
    const logs = c.db.prepare(`SELECT detail FROM audit_logs WHERE action='consistency_check'`).all() as { detail: string }[]
    expect(logs).toHaveLength(1)
    expect(logs[0].detail).toContain('console 500 on r-turbo')
  })

  test('补写失败 → 降级为 alerted(不改本地状态), 下轮重试', async () => {
    const c = mk({ 'r-turbo': [] }, { failAdd: true })
    const { consumerId } = seedConsumer(c, 'ORDER', 'agent-order')
    seedSyncedGrant(c, consumerId, c.turbo)
    const r = await c.checker.check()
    expect(r.repaired).toBe(0)
    expect(r.drifts.some((d) => d.type === 'missing_in_higress' && d.action === 'alerted')).toBe(true)
  })

  test('完全一致 → 无漂移', async () => {
    const c = mk({ 'r-turbo': ['agent-order'] })
    const { consumerId } = seedConsumer(c, 'ORDER', 'agent-order')
    seedSyncedGrant(c, consumerId, c.turbo)
    const r = await c.checker.check()
    expect(r.drifts).toEqual([])
    expect(r.repaired).toBe(0)
    expect(c.stub.added).toEqual([])
    expect(c.stub.removed).toEqual([])
  })

  test('外部接入消费者出现在受管路由名单中 → 既不补写也绝不移除（只读，不动网关）', async () => {
    // ext-agent 是已认领的外部消费者（无 grants），Higress 侧把它挂在受管路由 r-turbo 上。
    // 巡检绝不能因为「本地已知但无 present 权限」就把它当 stale 从网关删除（spec §5：外部系统绝不动网关）。
    const c = mk({ 'r-turbo': ['ext-agent'] })
    const systemId = c.systems.insert({ system_code: 'EXT', name: '外部', owner_name: 'o', owner_empno: 'e', status: 'active', origin: 'external' }, NOW)
    c.consumers.reserve({ system_id: systemId, consumer_name: 'ext-agent', status: 'active', origin: 'external', created_at: NOW })
    const r = await c.checker.check()
    expect(c.stub.added).toEqual([])
    expect(c.stub.removed).toEqual([]) // 关键：外部消费者不被当作 stale 移除
    expect(r.drifts).toEqual([]) // 合法存在于网关，不产生漂移告警
  })
})
