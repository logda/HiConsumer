'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, ApiError } from './components/api'
import { StatusBadge, requestTypeLabel } from './components/StatusBadge'
import { submitApplicationSchema, type SubmitApplicationInput } from '@/lib/validation/applicationSchema'

interface ModelOption {
  id: number
  model_key: string
  display_name: string
}
interface SystemOption {
  id: number
  system_code: string
  name: string
  status: 'pending' | 'active'
}
/** GET /api/applications 公开行（方案§7）：系统摘要 + 明细摘要，无任何密钥/内部审批字段。 */
interface ItemView {
  model_id: number
  model_key: string | null
  display_name: string | null
  requested_expires_at: string | null
}
interface ApplicationRowView {
  id: number
  applicant_name: string
  applicant_empno: string
  request_type: 'add' | 'renew' | 'revoke'
  status: string
  scenario: string
  remark: string
  created_at: string
  system: { id: number; system_code: string; name: string }
  items: ItemView[]
}
interface ListResponse {
  applications: ApplicationRowView[]
  total: number
  page: number
  pageSize: number
}

const STATUS_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'pending', label: '待审批' },
  { value: 'approved', label: '已通过' },
  { value: 'rejected', label: '已驳回' },
  { value: 'cancelled', label: '已撤回' },
] as const

const REQUEST_TYPES = [
  { value: 'add', label: '新增权限' },
  { value: 'renew', label: '续期' },
  { value: 'revoke', label: '撤销' },
] as const

const PAGE_SIZE = 20

function fmtTime(iso: string): string {
  return iso.replace('T', ' ').slice(0, 16)
}

export default function ApplicantPortal() {
  const [models, setModels] = useState<ModelOption[]>([])
  const [systems, setSystems] = useState<SystemOption[]>([])
  // 归属系统：已有系统 system_id 或新系统资料二选一（共享 schema refine 约束）。
  const [systemMode, setSystemMode] = useState<'existing' | 'new'>('existing')
  const [systemId, setSystemId] = useState<string>('')
  const [newSystem, setNewSystem] = useState({ system_code: '', name: '', owner_name: '', owner_empno: '' })
  const [requestType, setRequestType] = useState<'add' | 'renew' | 'revoke'>('add')
  const [form, setForm] = useState({ applicant_name: '', applicant_empno: '', scenario: '', remark: '' })
  const [selected, setSelected] = useState<number[]>([])
  // 每个已选模型的申请到期日（'' = 长期）；撤销不看期限。
  const [expiry, setExpiry] = useState<Record<number, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [submitted, setSubmitted] = useState(false)

  // 公开看板
  const [rows, setRows] = useState<ApplicationRowView[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [statusFilter, setStatusFilter] = useState<string>('all')
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState<string | null>(null)
  const [today, setToday] = useState('')

  useEffect(() => {
    setToday(new Date().toISOString().slice(0, 10))
    api<{ models: ModelOption[] }>('/api/models?enabled=1')
      .then((r) => setModels(r.models))
      .catch(() => setFormError('模型目录加载失败，请稍后重试'))
    api<{ systems: SystemOption[] }>('/api/systems')
      .then((r) => {
        setSystems(r.systems)
        if (r.systems.length === 0) setSystemMode('new')
      })
      .catch(() => setFormError('系统列表加载失败，请稍后重试'))
  }, [])

  const loadBoard = useCallback(async () => {
    setListLoading(true)
    setListError(null)
    try {
      const qs = `status=${encodeURIComponent(statusFilter)}&page=${page}&pageSize=${PAGE_SIZE}`
      const r = await api<ListResponse>(`/api/applications?${qs}`)
      setRows(r.applications)
      setTotal(r.total)
    } catch (err) {
      setListError(err instanceof ApiError ? err.message : '加载失败，请稍后重试')
    } finally {
      setListLoading(false)
    }
  }, [statusFilter, page])

  useEffect(() => {
    void loadBoard()
  }, [loadBoard])

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }))
  const setNew = (k: keyof typeof newSystem) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setNewSystem((f) => ({ ...f, [k]: e.target.value }))

  const toggleModel = (id: number) =>
    setSelected((s) => (s.includes(id) ? s.filter((m) => m !== id) : [...s, id]))

  // 组装提交体（对齐共享 schema）：撤销不带期限；长期用 null 表达。
  const payload = useMemo<SubmitApplicationInput | null>(() => {
    const items = selected.map((id) => ({
      model_id: id,
      requested_expires_at: requestType === 'revoke' ? null : expiry[id] ? expiry[id] : null,
    }))
    const base = {
      request_type: requestType,
      applicant_name: form.applicant_name,
      applicant_empno: form.applicant_empno,
      scenario: form.scenario,
      remark: form.remark || undefined,
      items,
    }
    const withSystem =
      systemMode === 'existing'
        ? { ...base, system_id: systemId ? Number(systemId) : undefined }
        : { ...base, new_system: newSystem }
    return withSystem as unknown as SubmitApplicationInput
  }, [selected, expiry, requestType, form, systemMode, systemId, newSystem])

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    setFormError(null)
    setSubmitted(false)
    // 前后端一致校验：先用共享 Zod schema 拦截，服务端仍做最终校验（到期未来性/模型可用性/编码唯一）。
    const parsed = submitApplicationSchema.safeParse(payload)
    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? '请检查申请内容')
      return
    }
    setSubmitting(true)
    try {
      await api('/api/applications', { method: 'POST', body: parsed.data })
      setSubmitted(true)
      setSelected([])
      setExpiry({})
      if (page !== 1) setPage(1)
      else void loadBoard()
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : '提交失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  return (
    <div className="container">
      <h1>大模型 APIKEY 申请门户</h1>
      <p className="subtitle">
        一个业务系统对应一份长期网关身份与 Key；后续模型新增/续期/撤销都不会产生新的 Key。提交后由管理员审批。
        <a href="/admin/login" style={{ marginLeft: 8 }}>
          管理员登录 →
        </a>
      </p>

      <div className="card">
        <h2>填写申请</h2>
        {formError && <div className="alert alert-error">{formError}</div>}
        {submitted && (
          <div className="alert alert-ok">申请已提交！管理员审批通过后，APIKEY 由其线下转交，请留意通知。</div>
        )}
        <form onSubmit={onSubmit}>
          <label>归属系统</label>
          <div className="radio-row">
            <label>
              <input type="radio" name="sm" checked={systemMode === 'existing'} onChange={() => setSystemMode('existing')} disabled={systems.length === 0} />
              选择已有系统
            </label>
            <label>
              <input type="radio" name="sm" checked={systemMode === 'new'} onChange={() => setSystemMode('new')} />
              新系统（首次申请，管理员核实建档）
            </label>
          </div>

          {systemMode === 'existing' ? (
            <>
              <label>已有系统</label>
              <select value={systemId} onChange={(e) => setSystemId(e.target.value)}>
                <option value="">请选择…</option>
                {systems.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}（{s.system_code}）{s.status === 'pending' ? ' · 待确认' : ''}
                  </option>
                ))}
              </select>
            </>
          ) : (
            <div className="grid-2" style={{ gap: 12 }}>
              <div>
                <label>系统编码</label>
                <input type="text" value={newSystem.system_code} onChange={setNew('system_code')} placeholder="唯一，创建后不可变" />
              </div>
              <div>
                <label>系统名称</label>
                <input type="text" value={newSystem.name} onChange={setNew('name')} />
              </div>
              <div>
                <label>负责人姓名</label>
                <input type="text" value={newSystem.owner_name} onChange={setNew('owner_name')} />
              </div>
              <div>
                <label>负责人工号</label>
                <input type="text" value={newSystem.owner_empno} onChange={setNew('owner_empno')} />
              </div>
            </div>
          )}

          <label>申请类型</label>
          <div className="radio-row">
            {REQUEST_TYPES.map((t) => (
              <label key={t.value}>
                <input type="radio" name="rt" checked={requestType === t.value} onChange={() => setRequestType(t.value)} />
                {t.label}
              </label>
            ))}
          </div>
          <div className="field-hint">
            新增：当前无有效权限时申请；续期：延长现有限期权限（不可缩短）；撤销：提前收回权限。
          </div>

          <label>申请人名称</label>
          <input type="text" value={form.applicant_name} onChange={set('applicant_name')} />
          <label>申请人工号</label>
          <input type="text" value={form.applicant_empno} onChange={set('applicant_empno')} />
          <label>业务场景简述</label>
          <textarea value={form.scenario} onChange={set('scenario')} />

          <label>模型明细（可多选，逐项设置到期日）</label>
          {models.length === 0 ? (
            <div className="muted">暂无可选模型，请联系管理员在后台配置。</div>
          ) : (
            <div>
              {models.map((m) => (
                <div key={m.id} className="row-between" style={{ padding: '4px 0', borderBottom: '1px solid rgba(0,0,0,0.06)' }}>
                  <label style={{ margin: 0 }}>
                    <input type="checkbox" checked={selected.includes(m.id)} onChange={() => toggleModel(m.id)} />
                    {m.display_name}
                    <span className="field-hint">（{m.model_key}）</span>
                  </label>
                  {selected.includes(m.id) && requestType !== 'revoke' && (
                    <label style={{ margin: 0 }}>
                      到期{' '}
                      <input
                        type="date"
                        min={today}
                        value={expiry[m.id] ?? ''}
                        onChange={(e) => setExpiry((x) => ({ ...x, [m.id]: e.target.value }))}
                      />
                      <span className="field-hint">留空 = 长期</span>
                    </label>
                  )}
                </div>
              ))}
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
        <div className="row-between" style={{ marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>所有申请记录</h2>
          <label style={{ margin: 0 }}>
            状态{' '}
            <select
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value)
                setPage(1)
              }}
            >
              {STATUS_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        {listError && <div className="alert alert-error">{listError}</div>}

        {listLoading ? (
          <div className="muted">加载中…</div>
        ) : rows.length === 0 ? (
          <div className="muted">暂无申请记录。</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>申请人</th>
                <th>系统</th>
                <th>类型</th>
                <th>模型 / 期限</th>
                <th>状态</th>
                <th>场景 / 备注</th>
                <th>提交时间</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => (
                <tr key={a.id}>
                  <td>
                    {a.applicant_name}
                    <div className="muted">{a.applicant_empno}</div>
                  </td>
                  <td>
                    {a.system.name}
                    <div className="muted">{a.system.system_code}</div>
                  </td>
                  <td>{requestTypeLabel(a.request_type)}</td>
                  <td>
                    {a.items.map((i) => (
                      <div key={i.model_id}>
                        {i.display_name ?? i.model_key ?? `#${i.model_id}`}{' '}
                        <span className="muted">
                          {a.request_type === 'revoke' ? '撤销' : i.requested_expires_at ? i.requested_expires_at.slice(0, 10) : '长期'}
                        </span>
                      </div>
                    ))}
                  </td>
                  <td>
                    <StatusBadge status={a.status} />
                  </td>
                  <td>
                    {a.scenario}
                    {a.remark && <div className="muted">备注：{a.remark}</div>}
                  </td>
                  <td>{fmtTime(a.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <div className="row-between" style={{ marginTop: 12 }}>
          <span className="muted">
            第 {page}/{totalPages} 页，共 {total} 条
          </span>
          <div className="actions" style={{ marginTop: 0 }}>
            <button type="button" className="btn-ghost btn-sm" disabled={listLoading || page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
              上一页
            </button>
            <button type="button" className="btn-ghost btn-sm" disabled={listLoading || page >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>
              下一页
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
