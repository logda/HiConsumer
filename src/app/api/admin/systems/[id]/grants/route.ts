/**
 * POST /api/admin/systems/[id]/grants — 管理员手动新增/改期单个模型权限（方案§6.1、§7 系统详情页授权面板）。
 * body {model_id, requested_expires_at?, reason?}：走与申请审批同一「留痕」路径（生成 admin 发起、已通过的
 * 新增/续期单 + 明细 + 前后快照 + 审计），消费者按需懒开通。不做「缩短到期」校验（管理员可自由改期）。
 * 200 {ok:true, applicationId, firstActivated}；id/model_id 非法 → 400；系统不存在 → 404；业务冲突 → 409；未授权 → 401。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import { isBusinessRuleError } from '@/lib/services/applicationService'

export async function POST(request: Request, { params }: { params: { id: string } }): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })
  if (!deps.systems.getById(id)) return NextResponse.json({ error: 'system not found' }, { status: 404 })

  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }
  const modelId = body.model_id
  if (typeof modelId !== 'number' || !Number.isInteger(modelId) || modelId <= 0) {
    return NextResponse.json({ error: 'model_id 必须是正整数' }, { status: 400 })
  }
  // requested_expires_at：null=长期；字符串=到期日；undefined=缺省（service 归一化为长期）。
  const requestedExpiresAt =
    body.requested_expires_at === undefined || body.requested_expires_at === null
      ? null
      : typeof body.requested_expires_at === 'string'
        ? body.requested_expires_at
        : undefined
  if (requestedExpiresAt === undefined) {
    return NextResponse.json({ error: 'requested_expires_at 须为字符串或 null' }, { status: 400 })
  }
  const reason = typeof body.reason === 'string' ? body.reason : undefined

  try {
    const { applicationId, firstActivated } = await deps.applicationService.adminUpsertGrant({
      systemId: id,
      model_id: modelId,
      requested_expires_at: requestedExpiresAt,
      reason,
      admin: g.admin,
    })
    return NextResponse.json({ ok: true, applicationId, firstActivated })
  } catch (err) {
    // 业务规则冲突（系统停用、模型不可用、到期日过期等）→ 409，透出可读原因。
    // 跨 webpack 层类身份会复制，须用 err.name 判定（isBusinessRuleError），不能 instanceof。
    if (isBusinessRuleError(err)) return NextResponse.json({ error: err.message }, { status: 409 })
    console.error('[api] admin upsert grant failed', err)
    return NextResponse.json({ error: '操作失败' }, { status: 500 })
  }
}
