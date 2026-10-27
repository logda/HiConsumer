'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { adminApi, ApiError, clearToken } from './api'
import { UsageChartsPanel, RANGE_SEC, type Granularity } from './UsageChartsPanel'
import type { UsageSummary, ByModel, TsPoint } from './UsageCharts'

/**
 * 单系统用量看板（自包含）：解析系统的网关身份 → 拉取用量 → 渲染 UsageChartsPanel。
 * 由数据看板「单系统」视图复用；系统详情页不再内联图表（仅保留摘要 + 跳转）。
 * consumer 为 null（未开通网关身份）时展示空态，不请求 metrics。
 */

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

  // 拉取失败时不再让图表骨架无限「加载中」，改由概览卡内的错误提示 + 重试承载。
  const loading = !metrics && !metricsError

  return (
    <UsageChartsPanel
      summary={metrics?.summary ?? null}
      byModel={metrics?.byModel ?? []}
      timeseries={metrics?.timeseries ?? []}
      monthSeries={monthSeries}
      granularity={granularity}
      onGranularityChange={setGranularity}
      metricsError={metricsError}
      onRetry={() => void loadMetrics()}
      loading={loading}
    />
  )
}
