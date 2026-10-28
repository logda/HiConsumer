import { describe, test, expect } from 'vitest'
import { openDb, type DB } from '../src/lib/db'
import { DailyUsageRepo } from '../src/lib/db/dailyUsage.repo'
import {
  buildRollupExpr,
  UsageRollupCollector,
  ROLLUP_TOLERANCE,
  type RetentionProbe,
  type CollectorDeps,
} from '../src/lib/metrics/usageRollupCollector'
import { M_INPUT, M_OUTPUT, M_COUNT, M_SERVICE, M_FIRST } from '../src/lib/metrics/metricsService'

/** 按 promql 中出现的指标名回放；值为函数则调用（用于制造 reject）。 */
function fakeProm(byMetric: Record<string, unknown>) {
  const arr: { promql: string; time?: string }[] = []
  return {
    calls: arr,
    query: async (promql: string, time?: string) => {
      arr.push({ promql, time })
      for (const [metric, data] of Object.entries(byMetric)) {
        if (promql.includes(metric)) {
          if (typeof data === 'function') return (data as () => unknown)() as never
          return data as never
        }
      }
      return { resultType: 'vector', result: [] } as never
    },
    queryRange: async (promql: string, start: string, end: string, step: string) => {
      arr.push({ promql, time: `${start}..${end}@${step}` })
      for (const [metric, data] of Object.entries(byMetric)) {
        if (promql.includes(metric)) {
          if (typeof data === 'function') return (data as () => unknown)() as never
          return data as never
        }
      }
      return { resultType: 'matrix', result: [] } as never
    },
  }
}

/** 单序列 vector 结果（即时查询）。 */
function vec(series: { c: string; m: string; v: string }[]) {
  return {
    resultType: 'vector',
    result: series.map((s) => ({ metric: { ai_consumer: s.c, ai_model: s.m }, value: [1790000000, s.v] })),
  }
}

const TZ = 'Asia/Shanghai'
const FIXED_NOW = () => new Date('2026-10-28T05:00:00Z') // tz 下为 2026-10-28 13:00

function makeCollector(prom: unknown, over: Partial<CollectorDeps> = {}): { db: DB; repo: DailyUsageRepo; collector: UsageRollupCollector } {
  const db = openDb(':memory:')
  const repo = new DailyUsageRepo(db)
  const probe: RetentionProbe = { probe: async () => null }
  const collector = new UsageRollupCollector({
    prom: prom as CollectorDeps['prom'],
    repo,
    probe,
    tz: TZ,
    configuredBackfillDays: 'auto',
    configuredRetentionDays: 45,
    now: FIXED_NOW,
    ...over,
  })
  return { db, repo, collector }
}

describe('UsageRollupCollector', () => {
  test('buildRollupExpr 生成按 ai_consumer/ai_model 分组的 increase[1d]', () => {
    expect(buildRollupExpr(M_INPUT)).toBe(
      'sum by (ai_consumer, ai_model) (increase(route_upstream_model_consumer_metric_input_token[1d]))',
    )
  })

  test('ROLLUP_TOLERANCE 常量导出', () => {
    expect(ROLLUP_TOLERANCE).toEqual({ abs: 1, rel: 0.01 })
  })

  test('collectDay 合并 5 指标、缺失组合补 0、空白归一为未知，台账 success', async () => {
    const prom = fakeProm({
      [M_INPUT]: vec([
        { c: 'c1', m: 'm1', v: '100' },
        { c: '', m: 'm2', v: '50' },
      ]),
      [M_OUTPUT]: vec([{ c: 'c1', m: 'm1', v: '40' }]),
      [M_COUNT]: vec([{ c: 'c1', m: 'm1', v: '10' }]),
      [M_SERVICE]: vec([{ c: 'c1', m: 'm1', v: '2000' }]),
      [M_FIRST]: vec([{ c: 'c1', m: 'm1', v: '500' }]),
    })
    const { db, repo, collector } = makeCollector(prom)
    const n = await collector.collectDay('2026-10-27')
    expect(n).toBe(2)
    const rows = db
      .prepare(
        `SELECT consumer_name, model, input_tokens, output_tokens, request_count, service_duration_ms, first_token_duration_ms
         FROM daily_usage_rollups WHERE usage_date=? ORDER BY consumer_name, model`,
      )
      .all('2026-10-27') as Record<string, string | number>[]
    expect(rows).toEqual([
      { consumer_name: 'c1', model: 'm1', input_tokens: 100, output_tokens: 40, request_count: 10, service_duration_ms: 2000, first_token_duration_ms: 500 },
      { consumer_name: '未知', model: 'm2', input_tokens: 50, output_tokens: 0, request_count: 0, service_duration_ms: 0, first_token_duration_ms: 0 },
    ])
    const run = repo.getRun('2026-10-27')!
    expect(run.status).toBe('success')
    expect(run.row_count).toBe(2)
  })

  test('collectDay 即时查询使用次日零点作为求值时刻', async () => {
    const prom = fakeProm({})
    const { collector } = makeCollector(prom)
    await collector.collectDay('2026-10-27')
    // 5 指标各一次即时查询，time = 2026-10-28 在 tz 的零点对应 UTC 时刻（Asia/Shanghai=UTC+8 → 2026-10-27T16:00:00.000Z）
    expect(prom.calls.length).toBe(5)
    expect(prom.calls[0].time).toBe('2026-10-27T16:00:00.000Z')
  })

  test('Review Focus #1：collectDay 无序列 → 零数据日 success row_count=0，不抛错', async () => {
    const prom = fakeProm({}) // 全部返回空 vector
    const { repo, collector } = makeCollector(prom)
    const n = await collector.collectDay('2026-10-27')
    expect(n).toBe(0)
    const run = repo.getRun('2026-10-27')!
    expect(run.status).toBe('success')
    expect(run.row_count).toBe(0)
  })

  test('collectDay 单项查询 reject → markRunFailed(failed)，不写半日事实，rethrow', async () => {
    const prom = fakeProm({
      [M_INPUT]: vec([{ c: 'c1', m: 'm1', v: '100' }]),
      [M_OUTPUT]: () => {
        throw new Error('boom')
      },
    })
    const { repo, collector } = makeCollector(prom)
    await expect(collector.collectDay('2026-10-27')).rejects.toThrow()
    const run = repo.getRun('2026-10-27')!
    expect(run.status).toBe('failed')
    expect(run.last_error).toContain('boom')
    // 未写任何事实
    expect(repo.sumWindow('2026-10-27', '2026-10-27')).toEqual({ input: 0, output: 0, requests: 0, serviceMs: 0, firstMs: 0 })
  })

  test('resolveRetention：探测优先', async () => {
    const prom = fakeProm({})
    const probe: RetentionProbe = { probe: async () => 90 }
    const { collector } = makeCollector(prom, { probe })
    expect(await collector.resolveRetention()).toEqual({ days: 90, mode: 'detected' })
  })

  test('resolveRetention：探测 null → 回退配置', async () => {
    const prom = fakeProm({})
    const probe: RetentionProbe = { probe: async () => null }
    const { collector } = makeCollector(prom, { probe, configuredRetentionDays: 45 })
    expect(await collector.resolveRetention()).toEqual({ days: 45, mode: 'configured' })
  })

  test('resolveRetention：探测 reject → 回退配置（不因探测失败阻断）', async () => {
    const prom = fakeProm({})
    const probe: RetentionProbe = {
      probe: async () => {
        throw new Error('runtimeinfo 500')
      },
    }
    const { collector } = makeCollector(prom, { probe, configuredRetentionDays: 30 })
    expect(await collector.resolveRetention()).toEqual({ days: 30, mode: 'configured' })
  })

  test('resolveRetention：探测与配置皆无 → 抛错', async () => {
    const prom = fakeProm({})
    const probe: RetentionProbe = { probe: async () => null }
    const { collector } = makeCollector(prom, { probe, configuredRetentionDays: undefined })
    await expect(collector.resolveRetention()).rejects.toThrow(/保留期/)
  })

  test('earliestRecoverableDate = 今日(tz,不含) - retention 天数', async () => {
    const prom = fakeProm({})
    const probe: RetentionProbe = { probe: async () => 45 }
    const { collector } = makeCollector(prom, { probe })
    // today(tz)=2026-10-28, -45d → 2026-09-13
    expect(await collector.earliestRecoverableDate()).toBe('2026-09-13')
  })

  test('collectRange 分块采集 matrix，桶结束回标为 usage_date，逐日 replaceDaily', async () => {
    // bucketEnd(usageDate) = 该 usageDate 桶结束时刻 = 次日 tz 零点（Asia/Shanghai=UTC+8 → usageDate T16:00Z）。
    const bucketEnd = (usageDate: string) => Math.floor(new Date(`${usageDate}T16:00:00.000Z`).getTime() / 1000)
    const matrix = (vals: [string, string][]) => ({
      resultType: 'matrix',
      result: [{ metric: { ai_consumer: 'c1', ai_model: 'm1' }, values: vals.map(([d, v]) => [bucketEnd(d), v] as [number, string]) }],
    })
    const prom = fakeProm({
      // usage_date 10-26 input=10/count=1；usage_date 10-27 input=20/count=2
      [M_INPUT]: matrix([
        ['2026-10-26', '10'],
        ['2026-10-27', '20'],
      ]),
      [M_COUNT]: matrix([
        ['2026-10-26', '1'],
        ['2026-10-27', '2'],
      ]),
    })
    const { repo, collector } = makeCollector(prom)
    const res = await collector.collectRange('2026-10-26', '2026-10-27')
    expect(res.succeeded).toBe(2)
    expect(res.failed).toBe(0)
    expect(res.unavailable).toBe(0)
    expect(repo.getRun('2026-10-26')!.status).toBe('success')
    expect(repo.getRun('2026-10-27')!.status).toBe('success')
    // 10-26 input=10, 10-27 input=20
    expect(repo.sumWindow('2026-10-26', '2026-10-26').input).toBe(10)
    expect(repo.sumWindow('2026-10-27', '2026-10-27').input).toBe(20)
  })

  test('collectRange 早于可恢复边界的日期 → source_unavailable，不查询', async () => {
    const prom = fakeProm({})
    const probe: RetentionProbe = { probe: async () => 2 }
    const { repo, collector } = makeCollector(prom, { probe })
    // today=2026-10-28, retention=2 → earliest=2026-10-26；请求 10-24..10-27
    const res = await collector.collectRange('2026-10-24', '2026-10-27')
    expect(res.unavailable).toBe(2) // 10-24, 10-25
    expect(res.succeeded).toBe(2) // 10-26, 10-27（空数据零数据日）
    expect(repo.getRun('2026-10-24')!.status).toBe('source_unavailable')
    expect(repo.getRun('2026-10-25')!.status).toBe('source_unavailable')
    expect(repo.getRun('2026-10-26')!.status).toBe('success')
  })

  test('collectRange onProgress 回调总天数', async () => {
    const prom = fakeProm({})
    const { collector } = makeCollector(prom)
    const seen: [number, number][] = []
    await collector.collectRange('2026-10-25', '2026-10-27', (done, total) => seen.push([done, total]))
    expect(seen[seen.length - 1]).toEqual([3, 3])
  })
})

// 影子校验：now=2026-10-28(tz)，window='day' → 最近闭合日区间=[2026-10-27,2026-10-27]。
// live 端口须收到与闭合日区间对齐的求值时刻 atIso（今日 tz 零点），否则 live 覆盖到今日部分数据、系统性超差。
function liveOf(v: {
  inputToken: number
  outputToken: number
  requests: number
  avgServiceMs: number | null
  avgFirstTokenMs: number | null
}) {
  const seen: { window: string; atIso?: string }[] = []
  return {
    seen,
    globalSummary: async (w: string, atIso?: string) => {
      seen.push({ window: w, atIso })
      return v
    },
  }
}

describe('UsageRollupCollector — 影子校验', () => {
  // 在 2026-10-27 播一条单日事实（单 consumer/model），总量即各字段值。
  function seedDay(repo: DailyUsageRepo, f: { input: number; output: number; requests: number; service: number; first: number }) {
    repo.replaceDaily(
      '2026-10-27',
      [
        {
          usage_date: '2026-10-27',
          consumer_name: 'c1',
          model: 'm1',
          input_tokens: f.input,
          output_tokens: f.output,
          request_count: f.requests,
          service_duration_ms: f.service,
          first_token_duration_ms: f.first,
        },
      ],
      '2026-10-28T02:00:00.000Z',
    )
  }

  test('完全一致 → ok=true，每项 pass=true', async () => {
    const prom = fakeProm({})
    const { repo, collector } = makeCollector(prom)
    seedDay(repo, { input: 100, output: 50, requests: 10, service: 2000, first: 500 })
    const res = await collector.validateAgainstLive(
      liveOf({ inputToken: 100, outputToken: 50, requests: 10, avgServiceMs: 200, avgFirstTokenMs: 50 }),
      'day',
    )
    expect(res.ok).toBe(true)
    expect(res.window).toBe('day')
    expect(res.deltas.every((d) => d.pass)).toBe(true)
    expect(res.deltas.map((d) => d.metric)).toEqual(['input', 'output', 'requests', 'serviceMs', 'firstMs'])
  })

  test('绝对差 0.5（≤1）→ pass=true', async () => {
    const prom = fakeProm({})
    const { repo, collector } = makeCollector(prom)
    seedDay(repo, { input: 100, output: 50, requests: 10, service: 2000, first: 500 })
    const res = await collector.validateAgainstLive(
      liveOf({ inputToken: 100.5, outputToken: 50, requests: 10, avgServiceMs: 200, avgFirstTokenMs: 50 }),
      'day',
    )
    const input = res.deltas.find((d) => d.metric === 'input')!
    expect(input.absDiff).toBeCloseTo(0.5)
    expect(input.pass).toBe(true)
    expect(res.ok).toBe(true)
  })

  test('相对差 0.5%（≤1%，且绝对差>1）→ pass=true', async () => {
    const prom = fakeProm({})
    const { repo, collector } = makeCollector(prom)
    seedDay(repo, { input: 1000, output: 0, requests: 1000, service: 0, first: 0 })
    const res = await collector.validateAgainstLive(
      liveOf({ inputToken: 1000, outputToken: 0, requests: 1005, avgServiceMs: 0, avgFirstTokenMs: 0 }),
      'day',
    )
    const req = res.deltas.find((d) => d.metric === 'requests')!
    expect(req.absDiff).toBeCloseTo(5) // 绝对差 >1
    expect(req.relDiff).toBeCloseTo(5 / 1005) // 约 0.4975%
    expect(req.pass).toBe(true)
    expect(res.ok).toBe(true)
  })

  test('绝对差 3 且相对差约 2.9%（均超容差）→ 该项 pass=false，ok=false', async () => {
    const prom = fakeProm({})
    const { repo, collector } = makeCollector(prom)
    seedDay(repo, { input: 100, output: 50, requests: 100, service: 0, first: 0 })
    const res = await collector.validateAgainstLive(
      liveOf({ inputToken: 100, outputToken: 50, requests: 103, avgServiceMs: 0, avgFirstTokenMs: 0 }),
      'day',
    )
    const req = res.deltas.find((d) => d.metric === 'requests')!
    expect(req.absDiff).toBeCloseTo(3) // 绝对差 >1
    expect(req.relDiff).toBeCloseTo(3 / 103) // 约 2.91% >1%
    expect(req.pass).toBe(false)
    expect(res.ok).toBe(false)
  })

  test('live 求值时刻对齐今日 tz 零点（2026-10-28 → 2026-10-27T16:00:00.000Z），区间与闭合日一致', async () => {
    const prom = fakeProm({})
    const { repo, collector } = makeCollector(prom)
    seedDay(repo, { input: 100, output: 50, requests: 10, service: 2000, first: 500 })
    const live = liveOf({ inputToken: 100, outputToken: 50, requests: 10, avgServiceMs: 200, avgFirstTokenMs: 50 })
    await collector.validateAgainstLive(live, 'day')
    expect(live.seen.length).toBe(1)
    expect(live.seen[0].window).toBe('day')
    // 今日(tz)=2026-10-28 的零点对应 UTC 时刻（Asia/Shanghai=UTC+8 → 2026-10-27T16:00:00.000Z）
    expect(live.seen[0].atIso).toBe('2026-10-27T16:00:00.000Z')
  })

  test('windowDays 拒绝无法识别/非法窗口 → 抛错', async () => {
    const prom = fakeProm({})
    const { repo, collector } = makeCollector(prom)
    seedDay(repo, { input: 0, output: 0, requests: 0, service: 0, first: 0 })
    const live = liveOf({ inputToken: 0, outputToken: 0, requests: 0, avgServiceMs: null, avgFirstTokenMs: null })
    await expect(collector.validateAgainstLive(live, 'bogus')).rejects.toThrow(/unsupported validation window/)
    // 原型链键（如 'constructor'）不得被当作窗口词命中
    await expect(collector.validateAgainstLive(live, 'constructor')).rejects.toThrow(/unsupported validation window/)
    // 0d 非法
    await expect(collector.validateAgainstLive(live, '0d')).rejects.toThrow(/unsupported validation window/)
  })

  test('请求数为 0 时均值两侧均 null → 视为一致 pass=true', async () => {
    const prom = fakeProm({})
    const { repo, collector } = makeCollector(prom)
    seedDay(repo, { input: 0, output: 0, requests: 0, service: 0, first: 0 })
    const res = await collector.validateAgainstLive(
      liveOf({ inputToken: 0, outputToken: 0, requests: 0, avgServiceMs: null, avgFirstTokenMs: null }),
      'day',
    )
    expect(res.ok).toBe(true)
    expect(res.deltas.find((d) => d.metric === 'serviceMs')!.pass).toBe(true)
  })
})
