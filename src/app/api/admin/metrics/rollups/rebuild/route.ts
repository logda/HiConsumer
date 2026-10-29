/**
 * POST /api/admin/metrics/rollups/rebuild
 * 手工重建指定日期范围的用量日汇总（spec §10）：body `{from,to}`（'YYYY-MM-DD'）。
 * 薄适配层：只做鉴权与 body 解析；日历日/跨度(≤366)/to≤昨日(tz)/并发忙校验全部集中在
 * scheduler.triggerRebuild（单一校验口径），按返回 reason 映射：busy→409，其余→400，受理→202。
 * 重建为 fire-and-forget 后台任务，响应携带当前状态行供管理卡立即展示（spec §10.2）。
 * 触发者（g.admin 用户名）作为 actor 透传给调度器，记入任务历史行（usage_rollup_jobs）。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'

// 依赖运行时 DB/config，禁止构建期静态预渲染（与其他运行时路由一致）。
export const dynamic = 'force-dynamic'

export async function POST(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'body 须为 JSON {from,to}' }, { status: 400 })
  }
  const { from, to } = (body ?? {}) as { from?: unknown; to?: unknown }
  if (typeof from !== 'string' || typeof to !== 'string') {
    return NextResponse.json({ error: 'from/to 须为 YYYY-MM-DD 字符串' }, { status: 400 })
  }

  const result = deps.usageRollupScheduler.triggerRebuild(from, to, g.admin)
  if (result.accepted) {
    return NextResponse.json({ accepted: true, state: deps.usageRollupScheduler.status() }, { status: 202 })
  }
  if (result.reason === 'busy') {
    return NextResponse.json({ accepted: false, reason: 'busy', state: deps.usageRollupScheduler.status() }, { status: 409 })
  }
  return NextResponse.json({ accepted: false, reason: result.reason ?? 'invalid' }, { status: 400 })
}
