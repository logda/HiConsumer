/**
 * GET /api/admin/settings — 读取平台设置（当前仅网关地址）。
 * PUT /api/admin/settings — 更新平台设置：body {gateway_url?: string|null} → 200 {gateway_url}；
 * gateway_url 传 null/空串 = 清除配置；校验失败 → 400；未授权 → 401。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import {
  GATEWAY_URL_SETTING_KEY,
  updateSettingsSchema,
} from '@/lib/validation/settingsSchema'

// 依赖运行时 DB，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()
  return NextResponse.json({ gateway_url: deps.settings.get(GATEWAY_URL_SETTING_KEY) ?? null })
}

export async function PUT(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }
  const parsed = updateSettingsSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? '设置项不合法' }, { status: 400 })
  }

  const now = deps.clock()
  const before = deps.settings.get(GATEWAY_URL_SETTING_KEY) ?? null
  if (parsed.data.gateway_url === undefined) {
    return NextResponse.json({ gateway_url: before })
  }
  // 空串经 schema 归一为 null：未配置不落库，读取侧统一以 null 表达。
  if (parsed.data.gateway_url === null) {
    deps.settings.delete(GATEWAY_URL_SETTING_KEY)
  } else {
    deps.settings.set(GATEWAY_URL_SETTING_KEY, parsed.data.gateway_url, now)
  }
  deps.audit.log({
    actor: g.admin,
    action: 'update_settings',
    target_type: 'settings',
    target_id: null,
    detail: { key: GATEWAY_URL_SETTING_KEY, before, after: parsed.data.gateway_url },
    created_at: now,
  })
  return NextResponse.json({ gateway_url: parsed.data.gateway_url })
}
