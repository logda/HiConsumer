'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { adminApi, ApiError, clearToken } from './api'
import { UsageChartsPanel, RANGE_SEC, type Granularity } from './UsageChartsPanel'
import type { UsageSummary, ByModel, TsPoint } from './UsageCharts'

/**
 * 整体用量看板（自包含）：拉取全体消费者聚合用量（/api/admin/metrics/global）→ 渲染 UsageChartsPanel。
 * 由数据看板「整体」视图使用；不解析 consumer、不做系统下钻，仅随统计窗口 + 趋势粒度联动。
 * end 对齐整分钟以命中 CachingPromClient 的 query_range 缓存；401 走 adminApi + clearToken + 跳登录。
 */

interface MetricsResp {
  summary: UsageSummary
  byModel: ByModel[]
  timeseries?: TsPoint[]
}

export function GlobalUsagePanel({ window }: { window: string }) {
  const router = useRouter()
  const [metrics, setMetrics] = useState<MetricsResp | null>(null)
  const [monthSeries, setMonthSeries] = useState<TsPoint[]>([])
  const [granularity, setGranularity] = useState<Granularity>('day')
  const [metricsError, setMetricsError] = useState<string | null>(null)

  const handleErr = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) {
        clearToken()
        router.replace('/admin/login')
        return
      }
      setMetricsError(err instanceof ApiError ? err.message : '加载失败')
    },
    [router],
  )

  const loadMetrics = useCallback(async () => {
    setMetricsError(null)
    try {
      const end = Math.floor(Date.now() / 60_000) * 60
      const start = end - RANGE_SEC[granularity]
      const monthStart = end - RANGE_SEC.month
      const base = `/api/admin/metrics/global?window=${encodeURIComponent(window)}`
      const [m, mm] = await Promise.all([
        adminApi<MetricsResp>(`${base}&granularity=${granularity}&start=${start}&end=${end}`),
        adminApi<MetricsResp>(`${base}&granularity=day&start=${monthStart}&end=${end}`),
      ])
      setMetrics(m)
      setMonthSeries(mm.timeseries ?? [])
    } catch (err) {
      handleErr(err)
    }
  }, [window, granularity, handleErr])

  useEffect(() => {
    void loadMetrics()
  }, [loadMetrics])

  // 拉取失败时不再让图表骨架无限「加载中」，改由概览卡内的错误提示 + 重试承载。
  const loading = !metrics && !metricsError

  return (
    <UsageChartsPanel
      title="整体用量概览"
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
