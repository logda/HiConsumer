/**
 * 用量相关的纯逻辑与类型（不含 recharts / React，便于单测）。
 * UsageCharts.tsx 从这里导入并再导出类型给页面使用。
 */

export interface UsageSummary {
  inputToken: number
  outputToken: number
  requests: number
  avgFirstTokenMs: number | null
  avgServiceMs: number | null
}
export interface ByModel {
  model: string
  input: number
  output: number
  requests: number
}
export interface TsPoint {
  ts: string
  input: number
  output: number
  requests: number
}

/**
 * 数据新鲜度（与后端 usageQueryService.Freshness 同形）：驱动看板「数据截至 / 回填中 / 已阻断」状态条。
 * status：fresh（已归档且追上昨日）/ stale（采集落后，仍展示归档事实）/
 * backfilling（历史回填中，展示已归档部分数据）/ blocked（回填受阻，展示已归档数据，透出原因）。
 */
export interface Freshness {
  status: 'fresh' | 'stale' | 'backfilling' | 'blocked'
  dataThrough: string | null
  expectedThrough: string
  availableFrom: string | null
  lastSuccessAt: string | null
  lastError?: string | null
}

/** 提示条视觉级别：none=浅色说明行、warn=黄色、error=红色。 */
export type FreshnessLevel = 'none' | 'warn' | 'error'

/**
 * 将新鲜度映射为看板提示（纯逻辑，便于单测）。
 * repo 路径（fresh/stale）若有 availableFrom，附「可归档起始」以诚实标注左端截断——
 * 早于该日的数据已过上游保留期、不可恢复，而非「当期无用量」（spec §8.4/§12.3）。
 */
export function describeFreshness(f: Freshness): { level: FreshnessLevel; text: string } {
  const through = f.dataThrough ?? '—'
  const archivedTail = f.availableFrom ? `，可归档起始 ${f.availableFrom}（更早日期已过上游保留期、不可恢复）` : ''
  switch (f.status) {
    case 'blocked':
      return {
        level: 'error',
        text: `历史日汇总回填受阻，当前展示已归档数据（截至 ${through}）。${f.lastError ? `原因：${f.lastError}` : ''}`.trim(),
      }
    case 'backfilling':
      return { level: 'warn', text: `历史日汇总回填中，当前展示已归档数据（截至 ${f.dataThrough ?? '暂无'}，预期截至 ${f.expectedThrough}）。` }
    case 'stale':
      return { level: 'warn', text: `数据截至 ${through}，落后于预期 ${f.expectedThrough}（采集延迟，展示已归档事实）${archivedTail}。` }
    case 'fresh':
      return { level: 'none', text: `数据截至 ${through}（已归档，读日汇总）${archivedTail}。` }
    default:
      // 失败保守（fail-safe）：未知 status 不得静默当作「一切正常」，否则会误报数据可信。
      return { level: 'warn', text: `未知数据新鲜度状态：${f.status}（数据截至 ${through}）。` }
  }
}

/**
 * 按自然月（ts 的 YYYY-MM 前缀）聚合每桶用量，用于「月视图」。
 * ts 为服务端返回的桶起点 ISO 串；升序输出。
 */
export function bucketByMonth(
  points: TsPoint[],
): { month: string; input: number; output: number; requests: number }[] {
  const map = new Map<string, { month: string; input: number; output: number; requests: number }>()
  for (const p of points) {
    const month = p.ts.slice(0, 7)
    const cur = map.get(month) ?? { month, input: 0, output: 0, requests: 0 }
    cur.input += p.input
    cur.output += p.output
    cur.requests += p.requests
    map.set(month, cur)
  }
  return [...map.values()].sort((a, b) => a.month.localeCompare(b.month))
}

/** 各系统趋势序列（与后端 usageQueryService.SystemTrendSeries 同形）：窗口内有用量的系统各一条。 */
export interface SystemTrendSeries {
  systemId: number
  name: string
  series: TsPoint[]
}

/** pivotSystemTrend 输出：rows 为 recharts 单 data 数组，lines 供按序渲染折线与图例。 */
export interface SystemTrendPivot {
  rows: SystemTrendRow[]
  lines: { key: string; name: string }[]
}

/** 透视后单行：label 为 X 轴标签（string），其余键（s<systemId>）为各系统数值。 */
export type SystemTrendRow = { label: string; [key: string]: number | string }

/**
 * 各系统趋势 → recharts 行透视（纯逻辑，便于单测）：按 ts 合并各系统序列为单 data 数组。
 * 行键用 s<systemId>（同名不同系统不合并，键唯一防 dataKey 冲突）；同名系统图例名追加 #id 消歧。
 * metric='token' 取 input+output 合计，'requests' 取请求数；行按 ts 升序（序列本身升序，Map 保插入序）。
 */
export function pivotSystemTrend(systems: SystemTrendSeries[], metric: 'token' | 'requests'): SystemTrendPivot {
  const seen = new Map<string, number>()
  const lines = systems.map((s) => {
    const n = seen.get(s.name) ?? 0
    seen.set(s.name, n + 1)
    return { key: `s${s.systemId}`, name: n === 0 ? s.name : `${s.name} #${s.systemId}` }
  })
  const byTs = new Map<string, SystemTrendRow>()
  systems.forEach((s, i) => {
    for (const p of s.series) {
      const row = byTs.get(p.ts) ?? { label: p.ts.slice(5, 16).replace('T', ' ') } // 与 UsageCharts.shortTs 同形（MM-DD HH:mm）
      byTs.set(p.ts, row)
      const key = lines[i].key
      const prev = row[key]
      row[key] = (typeof prev === 'number' ? prev : 0) + (metric === 'token' ? p.input + p.output : p.requests)
    }
  })
  return { rows: [...byTs.values()], lines }
}
