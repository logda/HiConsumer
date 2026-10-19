/**
 * GET /api/admin/grants/failed — 列出待补偿的权限行（方案§5）：期望版本 != 已同步版本，或同步失败待重试。
 * 供运维排查/手动重试；重试统一走 POST /api/admin/grants/retry（排空全部待办）。
 * 逐行附可读上下文（consumer_name/model_key/route_name/system），避免前端只见裸 ID。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'

// 依赖运行时 DB，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()
  const grants = deps.grants.listPendingSync().map((gr) => {
    const consumer = deps.consumers.getById(gr.consumer_id)
    const system = consumer ? deps.systems.getById(consumer.system_id) : undefined
    const model = deps.modelCatalog.getById(gr.model_id)
    return {
      ...gr,
      consumer_name: consumer?.consumer_name ?? null,
      model_key: model?.model_key ?? null,
      route_name: model?.route_name ?? null,
      system_id: system?.id ?? null,
      system: system?.name ?? null,
    }
  })
  return NextResponse.json({ grants })
}
