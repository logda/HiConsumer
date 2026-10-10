/**
 * GET /api/admin/applications?status=pending — 管理员查看待审批申请列表（经守卫）。
 * 目前仅支持 status=pending（ApplicationsRepo.listPending）；其它值 → 400。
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

  const status = new URL(request.url).searchParams.get('status') ?? 'pending'
  if (status !== 'pending') {
    return NextResponse.json({ error: 'only status=pending is supported' }, { status: 400 })
  }
  return NextResponse.json({ applications: deps.applications.listPending() })
}
