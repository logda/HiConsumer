/**
 * POST /api/admin/system-requests/[id]/approve — 审批通过新建系统申请：建档为 active 系统
 * （负责人为申请填写的工号）并回填 system_id → 200 {ok, systemId}。
 * 申请不存在 → 404；非 pending 或编码已被占用 → 409。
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
  if (!deps.systemRequests.getById(id)) return NextResponse.json({ error: 'system_request not found' }, { status: 404 })

  try {
    const { systemId } = deps.applicationService.approveSystemRequest(id, g.admin)
    return NextResponse.json({ ok: true, systemId })
  } catch (err) {
    if (isInvalidStateError(err) || isBusinessRuleError(err)) {
      return NextResponse.json({ error: err.message }, { status: 409 })
    }
    console.error('[api] approve system request failed', err)
    return NextResponse.json({ error: '审批失败' }, { status: 500 })
  }
}
