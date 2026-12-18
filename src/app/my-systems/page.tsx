'use client'

/**
 * 「我的系统」页（方案§5.2/§5.4）：登录用户查看自己负责的系统与消费者状态，
 * 并按需揭示/复制自己系统的明文 API Key（替代管理员线下转交）；弹层内按管理端配置的
 * 网关地址生成 CURL 验证示例，支持一键复制；管理端未配置网关地址时留输入槽位由用户自行填写。
 * 页面下方可提交新建系统申请（管理员审批）。
 * 身份由统一应用网关注入（X-Employeenum）；401 = 绕过网关直连，只留提示。
 */
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { api, ApiError } from '../components/api'
import { SystemStatusBadge, StatusBadge } from '../components/StatusBadge'
import { buildCurlExample } from '../components/curlExample'
import { systemRequestSchema } from '@/lib/validation/applicationSchema'
import { gatewayUrlSchema } from '@/lib/validation/settingsSchema'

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
  /** 当前有效权限对应的模型名，供 CURL 示例选择。 */
  model_keys: string[]
}
/** GET /api/me/system-requests 行：本人提交的新建系统申请。 */
interface SystemRequestRow {
  id: number
  system_code: string
  name: string
  owner_empnos: string[]
  reason: string
  status: 'pending' | 'approved' | 'rejected'
  reject_reason: string | null
  created_at: string
  system_id: number | null
}

/** consumer 生命周期中文标签：reserved 未开通（尚无 Key）/ active 生效中 / revoked 已吊销。 */
const CONSUMER_LABELS: Record<string, string> = { reserved: '未开通', active: '生效中', revoked: '已吊销' }
const CONSUMER_BADGE: Record<string, string> = { reserved: 'badge-pending', active: 'badge-active', revoked: 'badge-revoked' }

function fmtTime(iso: string | null): string {
  return iso ? iso.replace('T', ' ').slice(0, 16) : '—'
}

/** 多值工号输入 → 去空白数组（逗号/中英文逗号/空格分隔）。 */
function splitEmpnos(raw: string): string[] {
  return raw.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean)
}

export default function MySystemsPage() {
  const [systems, setSystems] = useState<MySystem[]>([])
  const [loading, setLoading] = useState(true)
  const [authFailed, setAuthFailed] = useState(false)
  const [listError, setListError] = useState<string | null>(null)

  // 揭示弹层状态：目标 consumer 与揭示结果，以及按已授权模型生成 CURL 示例。
  const [revealFor, setRevealFor] = useState<ConsumerSummary | null>(null)
  const [revealModels, setRevealModels] = useState<string[]>([])
  const [revealing, setRevealing] = useState(false)
  const [revealError, setRevealError] = useState<string | null>(null)
  const [credential, setCredential] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [gatewayUrl, setGatewayUrl] = useState<string | null>(null)
  // 管理端未配置网关地址时，由用户自行填写（仅前端使用，不落库）。
  const [customGateway, setCustomGateway] = useState('')
  const [curlModel, setCurlModel] = useState('')
  const [curlCopied, setCurlCopied] = useState(false)

  // 新建系统申请（管理员审批）：表单 + 本人申请列表。
  const [empno, setEmpno] = useState('')
  const [showSysReq, setShowSysReq] = useState(false)
  const [sysReqForm, setSysReqForm] = useState({ system_code: '', name: '', owner_empnos: '', reason: '' })
  const [sysReqSubmitting, setSysReqSubmitting] = useState(false)
  const [sysReqError, setSysReqError] = useState<string | null>(null)
  const [sysReqOk, setSysReqOk] = useState<string | null>(null)
  const [sysReqs, setSysReqs] = useState<SystemRequestRow[]>([])
  const [sysReqsError, setSysReqsError] = useState<string | null>(null)

  useEffect(() => {
    api<{ systems: MySystem[] }>('/api/me/systems')
      .then((r) => setSystems(r.systems))
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) setAuthFailed(true)
        else setListError(err instanceof ApiError ? err.message : '加载失败，请稍后重试')
      })
      .finally(() => setLoading(false))
    api<{ gateway_url: string | null }>('/api/me/gateway')
      .then((r) => setGatewayUrl(r.gateway_url))
      .catch(() => setGatewayUrl(null))
    api<{ empno: string }>('/api/me')
      .then((r) => {
        setEmpno(r.empno)
        setSysReqForm((f) => ({ ...f, owner_empnos: f.owner_empnos || r.empno }))
      })
      .catch(() => undefined)
    void loadSysReqs()
  }, [])

  async function loadSysReqs() {
    try {
      const r = await api<{ requests: SystemRequestRow[] }>('/api/me/system-requests')
      setSysReqs(r.requests)
      setSysReqsError(null)
    } catch (err) {
      setSysReqsError(err instanceof ApiError ? err.message : '申请记录加载失败，请稍后重试')
    }
  }

  async function onSubmitSysReq(e: React.FormEvent) {
    e.preventDefault()
    setSysReqError(null)
    setSysReqOk(null)
    const parsed = systemRequestSchema.safeParse({
      system_code: sysReqForm.system_code,
      name: sysReqForm.name,
      owner_empnos: splitEmpnos(sysReqForm.owner_empnos),
      reason: sysReqForm.reason || undefined,
    })
    if (!parsed.success) {
      setSysReqError(parsed.error.issues[0]?.message ?? '请检查申请内容')
      return
    }
    setSysReqSubmitting(true)
    try {
      await api('/api/me/system-requests', { method: 'POST', body: parsed.data })
      setSysReqOk('申请已提交，管理员审批通过后系统将自动创建。')
      setSysReqForm({ system_code: '', name: '', owner_empnos: empno, reason: '' })
      setShowSysReq(false)
      await loadSysReqs()
    } catch (err) {
      setSysReqError(err instanceof ApiError ? err.message : '提交失败，请稍后重试')
    } finally {
      setSysReqSubmitting(false)
    }
  }

  async function openReveal(s: MySystem) {
    if (!s.consumer) return
    setRevealFor(s.consumer)
    setRevealModels(s.model_keys)
    setCurlModel(s.model_keys[0] ?? '')
    setCredential(null)
    setRevealError(null)
    setCopied(false)
    setCurlCopied(false)
    setCustomGateway('')
    setRevealing(true)
    try {
      const r = await api<{ consumer_name: string; credential: string | null }>(
        `/api/me/consumers/${s.consumer.id}/credential`,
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
    setRevealModels([])
    setCredential(null)
    setRevealError(null)
    setCopied(false)
    setCurlCopied(false)
    setCustomGateway('')
  }

  async function copyText(text: string, onDone: (ok: boolean) => void) {
    try {
      await navigator.clipboard.writeText(text)
      onDone(true)
    } catch {
      onDone(false)
    }
  }

  const parsedCustomGateway = gatewayUrlSchema.safeParse(customGateway)
  const effectiveGatewayUrl = gatewayUrl ?? (parsedCustomGateway.success ? parsedCustomGateway.data : null)
  const curlExample =
    effectiveGatewayUrl && credential && curlModel
      ? buildCurlExample({ gatewayUrl: effectiveGatewayUrl, apiKey: credential, modelKey: curlModel })
      : null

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
            <div className="muted">
              暂无你负责的系统，可点击下方「申请新建系统」提交申请，或联系管理员将你添加为系统负责人。
            </div>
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
                        <button type="button" className="btn-ghost btn-sm" onClick={() => void openReveal(s)}>
                          查看 Key / CURL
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

      {!authFailed && (
        <div className="card">
          <div className="row-between" style={{ marginBottom: 8 }}>
            <h2 style={{ margin: 0 }}>申请新建系统</h2>
            <button
              type="button"
              className="btn btn-sm"
              disabled={sysReqSubmitting}
              onClick={() => {
                setShowSysReq((v) => !v)
                setSysReqError(null)
              }}
            >
              {showSysReq ? '收起' : '申请新建系统'}
            </button>
          </div>
          <div className="field-hint">提交后由管理员审批，审批通过即创建系统；系统编码唯一、创建后不可变，仅限字母/数字与 . _ -（将统一转大写）。</div>
          {sysReqOk && <div className="alert alert-ok">{sysReqOk}</div>}
          {showSysReq && (
            <form onSubmit={onSubmitSysReq} style={{ marginTop: 12 }}>
              {sysReqError && <div className="alert alert-error">{sysReqError}</div>}
              <div className="grid-2" style={{ gap: 12 }}>
                <div>
                  <label>系统编码</label>
                  <input
                    type="text"
                    value={sysReqForm.system_code}
                    onChange={(e) => setSysReqForm((f) => ({ ...f, system_code: e.target.value }))}
                    placeholder="唯一，创建后不可变"
                    required
                  />
                </div>
                <div>
                  <label>系统名称</label>
                  <input
                    type="text"
                    value={sysReqForm.name}
                    onChange={(e) => setSysReqForm((f) => ({ ...f, name: e.target.value }))}
                    required
                  />
                </div>
                <div>
                  <label>负责人工号（多个用逗号或空格分隔）</label>
                  <input
                    type="text"
                    value={sysReqForm.owner_empnos}
                    onChange={(e) => setSysReqForm((f) => ({ ...f, owner_empnos: e.target.value }))}
                    placeholder="如：E1001, E1002"
                    required
                  />
                </div>
                <div>
                  <label>申请理由</label>
                  <textarea
                    value={sysReqForm.reason}
                    onChange={(e) => setSysReqForm((f) => ({ ...f, reason: e.target.value }))}
                    placeholder="业务用途、需要使用的模型等"
                  />
                </div>
              </div>
              <div className="actions">
                <button type="submit" disabled={sysReqSubmitting} className="btn-stable">
                  <span className="btn-face" data-hidden={sysReqSubmitting}>提交申请</span>
                  <span className="btn-face" data-hidden={!sysReqSubmitting}>提交中…</span>
                </button>
              </div>
            </form>
          )}

          <h2 style={{ marginTop: 20, fontSize: 15 }}>我的系统申请</h2>
          {sysReqsError && <div className="alert alert-error">{sysReqsError}</div>}
          {sysReqs.length === 0 && !sysReqsError ? (
            <div className="muted">暂无申请记录。</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>系统</th>
                  <th>负责人</th>
                  <th>申请理由</th>
                  <th>状态</th>
                  <th>提交时间</th>
                </tr>
              </thead>
              <tbody>
                {sysReqs.map((r) => (
                  <tr key={r.id}>
                    <td>
                      {r.name}
                      <div className="muted">{r.system_code}</div>
                    </td>
                    <td>{r.owner_empnos.join(', ')}</td>
                    <td>
                      {r.reason || '—'}
                      {r.status === 'rejected' && r.reject_reason && (
                        <div className="alert alert-error" style={{ marginTop: 4 }}>
                          驳回原因：{r.reject_reason}
                        </div>
                      )}
                    </td>
                    <td>
                      <StatusBadge status={r.status} />
                    </td>
                    <td>{fmtTime(r.created_at)}</td>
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
            <h2 style={{ marginTop: 0 }}>查看 API Key</h2>            <p className="muted">消费者：{revealFor.consumer_name}</p>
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
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={() => void copyText(credential, (ok) => setCopied(ok))}
                    >
                      {copied ? '已复制' : '复制'}
                    </button>
                  </div>
                  <p className="field-hint">请妥善保管，泄露风险自担；页面刷新后不再显示。</p>

                  <h2 style={{ marginTop: 20 }}>CURL 验证示例</h2>
                  {!gatewayUrl && (
                    <div style={{ marginBottom: 8 }}>
                      <label>
                        网关地址（管理员尚未配置，请自行填写 Higress 网关地址）
                        <input
                          type="text"
                          inputMode="url"
                          value={customGateway}
                          onChange={(e) => {
                            setCustomGateway(e.target.value)
                            setCurlCopied(false)
                          }}
                          placeholder="http://higress-gateway.higress-system.svc.cluster.local:8080"
                        />
                      </label>
                      {!parsedCustomGateway.success && (
                        <div className="alert alert-error">
                          {parsedCustomGateway.error.issues[0]?.message ?? '网关地址须为 http(s):// 开头的合法 URL'}
                        </div>
                      )}
                    </div>
                  )}
                  {revealModels.length === 0 ? (
                    <div className="muted">该系统暂无已授权的模型，请先在申请门户申请模型权限。</div>
                  ) : (
                    <>
                      <label>
                        模型
                        <select
                          value={curlModel}
                          onChange={(e) => {
                            setCurlModel(e.target.value)
                            setCurlCopied(false)
                          }}
                        >
                          {revealModels.map((k) => (
                            <option key={k} value={k}>
                              {k}
                            </option>
                          ))}
                        </select>
                      </label>
                      {!effectiveGatewayUrl ? (
                        <div className="muted">填写网关地址后即可生成示例。</div>
                      ) : (
                        curlExample && (
                        <>
                          <pre className="code-block">{curlExample}</pre>
                          <div className="row-between">
                            <span className="field-hint">示例已填入当前 Key，可直接在终端执行验证网关连通性。</span>
                            <button
                              type="button"
                              className="btn-ghost btn-sm"
                              onClick={() => void copyText(curlExample, (ok) => setCurlCopied(ok))}
                            >
                              {curlCopied ? '已复制' : '一键复制 CURL'}
                            </button>
                          </div>
                        </>
                        )
                      )}
                    </>
                  )}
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
