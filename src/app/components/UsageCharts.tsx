'use client'

import {
  ResponsiveContainer,
  LineChart,
  Line,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from 'recharts'
import {
  bucketByMonth,
  pivotSystemTrend,
  type UsageSummary,
  type ByModel,
  type TsPoint,
  type Freshness,
  type SystemTrendSeries,
} from './usage'

// 纯逻辑与类型集中在 usage.ts（可单测）；此处再导出类型，供页面按原路径引用。
export { bucketByMonth }
export type { UsageSummary, ByModel, TsPoint, Freshness, SystemTrendSeries }

const shortTs = (ts: string) => ts.slice(5, 16).replace('T', ' ')

export function SummaryStats({ s }: { s: UsageSummary }) {
  return (
    <div className="grid-3">
      <div className="stat">
        <div className="label">输入 Token</div>
        <div className="value">{s.inputToken.toLocaleString()}</div>
      </div>
      <div className="stat">
        <div className="label">输出 Token</div>
        <div className="value">{s.outputToken.toLocaleString()}</div>
      </div>
      <div className="stat">
        <div className="label">请求数</div>
        <div className="value">{s.requests.toLocaleString()}</div>
      </div>
      <div className="stat">
        <div className="label">平均首 Token (ms)</div>
        <div className="value">{s.avgFirstTokenMs === null ? '—' : Math.round(s.avgFirstTokenMs)}</div>
      </div>
      <div className="stat">
        <div className="label">平均服务耗时 (ms)</div>
        <div className="value">{s.avgServiceMs === null ? '—' : Math.round(s.avgServiceMs)}</div>
      </div>
    </div>
  )
}

export function TrendChart({ data }: { data: TsPoint[] }) {
  const rows = data.map((d) => ({ ...d, label: shortTs(d.ts) }))
  return (
    <div className="chart-box">
      <ResponsiveContainer>
        <LineChart data={rows} margin={{ top: 8, right: 16, bottom: 8, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#eef0f3" />
          <XAxis dataKey="label" fontSize={11} />
          <YAxis fontSize={11} />
          <Tooltip />
          <Legend />
          <Line type="monotone" dataKey="input" name="输入 Token" stroke="#2f6df6" dot={false} />
          <Line type="monotone" dataKey="output" name="输出 Token" stroke="#16a34a" dot={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  )
}

export function MonthChart({ data }: { data: TsPoint[] }) {
  const rows = bucketByMonth(data)
  return (
    <div className="chart-box">
      {/* I10 缓解：明确标注归月时区，避免用户误以为按本地时区（与有效期所用 tz 可能有 ≤8h 边界差异）。 */}
      <div className="field-hint" style={{ marginBottom: 4 }}>
        按 UTC 自然月归组（跨月临界 ≤8h 的量可能归入相邻月份）
      </div>
      <ResponsiveContainer>
        <BarChart data={rows} margin={{ top: 8, right: 16, bottom: 8, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#eef0f3" />
          <XAxis dataKey="month" fontSize={11} />
          <YAxis fontSize={11} />
          <Tooltip />
          <Legend />
          <Bar dataKey="input" name="输入 Token" stackId="a" fill="#2f6df6" />
          <Bar dataKey="output" name="输出 Token" stackId="a" fill="#16a34a" />
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}

export function ByModelChart({ data }: { data: ByModel[] }) {
  return (
    <div className="chart-box">
      <ResponsiveContainer>
        <BarChart data={data} margin={{ top: 8, right: 16, bottom: 8, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#eef0f3" />
          <XAxis dataKey="model" fontSize={11} />
          <YAxis fontSize={11} />
          <Tooltip />
          <Legend />
          <Bar dataKey="input" name="输入 Token" stackId="a" fill="#7c3aed" />
          <Bar dataKey="output" name="输出 Token" stackId="a" fill="#d97706" />
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}

// —— 调用量（请求数）图表：与上方 Token 图同构，仅将 dataKey 换为 requests，颜色区分。 ——

export function RequestsTrendChart({ data }: { data: TsPoint[] }) {
  const rows = data.map((d) => ({ ...d, label: shortTs(d.ts) }))
  return (
    <div className="chart-box">
      <ResponsiveContainer>
        <LineChart data={rows} margin={{ top: 8, right: 16, bottom: 8, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#eef0f3" />
          <XAxis dataKey="label" fontSize={11} />
          <YAxis fontSize={11} />
          <Tooltip />
          <Legend />
          <Line type="monotone" dataKey="requests" name="调用量" stroke="#0ea5e9" dot={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  )
}

export function RequestsMonthChart({ data }: { data: TsPoint[] }) {
  const rows = bucketByMonth(data)
  return (
    <div className="chart-box">
      {/* I10 缓解：与 Token 月视图一致，明确标注归月时区。 */}
      <div className="field-hint" style={{ marginBottom: 4 }}>
        按 UTC 自然月归组（跨月临界 ≤8h 的量可能归入相邻月份）
      </div>
      <ResponsiveContainer>
        <BarChart data={rows} margin={{ top: 8, right: 16, bottom: 8, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#eef0f3" />
          <XAxis dataKey="month" fontSize={11} />
          <YAxis fontSize={11} />
          <Tooltip />
          <Legend />
          <Bar dataKey="requests" name="调用量" fill="#0ea5e9" />
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}

export function RequestsByModelChart({ data }: { data: ByModel[] }) {
  return (
    <div className="chart-box">
      <ResponsiveContainer>
        <BarChart data={data} margin={{ top: 8, right: 16, bottom: 8, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#eef0f3" />
          <XAxis dataKey="model" fontSize={11} />
          <YAxis fontSize={11} />
          <Tooltip />
          <Legend />
          <Bar dataKey="requests" name="调用量" fill="#0ea5e9" />
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}

// —— 各系统趋势图（整体看板专用）：每系统一条折线，固定色板循环；同名系统图例名已由 pivotSystemTrend 消歧。 ——

const SYSTEM_COLORS = ['#2f6df6', '#16a34a', '#d97706', '#7c3aed', '#0ea5e9', '#e11d48', '#0d9488', '#a855f7']

export function SystemTrendChart({ systems, metric }: { systems: SystemTrendSeries[]; metric: 'token' | 'requests' }) {
  const { rows, lines } = pivotSystemTrend(systems, metric)
  return (
    <div className="chart-box">
      <ResponsiveContainer>
        <LineChart data={rows} margin={{ top: 8, right: 16, bottom: 8, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#eef0f3" />
          <XAxis dataKey="label" fontSize={11} />
          <YAxis fontSize={11} />
          <Tooltip />
          <Legend />
          {lines.map((l, i) => (
            <Line
              key={l.key}
              type="monotone"
              dataKey={l.key}
              name={l.name}
              stroke={SYSTEM_COLORS[i % SYSTEM_COLORS.length]}
              dot={false}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </div>
  )
}
