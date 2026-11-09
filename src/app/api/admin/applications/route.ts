/**
 * GET /api/admin/applications?status=pending — 管理员查看待审批申请列表（经守卫）。
 * 目前仅支持 status=pending（ApplicationsRepo.listPending）；其它值 → 400。
 * 每条内嵌审批预览所需数据（方案§7「系统当前权限 → 本次变更」）：
 *  - system_status：归属系统建档状态（pending=新系统待确认，队列据此提示核实）；
 *  - items：本次变更的模型明细（model_key/display_name/申请到期日）；
 *  - current_grants：该系统消费者当前模型权限（变更前基线；未开通消费者则为空）。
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

  const status = new URL(request.url).searchParams.get('status') ?? 'pending'
  if (status !== 'pending') {
    return NextResponse.json({ error: 'only status=pending is supported' }, { status: 400 })
  }

  const applications = deps.applications.listPending().map((r) => {
    // 姓名退场：applicant_name 列保留在库但不再透出（方案§6，全链路仅工号）。
    const { applicant_name: _applicantName, ...rest } = r
    const consumer = deps.consumers.getBySystemId(r.system_id)
    return {
      ...rest,
      system_status: deps.systems.getById(r.system_id)?.status ?? null,
      items: deps.items.listByApplication(r.id).map((it) => {
        const m = deps.modelCatalog.getById(it.model_id)
        return {
          model_id: it.model_id,
          model_key: m?.model_key ?? null,
          display_name: m?.display_name ?? null,
          requested_expires_at: it.requested_expires_at,
        }
      }),
      current_grants: consumer
        ? deps.grants.listByConsumer(consumer.id).map((g) => {
            const m = deps.modelCatalog.getById(g.model_id)
            return {
              model_id: g.model_id,
              model_key: m?.model_key ?? null,
              display_name: m?.display_name ?? null,
              status: g.status,
              expires_at: g.expires_at,
            }
          })
        : [],
    }
  })
  return NextResponse.json({ applications })
}
