/**
 * GET /api/admin/overview?window=&topN=&soonDays=
 * 管理端总览：{topN, byBusinessSystem, expiringSoon}。
 * - topN / byBusinessSystem 来自 Prometheus（失败 → 502）；
 * - expiringSoon 来自 DB：active 的短期 consumer 中将在 soonDays(默认7) 内到期者，附业务系统名。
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

  const url = new URL(request.url)
  const window = url.searchParams.get('window') ?? '30d'
  const topN = Number(url.searchParams.get('topN') ?? '10')
  const soonDays = Number(url.searchParams.get('soonDays') ?? '7')
  // 设上界，避免极大值使 horizonMs=Infinity / 查询过重
  const n = Number.isFinite(topN) && topN > 0 ? Math.min(Math.floor(topN), 100) : 10
  const days = Number.isFinite(soonDays) && soonDays > 0 ? Math.min(Math.floor(soonDays), 365) : 7

  // expiringSoon：DB 派生，独立于 Prometheus
  const nowMs = Date.now()
  const horizonMs = nowMs + days * 86_400_000
  const expiringSoon = deps.consumers
    .listAll()
    .filter((c) => c.status === 'active' && c.validity_type === 'short' && c.expires_at !== null)
    .filter((c) => {
      const t = new Date(c.expires_at as string).getTime()
      return Number.isFinite(t) && t <= horizonMs
    })
    .map((c) => ({
      id: c.id,
      consumer_name: c.consumer_name,
      expires_at: c.expires_at,
      business_system: deps.applications.getById(c.application_id)?.business_system ?? null,
    }))
    .sort((a, b) => String(a.expires_at).localeCompare(String(b.expires_at)))

  try {
    const [topConsumers, byBusinessSystem] = await Promise.all([
      deps.metricsService.overviewTopN(window, n),
      deps.metricsService.overviewByBusinessSystem(window),
    ])
    return NextResponse.json({ topN: topConsumers, byBusinessSystem, expiringSoon })
  } catch (err) {
    if (err instanceof Error && /invalid promql window/.test(err.message)) {
      return NextResponse.json({ error: `window 非法: ${window}` }, { status: 400 })
    }
    console.error('[api] overview failed', err)
    return NextResponse.json({ error: '总览查询失败（Prometheus 异常）' }, { status: 502 })
  }
}
