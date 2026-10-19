/**
 * POST /api/admin/applications/[id]/approve — 审批通过（方案§7）。
 * 单事务落业务期望态（确认系统、首次生成唯一 Key、逐条 upsert/revoke 当前权限 + 前后快照），
 * 提交后 best-effort 触发统一同步；同步失败不回退审批（方案§5）。
 * 200 {applicationId, systemId, consumerName, firstActivated, syncPending}（不返回明文 Key，走管理员保护接口按需查看）；
 * 非 pending / 明细与当前权限冲突 → 409；申请不存在 → 404。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import { isInvalidStateError, isBusinessRuleError } from '@/lib/services/applicationService'

export async function POST(request: Request, { params }: { params: { id: string } }): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })
  if (!deps.applications.getById(id)) return NextResponse.json({ error: 'application not found' }, { status: 404 })

  try {
    const result = await deps.applicationService.approve(id, g.admin)
    return NextResponse.json(result)
  } catch (err) {
    // 非 pending（已审批/驳回）或明细与当前权限冲突（并发覆盖、add 遇有效权限等）：整体拒绝，不产生部分变更 → 409。
    if (isInvalidStateError(err) || isBusinessRuleError(err)) {
      return NextResponse.json({ error: err.message }, { status: 409 })
    }
    console.error('[api] approve failed', err)
    return NextResponse.json({ error: '审批失败' }, { status: 500 })
  }
}
