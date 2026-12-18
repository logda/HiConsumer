/**
 * GET /api/admin/system-requests?status= — 管理端新建系统申请列表（审批队列），可选 status=pending|approved|rejected。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import type { SystemRequestStatus } from '@/lib/db/systemRequests.repo'

// 依赖运行时 DB，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

const STATUSES = new Set<SystemRequestStatus>(['pending', 'approved', 'rejected'])

export async function GET(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const raw = new URL(request.url).searchParams.get('status')
  if (raw !== null && !STATUSES.has(raw as SystemRequestStatus)) {
    return NextResponse.json({ error: 'status 须为 pending|approved|rejected' }, { status: 400 })
  }
  return NextResponse.json({ requests: deps.systemRequests.list(raw ? (raw as SystemRequestStatus) : undefined) })
}
