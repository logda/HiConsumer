/**
 * GET /api/admin/overview?window=&topN=&soonDays=
 * 管理端总览：{topN, byBusinessSystem, topNByRequests, expiringSoon}。
 * - topN / byBusinessSystem / topNByRequests 来自 Prometheus（失败 → 502）；
 * - expiringSoon 来自 DB：当前 active 权限中将在 soonDays(默认7) 内到期者，附所属系统名（方案§7 按系统归属）。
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
  // 设上界，避免极大值使 horizon 过远 / 查询过重
  const n = Number.isFinite(topN) && topN > 0 ? Math.min(Math.floor(topN), 100) : 10
  const days = Number.isFinite(soonDays) && soonDays > 0 ? Math.min(Math.floor(soonDays), 365) : 7

  // expiringSoon：DB 派生（基于当前权限到期日），独立于 Prometheus
  const nowIso = deps.clock()
  const horizonIso = new Date(Date.now() + days * 86_400_000).toISOString()
  const expiringSoon = deps.grants
    .listActiveExpiring(horizonIso) // active 且 expires_at 非空并 <= horizon
    .filter((gr) => gr.expires_at !== null && gr.expires_at > nowIso) // 排除已到期（由 reaper 回收）
    .map((gr) => {
      const consumer = deps.consumers.getById(gr.consumer_id)
      const system = consumer ? deps.systems.getById(consumer.system_id) : undefined
      return {
        grant_id: gr.id,
        consumer_id: gr.consumer_id,
        model_id: gr.model_id,
        expires_at: gr.expires_at,
        system_id: system?.id ?? null,
        system: system?.name ?? null,
      }
    })
    .sort((a, b) => String(a.expires_at).localeCompare(String(b.expires_at)))

  try {
    const [topConsumers, byBusinessSystem, topNByRequests] = await Promise.all([
      deps.metricsService.overviewTopN(window, n),
      deps.metricsService.overviewByBusinessSystem(window),
      deps.metricsService.overviewTopNByRequests(window, n),
    ])
    return NextResponse.json({ topN: topConsumers, byBusinessSystem, topNByRequests, expiringSoon })
  } catch (err) {
    if (err instanceof Error && /invalid promql window/.test(err.message)) {
      return NextResponse.json({ error: `window 非法: ${window}` }, { status: 400 })
    }
    console.error('[api] overview failed', err)
    return NextResponse.json({ error: '总览查询失败（Prometheus 异常）' }, { status: 502 })
  }
}
