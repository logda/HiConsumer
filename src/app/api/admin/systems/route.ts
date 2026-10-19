/**
 * GET /api/admin/systems?status= — 管理端系统列表（方案§7 系统管理入口）。
 * 返回完整 SystemRow（含负责人、状态、停用原因）；可选 status=pending|active|disabled 过滤。
 * 与公开 /api/systems 选择器不同：此接口经管理员守卫，透出联系人等内部资料。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import type { SystemStatus } from '@/lib/db/systems.repo'

// 依赖运行时 DB/config，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

const STATUSES = new Set<SystemStatus>(['pending', 'active', 'disabled'])

export async function GET(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const raw = new URL(request.url).searchParams.get('status')
  if (raw !== null && !STATUSES.has(raw as SystemStatus)) {
    return NextResponse.json({ error: 'status 须为 pending|active|disabled' }, { status: 400 })
  }
  const systems = deps.systems.list(raw ? (raw as SystemStatus) : undefined)
  return NextResponse.json({ systems })
}
