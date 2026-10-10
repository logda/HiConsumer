/**
 * POST /api/admin/consumers/[id]/renew — 续期：body {validTo} → 重算到期时刻并落库（不调网关，credential 不变）。
 * 200 {expiresAt}；consumer 不存在 → 404；validTo 缺失/非法 → 400。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import { computeExpiresAt } from '@/lib/time'

export async function POST(request: Request, { params }: { params: { id: string } }): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })
  if (!deps.consumers.getById(id)) return NextResponse.json({ error: 'consumer not found' }, { status: 404 })

  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }
  const validTo = typeof body.validTo === 'string' ? body.validTo : ''
  if (!validTo) return NextResponse.json({ error: 'validTo 必填' }, { status: 400 })

  let expiresAt: string | null
  try {
    expiresAt = computeExpiresAt('short', validTo, deps.config.timezone)
  } catch (err) {
    return NextResponse.json({ error: `validTo 非法: ${(err as Error).message}` }, { status: 400 })
  }
  // 续期目标时刻不得早于当前（否则等效变相吊销，应用 revoke）
  if (expiresAt !== null && new Date(expiresAt).getTime() <= Date.now()) {
    return NextResponse.json({ error: 'validTo 必须晚于当前时刻' }, { status: 400 })
  }

  deps.consumerService.renew(id, expiresAt, g.admin)
  return NextResponse.json({ expiresAt })
}
