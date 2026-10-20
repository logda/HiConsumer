'use client'

import { Suspense, useCallback, useEffect, useState } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { adminApi, ApiError, clearToken } from '../../components/api'
import { SystemUsagePanel } from '../../components/SystemUsagePanel'

/**
 * 数据看板（方案§5）：单页整合全局总览 + 单系统下钻。
 * - 全局区：TopN 消费者 / 调用量 TopN / 按业务系统用量（可点击下钻）/ 即将到期。
 * - 下钻区：选中系统后渲染 SystemUsagePanel（完整趋势/月/分布图）。
 * 下钻状态由 URL query ?system=<id> 承载，可分享/刷新保持。
 */

interface Overview {
  topN: { consumerName: string; total: number }[]
  topNByRequests: { consumerName: string; requests: number }[]
  byBusinessSystem: { businessSystem: string; total: number; system_id: number | null }[]
  expiringSoon: {
    grant_id: number
    consumer_id: number
    model_id: number
    expires_at: string | null
    system_id: number | null
    system: string | null
  }[]
}
interface SystemOption {
  id: number
  name: string
}

function fmtTime(iso: string | null): string {
  return iso ? iso.replace('T', ' ').slice(0, 16) : '—'
}

function DashboardInner() {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()

  // ?system=<id> → 选中系统（非法/缺失视为未下钻）。
  const rawSystem = searchParams.get('system')
  const parsed = rawSystem !== null ? Number(rawSystem) : NaN
  const selected = Number.isInteger(parsed) && parsed > 0 ? parsed : null

  const [statsWindow, setStatsWindow] = useState('30d')
  const [overview, setOverview] = useState<Overview | null>(null)
  const [systems, setSystems] = useState<SystemOption[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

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
    // allSettled：总览（可能 502）与系统列表相互独立，一侧失败不连带清空另一侧。
    // 尤其保障：overview 故障时系统下拉仍可用，不阻断下钻入口。
    const [oRes, sRes] = await Promise.allSettled([
      adminApi<Overview>(`/api/admin/overview?window=${encodeURIComponent(statsWindow)}`),
      adminApi<{ systems: SystemOption[] }>('/api/admin/systems'),
    ])
    if (sRes.status === 'fulfilled') setSystems(sRes.value.systems)
    else handleErr(sRes.reason)
    if (oRes.status === 'fulfilled') setOverview(oRes.value)
    else handleErr(oRes.reason)
    setLoading(false)
  }, [statsWindow, handleErr])

  useEffect(() => {
    void load()
  }, [load])

  // 切换下钻系统：写回 URL query（null → 清除）。
  const selectSystem = useCallback(
    (id: number | null) => {
      router.replace(id == null ? pathname : `${pathname}?system=${id}`)
    },
    [router, pathname],
  )

  return (
    <div>
      <div className="row-between">
        <h1>数据看板</h1>
        <div className="actions" style={{ marginTop: 0 }}>
          <label style={{ margin: 0 }}>
            统计窗口{' '}
            <select value={statsWindow} onChange={(e) => setStatsWindow(e.target.value)}>
              <option value="1d">近 1 天</option>
              <option value="7d">近 7 天</option>
              <option value="30d">近 30 天</option>
            </select>
          </label>
          <label style={{ margin: 0 }}>
            系统{' '}
            <select value={selected ?? ''} onChange={(e) => selectSystem(e.target.value === '' ? null : Number(e.target.value))}>
              <option value="">全部（不下钻）</option>
              {systems.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {error && <div className="alert alert-error">{error}</div>}

      {loading && !overview ? (
        <div className="muted">加载中…</div>
      ) : overview ? (
        <>
          <div className="grid-2">
            <div className="card">
              <h2>用量 TopN 消费者</h2>
              {overview.topN.length === 0 ? (
                <div className="muted">窗口内无数据。</div>
              ) : (
                <table>
                  <tbody>
                    {overview.topN.map((t) => (
                      <tr key={t.consumerName}>
                        <td>{t.consumerName}</td>
                        <td style={{ textAlign: 'right' }}>{t.total.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <div className="card">
              <h2>调用量 TopN 消费者</h2>
              {overview.topNByRequests.length === 0 ? (
                <div className="muted">窗口内无数据。</div>
              ) : (
                <table>
                  <tbody>
                    {overview.topNByRequests.map((t) => (
                      <tr key={t.consumerName}>
                        <td>{t.consumerName}</td>
                        <td style={{ textAlign: 'right' }}>{t.requests.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <div className="card">
              <h2>按业务系统用量</h2>
              {overview.byBusinessSystem.length === 0 ? (
                <div className="muted">窗口内无数据。</div>
              ) : (
                <table>
                  <tbody>
                    {overview.byBusinessSystem.map((b) => (
                      // 以 system_id 为 key（未知桶回退到名称），避免同名系统 key 重复。
                      <tr key={b.system_id ?? `unknown-${b.businessSystem}`}>
                        <td>
                          {b.system_id != null ? (
                            <a
                              href={`${pathname}?system=${b.system_id}`}
                              onClick={(e) => {
                                e.preventDefault()
                                selectSystem(b.system_id)
                              }}
                            >
                              {b.businessSystem}
                            </a>
                          ) : (
                            b.businessSystem
                          )}
                        </td>
                        <td style={{ textAlign: 'right' }}>{b.total.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <div className="field-hint" style={{ marginTop: 8 }}>
                点击系统名可下钻查看其完整用量图表。
              </div>
            </div>
          </div>

          <div className="card">
            <h2>即将到期（7 天内）</h2>
            {overview.expiringSoon.length === 0 ? (
              <div className="muted">近期无到期权限。</div>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>系统</th>
                    <th>到期时刻</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {overview.expiringSoon.map((c) => (
                    <tr key={c.grant_id}>
                      <td>{c.system ?? '—'}</td>
                      <td>{fmtTime(c.expires_at)}</td>
                      <td>
                        {c.system_id != null && (
                          <a className="btn btn-ghost btn-sm" href={`/admin/systems/${c.system_id}`}>
                            查看 / 续期
                          </a>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      ) : null}

      {/* 下钻区：选中系统后展示其完整用量看板。key={selected} 确保切换系统时组件重建，避免 A 系统数据张冠李戴到 B。 */}
      {selected != null ? (
        <SystemUsagePanel key={selected} systemId={selected} window={statsWindow} />
      ) : (
        <div className="card muted">从上方选择或点击系统查看明细。</div>
      )}
    </div>
  )
}

export default function DashboardPage() {
  return (
    <Suspense fallback={<div className="container muted">加载中…</div>}>
      <DashboardInner />
    </Suspense>
  )
}
