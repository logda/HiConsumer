'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { adminApi, ApiError, clearToken } from './api'
import { UsageChartsPanel, type Granularity } from './UsageChartsPanel'
import type { UsageSummary, ByModel, TsPoint, Freshness } from './UsageCharts'

/**
 * 单系统用量看板（自包含）：解析系统的网关身份 → 拉取用量 → 渲染 UsageChartsPanel。
 * 由数据看板「单系统」视图复用；系统详情页不再内联图表（仅保留摘要 + 跳转）。
 * consumer 为 null（未开通网关身份）时展示空态，不请求 metrics；单次取数（窗口/粒度交服务端解析）。
 */

interface MetricsResp {
  summary: UsageSummary
  byModel: ByModel[]
  timeseries?: TsPoint[]
  monthSeries?: TsPoint[]
  freshness?: Freshness
}
interface ConsumerRef {
  id: number
}
interface DetailResp {
  system: { name: string }
  consumer: ConsumerRef | null
}

export function SystemUsagePanel({ systemId, window }: { systemId: number; window: string }) {
  const router = useRouter()
  const [consumerId, setConsumerId] = useState<number | null>(null)
  // 系统名：导出 CSV 文件名 scope 用；解析前回退「系统${id}」，与面板空态共存。
  const [systemName, setSystemName] = useState<string | null>(null)
  const [resolved, setResolved] = useState(false)
  const [metrics, setMetrics] = useState<MetricsResp | null>(null)
  const [granularity, setGranularity] = useState<Granularity>('day')
  // error：解析网关身份失败的致命错误（整块拦截）；metricsError：拉取用量的瞬时错误
  // （仅在概览卡内提示，保留粒度选择器与图表骨架，可点重试清除，避免一次 502 后死局）。
  const [error, setError] = useState<string | null>(null)
  const [metricsError, setMetricsError] = useState<string | null>(null)
  // 重拉在途：切窗口/粒度后旧数据仍在展示，仅用于禁用导出（防 CSV 内容与文件名窗口错位）。
  const [fetching, setFetching] = useState(false)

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

  // 解析系统的网关身份（consumer id）与系统名（导出文件名 scope）；系统不存在（404）等异常走 error 提示。
  const loadConsumer = useCallback(async () => {
    setResolved(false)
    setError(null)
    try {
      const d = await adminApi<DetailResp>(`/api/admin/systems/${systemId}`)
      setConsumerId(d.consumer?.id ?? null)
      setSystemName(d.system?.name ?? null)
    } catch (err) {
      setConsumerId(null)
      setSystemName(null)
      handleErr(err, setError)
    } finally {
      setResolved(true)
    }
  }, [systemId, handleErr])

  useEffect(() => {
    void loadConsumer()
  }, [loadConsumer])

  // 拉取用量：单次请求，窗口/粒度交服务端按日汇总口径解析（不再拼 start/end，monthSeries 同响应返回）。
  const loadMetrics = useCallback(async () => {
    if (consumerId == null) {
      setMetrics(null)
      return
    }
    setMetricsError(null)
    setFetching(true)
    try {
      const base = `/api/admin/consumers/${consumerId}/metrics?window=${encodeURIComponent(window)}&granularity=${granularity}`
      setMetrics(await adminApi<MetricsResp>(base))
    } catch (err) {
      handleErr(err, setMetricsError)
    } finally {
      setFetching(false)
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
      monthSeries={metrics?.monthSeries ?? []}
      freshness={metrics?.freshness ?? null}
      granularity={granularity}
      onGranularityChange={setGranularity}
      metricsError={metricsError}
      onRetry={() => void loadMetrics()}
      loading={loading}
      refreshing={fetching}
      window={window}
      scope={systemName ?? `系统${systemId}`}
    />
  )
}
