import { describe, test, expect, vi } from 'vitest'
import { openDb } from '../src/lib/db'
import { ConsumersRepo } from '../src/lib/db/consumers.repo'
import { Reaper } from '../src/lib/reaper/reaper'

// M12c: mock node-cron 捕获 start() 注册的回调，验证「cron 到点 → 实际扫描失效」这条
// 此前 103 个测试从未执行的回调体。vi.hoisted 保证捕获状态在 mock 工厂执行前就绪。
const cronState = vi.hoisted(() => ({
  lastPattern: '',
  lastCb: null as null | (() => void),
  stopCount: 0,
}))
vi.mock('node-cron', () => ({
  default: {
    schedule: (pattern: string, cb: () => void) => {
      cronState.lastPattern = pattern
      cronState.lastCb = cb
      return { stop: () => { cronState.stopCount++ } }
    },
  },
}))

interface Row {
  name: string
  exp: string | null
  vt?: 'long' | 'short'
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function setup(rows: Row[], expireImpl: any) {
  const db = openDb(':memory:')
  const cons = new ConsumersRepo(db)
  rows.forEach((r, i) =>
    cons.insert({
      application_id: i + 1,
      consumer_name: r.name,
      credential_mask: 'm',
      validity_type: r.vt ?? 'short',
      status: 'active',
      issued_at: 't',
      expires_at: r.exp,
      higress_synced: 1,
    }),
  )
  return {
    cons,
    reaper: new Reaper({
      consumers: cons,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      consumerService: { expire: expireImpl } as any,
      clock: () => '2026-10-10T00:00:00.000Z',
    }),
  }
}

describe('Reaper', () => {
  test('只失效过期短期, 跳过长期与未过期', async () => {
    const expired: string[] = []
    const { reaper } = setup(
      [
        { name: 'a', exp: '2026-10-01T00:00:00.000Z' },
        { name: 'b', exp: '2026-12-01T00:00:00.000Z' },
        { name: 'c', exp: null, vt: 'long' },
      ],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async (c: any) => {
        expired.push(c.consumer_name)
      },
    )
    const n = await reaper.scanAndExpire()
    expect(n).toBe(1)
    expect(expired).toEqual(['a'])
  })

  test('单条失败不中断整批', async () => {
    const { reaper } = setup(
      [
        { name: 'a', exp: '2026-10-01T00:00:00.000Z' },
        { name: 'b', exp: '2026-10-02T00:00:00.000Z' },
      ],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async (c: any) => {
        if (c.consumer_name === 'a') throw new Error('down')
      },
    )
    const n = await reaper.scanAndExpire()
    expect(n).toBe(1)
  })

  test('in-flight 锁: 并发第二次调用返回0', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const { reaper } = setup([{ name: 'a', exp: '2026-10-01T00:00:00.000Z' }], async () => {
      await gate
    })
    const p1 = reaper.scanAndExpire()
    const p2 = reaper.scanAndExpire()
    release()
    expect(await p2).toBe(0)
    expect(await p1).toBe(1)
  })

  test('锁在完成/异常后释放, 后续可再跑', async () => {
    let fail = true
    const { reaper } = setup([{ name: 'a', exp: '2026-10-01T00:00:00.000Z' }], async () => {
      if (fail) throw new Error('boom')
    })
    expect(await reaper.scanAndExpire()).toBe(0) // 单条失败 → 0, 但锁应释放
    fail = false
    expect(await reaper.scanAndExpire()).toBe(1)
  })

  test('扫描层失败(DB读抛错) → resolve 0, 不冒泡 rejection, 锁释放', async () => {
    const reaper = new Reaper({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      consumers: {
        listActiveShortExpired: () => {
          throw new Error('SQLITE_BUSY')
        },
      } as any,
      consumerService: { expire: async () => {} },
      clock: () => '2026-10-10T00:00:00.000Z',
    })
    await expect(reaper.scanAndExpire()).resolves.toBe(0)
    // 锁已释放：再跑一次仍是 resolve(而非死锁返回)
    await expect(reaper.scanAndExpire()).resolves.toBe(0)
  })

  test('M12c: start() 注册 */N cron；到点回调实际扫描并失效到期项', async () => {
    const expired: string[] = []
    const { reaper } = setup(
      [{ name: 'a', exp: '2026-10-01T00:00:00.000Z' }],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async (c: any) => {
        expired.push(c.consumer_name)
      },
    )
    reaper.start(5)
    expect(cronState.lastPattern).toBe('*/5 * * * *')
    expect(typeof cronState.lastCb).toBe('function')
    cronState.lastCb!() // 模拟 cron 到点触发回调体
    await new Promise((r) => setTimeout(r, 0)) // 等 void scanAndExpire() 结算
    expect(expired).toEqual(['a']) // 回调确实驱动了 scanAndExpire → expire
    reaper.stop()
    expect(cronState.stopCount).toBeGreaterThan(0)
  })

  test('M12c: start() 非法 interval（0/60/非整数）→ 抛错（I1 防御 guard）', () => {
    const { reaper } = setup([], async () => {})
    expect(() => reaper.start(0)).toThrow()
    expect(() => reaper.start(60)).toThrow()
    expect(() => reaper.start(1.5)).toThrow()
  })
})
