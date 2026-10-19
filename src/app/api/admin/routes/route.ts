/**
 * GET /api/admin/routes — 代理 Higress Console 列出全部 AI 路由（短名，与「AI Route Config」页一致）。
 * 用途：后管模型目录页绑定 route_name 时的下拉数据源。模型流量必须走 AI 路由
 * （ai-proxy/ai-statistics 仅挂其上，用量指标依赖），故不再提供普通 Route Config 路由。
 * 200 {routes}；网关异常 → 502。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'

// 依赖运行时网关/config，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  try {
    // 只回下拉需要的字段：短名 + 域名 + 模型匹配规则（提示展示），不透传 upstream 等其余实体。
    const routes = (await deps.console.listAiRoutes()).map((r) => ({
      name: r.name,
      domains: r.domains ?? [],
      modelPredicates: r.modelPredicates ?? [],
    }))
    return NextResponse.json({ routes })
  } catch (err) {
    console.error('[api] list ai routes failed', err)
    return NextResponse.json({ error: '路由列表获取失败（网关同步异常）' }, { status: 502 })
  }
}
