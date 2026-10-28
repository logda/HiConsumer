import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'

// 用 vi.hoisted 让 mock 工厂能引用到 scheduleMock（vi.mock 会被提升到 import 之前）
const { scheduleMock } = vi.hoisted(() => ({ scheduleMock: vi.fn((..._args: unknown[]) => ({ stop: vi.fn() })) }))
vi.mock('node-cron', () => ({ default: { schedule: scheduleMock } }))

// register() 内 getDeps()→loadConfig() 需要这些 env；用内存库隔离
process.env.SQLITE_PATH = ':memory:'
process.env.CONSOLE_URL = 'http://console'
process.env.CONSOLE_ADMIN_USER = 'u'
process.env.CONSOLE_ADMIN_PASSWORD = 'p'
process.env.PROMETHEUS_URL = 'http://prom'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'pw'
process.env.JWT_SECRET = 'test-secret'

/* eslint-disable @typescript-eslint/no-explicit-any */
const G = globalThis as any

beforeEach(() => {
  vi.resetModules()
  scheduleMock.mockClear()
  // real-deps 用例（1/2/3）会 fire-and-forget 触发真实启动追赶→RetentionProbe 走全局 fetch。
  // 桩掉 fetch 令测试 hermetic：不触真实网络、不受 DNS/代理影响等满探测超时，失败即 reject→探测回退 null。
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ENOTFOUND') }))
  delete G.__higressReaperStarted
  delete G.__higressPortalDeps
  delete process.env.NEXT_RUNTIME
  delete process.env.EXPIRY_SCAN_INTERVAL_MIN
})

// 保证任何用例失败后都恢复被 spy/mock/stub 的全局（如 console.error、fetch），避免静默污染后续用例
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('instrumentation.register（Reaper + 一致性巡检 + 用量日汇总 启动接线）', () => {
  test('nodejs runtime → 以配置间隔启动 reaper、缺省 10min 巡检、用量日汇总两个 cron', async () => {
    process.env.NEXT_RUNTIME = 'nodejs'
    const { register } = await import('../src/instrumentation')
    await register()
    expect(scheduleMock).toHaveBeenCalledTimes(4) // reaper + consistency + rollup 结算 + rollup 重试
    expect(scheduleMock.mock.calls[0][0]).toBe('*/5 * * * *') // reaper 默认 5min
    expect(scheduleMock.mock.calls[1][0]).toBe('*/10 * * * *') // 巡检固定 10min
    expect(scheduleMock.mock.calls[2][0]).toBe('10 2 * * *') // rollup 每日结算（ROLLUP_SETTLE_CRON）
    expect(scheduleMock.mock.calls[3][0]).toBe('0 * * * *') // rollup 每小时重试（ROLLUP_RETRY_CRON）
    expect(G.__higressReaperStarted).toBe(true)
  })

  test('自定义 EXPIRY_SCAN_INTERVAL_MIN 只影响 reaper，巡检仍为 10min', async () => {
    process.env.NEXT_RUNTIME = 'nodejs'
    process.env.EXPIRY_SCAN_INTERVAL_MIN = '10'
    const { register } = await import('../src/instrumentation')
    await register()
    expect(scheduleMock.mock.calls[0][0]).toBe('*/10 * * * *')
    expect(scheduleMock.mock.calls[1][0]).toBe('*/10 * * * *')
  })

  test('重复 register 幂等（globalThis 守卫，dev 热重载安全）', async () => {
    process.env.NEXT_RUNTIME = 'nodejs'
    const { register } = await import('../src/instrumentation')
    await register()
    await register()
    expect(scheduleMock).toHaveBeenCalledTimes(4)
  })

  test('启动补偿：register 触发一次 routeGrantService.processAll(system-boot)', async () => {
    process.env.NEXT_RUNTIME = 'nodejs'
    const processAll = vi.fn(async () => ({
      consumersProvisioned: 0,
      consumersRevoked: 0,
      grantsAdded: 0,
      grantsRemoved: 0,
      failed: 0,
    }))
    // 预置假 deps（getDeps 命中缓存直接返回），隔离真实网关调用，只观测接线
    G.__higressPortalDeps = {
      config: { expiryScanIntervalMin: 5 },
      reaper: { start: vi.fn() },
      consistencyScheduler: { start: vi.fn() },
      routeGrantService: { processAll },
      usageRollupScheduler: {
        start: vi.fn(),
        status: vi.fn(() => ({ bootstrap_status: 'pending' })),
        runBootstrap: vi.fn(async () => {}),
        runReconcile: vi.fn(async () => {}),
      },
    }
    const { register } = await import('../src/instrumentation')
    await register()
    expect(processAll).toHaveBeenCalledWith('system-boot')
  })

  test('启动补偿失败被隔离（processAll reject 不影响 register resolve）', async () => {
    process.env.NEXT_RUNTIME = 'nodejs'
    const processAll = vi.fn(async () => {
      throw new Error('gw down')
    })
    G.__higressPortalDeps = {
      config: { expiryScanIntervalMin: 5 },
      reaper: { start: vi.fn() },
      consistencyScheduler: { start: vi.fn() },
      routeGrantService: { processAll },
      usageRollupScheduler: {
        start: vi.fn(),
        status: vi.fn(() => ({ bootstrap_status: 'pending' })),
        runBootstrap: vi.fn(async () => {}),
        runReconcile: vi.fn(async () => {}),
      },
    }
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { register } = await import('../src/instrumentation')
    await expect(register()).resolves.toBeUndefined()
    await Promise.resolve()
    expect(processAll).toHaveBeenCalledWith('system-boot')
    errSpy.mockRestore()
  })

  test('未完成状态（pending）→ 启动 runBootstrap 全量迁移门控，不跑 runReconcile', async () => {
    process.env.NEXT_RUNTIME = 'nodejs'
    const start = vi.fn()
    const runBootstrap = vi.fn(async () => {})
    const runReconcile = vi.fn(async () => {})
    G.__higressPortalDeps = {
      config: { expiryScanIntervalMin: 5 },
      reaper: { start: vi.fn() },
      consistencyScheduler: { start: vi.fn() },
      routeGrantService: { processAll: vi.fn(async () => ({})) },
      usageRollupScheduler: { start, status: vi.fn(() => ({ bootstrap_status: 'pending' })), runBootstrap, runReconcile },
    }
    const { register } = await import('../src/instrumentation')
    await register()
    expect(start).toHaveBeenCalledTimes(1)
    expect(runBootstrap).toHaveBeenCalledTimes(1)
    expect(runReconcile).not.toHaveBeenCalled()
  })

  test('已 complete 归档 → 启动只跑 runReconcile 补缺口，不重跑 runBootstrap（保留 complete 不降级，spec §12.1.4）', async () => {
    process.env.NEXT_RUNTIME = 'nodejs'
    const runBootstrap = vi.fn(async () => {})
    const runReconcile = vi.fn(async () => {})
    G.__higressPortalDeps = {
      config: { expiryScanIntervalMin: 5 },
      reaper: { start: vi.fn() },
      consistencyScheduler: { start: vi.fn() },
      routeGrantService: { processAll: vi.fn(async () => ({})) },
      usageRollupScheduler: { start: vi.fn(), status: vi.fn(() => ({ bootstrap_status: 'complete' })), runBootstrap, runReconcile },
    }
    const { register } = await import('../src/instrumentation')
    await register()
    expect(runReconcile).toHaveBeenCalledTimes(1)
    expect(runBootstrap).not.toHaveBeenCalled()
  })

  test('追赶任务逃逸 rejection 被隔离（不影响 register resolve，以区分文案记录）', async () => {
    process.env.NEXT_RUNTIME = 'nodejs'
    const runBootstrap = vi.fn(async () => {
      throw new Error('prom down')
    })
    G.__higressPortalDeps = {
      config: { expiryScanIntervalMin: 5 },
      reaper: { start: vi.fn() },
      consistencyScheduler: { start: vi.fn() },
      routeGrantService: { processAll: vi.fn(async () => ({})) },
      usageRollupScheduler: { start: vi.fn(), status: vi.fn(() => ({ bootstrap_status: 'pending' })), runBootstrap, runReconcile: vi.fn(async () => {}) },
    }
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { register } = await import('../src/instrumentation')
    await expect(register()).resolves.toBeUndefined()
    await new Promise((r) => setTimeout(r, 0))
    expect(runBootstrap).toHaveBeenCalledTimes(1)
    // 文案区别于调度器内部 catch 的 '[usage-rollup] bootstrap failed'，杜绝 real-deps 用例泄漏造成假阳
    expect(errSpy).toHaveBeenCalledWith('[usage-rollup] startup catch-up escaped rejection', expect.any(Error))
    errSpy.mockRestore()
  })

  test('非 nodejs runtime（edge）→ 提前返回，不构造 deps', async () => {
    process.env.NEXT_RUNTIME = 'edge'
    const { register } = await import('../src/instrumentation')
    await register()
    expect(scheduleMock).not.toHaveBeenCalled()
    expect(G.__higressPortalDeps).toBeUndefined()
  })

  test('启动异常被吞（缺 env 也不让服务崩溃）', async () => {
    process.env.NEXT_RUNTIME = 'nodejs'
    delete process.env.CONSOLE_URL // loadConfig 将抛 Missing required env var
    // 静默被测代码的预期错误日志，保持测试输出干净；并断言异常确被记录（而非无声吞掉）
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { register } = await import('../src/instrumentation')
    await expect(register()).resolves.toBeUndefined()
    expect(scheduleMock).not.toHaveBeenCalled()
    expect(errSpy).toHaveBeenCalledWith('[reaper] failed to start', expect.any(Error))
    errSpy.mockRestore()
  })
})
/* eslint-enable @typescript-eslint/no-explicit-any */
