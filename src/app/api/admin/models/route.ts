/**
 * GET  /api/admin/models — 列出全部模型目录（含禁用项，供后管配置）。
 * POST /api/admin/models — 新增/更新模型：body {model_key, display_name, enabled?, sort_order?} → 201。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'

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
  // enabled 可选（缺省启用）；仅显式 false/0 视为禁用，与 PATCH 的 boolean 语义保持一致
  const enabled =
    body.enabled === undefined || body.enabled === null ? 1 : body.enabled === false || body.enabled === 0 ? 0 : 1
  const sortOrder = typeof body.sort_order === 'number' && Number.isFinite(body.sort_order) ? body.sort_order : 0

  deps.modelCatalog.upsert({ model_key: modelKey, display_name: displayName, enabled, sort_order: sortOrder }, deps.clock())
  return NextResponse.json({ ok: true }, { status: 201 })
}
