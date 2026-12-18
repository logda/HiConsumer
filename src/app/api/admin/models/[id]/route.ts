/**
 * PATCH /api/admin/models/[id] — 更新模型：body {enabled?:boolean, route_name?:string|null} → 200 {ok}。
 * enabled 与 route_name 至少提供一个；route_name 传 null 或空串视为解绑路由。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import { isBusinessRuleError } from '@/lib/services/applicationService'

export async function PATCH(request: Request, { params }: { params: { id: string } }): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })
  const existing = deps.modelCatalog.listAll().find((m) => m.id === id)
  if (!existing) {
    return NextResponse.json({ error: 'model not found' }, { status: 404 })
  }

  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }

  const hasEnabled = body.enabled !== undefined
  const hasRouteName = body.route_name !== undefined
  if (!hasEnabled && !hasRouteName) {
    return NextResponse.json({ error: 'enabled 或 route_name 至少提供一个' }, { status: 400 })
  }
  if (hasEnabled && typeof body.enabled !== 'boolean') {
    return NextResponse.json({ error: 'enabled 必须是 boolean' }, { status: 400 })
  }

  let routeName = existing.route_name
  if (hasRouteName) {
    if (body.route_name === null) {
      routeName = null
    } else if (typeof body.route_name === 'string') {
      routeName = body.route_name.trim() || null
    } else {
      return NextResponse.json({ error: 'route_name 必须是 string 或 null' }, { status: 400 })
    }
  }
  const enabled = hasEnabled ? ((body.enabled as boolean) ? 1 : 0) : existing.enabled

  try {
    deps.applicationService.saveModel({
      model_key: existing.model_key,
      display_name: existing.display_name,
      route_name: routeName,
      enabled,
      sort_order: existing.sort_order,
    })
  } catch (err) {
    // 启用/改绑后与另一启用模型撞路由 → 400，透出可读原因。
    if (isBusinessRuleError(err)) {
      return NextResponse.json({ error: err.message }, { status: 400 })
    }
    console.error('[api] save model failed', err)
    return NextResponse.json({ error: '保存失败，请稍后重试' }, { status: 500 })
  }
  return NextResponse.json({ ok: true })
}
