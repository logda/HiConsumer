'use client'

/**
 * 「我的系统」页（方案§5.2/§5.4）：登录用户查看自己负责的系统与消费者状态，
 * 并按需揭示/复制自己系统的明文 API Key（替代管理员线下转交）。
 * 身份由统一应用网关注入（X-Employeenum）；401 = 绕过网关直连，只留提示。
 */
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { api, ApiError } from '../components/api'
import { SystemStatusBadge } from '../components/StatusBadge'

interface ConsumerSummary {
  id: number
  consumer_name: string
  status: 'reserved' | 'active' | 'revoked'
  credential_mask: string | null
  issued_at: string | null
  sync_state: 'pending' | 'synced' | 'failed'
}
interface MySystem {
  id: number
  system_code: string
  name: string
  status: 'pending' | 'active' | 'disabled'
  consumer: ConsumerSummary | null
}

/** consumer 生命周期中文标签：reserved 未开通（尚无 Key）/ active 生效中 / revoked 已吊销。 */
const CONSUMER_LABELS: Record<string, string> = { reserved: '未开通', active: '生效中', revoked: '已吊销' }
const CONSUMER_BADGE: Record<string, string> = { reserved: 'badge-pending', active: 'badge-active', revoked: 'badge-revoked' }

function fmtTime(iso: string | null): string {
  return iso ? iso.replace('T', ' ').slice(0, 16) : '—'
}

export default function MySystemsPage() {
  const [systems, setSystems] = useState<MySystem[]>([])
  const [loading, setLoading] = useState(true)
  const [authFailed, setAuthFailed] = useState(false)
  const [listError, setListError] = useState<string | null>(null)

  // 揭示弹层状态：目标 consumer 与揭示结果。
  const [revealFor, setRevealFor] = useState<ConsumerSummary | null>(null)
  const [revealing, setRevealing] = useState(false)
  const [revealError, setRevealError] = useState<string | null>(null)
  const [credential, setCredential] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    api<{ systems: MySystem[] }>('/api/me/systems')
      .then((r) => setSystems(r.systems))
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) setAuthFailed(true)
        else setListError(err instanceof ApiError ? err.message : '加载失败，请稍后重试')
      })
      .finally(() => setLoading(false))
  }, [])

  async function openReveal(consumer: ConsumerSummary) {
    setRevealFor(consumer)
    setCredential(null)
    setRevealError(null)
    setCopied(false)
    setRevealing(true)
    try {
      const r = await api<{ consumer_name: string; credential: string | null }>(
        `/api/me/consumers/${consumer.id}/credential`,
      )
      setCredential(r.credential)
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) setRevealError('你不是该系统负责人')
      else if (err instanceof ApiError && err.status === 401) setRevealError('请通过统一应用网关访问本系统')
      else setRevealError(err instanceof ApiError ? err.message : '获取失败，请稍后重试')
    } finally {
      setRevealing(false)
    }
  }

  function closeReveal() {
    setRevealFor(null)
    setCredential(null)
    setRevealError(null)
    setCopied(false)
  }

  async function copyCredential() {
    if (!credential) return
    try {
      await navigator.clipboard.writeText(credential)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="container">
      <h1>我的系统</h1>
      <div className="row-between" style={{ marginBottom: 8 }}>
        <span className="muted">你作为负责人负责的业务系统与 API Key（身份由统一应用网关注入）。</span>
        <Link href="/">← 返回申请门户</Link>
      </div>

      {authFailed && (
        <div className="alert alert-error">请通过统一应用网关访问本系统（未检测到登录身份）。</div>
      )}
      {listError && <div className="alert alert-error">{listError}</div>}

      {!authFailed && (
        <div className="card">
          {loading ? (
            <div className="muted">加载中…</div>
          ) : systems.length === 0 ? (
            <div className="muted">暂无你负责的系统，请联系管理员将你添加为系统负责人。</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>系统</th>
                  <th>系统状态</th>
                  <th>消费者状态</th>
                  <th>API Key（掩码）</th>
                  <th>开通时间</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {systems.map((s) => (
                  <tr key={s.id}>
                    <td>
                      {s.name}
                      <div className="muted">{s.system_code}</div>
                    </td>
                    <td>
                      <SystemStatusBadge status={s.status} />
                    </td>
                    <td>
                      {s.consumer ? (
                        <span className={`badge ${CONSUMER_BADGE[s.consumer.status] ?? ''}`}>
                          {CONSUMER_LABELS[s.consumer.status] ?? s.consumer.status}
                        </span>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td>{s.consumer ? s.consumer.credential_mask ?? '—' : '—'}</td>
                    <td>{fmtTime(s.consumer?.issued_at ?? null)}</td>
                    <td>
                      {s.consumer ? (
                        <button type="button" className="btn-ghost btn-sm" onClick={() => void openReveal(s.consumer!)}>
                          查看 Key
                        </button>
                      ) : (
                        <span className="muted">未开通</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {revealFor && (
        <div className="modal-backdrop" onClick={closeReveal}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 style={{ marginTop: 0 }}>查看 API Key</h2>
            <p className="muted">消费者：{revealFor.consumer_name}</p>
            {revealing && <div className="muted">获取中…</div>}
            {revealError && <div className="alert alert-error">{revealError}</div>}
            {!revealError && !revealing && (
              credential === null ? (
                <div className="alert alert-error">该 Key 签发早于本次改造，无法在线找回，请联系管理员。</div>
              ) : (
                <>
                  <div className="row-between">
                    <code
                      style={{
                        padding: '8px 12px',
                        background: 'rgba(0,0,0,0.04)',
                        borderRadius: 6,
                        wordBreak: 'break-all',
                      }}
                    >
                      {credential}
                    </code>
                    <button type="button" className="btn-ghost btn-sm" onClick={() => void copyCredential()}>
                      {copied ? '已复制' : '复制'}
                    </button>
                  </div>
                  <p className="field-hint">请妥善保管，泄露风险自担；页面刷新后不再显示。</p>
                </>
              )
            )}
            <div className="actions">
              <button type="button" className="btn-stable" onClick={closeReveal}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
