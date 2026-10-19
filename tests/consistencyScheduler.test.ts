import { describe, test, expect, vi, afterEach } from 'vitest'
import {
  ConsistencyScheduler,
  CONSISTENCY_CHECK_INTERVAL_MIN,
  type ConsistencyCheckerPort,
} from '../src/lib/reaper/consistencyScheduler'
import type { ConsistencyCheckResult } from '../src/lib/services/consistencyChecker'

// 与 reaper.test.ts 同款：mock node-cron 捕获 start() 注册的回调，验证「cron 到点 → 实际巡检」这条链路。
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

const CLEAN: ConsistencyCheckResult = { checkedRoutes: 2, checkedGrants: 5, drifts: [], repaired: 0 }

function mk(checkImpl: () => Promise<ConsistencyCheckResult>) {
  const checker: ConsistencyCheckerPort = { check: checkImpl }
  return new ConsistencyScheduler({ checker })
}

afterEach(() => {
  vi.restoreAllMocks()
  cronState.lastPattern = ''
  cronState.lastCb = null
})

describe('ConsistencyScheduler', () => {
  test('缺省间隔常量为 10 分钟', () => {
    expect(CONSISTENCY_CHECK_INTERVAL_MIN).toBe(10)
  })

  test('无漂移 → console.log 汇报统计，不告警', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const s = mk(async () => CLEAN)
    expect(await s.runOnce()).toEqual(CLEAN)
    expect(log).toHaveBeenCalledWith('[consistency] check clean routes=2 grants=5 drifts=0 repaired=0')
    expect(warn).not.toHaveBeenCalled()
  })

  test('有漂移 → console.warn（汇总行 + 每条明细）', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const s = mk(async () => ({
      checkedRoutes: 1,
      checkedGrants: 1,
      repaired: 1,
      drifts: [
        { type: 'missing_in_higress', routeName: 'r1', consumerName: 'agent-a-1', grantId: 3, action: 'repaired' },
        { type: 'orphan_in_higress', routeName: 'r1', consumerName: 'agent-ghost', action: 'alerted' },
      ],
    }))
    await s.runOnce()
    const lines = warn.mock.calls.map((c) => String(c[0]))
    expect(lines[0]).toBe('[consistency] drift detected routes=1 grants=1 drifts=2 repaired=1')
    expect(lines[1]).toContain('missing_in_higress route=r1 consumer=agent-a-1 action=repaired grantId=3')
    // orphan 无 grantId → 不输出该字段
    expect(lines[2]).toContain('orphan_in_higress route=r1 consumer=agent-ghost action=alerted')
    expect(lines[2]).not.toContain('grantId')
  })

  test('check 抛错 → runOnce 返回 null，不冒泡 rejection，锁释放可再跑', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    let fail = true
    const s = mk(async () => {
      if (fail) throw new Error('SQLITE_BUSY')
      return CLEAN
    })
    await expect(s.runOnce()).resolves.toBeNull()
    expect(err).toHaveBeenCalledWith('[consistency] check failed', expect.any(Error))
    fail = false
    await expect(s.runOnce()).resolves.toEqual(CLEAN) // 锁已释放
  })

  test('in-flight 锁：并发第二次调用返回 null，check 只执行一次', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let calls = 0
    const s = mk(async () => {
      calls++
      await gate
      return CLEAN
    })
    const p1 = s.runOnce()
    const p2 = s.runOnce()
    release()
    expect(await p2).toBeNull()
    expect(await p1).toEqual(CLEAN)
    expect(calls).toBe(1)
  })

  test('start() 注册 */10 cron；到点回调实际驱动一轮巡检', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    let calls = 0
    const s = mk(async () => {
      calls++
      return CLEAN
    })
    s.start()
    expect(cronState.lastPattern).toBe('*/10 * * * *')
    expect(typeof cronState.lastCb).toBe('function')
    cronState.lastCb!() // 模拟 cron 到点触发回调体
    await new Promise((r) => setTimeout(r, 0)) // 等 void runOnce() 结算
    expect(calls).toBe(1)
    s.stop()
    expect(cronState.stopCount).toBeGreaterThan(0)
  })

  test('start(自定义间隔) 反映到 cron pattern；重复 start 先停旧任务', () => {
    const s = mk(async () => CLEAN)
    s.start(5)
    expect(cronState.lastPattern).toBe('*/5 * * * *')
    const before = cronState.stopCount
    s.start(15)
    expect(cronState.lastPattern).toBe('*/15 * * * *')
    expect(cronState.stopCount).toBe(before + 1)
    s.stop()
  })

  test('start() 非法 interval（0/60/非整数）→ 抛错（cron 防御 guard）', () => {
    const s = mk(async () => CLEAN)
    expect(() => s.start(0)).toThrow()
    expect(() => s.start(60)).toThrow()
    expect(() => s.start(1.5)).toThrow()
  })

  test('cron 回调中 check 抛错不产生 unhandledRejection（回调体兜底）', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = mk(async () => {
      throw new Error('boom')
    })
    s.start()
    expect(() => cronState.lastCb!()).not.toThrow()
    await new Promise((r) => setTimeout(r, 0))
    s.stop()
  })
})
