/**
 * POST /api/admin/grants/retry — 手动触发补偿（方案§5）：调统一同步服务排空全部待办（消费者开通/撤销 + 权限增删）。
 * 重试先重读系统/权限状态、当前时间与版本，需撤销时执行移除，不统一重放增加授权。
 * 200 SyncResult {consumersProvisioned, consumersRevoked, grantsAdded, grantsRemoved, failed}。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'

export async function POST(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  try {
    const result = await deps.routeGrantService.processAll(`admin-retry:${g.admin}`)
    return NextResponse.json(result)
  } catch (err) {
    console.error('[api] grants retry failed', err)
    return NextResponse.json({ error: '补偿重试失败，可重试' }, { status: 502 })
  }
}
