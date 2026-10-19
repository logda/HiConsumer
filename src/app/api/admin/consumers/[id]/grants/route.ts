/**
 * GET /api/admin/consumers/[id]/grants — 列出该消费者的全部路由授权记录
 * （含 status/model_key/route_name/expires_at 等）。consumer 不存在 → 404。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'

// 依赖运行时 DB，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function GET(request: Request, { params }: { params: { id: string } }): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })
  if (!deps.consumers.getById(id)) return NextResponse.json({ error: 'consumer not found' }, { status: 404 })

  return NextResponse.json({ grants: deps.grants.listByConsumer(id) })
}
