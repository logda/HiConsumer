/**
 * 看板读取服务：只读 SQLite 日汇总（DailyUsageRepo），读写分离后任何状态都不再触达 Prometheus。
 *
 * 事实源边界（读写分离 spec §4.1）：
 *  - 所有状态（complete/pending/blocked）一律读日汇总：已归档部分数据照常返回，窗口锚定同一 data_through；
 *    未回填期展示已归档部分数据并标记 backfilling，不伪造实时值，也不因无台账抛错。
 *  - 采集落后（data_through 早于昨日）时仍返回已归档事实、HTTP 200，仅令 freshness.status='stale'（§11.4），
 *    不把上游故障升级为整页错误；SQLite 自身异常照旧冒泡由 route 转 500。
 *
 * consumer→system 归并复用 metricsService 导出的纯函数 aggregateBySystem（R1），保持单一聚合口径。
 */
import type { DailyUsageRepo, RollupState, UsageTotals } from '../db/dailyUsage.repo'
import {
  aggregateBySystem,
  type ConsumersPort,
  type SystemsPort,
  type UsageSummary,
  type SystemUsageRow,
} from '../metrics/metricsService'
import { addDays, zonedDateOf, dateSeq, windowDays, maxDateStr, daysInclusive } from '../metrics/usageDates'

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
  status: 'fresh' | 'stale' | 'backfilling' | 'blocked'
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

/** 各系统趋势序列（整体看板 bySystemTrend）：窗口内有用量的系统各一条，ts 分桶与整体趋势同口径。 */
export interface SystemTrendSeries {
  systemId: number
  name: string
  series: TsPoint[]
}

/** 各系统趋势视图：未知桶不输出，故 systems 仅含已建档系统；排序为窗口 Token 总量降序。 */
export interface GlobalSystemTrendView {
  systems: SystemTrendSeries[]
  freshness: Freshness
}

export interface BusinessSystemView {
  byBusinessSystem: SystemUsageRow[]
  byBusinessSystemRequests: SystemUsageRow[]
  freshness: Freshness
}

export interface UsageQueryDeps {
  repo: DailyUsageRepo
  consumers: ConsumersPort
  systems: SystemsPort
  now: () => Date
  tz: string
}

/** 合法趋势粒度白名单：服务边界据此拒绝 'hour' 等运行时非法值（路由 `as Granularity` 强转不可信）。 */
const GRANULARITIES = new Set<Granularity>(['day', 'week', 'month'])
/** 自然月视图固定回溯月数（spec §11.2：最近 12 自然月；仅用于 monthSeries 长程参考视图，趋势序列已窗口化）。 */
const MONTH_BUCKETS = 12

/** 日历日 → 桶起点 ISO（UTC 零点），与 toISOString() 同形，兼容前端 shortTs/bucketByMonth。 */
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

  /** 总览「按业务系统」Token 与调用量（consumer→system 归并复用 aggregateBySystem；任何状态都读归档，through 为 null → 空数组）。 */
  async byBusinessSystem(window: string): Promise<BusinessSystemView> {
    const state = this.deps.repo.getState()
    const expectedThrough = this.expectedThrough()
    const through = this.deps.repo.dataThrough()
    const availableFrom = this.deps.repo.availableFrom()
    const freshness = this.buildFreshness(state, through, expectedThrough, availableFrom)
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

  /**
   * 整体看板「各系统趋势」：窗口内（可归档区间内）有用量的业务系统各一条序列，
   * 排除无法关联系统的未知桶（与「按业务系统」表格的已知系统行同口径）；
   * 分桶与整体趋势共用 bucketTrend，保证同一窗口/粒度下与整体趋势同口径。
   * consumer→system 归并以系统 ID 为键（aggregateBySystem 同源口径），仅用系统名展示；按窗口 Token 总量降序稳定排序。
   */
  async globalSystemTrend(window: string, granularity: Granularity): Promise<GlobalSystemTrendView> {
    if (!GRANULARITIES.has(granularity)) throw new Error(`unsupported granularity: ${granularity}`)
    const state = this.deps.repo.getState()
    const expectedThrough = this.expectedThrough()
    const through = this.deps.repo.dataThrough()
    const availableFrom = this.deps.repo.availableFrom()
    const freshness = this.buildFreshness(state, through, expectedThrough, availableFrom)
    if (!through) return { systems: [], freshness }
    const from = addDays(through, -(windowDays(window) - 1))
    const clampFrom = availableFrom ? maxDateStr(from, availableFrom) : from
    // 同一 consumer 名可能对应多条事实（按模型拆分），daySeriesByConsumer 已按日×consumer 归并；
    // 无消费者档案或系统缺失（未知桶）的 consumer 跳过，不输出序列。
    const bySystem = new Map<
      number,
      { name: string; daily: Map<string, { input: number; output: number; requests: number }> }
    >()
    for (const row of this.deps.repo.daySeriesByConsumer(clampFrom, through)) {
      const consumer = this.deps.consumers.getByConsumerName(row.consumer_name)
      const system = consumer ? this.deps.systems.getById(consumer.system_id) : undefined
      if (!system) continue
      const entry = bySystem.get(system.id) ?? { name: system.name, daily: new Map() }
      const cur = entry.daily.get(row.usage_date)
      if (cur) {
        cur.input += row.input
        cur.output += row.output
        cur.requests += row.requests
      } else {
        entry.daily.set(row.usage_date, { input: row.input, output: row.output, requests: row.requests })
      }
      bySystem.set(system.id, entry)
    }
    const systems = [...bySystem.entries()]
      .map(([systemId, { name, daily }]) => {
        const series = this.bucketTrend(from, granularity, through, availableFrom, daily)
        return { systemId, name, series, total: series.reduce((s, p) => s + p.input + p.output, 0) }
      })
      .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
      .map(({ systemId, name, series }) => ({ systemId, name, series }))
    return { systems, freshness }
  }

  // ---- 内部 ----

  // async 保证服务边界 throw（非法 granularity 等）以 rejection 形式冒泡，与调用侧 await expect(...).rejects 口径一致。
  private async view(window: string, granularity: Granularity, consumerName: string | undefined): Promise<UsageView> {
    if (!GRANULARITIES.has(granularity)) throw new Error(`unsupported granularity: ${granularity}`)
    const state = this.deps.repo.getState()
    const expectedThrough = this.expectedThrough()
    return this.repoView(window, granularity, consumerName, state, expectedThrough)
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
    const freshness = this.buildFreshness(state, through, expectedThrough, availableFrom)
    if (!through) {
      return { summary: EMPTY_SUMMARY, byModel: [], timeseries: [], monthSeries: [], freshness }
    }
    const from = addDays(through, -(windowDays(window) - 1))
    return {
      summary: summarizeTotals(this.deps.repo.sumWindow(from, through, consumerName)),
      byModel: this.deps.repo.byModel(from, through, consumerName),
      timeseries: this.buildTrend(from, granularity, through, availableFrom, consumerName),
      monthSeries: this.buildMonths(through, availableFrom, consumerName),
      freshness,
    }
  }

  /** 单一 freshness 口径：blocked 透出原因；complete 且 data_through 追上昨日 → fresh，落后 → stale；未 complete → backfilling（仍返回已归档部分数据）。 */
  private buildFreshness(
    state: RollupState,
    through: string | null,
    expectedThrough: string,
    availableFrom: string | null,
  ): Freshness {
    const status: Freshness['status'] =
      state.bootstrap_status === 'blocked'
        ? 'blocked'
        : state.bootstrap_status === 'complete'
          ? through !== null && through >= expectedThrough
            ? 'fresh'
            : 'stale'
          : 'backfilling'
    return {
      status,
      dataThrough: through,
      expectedThrough,
      availableFrom,
      lastSuccessAt: state.last_success_at,
      lastError: state.last_error,
    }
  }

  /**
   * 趋势序列（跟随统计窗口，spec 2026-11-03 §4）：day=窗口内逐日、week=以 through 为终点往回切 ceil(N/7) 个七日桶、
   * month=窗口覆盖的自然月（首尾部分月）。窗口 [from, through] 与 summary/byModel 同口径；monthSeries（固定 12 月
   * 长程参考视图）另走 buildMonths，不在此列。
   *
   * 起点夹取到 availableFrom（最早归档日）：早于 availableFrom 的日期从未归档（上游已过保留期、不可恢复），
   * 依 spec §8.4/§12.3「不补伪造零值」——整桶落在 availableFrom 之前则直接跳过，不输出 0 桶误导为「当期无用量」。
   * [availableFrom, through] 区间内的缺口是合法零流量日（Task 7 complete 门控保证该区间 failed===0），照常补零；
   * 跨越 availableFrom 的边缘桶只累加已归档日（与首尾部分桶口径一致）。
   */
  private buildTrend(
    from: string,
    granularity: Granularity,
    through: string,
    availableFrom: string | null,
    consumerName: string | undefined,
  ): TsPoint[] {
    const clampFrom = availableFrom ? maxDateStr(from, availableFrom) : from
    const daily = new Map(this.deps.repo.daySeries(clampFrom, through, consumerName).map((r) => [r.usage_date, r]))
    return this.bucketTrend(from, granularity, through, availableFrom, daily)
  }

  /**
   * 通用分桶（整体趋势与各系统趋势共用同一口径）：输入「日 → 累计量」映射（已夹取到 availableFrom），
   * day=窗口内逐日补零、week=以 through 为终点往回切 ceil(N/7) 个七日桶、month=窗口覆盖的自然月（首尾部分月）。
   * 整桶早于 availableFrom 则跳过（不伪造零值）；跨越 availableFrom 的边缘桶只累加已归档日（映射中不存在即 0）。
   */
  private bucketTrend(
    from: string,
    granularity: Granularity,
    through: string,
    availableFrom: string | null,
    daily: Map<string, { input: number; output: number; requests: number }>,
  ): TsPoint[] {
    switch (granularity) {
      case 'day': {
        const clampFrom = availableFrom ? maxDateStr(from, availableFrom) : from
        return dateSeq(clampFrom, through).map((d) => {
          const r = daily.get(d)
          return { ts: dayTs(d), input: r?.input ?? 0, output: r?.output ?? 0, requests: r?.requests ?? 0 }
        })
      }
      case 'week': {
        const buckets = Math.ceil(daysInclusive(from, through) / 7)
        const out: TsPoint[] = []
        for (let k = buckets - 1; k >= 0; k--) {
          const bEnd = addDays(through, -7 * k)
          const bStart = maxDateStr(addDays(bEnd, -6), from) // 首桶以窗口起点为界（部分桶，不越窗延伸）
          if (availableFrom && bEnd < availableFrom) continue // 整桶早于归档区间 → 不伪造
          const point: TsPoint = { ts: dayTs(bStart), input: 0, output: 0, requests: 0 }
          for (const d of dateSeq(bStart, bEnd)) {
            const r = daily.get(d)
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
      case 'month': {
        const startMonth = from.slice(0, 7)
        const endMonth = through.slice(0, 7)
        const availMonth = availableFrom ? availableFrom.slice(0, 7) : null
        const monthIndex = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7))
        const count = monthIndex(endMonth) - monthIndex(startMonth) + 1
        const out: TsPoint[] = []
        for (let i = 0; i < count; i++) {
          const m = minusMonths(endMonth, count - 1 - i)
          if (availMonth && m < availMonth) continue // 整月早于归档区间 → 不伪造
          // 首月只累加窗口内已归档日：daily 已夹取到 max(from, availableFrom)，早于 from 的日不计入首月桶。
          const point: TsPoint = { ts: dayTs(`${m}-01`), input: 0, output: 0, requests: 0 }
          for (const [d, r] of daily) {
            if (d.slice(0, 7) === m) {
              point.input += r.input
              point.output += r.output
              point.requests += r.requests
            }
          }
          out.push(point)
        }
        return out
      }
      default:
        throw new Error(`unsupported granularity: ${granularity}`)
    }
  }

  /** 固定最近 12 自然月序列（锚定 through 所在月，monthSeries 长程参考视图）；整月早于 availableFrom 所在月则跳过，不伪造零值月。 */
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
