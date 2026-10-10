'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { adminApi, ApiError, clearToken } from '../components/api'

interface ApplicationRow {
  id: number
  apply_code: string
  applicant_name: string
  applicant_empno: string
  business_system: string
  scenario: string
  models: string[]
  remark: string
  validity_type: 'long' | 'short'
  valid_from: string | null
  valid_to: string | null
  status: string
  created_at: string
}
interface Overview {
  topN: { consumerName: string; total: number }[]
  byBusinessSystem: { businessSystem: string; total: number }[]
  expiringSoon: { id: number; consumer_name: string; expires_at: string | null; business_system: string | null }[]
}
interface Issued {
  credential: string
  consumerName: string
}

export default function AdminHome() {
  const router = useRouter()
  const [apps, setApps] = useState<ApplicationRow[]>([])
  const [overview, setOverview] = useState<Overview | null>(null)
  const [statsWindow, setStatsWindow] = useState('30d')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [issued, setIssued] = useState<Issued | null>(null)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [copyMsg, setCopyMsg] = useState<string | null>(null)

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
      const [a, o] = await Promise.all([
        adminApi<{ applications: ApplicationRow[] }>('/api/admin/applications?status=pending'),
        adminApi<Overview>(`/api/admin/overview?window=${encodeURIComponent(statsWindow)}`),
      ])
      setApps(a.applications)
      setOverview(o)
    } catch (err) {
      handleErr(err)
    } finally {
      setLoading(false)
    }
  }, [statsWindow, handleErr])

  useEffect(() => {
    void load()
  }, [load])

  async function onApprove(id: number) {
    // M4：与驳回/吊销对齐，签发前二次确认（签发会在网关创建凭证，明文仅显示一次）。
    if (!globalThis.confirm('确认通过该申请？将向网关签发 APIKEY，明文密钥仅显示一次。')) return
    setBusyId(id)
    setError(null)
    try {
      const r = await adminApi<Issued>(`/api/admin/applications/${id}/approve`, { method: 'POST' })
      setCopyMsg(null)
      setIssued(r)
      await load()
    } catch (err) {
      handleErr(err)
    } finally {
      setBusyId(null)
    }
  }

  // M3：复制明文密钥并给出成功/失败反馈；clipboard 不可用（非安全上下文）时提示手动选中复制。
  async function onCopy() {
    if (!issued) return
    try {
      await navigator.clipboard.writeText(issued.credential)
      setCopyMsg('已复制到剪贴板')
    } catch {
      setCopyMsg('自动复制失败，请手动选中密钥文本复制')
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
        <h1>审批队列 / 总览</h1>
        <label style={{ margin: 0 }}>
          统计窗口{' '}
          <select value={statsWindow} onChange={(e) => setStatsWindow(e.target.value)}>
            <option value="1d">近 1 天</option>
            <option value="7d">近 7 天</option>
            <option value="30d">近 30 天</option>
          </select>
        </label>
      </div>

      {error && <div className="alert alert-error">{error}</div>}

      <div className="card">
        <h2>待审批申请（{apps.length}）</h2>
        {loading ? (
          <div className="muted">加载中…</div>
        ) : apps.length === 0 ? (
          <div className="muted">暂无待审批申请。</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>申请人</th>
                <th>业务系统</th>
                <th>模型</th>
                <th>有效期</th>
                <th>场景 / 备注</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {apps.map((a) => (
                <tr key={a.id}>
                  <td>
                    {a.applicant_name}
                    <div className="muted">{a.applicant_empno}</div>
                    <div className="muted" style={{ fontSize: 12 }}>
                      {a.apply_code}
                    </div>
                  </td>
                  <td>{a.business_system}</td>
                  <td>{a.models.join(', ')}</td>
                  <td>
                    {a.validity_type === 'long' ? (
                      '长期'
                    ) : (
                      <>
                        {a.valid_from} ~ {a.valid_to}
                      </>
                    )}
                  </td>
                  <td>
                    {a.scenario}
                    {a.remark && <div className="muted">备注：{a.remark}</div>}
                  </td>
                  <td>
                    <div className="actions" style={{ marginTop: 0 }}>
                      <button className="btn-sm" disabled={busyId === a.id} onClick={() => onApprove(a.id)}>
                        通过
                      </button>
                      <button className="btn-ghost btn-sm" disabled={busyId === a.id} onClick={() => onReject(a.id)}>
                        驳回
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {overview && (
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
              <h2>按业务系统用量</h2>
              {overview.byBusinessSystem.length === 0 ? (
                <div className="muted">窗口内无数据。</div>
              ) : (
                <table>
                  <tbody>
                    {overview.byBusinessSystem.map((b) => (
                      <tr key={b.businessSystem}>
                        <td>{b.businessSystem}</td>
                        <td style={{ textAlign: 'right' }}>{b.total.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>

          <div className="card">
            <h2>即将到期（7 天内）</h2>
            {overview.expiringSoon.length === 0 ? (
              <div className="muted">近期无到期消费者。</div>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>消费者</th>
                    <th>业务系统</th>
                    <th>到期时刻</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {overview.expiringSoon.map((c) => (
                    <tr key={c.id}>
                      <td>{c.consumer_name}</td>
                      <td>{c.business_system ?? '—'}</td>
                      <td>{c.expires_at}</td>
                      <td>
                        <a className="btn btn-ghost btn-sm" href={`/admin/consumers/${c.id}`}>
                          查看 / 续期
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}

      {issued && (
        <div className="modal-backdrop">
          <div className="modal">
            <h2>审批通过 — APIKEY 仅显示一次</h2>
            <div className="alert alert-error">
              请立即复制并线下转交申请人。关闭后将无法再次查看完整密钥（数据库仅存掩码）。
            </div>
            <div className="muted">消费者名称</div>
            <div style={{ fontWeight: 600, marginBottom: 8 }}>{issued.consumerName}</div>
            <div className="muted">APIKEY</div>
            <div className="credential-box" style={{ userSelect: 'all' }}>
              {issued.credential}
            </div>
            <div className="actions">
              <button onClick={() => void onCopy()}>复制密钥</button>
              <button
                className="btn-ghost"
                onClick={() => {
                  setIssued(null)
                  setCopyMsg(null)
                }}
              >
                我已保存，关闭
              </button>
            </div>
            {copyMsg && (
              <div className="field-hint" style={{ marginTop: 8 }}>
                {copyMsg}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
