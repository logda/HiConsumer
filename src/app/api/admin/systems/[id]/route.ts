/**
 * GET /api/admin/systems/[id] — 系统详情（方案§7）：一个页面看全系统的技术身份与权限。
 * 返回 {system, consumer, grants, applications}：
 *  - consumer：系统唯一网关身份（掩码/同步态，绝不含明文 credential；未开通为 null）；
 *  - grants：当前模型权限（含 model_key/route_name/status/expires_at/sync_state/last_sync_error，即"同步异常"）；
 *  - applications：申请历史（每条含明细 items 及审批前后快照）。
 * 用量不内嵌（页面另调 /api/admin/consumers/[id]/metrics）。系统不存在 → 404。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'

// 依赖运行时 DB，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function GET(request: Request, { params }: { params: { id: string } }): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })
  const system = deps.systems.getById(id)
  if (!system) return NextResponse.json({ error: 'system not found' }, { status: 404 })

  const consumerRow = deps.consumers.getBySystemId(id)
  // 显式剔除 credential 明文：详情只透出掩码与同步态（明文另经 credential 接口按需揭示）。
  const consumer = consumerRow
    ? {
        id: consumerRow.id,
        system_id: consumerRow.system_id,
        consumer_name: consumerRow.consumer_name,
        origin: consumerRow.origin,
        credential_mask: consumerRow.credential_mask,
        status: consumerRow.status,
        issued_at: consumerRow.issued_at,
        desired_version: consumerRow.desired_version,
        synced_version: consumerRow.synced_version,
        sync_state: consumerRow.sync_state,
        last_sync_error: consumerRow.last_sync_error,
        last_synced_at: consumerRow.last_synced_at,
        created_at: consumerRow.created_at,
      }
    : null

  const grants = consumerRow
    ? deps.grants.listAllWithRoute().filter((gr) => gr.consumer_id === consumerRow.id)
    : []

  const applications = deps.applications.listBySystem(id).map((app) => ({
    ...app,
    items: deps.items.listByApplication(app.id),
  }))

  return NextResponse.json({ system, consumer, grants, applications })
}
