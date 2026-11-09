'use client'

import { useCallback, useEffect, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import Link from 'next/link'
import { adminApi, ApiError, clearToken } from '../../../components/api'
import { StatusBadge, SystemStatusBadge, requestTypeLabel } from '../../../components/StatusBadge'
import { SummaryStats, type UsageSummary } from '../../../components/UsageCharts'
import { StatsWindowSelect } from '../../../components/StatsWindowSelect'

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
interface ConsumerView {
  id: number
  system_id: number
  consumer_name: string
  credential_mask: string | null
  status: 'reserved' | 'active' | 'revoked'
  issued_at: string | null
  sync_state: 'pending' | 'synced' | 'failed'
  last_sync_error: string | null
  last_synced_at: string | null
}
interface GrantSnapshot {
  status: 'active' | 'revoked' | 'expired' | null
  expires_at: string | null
  version: number | null
}
interface GrantView {
  id: number
  consumer_id: number
  model_id: number
  model_key: string
  route_name: string | null
  status: 'active' | 'revoked' | 'expired'
  expires_at: string | null
  version: number
  sync_state: 'pending' | 'synced' | 'failed'
  last_sync_error: string | null
}
interface ItemView {
  id: number
  application_id: number
  model_id: number
  requested_expires_at: string | null
  before_snapshot: GrantSnapshot | null
  after_snapshot: GrantSnapshot | null
  grant_version: number | null
}
interface ApplicationView {
  id: number
  request_type: 'add' | 'renew' | 'revoke'
  applicant_empno: string
  scenario: string
  remark: string
  initiated_by: 'applicant' | 'admin'
  status: 'pending' | 'approved' | 'rejected' | 'cancelled'
  created_at: string
  decided_at: string | null
  decided_by: string | null
  reject_reason: string | null
  revoke_reason: string | null
  items: ItemView[]
}
interface DetailResp {
  system: SystemRow
  consumer: ConsumerView | null
  grants: GrantView[]
  applications: ApplicationView[]
}
interface MetricsResp {
  summary: UsageSummary
}
/** 模型目录行（GET /api/admin/models）；授权面板下拉仅列 enabled && route_name 项。 */
interface ModelRow {
  id: number
  model_key: string
  display_name: string
  route_name: string | null
  enabled: number
}

function fmtTime(iso: string | null): string {
  return iso ? iso.replace('T', ' ').slice(0, 16) : '—'
}
const SYNC_LABEL: Record<string, string> = { pending: '待同步', synced: '已同步', failed: '同步失败' }
const SYNC_BADGE: Record<string, string> = { pending: 'badge-grant-pending', synced: 'badge-synced', failed: 'badge-failed' }
function SyncBadge({ s }: { s: string }) {
  return <span className={`badge ${SYNC_BADGE[s] ?? ''}`}>{SYNC_LABEL[s] ?? s}</span>
}
/** 快照 → 一行可读文本：状态 + 到期（null=长期）。 */
function snapText(sn: GrantSnapshot | null): string {
  if (!sn || sn.status === null) return '无'
  const st = sn.status === 'active' ? '生效' : sn.status === 'revoked' ? '已撤销' : '已到期'
  return `${st} · ${sn.expires_at ? sn.expires_at.slice(0, 10) : '长期'}`
}

export default function SystemDetailPage() {
  const { id } = useParams<{ id: string }>()
  const router = useRouter()
  const [detail, setDetail] = useState<DetailResp | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // 明文按需揭示
  const [plainCred, setPlainCred] = useState<string | null>(null)
  const [revealState, setRevealState] = useState<'idle' | 'loading' | 'shown' | 'unavailable'>('idle')
  const [copyMsg, setCopyMsg] = useState<string | null>(null)
  // 负责人维护（多工号）：输入工号 + 添加/移除，PATCH { owner_empnos } 整体提交。
  const [ownerInput, setOwnerInput] = useState('')
  const [ownerBusy, setOwnerBusy] = useState(false)
  const [ownerError, setOwnerError] = useState<string | null>(null)
  // 用量
  const [metrics, setMetrics] = useState<MetricsResp | null>(null)
  const [statsWindow, setStatsWindow] = useState('30d')
  // 管理员授权面板（手动增/改期）
  const [models, setModels] = useState<ModelRow[]>([])
  const [grantModelId, setGrantModelId] = useState('')
  const [grantExpires, setGrantExpires] = useState('')
  const [grantReason, setGrantReason] = useState('')
  const [grantBusy, setGrantBusy] = useState(false)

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
    setPlainCred(null)
    setRevealState('idle')
    setCopyMsg(null)
    try {
      const d = await adminApi<DetailResp>(`/api/admin/systems/${id}`)
      setDetail(d)
    } catch (err) {
      handleErr(err)
    } finally {
      setLoading(false)
    }
  }, [id, handleErr])

  useEffect(() => {
    void load()
  }, [load])

  const loadModels = useCallback(async () => {
    try {
      const r = await adminApi<{ models: ModelRow[] }>('/api/admin/models')
      setModels(r.models)
    } catch (err) {
      handleErr(err)
    }
  }, [handleErr])

  useEffect(() => {
    void loadModels()
  }, [loadModels])

  const consumerId = detail?.consumer?.id ?? null

  const loadMetrics = useCallback(async () => {
    if (consumerId == null) {
      setMetrics(null)
      return
    }
    try {
      // 详情页仅保留用量概览摘要；完整趋势/分布图移入数据看板（SystemUsagePanel）。
      const m = await adminApi<MetricsResp>(
        `/api/admin/consumers/${consumerId}/metrics?window=${encodeURIComponent(statsWindow)}`,
      )
      setMetrics(m)
    } catch (err) {
      handleErr(err)
    }
  }, [consumerId, statsWindow, handleErr])

  useEffect(() => {
    void loadMetrics()
  }, [loadMetrics])

  async function onReveal() {
    if (consumerId == null) return
    setRevealState('loading')
    setCopyMsg(null)
    try {
      const r = await adminApi<{ credential: string | null }>(`/api/admin/consumers/${consumerId}/credential`)
      if (r.credential) {
        setPlainCred(r.credential)
        setRevealState('shown')
      } else {
        setRevealState('unavailable')
      }
    } catch (err) {
      setRevealState('idle')
      handleErr(err)
    }
  }

  async function onCopy() {
    if (!plainCred) return
    try {
      await navigator.clipboard.writeText(plainCred)
      setCopyMsg('已复制到剪贴板')
    } catch {
      setCopyMsg('自动复制失败，请手动选中密钥文本复制')
    }
  }

  async function onRevokeGrant(g: GrantView) {
    if (consumerId == null) return
    const reason = globalThis.prompt(`撤销 ${g.model_key} 的权限（生成管理员撤销单）：请输入原因`, '管理员撤销')
    if (reason === null) return
    setBusy(true)
    setError(null)
    try {
      await adminApi(`/api/admin/consumers/${consumerId}/grants/${g.id}/revoke`, { method: 'POST', body: { reason } })
      await load()
    } catch (err) {
      handleErr(err)
    } finally {
      setBusy(false)
    }
  }

  /** 管理员手动新增授权（授权面板提交）。到期日留空=长期。 */
  async function onSubmitGrant() {
    const modelId = Number(grantModelId)
    if (!Number.isInteger(modelId) || modelId <= 0) {
      setError('请选择要授权的模型')
      return
    }
    setGrantBusy(true)
    setError(null)
    try {
      await adminApi(`/api/admin/systems/${id}/grants`, {
        method: 'POST',
        body: { model_id: modelId, requested_expires_at: grantExpires || null, reason: grantReason.trim() },
      })
      setGrantReason('')
      setGrantModelId('')
      setGrantExpires('')
      await load()
    } catch (err) {
      handleErr(err)
    } finally {
      setGrantBusy(false)
    }
  }

  /** 管理员改期：prompt 输入新到期日（留空=长期），复用同一增/改期接口带该行 model_id。 */
  async function onRenewGrant(g: GrantView) {
    const input = globalThis.prompt(
      `修改 ${g.model_key} 的到期日（YYYY-MM-DD，留空=长期）：`,
      g.expires_at ? g.expires_at.slice(0, 10) : '',
    )
    if (input === null) return
    const date = input.trim()
    // 客户端即时校验格式（后端 adminGrantSchema 亦严格校验）：避免近似格式(如 '2026-1-5')往返报错。
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      setError('到期日须为 YYYY-MM-DD 格式（留空=长期）')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await adminApi(`/api/admin/systems/${id}/grants`, {
        method: 'POST',
        body: { model_id: g.model_id, requested_expires_at: date || null, reason: '管理员改期' },
      })
      await load()
    } catch (err) {
      handleErr(err)
    } finally {
      setBusy(false)
    }
  }

  async function onStatus(action: 'disable' | 'restore') {
    if (!detail) return
    const isExt = detail.system.origin === 'external'
    let reason = ''
    if (action === 'disable') {
      const promptText = isExt
        ? '停用仅影响本平台展示，不会改动网关侧消费者。请输入原因'
        : '停用系统（撤销网关身份、清理其受管路由准入，保留历史）：请输入原因'
      const r = globalThis.prompt(promptText)
      if (r === null) return
      reason = r.trim()
      if (!reason) {
        setError('停用必须填写原因')
        return
      }
    } else if (
      !globalThis.confirm(
        isExt ? '恢复该外部接入系统在本平台的展示？' : '恢复系统？将复用原身份与 Key，仅恢复仍有效的模型权限。',
      )
    )
      return
    setBusy(true)
    setError(null)
    try {
      await adminApi(`/api/admin/systems/${id}/status`, { method: 'POST', body: { action, reason } })
      await load()
    } catch (err) {
      handleErr(err)
    } finally {
      setBusy(false)
    }
  }

  /** 负责人整体替换：PATCH /api/admin/systems/[id] { owner_empnos }，成功后重载详情。 */
  async function patchOwners(empnos: string[]) {
    setOwnerBusy(true)
    setOwnerError(null)
    try {
      await adminApi(`/api/admin/systems/${id}`, { method: 'PATCH', body: { owner_empnos: empnos } })
      setOwnerInput('')
      await load()
    } catch (err) {
      handleErr(err)
    } finally {
      setOwnerBusy(false)
    }
  }

  function onAddOwner() {
    const empno = ownerInput.trim()
    if (!empno) {
      setOwnerError('请输入工号')
      return
    }
    if (detail?.system.owner_empnos.includes(empno)) {
      setOwnerError('该工号已是负责人')
      return
    }
    if (!detail) return
    void patchOwners([...detail.system.owner_empnos, empno])
  }

  function onRemoveOwner(empno: string) {
    if (!detail) return
    void patchOwners(detail.system.owner_empnos.filter((e) => e !== empno))
  }

  if (loading && !detail) return <div className="container muted">加载中…</div>
  if (!detail) return <div className="container">{error && <div className="alert alert-error">{error}</div>}</div>

  const { system, consumer, grants, applications } = detail
  // 外部接入系统只读：仅归属展示用量，平台不管理其权限与凭证（spec：仅用量归属展示 / 永久只读）。
  const isExternal = system.origin === 'external'
  // model_id → 当前权限版本，用于标记历史明细“已被后续变更替代”（方案§7）。
  const currentVersion = new Map<number, number>()
  for (const g of grants) currentVersion.set(g.model_id, g.version)
  const failedSync = grants.filter((g) => g.sync_state === 'failed')
  // 可授权模型：仅 enabled 且已绑定路由（与后端 adminUpsertGrant 校验一致）。
  const grantable = models.filter((m) => m.enabled && m.route_name)

  return (
    <div>
      <div className="row-between">
        <div>
          <Link href="/admin/systems" className="muted">
            ← 返回系统列表
          </Link>
          <h1>
            {system.name}
            {isExternal && (
              <span className="muted" style={{ marginLeft: 8, fontSize: 14, fontWeight: 400 }}>
                外部
              </span>
            )}
          </h1>
          <div className="muted">
            系统编码 {system.system_code} · 建档 {fmtTime(system.created_at)}
            {isExternal && ' · 外部接入（只读）'}
          </div>
        </div>
        <div className="actions" style={{ marginTop: 0 }}>
          <SystemStatusBadge status={system.status} />
          {system.status !== 'disabled' ? (
            <button className="btn-danger btn-sm" disabled={busy} onClick={() => void onStatus('disable')}>
              停用系统
            </button>
          ) : (
            <button className="btn-ghost btn-sm" disabled={busy} onClick={() => void onStatus('restore')}>
              恢复系统
            </button>
          )}
        </div>
      </div>

      {system.status === 'disabled' && system.disabled_reason && (
        <div className="alert alert-info">已停用：{system.disabled_reason}</div>
      )}
      {error && <div className="alert alert-error">{error}</div>}
      {failedSync.length > 0 && (
        <div className="alert alert-error">
          {failedSync.length} 项权限网关同步失败
          {consumer?.sync_state === 'failed' && '（含消费者开通）'}，可在「申请审批」页重试同步。
        </div>
      )}

      {/* 负责人（工号）维护：多负责人整体替换 */}
      <div className="card">
        <h2>负责人（工号）</h2>
        <div className="row-between">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
            {system.owner_empnos.length === 0 ? (
              <span className="muted">暂无负责人。</span>
            ) : (
              system.owner_empnos.map((e) => (
                <span key={e} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <span className="badge badge-active">{e}</span>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    style={{ padding: '0 8px' }}
                    disabled={ownerBusy}
                    onClick={() => onRemoveOwner(e)}
                    title={`移除 ${e}`}
                  >
                    ×
                  </button>
                </span>
              ))
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              type="text"
              value={ownerInput}
              onChange={(e) => setOwnerInput(e.target.value)}
              placeholder="输入工号，如 E1003"
              style={{ width: 160 }}
            />
            <button type="button" className="btn-sm" disabled={ownerBusy} onClick={onAddOwner}>
              添加
            </button>
          </div>
        </div>
        {ownerError && <div className="field-hint">{ownerError}</div>}
      </div>

      {/* 技术身份（消费者 / Key） */}
      <div className="card">
        <h2>网关身份（消费者）</h2>
        {isExternal ? (
          <>
            <div style={{ fontWeight: 600 }}>{consumer?.consumer_name ?? '—'}</div>
            <div className="muted" style={{ marginTop: 4 }}>
              外部接入：凭证由外部持有，平台不管理。
            </div>
          </>
        ) : !consumer ? (
          <div className="muted">尚未开通：首次申请审批通过后自动开通唯一身份与 Key。</div>
        ) : (
          <>
            <div className="row-between">
              <div>
                <div style={{ fontWeight: 600 }}>{consumer.consumer_name}</div>
                <div className="muted">
                  密钥（掩码）：{consumer.credential_mask ?? '—'} · 开通：{fmtTime(consumer.issued_at)}
                </div>
              </div>
              <div className="actions" style={{ marginTop: 0 }}>
                <StatusBadge status={consumer.status === 'reserved' ? 'pending' : consumer.status} />
                <SyncBadge s={consumer.sync_state} />
              </div>
            </div>
            {consumer.status === 'reserved' && (
              <div className="field-hint" style={{ marginTop: 8 }}>
                身份已预留但未开通（尚无可用 Key）；首次审批通过后开通。
              </div>
            )}
            {consumer.last_sync_error && (
              <div className="field-hint" style={{ marginTop: 8 }}>
                最后同步错误：{consumer.last_sync_error}
              </div>
            )}
            <div className="actions" style={{ marginTop: 8 }}>
              {revealState !== 'shown' && (
                <button
                  className="btn-ghost btn-sm btn-stable"
                  disabled={revealState === 'loading' || revealState === 'unavailable' || consumer.status === 'reserved'}
                  onClick={() => void onReveal()}
                >
                  <span className="btn-face" data-hidden={revealState !== 'idle'}>显示明文 Key</span>
                  <span className="btn-face" data-hidden={revealState !== 'loading'}>读取中…</span>
                  <span className="btn-face" data-hidden={revealState !== 'unavailable'}>明文不可用</span>
                </button>
              )}
              {revealState === 'shown' && plainCred && (
                <>
                  <button className="btn-sm" onClick={() => void onCopy()}>
                    复制
                  </button>
                  <button
                    className="btn-ghost btn-sm"
                    onClick={() => {
                      setPlainCred(null)
                      setRevealState('idle')
                      setCopyMsg(null)
                    }}
                  >
                    隐藏
                  </button>
                </>
              )}
            </div>
            {revealState === 'shown' && plainCred && (
              <div className="credential-box" style={{ userSelect: 'all', marginTop: 8 }}>
                {plainCred}
              </div>
            )}
            {revealState === 'unavailable' && (
              <div className="field-hint" style={{ marginTop: 8 }}>
                该密钥在本次改造前签发，明文未保存，无法找回。
              </div>
            )}
            {copyMsg && (
              <div className="field-hint" style={{ marginTop: 8 }}>
                {copyMsg}
              </div>
            )}
          </>
        )}
      </div>

      {/* 管理员授权面板：手动新增授权（留痕由后端生成 admin 发起的申请单）；外部接入系统只读，整块隐藏。 */}
      {!isExternal && (
      <div className="card">
        <h2>新增模型授权</h2>
        {system.status === 'disabled' ? (
          <div className="muted">系统已停用，不能新增或改期权限。</div>
        ) : grantable.length === 0 ? (
          <div className="muted">暂无可授权模型（需在「模型目录」启用并绑定路由）。</div>
        ) : (
          <>
            <div className="grid-2">
              <label>
                模型{' '}
                <select value={grantModelId} onChange={(e) => setGrantModelId(e.target.value)} disabled={grantBusy}>
                  <option value="">请选择模型</option>
                  {grantable.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.display_name}（{m.model_key}）
                    </option>
                  ))}
                </select>
              </label>
              <label>
                到期日（留空=长期）{' '}
                <input type="date" value={grantExpires} onChange={(e) => setGrantExpires(e.target.value)} disabled={grantBusy} />
              </label>
            </div>
            <label style={{ marginTop: 8 }}>
              原因/备注（可选）{' '}
              <input
                type="text"
                value={grantReason}
                onChange={(e) => setGrantReason(e.target.value)}
                disabled={grantBusy}
                placeholder="如：业务扩容临时授权"
              />
            </label>
            <div className="actions" style={{ marginTop: 8 }}>
              <button className="btn-sm btn-stable" disabled={grantBusy} onClick={() => void onSubmitGrant()}>
                <span className="btn-face" data-hidden={grantBusy}>授权</span>
                <span className="btn-face" data-hidden={!grantBusy}>提交中…</span>
              </button>
            </div>
          </>
        )}
      </div>
      )}

      {/* 当前模型权限 */}
      <div className="card">
        <h2>当前模型权限</h2>
        {grants.length === 0 ? (
          <div className="muted">
            {isExternal ? '外部接入系统的权限由 Higress 侧管理，平台不展示。' : '暂无权限记录。'}
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>模型</th>
                <th>路由</th>
                <th>状态</th>
                <th>到期</th>
                <th>同步</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {grants.map((g) => (
                <tr key={g.id}>
                  <td>{g.model_key}</td>
                  <td className="muted">{g.route_name ?? '—'}</td>
                  <td>
                    <StatusBadge status={g.status} />
                  </td>
                  <td>{g.expires_at ? g.expires_at.slice(0, 10) : '长期'}</td>
                  <td>
                    <SyncBadge s={g.sync_state} />
                    {g.last_sync_error && <div className="muted">{g.last_sync_error}</div>}
                  </td>
                  <td>
                    {g.status === 'active' && (
                      <div className="actions" style={{ marginTop: 0 }}>
                        {system.status !== 'disabled' && (
                          <button className="btn-ghost btn-sm" disabled={busy} onClick={() => void onRenewGrant(g)}>
                            改期
                          </button>
                        )}
                        <button className="btn-danger btn-sm" disabled={busy} onClick={() => void onRevokeGrant(g)}>
                          撤销
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* 申请历史（前后快照） */}
      <div className="card">
        <h2>申请历史</h2>
        {applications.length === 0 ? (
          <div className="muted">
            {isExternal ? '外部接入系统不产生平台申请记录。' : '暂无申请记录。'}
          </div>
        ) : (
          applications.map((a) => (
            <div key={a.id} style={{ borderBottom: '1px solid rgba(0,0,0,0.08)', padding: '12px 0' }}>
              <div className="row-between">
                <div>
                  <strong>{requestTypeLabel(a.request_type)}</strong>{' '}
                  <StatusBadge status={a.status} />{' '}
                  <span className="muted">
                    #{a.id} · 申请人（工号）{a.applicant_empno}
                    {a.initiated_by === 'admin' && ' · 管理员发起'}
                  </span>
                </div>
                <div className="muted">
                  提交 {fmtTime(a.created_at)}
                  {a.decided_at && ` · 审批 ${fmtTime(a.decided_at)}（${a.decided_by ?? '—'}）`}
                </div>
              </div>
              <div className="muted" style={{ marginTop: 4 }}>
                场景：{a.scenario}
                {a.remark && ` · 备注：${a.remark}`}
              </div>
              {a.status === 'rejected' && a.reject_reason && (
                <div className="field-hint">驳回原因：{a.reject_reason}</div>
              )}
              {a.status === 'approved' && a.revoke_reason && (
                <div className="field-hint">撤销原因：{a.revoke_reason}</div>
              )}
              <table style={{ marginTop: 8 }}>
                <thead>
                  <tr>
                    <th>模型</th>
                    <th>申请到期</th>
                    <th>变更前</th>
                    <th>变更后</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {a.items.map((it) => {
                    const superseded =
                      it.grant_version != null && (currentVersion.get(it.model_id) ?? 0) > it.grant_version
                    return (
                      <tr key={it.id}>
                        <td>#{it.model_id}</td>
                        <td>{it.requested_expires_at ? it.requested_expires_at.slice(0, 10) : '长期'}</td>
                        <td className="muted">{a.status === 'approved' ? snapText(it.before_snapshot) : '—'}</td>
                        <td className="muted">{a.status === 'approved' ? snapText(it.after_snapshot) : '—'}</td>
                        <td>{superseded && <span className="badge badge-cancelled">已被后续变更替代</span>}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ))
        )}
      </div>

      {/* 用量概览摘要；完整趋势/分布图见数据看板 */}
      <div className="card">
        <div className="row-between">
          <h2>用量概览</h2>
          <div className="actions" style={{ marginTop: 0 }}>
            <label style={{ margin: 0 }}>
              窗口{' '}
              <StatsWindowSelect value={statsWindow} onChange={setStatsWindow} />
            </label>
            <Link className="btn btn-ghost btn-sm" href={`/admin/dashboard?system=${id}`}>
              查看完整看板
            </Link>
          </div>
        </div>
        {consumerId == null ? (
          <div className="muted">系统尚未开通网关身份，无用量数据。</div>
        ) : metrics ? (
          <SummaryStats s={metrics.summary} />
        ) : (
          <div className="muted">加载中…</div>
        )}
      </div>
    </div>
  )
}
