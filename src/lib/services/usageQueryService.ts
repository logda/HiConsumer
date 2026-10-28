/**
 * 看板读取服务：稳态只读 SQLite 日汇总（DailyUsageRepo），bootstrap 未 complete 时回退实时 Prometheus。
 *
 * 事实源边界（spec §5.3/§12.1）：
 *  - `bootstrap_status==='complete'` → 读日汇总，绝不访问 Prometheus；所有窗口锚定同一 `data_through`（§11.1）。
 *  - 否则（pending/running/blocked）→ 委托 MetricsService 走实时查询，响应标记 `live-bootstrap`（blocked 时标 `blocked`）。
 *  - 采集落后（`data_through` 早于昨日）时仍返回已归档事实、HTTP 200，仅令 `freshness.status='stale'`（§11.4），
 *    不把上游故障升级为整页错误；SQLite 自身异常照旧冒泡由 route 转 500。
 *
 * consumer→system 归并复用 metricsService 导出的纯函数 `aggregateBySystem`（R1），保持单一聚合口径。
 */
import type { DailyUsageRepo, RollupState, UsageTotals } from '../db/dailyUsage.repo'
import {
  aggregateBySystem,
  type MetricsService,
  type ConsumersPort,
  type SystemsPort,
  type UsageSummary,
  type SystemUsageRow,
} from '../metrics/metricsService'
import { addDays, zonedDateOf, dateSeq, windowDays, maxDateStr, DAY_MS } from '../metrics/usageDates'

/** 趋势粒度（无 hour，spec §11.2）。 */
export type Granularity = 'day' | 'week' | 'month'

export interface TsPoint {
  ts: string
  input: number
  output: number
  requests: number
}
export interface ByModel {
  model: string
  input: number
  output: number
  requests: number
}

/** 数据新鲜度：驱动看板「数据截至 / 回填中 / 已阻断」状态卡。 */
export interface Freshness {
  status: 'fresh' | 'stale' | 'live-bootstrap' | 'blocked'
  dataThrough: string | null
  expectedThrough: string
  availableFrom: string | null
  lastSuccessAt: string | null
  lastError?: string | null
}

export interface UsageView {
  summary: UsageSummary
  byModel: ByModel[]
  timeseries: TsPoint[]
  monthSeries: TsPoint[]
  freshness: Freshness
}

export interface BusinessSystemView {
  byBusinessSystem: SystemUsageRow[]
  byBusinessSystemRequests: SystemUsageRow[]
  freshness: Freshness
}

export interface UsageQueryDeps {
  repo: DailyUsageRepo
  live: MetricsService
  consumers: ConsumersPort
  systems: SystemsPort
  now: () => Date
  tz: string
}

/** 合法趋势粒度白名单：服务边界据此拒绝 'hour' 等运行时非法值（路由 `as Granularity` 强转不可信）。 */
const GRANULARITIES = new Set<Granularity>(['day', 'week', 'month'])
/** live 回退路径各粒度回溯天数（与前端 RANGE_SEC 同口径：day=30、week=12×7、month≈365）。 */
const LIVE_RANGE_DAYS: Record<Granularity, number> = { day: 30, week: 84, month: 365 }
/** 自然月视图固定回溯月数（spec §11.2：最近 12 自然月）。 */
const MONTH_BUCKETS = 12
/** day 趋势固定回溯闭合日数（spec §11.2：最近 30 闭合日）。 */
const DAY_TREND_DAYS = 30
/** week 趋势固定七日桶数（spec §11.2：最近 12 个七日桶）。 */
const WEEK_BUCKETS = 12

/** 日历日 → 桶起点 ISO（UTC 零点），与 live 路径 toISOString() 同形，兼容前端 shortTs/bucketByMonth。 */
function dayTs(date: string): string {
  return `${date}T00:00:00.000Z`
}

/** 'YYYY-MM' 往前 n 个月（纯历法月算术，避免本地时区干扰）。 */
function minusMonths(month: string, n: number): string {
  const y = Number(month.slice(0, 4))
  const m = Number(month.slice(5, 7))
  const total = y * 12 + (m - 1) - n
  const ny = Math.floor(total / 12)
  const nm = (((total % 12) + 12) % 12) + 1
  return `${ny}-${String(nm).padStart(2, '0')}`
}

/** 窗口累计量 → 概要；均值分母为请求数（0 → null），与 metricsService.summarize 口径一致。 */
function summarizeTotals(t: UsageTotals): UsageSummary {
  return {
    inputToken: t.input,
    outputToken: t.output,
    requests: t.requests,
    avgServiceMs: t.requests > 0 ? t.serviceMs / t.requests : null,
    avgFirstTokenMs: t.requests > 0 ? t.firstMs / t.requests : null,
  }
}

const EMPTY_SUMMARY: UsageSummary = { inputToken: 0, outputToken: 0, requests: 0, avgServiceMs: null, avgFirstTokenMs: null }

export class UsageQueryService {
  constructor(private deps: UsageQueryDeps) {}

  /** 整体看板视图（全体消费者）。 */
  globalView(window: string, granularity: Granularity): Promise<UsageView> {
    return this.view(window, granularity, undefined)
  }

  /** 单系统看板视图（按 consumerName 过滤日汇总）。 */
  consumerView(consumerName: string, window: string, granularity: Granularity): Promise<UsageView> {
    return this.view(window, granularity, consumerName)
  }

  /** 总览「按业务系统」Token 与调用量（consumer→system 归并复用 aggregateBySystem）。 */
  async byBusinessSystem(window: string): Promise<BusinessSystemView> {
    const state = this.deps.repo.getState()
    const expectedThrough = this.expectedThrough()
    if (state.bootstrap_status !== 'complete') {
      const [byBusinessSystem, byBusinessSystemRequests] = await Promise.all([
        this.deps.live.overviewByBusinessSystem(window),
        this.deps.live.overviewByBusinessSystemRequests(window),
      ])
      return { byBusinessSystem, byBusinessSystemRequests, freshness: this.liveFreshness(state, expectedThrough) }
    }
    const through = this.deps.repo.dataThrough()
    const availableFrom = this.deps.repo.availableFrom()
    const freshness = this.repoFreshness(through, expectedThrough, state, availableFrom)
    if (!through) return { byBusinessSystem: [], byBusinessSystemRequests: [], freshness }
    const from = addDays(through, -(windowDays(window) - 1))
    const tokenMap = new Map(this.deps.repo.byConsumer(from, through, 'token').map((r) => [r.consumer_name, r.total]))
    const reqMap = new Map(this.deps.repo.byConsumer(from, through, 'requests').map((r) => [r.consumer_name, r.total]))
    return {
      byBusinessSystem: aggregateBySystem(tokenMap, this.deps.consumers, this.deps.systems),
      byBusinessSystemRequests: aggregateBySystem(reqMap, this.deps.consumers, this.deps.systems),
      freshness,
    }
  }

  // ---- 内部 ----

  private async view(window: string, granularity: Granularity, consumerName: string | undefined): Promise<UsageView> {
    if (!GRANULARITIES.has(granularity)) throw new Error(`unsupported granularity: ${granularity}`)
    const state = this.deps.repo.getState()
    const expectedThrough = this.expectedThrough()
    return state.bootstrap_status === 'complete'
      ? this.repoView(window, granularity, consumerName, state, expectedThrough)
      : this.liveView(window, granularity, consumerName, state, expectedThrough)
  }

  /** 昨日（tz）：所有 freshness 判定的期望闭合边界。 */
  private expectedThrough(): string {
    return addDays(zonedDateOf(this.deps.now(), this.deps.tz), -1)
  }

  private repoView(
    window: string,
    granularity: Granularity,
    consumerName: string | undefined,
    state: RollupState,
    expectedThrough: string,
  ): UsageView {
    const through = this.deps.repo.dataThrough()
    const availableFrom = this.deps.repo.availableFrom()
    const freshness = this.repoFreshness(through, expectedThrough, state, availableFrom)
    if (!through) {
      return { summary: EMPTY_SUMMARY, byModel: [], timeseries: [], monthSeries: [], freshness }
    }
    const from = addDays(through, -(windowDays(window) - 1))
    return {
      summary: summarizeTotals(this.deps.repo.sumWindow(from, through, consumerName)),
      byModel: this.deps.repo.byModel(from, through, consumerName),
      timeseries: this.buildTrend(granularity, through, availableFrom, consumerName),
      monthSeries: this.buildMonths(through, availableFrom, consumerName),
      freshness,
    }
  }

  private async liveView(
    window: string,
    granularity: Granularity,
    consumerName: string | undefined,
    state: RollupState,
    expectedThrough: string,
  ): Promise<UsageView> {
    const freshness = this.liveFreshness(state, expectedThrough)
    const nowMs = this.deps.now().getTime()
    const end = new Date(nowMs).toISOString()
    const trendStart = new Date(nowMs - LIVE_RANGE_DAYS[granularity] * DAY_MS).toISOString()
    const monthStart = new Date(nowMs - 365 * DAY_MS).toISOString()
    const [summary, byModel, timeseries, monthSeries] = consumerName
      ? await Promise.all([
          this.deps.live.consumerSummary(consumerName, window),
          this.deps.live.consumerByModel(consumerName, window),
          this.deps.live.consumerTimeseries(consumerName, granularity, trendStart, end),
          this.deps.live.consumerTimeseries(consumerName, 'day', monthStart, end),
        ])
      : await Promise.all([
          this.deps.live.globalSummary(window),
          this.deps.live.globalByModel(window),
          this.deps.live.globalTimeseries(granularity, trendStart, end),
          this.deps.live.globalTimeseries('day', monthStart, end),
        ])
    return { summary, byModel, timeseries, monthSeries, freshness }
  }

  /** repo 路径 freshness：data_through 追上昨日 → fresh，落后 → stale（仍返回归档数据）。 */
  private repoFreshness(
    through: string | null,
    expectedThrough: string,
    state: RollupState,
    availableFrom: string | null,
  ): Freshness {
    return {
      status: through !== null && through >= expectedThrough ? 'fresh' : 'stale',
      dataThrough: through,
      expectedThrough,
      availableFrom,
      lastSuccessAt: state.last_success_at,
      lastError: state.last_error,
    }
  }

  /** live 路径 freshness：blocked 透出阻断原因，其余标记回填中。 */
  private liveFreshness(state: RollupState, expectedThrough: string): Freshness {
    return {
      status: state.bootstrap_status === 'blocked' ? 'blocked' : 'live-bootstrap',
      dataThrough: this.deps.repo.dataThrough(),
      expectedThrough,
      availableFrom: this.deps.repo.availableFrom(),
      lastSuccessAt: state.last_success_at,
      lastError: state.last_error,
    }
  }

  /**
   * 趋势序列（锚定 through）：day=最近30闭合日、week=最近12个七日桶、month=最近12自然月。
   *
   * 起点夹取到 availableFrom（最早归档日）：早于 availableFrom 的日期从未归档（上游已过保留期、不可恢复），
   * 依 spec §8.4/§12.3「不补伪造零值」——整桶落在 availableFrom 之前则直接跳过，不输出 0 桶误导为「当期无用量」。
   * [availableFrom, through] 区间内的缺口是合法零流量日（Task 7 complete 门控保证该区间 failed===0），照常补零；
   * 跨越 availableFrom 的边缘桶只累加已归档日（与末尾「当月/当周至今」桶同为部分桶，口径一致）。
   */
  private buildTrend(
    granularity: Granularity,
    through: string,
    availableFrom: string | null,
    consumerName: string | undefined,
  ): TsPoint[] {
    switch (granularity) {
      case 'month':
        return this.buildMonths(through, availableFrom, consumerName)
      case 'week': {
        const rawFrom = addDays(through, -(WEEK_BUCKETS * 7 - 1))
        const clampFrom = availableFrom ? maxDateStr(rawFrom, availableFrom) : rawFrom
        const byDate = new Map(this.deps.repo.daySeries(clampFrom, through, consumerName).map((r) => [r.usage_date, r]))
        const out: TsPoint[] = []
        for (let k = WEEK_BUCKETS - 1; k >= 0; k--) {
          const bEnd = addDays(through, -7 * k)
          const bStart = addDays(bEnd, -6)
          if (availableFrom && bEnd < availableFrom) continue // 整桶早于归档区间 → 不伪造
          const point: TsPoint = { ts: dayTs(bStart), input: 0, output: 0, requests: 0 }
          for (const d of dateSeq(bStart, bEnd)) {
            const r = byDate.get(d)
            if (r) {
              point.input += r.input
              point.output += r.output
              point.requests += r.requests
            }
          }
          out.push(point)
        }
        return out
      }
      case 'day': {
        const rawFrom = addDays(through, -(DAY_TREND_DAYS - 1))
        const clampFrom = availableFrom ? maxDateStr(rawFrom, availableFrom) : rawFrom
        const byDate = new Map(this.deps.repo.daySeries(clampFrom, through, consumerName).map((r) => [r.usage_date, r]))
        return dateSeq(clampFrom, through).map((d) => {
          const r = byDate.get(d)
          return { ts: dayTs(d), input: r?.input ?? 0, output: r?.output ?? 0, requests: r?.requests ?? 0 }
        })
      }
      default:
        throw new Error(`unsupported granularity: ${granularity}`)
    }
  }

  /** 最近 12 自然月序列（锚定 through 所在月）；整月早于 availableFrom 所在月则跳过，不伪造零值月。 */
  private buildMonths(through: string, availableFrom: string | null, consumerName: string | undefined): TsPoint[] {
    const endMonth = through.slice(0, 7)
    const availMonth = availableFrom ? availableFrom.slice(0, 7) : null
    const startMonth = minusMonths(endMonth, MONTH_BUCKETS - 1)
    const queryFrom = availableFrom ? maxDateStr(`${startMonth}-01`, availableFrom) : `${startMonth}-01`
    const rows = this.deps.repo.monthSeries(queryFrom, through, consumerName)
    const byMonth = new Map(rows.map((r) => [r.usage_date.slice(0, 7), r]))
    const out: TsPoint[] = []
    for (let i = 0; i < MONTH_BUCKETS; i++) {
      const m = minusMonths(endMonth, MONTH_BUCKETS - 1 - i)
      if (availMonth && m < availMonth) continue // 整月早于归档区间 → 不伪造
      const r = byMonth.get(m)
      out.push({ ts: dayTs(`${m}-01`), input: r?.input ?? 0, output: r?.output ?? 0, requests: r?.requests ?? 0 })
    }
    return out
  }
}
