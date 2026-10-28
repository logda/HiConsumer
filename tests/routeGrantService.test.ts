import { describe, test, expect } from 'vitest'
import { openDb, type DB } from '../src/lib/db'
import { SystemsRepo } from '../src/lib/db/systems.repo'
import { ConsumersRepo } from '../src/lib/db/consumers.repo'
import { GrantRepo } from '../src/lib/db/grants.repo'
import { ModelCatalogRepo } from '../src/lib/db/modelCatalog.repo'
import { AuditRepo } from '../src/lib/db/audit.repo'
import { RouteGrantService, grantPresence, type SyncResult } from '../src/lib/services/routeGrantService'

const NOW = '2026-10-10T00:00:00.000Z'

interface ConsoleCalls {
  create: string[]
  delete: string[]
  add: [string, string][]
  remove: [string, string][]
}
type ConsoleOver = Partial<{
  createConsumer: (p: { name: string; credential: string }) => Promise<void> | void
  deleteConsumer: (n: string) => Promise<void> | void
  addToRouteAllow: (r: string, n: string) => Promise<void> | void
  removeFromRouteAllow: (r: string, n: string) => Promise<void> | void
}>

function mkConsole(over: ConsoleOver = {}) {
  const calls: ConsoleCalls = { create: [], delete: [], add: [], remove: [] }
  const port = {
    createConsumer: async (p: { name: string; credential: string }) => {
      calls.create.push(p.name)
      await over.createConsumer?.(p)
    },
    deleteConsumer: async (n: string) => {
      calls.delete.push(n)
      await over.deleteConsumer?.(n)
    },
    getConsumer: async () => undefined,
    addToRouteAllow: async (r: string, n: string) => {
      calls.add.push([r, n])
      await over.addToRouteAllow?.(r, n)
    },
    removeFromRouteAllow: async (r: string, n: string) => {
      calls.remove.push([r, n])
      await over.removeFromRouteAllow?.(r, n)
    },
  }
  return { calls, port }
}

interface Ctx {
  svc: RouteGrantService
  db: DB
  systems: SystemsRepo
  consumers: ConsumersRepo
  grants: GrantRepo
  models: ModelCatalogRepo
  audit: AuditRepo
  calls: ConsoleCalls
  turbo: number
  rTurbo: string
}

function mk(over: ConsoleOver = {}): Ctx {
  const db = openDb(':memory:')
  const systems = new SystemsRepo(db)
  const consumers = new ConsumersRepo(db)
  const grants = new GrantRepo(db)
  const models = new ModelCatalogRepo(db)
  const audit = new AuditRepo(db)
  models.upsert({ model_key: 'qwen-turbo', display_name: 'Turbo', route_name: 'r-turbo', enabled: 1, sort_order: 1 }, NOW)
  models.upsert({ model_key: 'qwen-max', display_name: 'Max', route_name: 'r-max', enabled: 1, sort_order: 2 }, NOW)
  const { calls, port } = mkConsole(over)
  const svc = new RouteGrantService({ grants, consumers, systems, modelCatalog: models, console: port, audit, clock: () => NOW })
  return {
    svc, db, systems, consumers, grants, models, audit, calls,
    turbo: models.getByKey('qwen-turbo')!.id,
    rTurbo: 'r-turbo',
  }
}

/** 建一个 active 系统 + active 且已同步的消费者（网关身份已存在）。 */
function seedActiveConsumer(c: Ctx, code = 'ORDER', name = 'agent-order', cred = 'sk-K1'): { systemId: number; consumerId: number } {
  const systemId = c.systems.insert({ system_code: code, name: code, owner_name: 'o', owner_empno: 'e', status: 'active' }, NOW)
  const consumerId = c.consumers.reserve({ system_id: systemId, consumer_name: name, created_at: NOW })
  c.consumers.activate(consumerId, { credential: cred, credential_mask: 'sk-****', issued_at: NOW })
  c.consumers.markSynced(consumerId, NOW)
  return { systemId, consumerId }
}

/** 建一条已同步的 active 权限（网关名单已含）。 */
function seedSyncedGrant(c: Ctx, consumerId: number, modelId: number, expiresAt: string | null = null): number {
  const g = c.grants.upsertActive(consumerId, modelId, { expires_at: expiresAt, item_id: null, nowIso: NOW })
  c.grants.markSynced(g.id, NOW)
  return g.id
}

const EMPTY: SyncResult = { consumersProvisioned: 0, consumersRevoked: 0, grantsAdded: 0, grantsRemoved: 0, failed: 0 }

describe('grantPresence（期望态判定，纯函数）', () => {
  const active = { status: 'active' as const, expires_at: null }
  const syncedConsumer = { status: 'active' as const, sync_state: 'synced' as const }
  const activeSystem = { status: 'active' as const }

  test('active + 未到期 + 消费者已同步 + 系统启用 → present', () => {
    expect(grantPresence(active, syncedConsumer, activeSystem, NOW)).toBe('present')
  })
  test('已到期 → absent', () => {
    expect(grantPresence({ status: 'active', expires_at: '2026-10-01T00:00:00.000Z' }, syncedConsumer, activeSystem, NOW)).toBe('absent')
  })
  test('revoked/expired → absent', () => {
    expect(grantPresence({ status: 'revoked', expires_at: null }, syncedConsumer, activeSystem, NOW)).toBe('absent')
    expect(grantPresence({ status: 'expired', expires_at: null }, syncedConsumer, activeSystem, NOW)).toBe('absent')
  })
  test('系统停用 → absent', () => {
    expect(grantPresence(active, syncedConsumer, { status: 'disabled' }, NOW)).toBe('absent')
  })
  test('消费者已撤销 → absent', () => {
    expect(grantPresence(active, { status: 'revoked', sync_state: 'synced' }, activeSystem, NOW)).toBe('absent')
  })
  test('消费者尚未开通同步 → defer（等身份就绪，不误移除）', () => {
    expect(grantPresence(active, { status: 'active', sync_state: 'pending' }, activeSystem, NOW)).toBe('defer')
    expect(grantPresence(active, { status: 'reserved', sync_state: 'pending' }, activeSystem, NOW)).toBe('defer')
  })
})

describe('RouteGrantService.processAll — 消费者开通/撤销', () => {
  test('首次开通: activate 后 pending → createConsumer + markSynced', async () => {
    const c = mk()
    const systemId = c.systems.insert({ system_code: 'ORDER', name: 'O', owner_name: 'o', owner_empno: 'e', status: 'active' }, NOW)
    const cid = c.consumers.reserve({ system_id: systemId, consumer_name: 'agent-order', created_at: NOW })
    c.consumers.activate(cid, { credential: 'sk-K1', credential_mask: 'sk-****', issued_at: NOW }) // pending
    const r = await c.svc.processAll('admin')
    expect(c.calls.create).toEqual(['agent-order'])
    expect(r.consumersProvisioned).toBe(1)
    expect(c.consumers.getById(cid)!.sync_state).toBe('synced')
  })

  test('系统停用: markRevoked 后 pending → 移除其所有路由准入 + deleteConsumer + markSynced', async () => {
    const c = mk()
    const { consumerId } = seedActiveConsumer(c)
    seedSyncedGrant(c, consumerId, c.turbo)
    c.consumers.markRevoked(consumerId) // 期望态：网关不存在该消费者
    const r = await c.svc.processAll('admin')
    expect(c.calls.remove).toEqual([[c.rTurbo, 'agent-order']])
    expect(c.calls.delete).toEqual(['agent-order'])
    expect(r.consumersRevoked).toBe(1)
    expect(c.consumers.getById(consumerId)!.sync_state).toBe('synced')
  })

  test('系统恢复: reactivate 后 pending → createConsumer + 回流仍有效的已同步权限', async () => {
    const c = mk()
    const { consumerId } = seedActiveConsumer(c)
    seedSyncedGrant(c, consumerId, c.turbo) // active 未到期，网关曾含
    c.consumers.markRevoked(consumerId)
    await c.svc.processAll('admin') // 清理
    c.calls.create.length = 0; c.calls.add.length = 0; c.calls.remove.length = 0; c.calls.delete.length = 0
    c.consumers.reactivate(consumerId) // 恢复：复用原 Key
    await c.svc.processAll('admin')
    expect(c.calls.create).toEqual(['agent-order'])
    expect(c.calls.add).toEqual([[c.rTurbo, 'agent-order']]) // 已同步 active 权限回流
    expect(c.calls.delete).toEqual([])
  })

  test('createConsumer 失败 → markSyncFailed + failed 计数, 不抛', async () => {
    const c = mk({ createConsumer: () => { throw new Error('gw down') } })
    const systemId = c.systems.insert({ system_code: 'ORDER', name: 'O', owner_name: 'o', owner_empno: 'e', status: 'active' }, NOW)
    const cid = c.consumers.reserve({ system_id: systemId, consumer_name: 'agent-order', created_at: NOW })
    c.consumers.activate(cid, { credential: 'sk-K1', credential_mask: 'sk-****', issued_at: NOW })
    const r = await c.svc.processAll('admin')
    expect(r.failed).toBe(1)
    expect(c.consumers.getById(cid)!.sync_state).toBe('failed')
    expect(c.consumers.getById(cid)!.last_sync_error).toBe('gw down')
  })
})

describe('RouteGrantService.processAll — 权限增删（期望态执行）', () => {
  test('active pending 权限 + 消费者已同步 + 系统启用 → addToRouteAllow + markSynced', async () => {
    const c = mk()
    const { consumerId } = seedActiveConsumer(c)
    const gid = c.grants.upsertActive(consumerId, c.turbo, { expires_at: null, item_id: null, nowIso: NOW }).id // pending
    const r = await c.svc.processAll('admin')
    expect(c.calls.add).toEqual([[c.rTurbo, 'agent-order']])
    expect(r.grantsAdded).toBe(1)
    expect(c.grants.getById(gid)!.sync_state).toBe('synced')
  })

  test('revoke pending 权限 → removeFromRouteAllow + markSynced', async () => {
    const c = mk()
    const { consumerId } = seedActiveConsumer(c)
    seedSyncedGrant(c, consumerId, c.turbo)
    const g = c.grants.revoke(consumerId, c.turbo, { item_id: null, nowIso: NOW }) // pending
    const r = await c.svc.processAll('admin')
    expect(c.calls.remove).toEqual([[c.rTurbo, 'agent-order']])
    expect(r.grantsRemoved).toBe(1)
    expect(c.grants.getById(g.id)!.sync_state).toBe('synced')
  })

  test('到期(expired) pending 权限 → removeFromRouteAllow', async () => {
    const c = mk()
    const { consumerId } = seedActiveConsumer(c)
    seedSyncedGrant(c, consumerId, c.turbo, '2026-12-01T00:00:00.000Z')
    c.grants.expire(consumerId, c.turbo, NOW) // pending, status expired
    await c.svc.processAll('system-reaper')
    expect(c.calls.remove).toEqual([[c.rTurbo, 'agent-order']])
  })

  test('消费者开通失败 → active 权限 defer, 不加名单且保持 pending', async () => {
    const c = mk({ createConsumer: () => { throw new Error('gw down') } })
    const systemId = c.systems.insert({ system_code: 'ORDER', name: 'O', owner_name: 'o', owner_empno: 'e', status: 'active' }, NOW)
    const cid = c.consumers.reserve({ system_id: systemId, consumer_name: 'agent-order', created_at: NOW })
    c.consumers.activate(cid, { credential: 'sk-K1', credential_mask: 'sk-****', issued_at: NOW })
    const gid = c.grants.upsertActive(cid, c.turbo, { expires_at: null, item_id: null, nowIso: NOW }).id
    await c.svc.processAll('admin')
    expect(c.calls.add).toEqual([]) // 身份未开通成功，不能先把权限加进名单
    expect(c.grants.getById(gid)!.sync_state).toBe('pending') // 仍待办，下轮身份就绪后再加
  })

  test('addToRouteAllow 失败 → 权限 markSyncFailed + failed 计数', async () => {
    const c = mk({ addToRouteAllow: () => { throw new Error('net') } })
    const { consumerId } = seedActiveConsumer(c)
    const gid = c.grants.upsertActive(consumerId, c.turbo, { expires_at: null, item_id: null, nowIso: NOW }).id
    const r = await c.svc.processAll('admin')
    expect(r.failed).toBe(1)
    expect(c.grants.getById(gid)!.sync_state).toBe('failed')
    expect(c.grants.getById(gid)!.last_sync_error).toBe('net')
  })

  test('版本 CAS: 同步途中被续期(version 变化) → 不标记 synced, 留待下轮', async () => {
    const c = mk({
      addToRouteAllow: async (r, n) => {
        // 模拟并发续期：在网关调用期间把权限 version 提升并重置为 pending
        c.grants.upsertActive(cidRef.id, c.turbo, { expires_at: '2027-01-01T00:00:00.000Z', item_id: null, nowIso: NOW })
        void r; void n
      },
    })
    const { consumerId } = seedActiveConsumer(c)
    const cidRef = { id: consumerId }
    const gid = c.grants.upsertActive(consumerId, c.turbo, { expires_at: null, item_id: null, nowIso: NOW }).id
    await c.svc.processAll('admin')
    const after = c.grants.getById(gid)!
    expect(after.sync_state).toBe('pending') // 未误标 synced
    expect(after.synced_version).not.toBe(after.version)
  })

  test('空转: 无任何待办 → 全零结果, 不调网关', async () => {
    const c = mk()
    seedActiveConsumer(c)
    const r = await c.svc.processAll('admin')
    expect(r).toEqual(EMPTY)
    expect(c.calls.add).toEqual([])
    expect(c.calls.create).toEqual([])
  })
})

describe('RouteGrantService.trigger', () => {
  test('trigger 委托 processAll 并吞掉返回值(SyncTriggerPort)', async () => {
    const c = mk()
    const { consumerId } = seedActiveConsumer(c)
    c.grants.upsertActive(consumerId, c.turbo, { expires_at: null, item_id: null, nowIso: NOW })
    await expect(c.svc.trigger('admin')).resolves.toBeUndefined()
    expect(c.calls.add).toEqual([[c.rTurbo, 'agent-order']])
  })
})

describe('RouteGrantService — 外部消费者同步兜底短路（spec §5）', () => {
  test('origin=external 即使被人为置于会触发网关调用的待同步态，processAll 也零调用且不改写同步态', async () => {
    const c = mk()
    const systemId = c.systems.insert({ system_code: 'EXT', name: '外部', owner_name: 'o', owner_empno: 'e', status: 'active', origin: 'external' }, NOW)
    const cid = c.consumers.reserve({ system_id: systemId, consumer_name: 'ext-agent', status: 'active', origin: 'external', created_at: NOW })
    // 兜底防御验证：人为把外部消费者置成「若按平台逻辑会触发 createConsumer」的待同步态
    // （active + 有 credential + failed + desired>synced）。正常流程绝不会产生此态。
    c.db.prepare("UPDATE consumers SET credential='sk-ext-never-used', sync_state='failed', desired_version=1 WHERE id=?").run(cid)
    const r = await c.svc.processAll('admin')
    // 外部消费者绝不触发任何网关调用（createConsumer/deleteConsumer/addToRouteAllow/removeFromRouteAllow 均未发生）。
    expect(c.calls.create).toEqual([])
    expect(c.calls.delete).toEqual([])
    expect(c.calls.add).toEqual([])
    expect(c.calls.remove).toEqual([])
    // 同步态未被改写（既未 markSynced 追平，也未 markSyncFailed）。
    const after = c.consumers.getById(cid)!
    expect(after.sync_state).toBe('failed')
    expect(after.desired_version).toBe(1)
    expect(r).toEqual(EMPTY)
  })
})
