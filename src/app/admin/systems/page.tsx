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
  // 新建系统表单（建档已收归管理端）：showForm 控制展开，字段对齐 newSystemSchema。
  const [showForm, setShowForm] = useState(false)
  const [newSys, setNewSys] = useState({ system_code: '', name: '', owner_name: '', owner_empno: '' })
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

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

  const setField =
    (k: keyof typeof newSys) => (e: React.ChangeEvent<HTMLInputElement>) =>
      setNewSys((f) => ({ ...f, [k]: e.target.value }))

  async function onCreate(e: React.FormEvent) {
    e.preventDefault()
    setFormError(null)
    setSubmitting(true)
    try {
      await adminApi('/api/admin/systems', { method: 'POST', body: { ...newSys } })
      setShowForm(false)
      setNewSys({ system_code: '', name: '', owner_name: '', owner_empno: '' })
      // 新系统恒为 active：若当前筛选非 all 会看不到它，切回 all（触发 useEffect 以 all 重载）；
      // 已是 all 时 setStatusFilter 同值不触发重载，故显式 load()。
      if (statusFilter !== 'all') setStatusFilter('all')
      else await load()
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearToken()
        router.replace('/admin/login')
        return
      }
      setFormError(err instanceof ApiError ? err.message : '创建失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div>
      <div className="row-between">
        <h1>系统管理</h1>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-sm"
            disabled={submitting}
            onClick={() => {
              setShowForm((v) => !v)
              setFormError(null)
            }}
          >
            {showForm ? '收起' : '新建系统'}
          </button>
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
      </div>
      <p className="subtitle">每个业务系统对应唯一网关身份（消费者）与一份当前模型权限。点击系统查看身份、权限、申请历史与用量。</p>

      {showForm && (
        <div className="card">
          <h2>新建系统</h2>
          <div className="field-hint" style={{ marginBottom: 8 }}>
            建档后系统即为「已启用」，可立即在其详情页授予模型权限；系统编码唯一、创建后不可变，仅限字母/数字/ . _ -（将统一转大写）。
          </div>
          {formError && <div className="alert alert-error">{formError}</div>}
          <form onSubmit={onCreate}>
            <div className="grid-2" style={{ gap: 12 }}>
              <div>
                <label>系统编码</label>
                <input type="text" value={newSys.system_code} onChange={setField('system_code')} placeholder="唯一，创建后不可变" required />
              </div>
              <div>
                <label>系统名称</label>
                <input type="text" value={newSys.name} onChange={setField('name')} required />
              </div>
              <div>
                <label>负责人姓名</label>
                <input type="text" value={newSys.owner_name} onChange={setField('owner_name')} required />
              </div>
              <div>
                <label>负责人工号</label>
                <input type="text" value={newSys.owner_empno} onChange={setField('owner_empno')} required />
              </div>
            </div>
            <div className="actions">
              <button type="submit" disabled={submitting}>
                {submitting ? '创建中…' : '创建'}
              </button>
              <button
                type="button"
                className="btn-ghost"
                disabled={submitting}
                onClick={() => {
                  setShowForm(false)
                  setFormError(null)
                }}
              >
                取消
              </button>
            </div>
          </form>
        </div>
      )}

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
