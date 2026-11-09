'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { adminApi, ApiError, clearToken } from '../../components/api'
import { SystemStatusBadge } from '../../components/StatusBadge'

interface SystemRow {
  id: number
  system_code: string
  name: string
  owner_empnos: string[]
  status: 'pending' | 'active' | 'disabled'
  origin: 'platform' | 'external'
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
  // 新建系统表单（建档已收归管理端）：showForm 控制展开，字段对齐 newSystemSchema；
  // 多负责人以逗号/空格分隔输入，提交时 split 成 owner_empnos 数组（姓名退场：仅工号）。
  const [showForm, setShowForm] = useState(false)
  const [newSys, setNewSys] = useState({ system_code: '', name: '', owner_empnos: '' })
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  // 导入外部消费者（只读外部接入）：showImport 控制展开，字段对齐 externalImportSchema。
  const [showImport, setShowImport] = useState(false)
  const [extConsumers, setExtConsumers] = useState<{ name: string }[]>([])
  const [extLoading, setExtLoading] = useState(false)
  const [extError, setExtError] = useState<string | null>(null)
  const [importForm, setImportForm] = useState({ consumer_name: '', system_code: '', name: '', owner_empnos: '' })
  const [importing, setImporting] = useState(false)
  const [importError, setImportError] = useState<string | null>(null)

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

  // 拉取 Higress 上尚未认领的消费者，供导入卡片下拉选择；401 走登录跳转，其余（含 502）显示为 extError。
  const loadExternal = useCallback(async () => {
    setExtLoading(true)
    setExtError(null)
    try {
      const r = await adminApi<{ consumers: { name: string }[] }>('/api/admin/external-consumers')
      setExtConsumers(r.consumers)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearToken()
        router.replace('/admin/login')
        return
      }
      setExtError(err instanceof ApiError ? err.message : '拉取外部消费者列表失败')
    } finally {
      setExtLoading(false)
    }
  }, [router])

  /** 多值工号输入 → 去空白数组（逗号/中英文逗号/空格分隔）。 */
  const splitEmpnos = (raw: string): string[] =>
    raw.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean)

  const setField =
    (k: keyof typeof newSys) => (e: React.ChangeEvent<HTMLInputElement>) =>
      setNewSys((f) => ({ ...f, [k]: e.target.value }))

  const setImportField =
    (k: keyof typeof importForm) => (e: React.ChangeEvent<HTMLInputElement>) =>
      setImportForm((f) => ({ ...f, [k]: e.target.value }))

  async function onCreate(e: React.FormEvent) {
    e.preventDefault()
    setFormError(null)
    setSubmitting(true)
    try {
      await adminApi('/api/admin/systems', {
        method: 'POST',
        body: { system_code: newSys.system_code, name: newSys.name, owner_empnos: splitEmpnos(newSys.owner_empnos) },
      })
      setShowForm(false)
      setNewSys({ system_code: '', name: '', owner_empnos: '' })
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

  async function onImport(e: React.FormEvent) {
    e.preventDefault()
    setImportError(null)
    setImporting(true)
    try {
      await adminApi('/api/admin/external-consumers/import', {
        method: 'POST',
        body: { ...importForm, owner_empnos: splitEmpnos(importForm.owner_empnos) },
      })
      setShowImport(false)
      setImportForm({ consumer_name: '', system_code: '', name: '', owner_empnos: '' })
      // 导入的外部系统恒为 active（见 importExternalConsumer）：与 onCreate 相同的筛选回退逻辑，确保新行可见。
      if (statusFilter !== 'all') setStatusFilter('all')
      else await load()
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearToken()
        router.replace('/admin/login')
        return
      }
      setImportError(err instanceof ApiError ? err.message : '导入失败，请稍后重试')
    } finally {
      setImporting(false)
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
              setShowImport(false)
              setFormError(null)
            }}
          >
            {showForm ? '收起' : '新建系统'}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={importing}
            onClick={() => {
              const next = !showImport
              setShowImport(next)
              setShowForm(false)
              setImportError(null)
              if (next) void loadExternal()
            }}
          >
            {showImport ? '收起' : '导入外部消费者'}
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
                <label>负责人工号（多个用逗号或空格分隔）</label>
                <input
                  type="text"
                  value={newSys.owner_empnos}
                  onChange={setField('owner_empnos')}
                  placeholder="如：E1001, E1002"
                  required
                />
              </div>
            </div>
            <div className="actions">
              <button type="submit" disabled={submitting} className="btn-stable">
                <span className="btn-face" data-hidden={submitting}>创建</span>
                <span className="btn-face" data-hidden={!submitting}>创建中…</span>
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

      {showImport && (
        <div className="card">
          <h2>导入外部消费者</h2>
          <div className="field-hint" style={{ marginBottom: 8 }}>
            导入后该系统为只读外部接入：仅归属展示用量，平台不管理其权限与凭证。
          </div>
          {importError && <div className="alert alert-error">{importError}</div>}
          {extError ? (
            <div className="alert alert-error">{extError}</div>
          ) : extLoading ? (
            <div className="muted">加载可认领消费者…</div>
          ) : extConsumers.length === 0 ? (
            <div className="muted">无可认领的外部消费者。</div>
          ) : (
            <form onSubmit={onImport}>
              <label>网关消费者（Higress 现有身份）</label>
              <select
                value={importForm.consumer_name}
                onChange={(e) => setImportForm((f) => ({ ...f, consumer_name: e.target.value }))}
                disabled={importing}
                required
              >
                <option value="">请选择消费者</option>
                {extConsumers.map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.name}
                  </option>
                ))}
              </select>
              <div className="grid-2" style={{ gap: 12, marginTop: 8 }}>
                <div>
                  <label>系统编码</label>
                  <input type="text" value={importForm.system_code} onChange={setImportField('system_code')} placeholder="唯一，创建后不可变" required />
                </div>
                <div>
                  <label>系统名称</label>
                  <input type="text" value={importForm.name} onChange={setImportField('name')} required />
                </div>
                <div>
                  <label>负责人工号（多个用逗号或空格分隔）</label>
                  <input
                    type="text"
                    value={importForm.owner_empnos}
                    onChange={setImportField('owner_empnos')}
                    placeholder="如：E1001, E1002"
                    required
                  />
                </div>
              </div>
              <div className="actions">
                <button type="submit" disabled={importing} className="btn-stable">
                  <span className="btn-face" data-hidden={importing}>导入</span>
                  <span className="btn-face" data-hidden={!importing}>导入中…</span>
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={importing}
                  onClick={() => {
                    setShowImport(false)
                    setImportForm({ consumer_name: '', system_code: '', name: '', owner_empnos: '' })
                    setImportError(null)
                  }}
                >
                  取消
                </button>
              </div>
            </form>
          )}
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
                    <Link href={`/admin/systems/${s.id}`}>{s.name}</Link>
                    {s.origin === 'external' && (
                      <span className="muted" style={{ marginLeft: 6, fontSize: 12 }}>
                        外部
                      </span>
                    )}
                  </td>
                  <td className="muted">{s.system_code}</td>
                  <td title={s.owner_empnos.join(', ')}>
                    {s.owner_empnos.length > 0 ? (
                      <>
                        {s.owner_empnos.slice(0, 3).join(', ')}
                        {s.owner_empnos.length > 3 && (
                          <span className="muted"> 等 {s.owner_empnos.length} 人</span>
                        )}
                      </>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td>
                    <SystemStatusBadge status={s.status} />
                    {s.status === 'disabled' && s.disabled_reason && (
                      <div className="muted">{s.disabled_reason}</div>
                    )}
                  </td>
                  <td>{fmtDate(s.created_at)}</td>
                  <td>
                    <Link className="btn btn-ghost btn-sm" href={`/admin/systems/${s.id}`}>
                      详情
                    </Link>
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
