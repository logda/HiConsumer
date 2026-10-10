'use client'

import { useCallback, useEffect, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { adminApi, ApiError, clearToken } from '../../../components/api'
import { StatusBadge } from '../../../components/StatusBadge'
import { SummaryStats, TrendChart, MonthChart, ByModelChart, type UsageSummary, type ByModel, type TsPoint } from '../../../components/UsageCharts'

interface ConsumerRow {
  id: number
  consumer_name: string
  credential_mask: string
  validity_type: 'long' | 'short'
  status: 'active' | 'expired' | 'revoked'
  expires_at: string | null
}
interface MetricsResp {
  summary: UsageSummary
  byModel: ByModel[]
  timeseries?: TsPoint[]
}

type Granularity = 'hour' | 'day' | 'week' | 'month'
// 每种粒度对应的回溯范围（秒），兼顾点数密度与可读性
const RANGE_SEC: Record<Granularity, number> = {
  hour: 2 * 86400,
  day: 30 * 86400,
  week: 84 * 86400,
  month: 365 * 86400,
}

export default function ConsumerDetailPage() {
  const { id } = useParams<{ id: string }>()
  const router = useRouter()
  const [consumer, setConsumer] = useState<ConsumerRow | null>(null)
  const [metrics, setMetrics] = useState<MetricsResp | null>(null)
  const [monthSeries, setMonthSeries] = useState<TsPoint[]>([])
  const [statsWindow, setStatsWindow] = useState('30d')
  const [granularity, setGranularity] = useState<Granularity>('day')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const handleErr = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) {
        clearToken()
        router.replace('/admin/login')
        return
      }
      setError(err instanceof ApiError ? err.message : '加载失败')
    },
    [router],
  )

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    // 先清态：避免部分失败或切换消费者时残留上一位的数据
    setMetrics(null)
    setMonthSeries([])
    try {
      const list = await adminApi<{ consumers: ConsumerRow[] }>('/api/admin/consumers')
      const c = list.consumers.find((x) => String(x.id) === String(id)) ?? null
      setConsumer(c)
      if (!c) {
        // 消费者不存在：提前返回，避免对 metrics 发起必得 404 的请求
        setError('未找到该消费者')
        return
      }
      const end = Math.floor(Date.now() / 1000)
      const start = end - RANGE_SEC[granularity]
      // 月视图固定 day 粒度 + 365d 回溯，与趋势粒度/窗口解耦
      const monthStart = end - RANGE_SEC.month
      const base = `/api/admin/consumers/${id}/metrics?window=${encodeURIComponent(statsWindow)}`
      // 并行拉取趋势序列与月序列，二者同成败，避免部分失败时展示不一致
      const [m, mm] = await Promise.all([
        adminApi<MetricsResp>(`${base}&granularity=${granularity}&start=${start}&end=${end}`),
        adminApi<MetricsResp>(`${base}&granularity=day&start=${monthStart}&end=${end}`),
      ])
      setMetrics(m)
      setMonthSeries(mm.timeseries ?? [])
    } catch (err) {
      handleErr(err)
    } finally {
      setLoading(false)
    }
  }, [id, statsWindow, granularity, handleErr])

  useEffect(() => {
    void load()
  }, [load])

  async function onRevoke() {
    if (!consumer) return
    if (!globalThis.confirm(`确认吊销 ${consumer.consumer_name}？`)) return
    setBusy(true)
    try {
      await adminApi(`/api/admin/consumers/${id}/revoke`, { method: 'POST' })
      await load()
    } catch (err) {
      handleErr(err)
    } finally {
      setBusy(false)
    }
  }

  async function onRenew() {
    const validTo = globalThis.prompt('请输入新的到期日期（YYYY-MM-DD）：')
    if (!validTo) return
    setBusy(true)
    try {
      await adminApi(`/api/admin/consumers/${id}/renew`, { method: 'POST', body: { validTo } })
      await load()
    } catch (err) {
      handleErr(err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <div className="row-between">
        <div>
          <a href="/admin/consumers" className="muted">
            ← 返回列表
          </a>
          <h1>{consumer?.consumer_name ?? `消费者 #${id}`}</h1>
        </div>
        {consumer && (
          <div className="actions" style={{ marginTop: 0 }}>
            <StatusBadge status={consumer.status} />
            {consumer.status === 'active' && consumer.validity_type === 'short' && (
              <button className="btn-ghost btn-sm" disabled={busy} onClick={onRenew}>
                续期
              </button>
            )}
            {consumer.status === 'active' && (
              <button className="btn-danger btn-sm" disabled={busy} onClick={onRevoke}>
                失效
              </button>
            )}
          </div>
        )}
      </div>

      {consumer && (
        <p className="subtitle">
          密钥（掩码）：{consumer.credential_mask} · 有效期：{consumer.validity_type === 'long' ? '长期' : '短期'} ·
          到期：{consumer.expires_at ?? '—'}
        </p>
      )}

      {error && <div className="alert alert-error">{error}</div>}

      <div className="card">
        <div className="row-between">
          <h2>用量概览</h2>
          <div className="actions" style={{ marginTop: 0 }}>
            <label style={{ margin: 0 }}>
              窗口{' '}
              <select value={statsWindow} onChange={(e) => setStatsWindow(e.target.value)}>
                <option value="1d">近 1 天</option>
                <option value="7d">近 7 天</option>
                <option value="30d">近 30 天</option>
              </select>
            </label>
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
        </div>
        {loading ? (
          <div className="muted">加载中…</div>
        ) : metrics ? (
          <>
            <SummaryStats s={metrics.summary} />

            <h2 style={{ marginTop: 24 }}>趋势（{granularity}）</h2>
            {metrics.timeseries && metrics.timeseries.length > 0 ? (
              <TrendChart data={metrics.timeseries} />
            ) : (
              <div className="muted">窗口内无时序数据。</div>
            )}

            <div className="grid-2" style={{ marginTop: 24 }}>
              <div>
                <h2>自然月视图</h2>
                {monthSeries.length > 0 ? (
                  <MonthChart data={monthSeries} />
                ) : (
                  <div className="muted">无数据。</div>
                )}
              </div>
              <div>
                <h2>按模型分布</h2>
                {metrics.byModel.length > 0 ? <ByModelChart data={metrics.byModel} /> : <div className="muted">无数据。</div>}
              </div>
            </div>
          </>
        ) : (
          <div className="muted">无数据。</div>
        )}
      </div>
    </div>
  )
}
