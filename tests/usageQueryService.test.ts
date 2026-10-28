import { describe, test, expect, vi } from 'vitest'

import { openDb, type DB } from '../src/lib/db'
import { DailyUsageRepo, type DailyUsageFact } from '../src/lib/db/dailyUsage.repo'
import { UsageQueryService } from '../src/lib/services/usageQueryService'
import type { MetricsService, ConsumersPort, SystemsPort } from '../src/lib/metrics/metricsService'
import { dateSeq } from '../src/lib/metrics/usageDates'

const TZ = 'Asia/Shanghai'
// tz 下 today=2026-10-28, yesterday(expectedThrough)=2026-10-27
const FIXED_NOW = () => new Date('2026-10-28T05:00:00Z')
const NOW_ISO = '2026-10-28T02:00:00.000Z'

// consumer→system 映射：c1→10(SysA)、c2→20(SysB)、cx→未知
const CONSUMER_MAP: Record<string, { system_id: number }> = { c1: { system_id: 10 }, c2: { system_id: 20 } }
const SYSTEM_MAP: Record<number, { id: number; name: string }> = { 10: { id: 10, name: 'SysA' }, 20: { id: 20, name: 'SysB' } }

function fact(
  date: string,
  consumer: string,
  model: string,
  v: { input?: number; output?: number; requests?: number; service?: number; first?: number } = {},
): DailyUsageFact {
  return {
    usage_date: date,
    consumer_name: consumer,
    model,
    input_tokens: v.input ?? 0,
    output_tokens: v.output ?? 0,
    request_count: v.requests ?? 0,
    service_duration_ms: v.service ?? 0,
    first_token_duration_ms: v.first ?? 0,
  }
}

/** live（MetricsService）stub：全部 vi.fn，供断言「repo 路径未调用 / live 路径被调用」。 */
function makeLive() {
  const summary = { inputToken: 7, outputToken: 3, requests: 5, avgServiceMs: null, avgFirstTokenMs: null }
  return {
    globalSummary: vi.fn(async (_w: string, _at?: string) => summary),
    globalByModel: vi.fn(async () => [{ model: 'live-m', input: 7, output: 3, requests: 5 }]),
    globalTimeseries: vi.fn(async () => [{ ts: '2026-10-27T00:00:00.000Z', input: 7, output: 3, requests: 5 }]),
    consumerSummary: vi.fn(async () => summary),
    consumerByModel: vi.fn(async () => [{ model: 'live-m', input: 7, output: 3, requests: 5 }]),
    consumerTimeseries: vi.fn(async () => [{ ts: '2026-10-27T00:00:00.000Z', input: 7, output: 3, requests: 5 }]),
    overviewByBusinessSystem: vi.fn(async () => [{ businessSystem: 'LiveSys', total: 9, system_id: 1 }]),
    overviewByBusinessSystemRequests: vi.fn(async () => [{ businessSystem: 'LiveSys', total: 4, system_id: 1 }]),
  }
}

function makeService() {
  const db: DB = openDb(':memory:')
  const repo = new DailyUsageRepo(db)
  const live = makeLive()
  const consumers: ConsumersPort = { getByConsumerName: (n) => CONSUMER_MAP[n] }
  const systems: SystemsPort = { getById: (id) => SYSTEM_MAP[id] }
  const svc = new UsageQueryService({
    repo,
    live: live as unknown as MetricsService,
    consumers,
    systems,
    now: FIXED_NOW,
    tz: TZ,
  })
  return { db, repo, live, svc }
}

/** 物化状态行后局部更新（setState 只 UPDATE id=1，行缺失会静默 0 行）。 */
function setState(repo: DailyUsageRepo, patch: Parameters<DailyUsageRepo['setState']>[0]) {
  repo.getState()
  repo.setState(patch, NOW_ISO)
}

/** 写入若干自然日 success 台账并把 bootstrap 置 complete（data_through 由台账派生）。 */
function seedComplete(repo: DailyUsageRepo, facts: DailyUsageFact[]) {
  const byDate = new Map<string, DailyUsageFact[]>()
  for (const f of facts) {
    const arr = byDate.get(f.usage_date) ?? []
    arr.push(f)
    byDate.set(f.usage_date, arr)
  }
  for (const [d, rows] of byDate) repo.replaceDaily(d, rows, `${d}T23:00:00.000Z`)
  setState(repo, { bootstrap_status: 'complete', last_success_at: NOW_ISO, last_error: null })
}

/** 写入 [from,to] 每个自然日的 success 台账（row_count=0），用于建立足够早的 availableFrom（不改 bootstrap 状态）。 */
function seedSuccessRange(repo: DailyUsageRepo, from: string, to: string) {
  for (const d of dateSeq(from, to)) repo.replaceDaily(d, [], `${d}T23:00:00.000Z`)
}

describe('UsageQueryService — complete 走 repo（live 不被调用）', () => {
  test('globalView 只读 repo，summary 均值=累计时延÷请求数，freshness=fresh', async () => {
    const { repo, live, svc } = makeService()
    seedComplete(repo, [fact('2026-10-27', 'c1', 'm1', { input: 100, output: 50, requests: 10, service: 2000, first: 500 })])
    const view = await svc.globalView('30d', 'day')
    expect(live.globalSummary).not.toHaveBeenCalled()
    expect(live.globalTimeseries).not.toHaveBeenCalled()
    expect(view.summary).toEqual({ inputToken: 100, outputToken: 50, requests: 10, avgServiceMs: 200, avgFirstTokenMs: 50 })
    expect(view.byModel).toEqual([{ model: 'm1', input: 100, output: 50, requests: 10 }])
    expect(view.freshness.status).toBe('fresh')
    expect(view.freshness.dataThrough).toBe('2026-10-27')
    expect(view.freshness.expectedThrough).toBe('2026-10-27')
    expect(view.freshness.availableFrom).toBe('2026-10-27')
    expect(view.freshness.lastSuccessAt).toBe(NOW_ISO)
  })

  test('window=1d/7d/30d 锚定 data_through 取最近 1/7/30 闭合日', async () => {
    const { repo, svc } = makeService()
    const facts: DailyUsageFact[] = [fact('2026-10-15', 'c1', 'm1', { input: 999 })]
    for (const d of ['2026-10-21', '2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25', '2026-10-26', '2026-10-27']) {
      facts.push(fact(d, 'c1', 'm1', { input: 10 }))
    }
    seedComplete(repo, facts)
    expect((await svc.globalView('1d', 'day')).summary.inputToken).toBe(10) // 仅 10-27
    expect((await svc.globalView('7d', 'day')).summary.inputToken).toBe(70) // 10-21..10-27，排除 10-15
    expect((await svc.globalView('30d', 'day')).summary.inputToken).toBe(1069) // 含 10-15(999)+70
  })

  test('timeseries day=最近30闭合日、末桶=through；区间内补零到连续桶', async () => {
    const { repo, svc } = makeService()
    seedSuccessRange(repo, '2026-09-28', '2026-10-27') // availableFrom=09-28，30 日全部已归档
    seedComplete(repo, [fact('2026-10-27', 'c1', 'm1', { input: 100, output: 50, requests: 10 })])
    const view = await svc.globalView('30d', 'day')
    expect(view.timeseries).toHaveLength(30)
    expect(view.timeseries[29]).toEqual({ ts: '2026-10-27T00:00:00.000Z', input: 100, output: 50, requests: 10 })
    expect(view.timeseries[0]).toEqual({ ts: '2026-09-28T00:00:00.000Z', input: 0, output: 0, requests: 0 })
  })

  test('timeseries week=最近12个七日桶（末桶含 through）', async () => {
    const { repo, svc } = makeService()
    seedSuccessRange(repo, '2026-08-05', '2026-10-27') // availableFrom=08-05，12 桶全部已归档
    seedComplete(repo, [fact('2026-10-27', 'c1', 'm1', { input: 100, output: 0, requests: 0 })])
    const view = await svc.globalView('30d', 'week')
    expect(view.timeseries).toHaveLength(12)
    // 末桶=[10-21,10-27]，起点 10-21，含 10-27 的 100
    expect(view.timeseries[11]).toEqual({ ts: '2026-10-21T00:00:00.000Z', input: 100, output: 0, requests: 0 })
    expect(view.timeseries[0]).toEqual({ ts: '2026-08-05T00:00:00.000Z', input: 0, output: 0, requests: 0 })
  })

  test('timeseries month 与 monthSeries 均为最近12自然月', async () => {
    const { repo, svc } = makeService()
    seedSuccessRange(repo, '2025-11-01', '2026-10-27') // availableFrom=2025-11-01，12 月全部已归档
    seedComplete(repo, [
      fact('2026-10-27', 'c1', 'm1', { input: 100, output: 0, requests: 0 }),
      fact('2026-09-30', 'c1', 'm1', { input: 40, output: 0, requests: 0 }),
    ])
    const view = await svc.globalView('30d', 'month')
    expect(view.timeseries).toHaveLength(12)
    expect(view.monthSeries).toHaveLength(12)
    // 末月=2026-10（含 100），倒数第二=2026-09（含 40）
    expect(view.monthSeries[11]).toEqual({ ts: '2026-10-01T00:00:00.000Z', input: 100, output: 0, requests: 0 })
    expect(view.monthSeries[10]).toEqual({ ts: '2026-09-01T00:00:00.000Z', input: 40, output: 0, requests: 0 })
    expect(view.monthSeries[0].ts).toBe('2025-11-01T00:00:00.000Z')
  })

  test('week 多桶各得其所：10-14 落桶[10-14,10-20]、10-27 落末桶[10-21,10-27]', async () => {
    const { repo, svc } = makeService()
    seedSuccessRange(repo, '2026-08-05', '2026-10-27') // availableFrom=08-05，12 桶齐全
    seedComplete(repo, [
      fact('2026-10-27', 'c1', 'm1', { input: 100, output: 0, requests: 0 }),
      fact('2026-10-14', 'c1', 'm1', { input: 40, output: 0, requests: 0 }),
    ])
    const view = await svc.globalView('30d', 'week')
    expect(view.timeseries).toHaveLength(12)
    expect(view.timeseries[11]).toEqual({ ts: '2026-10-21T00:00:00.000Z', input: 100, output: 0, requests: 0 })
    expect(view.timeseries[10]).toEqual({ ts: '2026-10-14T00:00:00.000Z', input: 40, output: 0, requests: 0 })
    expect(view.timeseries[0]).toEqual({ ts: '2026-08-05T00:00:00.000Z', input: 0, output: 0, requests: 0 })
  })

  test('complete 但无任何台账（data_through=null）→ 空视图 + stale，不抛错', async () => {
    const { repo, live, svc } = makeService()
    setState(repo, { bootstrap_status: 'complete', last_success_at: NOW_ISO, last_error: null }) // 无 replaceDaily
    const view = await svc.globalView('30d', 'day')
    expect(live.globalSummary).not.toHaveBeenCalled()
    expect(view.summary).toEqual({ inputToken: 0, outputToken: 0, requests: 0, avgServiceMs: null, avgFirstTokenMs: null })
    expect(view.timeseries).toEqual([])
    expect(view.monthSeries).toEqual([])
    expect(view.freshness.status).toBe('stale')
    expect(view.freshness.dataThrough).toBeNull()
  })
})

describe('UsageQueryService — §12.3 不伪造零值（序列起点夹取 availableFrom）', () => {
  test('day：availableFrom=末桶日 → 只输出已归档日，不补零到 30 点', async () => {
    const { repo, svc } = makeService()
    seedComplete(repo, [fact('2026-10-27', 'c1', 'm1', { input: 100, output: 0, requests: 0 })]) // availableFrom=10-27
    const view = await svc.globalView('30d', 'day')
    expect(view.timeseries).toHaveLength(1)
    expect(view.timeseries[0]).toEqual({ ts: '2026-10-27T00:00:00.000Z', input: 100, output: 0, requests: 0 })
  })

  test('day：availableFrom=through-10 → 夹取为 11 点（非满 30、非退化 1）', async () => {
    const { repo, svc } = makeService()
    seedSuccessRange(repo, '2026-10-17', '2026-10-27') // availableFrom=10-17 = through-10
    seedComplete(repo, [fact('2026-10-27', 'c1', 'm1', { input: 100, output: 0, requests: 0 })])
    const view = await svc.globalView('30d', 'day')
    expect(view.timeseries).toHaveLength(11) // 10-17..10-27
    expect(view.timeseries[0]).toEqual({ ts: '2026-10-17T00:00:00.000Z', input: 0, output: 0, requests: 0 })
    expect(view.timeseries[10]).toEqual({ ts: '2026-10-27T00:00:00.000Z', input: 100, output: 0, requests: 0 })
  })

  test('month：availableFrom=当月 → 只输出 1 个自然月，不补 11 个伪造零月', async () => {
    const { repo, svc } = makeService()
    seedComplete(repo, [fact('2026-10-27', 'c1', 'm1', { input: 100, output: 0, requests: 0 })]) // availableFrom=10-27
    const view = await svc.globalView('30d', 'month')
    expect(view.monthSeries).toHaveLength(1)
    expect(view.monthSeries[0]).toEqual({ ts: '2026-10-01T00:00:00.000Z', input: 100, output: 0, requests: 0 })
  })

  test('week：availableFrom 落末桶内 → 仅末桶（部分桶）输出，整桶早于归档的全跳过', async () => {
    const { repo, svc } = makeService()
    seedSuccessRange(repo, '2026-10-25', '2026-10-27') // availableFrom=10-25
    seedComplete(repo, [fact('2026-10-27', 'c1', 'm1', { input: 100, output: 0, requests: 0 })])
    const view = await svc.globalView('30d', 'week')
    expect(view.timeseries).toHaveLength(1)
    expect(view.timeseries[0]).toEqual({ ts: '2026-10-21T00:00:00.000Z', input: 100, output: 0, requests: 0 })
  })

  test('week：leading 部分桶只累加已归档日（不可恢复日当 0，非伪造整桶）', async () => {
    const { repo, svc } = makeService()
    // availableFrom=10-25：末桶[10-21,10-27] 为部分桶，10-21..10-24 不可恢复→0，10-25/26/27 累加=112
    seedSuccessRange(repo, '2026-10-25', '2026-10-27')
    seedComplete(repo, [
      fact('2026-10-25', 'c1', 'm1', { input: 5, output: 0, requests: 0 }),
      fact('2026-10-26', 'c1', 'm1', { input: 7, output: 0, requests: 0 }),
      fact('2026-10-27', 'c1', 'm1', { input: 100, output: 0, requests: 0 }),
    ])
    const view = await svc.globalView('30d', 'week')
    expect(view.timeseries).toHaveLength(1)
    expect(view.timeseries[0]).toEqual({ ts: '2026-10-21T00:00:00.000Z', input: 112, output: 0, requests: 0 })
  })
})

describe('UsageQueryService — 服务边界校验（granularity/window）', () => {
  test("granularity='hour' 运行时非法 → 抛 unsupported granularity（不落 live NaN 区间）", async () => {
    const { svc } = makeService()
    await expect(svc.globalView('30d', 'hour' as never)).rejects.toThrow(/unsupported granularity/)
  })

  test("window='99999d' 超大 → 抛 window too large（complete 路径经 windowDays 封顶 366）", async () => {
    const { repo, svc } = makeService()
    seedComplete(repo, [fact('2026-10-27', 'c1', 'm1', { input: 1 })])
    await expect(svc.globalView('99999d', 'day')).rejects.toThrow(/window too large/)
  })

  test('window 词形式 day/week/month → 分别取最近 1/7/30 闭合日', async () => {
    const { repo, svc } = makeService()
    seedComplete(repo, [
      fact('2026-10-27', 'c1', 'm1', { input: 10 }),
      fact('2026-10-21', 'c1', 'm1', { input: 999 }),
    ])
    expect((await svc.globalView('day', 'day')).summary.inputToken).toBe(10) // 仅 10-27
    expect((await svc.globalView('week', 'day')).summary.inputToken).toBe(1009) // 10-21..10-27
    expect((await svc.globalView('month', 'day')).summary.inputToken).toBe(1009) // 09-28..10-27
  })
})

describe('UsageQueryService — 非 complete 委托 live', () => {
  test('pending：globalView 调用 live，status=live-bootstrap', async () => {
    const { live, svc } = makeService() // 默认状态 pending
    const view = await svc.globalView('30d', 'day')
    expect(live.globalSummary).toHaveBeenCalledWith('30d')
    expect(live.globalByModel).toHaveBeenCalledWith('30d')
    expect(live.globalTimeseries).toHaveBeenCalled()
    expect(view.summary.inputToken).toBe(7)
    expect(view.freshness.status).toBe('live-bootstrap')
  })

  test('live 路径锚定 now：day 趋势回溯 30d、月序列回溯 365d，区间右端=now', async () => {
    const { live, svc } = makeService()
    await svc.globalView('30d', 'day')
    const nowMs = FIXED_NOW().getTime()
    const end = new Date(nowMs).toISOString()
    const trendStart = new Date(nowMs - 30 * 86_400_000).toISOString()
    const monthStart = new Date(nowMs - 365 * 86_400_000).toISOString()
    expect(live.globalTimeseries).toHaveBeenCalledWith('day', trendStart, end)
    expect(live.globalTimeseries).toHaveBeenCalledWith('day', monthStart, end)
  })

  test('blocked：委托 live 且 status=blocked、透出 lastError', async () => {
    const { repo, live, svc } = makeService()
    setState(repo, { bootstrap_status: 'blocked', last_error: '影子校验未通过' })
    const view = await svc.globalView('30d', 'day')
    expect(live.globalSummary).toHaveBeenCalled()
    expect(view.freshness.status).toBe('blocked')
    expect(view.freshness.lastError).toBe('影子校验未通过')
  })

  test('consumerView 非 complete 走 live.consumer* 方法', async () => {
    const { live, svc } = makeService()
    await svc.consumerView('c1', '7d', 'day')
    expect(live.consumerSummary).toHaveBeenCalledWith('c1', '7d')
    expect(live.consumerByModel).toHaveBeenCalledWith('c1', '7d')
    expect(live.consumerTimeseries).toHaveBeenCalled()
  })
})

describe('UsageQueryService — Review Focus #5：stale 返回已归档数据', () => {
  test('complete 但 data_through 早于昨日 → stale，仍返回归档数字不抛错', async () => {
    const { repo, live, svc } = makeService()
    seedComplete(repo, [fact('2026-10-25', 'c1', 'm1', { input: 77, output: 0, requests: 0 })])
    const view = await svc.globalView('30d', 'day')
    expect(live.globalSummary).not.toHaveBeenCalled()
    expect(view.freshness.status).toBe('stale')
    expect(view.freshness.dataThrough).toBe('2026-10-25')
    expect(view.summary.inputToken).toBe(77) // 已归档数据照常返回
  })
})

describe('UsageQueryService — consumerView 过滤', () => {
  test('complete：consumerView 只统计该 consumer 的事实', async () => {
    const { repo, svc } = makeService()
    seedComplete(repo, [
      fact('2026-10-27', 'c1', 'm1', { input: 100, output: 0, requests: 0 }),
      fact('2026-10-27', 'c2', 'm1', { input: 55, output: 0, requests: 0 }),
    ])
    const view = await svc.consumerView('c1', '30d', 'day')
    expect(view.summary.inputToken).toBe(100)
    expect(view.byModel).toEqual([{ model: 'm1', input: 100, output: 0, requests: 0 }])
  })
})

describe('UsageQueryService — byBusinessSystem', () => {
  test('complete：repo.byConsumer + consumer→system 映射，未知归 system_id=null 名"未知"，降序', async () => {
    const { repo, live, svc } = makeService()
    seedComplete(repo, [
      fact('2026-10-27', 'c1', 'm1', { input: 100, output: 50, requests: 8 }), // SysA token=150 req=8
      fact('2026-10-27', 'c2', 'm1', { input: 10, output: 5, requests: 2 }), // SysB token=15 req=2
      fact('2026-10-27', 'cx', 'm1', { input: 200, output: 0, requests: 3 }), // 未知 token=200 req=3
    ])
    const res = await svc.byBusinessSystem('30d')
    expect(live.overviewByBusinessSystem).not.toHaveBeenCalled()
    expect(res.byBusinessSystem).toEqual([
      { businessSystem: '未知', total: 200, system_id: null },
      { businessSystem: 'SysA', total: 150, system_id: 10 },
      { businessSystem: 'SysB', total: 15, system_id: 20 },
    ])
    expect(res.byBusinessSystemRequests).toEqual([
      { businessSystem: 'SysA', total: 8, system_id: 10 },
      { businessSystem: '未知', total: 3, system_id: null },
      { businessSystem: 'SysB', total: 2, system_id: 20 },
    ])
    expect(res.freshness.status).toBe('fresh')
  })

  test('非 complete：委托 live.overviewByBusinessSystem(Requests)，status=live-bootstrap', async () => {
    const { live, svc } = makeService()
    const res = await svc.byBusinessSystem('30d')
    expect(live.overviewByBusinessSystem).toHaveBeenCalledWith('30d')
    expect(live.overviewByBusinessSystemRequests).toHaveBeenCalledWith('30d')
    expect(res.byBusinessSystem).toEqual([{ businessSystem: 'LiveSys', total: 9, system_id: 1 }])
    expect(res.freshness.status).toBe('live-bootstrap')
  })
})
