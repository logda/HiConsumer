'use client'

/** 申请级状态 / consumer 生命周期态的中文标签与徽标样式映射。 */
const LABELS: Record<string, string> = {
  pending: '待审批',
  approved: '已通过',
  rejected: '已驳回',
  cancelled: '已撤回',
  active: '生效中',
  expired: '已过期',
  revoked: '已吊销',
}

export function statusLabel(s: string | null | undefined): string {
  if (!s) return '—'
  return LABELS[s] ?? s
}

export function StatusBadge({ status }: { status: string | null | undefined }) {
  if (!status) return <span className="muted">—</span>
  return <span className={`badge badge-${status}`}>{statusLabel(status)}</span>
}

/**
 * 业务系统建档状态（方案§3）：待确认 / 已启用 / 已停用。
 * 与申请态、消费者态语义不同（pending 在此为“待确认”而非“待审批”），故单列标签与样式。
 * disabled 无专属 badge 类，复用 badge-revoked 的告警配色。
 */
const SYSTEM_LABELS: Record<string, string> = {
  pending: '待确认',
  active: '已启用',
  disabled: '已停用',
}
const SYSTEM_BADGE: Record<string, string> = {
  pending: 'badge-pending',
  active: 'badge-active',
  disabled: 'badge-revoked',
}

export function systemStatusLabel(s: string | null | undefined): string {
  if (!s) return '—'
  return SYSTEM_LABELS[s] ?? s
}

export function SystemStatusBadge({ status }: { status: string | null | undefined }) {
  if (!status) return <span className="muted">—</span>
  return <span className={`badge ${SYSTEM_BADGE[status] ?? ''}`}>{systemStatusLabel(status)}</span>
}

/** 申请类型（方案§4）：一单一种操作。公开看板/审批队列/系统申请历史共用。 */
const REQUEST_TYPE_LABELS: Record<string, string> = {
  add: '新增',
  renew: '续期',
  revoke: '撤销',
}

export function requestTypeLabel(t: string | null | undefined): string {
  if (!t) return '—'
  return REQUEST_TYPE_LABELS[t] ?? t
}
