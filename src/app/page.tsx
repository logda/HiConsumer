'use client'

import { useEffect, useState } from 'react'
import { api, ApiError } from './components/api'
import { StatusBadge, statusLabel } from './components/StatusBadge'

interface ModelOption {
  model_key: string
  display_name: string
}
interface StatusView {
  status: string
  business_system: string
  validity_type: string
  expires_at: string | null
  credential_mask: string | null
  consumer_status: 'active' | 'expired' | 'revoked' | null
}

export default function ApplicantPortal() {
  // 申请表单状态
  const [models, setModels] = useState<ModelOption[]>([])
  const [form, setForm] = useState({
    applicant_name: '',
    applicant_empno: '',
    business_system: '',
    scenario: '',
    remark: '',
    validity_type: 'short' as 'long' | 'short',
    valid_from: '',
    valid_to: '',
  })
  const [selected, setSelected] = useState<string[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [applyCode, setApplyCode] = useState<string | null>(null)

  // 查状态
  const [code, setCode] = useState('')
  const [status, setStatus] = useState<StatusView | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [looking, setLooking] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  // 生效/到期日期的 min（今天，UTC 日界）；挂载后再取，避免 SSR/CSR 水合不一致。
  const [today, setToday] = useState('')

  useEffect(() => {
    setToday(new Date().toISOString().slice(0, 10))
    api<{ models: ModelOption[] }>('/api/models?enabled=1')
      .then((r) => setModels(r.models))
      .catch(() => setFormError('模型目录加载失败，请稍后重试'))
  }, [])

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }))

  const toggleModel = (key: string) =>
    setSelected((s) => (s.includes(key) ? s.filter((m) => m !== key) : [...s, key]))

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    setFormError(null)
    setApplyCode(null)
    if (selected.length === 0) {
      setFormError('请至少选择一个模型型号')
      return
    }
    if (form.validity_type === 'short' && (!form.valid_from || !form.valid_to)) {
      setFormError('短期申请须填写有效期起止日期')
      return
    }
    setSubmitting(true)
    try {
      const r = await api<{ applyCode: string }>('/api/applications', {
        method: 'POST',
        body: {
          ...form,
          models: selected,
          valid_from: form.validity_type === 'short' ? form.valid_from : null,
          valid_to: form.validity_type === 'short' ? form.valid_to : null,
        },
      })
      setApplyCode(r.applyCode)
      setCode(r.applyCode)
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : '提交失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }

  async function onLookup(e: React.FormEvent) {
    e.preventDefault()
    setStatusError(null)
    setStatus(null)
    const c = code.trim()
    if (!c) {
      setStatusError('请输入申请码')
      return
    }
    setLooking(true)
    try {
      const view = await api<StatusView>(`/api/applications/status?code=${encodeURIComponent(c)}`)
      setStatus(view)
    } catch (err) {
      setStatusError(err instanceof ApiError ? err.message : '查询失败，请稍后重试')
    } finally {
      setLooking(false)
    }
  }

  // 撤回（仅 pending 可撤）：凭申请码调 cancel，成功后刷新状态区。
  async function onCancel() {
    if (!status) return
    if (!window.confirm('确认撤回该申请？撤回后如需使用须重新提交。')) return
    setCancelling(true)
    setStatusError(null)
    const c = code.trim()
    try {
      await api('/api/applications/cancel', { method: 'POST', body: { code: c } })
      const view = await api<StatusView>(`/api/applications/status?code=${encodeURIComponent(c)}`)
      setStatus(view)
    } catch (err) {
      setStatusError(err instanceof ApiError ? err.message : '撤回失败，请稍后重试')
    } finally {
      setCancelling(false)
    }
  }

  return (
    <div className="container">
      <h1>大模型 APIKEY 申请门户</h1>
      <p className="subtitle">
        提交申请后由管理员审批发放。APIKEY 由管理员线下转交，本门户不展示明文密钥。
        <a href="/admin/login" style={{ marginLeft: 8 }}>
          管理员登录 →
        </a>
      </p>

      <div className="grid-2">
        <div className="card">
          <h2>填写申请</h2>
          {formError && <div className="alert alert-error">{formError}</div>}
          {applyCode && (
            <div className="alert alert-ok">
              申请已提交！请牢记您的申请码（用于查询进度）：
              <div className="credential-box" style={{ marginTop: 8 }}>
                {applyCode}
              </div>
            </div>
          )}
          <form onSubmit={onSubmit}>
            <label>申请人名称</label>
            <input type="text" value={form.applicant_name} onChange={set('applicant_name')} required />
            <label>申请人工号</label>
            <input type="text" value={form.applicant_empno} onChange={set('applicant_empno')} required />
            <label>业务系统名称</label>
            <input type="text" value={form.business_system} onChange={set('business_system')} required />
            <label>业务场景简述</label>
            <textarea value={form.scenario} onChange={set('scenario')} required />

            <label>申请的模型型号（可多选）</label>
            {models.length === 0 ? (
              <div className="muted">暂无可选模型，请联系管理员在后台配置。</div>
            ) : (
              <div className="checkbox-row">
                {models.map((m) => (
                  <label key={m.model_key}>
                    <input type="checkbox" checked={selected.includes(m.model_key)} onChange={() => toggleModel(m.model_key)} />
                    {m.display_name}
                    <span className="field-hint">({m.model_key})</span>
                  </label>
                ))}
              </div>
            )}

            <label>有效期类型</label>
            <div className="radio-row">
              <label>
                <input type="radio" name="vt" checked={form.validity_type === 'short'} onChange={() => setForm((f) => ({ ...f, validity_type: 'short' }))} />
                短期（选择区间，到期自动失效）
              </label>
              <label>
                <input type="radio" name="vt" checked={form.validity_type === 'long'} onChange={() => setForm((f) => ({ ...f, validity_type: 'long' }))} />
                长期（长期有效）
              </label>
            </div>

            {form.validity_type === 'short' && (
              <div className="grid-2" style={{ gap: 12 }}>
                <div>
                  <label>生效日期</label>
                  <input type="date" value={form.valid_from} onChange={set('valid_from')} min={today} />
                  <div className="field-hint">仅作登记；到期自动失效以下方「到期日期」为准</div>
                </div>
                <div>
                  <label>到期日期</label>
                  <input type="date" value={form.valid_to} onChange={set('valid_to')} min={form.valid_from || today} />
                </div>
              </div>
            )}

            <label>备注</label>
            <textarea value={form.remark} onChange={set('remark')} />

            <div className="actions">
              <button type="submit" disabled={submitting}>
                {submitting ? '提交中…' : '提交申请'}
              </button>
            </div>
          </form>
        </div>

        <div className="card">
          <h2>查询申请状态</h2>
          <form onSubmit={onLookup}>
            <label>申请码</label>
            <input type="text" value={code} onChange={(e) => setCode(e.target.value)} placeholder="提交申请后获得的 apply_code" />
            <div className="actions">
              <button type="submit" className="btn-ghost" disabled={looking}>
                {looking ? '查询中…' : '查询'}
              </button>
            </div>
          </form>
          {statusError && <div className="alert alert-error">{statusError}</div>}
          {status && (
            <div style={{ marginTop: 16 }}>
              <table>
                <tbody>
                  <tr>
                    <th>申请状态</th>
                    <td>
                      <StatusBadge status={status.status} />
                    </td>
                  </tr>
                  <tr>
                    <th>业务系统</th>
                    <td>{status.business_system}</td>
                  </tr>
                  <tr>
                    <th>有效期类型</th>
                    <td>{status.validity_type === 'long' ? '长期有效' : '短期'}</td>
                  </tr>
                  <tr>
                    <th>密钥状态</th>
                    <td>
                      {status.consumer_status ? <StatusBadge status={status.consumer_status} /> : <span className="muted">尚未发放</span>}
                    </td>
                  </tr>
                  <tr>
                    <th>到期时刻</th>
                    <td>{status.expires_at ?? <span className="muted">长期有效 / 未发放</span>}</td>
                  </tr>
                  <tr>
                    <th>密钥（掩码）</th>
                    <td>{status.credential_mask ?? <span className="muted">未发放</span>}</td>
                  </tr>
                </tbody>
              </table>
              {status.status === 'approved' && (
                <div className="alert alert-info" style={{ marginTop: 12 }}>
                  申请已通过。完整 APIKEY 由管理员线下转交，本页仅展示掩码（{statusLabel(status.consumer_status)}）。
                </div>
              )}
              {status.status === 'pending' && (
                <div className="actions" style={{ marginTop: 12 }}>
                  <button type="button" className="btn-ghost" onClick={onCancel} disabled={cancelling}>
                    {cancelling ? '撤回中…' : '撤回申请'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
