'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { adminApi, ApiError, clearToken } from '../../components/api'
import { SystemStatusBadge } from '../../components/StatusBadge'

interface SystemRow {
  id: number
  system_code: string
  name: string
  owner_name: string
  owner_empno: string
  status: 'pending' | 'active' | 'disabled'
  disabled_reason: string | null
  created_at: string
  updated_at: string
}

const STATUS_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'pending', label: '待确认' },
  { value: 'active', label: '已启用' },
  { value: 'disabled', label: '已停用' },
] as const

/** ISO(UTC) → 'YYYY-MM-DD'。仅客户端渲染，无水合风险。 */
function fmtDate(iso: string | null): string {
  return iso ? iso.slice(0, 10) : '—'
}

export default function SystemsPage() {
  const router = useRouter()
  const [rows, setRows] = useState<SystemRow[]>([])
  const [statusFilter, setStatusFilter] = useState<string>('all')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const qs = statusFilter === 'all' ? '' : `?status=${encodeURIComponent(statusFilter)}`
      const r = await adminApi<{ systems: SystemRow[] }>(`/api/admin/systems${qs}`)
      setRows(r.systems)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearToken()
        router.replace('/admin/login')
        return
      }
      setError(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [statusFilter, router])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <div>
      <div className="row-between">
        <h1>系统管理</h1>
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
      <p className="subtitle">每个业务系统对应唯一网关身份（消费者）与一份当前模型权限。点击系统查看身份、权限、申请历史与用量。</p>

      {error && <div className="alert alert-error">{error}</div>}

      <div className="card">
        {loading ? (
          <div className="muted">加载中…</div>
        ) : rows.length === 0 ? (
          <div className="muted">暂无系统。</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>系统名称</th>
                <th>系统编码</th>
                <th>负责人</th>
                <th>状态</th>
                <th>建档时间</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => (
                <tr key={s.id}>
                  <td>
                    <a href={`/admin/systems/${s.id}`}>{s.name}</a>
                  </td>
                  <td className="muted">{s.system_code}</td>
                  <td>
                    {s.owner_name}
                    <div className="muted">{s.owner_empno}</div>
                  </td>
                  <td>
                    <SystemStatusBadge status={s.status} />
                    {s.status === 'disabled' && s.disabled_reason && (
                      <div className="muted">{s.disabled_reason}</div>
                    )}
                  </td>
                  <td>{fmtDate(s.created_at)}</td>
                  <td>
                    <a className="btn btn-ghost btn-sm" href={`/admin/systems/${s.id}`}>
                      详情
                    </a>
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
