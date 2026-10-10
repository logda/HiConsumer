/**
 * POST /api/admin/consumers/[id]/revoke — 主动吊销：删网关凭证 + 置 revoked。
 * 200 {ok}；consumer 不存在 → 404；网关删除失败 → 502。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'

export async function POST(request: Request, { params }: { params: { id: string } }): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })
  if (!deps.consumers.getById(id)) return NextResponse.json({ error: 'consumer not found' }, { status: 404 })

  try {
    await deps.consumerService.revoke(id, g.admin)
    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error('[api] revoke failed', err)
    return NextResponse.json({ error: '吊销失败（网关同步异常），consumer 仍为 active，可重试' }, { status: 502 })
  }
}
