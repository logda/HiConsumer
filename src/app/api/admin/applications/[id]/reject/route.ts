/**
 * POST /api/admin/applications/[id]/reject — 驳回申请。body {reason} → 200；非 pending → 409。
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

  let body: Record<string, unknown> = {}
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    // reason 可选，body 解析失败按空处理
  }
  const reason = typeof body.reason === 'string' ? body.reason : ''

  try {
    deps.applicationService.reject(id, g.admin, reason)
    return NextResponse.json({ ok: true })
  } catch (err) {
    if (err instanceof InvalidStateError) return NextResponse.json({ error: err.message }, { status: 409 })
    console.error('[api] reject failed', err)
    return NextResponse.json({ error: '驳回失败' }, { status: 500 })
  }
}
