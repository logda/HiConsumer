/**
 * POST /api/admin/system-requests/[id]/reject — 驳回新建系统申请。body {reason}（必填）→ 200 {ok}；
 * 申请不存在 → 404；非 pending → 409；原因缺失 → 400。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import { isInvalidStateError } from '@/lib/services/applicationService'
import { rejectSystemRequestSchema } from '@/lib/validation/applicationSchema'

export async function POST(request: Request, { params }: { params: { id: string } }): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })
  if (!deps.systemRequests.getById(id)) return NextResponse.json({ error: 'system_request not found' }, { status: 404 })

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }
  const parsed = rejectSystemRequestSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? '驳回原因必填' }, { status: 400 })
  }

  try {
    deps.applicationService.rejectSystemRequest(id, g.admin, parsed.data.reason)
    return NextResponse.json({ ok: true })
  } catch (err) {
    if (isInvalidStateError(err)) return NextResponse.json({ error: err.message }, { status: 409 })
    console.error('[api] reject system request failed', err)
    return NextResponse.json({ error: '驳回失败' }, { status: 500 })
  }
}
