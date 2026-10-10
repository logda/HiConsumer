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
  const consumer = deps.consumers.getById(id)
  if (!consumer) return NextResponse.json({ error: 'consumer not found' }, { status: 404 })
  // 仅 active 可续期（expired/revoked 应重新审批签发，而非续期复活）→ 409（I5）
  if (consumer.status !== 'active') {
    return NextResponse.json({ error: `consumer 当前状态为 ${consumer.status}，不可续期` }, { status: 409 })
  }
  // 仅短期有到期时刻可续；对长期 consumer 续期会写入 Reaper 永不扫描的 expires_at（=静默永久 Key）→ 400（I5）
  if (consumer.validity_type !== 'short') {
    return NextResponse.json({ error: '长期 consumer 无到期时刻，无需续期' }, { status: 400 })
  }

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
