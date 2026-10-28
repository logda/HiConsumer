/**
 * GET /api/admin/overview?window=&soonDays=
 * 管理端总览：{byBusinessSystem, byBusinessSystemRequests, expiringSoon, freshness}。
 * - 按业务系统用量由 UsageQueryService 供数（bootstrap complete 后只读 SQLite 日汇总，
 *   未 complete 回退实时 Prometheus，spec §12.1）；错误映射与 metrics 两路由一致（R14）：
 *   window 非法→400，仅 live 回退期 PrometheusError→502，其余→500；
 * - expiringSoon 来自 DB：当前 active 权限中将在 soonDays(默认7) 内到期者，附所属系统名（方案§7 按系统归属）。
 * 只提供按业务系统聚合，不再提供消费者级 TopN：消费者只是系统的网关身份，
 * 未建档消费者（如探针）会污染消费者视图，看板统一按系统归属展示。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import { windowDays } from '@/lib/metrics/usageDates'
import { PrometheusError } from '@/lib/metrics/prometheusClient'

// 依赖运行时 DB/config，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const url = new URL(request.url)
  const window = url.searchParams.get('window') ?? '30d'
  // 前置窗口校验：repo/live 两路径错误词不同，统一在此 400（与 metrics 两路由同口径，R14）
  try {
    windowDays(window)
  } catch {
    return NextResponse.json({ error: `window 非法: ${window}` }, { status: 400 })
  }
  const soonDays = Number(url.searchParams.get('soonDays') ?? '7')
  // 设上界，避免极大值使 horizon 过远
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
    const { byBusinessSystem, byBusinessSystemRequests, freshness } = await deps.usageQueryService.byBusinessSystem(window)
    return NextResponse.json({ byBusinessSystem, byBusinessSystemRequests, expiringSoon, freshness })
  } catch (err) {
    if (err instanceof PrometheusError) {
      console.error('[api] overview live fallback failed', err)
      return NextResponse.json({ error: '总览查询失败（Prometheus 异常）' }, { status: 502 })
    }
    console.error('[api] overview failed', err)
    return NextResponse.json({ error: '总览查询失败' }, { status: 500 })
  }
}
