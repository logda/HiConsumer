'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { adminApi, ApiError, clearToken } from '../../components/api'

interface ModelRow {
  id: number
  model_key: string
  display_name: string
  enabled: number
  sort_order: number
  created_at: string
  updated_at: string
}

export default function ModelsPage() {
  const router = useRouter()
  const [rows, setRows] = useState<ModelRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [ok, setOk] = useState<string | null>(null)
  const [form, setForm] = useState({ model_key: '', display_name: '', sort_order: '0' })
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
      const r = await adminApi<{ models: ModelRow[] }>('/api/admin/models')
      setRows(r.models)
    } catch (err) {
      handleErr(err)
    } finally {
      setLoading(false)
    }
  }, [handleErr])

  useEffect(() => {
    void load()
  }, [load])

  async function onAdd(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setOk(null)
    try {
      await adminApi('/api/admin/models', {
        method: 'POST',
        body: { model_key: form.model_key, display_name: form.display_name, sort_order: Number(form.sort_order) || 0 },
      })
      setForm({ model_key: '', display_name: '', sort_order: '0' })
      setOk('模型已保存')
      await load()
    } catch (err) {
      handleErr(err)
    }
  }

  async function onToggle(m: ModelRow) {
    setBusyId(m.id)
    setError(null)
    try {
      await adminApi(`/api/admin/models/${m.id}`, { method: 'PATCH', body: { enabled: m.enabled === 0 } })
      await load()
    } catch (err) {
      handleErr(err)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div>
      <h1>模型目录</h1>
      <p className="subtitle">此处配置的启用模型即申请表单可选项（仅登记，不做强制鉴权）。</p>
      {error && <div className="alert alert-error">{error}</div>}
      {ok && <div className="alert alert-ok">{ok}</div>}

      <div className="card">
        <h2>新增 / 更新模型</h2>
        <form onSubmit={onAdd}>
          <div className="grid-3">
            <div>
              <label>model_key</label>
              <input type="text" value={form.model_key} onChange={(e) => setForm((f) => ({ ...f, model_key: e.target.value }))} required placeholder="如 qwen-turbo" />
            </div>
            <div>
              <label>显示名</label>
              <input type="text" value={form.display_name} onChange={(e) => setForm((f) => ({ ...f, display_name: e.target.value }))} required placeholder="如 Qwen Turbo" />
            </div>
            <div>
              <label>排序</label>
              <input type="number" value={form.sort_order} onChange={(e) => setForm((f) => ({ ...f, sort_order: e.target.value }))} />
            </div>
          </div>
          <div className="actions">
            <button type="submit">保存</button>
          </div>
        </form>
      </div>

      <div className="card">
        <h2>已配置模型（{rows.length}）</h2>
        {loading ? (
          <div className="muted">加载中…</div>
        ) : rows.length === 0 ? (
          <div className="muted">暂无模型，请先新增。</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>model_key</th>
                <th>显示名</th>
                <th>排序</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((m) => (
                <tr key={m.id}>
                  <td>{m.model_key}</td>
                  <td>{m.display_name}</td>
                  <td>{m.sort_order}</td>
                  <td>
                    <span className={`badge ${m.enabled ? 'badge-active' : 'badge-expired'}`}>{m.enabled ? '启用' : '禁用'}</span>
                  </td>
                  <td>
                    <button className="btn-ghost btn-sm" disabled={busyId === m.id} onClick={() => onToggle(m)}>
                      {m.enabled ? '禁用' : '启用'}
                    </button>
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
