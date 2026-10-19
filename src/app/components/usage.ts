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
