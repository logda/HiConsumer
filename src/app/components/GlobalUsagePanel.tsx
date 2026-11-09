'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { adminApi, ApiError, clearToken } from './api'
import { UsageChartsPanel, type Granularity } from './UsageChartsPanel'
import type { UsageSummary, ByModel, TsPoint, Freshness, SystemTrendSeries } from './UsageCharts'

/**
 * 整体用量看板（自包含）：拉取全体消费者聚合用量（/api/admin/metrics/global）→ 渲染 UsageChartsPanel。
 * 由数据看板「整体」视图使用；不解析 consumer、不做系统下钻，仅随统计窗口 + 趋势粒度联动。
 * 单次取数（窗口/粒度交服务端按日汇总口径解析，不再客户端拼 start/end），响应含 bySystemTrend
 * （各系统 Token/调用量趋势序列，仅已建档系统）；401 走 adminApi + clearToken + 跳登录。
 */

interface MetricsResp {
  summary: UsageSummary
  byModel: ByModel[]
  timeseries?: TsPoint[]
  monthSeries?: TsPoint[]
  bySystemTrend?: SystemTrendSeries[]
  freshness?: Freshness
}

export function GlobalUsagePanel({ window }: { window: string }) {
  const router = useRouter()
  const [metrics, setMetrics] = useState<MetricsResp | null>(null)
  const [granularity, setGranularity] = useState<Granularity>('day')
  const [metricsError, setMetricsError] = useState<string | null>(null)
  // 重拉在途：切窗口/粒度后旧数据仍在展示，仅用于禁用导出（防 CSV 内容与文件名窗口错位）。
  const [fetching, setFetching] = useState(false)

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
    setFetching(true)
    try {
      // 单次取数：窗口/粒度由服务端按日汇总口径解析（不再拼 start/end，monthSeries 同响应返回）。
      const base = `/api/admin/metrics/global?window=${encodeURIComponent(window)}&granularity=${granularity}`
      setMetrics(await adminApi<MetricsResp>(base))
    } catch (err) {
      handleErr(err)
    } finally {
      setFetching(false)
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
      monthSeries={metrics?.monthSeries ?? []}
      bySystemTrend={metrics?.bySystemTrend ?? []}
      freshness={metrics?.freshness ?? null}
      granularity={granularity}
      onGranularityChange={setGranularity}
      metricsError={metricsError}
      onRetry={() => void loadMetrics()}
      loading={loading}
      refreshing={fetching}
      window={window}
      scope="整体"
    />
  )
}
