'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { adminApi, ApiError, clearToken } from '../../components/api'
import { StatusBadge } from '../../components/StatusBadge'

interface SystemRequestRow {
  id: number
  system_code: string
  name: string
  owner_empnos: string[]
  applicant_empno: string
  reason: string
  status: 'pending' | 'approved' | 'rejected'
  created_at: string
  decided_at: string | null
  decided_by: string | null
  reject_reason: string | null
  system_id: number | null
}

const STATUS_OPTIONS = [
  { value: 'pending', label: '待审批' },
  { value: 'all', label: '全部' },
  { value: 'approved', label: '已通过' },
  { value: 'rejected', label: '已驳回' },
] as const

/** ISO(UTC) → 'YYYY-MM-DD HH:mm'。仅客户端渲染，无水合风险。 */
function fmtTime(iso: string | null): string {
  return iso ? iso.replace('T', ' ').slice(0, 16) : '—'
}

export default function SystemRequestsPage() {
  const router = useRouter()
  const [rows, setRows] = useState<SystemRequestRow[]>([])
  const [statusFilter, setStatusFilter] = useState<string>('pending')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [ok, setOk] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<number | null>(null)

  const handleErr = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) {
        clearToken()
        router.replace('/admin/login')
        return
      }
      setError(err instanceof ApiError ? err.message : '操作失败')
    },
    [router],
  )

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const qs = statusFilter === 'all' ? '' : `?status=${encodeURIComponent(statusFilter)}`
      const r = await adminApi<{ requests: SystemRequestRow[] }>(`/api/admin/system-requests${qs}`)
      setRows(r.requests)
    } catch (err) {
      handleErr(err)
    } finally {
      setLoading(false)
    }
  }, [statusFilter, handleErr])

  useEffect(() => {
    void load()
  }, [load])

  async function onApprove(r: SystemRequestRow) {
    setBusyId(r.id)
    setError(null)
    setOk(null)
    try {
      await adminApi<{ systemId: number }>(`/api/admin/system-requests/${r.id}/approve`, { method: 'POST' })
      setOk(`已创建系统「${r.name}」（编码 ${r.system_code}），可在系统管理中为其授予模型权限。`)
      await load()
    } catch (err) {
      handleErr(err)
    } finally {
      setBusyId(null)
    }
  }

  async function onReject(r: SystemRequestRow) {
    const reason = globalThis.prompt('请输入驳回原因：')
    if (reason === null) return
    setBusyId(r.id)
    setError(null)
    setOk(null)
    try {
      await adminApi(`/api/admin/system-requests/${r.id}/reject`, { method: 'POST', body: { reason } })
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
        <h1>系统申请审批</h1>
        <label style={{ margin: 0 }}>
          状态{' '}
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            {STATUS_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="subtitle">用户在「我的系统」提交的新建系统申请；审批通过即创建系统（负责人为申请填写的工号）。</p>
      {error && <div className="alert alert-error">{error}</div>}
      {ok && <div className="alert alert-ok">{ok}</div>}

      <div className="card">
        {loading ? (
          <div className="muted">加载中…</div>
        ) : rows.length === 0 ? (
          <div className="muted">暂无申请。</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>系统</th>
                <th>申请人</th>
                <th>负责人</th>
                <th>申请理由</th>
                <th>状态</th>
                <th>提交时间</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>
                    {r.status === 'approved' && r.system_id ? (
                      <a href={`/admin/systems/${r.system_id}`}>{r.name}</a>
                    ) : (
                      r.name
                    )}
                    <div className="muted">{r.system_code}</div>
                  </td>
                  <td>{r.applicant_empno}</td>
                  <td title={r.owner_empnos.join(', ')}>{r.owner_empnos.join(', ')}</td>
                  <td>
                    {r.reason || '—'}
                    {r.status === 'rejected' && r.reject_reason && (
                      <div className="muted">驳回原因：{r.reject_reason}</div>
                    )}
                  </td>
                  <td>
                    <StatusBadge status={r.status} />
                    {r.decided_by && (
                      <div className="muted">
                        {r.decided_by} · {fmtTime(r.decided_at)}
                      </div>
                    )}
                  </td>
                  <td>{fmtTime(r.created_at)}</td>
                  <td>
                    {r.status === 'pending' && (
                      <div className="actions" style={{ marginTop: 0 }}>
                        <button className="btn btn-sm" disabled={busyId === r.id} onClick={() => void onApprove(r)}>
                          通过
                        </button>
                        <button className="btn btn-ghost btn-sm" disabled={busyId === r.id} onClick={() => void onReject(r)}>
                          驳回
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
