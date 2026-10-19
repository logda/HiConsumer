import { describe, test, expect, vi } from 'vitest'
import { openDb } from '../src/lib/db'
import { SystemsRepo } from '../src/lib/db/systems.repo'
import { ConsumersRepo } from '../src/lib/db/consumers.repo'
import { GrantRepo } from '../src/lib/db/grants.repo'
import { ModelCatalogRepo } from '../src/lib/db/modelCatalog.repo'
import { AuditRepo } from '../src/lib/db/audit.repo'
import { Reaper } from '../src/lib/reaper/reaper'
import type { SyncResult } from '../src/lib/services/routeGrantService'

const EMPTY_SYNC: SyncResult = {
  consumersProvisioned: 0,
  consumersRevoked: 0,
  grantsAdded: 0,
  grantsRemoved: 0,
  failed: 0,
}

const NOW = '2026-10-10T00:00:00.000Z'

// 捕获 start() 注册的 cron 回调，验证「到点 → 实际扫描」。
const cronState = vi.hoisted(() => ({ lastPattern: '', lastCb: null as null | (() => void), stopCount: 0 }))
vi.mock('node-cron', () => ({
  default: {
    schedule: (pattern: string, cb: () => void) => {
      cronState.lastPattern = pattern
      cronState.lastCb = cb
      return { stop: () => { cronState.stopCount++ } }
    },
  },
}))

function setup(syncImpl: (actor: string) => Promise<unknown> = async () => ({})) {
  const db = openDb(':memory:')
  const systems = new SystemsRepo(db)
  const consumers = new ConsumersRepo(db)
  const grants = new GrantRepo(db)
  const models = new ModelCatalogRepo(db)
  const audit = new AuditRepo(db)
  models.upsert({ model_key: 'qwen-turbo', display_name: 'T', route_name: 'r-turbo', enabled: 1, sort_order: 1 }, NOW)
  const turbo = models.getByKey('qwen-turbo')!.id
  const syncCalls: string[] = []
  const reaper = new Reaper({
    grants,
    sync: { processAll: async (actor: string) => { syncCalls.push(actor); await syncImpl(actor); return EMPTY_SYNC } },
    clock: () => NOW,
  })
  return { db, systems, consumers, grants, models, audit, reaper, turbo, syncCalls }
}

/** active 系统 + active 已同步消费者 + 一条 active 权限（可指定到期）。 */
function seedGrant(c: ReturnType<typeof setup>, expiresAt: string | null) {
  const systemId = c.systems.insert({ system_code: 'ORDER', name: 'O', owner_name: 'o', owner_empno: 'e', status: 'active' }, NOW)
  const cid = c.consumers.reserve({ system_id: systemId, consumer_name: 'agent-order', created_at: NOW })
  c.consumers.activate(cid, { credential: 'sk-1', credential_mask: 'm', issued_at: NOW })
  c.consumers.markSynced(cid, NOW)
  const g = c.grants.upsertActive(cid, c.turbo, { expires_at: expiresAt, item_id: null, nowIso: NOW })
  c.grants.markSynced(g.id, NOW)
  return g.id
}

describe('Reaper.scanAndExpire', () => {
  test('到期的 active 权限 → 置 expired + version+1, 触发一轮 processAll', async () => {
    const c = setup()
    const gid = seedGrant(c, '2026-10-01T00:00:00.000Z')
    const n = await c.reaper.scanAndExpire()
    expect(n).toBe(1)
    const after = c.grants.getById(gid)!
    expect(after.status).toBe('expired')
    expect(after.expired_at).toBe(NOW)
    expect(after.sync_state).toBe('pending') // 期望态变更待同步移除
    expect(c.syncCalls).toEqual(['system-reaper'])
  })

  test('未到期 / 长期权限不受影响', async () => {
    const c = setup()
    const gid = seedGrant(c, '2026-12-01T00:00:00.000Z')
    const n = await c.reaper.scanAndExpire()
    expect(n).toBe(0)
    expect(c.grants.getById(gid)!.status).toBe('active')
    expect(c.syncCalls).toEqual(['system-reaper']) // 仍排空待办/重试
  })

  test('无待办也调 processAll（周期补偿失败重试）', async () => {
    const c = setup()
    const n = await c.reaper.scanAndExpire()
    expect(n).toBe(0)
    expect(c.syncCalls).toEqual(['system-reaper'])
  })

  test('processAll 抛错被隔离, 不影响过期计数, 不冒泡', async () => {
    const c = setup(async () => { throw new Error('drain down') })
    seedGrant(c, '2026-10-01T00:00:00.000Z')
    await expect(c.reaper.scanAndExpire()).resolves.toBe(1)
  })

  test('in-flight 锁: 并发第二次返回 0', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const c = setup(async () => { await gate })
    seedGrant(c, '2026-10-01T00:00:00.000Z')
    const p1 = c.reaper.scanAndExpire()
    const p2 = c.reaper.scanAndExpire()
    release()
    expect(await p2).toBe(0)
    expect(await p1).toBe(1)
  })

  test('扫描层失败(listActiveExpiring 抛错) → resolve 0, 锁释放', async () => {
    const c = setup()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(c.grants as any).listActiveExpiring = () => { throw new Error('SQLITE_BUSY') }
    await expect(c.reaper.scanAndExpire()).resolves.toBe(0)
    await expect(c.reaper.scanAndExpire()).resolves.toBe(0) // 锁已释放，未死锁
  })
})

describe('Reaper.start / stop', () => {
  test('start() 注册 */N cron；到点回调驱动扫描并过期', async () => {
    const c = setup()
    const gid = seedGrant(c, '2026-10-01T00:00:00.000Z')
    c.reaper.start(5)
    expect(cronState.lastPattern).toBe('*/5 * * * *')
    cronState.lastCb!()
    await new Promise((r) => setTimeout(r, 0))
    expect(c.grants.getById(gid)!.status).toBe('expired')
    c.reaper.stop()
    expect(cronState.stopCount).toBeGreaterThan(0)
  })

  test('非法 interval（0/60/非整数）→ 抛错', () => {
    const c = setup()
    expect(() => c.reaper.start(0)).toThrow()
    expect(() => c.reaper.start(60)).toThrow()
    expect(() => c.reaper.start(1.5)).toThrow()
  })
})
