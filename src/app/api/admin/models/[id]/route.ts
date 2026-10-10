/**
 * PATCH /api/admin/models/[id] — 启用/禁用模型：body {enabled:boolean} → 200 {ok}。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'

export async function PATCH(request: Request, { params }: { params: { id: string } }): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })
  if (!deps.modelCatalog.listAll().some((m) => m.id === id)) {
    return NextResponse.json({ error: 'model not found' }, { status: 404 })
  }

  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }
  if (typeof body.enabled !== 'boolean') {
    return NextResponse.json({ error: 'enabled 必须是 boolean' }, { status: 400 })
  }

  deps.modelCatalog.setEnabled(id, body.enabled ? 1 : 0, deps.clock())
  return NextResponse.json({ ok: true })
}
