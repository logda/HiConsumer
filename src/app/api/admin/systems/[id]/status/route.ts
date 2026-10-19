/**
 * POST /api/admin/systems/[id]/status — 系统停用/恢复（方案§4、§7 管理员动作）。
 * body {action:'disable'|'restore', reason?}：
 *  - disable 须填 reason（撤销网关消费者身份、清理其受管路由准入，保留历史与本地身份）；
 *  - restore 复用原身份与 Key，仅恢复仍有效的模型权限。
 * 提交后 best-effort 触发统一同步。200 {ok:true}；系统不存在 → 404；未知 action / 停用缺原因 → 400；状态非法跃迁 → 409。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import { isInvalidStateError, isBusinessRuleError } from '@/lib/services/applicationService'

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
  const action = body.action
  if (action !== 'disable' && action !== 'restore') {
    return NextResponse.json({ error: "action 须为 'disable' 或 'restore'" }, { status: 400 })
  }
  const reason = typeof body.reason === 'string' ? body.reason : ''

  try {
    if (action === 'disable') await deps.applicationService.disableSystem(id, g.admin, reason)
    else await deps.applicationService.restoreSystem(id, g.admin)
    return NextResponse.json({ ok: true })
  } catch (err) {
    if (isInvalidStateError(err)) return NextResponse.json({ error: err.message }, { status: 409 })
    if (isBusinessRuleError(err)) return NextResponse.json({ error: err.message }, { status: 400 })
    console.error('[api] system status change failed', err)
    return NextResponse.json({ error: '操作失败' }, { status: 500 })
  }
}
