import { describe, test, expect, beforeEach, vi } from 'vitest'

// 与 instrumentation.test.ts 同款：hoist scheduleMock 后 mock node-cron
const { scheduleMock } = vi.hoisted(() => ({
  scheduleMock: vi.fn((..._args: unknown[]) => ({ stop: vi.fn() })),
}))
vi.mock('node-cron', () => ({ default: { schedule: scheduleMock } }))

import { openDb, type DB } from '../src/lib/db'
import { DailyUsageRepo } from '../src/lib/db/dailyUsage.repo'
import { RollupJobsRepo } from '../src/lib/db/rollupJobs.repo'
import {
  UsageRollupScheduler,
  ROLLUP_SETTLE_CRON,
  ROLLUP_RETRY_CRON,
  type SchedulerDeps,
} from '../src/lib/metrics/usageRollupScheduler'
import { UsageRollupCollector, type LiveSummaryPort, type RetentionProbe } from '../src/lib/metrics/usageRollupCollector'
import { dateSeq } from '../src/lib/metrics/usageDates'

const TZ = 'Asia/Shanghai'
const FIXED_NOW = () => new Date('2026-10-28T05:00:00Z') // tz 下 today=2026-10-28, yesterday=2026-10-27

/** 记录调用的 collector stub；默认 auto 回填、retention 45、校验通过。 */
function stubCollector(over: Partial<Record<string, unknown>> = {}) {
  const collectDayDates: string[] = []
  const collectRangeCalls: { from: string; to: string }[] = []
  const validateCalls: { window: string }[] = []
  const stub = {
    collectDayDates,
    collectRangeCalls,
    validateCalls,
    resolveRetention: async () => ({ days: 45, mode: 'configured' as const }),
    earliestRecoverableDate: async () => '2026-09-13',
    collectDay: async (d: string) => {
      collectDayDates.push(d)
      return 0
    },
    collectRange: async (from: string, to: string, onProgress?: (done: number, total: number) => void) => {
      collectRangeCalls.push({ from, to })
      onProgress?.(1, 1)
      return { succeeded: 1, failed: 0, unavailable: 0 }
    },
    validateAgainstLive: async (_live: unknown, window: string) => {
      validateCalls.push({ window })
      return { ok: true, window, deltas: [] }
    },
    ...over,
  }
  return stub
}

const liveStub: LiveSummaryPort = {
  globalSummary: async () => ({ inputToken: 0, outputToken: 0, requests: 0, avgServiceMs: null, avgFirstTokenMs: null }),
}

function makeScheduler(collector: unknown, over: Partial<SchedulerDeps> = {}) {
  const db: DB = openDb(':memory:')
  const repo = new DailyUsageRepo(db)
  const jobs = new RollupJobsRepo(db)
  const scheduler = new UsageRollupScheduler({
    collector: collector as UsageRollupCollector,
    repo,
    jobs,
    tz: TZ,
    now: FIXED_NOW,
    configuredBackfillDays: 'auto',
    live: liveStub,
    validationWindow: 'month',
    ...over,
  })
  return { db, repo, jobs, scheduler }
}

/** 写入 success 台账（空事实），使 missingDates 跳过这些日期。 */
function seedSuccess(repo: DailyUsageRepo, dates: string[]) {
  for (const d of dates) repo.replaceDaily(d, [], '2026-10-28T00:00:00.000Z')
}

beforeEach(() => {
  scheduleMock.mockClear()
})

test('rebuildTo：返回 tz 下昨日作为「近 N 天」结束日锚点', () => {
  const { scheduler } = makeScheduler(stubCollector())
  expect(scheduler.rebuildTo()).toBe('2026-10-27') // FIXED_NOW 在 tz 下 today=2026-10-28
})

describe('UsageRollupScheduler — 调度注册', () => {
  test('start() 注册结算与重试两个 cron，均带 timezone', () => {
    const { scheduler } = makeScheduler(stubCollector())
    scheduler.start()
    expect(scheduleMock).toHaveBeenCalledTimes(2)
    expect(scheduleMock.mock.calls[0][0]).toBe(ROLLUP_SETTLE_CRON)
    expect(scheduleMock.mock.calls[1][0]).toBe(ROLLUP_RETRY_CRON)
    expect(scheduleMock.mock.calls[0][2]).toEqual({ timezone: TZ })
    expect(scheduleMock.mock.calls[1][2]).toEqual({ timezone: TZ })
    scheduler.stop()
  })

  test('重复 start() 先停旧任务再注册（不泄漏 cron）', () => {
    const { scheduler } = makeScheduler(stubCollector())
    scheduler.start()
    const firstTasks = scheduleMock.mock.results.map((r) => r.value)
    scheduler.start()
    expect(scheduleMock).toHaveBeenCalledTimes(4)
    // 首次注册的两个任务应被 stop
    for (const t of firstTasks) expect(t.stop).toHaveBeenCalled()
    scheduler.stop()
  })
})

describe('UsageRollupScheduler — runReconcile', () => {
  test('重算最近 7 个闭合日（含昨日），受回填目标下界约束', async () => {
    const collector = stubCollector({ earliestRecoverableDate: async () => '2026-09-01' })
    const { scheduler } = makeScheduler(collector, { configuredBackfillDays: 7 })
    await scheduler.runReconcile()
    // backfill=7 → start=max(09-01, 昨日-6=10-21)=10-21；最近7闭合日=[10-21..10-27]
    expect(collector.collectDayDates.sort()).toEqual([
      '2026-10-21',
      '2026-10-22',
      '2026-10-23',
      '2026-10-24',
      '2026-10-25',
      '2026-10-26',
      '2026-10-27',
    ])
  })

  test('补齐目标范围内 missingDates（已成功日不重复采集）', async () => {
    const collector = stubCollector({ earliestRecoverableDate: async () => '2026-10-20' })
    const { repo, scheduler } = makeScheduler(collector)
    // start=10-20；预置 10-20..10-24 success，缺口应只剩 10-25..10-27（也在最近7内）
    seedSuccess(repo, dateSeq('2026-10-20', '2026-10-24'))
    await scheduler.runReconcile()
    expect(collector.collectDayDates).toContain('2026-10-25')
    expect(collector.collectDayDates).not.toContain('2026-10-20') // 已成功且不在最近7日窗口
  })

  test('Review Focus #3：retention 扩大后第二次 reconcile 采集新增的更早缺口', async () => {
    const collector = stubCollector({
      earliestRecoverableDate: vi
        .fn<() => Promise<string>>()
        .mockResolvedValueOnce('2026-10-25') // 首次：近 3 天
        .mockResolvedValueOnce('2026-09-13'), // 二次：retention 扩大到近 45 天
    })
    const { scheduler } = makeScheduler(collector)
    await scheduler.runReconcile()
    const firstRun = [...collector.collectDayDates]
    expect(firstRun.sort()[0]).toBe('2026-10-25')
    expect(firstRun).not.toContain('2026-09-13')

    collector.collectDayDates.length = 0
    await scheduler.runReconcile()
    // 第二次应触达更早的可恢复日
    expect(collector.collectDayDates).toContain('2026-09-13')
    expect(collector.collectDayDates).toContain('2026-10-20')
  })
})

describe('UsageRollupScheduler — runBootstrap', () => {
  test('首次回填：对 [start,昨日] 连续区间发起 collectRange，校验通过 → complete', async () => {
    const collector = stubCollector({ earliestRecoverableDate: async () => '2026-10-25' })
    const { repo, scheduler } = makeScheduler(collector)
    await scheduler.runBootstrap()
    // start=earliest=10-25（auto），昨日=10-27 → 单段 [10-25,10-27]
    expect(collector.collectRangeCalls).toEqual([{ from: '2026-10-25', to: '2026-10-27' }])
    const st = repo.getState()
    expect(st.bootstrap_status).toBe('complete')
    expect(st.current_job_type).toBeNull()
    expect(st.source_retention_mode).toBe('configured')
    expect(st.actual_backfill_days).toBe(3)
    expect(collector.validateCalls).toEqual([{ window: 'month' }])
  })

  test('Review Focus #2：重启后只对缺口区间续跑，不重复已成功日期', async () => {
    const collector = stubCollector({ earliestRecoverableDate: async () => '2026-10-20' })
    const { repo, scheduler } = makeScheduler(collector)
    // 目标区间 [10-20,10-27]；预置 10-22..10-24 success → 缺口为 [10-20,10-21] 与 [10-25,10-27]
    seedSuccess(repo, dateSeq('2026-10-22', '2026-10-24'))
    await scheduler.runBootstrap()
    expect(collector.collectRangeCalls).toEqual([
      { from: '2026-10-20', to: '2026-10-21' },
      { from: '2026-10-25', to: '2026-10-27' },
    ])
    // 已成功日不出现在任何 collectRange 段内
    for (const call of collector.collectRangeCalls) {
      expect(dateSeq(call.from, call.to)).not.toContain('2026-10-23')
    }
    expect(repo.getState().bootstrap_status).toBe('complete')
  })

  test('校验失败 → blocked 且写 validation_detail', async () => {
    const collector = stubCollector({
      earliestRecoverableDate: async () => '2026-10-26',
      validateAgainstLive: async (_live: unknown, window: string) => ({
        ok: false,
        window,
        deltas: [{ metric: 'input', rollup: 100, live: 200, absDiff: 100, relDiff: 0.5, pass: false }],
      }),
    })
    const { repo, scheduler } = makeScheduler(collector)
    await scheduler.runBootstrap()
    const st = repo.getState()
    expect(st.bootstrap_status).toBe('blocked')
    expect(st.validation_detail).toBeTruthy()
    expect(JSON.parse(st.validation_detail!).ok).toBe(false)
    expect(st.current_job_type).toBeNull()
  })

  test('complete 后写入 data_through/available_from（来自台账）', async () => {
    const collector = stubCollector({ earliestRecoverableDate: async () => '2026-10-25' })
    const { repo, scheduler } = makeScheduler(collector)
    // 预置整段 success，使 bootstrap 无需采集即可读到台账边界
    seedSuccess(repo, dateSeq('2026-10-25', '2026-10-27'))
    await scheduler.runBootstrap()
    expect(collector.collectRangeCalls).toEqual([]) // 无缺口
    const st = repo.getState()
    expect(st.bootstrap_status).toBe('complete')
    expect(st.data_through).toBe('2026-10-27')
    expect(st.available_from).toBe('2026-10-25')
  })
})

describe('UsageRollupScheduler — triggerRebuild', () => {
  test('超过 366 天 → accepted:false', () => {
    const { scheduler } = makeScheduler(stubCollector())
    const res = scheduler.triggerRebuild('2024-01-01', '2026-10-27', 'admin')
    expect(res.accepted).toBe(false)
  })

  test('结束日期晚于昨日 → accepted:false', () => {
    const { scheduler } = makeScheduler(stubCollector())
    const res = scheduler.triggerRebuild('2026-10-20', '2026-10-28', 'admin') // 今日，未闭合
    expect(res.accepted).toBe(false)
  })

  test('from>to → accepted:false', () => {
    const { scheduler } = makeScheduler(stubCollector())
    expect(scheduler.triggerRebuild('2026-10-27', '2026-10-20', 'admin').accepted).toBe(false)
  })

  test('合法范围 → accepted:true，后台 collectRange 委托该范围', async () => {
    const collector = stubCollector()
    const { scheduler } = makeScheduler(collector)
    const res = scheduler.triggerRebuild('2026-10-20', '2026-10-27', 'admin')
    expect(res).toEqual({ accepted: true })
    await scheduler.waitIdle()
    expect(collector.collectRangeCalls).toEqual([{ from: '2026-10-20', to: '2026-10-27' }])
  })

  test('inFlight 锁：reconcile 执行中 triggerRebuild → accepted:false reason=busy', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const collector = stubCollector({
      earliestRecoverableDate: async () => {
        await gate
        return '2026-10-25'
      },
    })
    const { scheduler } = makeScheduler(collector)
    const running = scheduler.runReconcile() // 同步置 inFlight，随后挂起于 earliestRecoverableDate
    expect(scheduler.triggerRebuild('2026-10-20', '2026-10-27', 'admin')).toEqual({ accepted: false, reason: 'busy' })
    release()
    await running
  })

  test('Review Focus #4：超 retention 重建不删已有事实，超范围日记 source_unavailable', async () => {
    // 用真实 collector + 空数据 fakeProm，端到端验证「不删事实 + source_unavailable」
    const prom = {
      query: async () => ({ resultType: 'vector', result: [] }),
      queryRange: async () => ({ resultType: 'matrix', result: [] }),
    }
    const probe: RetentionProbe = { probe: async () => 2 } // earliest = today-2 = 2026-10-26
    const db = openDb(':memory:')
    const repo = new DailyUsageRepo(db)
    // 预置一条早于可恢复边界的成功事实（10-20）
    repo.replaceDaily(
      '2026-10-20',
      [
        {
          usage_date: '2026-10-20',
          consumer_name: 'c1',
          model: 'm1',
          input_tokens: 777,
          output_tokens: 0,
          request_count: 0,
          service_duration_ms: 0,
          first_token_duration_ms: 0,
        },
      ],
      '2026-10-21T00:00:00.000Z',
    )
    const collector = new UsageRollupCollector({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      prom: prom as any,
      repo,
      probe,
      tz: TZ,
      configuredBackfillDays: 'auto',
      configuredRetentionDays: 2,
      now: FIXED_NOW,
    })
    const jobs = new RollupJobsRepo(db)
    const scheduler = new UsageRollupScheduler({
      collector,
      repo,
      jobs,
      tz: TZ,
      now: FIXED_NOW,
      configuredBackfillDays: 'auto',
      live: liveStub,
      validationWindow: 'month',
    })
    const res = scheduler.triggerRebuild('2026-10-20', '2026-10-27', 'admin')
    expect(res.accepted).toBe(true)
    await scheduler.waitIdle()
    // 已有事实未被删除
    expect(repo.sumWindow('2026-10-20', '2026-10-20').input).toBe(777)
    // 超范围日（10-20 < earliest 10-26）记 source_unavailable
    expect(repo.getRun('2026-10-20')!.status).toBe('source_unavailable')
    // 范围内日正常采集（空数据零数据日 success）
    expect(repo.getRun('2026-10-27')!.status).toBe('success')
  })

  // §12.2 管理员修复或重建后重新校验（Task 9 defer 扩范围，R15）
  test('§12.2：blocked 后手工重建成功且影子校验通过 → bootstrap_status 恢复 complete', async () => {
    const collector = stubCollector()
    const { repo, scheduler } = makeScheduler(collector)
    repo.setState({ bootstrap_status: 'blocked', last_error: '影子校验未通过，已禁止自动切换读日汇总' }, '2026-10-28T00:00:00.000Z')
    expect(scheduler.triggerRebuild('2026-10-20', '2026-10-27', 'admin').accepted).toBe(true)
    await scheduler.waitIdle()
    const st = repo.getState()
    expect(collector.validateCalls).toEqual([{ window: 'month' }]) // 重建后重新影子校验
    expect(st.bootstrap_status).toBe('complete')
    expect(st.validation_detail).toContain('"ok":true')
    expect(st.last_error).toBeNull()
    expect(st.last_success_at).not.toBeNull()
    expect(st.current_job_type).toBeNull()
  })

  test('§12.2：手工重建后校验不通过 → 不升级 bootstrap_status，落 last_error', async () => {
    const collector = stubCollector({
      validateAgainstLive: async (_live: unknown, window: string) => ({ ok: false, window, deltas: [] }),
    })
    const { repo, scheduler } = makeScheduler(collector)
    repo.setState({ bootstrap_status: 'blocked', last_error: '旧错误' }, '2026-10-28T00:00:00.000Z')
    expect(scheduler.triggerRebuild('2026-10-20', '2026-10-27', 'admin').accepted).toBe(true)
    await scheduler.waitIdle()
    const st = repo.getState()
    expect(st.bootstrap_status).toBe('blocked') // 仍禁止自动切换
    expect(st.last_error).toContain('影子校验未通过')
    expect(st.current_job_type).toBeNull()
  })

  test('§12.2：手工重建有失败日 → 不推进 last_success_at、不重跑校验、complete 不降级', async () => {
    const collector = stubCollector({
      collectRange: async (from: string, to: string, onProgress?: (d: number, t: number) => void) => {
        onProgress?.(1, 1)
        return { succeeded: 0, failed: 1, unavailable: 0 }
      },
    })
    const { repo, scheduler } = makeScheduler(collector)
    repo.setState({ bootstrap_status: 'complete', last_success_at: '2026-10-27T02:10:00.000Z' }, '2026-10-28T00:00:00.000Z')
    expect(scheduler.triggerRebuild('2026-10-20', '2026-10-27', 'admin').accepted).toBe(true)
    await scheduler.waitIdle()
    const st = repo.getState()
    expect(st.bootstrap_status).toBe('complete') // 绝不因重建降级
    expect(collector.validateCalls).toEqual([]) // failed>0 不校验
    expect(st.last_error).toContain('1 日采集失败')
    expect(st.last_success_at).toBe('2026-10-27T02:10:00.000Z') // 未推进
    expect(st.current_job_type).toBeNull()
  })

  test('§12.2：complete 稳态重建成功 → 不重跑校验、不降级、推进 last_success_at（守卫真求值）', async () => {
    const collector = stubCollector() // collectRange failed:0、validateAgainstLive ok:true
    const { repo, scheduler } = makeScheduler(collector)
    repo.setState({ bootstrap_status: 'complete', last_success_at: '2026-10-27T02:10:00.000Z' }, '2026-10-28T00:00:00.000Z')
    expect(scheduler.triggerRebuild('2026-10-20', '2026-10-27', 'admin').accepted).toBe(true)
    await scheduler.waitIdle()
    expect(collector.validateCalls).toEqual([]) // 若删掉 status!=='complete' 守卫，此断言必红
    const st = repo.getState()
    expect(st.bootstrap_status).toBe('complete')
    expect(st.last_success_at).not.toBe('2026-10-27T02:10:00.000Z') // 已推进
    expect(st.last_error).toBeNull()
  })

  test('§12.2 覆盖度门控：重建区间外仍有 failed 台账日 → 不升级 complete；补重建该日后恢复', async () => {
    const collector = stubCollector()
    const { repo, scheduler } = makeScheduler(collector)
    repo.setState({ bootstrap_status: 'blocked', last_error: '回填有 1 日采集失败' }, '2026-10-28T00:00:00.000Z')
    repo.markRunFailed('2026-09-05', 'failed', 'prom down', '2026-10-28T00:00:00.000Z') // 区间外残留缺口
    expect(scheduler.triggerRebuild('2026-10-20', '2026-10-27', 'admin').accepted).toBe(true)
    await scheduler.waitIdle()
    let st = repo.getState()
    expect(st.bootstrap_status).toBe('blocked') // 窄范围重建不得翻全局读闸门
    expect(st.last_error).toContain('重建区间外仍有采集失败日')
    // 管理员补重建缺口日（collectRange stub 写 success 台账覆盖 failed）→ 恢复 complete
    collector.collectRange = async (from: string, to: string, onProgress?: (d: number, t: number) => void) => {
      onProgress?.(1, 1)
      for (const d of dateSeq(from, to)) repo.replaceDaily(d, [], '2026-10-28T00:00:00.000Z')
      return { succeeded: 1, failed: 0, unavailable: 0 }
    }
    expect(scheduler.triggerRebuild('2026-09-05', '2026-09-05', 'admin').accepted).toBe(true)
    await scheduler.waitIdle()
    st = repo.getState()
    expect(st.bootstrap_status).toBe('complete')
    expect(st.last_error).toBeNull()
  })

  test('§12.2：影子校验查询自身抛错 → 不升级、落「无法判定」错误，但不丢弃已成功的重建成果', async () => {
    const collector = stubCollector({
      validateAgainstLive: async () => {
        throw new Error('prom unreachable')
      },
    })
    const { repo, scheduler } = makeScheduler(collector)
    repo.setState({ bootstrap_status: 'blocked', last_error: '旧错误' }, '2026-10-28T00:00:00.000Z')
    expect(scheduler.triggerRebuild('2026-10-20', '2026-10-27', 'admin').accepted).toBe(true)
    await scheduler.waitIdle()
    const st = repo.getState()
    expect(st.bootstrap_status).toBe('blocked') // 无法判定 → 不升级
    expect(st.last_error).toContain('影子校验查询失败')
    expect(st.last_success_at).not.toBeNull() // 重建成果未被回滚
    expect(st.current_job_type).toBeNull()
  })
})

describe('UsageRollupScheduler — status', () => {
  test('status() 返回单行状态', () => {
    const { scheduler } = makeScheduler(stubCollector())
    expect(scheduler.status().id).toBe(1)
    expect(scheduler.status().bootstrap_status).toBe('pending')
  })
})

describe('UsageRollupScheduler — fix round 回归', () => {
  const flush = () => new Promise((r) => setTimeout(r, 0))

  test('Issue#1：回填有采集失败日 → blocked（不置 complete），available_from 回正为台账值', async () => {
    const collector = stubCollector({
      earliestRecoverableDate: async () => '2026-10-25',
      collectRange: async (_from: string, _to: string, onProgress?: (d: number, t: number) => void) => {
        onProgress?.(1, 3)
        return { succeeded: 0, failed: 3, unavailable: 0 }
      },
    })
    const { repo, scheduler } = makeScheduler(collector)
    await scheduler.runBootstrap()
    const st = repo.getState()
    // 校验 stub 返回 ok:true，但因 failed>0 仍必须 blocked
    expect(st.bootstrap_status).toBe('blocked')
    expect(st.last_error).toContain('3 日采集失败')
    expect(st.current_job_type).toBeNull()
    // 无 success 台账 → available_from 应回正为 null，而非乐观的目标起点
    expect(st.available_from).toBeNull()
  })

  test('Issue#2：多段续跑后进度口径一致 job_completed_days ≤ job_total_days = actual_backfill_days', async () => {
    const collector = stubCollector({ earliestRecoverableDate: async () => '2026-10-20' })
    const { repo, scheduler } = makeScheduler(collector)
    seedSuccess(repo, dateSeq('2026-10-22', '2026-10-24'))
    await scheduler.runBootstrap()
    const st = repo.getState()
    expect(st.actual_backfill_days).toBe(8)
    expect(st.job_total_days).toBe(8)
    expect(st.job_completed_days).toBe(8)
    expect(st.job_completed_days!).toBeLessThanOrEqual(st.job_total_days!)
  })

  test('Issue#3：reconcile 目标日全部采集失败 → 写 last_error，不推进 last_success_at', async () => {
    const collector = stubCollector({
      earliestRecoverableDate: async () => '2026-09-01',
      collectDay: async () => {
        throw new Error('prom down')
      },
    })
    const { repo, scheduler } = makeScheduler(collector, { configuredBackfillDays: 7 })
    await scheduler.runReconcile()
    const st = repo.getState()
    expect(st.last_success_at).toBeNull()
    expect(st.last_error).toContain('全部采集失败')
  })

  test('reconcile 单日失败不阻断其余日期，仍有成功则推进 last_success_at', async () => {
    const collector = stubCollector({ earliestRecoverableDate: async () => '2026-09-01' })
    collector.collectDay = async (d: string) => {
      collector.collectDayDates.push(d)
      if (d === '2026-10-27') throw new Error('boom')
      return 0
    }
    const { repo, scheduler } = makeScheduler(collector, { configuredBackfillDays: 7 })
    await scheduler.runReconcile()
    expect(collector.collectDayDates.length).toBe(7) // 全部尝试，失败不中断
    expect(repo.getState().last_success_at).not.toBeNull()
  })

  test('reconcile 成功后清除历史 last_error（与 bootstrap/manual 口径一致）', async () => {
    const collector = stubCollector({ earliestRecoverableDate: async () => '2026-09-01' })
    const { repo, scheduler } = makeScheduler(collector, { configuredBackfillDays: 7 })
    // 先制造一次全失败 reconcile，写入 last_error
    collector.collectDay = async () => {
      throw new Error('prom down')
    }
    await scheduler.runReconcile()
    expect(repo.getState().last_error).toContain('全部采集失败')
    // 恢复后再次 reconcile 成功 → last_error 应被清空，last_success_at 推进
    collector.collectDay = async (d: string) => {
      collector.collectDayDates.push(d)
      return 0
    }
    await scheduler.runReconcile()
    const st = repo.getState()
    expect(st.last_error).toBeNull()
    expect(st.last_success_at).not.toBeNull()
  })

  test('Issue#6：非法日期串 → accepted:false reason=invalid_date', () => {
    const { scheduler } = makeScheduler(stubCollector())
    expect(scheduler.triggerRebuild('2026-02-30', '2026-03-05', 'admin')).toEqual({ accepted: false, reason: 'invalid_date' })
    expect(scheduler.triggerRebuild('bogus', '2026-10-27', 'admin')).toEqual({ accepted: false, reason: 'invalid_date' })
  })

  test('Issue#7 + cron 接线：retry 回调 recomputeRecent=false（无缺口不采），settle 回调仍重算最近7日', async () => {
    const collector = stubCollector({ earliestRecoverableDate: async () => '2026-09-01' })
    const { repo, scheduler } = makeScheduler(collector, { configuredBackfillDays: 7 })
    seedSuccess(repo, dateSeq('2026-10-21', '2026-10-27'))
    scheduler.start()
    // 重试回调（calls[1][1]）：全部已成功且无缺口 → 不采集
    ;(scheduleMock.mock.calls[1][1] as () => void)()
    await flush()
    expect(collector.collectDayDates).toEqual([])
    // 结算回调（calls[0][1]）：recomputeRecent 默认 true → 重算最近 7 闭合日
    ;(scheduleMock.mock.calls[0][1] as () => void)()
    await flush()
    expect(collector.collectDayDates.length).toBe(7)
    scheduler.stop()
  })

  test('inFlight 锁：reconcile 飞行中 runBootstrap / 再次 runReconcile 立即返回不排队', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const collector = stubCollector({
      earliestRecoverableDate: async () => {
        await gate
        return '2026-10-25'
      },
    })
    const { scheduler } = makeScheduler(collector)
    const running = scheduler.runReconcile() // 同步置锁后挂起
    await expect(scheduler.runBootstrap()).resolves.toBeUndefined() // 忙 → 立即返回
    await expect(scheduler.runReconcile()).resolves.toBeUndefined() // 忙 → 立即返回
    expect(collector.collectRangeCalls).toEqual([]) // bootstrap 未执行
    release()
    await running
  })
})

describe('UsageRollupScheduler — 最终整分支评审回归（OOS-1 / OOS-3）', () => {
  test('OOS-1：跨重启 bootstrap，[availableFrom,dataThrough] 内存在 start 前 failed 残留日 → 不得置 complete', async () => {
    // 前序运行已归档 10-20..10-24（其中 10-22 采集失败、台账留 failed）；本轮 retention 前移使 start=10-25，
    // 10-22 落在 start 之前 → 不在 missingDates 范围、本轮不会重试，也不计入本轮 failed。
    // 仅看「本轮 failed===0 && validation.ok」会误置 complete，击穿 Task 8 载荷不变量（缺口日被渲染成伪造零桶，spec §8.4）。
    const collector = stubCollector({ earliestRecoverableDate: async () => '2026-10-25' })
    const { repo, scheduler } = makeScheduler(collector)
    seedSuccess(repo, ['2026-10-20', '2026-10-21', '2026-10-23', '2026-10-24'])
    repo.markRunFailed('2026-10-22', 'failed', 'prom down', '2026-10-28T00:00:00.000Z')
    await scheduler.runBootstrap()
    const st = repo.getState()
    expect(st.bootstrap_status).toBe('blocked') // 台账级覆盖度门控拦住残留缺口
    expect(st.last_error).toContain('2026-10-22') // 附具体缺口日，运维可定位补重建（Issue#4/Task12 M1）
    expect(st.current_job_type).toBeNull()
    expect(st.available_from).toBe('2026-10-20') // 残留缺口日 10-22 ∈ [availableFrom,dataThrough]
    expect(st.data_through).toBe('2026-10-24')
  })

  test('OOS-3：构造时 current_job_type 残留（上进程崩溃未复位）→ 复位为 null，前端不再恒真轮询', () => {
    // complete 稳态下手工重建中途被 SIGKILL：状态行残留 current_job_type='manual' + 进度。
    // 重启后 instrumentation 按 bootstrap_status='complete' 只走 runReconcile（从不触碰 current_job_type），
    // 残留会永久留存 → 状态卡 running=（complete!=='running'）||（'manual'!=null）恒真 → 每 5s 无限轮询。
    const db = openDb(':memory:')
    const repo = new DailyUsageRepo(db)
    repo.getState()
    repo.setState(
      {
        bootstrap_status: 'complete',
        current_job_type: 'manual',
        job_from: '2026-10-20',
        job_to: '2026-10-27',
        job_total_days: 8,
        job_completed_days: 3,
      },
      '2026-10-28T00:00:00.000Z',
    )
    // 重启 → 构造调度器（单副本刚启动，内存 inFlight 必为 false，任何非空 current_job_type 都是残留）
    new UsageRollupScheduler({
      collector: stubCollector() as unknown as UsageRollupCollector,
      repo,
      jobs: new RollupJobsRepo(db),
      tz: TZ,
      now: FIXED_NOW,
      configuredBackfillDays: 'auto',
      live: liveStub,
      validationWindow: 'month',
    })
    const st = repo.getState()
    expect(st.bootstrap_status).toBe('complete') // 不动 bootstrap_status（instrumentation 分流依据）
    expect(st.current_job_type).toBeNull() // 复位 → 前端 running=false，停止轮询
    expect(st.job_from).toBeNull()
    expect(st.job_to).toBeNull()
    expect(st.job_completed_days).toBeNull()
  })
})

describe('UsageRollupScheduler — 任务历史（usage_rollup_jobs）', () => {
  const PAGE = { limit: 20, offset: 0 }

  test('1. manual：triggerRebuild(from,to,actor) → running→success 行，字段齐备', async () => {
    const { jobs, scheduler } = makeScheduler(stubCollector())
    expect(scheduler.triggerRebuild('2026-10-23', '2026-10-27', 'admin').accepted).toBe(true)
    await scheduler.waitIdle()
    const rows = jobs.listJobs(PAGE)
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(row.job_type).toBe('manual')
    expect(row.actor).toBe('admin')
    expect(row.from_date).toBe('2026-10-23')
    expect(row.to_date).toBe('2026-10-27')
    expect(row.total_days).toBe(5)
    expect(row.status).toBe('success')
    expect(row.succeeded).toBe(1) // stub collectRange 固定返回 succeeded:1
    expect(row.failed).toBe(0)
    expect(row.unavailable).toBe(0)
    expect(row.error).toBeNull()
    expect(row.finished_at).not.toBeNull()
    expect(JSON.parse(row.detail!).failedTotal).toBe(0)
  })

  test('2. manual 异常：collectRange 抛错 → failed 行且 error 含原文案', async () => {
    const collector = stubCollector({
      collectRange: async () => {
        throw new Error('prom down')
      },
    })
    const { jobs, scheduler } = makeScheduler(collector)
    expect(scheduler.triggerRebuild('2026-10-23', '2026-10-27', 'admin').accepted).toBe(true)
    await scheduler.waitIdle()
    const rows = jobs.listJobs(PAGE)
    expect(rows).toHaveLength(1)
    expect(rows[0].status).toBe('failed')
    expect(rows[0].succeeded).toBe(0)
    expect(rows[0].error).toContain('prom down')
    expect(rows[0].finished_at).not.toBeNull()
  })

  test('3. manual 部分失败：{succeeded:3,failed:2} → partial + error 摘要 + 异常日快照', async () => {
    const collector = stubCollector({
      collectRange: async (_from: string, _to: string, onProgress?: (d: number, t: number) => void) => {
        onProgress?.(1, 1)
        return { succeeded: 3, failed: 2, unavailable: 0 }
      },
    })
    const { repo, jobs, scheduler } = makeScheduler(collector)
    // 预置区间内一条 failed 台账，验证 detail 快照来自台账而非 collector 返回值
    repo.markRunFailed('2026-10-24', 'failed', 'x', '2026-10-28T00:00:00.000Z')
    expect(scheduler.triggerRebuild('2026-10-23', '2026-10-27', 'admin').accepted).toBe(true)
    await scheduler.waitIdle()
    const row = jobs.listJobs(PAGE)[0]
    expect(row.status).toBe('partial')
    expect(row.succeeded).toBe(3)
    expect(row.failed).toBe(2)
    expect(row.error).toBe('手工重建有 2 日采集失败')
    const detail = JSON.parse(row.detail!)
    expect(detail.failedDates).toContain('2026-10-24')
    expect(detail.failedTotal).toBe(1)
    expect(detail.unavailableTotal).toBe(0)
  })

  test('4. scheduled：reconcile 有目标日落 scheduled 行；单日 collectDay 抛错 → partial', async () => {
    const collector = stubCollector()
    collector.collectDay = async (d: string) => {
      collector.collectDayDates.push(d)
      if (d === '2026-10-25') throw new Error('boom')
      return 0
    }
    const { repo, jobs, scheduler } = makeScheduler(collector)
    // 堵住最近 7 闭合日之外的全部缺口，使目标集恰为 10-21..10-27（FIXED_NOW 口径）
    seedSuccess(repo, dateSeq('2026-09-13', '2026-10-20'))
    await scheduler.runReconcile()
    const rows = jobs.listJobs(PAGE)
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(row.job_type).toBe('scheduled')
    expect(row.actor).toBe('system')
    expect(row.from_date).toBe('2026-10-21')
    expect(row.to_date).toBe('2026-10-27')
    expect(row.total_days).toBe(7)
    expect(row.succeeded).toBe(6)
    expect(row.failed).toBe(1)
    expect(row.status).toBe('partial')
    expect(row.error).toBe('1 个目标日采集失败')
  })

  test('5. retry 空转：目标集为空 → 不落行', async () => {
    const collector = stubCollector()
    const { repo, jobs, scheduler } = makeScheduler(collector)
    seedSuccess(repo, dateSeq('2026-09-13', '2026-10-27')) // 覆盖全部潜在目标日
    await scheduler.runReconcile({ recomputeRecent: false })
    expect(jobs.countJobs({})).toBe(0)
    // 正向对照：确认 reconcile 真的跑完（而非 insert 前提前抛错造成空表假阴性）
    expect(collector.collectDayDates).toEqual([])
    expect(repo.getState().last_error).toBeNull()
  })

  test('6. bootstrap：runBootstrap 落 bootstrap 行（actor=system，区间=earliest..昨日）', async () => {
    const { jobs, scheduler } = makeScheduler(stubCollector()) // earliest='2026-09-13'
    await scheduler.runBootstrap()
    const rows = jobs.listJobs(PAGE)
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(row.job_type).toBe('bootstrap')
    expect(row.actor).toBe('system')
    expect(row.from_date).toBe('2026-09-13')
    expect(row.to_date).toBe('2026-10-27')
    expect(row.total_days).toBe(45)
    expect(row.status).toBe('success') // stub 全成功且影子校验通过 → complete
    expect(row.error).toBeNull()
    expect(row.finished_at).not.toBeNull()
  })

  test('7. 孤儿行：预置 running 行 → start() 标记 failed（固定文案）', () => {
    const { jobs, scheduler } = makeScheduler(stubCollector())
    // 模拟上个进程中途被杀的残留 running 行
    jobs.insertRunning({
      jobType: 'manual',
      actor: 'admin',
      from: '2026-10-20',
      to: '2026-10-27',
      totalDays: 8,
      startedAt: '2026-10-28T01:00:00.000Z',
    })
    scheduler.start()
    const row = jobs.listJobs(PAGE)[0]
    expect(row.status).toBe('failed')
    expect(row.error).toBe('进程重启中断（自动标记）')
    expect(row.finished_at).not.toBeNull()
    scheduler.stop()
  })

  test('8. 空 bootstrap：actualDays=0（earliest>昨日）→ 不落行', async () => {
    const collector = stubCollector({ earliestRecoverableDate: async () => '2026-10-28' }) // =today → hasRange=false
    const { repo, jobs, scheduler } = makeScheduler(collector)
    await scheduler.runBootstrap()
    expect(jobs.countJobs({})).toBe(0)
    // 正向对照：确认 bootstrap 真的跑完全程且区间为空（而非提前抛错造成空表假阴性）
    expect(repo.getState().actual_backfill_days).toBe(0)
    expect(repo.getState().bootstrap_status).toBe('complete') // 默认 'pending'，只有走完正常分支才为 complete
    expect(collector.collectRangeCalls).toEqual([])
  })

  test('9. jobs 写入抛错不影响任务：throwing jobs stub → rebuild 照常完成、状态表照常', async () => {
    const throwing = {
      insertRunning: () => {
        throw new Error('jobs insert boom')
      },
      finalize: () => {
        throw new Error('jobs finalize boom')
      },
      markOrphansFailed: () => {
        throw new Error('jobs orphans boom')
      },
    }
    const { repo, scheduler } = makeScheduler(stubCollector(), {
      jobs: throwing as unknown as RollupJobsRepo,
    })
    expect(scheduler.triggerRebuild('2026-10-20', '2026-10-27', 'admin').accepted).toBe(true)
    await scheduler.waitIdle()
    const st = repo.getState()
    expect(st.current_job_type).toBeNull()
    expect(st.last_error).toBeNull() // 采集成功，jobs 写失败被隔离
  })

  test('10. bootstrap 断点续跑无缺口（全台账 success）→ success 而非伪 failed（ledger Ruling）', async () => {
    const { repo, jobs, scheduler } = makeScheduler(stubCollector()) // earliest='2026-09-13'
    seedSuccess(repo, dateSeq('2026-09-13', '2026-10-27')) // 区间内无缺口 → missing=[]、本次采集 0 日
    await scheduler.runBootstrap()
    const rows = jobs.listJobs(PAGE)
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(row.status).toBe('success') // 一日未尝试不属 spec §4.2「全日失败或立即抛错」
    expect(row.error).toBeNull()
    expect(row.succeeded).toBe(45) // 区间已覆盖天数，与 total_days 对齐
    expect(row.total_days).toBe(45)
    expect(repo.getState().bootstrap_status).toBe('complete') // 与状态表一致，不矛盾
  })

  test('11. finalize 抛错不影响任务：insert 正常、仅 finalize throw → rebuild 照常完成', async () => {
    const db: DB = openDb(':memory:')
    const repo = new DailyUsageRepo(db)
    const real = new RollupJobsRepo(db)
    // insert 走真仓储（行确实落下），仅 finalize 抛错 → 验证终态写入失败被隔离
    const halfThrowing = {
      insertRunning: (input: Parameters<RollupJobsRepo['insertRunning']>[0]) => real.insertRunning(input),
      finalize: () => {
        throw new Error('jobs finalize boom')
      },
      markOrphansFailed: () => 0,
    }
    const scheduler = new UsageRollupScheduler({
      collector: stubCollector() as unknown as UsageRollupCollector,
      repo,
      jobs: halfThrowing as unknown as RollupJobsRepo,
      tz: TZ,
      now: FIXED_NOW,
      configuredBackfillDays: 'auto',
      live: liveStub,
      validationWindow: 'month',
    })
    expect(scheduler.triggerRebuild('2026-10-20', '2026-10-27', 'admin').accepted).toBe(true)
    await scheduler.waitIdle()
    const st = repo.getState()
    expect(st.current_job_type).toBeNull()
    expect(st.last_error).toBeNull() // 采集成功，finalize 写失败被隔离
    expect(real.listJobs(PAGE)[0].status).toBe('running') // 行已落但终态未写入（不报错、不影响任务）
  })
})
