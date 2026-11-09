import { describe, test, expect } from 'vitest'

import { openDb, type DB } from '../src/lib/db'
import { DailyUsageRepo, type DailyUsageFact } from '../src/lib/db/dailyUsage.repo'
import { UsageQueryService } from '../src/lib/services/usageQueryService'
import type { ConsumersPort, SystemsPort } from '../src/lib/metrics/metricsService'
import { dateSeq } from '../src/lib/metrics/usageDates'

const TZ = 'Asia/Shanghai'
// tz 下 today=2026-10-28, yesterday(expectedThrough)=2026-10-27
const FIXED_NOW = () => new Date('2026-10-28T05:00:00Z')
const NOW_ISO = '2026-10-28T02:00:00.000Z'

// consumer→system 映射：c1→10(SysA)、c2→20(SysB)、c3→10(SysA，验证同系统多 consumer 归并)、cx→未知
const CONSUMER_MAP: Record<string, { system_id: number }> = {
  c1: { system_id: 10 },
  c2: { system_id: 20 },
  c3: { system_id: 10 },
}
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

function makeService() {
  const db: DB = openDb(':memory:')
  const repo = new DailyUsageRepo(db)
  const consumers: ConsumersPort = { getByConsumerName: (n) => CONSUMER_MAP[n] }
  const systems: SystemsPort = { getById: (id) => SYSTEM_MAP[id] }
  const svc = new UsageQueryService({
    repo,
    consumers,
    systems,
    now: FIXED_NOW,
    tz: TZ,
  })
  return { db, repo, svc }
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

describe('UsageQueryService — complete 走 repo', () => {
  test('globalView 只读 repo，summary 均值=累计时延÷请求数，freshness=fresh', async () => {
    const { repo, svc } = makeService()
    seedComplete(repo, [fact('2026-10-27', 'c1', 'm1', { input: 100, output: 50, requests: 10, service: 2000, first: 500 })])
    const view = await svc.globalView('30d', 'day')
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

  test('timeseries week 跟随窗口：30d → 5 桶（末桶含 through）', async () => {
    const { repo, svc } = makeService()
    seedSuccessRange(repo, '2026-09-28', '2026-10-27') // availableFrom=09-28=窗口起点，5 桶全部已归档
    seedComplete(repo, [fact('2026-10-27', 'c1', 'm1', { input: 100, output: 0, requests: 0 })])
    const view = await svc.globalView('30d', 'week')
    expect(view.timeseries).toHaveLength(5)
    // 末桶=[10-21,10-27]，起点 10-21，含 10-27 的 100；首桶=[09-28,09-29]（窗口起点起切的部分桶）
    expect(view.timeseries[4]).toEqual({ ts: '2026-10-21T00:00:00.000Z', input: 100, output: 0, requests: 0 })
    expect(view.timeseries[0]).toEqual({ ts: '2026-09-28T00:00:00.000Z', input: 0, output: 0, requests: 0 })
  })

  test('timeseries month 跟随窗口（30d → 09/10 两桶）；monthSeries 仍固定 12 自然月', async () => {
    const { repo, svc } = makeService()
    seedSuccessRange(repo, '2025-11-01', '2026-10-27') // availableFrom=2025-11-01，12 月全部已归档
    seedComplete(repo, [
      fact('2026-10-27', 'c1', 'm1', { input: 100, output: 0, requests: 0 }),
      fact('2026-09-30', 'c1', 'm1', { input: 40, output: 0, requests: 0 }),
    ])
    const view = await svc.globalView('30d', 'month')
    // 窗口 [09-28,10-27] → 仅 2026-09（含 40）与 2026-10（含 100）两个部分月桶
    expect(view.timeseries).toHaveLength(2)
    expect(view.timeseries[0]).toEqual({ ts: '2026-09-01T00:00:00.000Z', input: 40, output: 0, requests: 0 })
    expect(view.timeseries[1]).toEqual({ ts: '2026-10-01T00:00:00.000Z', input: 100, output: 0, requests: 0 })
    // 固定 12 自然月视图不受窗口影响：末月=2026-10（含 100），倒数第二=2026-09（含 40）
    expect(view.monthSeries).toHaveLength(12)
    expect(view.monthSeries[11]).toEqual({ ts: '2026-10-01T00:00:00.000Z', input: 100, output: 0, requests: 0 })
    expect(view.monthSeries[10]).toEqual({ ts: '2026-09-01T00:00:00.000Z', input: 40, output: 0, requests: 0 })
    expect(view.monthSeries[0].ts).toBe('2025-11-01T00:00:00.000Z')
  })

  test('week 多桶各得其所：10-14 落桶[10-14,10-20]、10-27 落末桶[10-21,10-27]', async () => {
    const { repo, svc } = makeService()
    seedSuccessRange(repo, '2026-08-05', '2026-10-27') // availableFrom=08-05，早于窗口起点，不夹取
    seedComplete(repo, [
      fact('2026-10-27', 'c1', 'm1', { input: 100, output: 0, requests: 0 }),
      fact('2026-10-14', 'c1', 'm1', { input: 40, output: 0, requests: 0 }),
    ])
    const view = await svc.globalView('30d', 'week')
    expect(view.timeseries).toHaveLength(5)
    expect(view.timeseries[4]).toEqual({ ts: '2026-10-21T00:00:00.000Z', input: 100, output: 0, requests: 0 })
    expect(view.timeseries[3]).toEqual({ ts: '2026-10-14T00:00:00.000Z', input: 40, output: 0, requests: 0 })
    expect(view.timeseries[0]).toEqual({ ts: '2026-09-28T00:00:00.000Z', input: 0, output: 0, requests: 0 })
  })

  test('complete 但无任何台账（data_through=null）→ 空视图 + stale，不抛错', async () => {
    const { repo, svc } = makeService()
    setState(repo, { bootstrap_status: 'complete', last_success_at: NOW_ISO, last_error: null }) // 无 replaceDaily
    const view = await svc.globalView('30d', 'day')
    expect(view.summary).toEqual({ inputToken: 0, outputToken: 0, requests: 0, avgServiceMs: null, avgFirstTokenMs: null })
    expect(view.timeseries).toEqual([])
    expect(view.monthSeries).toEqual([])
    expect(view.freshness.status).toBe('stale')
    expect(view.freshness.dataThrough).toBeNull()
  })
})

describe('UsageQueryService — 趋势跟随窗口（spec 2026-11-03 §4）', () => {
  test('window=90d day → 90 点，首点=from', async () => {
    const { repo, svc } = makeService()
    seedSuccessRange(repo, '2026-07-30', '2026-10-27') // 90 个闭合日全部已归档
    seedComplete(repo, [fact('2026-10-27', 'c1', 'm1', { input: 100 })])
    const view = await svc.globalView('90d', 'day')
    expect(view.timeseries).toHaveLength(90)
    expect(view.timeseries[0]).toEqual({ ts: '2026-07-30T00:00:00.000Z', input: 0, output: 0, requests: 0 })
    expect(view.timeseries[89]).toEqual({ ts: '2026-10-27T00:00:00.000Z', input: 100, output: 0, requests: 0 })
  })

  test('window=10d week → 2 桶：首桶 [10-18,10-20] 部分桶、末桶 [10-21,10-27]', async () => {
    const { repo, svc } = makeService()
    seedSuccessRange(repo, '2026-10-18', '2026-10-27')
    seedComplete(repo, [fact('2026-10-19', 'c1', 'm1', { input: 40 }), fact('2026-10-27', 'c1', 'm1', { input: 100 })])
    const view = await svc.globalView('10d', 'week')
    expect(view.timeseries).toHaveLength(2)
    expect(view.timeseries[0]).toEqual({ ts: '2026-10-18T00:00:00.000Z', input: 40, output: 0, requests: 0 })
    expect(view.timeseries[1]).toEqual({ ts: '2026-10-21T00:00:00.000Z', input: 100, output: 0, requests: 0 })
  })

  test('window=180d month → 6 个自然月桶（2026-05..10，首月=2026-05，from 恰为月初）；monthSeries 仍固定 12 月', async () => {
    const { repo, svc } = makeService()
    // 种子从 2025-11-01 起（非 2026-05-01）：否则 availableFrom=2026-05 会让固定 12 月视图跳过前 6 个月，断言变 6。
    seedSuccessRange(repo, '2025-11-01', '2026-10-27') // availableFrom=2025-11-01，12 月全部已归档；窗口 from=2026-05-01（through-179）
    seedComplete(repo, [fact('2026-09-30', 'c1', 'm1', { input: 40 }), fact('2026-10-27', 'c1', 'm1', { input: 100 })])
    const view = await svc.globalView('180d', 'month')
    expect(view.timeseries).toHaveLength(6)
    expect(view.timeseries[0]).toEqual({ ts: '2026-05-01T00:00:00.000Z', input: 0, output: 0, requests: 0 })
    expect(view.timeseries[4]).toEqual({ ts: '2026-09-01T00:00:00.000Z', input: 40, output: 0, requests: 0 })
    expect(view.timeseries[5]).toEqual({ ts: '2026-10-01T00:00:00.000Z', input: 100, output: 0, requests: 0 })
    expect(view.monthSeries).toHaveLength(12) // 固定 12 自然月视图不受窗口影响
    // spec §7 示例：同窗口下 week 粒度 → ceil(180/7)=26 桶
    expect((await svc.globalView('180d', 'week')).timeseries).toHaveLength(26)
  })

  test('month 首月只累加窗口内已归档日（availableFrom 早于 from 且 from 非月初，口径自洽）', async () => {
    const { repo, svc } = makeService()
    seedSuccessRange(repo, '2026-08-01', '2026-10-27') // availableFrom=08-01，早于窗口起点
    seedComplete(repo, [
      fact('2026-09-05', 'c1', 'm1', { input: 999 }), // 09 月内但早于 from=09-13，不得计入首月桶
      fact('2026-09-20', 'c1', 'm1', { input: 30 }),
      fact('2026-10-05', 'c1', 'm1', { input: 8 }),
    ])
    const view = await svc.globalView('45d', 'month')
    expect(view.timeseries).toHaveLength(2)
    expect(view.timeseries[0]).toEqual({ ts: '2026-09-01T00:00:00.000Z', input: 30, output: 0, requests: 0 })
    expect(view.timeseries[1]).toEqual({ ts: '2026-10-01T00:00:00.000Z', input: 8, output: 0, requests: 0 })
    // 趋势桶求和 == 窗口 summary 合计（38），口径自洽
    expect(view.timeseries.reduce((s, p) => s + p.input, 0)).toBe(view.summary.inputToken)
    expect(view.summary.inputToken).toBe(38)
  })

  test('window=45d month → 2 桶（09/10 均部分月）', async () => {
    const { repo, svc } = makeService()
    seedSuccessRange(repo, '2026-09-13', '2026-10-27') // from=09-13
    seedComplete(repo, [fact('2026-09-20', 'c1', 'm1', { input: 30 }), fact('2026-10-05', 'c1', 'm1', { input: 8 })])
    const view = await svc.globalView('45d', 'month')
    expect(view.timeseries).toHaveLength(2)
    expect(view.timeseries[0]).toEqual({ ts: '2026-09-01T00:00:00.000Z', input: 30, output: 0, requests: 0 })
    expect(view.timeseries[1]).toEqual({ ts: '2026-10-01T00:00:00.000Z', input: 8, output: 0, requests: 0 })
  })

  test('window=1d 三粒度均 1 点/1 桶', async () => {
    const { repo, svc } = makeService()
    seedComplete(repo, [fact('2026-10-27', 'c1', 'm1', { input: 7 })])
    expect((await svc.globalView('1d', 'day')).timeseries).toEqual([
      { ts: '2026-10-27T00:00:00.000Z', input: 7, output: 0, requests: 0 },
    ])
    expect((await svc.globalView('1d', 'week')).timeseries).toHaveLength(1)
    expect((await svc.globalView('1d', 'month')).timeseries).toHaveLength(1)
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
    // 趋势（month 粒度，窗口 30d）：09 月整月早于 availableFrom 所在月 → 跳过，仅 10 月部分桶
    expect(view.timeseries).toHaveLength(1)
    expect(view.timeseries[0]).toEqual({ ts: '2026-10-01T00:00:00.000Z', input: 100, output: 0, requests: 0 })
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
  test("granularity='hour' 运行时非法 → 抛 unsupported granularity（触达任何数据源前拦截）", async () => {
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

describe('UsageQueryService — 未 complete 只读归档（读写分离 spec §4.1）', () => {
  test('pending：globalView 返回已归档部分数据 + status=backfilling（只读 repo，不触 live）', async () => {
    const { repo, svc } = makeService() // 默认状态 pending
    repo.replaceDaily('2026-10-20', [fact('2026-10-20', 'c1', 'm1', { input: 42, output: 0, requests: 0 })], '2026-10-20T23:00:00.000Z')
    const view = await svc.globalView('30d', 'day')
    expect(view.freshness.status).toBe('backfilling')
    expect(view.summary.inputToken).toBe(42) // 来自 repo.sumWindow 的已归档部分数据
    expect(view.freshness.dataThrough).toBe('2026-10-20')
    expect(view.freshness.expectedThrough).toBe('2026-10-27')
  })

  test('blocked：status=blocked 透传 last_error，仍返回归档数据', async () => {
    const { repo, svc } = makeService()
    repo.replaceDaily('2026-10-26', [fact('2026-10-26', 'c1', 'm1', { input: 9 })], '2026-10-26T23:00:00.000Z')
    setState(repo, { bootstrap_status: 'blocked', last_error: '影子校验未通过' })
    const view = await svc.globalView('30d', 'day')
    expect(view.freshness.status).toBe('blocked')
    expect(view.freshness.lastError).toBe('影子校验未通过')
    expect(view.summary.inputToken).toBe(9) // 已归档数据照常返回
  })

  test('dataThrough=null：pending 期返回空 summary/空序列，不伪造零值', async () => {
    const { svc } = makeService() // 默认 pending，无任何台账
    const view = await svc.globalView('30d', 'day')
    expect(view.freshness.status).toBe('backfilling')
    expect(view.freshness.dataThrough).toBeNull()
    expect(view.summary).toEqual({ inputToken: 0, outputToken: 0, requests: 0, avgServiceMs: null, avgFirstTokenMs: null })
    expect(view.timeseries).toEqual([])
    expect(view.monthSeries).toEqual([])
  })

  test('pending：consumerView 同样只读归档并按 consumer 过滤', async () => {
    const { repo, svc } = makeService()
    repo.replaceDaily(
      '2026-10-20',
      [fact('2026-10-20', 'c1', 'm1', { input: 42, output: 0, requests: 0 }), fact('2026-10-20', 'c2', 'm1', { input: 55, output: 0, requests: 0 })],
      '2026-10-20T23:00:00.000Z',
    )
    const view = await svc.consumerView('c1', '30d', 'day')
    expect(view.summary.inputToken).toBe(42) // c2 的 55 不计入
    expect(view.freshness.status).toBe('backfilling')
  })
})

describe('UsageQueryService — Review Focus #5：stale 返回已归档数据', () => {
  test('complete 但 data_through 早于昨日 → stale，仍返回归档数字不抛错', async () => {
    const { repo, svc } = makeService()
    seedComplete(repo, [fact('2026-10-25', 'c1', 'm1', { input: 77, output: 0, requests: 0 })])
    const view = await svc.globalView('30d', 'day')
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
    const { repo, svc } = makeService()
    seedComplete(repo, [
      fact('2026-10-27', 'c1', 'm1', { input: 100, output: 50, requests: 8 }), // SysA token=150 req=8
      fact('2026-10-27', 'c2', 'm1', { input: 10, output: 5, requests: 2 }), // SysB token=15 req=2
      fact('2026-10-27', 'cx', 'm1', { input: 200, output: 0, requests: 3 }), // 未知 token=200 req=3
    ])
    const res = await svc.byBusinessSystem('30d')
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

  test('pending：through=null → 空数组 + status=backfilling，不伪造', async () => {
    const { svc } = makeService()
    const res = await svc.byBusinessSystem('30d')
    expect(res.byBusinessSystem).toEqual([])
    expect(res.byBusinessSystemRequests).toEqual([])
    expect(res.freshness.status).toBe('backfilling')
  })

  test('pending：已归档数据照常按系统聚合（status=backfilling）', async () => {
    const { repo, svc } = makeService()
    repo.replaceDaily('2026-10-20', [fact('2026-10-20', 'c1', 'm1', { input: 30, output: 0, requests: 4 })], '2026-10-20T23:00:00.000Z')
    const res = await svc.byBusinessSystem('30d')
    expect(res.byBusinessSystem).toEqual([{ businessSystem: 'SysA', total: 30, system_id: 10 }])
    expect(res.byBusinessSystemRequests).toEqual([{ businessSystem: 'SysA', total: 4, system_id: 10 }])
    expect(res.freshness.status).toBe('backfilling')
  })
})

describe('UsageQueryService — globalSystemTrend（各系统趋势）', () => {
  test('day：每个已建档系统一条序列、未知桶排除、按窗口 Token 总量降序，分桶与整体趋势同口径', async () => {
    const { repo, svc } = makeService()
    seedSuccessRange(repo, '2026-09-28', '2026-10-27') // 30 日全部已归档
    seedComplete(repo, [
      fact('2026-10-26', 'c1', 'm1', { input: 100, output: 50, requests: 8 }),
      fact('2026-10-27', 'c1', 'm1', { input: 10, output: 0, requests: 1 }),
      fact('2026-10-27', 'c2', 'm1', { input: 500, output: 0, requests: 5 }),
      fact('2026-10-27', 'cx', 'm1', { input: 999, output: 0, requests: 9 }), // 未知桶 → 不输出
    ])
    const res = await svc.globalSystemTrend('30d', 'day')
    expect(res.systems.map((s) => s.name)).toEqual(['SysB', 'SysA']) // SysB 500 > SysA 160
    expect(res.systems[0].systemId).toBe(20)
    const sysA = res.systems[1]
    expect(sysA.systemId).toBe(10)
    expect(sysA.series).toHaveLength(30)
    expect(sysA.series[0]).toEqual({ ts: '2026-09-28T00:00:00.000Z', input: 0, output: 0, requests: 0 })
    expect(sysA.series[28]).toEqual({ ts: '2026-10-26T00:00:00.000Z', input: 100, output: 50, requests: 8 })
    expect(sysA.series[29]).toEqual({ ts: '2026-10-27T00:00:00.000Z', input: 10, output: 0, requests: 1 })
    expect(res.freshness.status).toBe('fresh')
  })

  test('同系统多 consumer 归并为一条序列（同一 system_id）', async () => {
    const { repo, svc } = makeService()
    seedComplete(repo, [
      fact('2026-10-26', 'c1', 'm1', { input: 100, output: 0, requests: 3 }),
      fact('2026-10-27', 'c3', 'm1', { input: 40, output: 0, requests: 2 }),
    ])
    const res = await svc.globalSystemTrend('30d', 'day')
    expect(res.systems).toHaveLength(1)
    expect(res.systems[0].systemId).toBe(10)
    // availableFrom=10-26 → 仅归档日序列（不伪造归档前零值）；两 consumer 事实已归并到同一序列
    expect(res.systems[0].series).toEqual([
      { ts: '2026-10-26T00:00:00.000Z', input: 100, output: 0, requests: 3 },
      { ts: '2026-10-27T00:00:00.000Z', input: 40, output: 0, requests: 2 },
    ])
  })

  test('week/month：分桶与整体趋势同规则，序列求和=窗口内该系统合计（口径自洽）', async () => {
    const { repo, svc } = makeService()
    seedSuccessRange(repo, '2026-09-28', '2026-10-27')
    seedComplete(repo, [
      fact('2026-10-14', 'c1', 'm1', { input: 40, output: 0, requests: 4 }),
      fact('2026-10-27', 'c1', 'm1', { input: 100, output: 0, requests: 10 }),
    ])
    const week = await svc.globalSystemTrend('30d', 'week')
    expect(week.systems[0].series).toHaveLength(5) // 与整体趋势同：30d → 5 桶
    expect(week.systems[0].series[3]).toEqual({ ts: '2026-10-14T00:00:00.000Z', input: 40, output: 0, requests: 4 })
    expect(week.systems[0].series[4]).toEqual({ ts: '2026-10-21T00:00:00.000Z', input: 100, output: 0, requests: 10 })
    const month = await svc.globalSystemTrend('30d', 'month')
    expect(month.systems[0].series).toEqual([
      { ts: '2026-09-01T00:00:00.000Z', input: 0, output: 0, requests: 0 },
      { ts: '2026-10-01T00:00:00.000Z', input: 140, output: 0, requests: 14 },
    ])
    // 口径自洁：各粒度序列求和一致
    const sum = (pts: { input: number }[]) => pts.reduce((s, p) => s + p.input, 0)
    expect(sum(week.systems[0].series)).toBe(140)
    expect(sum(month.systems[0].series)).toBe(140)
  })

  test('窗口起点夹取：仅窗口内有用量的系统才出现，窗口外用量不计入也不伪造', async () => {
    const { repo, svc } = makeService()
    // 归档区 [10-20, 10-27]；c1 仅在窗口外（10-20，7d 窗口 from=10-21）有用量 → 不出现；c2 在 10-26 有 → 出现
    seedSuccessRange(repo, '2026-10-20', '2026-10-27')
    seedComplete(repo, [
      fact('2026-10-20', 'c1', 'm1', { input: 999, output: 0, requests: 0 }),
      fact('2026-10-26', 'c2', 'm1', { input: 7, output: 0, requests: 1 }),
    ])
    const res = await svc.globalSystemTrend('7d', 'day')
    expect(res.systems).toHaveLength(1)
    expect(res.systems[0]).toMatchObject({ systemId: 20, name: 'SysB' })
    expect(res.systems[0].series).toEqual([
      { ts: '2026-10-21T00:00:00.000Z', input: 0, output: 0, requests: 0 },
      { ts: '2026-10-22T00:00:00.000Z', input: 0, output: 0, requests: 0 },
      { ts: '2026-10-23T00:00:00.000Z', input: 0, output: 0, requests: 0 },
      { ts: '2026-10-24T00:00:00.000Z', input: 0, output: 0, requests: 0 },
      { ts: '2026-10-25T00:00:00.000Z', input: 0, output: 0, requests: 0 },
      { ts: '2026-10-26T00:00:00.000Z', input: 7, output: 0, requests: 1 },
      { ts: '2026-10-27T00:00:00.000Z', input: 0, output: 0, requests: 0 },
    ])
  })

  test('through=null → systems=[] + status=backfilling，不伪造', async () => {
    const { svc } = makeService()
    const res = await svc.globalSystemTrend('30d', 'day')
    expect(res.systems).toEqual([])
    expect(res.freshness.status).toBe('backfilling')
    expect(res.freshness.dataThrough).toBeNull()
  })

  test("granularity='hour' 运行时非法 → 抛 unsupported granularity（触达任何数据源前拦截）", async () => {
    const { svc } = makeService()
    await expect(svc.globalSystemTrend('30d', 'hour' as never)).rejects.toThrow(/unsupported granularity/)
  })
})
