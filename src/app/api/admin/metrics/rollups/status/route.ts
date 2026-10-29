/**
 * GET /api/admin/metrics/rollups/status
 * 用量日汇总单行状态（spec §10.1，看板「统计数据状态」管理卡数据源）：
 * 返回 scheduler.status()（RollupState 全列，无敏感信息）并附 rebuild_to
 * （tz 下昨日，管理卡「近 N 天」换算 from/to 的结束日锚点，见 scheduler.rebuildTo）。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'

// 依赖运行时 DB/config，禁止构建期静态预渲染（与其他运行时 GET 路由一致）。
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const sched = getDeps().usageRollupScheduler
  return NextResponse.json({ ...sched.status(), rebuild_to: sched.rebuildTo() })
}
