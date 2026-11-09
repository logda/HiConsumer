/**
 * GET /api/admin/systems/[id] — 系统详情（方案§7）：一个页面看全系统的技术身份与权限。
 * 返回 {system, consumer, grants, applications}：
 *  - consumer：系统唯一网关身份（掩码/同步态，绝不含明文 credential；未开通为 null）；
 *  - grants：当前模型权限（含 model_key/route_name/status/expires_at/sync_state/last_sync_error，即"同步异常"）；
 *  - applications：申请历史（每条含明细 items 及审批前后快照）。
 * 用量不内嵌（页面另调 /api/admin/consumers/[id]/metrics）。系统不存在 → 404。
 * PATCH /api/admin/systems/[id] — 维护系统资料：body {name?, owner_empnos?}（至少可省略其一）→ 200；
 * 系统不存在 → 404；校验失败 → 400；业务规则冲突 → 400；未授权 → 401。
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import { isBusinessRuleError } from '@/lib/services/applicationService'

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

  // 姓名退场：申请历史不再透出 applicant_name（方案§6，全链路仅工号）。
  const applications = deps.applications.listBySystem(id).map((app) => {
    const { applicant_name: _applicantName, ...appRest } = app
    return {
      ...appRest,
      items: deps.items.listByApplication(app.id),
    }
  })

  // 多负责人：负责人工号数组随详情透出（权威数据源 system_owners）；
  // 姓名退场：owner_name 列保留在库但不再透出（方案§6）。
  const { owner_name: _ownerName, ...systemRest } = system
  return NextResponse.json({ system: { ...systemRest, owner_empnos: deps.systemOwners.listBySystem(id) }, consumer, grants, applications })
}

/** PATCH 入参：改名与/或整体替换负责人（口径与 newSystemSchema 一致：工号 trim 有界，数组 1..20）。 */
const patchSchema = z.object({
  name: z.string().trim().min(1, '系统名称必填').max(100, '系统名称过长').optional(),
  owner_empnos: z
    .array(z.string().trim().min(1, '负责人工号必填').max(100, '负责人工号过长'))
    .min(1, '至少一名负责人')
    .max(20, '负责人数量过多')
    .optional(),
})

export async function PATCH(request: Request, { params }: { params: { id: string } }): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }
  const parsed = patchSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? '资料不合法' }, { status: 400 })
  }
  if (!deps.systems.getById(id)) {
    return NextResponse.json({ error: 'system not found' }, { status: 404 })
  }
  try {
    deps.applicationService.updateSystemProfile(id, parsed.data, g.admin)
    const updated = deps.systems.getById(id)!
    const { owner_name: _updatedOwnerName, ...updatedRest } = updated
    return NextResponse.json({ system: { ...updatedRest, owner_empnos: deps.systemOwners.listBySystem(id) } })
  } catch (err) {
    // 业务规则冲突 → 400，透出可读原因（跨 webpack 层须用 err.name 判定）。
    if (isBusinessRuleError(err)) {
      return NextResponse.json({ error: err.message }, { status: 400 })
    }
    console.error('[api] admin update system failed', err)
    return NextResponse.json({ error: '更新失败，请稍后重试' }, { status: 500 })
  }
}
