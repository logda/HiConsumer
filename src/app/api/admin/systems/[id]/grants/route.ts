/**
 * POST /api/admin/systems/[id]/grants — 管理员手动新增/改期单个模型权限（方案§6.1、§7 系统详情页授权面板）。
 * body {model_id, requested_expires_at?, reason?}：走与申请审批同一「留痕」路径（生成 admin 发起、已通过的
 * 新增/续期单 + 明细 + 前后快照 + 审计），消费者按需懒开通。不做「缩短到期」校验（管理员可自由改期）。
 * 200 {ok:true, applicationId, firstActivated}；id/model_id/到期日/reason 非法 → 400；系统不存在 → 404；业务冲突 → 409；未授权 → 401。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import { adminGrantSchema } from '@/lib/validation/applicationSchema'
import { isBusinessRuleError } from '@/lib/services/applicationService'

export async function POST(request: Request, { params }: { params: { id: string } }): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })
  if (!deps.systems.getById(id)) return NextResponse.json({ error: 'system not found' }, { status: 404 })

  let raw: unknown
  try {
    raw = await request.json()
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }
  // 与申请侧同一 dateOnly 规则：畸形/伪日期（如 'abc'、'2026-1-5'、'2027-02-30'）与超长 reason → 400，
  // 不再落到 service 的 normalizeExpiry 抛普通 Error（500）或静默接受非零填充日期（错误到期语义）。
  const parsed = adminGrantSchema.safeParse(raw)
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'invalid body' }, { status: 400 })
  }
  const { model_id, requested_expires_at, reason } = parsed.data

  try {
    const { applicationId, firstActivated } = await deps.applicationService.adminUpsertGrant({
      systemId: id,
      model_id,
      requested_expires_at: requested_expires_at ?? null,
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
