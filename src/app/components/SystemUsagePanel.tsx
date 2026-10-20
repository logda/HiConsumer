'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { adminApi, ApiError, clearToken } from './api'
import {
  SummaryStats,
  TrendChart,
  MonthChart,
  ByModelChart,
  RequestsTrendChart,
  RequestsMonthChart,
  RequestsByModelChart,
  type UsageSummary,
  type ByModel,
  type TsPoint,
} from './UsageCharts'
import { ChartCard } from './ChartCard'

/**
 * 单系统用量看板（自包含）：解析系统的网关身份 → 拉取用量 → 渲染概览与图表。
 * 由数据看板下钻区复用；系统详情页不再内联图表（仅保留摘要 + 跳转）。
 * consumer 为 null（未开通网关身份）时展示空态，不请求 metrics。
 */

type Granularity = 'hour' | 'day' | 'week' | 'month'
const RANGE_SEC: Record<Granularity, number> = { hour: 2 * 86400, day: 30 * 86400, week: 84 * 86400, month: 365 * 86400 }

interface MetricsResp {
  summary: UsageSummary
  byModel: ByModel[]
  timeseries?: TsPoint[]
}
interface ConsumerRef {
  id: number
}
interface DetailResp {
  consumer: ConsumerRef | null
}

export function SystemUsagePanel({ systemId, window }: { systemId: number; window: string }) {
  const router = useRouter()
  const [consumerId, setConsumerId] = useState<number | null>(null)
  const [resolved, setResolved] = useState(false)
  const [metrics, setMetrics] = useState<MetricsResp | null>(null)
  const [monthSeries, setMonthSeries] = useState<TsPoint[]>([])
  const [granularity, setGranularity] = useState<Granularity>('day')
  // error：解析网关身份失败的致命错误（整块拦截）；metricsError：拉取用量的瞬时错误
  // （仅在概览卡内提示，保留粒度选择器与图表骨架，可点重试清除，避免一次 502 后死局）。
  const [error, setError] = useState<string | null>(null)
  const [metricsError, setMetricsError] = useState<string | null>(null)

  const handleErr = useCallback(
    (err: unknown, set: (m: string | null) => void) => {
      if (err instanceof ApiError && err.status === 401) {
        clearToken()
        router.replace('/admin/login')
        return
      }
      set(err instanceof ApiError ? err.message : '加载失败')
    },
    [router],
  )

  // 解析系统的网关身份（consumer id）；系统不存在（404）等异常走 error 提示。
  const loadConsumer = useCallback(async () => {
    setResolved(false)
    setError(null)
    try {
      const d = await adminApi<DetailResp>(`/api/admin/systems/${systemId}`)
      setConsumerId(d.consumer?.id ?? null)
    } catch (err) {
      setConsumerId(null)
      handleErr(err, setError)
    } finally {
      setResolved(true)
    }
  }, [systemId, handleErr])

  useEffect(() => {
    void loadConsumer()
  }, [loadConsumer])

  // 拉取用量：end 对齐整分钟，使 timeseries 的 query_range 缓存键在 TTL 内可复用（命中 CachingPromClient）。
  const loadMetrics = useCallback(async () => {
    if (consumerId == null) {
      setMetrics(null)
      setMonthSeries([])
      return
    }
    setMetricsError(null)
    try {
      const end = Math.floor(Date.now() / 60_000) * 60
      const start = end - RANGE_SEC[granularity]
      const monthStart = end - RANGE_SEC.month
      const base = `/api/admin/consumers/${consumerId}/metrics?window=${encodeURIComponent(window)}`
      const [m, mm] = await Promise.all([
        adminApi<MetricsResp>(`${base}&granularity=${granularity}&start=${start}&end=${end}`),
        adminApi<MetricsResp>(`${base}&granularity=day&start=${monthStart}&end=${end}`),
      ])
      setMetrics(m)
      setMonthSeries(mm.timeseries ?? [])
    } catch (err) {
      handleErr(err, setMetricsError)
    }
  }, [consumerId, window, granularity, handleErr])

  useEffect(() => {
    void loadMetrics()
  }, [loadMetrics])

  if (error) return <div className="alert alert-error">{error}</div>
  if (!resolved) return <div className="card muted">加载中…</div>
  if (consumerId == null) {
    return <div className="card muted">该系统尚未开通网关身份，无用量数据。</div>
  }

  const hasTs = !!(metrics?.timeseries && metrics.timeseries.length > 0)
  const hasMonth = monthSeries.length > 0
  const hasByModel = !!(metrics && metrics.byModel.length > 0)
  // 拉取失败时不再让图表骨架无限「加载中」，改由概览卡内的错误提示 + 重试承载。
  const chartLoading = !metrics && !metricsError

  return (
    <>
      <div className="card">
        <div className="row-between">
          <h2 style={{ margin: 0 }}>用量概览</h2>
          <label style={{ margin: 0 }}>
            趋势粒度{' '}
            <select value={granularity} onChange={(e) => setGranularity(e.target.value as Granularity)}>
              <option value="hour">小时</option>
              <option value="day">天</option>
              <option value="week">周</option>
              <option value="month">月</option>
            </select>
          </label>
        </div>
        {metricsError && (
          <div className="alert alert-error" style={{ marginTop: 12 }}>
            {metricsError}{' '}
            <button className="btn-ghost btn-sm" onClick={() => void loadMetrics()}>
              重试
            </button>
          </div>
        )}
        <div style={{ marginTop: 12 }}>
          {metrics ? <SummaryStats s={metrics.summary} /> : <div className="muted">{chartLoading ? '加载中…' : '暂无数据'}</div>}
        </div>
      </div>

      <ChartCard title={`Token 趋势（${granularity}）`} loading={chartLoading} empty={!hasTs}>
        {metrics?.timeseries && <TrendChart data={metrics.timeseries} />}
      </ChartCard>
      <ChartCard title={`调用量趋势（${granularity}）`} loading={chartLoading} empty={!hasTs}>
        {metrics?.timeseries && <RequestsTrendChart data={metrics.timeseries} />}
      </ChartCard>
      <div className="grid-2">
        <ChartCard title="Token 自然月视图" loading={chartLoading} empty={!hasMonth}>
          <MonthChart data={monthSeries} />
        </ChartCard>
        <ChartCard title="调用量自然月视图" loading={chartLoading} empty={!hasMonth}>
          <RequestsMonthChart data={monthSeries} />
        </ChartCard>
      </div>
      <div className="grid-2">
        <ChartCard title="Token 按模型分布" loading={chartLoading} empty={!hasByModel}>
          {metrics && <ByModelChart data={metrics.byModel} />}
        </ChartCard>
        <ChartCard title="调用量按模型分布" loading={chartLoading} empty={!hasByModel}>
          {metrics && <RequestsByModelChart data={metrics.byModel} />}
        </ChartCard>
      </div>
    </>
  )
}
