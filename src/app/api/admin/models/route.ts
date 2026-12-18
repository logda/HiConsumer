/**
 * GET  /api/admin/models — 列出全部模型目录（含禁用项，供后管配置）。
 * POST /api/admin/models — 新增/更新模型：body {model_key, display_name, enabled?, sort_order?, route_name?} → 201。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import { isBusinessRuleError } from '@/lib/services/applicationService'

// 依赖运行时 DB/config，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()
  return NextResponse.json({ models: deps.modelCatalog.listAll() })
}

export async function POST(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }
  const modelKey = typeof body.model_key === 'string' ? body.model_key.trim() : ''
  const displayName = typeof body.display_name === 'string' ? body.display_name.trim() : ''
  if (!modelKey || !displayName) {
    return NextResponse.json({ error: 'model_key 与 display_name 必填且非空' }, { status: 400 })
  }
  // I8：body 未显式给 enabled/sort_order 时沿用现有行旧值（而非缺省 1/0），
  // 杜绝「改显示名顺带把已禁用模型重新上架」；新模型（无现有行）仍缺省 enabled=1/sort_order=0。
  const existing = deps.modelCatalog.getByKey(modelKey)
  // enabled 仅显式 false/0 视为禁用，与 PATCH 的 boolean 语义保持一致
  const enabled =
    body.enabled === undefined || body.enabled === null
      ? (existing?.enabled ?? 1)
      : body.enabled === false || body.enabled === 0
        ? 0
        : 1
  const sortOrder =
    typeof body.sort_order === 'number' && Number.isFinite(body.sort_order)
      ? body.sort_order
      : (existing?.sort_order ?? 0)
  // route_name 可选：未显式给（undefined/null）沿用旧值，避免「改显示名顺带解绑路由」；
  // 显式给字符串时 trim，空串视为解绑（null）。
  const routeName =
    body.route_name === undefined || body.route_name === null
      ? (existing?.route_name ?? null)
      : typeof body.route_name === 'string'
        ? (body.route_name.trim() || null)
        : (existing?.route_name ?? null)

  try {
    deps.applicationService.saveModel({
      model_key: modelKey,
      display_name: displayName,
      route_name: routeName,
      enabled,
      sort_order: sortOrder,
    })
  } catch (err) {
    // 路由被另一启用模型占用 → 400，透出可读原因（跨 webpack 层须用 err.name 判定）。
    if (isBusinessRuleError(err)) {
      return NextResponse.json({ error: err.message }, { status: 400 })
    }
    console.error('[api] save model failed', err)
    return NextResponse.json({ error: '保存失败，请稍后重试' }, { status: 500 })
  }
  return NextResponse.json({ ok: true }, { status: 201 })
}
