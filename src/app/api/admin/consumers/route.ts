/**
 * GET /api/admin/consumers — 列出全部 consumer（含掩码/状态/到期时刻，绝不含明文）。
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
  return NextResponse.json({ consumers: deps.consumers.listAll() })
}
