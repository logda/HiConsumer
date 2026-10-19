/**
 * POST /api/admin/consumers/[id]/grants/[grantId]/revoke — 管理员紧急撤销单条模型权限（方案§4、§7）。
 * 走同一授权变更服务 applicationService.adminRevoke：生成"管理员发起、已通过"的撤销单 + 前后快照，
 * 立即置业务状态 revoked，提交后触发同步移除网关准入，不绕过历史记录。
 * body {reason?} → 200 {ok, applicationId}；consumer/grant 不存在或不属于该 consumer → 404；当前无有效权限 → 409。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import { isBusinessRuleError } from '@/lib/services/applicationService'

export async function POST(
  request: Request,
  { params }: { params: { id: string; grantId: string } },
): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })
  const grantId = Number(params.grantId)
  if (!Number.isInteger(grantId) || grantId <= 0) return NextResponse.json({ error: 'invalid grantId' }, { status: 400 })

  const consumer = deps.consumers.getById(id)
  if (!consumer) return NextResponse.json({ error: 'consumer not found' }, { status: 404 })
  // 归属校验：grant 必须属于路径中的 consumer，否则视为不存在（避免越权撤销他人授权）。
  const grant = deps.grants.getById(grantId)
  if (!grant || grant.consumer_id !== id) {
    return NextResponse.json({ error: 'grant not found' }, { status: 404 })
  }

  let body: Record<string, unknown> = {}
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    // reason 可选，body 解析失败按空处理
  }
  const reason = typeof body.reason === 'string' ? body.reason : ''

  try {
    const { applicationId } = await deps.applicationService.adminRevoke({
      systemId: consumer.system_id,
      model_id: grant.model_id,
      reason,
      admin: g.admin,
    })
    return NextResponse.json({ ok: true, applicationId })
  } catch (err) {
    // 当前无有效权限（已撤销/已到期）→ 冲突 409
    if (isBusinessRuleError(err)) return NextResponse.json({ error: err.message }, { status: 409 })
    console.error('[api] admin revoke grant failed', err)
    return NextResponse.json({ error: '撤销失败' }, { status: 500 })
  }
}
