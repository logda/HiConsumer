'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { adminApi, ApiError, clearToken } from '../components/api'
import { StatusBadge, SystemStatusBadge, requestTypeLabel } from '../components/StatusBadge'

interface ItemView {
  model_id: number
  model_key: string | null
  display_name: string | null
  requested_expires_at: string | null
}
interface CurrentGrant {
  model_id: number
  model_key: string | null
  display_name: string | null
  status: 'active' | 'revoked' | 'expired'
  expires_at: string | null
}
interface PendingApplication {
  id: number
  system_id: number
  request_type: 'add' | 'renew' | 'revoke'
  applicant_empno: string
  scenario: string
  remark: string
  status: string
  created_at: string
  system_snapshot: { system_code: string; name: string; owner_empnos: string[] }
  system_status: 'pending' | 'active' | 'disabled' | null
  items: ItemView[]
  current_grants: CurrentGrant[]
}
interface ApproveResult {
  applicationId: number
  systemId: number
  consumerName: string
  firstActivated: boolean
  syncPending: boolean
}
interface FailedGrant {
  id: number
  consumer_name: string | null
  model_key: string | null
  route_name: string | null
  system_id: number | null
  system: string | null
  sync_state: string
  last_sync_error: string | null
  last_synced_at: string | null
}

function fmtTime(iso: string | null): string {
  return iso ? iso.replace('T', ' ').slice(0, 16) : '—'
}

export default function AdminHome() {
  const router = useRouter()
  const [apps, setApps] = useState<PendingApplication[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [approved, setApproved] = useState<ApproveResult | null>(null)
  // 授权同步异常
  const [failedGrants, setFailedGrants] = useState<FailedGrant[]>([])
  const [failedLoading, setFailedLoading] = useState(true)
  const [failedExpanded, setFailedExpanded] = useState(false)
  const [retryBusy, setRetryBusy] = useState(false)
  const [retryMsg, setRetryMsg] = useState<string | null>(null)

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
    try {
      const a = await adminApi<{ applications: PendingApplication[] }>('/api/admin/applications?status=pending')
      setApps(a.applications)
    } catch (err) {
      handleErr(err)
    } finally {
      setLoading(false)
    }
  }, [handleErr])

  useEffect(() => {
    void load()
  }, [load])

  const loadFailedGrants = useCallback(async () => {
    setFailedLoading(true)
    try {
      const r = await adminApi<{ grants: FailedGrant[] }>('/api/admin/grants/failed')
      setFailedGrants(r.grants)
    } catch (err) {
      handleErr(err)
    } finally {
      setFailedLoading(false)
    }
  }, [handleErr])

  useEffect(() => {
    void loadFailedGrants()
  }, [loadFailedGrants])

  async function onRetrySync() {
    setRetryBusy(true)
    setRetryMsg(null)
    setError(null)
    try {
      await adminApi('/api/admin/grants/retry', { method: 'POST' })
      setRetryMsg('重试已触发，请稍后刷新查看结果')
      await Promise.all([loadFailedGrants(), load()])
    } catch (err) {
      handleErr(err)
    } finally {
      setRetryBusy(false)
    }
  }

  async function onApprove(a: PendingApplication) {
    const summary = a.items.map((i) => i.display_name ?? i.model_key ?? `#${i.model_id}`).join('、')
    if (!globalThis.confirm(`确认${requestTypeLabel(a.request_type)}「${a.system_snapshot.name}」的：${summary}？`)) return
    setBusyId(a.id)
    setError(null)
    try {
      const r = await adminApi<ApproveResult>(`/api/admin/applications/${a.id}/approve`, { method: 'POST' })
      setApproved(r)
      await Promise.all([load(), loadFailedGrants()])
    } catch (err) {
      handleErr(err)
    } finally {
      setBusyId(null)
    }
  }

  async function onReject(id: number) {
    const reason = globalThis.prompt('请输入驳回原因：')
    if (reason === null) return
    setBusyId(id)
    setError(null)
    try {
      await adminApi(`/api/admin/applications/${id}/reject`, { method: 'POST', body: { reason } })
      await load()
    } catch (err) {
      handleErr(err)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div>
      <div className="row-between">
        <h1>申请审批</h1>
      </div>

      {error && <div className="alert alert-error">{error}</div>}

      {/* 授权同步异常卡片 */}
      <div className="card">
        <div className="row-between">
          <h2 style={{ margin: 0 }}>授权同步异常</h2>
          <div className="actions" style={{ marginTop: 0 }}>
            <button className="btn-ghost btn-sm btn-stable" disabled={retryBusy} onClick={() => void onRetrySync()}>
              <span className="btn-face" data-hidden={retryBusy}>重试同步</span>
              <span className="btn-face" data-hidden={!retryBusy}>重试中…</span>
            </button>
            {failedGrants.length > 0 && (
              <button className="btn-ghost btn-sm" onClick={() => setFailedExpanded((v) => !v)}>
                {failedExpanded ? '收起' : '展开详情'}
              </button>
            )}
          </div>
        </div>
        <div style={{ marginTop: 12 }}>
          {failedLoading ? (
            <div className="muted">加载中…</div>
          ) : (
            <div className={`stat ${failedGrants.length > 0 ? 'stat-warn' : ''}`} style={{ display: 'inline-block', padding: '12px 24px' }}>
              <div className="label">待补偿 / 失败数</div>
              <div className="value">{failedGrants.length}</div>
            </div>
          )}
        </div>
        {retryMsg && <div className="alert alert-ok" style={{ marginTop: 12 }}>{retryMsg}</div>}
        {failedExpanded && failedGrants.length > 0 && (
          <table style={{ marginTop: 12 }}>
            <thead>
              <tr>
                <th>系统</th>
                <th>消费者</th>
                <th>模型</th>
                <th>路由</th>
                <th>同步态</th>
                <th>错误信息</th>
              </tr>
            </thead>
            <tbody>
              {failedGrants.map((g) => (
                <tr key={g.id}>
                  <td>
                    {g.system_id != null ? <Link href={`/admin/systems/${g.system_id}`}>{g.system ?? '—'}</Link> : (g.system ?? '—')}
                  </td>
                  <td className="muted">{g.consumer_name ?? '—'}</td>
                  <td>{g.model_key ?? '—'}</td>
                  <td className="muted">{g.route_name ?? '—'}</td>
                  <td>
                    <span className={`badge ${g.sync_state === 'failed' ? 'badge-failed' : 'badge-grant-pending'}`}>
                      {g.sync_state === 'failed' ? '失败' : '待同步'}
                    </span>
                  </td>
                  <td className="muted">{g.last_sync_error ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* 待审批申请（系统当前权限 → 本次变更） */}
      <div className="card">
        <h2>待审批申请（{apps.length}）</h2>
        {loading ? (
          <div className="muted">加载中…</div>
        ) : apps.length === 0 ? (
          <div className="muted">暂无待审批申请。</div>
        ) : (
          apps.map((a) => (
            <div key={a.id} style={{ borderBottom: '1px solid rgba(0,0,0,0.08)', padding: '12px 0' }}>
              <div className="row-between">
                <div>
                  <strong>{requestTypeLabel(a.request_type)}</strong>{' '}
                  <span className="muted">
                    #{a.id} · 申请人（工号）{a.applicant_empno} · {fmtTime(a.created_at)}
                  </span>
                </div>
                <div className="actions" style={{ marginTop: 0 }}>
                  <Link className="btn btn-ghost btn-sm" href={`/admin/systems/${a.system_id}`}>
                    系统详情
                  </Link>
                  <button className="btn-sm" disabled={busyId === a.id} onClick={() => void onApprove(a)}>
                    通过
                  </button>
                  <button className="btn-ghost btn-sm" disabled={busyId === a.id} onClick={() => void onReject(a.id)}>
                    驳回
                  </button>
                </div>
              </div>
              <div style={{ marginTop: 6 }}>
                归属系统：{a.system_snapshot.name}（{a.system_snapshot.system_code}）· 负责人（工号）：{a.system_snapshot.owner_empnos.join('、') || '—'}
                {a.system_status === 'pending' && (
                  <span className="badge badge-pending" style={{ marginLeft: 8 }}>
                    新系统待确认
                  </span>
                )}
                {a.system_status && <span style={{ marginLeft: 8 }}><SystemStatusBadge status={a.system_status} /></span>}
              </div>
              <div className="grid-2" style={{ marginTop: 8, gap: 12 }}>
                <div>
                  <div className="muted">系统当前权限</div>
                  {a.current_grants.length === 0 ? (
                    <div className="field-hint">（暂无）</div>
                  ) : (
                    <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
                      {a.current_grants.map((g) => (
                        <li key={g.model_id}>
                          {g.display_name ?? g.model_key ?? `#${g.model_id}`}{' '}
                          <StatusBadge status={g.status} />{' '}
                          <span className="muted">{g.expires_at ? `到期 ${g.expires_at.slice(0, 10)}` : '长期'}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <div>
                  <div className="muted">本次变更</div>
                  <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
                    {a.items.map((i) => (
                      <li key={i.model_id}>
                        {i.display_name ?? i.model_key ?? `#${i.model_id}`}{' '}
                        <span className="muted">
                          {a.request_type === 'revoke' ? '撤销' : i.requested_expires_at ? `到期 ${i.requested_expires_at.slice(0, 10)}` : '长期'}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
              <div className="muted" style={{ marginTop: 4 }}>
                场景：{a.scenario}
                {a.remark && ` · 备注：${a.remark}`}
              </div>
            </div>
          ))
        )}
      </div>

      {approved && (
        <div className="modal-backdrop">
          <div className="modal">
            <h2>审批通过</h2>
            <div className="alert alert-ok">
              系统 #{approved.systemId} 的消费者 <strong>{approved.consumerName}</strong>{' '}
              {approved.firstActivated ? '已首次开通网关身份' : '权限已更新'}。
            </div>
            {approved.syncPending && (
              <div className="alert alert-info">网关同步待处理，稍后可在系统详情页查看同步结果；如失败可在本页「授权同步异常」重试。</div>
            )}
            {approved.firstActivated && (
              <div className="field-hint">
                首次开通的 APIKEY 不在本响应展示，请在系统详情页点击「显示明文 Key」按需查看并线下转交。
              </div>
            )}
            <div className="actions">
              <Link className="btn" href={`/admin/systems/${approved.systemId}`}>
                前往系统详情
              </Link>
              <button className="btn-ghost" onClick={() => setApproved(null)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
