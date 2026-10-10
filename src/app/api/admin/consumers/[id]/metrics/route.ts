/**
 * GET /api/admin/consumers/[id]/metrics?window=&granularity=&start=&end=
 * 返回单消费者用量聚合：{summary, byModel}；带 granularity+start+end 时附 {timeseries}。
 * window 默认 30d；granularity 须为 hour|day|week|month。Prometheus 失败 → 502。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import type { Granularity } from '@/lib/metrics/metricsService'

const GRANULARITIES = new Set<Granularity>(['hour', 'day', 'week', 'month'])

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
  const granularity = url.searchParams.get('granularity')
  const start = url.searchParams.get('start')
  const end = url.searchParams.get('end')
  if (granularity !== null && !GRANULARITIES.has(granularity as Granularity)) {
    return NextResponse.json({ error: 'granularity 须为 hour|day|week|month' }, { status: 400 })
  }

  const name = consumer.consumer_name
  try {
    const result: Record<string, unknown> = {
      summary: await deps.metricsService.consumerSummary(name, window),
      byModel: await deps.metricsService.consumerByModel(name, window),
    }
    if (granularity && start && end) {
      result.timeseries = await deps.metricsService.consumerTimeseries(name, granularity as Granularity, start, end)
    }
    return NextResponse.json(result)
  } catch (err) {
    if (err instanceof Error && /invalid promql window/.test(err.message)) {
      return NextResponse.json({ error: `window 非法: ${window}` }, { status: 400 })
    }
    console.error('[api] consumer metrics failed', err)
    return NextResponse.json({ error: '用量查询失败（Prometheus 异常）' }, { status: 502 })
  }
}
