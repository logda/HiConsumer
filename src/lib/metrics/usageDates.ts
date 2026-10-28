/**
 * 用量日汇总链路共享的时区/历法日工具。
 *
 * 采集器（UsageRollupCollector）与调度器（UsageRollupScheduler）都需要「按 tz 划分自然日」
 * 与「纯 UTC 历法日算术」，集中在此避免两处逐字重复。约定：
 *  - 涉及 tz 的换算（zonedDateOf / zonedMidnightIso）走 Intl，两次迭代以跨 DST 收敛；
 *  - 'YYYY-MM-DD' 的加减/比较一律当作 UTC 历法日处理，杜绝本地时区/DST 干扰。
 */

export const DAY_MS = 86_400_000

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
export function zonedMidnightIso(dateStr: string, tz: string): string {
  const guess = Date.parse(`${dateStr}T00:00:00Z`)
  let utc = guess - tzOffsetMs(guess, tz)
  utc = guess - tzOffsetMs(utc, tz)
  return new Date(utc).toISOString()
}

/** 某 UTC 时刻/ISO 在 tz 下的自然日 'YYYY-MM-DD'。 */
export function zonedDateOf(instant: Date | number | string, tz: string): string {
  const d = instant instanceof Date ? instant : new Date(instant)
  const p = tzParts(d, tz)
  return `${p.year}-${p.month}-${p.day}`
}

/** 纯历法日加减（把 'YYYY-MM-DD' 当 UTC 处理，避免本地时区/DST 干扰）。 */
export function addDays(dateStr: string, days: number): string {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

/** [from,to] 闭区间的自然日序列，升序；from>to 时为空数组。 */
export function dateSeq(fromDate: string, toDate: string): string[] {
  const out: string[] = []
  for (let ms = Date.parse(`${fromDate}T00:00:00Z`); ms <= Date.parse(`${toDate}T00:00:00Z`); ms += DAY_MS) {
    out.push(new Date(ms).toISOString().slice(0, 10))
  }
  return out
}

/** [from,to] 闭区间的自然日天数（含端点）；from>to 时为 0。 */
export function daysInclusive(fromDate: string, toDate: string): number {
  const span = Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)
  return span < 0 ? 0 : Math.round(span / DAY_MS) + 1
}

/** 两个 'YYYY-MM-DD' 取较晚者（ISO 日期串字典序即时间序）。 */
export function maxDateStr(a: string, b: string): string {
  return a >= b ? a : b
}

/**
 * 把升序日期列表切分为极大连续自然日区间 [start,end]。
 * 用于断点续跑：只对缺口区间发起 query_range 回填，跳过已成功日期，避免重复采集。
 */
export function contiguousRuns(dates: string[]): { from: string; to: string }[] {
  const runs: { from: string; to: string }[] = []
  let from: string | null = null
  let prev: string | null = null
  for (const d of dates) {
    if (from === null) {
      from = d
    } else if (addDays(prev!, 1) !== d) {
      runs.push({ from, to: prev! })
      from = d
    }
    prev = d
  }
  if (from !== null) runs.push({ from, to: prev! })
  return runs
}

/**
 * UI 窗口词/裸时长 → 天数：day/week/month → 1/7/30，'Nd' → N。
 * 采集器（影子校验闭合日区间）与查询服务（统计窗口天数）共用，保持单一口径。
 * 用 Object.hasOwn 避免原型链键（如 'constructor'）误命中；裸时长拒绝 0d；
 * 与 metricsService.normalizeWindow 同口径封顶 366 天，拒绝超大窗口拖垮查询；非法值抛错（fail-fast）。
 */
export function windowDays(window: string): number {
  const words: Record<string, number> = { day: 1, week: 7, month: 30 }
  if (Object.hasOwn(words, window)) return words[window]
  const m = /^([1-9]\d*)d$/.exec(window)
  if (m) {
    const n = Number(m[1])
    if (n > 366) throw new Error(`window too large: ${window}`)
    return n
  }
  throw new Error(`unsupported window: ${window}`)
}
