/**
 * POST /api/applications/cancel — 申请人免登凭 apply_code 撤回待审批申请（I4）。
 * body {code}；无 code→400，未找到→404，非 pending→409，成功→200 {ok:true}。
 * 与 status 查询同信任模型（凭 code，不暴露明文）：cancel() 此前为死代码，此处接线激活 cancelled 状态机。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '../../../../lib/deps'
import { InvalidStateError } from '../../../../lib/services/applicationService'

// 依赖运行时 DB/config，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function POST(request: Request): Promise<Response> {
  const deps = getDeps()
  let code = ''
  try {
    const body = (await request.json()) as Record<string, unknown>
    code = typeof body.code === 'string' ? body.code.trim() : ''
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }
  if (!code) return NextResponse.json({ error: 'code 必填' }, { status: 400 })
  // 存在性预检 → 404；随后 cancel 的状态机违规（非 pending）→ 409（与 reject 路由一致）。
  if (!deps.applicationService.getStatus(code)) return NextResponse.json({ error: '未找到该申请' }, { status: 404 })

  try {
    deps.applicationService.cancel(code)
    return NextResponse.json({ ok: true })
  } catch (err) {
    if (err instanceof InvalidStateError) return NextResponse.json({ error: '仅待审批的申请可撤回' }, { status: 409 })
    console.error('[api] cancel failed', err)
    return NextResponse.json({ error: '撤回失败，请稍后重试' }, { status: 500 })
  }
}
