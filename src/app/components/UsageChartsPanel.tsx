'use client'

import {
  SummaryStats,
  TrendChart,
  MonthChart,
  ByModelChart,
  RequestsTrendChart,
  RequestsMonthChart,
  RequestsByModelChart,
  SystemTrendChart,
  type UsageSummary,
  type ByModel,
  type TsPoint,
  type SystemTrendSeries,
} from './UsageCharts'
import { describeFreshness, type Freshness } from './usage'
import { ChartCard } from './ChartCard'
import { trendToCsv, trendCsvFilename } from './usageCsv'

/**
 * 用量图表展示块（纯展示）：概览卡（含趋势粒度选择器 + 数据新鲜度提示 + 错误重试 + 导出 CSV 按钮）+ 6 张 ChartCard
 * （Token/调用量 × 趋势/自然月/按模型）。由 SystemUsagePanel（单系统）与
 * GlobalUsagePanel（整体）复用，二者只负责各自的数据获取，渲染逻辑集中在此避免重复。
 */

/** 趋势粒度（无 hour）：小时粒度已随日汇总口径移除（spec §11.2）。 */
export type Granularity = 'day' | 'week' | 'month'

export interface UsageChartsPanelProps {
  /** 概览数据；null 表示尚未就绪（配合 loading 展示"加载中…/暂无数据"）。 */
  summary: UsageSummary | null
  byModel: ByModel[]
  timeseries: TsPoint[]
  monthSeries: TsPoint[]
  /** 数据新鲜度（Task 11/12 API 契约）：驱动概览卡内「数据截至/回填中/已阻断」提示条。 */
  freshness?: Freshness | null
  granularity: Granularity
  onGranularityChange: (g: Granularity) => void
  /** 概览卡标题（默认「用量概览」）。 */
  title?: string
  /** 拉取用量的瞬时错误：仅在概览卡内提示 + 重试，保留图表骨架。 */
  metricsError: string | null
  onRetry: () => void
  /** 初次拉取在途且尚无数据：驱动 ChartCard loading 与概览"加载中…"。 */
  loading: boolean
  /** 重拉在途（切窗口/粒度后旧数据仍在展示）：仅禁用导出，避免 CSV 内容与文件名窗口错位。 */
  refreshing?: boolean
  /** 当前统计窗口（如 '30d'）：与取数同源，导出文件名用。 */
  window: string
  /** 导出范围标识（整体='整体'，单系统=系统名）：导出文件名用。 */
  scope: string
  /**
   * 各系统趋势序列（整体看板专用）：传入时在两张整体趋势图后追加「各系统 Token/调用量趋势」；
   * 不传（如单系统面板）不渲染。空数组=窗口内无用量的已建档系统，展示空态。
   */
  bySystemTrend?: SystemTrendSeries[]
}

export function UsageChartsPanel({
  summary,
  byModel,
  timeseries,
  monthSeries,
  granularity,
  onGranularityChange,
  title = '用量概览',
  metricsError,
  onRetry,
  loading,
  refreshing = false,
  window,
  scope,
  freshness = null,
  bySystemTrend,
}: UsageChartsPanelProps) {
  const hasTs = timeseries.length > 0
  const hasMonth = monthSeries.length > 0
  const hasByModel = byModel.length > 0
  const hint = freshness ? describeFreshness(freshness) : null

  // 导出趋势 CSV（spec §6）：纯前端拼接已加载的 timeseries，与图表同源；失败仅 console.error，不打断页面。
  const onExportCsv = () => {
    try {
      const csv = trendToCsv(timeseries)
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = trendCsvFilename(scope, window, granularity)
      a.click()
      URL.revokeObjectURL(url)
    } catch (err) {
      console.error('[usage] export csv failed', err)
    }
  }

  return (
    <>
      <div className="card">
        <div className="row-between">
          <h2 style={{ margin: 0 }}>{title}</h2>
          <label style={{ margin: 0 }}>
            趋势粒度{' '}
            <select value={granularity} onChange={(e) => onGranularityChange(e.target.value as Granularity)}>
              <option value="day">天</option>
              <option value="week">周</option>
              <option value="month">月</option>
            </select>
          </label>
          {/* 导出当前窗口+粒度的趋势序列 CSV；空数据/加载中/重拉在途/拉取失败后禁用
              （数据与趋势图同源；在途或失败期间旧数据与新文件名错位，待新响应到达后再可导）。 */}
          <button
            className="btn btn-ghost btn-sm"
            disabled={!hasTs || loading || refreshing || !!metricsError}
            onClick={onExportCsv}
          >
            导出 CSV
          </button>
        </div>
        {hint && hint.level !== 'none' && (
          <div className={`alert ${hint.level === 'error' ? 'alert-error' : 'alert-warn'}`} style={{ marginTop: 12 }}>
            {hint.text}
          </div>
        )}
        {hint && hint.level === 'none' && (
          <div className="muted" style={{ marginTop: 8, fontSize: 13 }}>
            {hint.text}
          </div>
        )}
        {metricsError && (
          <div className="alert alert-error" style={{ marginTop: 12 }}>
            {metricsError}{' '}
            <button className="btn-ghost btn-sm" onClick={onRetry}>
              重试
            </button>
          </div>
        )}
        <div style={{ marginTop: 12 }}>
          {summary ? <SummaryStats s={summary} /> : <div className="muted">{loading ? '加载中…' : '暂无数据'}</div>}
        </div>
      </div>

      <ChartCard title={`Token 趋势（${granularity}）`} loading={loading} empty={!hasTs}>
        {hasTs && <TrendChart data={timeseries} />}
      </ChartCard>
      <ChartCard title={`调用量趋势（${granularity}）`} loading={loading} empty={!hasTs}>
        {hasTs && <RequestsTrendChart data={timeseries} />}
      </ChartCard>
      {bySystemTrend !== undefined && (
        <>
          <ChartCard title={`各系统 Token 趋势（${granularity}）`} loading={loading} empty={bySystemTrend.length === 0}>
            {bySystemTrend.length > 0 && <SystemTrendChart systems={bySystemTrend} metric="token" />}
          </ChartCard>
          <ChartCard title={`各系统 调用量趋势（${granularity}）`} loading={loading} empty={bySystemTrend.length === 0}>
            {bySystemTrend.length > 0 && <SystemTrendChart systems={bySystemTrend} metric="requests" />}
          </ChartCard>
        </>
      )}
      <div className="grid-2">
        <ChartCard title="Token 自然月视图" loading={loading} empty={!hasMonth}>
          <MonthChart data={monthSeries} />
        </ChartCard>
        <ChartCard title="调用量自然月视图" loading={loading} empty={!hasMonth}>
          <RequestsMonthChart data={monthSeries} />
        </ChartCard>
      </div>
      <div className="grid-2">
        <ChartCard title="Token 按模型分布" loading={loading} empty={!hasByModel}>
          <ByModelChart data={byModel} />
        </ChartCard>
        <ChartCard title="调用量按模型分布" loading={loading} empty={!hasByModel}>
          <RequestsByModelChart data={byModel} />
        </ChartCard>
      </div>
    </>
  )
}
