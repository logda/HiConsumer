/**
 * GET /api/admin/metrics/rollups/status
 * 用量日汇总单行状态（spec §10.1，看板「统计数据状态」管理卡数据源）：
 * 直接返回 scheduler.status()（RollupState 全列，无敏感信息）。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'

// 依赖运行时 DB/config，禁止构建期静态预渲染（与其他运行时 GET 路由一致）。
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  return NextResponse.json(getDeps().usageRollupScheduler.status())
}
