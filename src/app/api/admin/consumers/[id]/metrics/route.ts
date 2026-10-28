/**
 * GET /api/admin/consumers/[id]/metrics?window=&granularity=
 * 单系统看板：按消费者过滤的用量视图，由 UsageQueryService 供数（bootstrap complete 后只读 SQLite 日汇总，
 * 未 complete 回退实时 Prometheus，spec §12.1）。响应 {summary, byModel, timeseries, monthSeries, freshness}。
 * window 默认 30d；granularity 须为 day|week|month（默认 day，不再接受 hour）；start/end 已废弃、忽略不解析。
 * 校验/错误处理与 metrics/global 一致：参数非法 → 400；live 回退期 Prometheus 异常 → 502；其余 → 500。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import type { Granularity } from '@/lib/services/usageQueryService'
import { windowDays } from '@/lib/metrics/usageDates'
import { PrometheusError } from '@/lib/metrics/prometheusClient'

const GRANULARITIES = new Set<Granularity>(['day', 'week', 'month'])

// 依赖运行时 DB/config，禁止构建期静态预渲染（与其他运行时 GET 路由一致）。
export const dynamic = 'force-dynamic'

export async function GET(request: Request, { params }: { params: { id: string } }): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })
  const consumer = deps.consumers.getById(id)
  if (!consumer) return NextResponse.json({ error: 'consumer not found' }, { status: 404 })

  const url = new URL(request.url)
  const window = url.searchParams.get('window') ?? '30d'
  const granularity = url.searchParams.get('granularity') ?? 'day'
  if (!GRANULARITIES.has(granularity as Granularity)) {
    return NextResponse.json({ error: 'granularity 须为 day|week|month' }, { status: 400 })
  }
  // 前置窗口校验：repo/live 两路径的错误词不同（unsupported window / invalid promql window），统一在此 400
  try {
    windowDays(window)
  } catch {
    return NextResponse.json({ error: `window 非法: ${window}` }, { status: 400 })
  }

  try {
    return NextResponse.json(
      await deps.usageQueryService.consumerView(consumer.consumer_name, window, granularity as Granularity),
    )
  } catch (err) {
    if (err instanceof PrometheusError) {
      console.error('[api] consumer metrics live fallback failed', err)
      return NextResponse.json({ error: '用量查询失败（Prometheus 异常）' }, { status: 502 })
    }
    console.error('[api] consumer metrics failed', err)
    return NextResponse.json({ error: '用量查询失败' }, { status: 500 })
  }
}
