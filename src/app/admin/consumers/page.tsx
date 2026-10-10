'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { adminApi, ApiError, clearToken } from '../../components/api'
import { StatusBadge } from '../../components/StatusBadge'

interface ConsumerRow {
  id: number
  application_id: number
  consumer_name: string
  credential_mask: string
  validity_type: 'long' | 'short'
  status: 'active' | 'expired' | 'revoked'
  issued_at: string
  expires_at: string | null
  revoked_at: string | null
  higress_synced: number
}

export default function ConsumersPage() {
  const router = useRouter()
  const [rows, setRows] = useState<ConsumerRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<number | null>(null)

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
      const r = await adminApi<{ consumers: ConsumerRow[] }>('/api/admin/consumers')
      setRows(r.consumers)
    } catch (err) {
      handleErr(err)
    } finally {
      setLoading(false)
    }
  }, [handleErr])

  useEffect(() => {
    void load()
  }, [load])

  async function onRevoke(c: ConsumerRow) {
    if (!globalThis.confirm(`确认吊销 ${c.consumer_name}？该 APIKEY 将立即失效。`)) return
    setBusyId(c.id)
    try {
      await adminApi(`/api/admin/consumers/${c.id}/revoke`, { method: 'POST' })
      await load()
    } catch (err) {
      handleErr(err)
    } finally {
      setBusyId(null)
    }
  }

  async function onRenew(c: ConsumerRow) {
    const validTo = globalThis.prompt('请输入新的到期日期（YYYY-MM-DD）：')
    if (!validTo) return
    setBusyId(c.id)
    try {
      await adminApi(`/api/admin/consumers/${c.id}/renew`, { method: 'POST', body: { validTo } })
      await load()
    } catch (err) {
      handleErr(err)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div>
      <h1>消费者管理</h1>
      {error && <div className="alert alert-error">{error}</div>}
      <div className="card">
        {loading ? (
          <div className="muted">加载中…</div>
        ) : rows.length === 0 ? (
          <div className="muted">暂无消费者。</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>消费者</th>
                <th>密钥（掩码）</th>
                <th>有效期</th>
                <th>状态</th>
                <th>到期时刻</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c.id}>
                  <td>
                    <a href={`/admin/consumers/${c.id}`}>{c.consumer_name}</a>
                  </td>
                  <td className="muted">{c.credential_mask}</td>
                  <td>{c.validity_type === 'long' ? '长期' : '短期'}</td>
                  <td>
                    <StatusBadge status={c.status} />
                  </td>
                  <td>{c.expires_at ?? <span className="muted">—</span>}</td>
                  <td>
                    <div className="actions" style={{ marginTop: 0 }}>
                      <a className="btn btn-ghost btn-sm" href={`/admin/consumers/${c.id}`}>
                        用量详情
                      </a>
                      {c.status === 'active' && c.validity_type === 'short' && (
                        <button className="btn-ghost btn-sm" disabled={busyId === c.id} onClick={() => onRenew(c)}>
                          续期
                        </button>
                      )}
                      {c.status === 'active' && (
                        <button className="btn-danger btn-sm" disabled={busyId === c.id} onClick={() => onRevoke(c)}>
                          失效
                        </button>
                      )}
                    </div>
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
