'use client'

import { Suspense, useCallback, useEffect, useState } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { adminApi, ApiError, clearToken } from '../../components/api'
import { SystemUsagePanel } from '../../components/SystemUsagePanel'
import { GlobalUsagePanel } from '../../components/GlobalUsagePanel'
import { RollupStatusCard } from '../../components/RollupStatusCard'

/**
 * 数据看板（方案§5）：单页整合全局总览 + 单系统下钻。
 * - 全局区：按业务系统 TOKEN 使用量 / 按业务系统调用量（可点击下钻）/ 即将到期。
 *   只按业务系统聚合、不设消费者级 TopN：消费者只是系统的网关身份，
 *   未建档消费者（如探针）会污染消费者视图，统一归入「未知」桶按系统归属展示。
 * - 下钻区：选中系统后渲染 SystemUsagePanel（完整趋势/月/分布图）。
 * 下钻状态由 URL query ?system=<id> 承载，可分享/刷新保持。
 */

interface SystemRow {
  businessSystem: string
  total: number
  system_id: number | null
}
interface Overview {
  byBusinessSystem: SystemRow[]
  byBusinessSystemRequests: SystemRow[]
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

/** 按业务系统聚合表：有 system_id 的行系统名可点击下钻；未知桶（system_id null）不可点击。 */
function SystemTable({
  rows,
  pathname,
  onSelect,
}: {
  rows: SystemRow[]
  pathname: string
  onSelect: (id: number | null) => void
}) {
  if (rows.length === 0) return <div className="muted">窗口内无数据。</div>
  return (
    <table>
      <tbody>
        {rows.map((b) => (
          // 以 system_id 为 key（未知桶回退到名称），避免同名系统 key 重复。
          <tr key={b.system_id ?? `unknown-${b.businessSystem}`}>
            <td>
              {b.system_id != null ? (
                <a
                  href={`${pathname}?system=${b.system_id}`}
                  onClick={(e) => {
                    e.preventDefault()
                    onSelect(b.system_id)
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
  )
}

function DashboardInner() {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()

  // ?system=<id> → 选中系统（非法/缺失视为未下钻）。
  const rawSystem = searchParams.get('system')
  const parsed = rawSystem !== null ? Number(rawSystem) : NaN
  const selected = Number.isInteger(parsed) && parsed > 0 ? parsed : null

  // 视图模式：'overall'（整体）/ 'system'（单系统）。初值由 ?system 是否存在决定，
  // 之后由分段控件与下钻操作驱动；?system 缺失=整体、存在=单系统（不新增 URL 参数）。
  const [view, setView] = useState<'overall' | 'system'>(selected != null ? 'system' : 'overall')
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

  // 系统下拉选项：DB 派生、轻量，与总览相互独立，仅取一次（总览故障也不影响下钻入口）。
  const loadSystems = useCallback(async () => {
    try {
      const s = await adminApi<{ systems: SystemOption[] }>('/api/admin/systems')
      setSystems(s.systems)
    } catch (err) {
      handleErr(err)
    }
  }, [handleErr])

  // 总览（按系统聚合表 + 到期）：仅整体视图需要，随统计窗口刷新。
  const loadOverview = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setOverview(await adminApi<Overview>(`/api/admin/overview?window=${encodeURIComponent(statsWindow)}`))
    } catch (err) {
      handleErr(err)
    } finally {
      setLoading(false)
    }
  }, [statsWindow, handleErr])

  useEffect(() => {
    void loadSystems()
  }, [loadSystems])

  useEffect(() => {
    if (view === 'overall') void loadOverview()
  }, [view, loadOverview])

  // 下钻到某系统：写回 ?system 并切到单系统视图（id 为 null 仅清除选择，留在当前视图）。
  const selectSystem = useCallback(
    (id: number | null) => {
      if (id != null) setView('system')
      router.replace(id == null ? pathname : `${pathname}?system=${id}`)
    },
    [router, pathname],
  )

  // 返回整体视图：清除 ?system 选择。
  const goOverall = useCallback(() => {
    setView('overall')
    if (selected != null) router.replace(pathname)
  }, [router, pathname, selected])

  return (
    <div>
      <div className="row-between">
        <h1>数据看板</h1>
        <div className="actions" style={{ marginTop: 0 }}>
          {/* 分段切换：整体 / 单系统。任一时刻只呈现一个范围的完整图表，避免长页堆叠与范围混淆。 */}
          <div style={{ display: 'inline-flex', gap: 6 }}>
            <button className={view === 'overall' ? 'btn btn-sm' : 'btn btn-ghost btn-sm'} onClick={goOverall}>
              整体
            </button>
            <button className={view === 'system' ? 'btn btn-sm' : 'btn btn-ghost btn-sm'} onClick={() => setView('system')}>
              单系统
            </button>
          </div>
          {/* 统计窗口：两个视图共享。整体视图驱动总览查询，单系统视图驱动 SystemUsagePanel。 */}
          <label style={{ margin: 0 }}>
            统计窗口{' '}
            <select value={statsWindow} onChange={(e) => setStatsWindow(e.target.value)}>
              <option value="1d">近 1 天</option>
              <option value="7d">近 7 天</option>
              <option value="30d">近 30 天</option>
            </select>
          </label>
          {/* 系统选择器仅单系统视图展示。 */}
          {view === 'system' && (
            <label style={{ margin: 0 }}>
              系统{' '}
              <select value={selected ?? ''} onChange={(e) => selectSystem(e.target.value === '' ? null : Number(e.target.value))}>
                <option value="">请选择…</option>
                {systems.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      </div>

      {error && <div className="alert alert-error">{error}</div>}

      {view === 'overall' ? (
        <>
          {/* 整体总览：全体消费者聚合的用量概览 + 趋势/自然月/按模型图（自带加载/错误态）。 */}
          <GlobalUsagePanel window={statsWindow} />

          {loading && !overview ? (
            <div className="muted">加载中…</div>
          ) : overview ? (
            <>
              <div className="grid-2">
                <div className="card">
                  <h2>按业务系统 TOKEN 使用量</h2>
                  <SystemTable rows={overview.byBusinessSystem} pathname={pathname} onSelect={selectSystem} />
                  <div className="field-hint" style={{ marginTop: 8 }}>
                    点击系统名可下钻查看其完整用量图表。
                  </div>
                </div>
                <div className="card">
                  <h2>按业务系统调用量</h2>
                  <SystemTable rows={overview.byBusinessSystemRequests} pathname={pathname} onSelect={selectSystem} />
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

          {/* 统计数据状态卡：独立读 /rollups/status，展示日汇总回填进度/新鲜度并提供手工重建（spec §8.1/§10/§12.2）。 */}
          <RollupStatusCard />
        </>
      ) : selected != null ? (
        <>
          {/* 单系统视图：面包屑返回整体。key={selected} 确保切换系统时组件重建，避免 A 系统数据张冠李戴到 B。 */}
          <div style={{ marginBottom: 12 }}>
            <button className="btn btn-ghost btn-sm" onClick={goOverall}>
              ← 返回整体
            </button>
          </div>
          <SystemUsagePanel key={selected} systemId={selected} window={statsWindow} />
        </>
      ) : (
        <div className="card muted">从右上角选择一个系统查看其完整用量明细，或切回「整体」查看全部。</div>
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
