/**
 * GET /api/admin/metrics/global?window=&granularity=
 * 整体看板：全体消费者用量聚合，由 UsageQueryService 供数（只读 SQLite 日汇总，读写分离 spec §4.1）。
 * 响应 {summary, byModel, timeseries, monthSeries, freshness}。
 * window 默认 30d；granularity 须为 day|week|month（默认 day，不再接受 hour）；start/end 已废弃、忽略不解析。
 * 参数非法 → 400；其余（SQLite 等）→ 500，只读日汇总后不再有 Prometheus 上游异常分支。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import type { Granularity } from '@/lib/services/usageQueryService'
import { windowDays } from '@/lib/metrics/usageDates'

const GRANULARITIES = new Set<Granularity>(['day', 'week', 'month'])

// 依赖运行时 DB/config，禁止构建期静态预渲染（与其他运行时 GET 路由一致）。
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const url = new URL(request.url)
  const window = url.searchParams.get('window') ?? '30d'
  const granularity = url.searchParams.get('granularity') ?? 'day'
  if (!GRANULARITIES.has(granularity as Granularity)) {
    return NextResponse.json({ error: 'granularity 须为 day|week|month' }, { status: 400 })
  }
  // 前置窗口校验：统一在此 400
  try {
    windowDays(window)
  } catch {
    return NextResponse.json({ error: `window 非法: ${window}` }, { status: 400 })
  }

  try {
    return NextResponse.json(await deps.usageQueryService.globalView(window, granularity as Granularity))
  } catch (err) {
    console.error('[api] global metrics failed', err)
    return NextResponse.json({ error: '用量查询失败' }, { status: 500 })
  }
}
