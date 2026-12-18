/**
 * GET /api/me/gateway — 登录用户读取 Higress 网关地址（管理端在「模型目录」页配置），
 * 供「我的系统」生成 CURL 验证示例。未配置 → { gateway_url: null }，前端据此提示。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { requireUser } from '@/lib/auth/userGuard'
import { GATEWAY_URL_SETTING_KEY } from '@/lib/validation/settingsSchema'

// 依赖运行时 DB，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const deps = getDeps()
  const user = requireUser(request, deps.config)
  if (user instanceof Response) return user
  return NextResponse.json({ gateway_url: deps.settings.get(GATEWAY_URL_SETTING_KEY) ?? null })
}
