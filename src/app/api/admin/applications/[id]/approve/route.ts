/**
 * POST /api/admin/applications/[id]/approve — 审批通过：签发 consumer 并**一次性**返回明文 credential。
 * 200 {credential, consumerName}；非 pending → 409；网关签发失败 → 502。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import { InvalidStateError } from '@/lib/services/applicationService'

export async function POST(request: Request, { params }: { params: { id: string } }): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })
  if (!deps.applications.getById(id)) return NextResponse.json({ error: 'application not found' }, { status: 404 })

  try {
    const result = await deps.applicationService.approve(id, g.admin)
    // 明文 credential 仅在此响应出现一次，DB 只存掩码
    return NextResponse.json({ credential: result.credential, consumerName: result.consumerName })
  } catch (err) {
    if (err instanceof InvalidStateError) {
      return NextResponse.json({ error: err.message }, { status: 409 })
    }
    console.error('[api] approve failed', err)
    return NextResponse.json({ error: '签发失败（网关同步异常），申请仍为待审批，可重试' }, { status: 502 })
  }
}
