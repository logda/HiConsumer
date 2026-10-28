/**
 * 用量日汇总采集器：把 Prometheus 原始 counter 按「已闭合自然日 × (ai_consumer, ai_model)」
 * 物化为 DailyUsageFact 写入 SQLite。T+1 语义——只采集已结束的整日。
 *
 * 读侧（Prometheus）与写侧（DailyUsageRepo）在此汇聚；日期一律按 tz 划分，
 * 采集失败不覆盖已成功日，交由运行台账（usage_rollup_runs）记录状态供调度器追赶。
 */
import type { PromData } from './prometheusClient'
import { M_INPUT, M_OUTPUT, M_COUNT, M_SERVICE, M_FIRST, type PromPort } from './metricsService'
import type { DailyUsageFact, DailyUsageRepo } from '../db/dailyUsage.repo'

/** 上游保留期探测器：返回可恢复天数；不可探测（版本不支持/失败）→ null。 */
export interface RetentionProbe {
  probe(): Promise<number | null>
}

export interface CollectorDeps {
  prom: PromPort
  repo: DailyUsageRepo
  probe: RetentionProbe
  tz: string
  configuredBackfillDays: 'auto' | number
  configuredRetentionDays?: number
  now: () => Date
}

/** 影子校验容差（Task 6 用）：绝对 1 或相对 1% 以内视为一致，吸收 increase() 分段外推差异。 */
export const ROLLUP_TOLERANCE = { abs: 1, rel: 0.01 }

/** 单项指标校验差量：rollup 与 live 各自值、绝对/相对差及是否通过。 */
export interface ValidationMetricDelta {
  metric: 'input' | 'output' | 'requests' | 'serviceMs' | 'firstMs'
  rollup: number
  live: number
  absDiff: number
  relDiff: number
  pass: boolean
}

export interface ValidationResult {
  ok: boolean
  window: string
  deltas: ValidationMetricDelta[]
}

/** 影子校验的 live 对比端口（MetricsService 结构化满足）。
 * atIso 为即时查询求值时刻；校验时传入今日 tz 零点，使 live 区间 (atIso-window, atIso]
 * 与 rollup 的闭合日区间 [today-days, today) 对齐，避免 live 含今日部分数据而系统性超差。 */
export interface LiveSummaryPort {
  globalSummary(window: string, atIso?: string): Promise<{
    inputToken: number
    outputToken: number
    requests: number
    avgServiceMs: number | null
    avgFirstTokenMs: number | null
  }>
}

/** 五项指标 → DailyUsageFact 字段映射；数组顺序即 Promise.all 结果下标。 */
const METRICS: { metric: string; field: keyof NumericFields }[] = [
  { metric: M_INPUT, field: 'input_tokens' },
  { metric: M_OUTPUT, field: 'output_tokens' },
  { metric: M_COUNT, field: 'request_count' },
  { metric: M_SERVICE, field: 'service_duration_ms' },
  { metric: M_FIRST, field: 'first_token_duration_ms' },
]

type NumericFields = Pick<
  DailyUsageFact,
  'input_tokens' | 'output_tokens' | 'request_count' | 'service_duration_ms' | 'first_token_duration_ms'
>

/** 未知/空白 label 归一桶，与 metricsService.vectorPairs 保持一致口径。 */
const UNKNOWN = '未知'

const DAY_MS = 86_400_000
const BLOCK_DAYS = 31

/** 生成单日按 (ai_consumer, ai_model) 分组的 increase[1d] 表达式。 */
export function buildRollupExpr(metric: string): string {
  return `sum by (ai_consumer, ai_model) (increase(${metric}[1d]))`
}

function toNum(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

// ---- tz 日期换算（集中在此，避免散落时区算术）----

function tzParts(date: Date, tz: string): Record<string, string> {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  const p: Record<string, string> = {}
  for (const { type, value } of dtf.formatToParts(date)) p[type] = value
  return p
}

/** 某 UTC 时刻在 tz 的偏移(ms) = 当地墙钟(当作UTC) - 真实UTC。 */
function tzOffsetMs(utcMs: number, tz: string): number {
  const p = tzParts(new Date(utcMs), tz)
  const asUTC = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour) % 24,
    Number(p.minute),
    Number(p.second),
  )
  return asUTC - utcMs
}

/** tz 下某自然日 'YYYY-MM-DD' 的零点对应的 UTC ISO 时刻。两次迭代以跨 DST 收敛。 */
function zonedMidnightIso(dateStr: string, tz: string): string {
  const guess = Date.parse(`${dateStr}T00:00:00Z`)
  let utc = guess - tzOffsetMs(guess, tz)
  utc = guess - tzOffsetMs(utc, tz)
  return new Date(utc).toISOString()
}

/** 某 UTC 时刻/ISO 在 tz 下的自然日 'YYYY-MM-DD'。 */
function zonedDateOf(instant: Date | number | string, tz: string): string {
  const d = instant instanceof Date ? instant : new Date(instant)
  const p = tzParts(d, tz)
  return `${p.year}-${p.month}-${p.day}`
}

/** 纯历法日加减（把 'YYYY-MM-DD' 当 UTC 处理，避免本地时区/DST 干扰）。 */
function addDays(dateStr: string, days: number): string {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

/** [from,to] 闭区间的自然日序列，升序。 */
function dateSeq(fromDate: string, toDate: string): string[] {
  const out: string[] = []
  for (let ms = Date.parse(`${fromDate}T00:00:00Z`); ms <= Date.parse(`${toDate}T00:00:00Z`); ms += DAY_MS) {
    out.push(new Date(ms).toISOString().slice(0, 10))
  }
  return out
}

/** (consumer,model) 复合键，用 NUL 分隔避免 label 值拼接歧义。 */
function pairKey(consumer: string, model: string): string {
  return `${consumer}\u0000${model}`
}

function zeroFact(usageDate: string, consumer: string, model: string): DailyUsageFact {
  return {
    usage_date: usageDate,
    consumer_name: consumer,
    model,
    input_tokens: 0,
    output_tokens: 0,
    request_count: 0,
    service_duration_ms: 0,
    first_token_duration_ms: 0,
  }
}

/** UI 窗口词/裸时长 → 天数（仅用于影子校验的闭合日区间换算）。
 * 用 Object.hasOwn 避免原型链键（如 'constructor'）误命中；裸时长拒绝 0d。 */
function windowDays(window: string): number {
  const words: Record<string, number> = { day: 1, week: 7, month: 30 }
  if (Object.hasOwn(words, window)) return words[window]
  const m = /^([1-9]\d*)d$/.exec(window)
  if (m) return Number(m[1])
  throw new Error(`unsupported validation window: ${window}`)
}

export class UsageRollupCollector {
  constructor(private deps: CollectorDeps) {}

  /** 探测优先，其次配置；皆无则抛错（fail-fast，不静默兜底）。探测 reject 视为 null 回退。 */
  async resolveRetention(): Promise<{ days: number; mode: 'detected' | 'configured' }> {
    let detected: number | null = null
    try {
      detected = await this.deps.probe.probe()
    } catch {
      detected = null
    }
    if (detected != null && Number.isFinite(detected) && detected > 0) {
      return { days: Math.floor(detected), mode: 'detected' }
    }
    const cfg = this.deps.configuredRetentionDays
    if (cfg != null && Number.isFinite(cfg) && cfg > 0) {
      return { days: Math.floor(cfg), mode: 'configured' }
    }
    throw new Error('无法确定上游指标保留期：RetentionProbe 返回空且未配置 METRICS_SOURCE_RETENTION_DAYS')
  }

  /** 上游当前可恢复的最早自然日 = 今日(tz，不含) - retention 天数。 */
  async earliestRecoverableDate(): Promise<string> {
    const { days } = await this.resolveRetention()
    const today = zonedDateOf(this.deps.now(), this.deps.tz)
    return addDays(today, -days)
  }

  /**
   * 采集单个已闭合自然日：对 5 指标在「次日 tz 零点」发即时 increase[1d] 查询，
   * 按 (consumer,model) 合并为事实并幂等 replaceDaily，返回行数（0=合法零数据日）。
   * 任一查询 reject → markRunFailed('failed') 并 rethrow，交调度器计数；不写半日事实。
   */
  async collectDay(usageDate: string): Promise<number> {
    const evalIso = zonedMidnightIso(addDays(usageDate, 1), this.deps.tz)
    const collectedAt = this.deps.now().toISOString()
    let results: PromData[]
    try {
      results = await Promise.all(METRICS.map((mf) => this.deps.prom.query(buildRollupExpr(mf.metric), evalIso)))
    } catch (e) {
      this.deps.repo.markRunFailed(usageDate, 'failed', e instanceof Error ? e.message : String(e), collectedAt)
      throw e
    }
    const facts = new Map<string, DailyUsageFact>()
    results.forEach((data, i) => {
      const field = METRICS[i].field
      for (const s of data?.result ?? []) {
        const consumer = s.metric?.ai_consumer || UNKNOWN
        const model = s.metric?.ai_model || UNKNOWN
        const key = pairKey(consumer, model)
        const f = facts.get(key) ?? zeroFact(usageDate, consumer, model)
        f[field] += toNum(s.value?.[1])
        facts.set(key, f)
      }
    })
    return this.deps.repo.replaceDaily(usageDate, [...facts.values()], collectedAt)
  }

  /**
   * 采集闭区间 [fromDate,toDate]：早于可恢复边界的日期直接标记 source_unavailable（不查询、不删除已有事实）；
   * 其余按 31 天分块，块内 5 指标 queryRange(step='1d') 并行、块间串行；matrix 桶结束回标为 usage_date，
   * 逐日 replaceDaily（无数据的日期写零数据日 success，保证台账完整）。onProgress 报告已处理天数。
   */
  async collectRange(
    fromDate: string,
    toDate: string,
    onProgress?: (done: number, total: number) => void,
  ): Promise<{ succeeded: number; failed: number; unavailable: number }> {
    const allDates = dateSeq(fromDate, toDate)
    const total = allDates.length
    let done = 0
    let succeeded = 0
    let failed = 0
    let unavailable = 0
    const earliest = await this.earliestRecoverableDate()
    const tick = () => {
      done++
      onProgress?.(done, total)
    }

    const effective: string[] = []
    for (const d of allDates) {
      if (d < earliest) {
        this.deps.repo.markRunFailed(
          d,
          'source_unavailable',
          `早于上游可恢复边界 ${earliest}`,
          this.deps.now().toISOString(),
        )
        unavailable++
        tick()
      } else {
        effective.push(d)
      }
    }

    for (let i = 0; i < effective.length; i += BLOCK_DAYS) {
      const block = effective.slice(i, i + BLOCK_DAYS)
      const d0 = block[0]
      const d1 = block[block.length - 1]
      // 桶结束时刻范围：d0 的桶结束=次日零点(d0+1)，d1 的桶结束=d1+1 零点。
      const startIso = zonedMidnightIso(addDays(d0, 1), this.deps.tz)
      const endIso = zonedMidnightIso(addDays(d1, 1), this.deps.tz)

      let results: PromData[]
      try {
        results = await Promise.all(
          METRICS.map((mf) => this.deps.prom.queryRange(buildRollupExpr(mf.metric), startIso, endIso, '1d')),
        )
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        const nowIso = this.deps.now().toISOString()
        for (const d of block) {
          this.deps.repo.markRunFailed(d, 'failed', msg, nowIso)
          failed++
          tick()
        }
        continue
      }

      // usageDate → (consumer,model) → 事实
      const byDate = new Map<string, Map<string, DailyUsageFact>>()
      results.forEach((data, mi) => {
        const field = METRICS[mi].field
        for (const s of data?.result ?? []) {
          const consumer = s.metric?.ai_consumer || UNKNOWN
          const model = s.metric?.ai_model || UNKNOWN
          const key = pairKey(consumer, model)
          for (const [ts, val] of s.values ?? []) {
            // ts 为桶结束（次日 tz 零点）→ usage_date = tz(ts - 1d)
            const usageDate = zonedDateOf(Number(ts) * 1000 - DAY_MS, this.deps.tz)
            let dayMap = byDate.get(usageDate)
            if (!dayMap) {
              dayMap = new Map()
              byDate.set(usageDate, dayMap)
            }
            const f = dayMap.get(key) ?? zeroFact(usageDate, consumer, model)
            f[field] += toNum(val)
            dayMap.set(key, f)
          }
        }
      })

      for (const d of block) {
        const facts = [...(byDate.get(d)?.values() ?? [])]
        try {
          this.deps.repo.replaceDaily(d, facts, this.deps.now().toISOString())
          succeeded++
        } catch (e) {
          this.deps.repo.markRunFailed(d, 'failed', e instanceof Error ? e.message : String(e), this.deps.now().toISOString())
          failed++
        }
        tick()
      }
    }

    return { succeeded, failed, unavailable }
  }

  /**
   * 影子校验：把 SQLite 日汇总在「最近 window 对应闭合日区间」的五值，与 live 实时
   * globalSummary(window, atIso) 逐指标对比。均值口径一致（累计÷请求数，分母 0→null）。
   * 关键：atIso 取今日 tz 零点，使 live 的 (atIso-window, atIso] 与 rollup 的闭合日区间对齐，
   * 否则 live 会含今日部分数据、系统性超差。
   * pass = absDiff<=ROLLUP_TOLERANCE.abs || (live!=0 && relDiff<=ROLLUP_TOLERANCE.rel)；ok = 全部 pass。
   * live 分母为 0 时只按 absDiff 判定，避免 relDiff 失真。
   */
  async validateAgainstLive(live: LiveSummaryPort, window: string): Promise<ValidationResult> {
    const days = windowDays(window)
    const today = zonedDateOf(this.deps.now(), this.deps.tz)
    // 今日 tz 零点 = live 区间右端，使 (atIso-window, atIso] 恰好覆盖 days 个已闭合自然日。
    const atIso = zonedMidnightIso(today, this.deps.tz)
    const toDate = addDays(today, -1)
    const fromDate = addDays(toDate, -(days - 1))
    const t = this.deps.repo.sumWindow(fromDate, toDate)
    const rollup: Record<ValidationMetricDelta['metric'], number | null> = {
      input: t.input,
      output: t.output,
      requests: t.requests,
      serviceMs: t.requests > 0 ? t.serviceMs / t.requests : null,
      firstMs: t.requests > 0 ? t.firstMs / t.requests : null,
    }
    const s = await live.globalSummary(window, atIso)
    const liveVals: Record<ValidationMetricDelta['metric'], number | null> = {
      input: s.inputToken,
      output: s.outputToken,
      requests: s.requests,
      serviceMs: s.avgServiceMs,
      firstMs: s.avgFirstTokenMs,
    }
    const metrics: ValidationMetricDelta['metric'][] = ['input', 'output', 'requests', 'serviceMs', 'firstMs']
    const deltas = metrics.map((metric) => {
      const r = rollup[metric] ?? 0
      const l = liveVals[metric] ?? 0
      const absDiff = Math.abs(r - l)
      const relDiff = l !== 0 ? absDiff / Math.abs(l) : 0
      const pass = absDiff <= ROLLUP_TOLERANCE.abs || (l !== 0 && relDiff <= ROLLUP_TOLERANCE.rel)
      return { metric, rollup: r, live: l, absDiff, relDiff, pass }
    })
    return { ok: deltas.every((d) => d.pass), window, deltas }
  }
}
