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
